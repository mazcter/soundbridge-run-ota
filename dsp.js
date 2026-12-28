/* Pure-JavaScript DSP engine mirroring audio_dsp.py line-for-line:
 * - Periodic Hann window
 * - Reflect-padded center STFT magnitude & overlap-add iSTFT
 * - HTK triangular Mel filterbank with unit-sum row normalization
 * - Non-negative KL multiplicative Mel -> linear magnitude inversion
 * - Fast Griffin-Lim (Perraudin et al., 2013) phase reconstruction
 * - Cosine seam crossfade & 16-bit PCM WAV encoding
 */
(function (global) {
  "use strict";

  function hzToMelHTK(hz) {
    return 2595.0 * Math.log10(1.0 + hz / 700.0);
  }

  function melToHzHTK(mel) {
    return 700.0 * (Math.pow(10.0, mel / 2595.0) - 1.0);
  }

  function createHannWindow(winLength) {
    // Matches torch.hann_window(win_length, periodic=True)
    const win = new Float32Array(winLength);
    const scale = (2.0 * Math.PI) / winLength;
    for (let n = 0; n < winLength; n++) {
      win[n] = 0.5 - 0.5 * Math.cos(scale * n);
    }
    return win;
  }

  function createMelFilterbank(cfg) {
    const nMels = cfg.n_mels;
    const nFreqs = Math.floor(cfg.n_fft / 2) + 1;
    const fMin = cfg.f_min;
    const fMax = cfg.f_max || cfg.sample_rate / 2;

    const mMin = hzToMelHTK(fMin);
    const mMax = hzToMelHTK(fMax);
    const fPts = new Float64Array(nMels + 2);
    for (let i = 0; i < nMels + 2; i++) {
      const m = mMin + ((mMax - mMin) * i) / (nMels + 1);
      fPts[i] = melToHzHTK(m);
    }

    const fftFreqs = new Float64Array(nFreqs);
    const nyquist = cfg.sample_rate / 2.0;
    for (let k = 0; k < nFreqs; k++) {
      fftFreqs[k] = (nyquist * k) / (nFreqs - 1);
    }

    const fb = new Float32Array(nMels * nFreqs);
    const colSum = new Float32Array(nFreqs);

    for (let m = 0; m < nMels; m++) {
      const fLeft = fPts[m];
      const fCenter = fPts[m + 1];
      const fRight = fPts[m + 2];
      const upDen = Math.max(fCenter - fLeft, 1e-12);
      const downDen = Math.max(fRight - fCenter, 1e-12);

      let rowSum = 0.0;
      const rowOffset = m * nFreqs;
      for (let k = 0; k < nFreqs; k++) {
        const f = fftFreqs[k];
        const up = (f - fLeft) / upDen;
        const down = (fRight - f) / downDen;
        const val = Math.max(0.0, Math.min(up, down));
        fb[rowOffset + k] = val;
        rowSum += val;
      }

      if (cfg.mel_norm === "slaney") {
        const enorm = 2.0 / Math.max(fRight - fLeft, 1e-12);
        for (let k = 0; k < nFreqs; k++) {
          fb[rowOffset + k] *= enorm;
          colSum[k] += fb[rowOffset + k];
        }
      } else {
        // unit_sum (default) matching audio_dsp.py
        if (rowSum > 0) {
          const inv = 1.0 / rowSum;
          for (let k = 0; k < nFreqs; k++) {
            fb[rowOffset + k] *= inv;
            colSum[k] += fb[rowOffset + k];
          }
        }
      }
    }

    // Sparse row indices for ultra-fast matrix-vector multiply in JS
    const sparseRows = new Array(nMels);
    for (let m = 0; m < nMels; m++) {
      const idxs = [];
      const vals = [];
      const rowOffset = m * nFreqs;
      for (let k = 0; k < nFreqs; k++) {
        const v = fb[rowOffset + k];
        if (v > 0) {
          idxs.push(k);
          vals.push(v);
        }
      }
      sparseRows[m] = { idxs, vals };
    }

    return { fb, colSum, sparseRows, nMels, nFreqs };
  }

  function reflectIndex(idx, len) {
    if (len <= 1) return 0;
    const period = 2 * (len - 1);
    let m = idx % period;
    if (m < 0) m += period;
    return m < len ? m : period - m;
  }

  function reflectPad(signal, padLen) {
    const n = signal.length;
    const out = new Float32Array(n + 2 * padLen);
    for (let i = 0; i < padLen; i++) {
      out[i] = signal[reflectIndex(padLen - i, n)];
    }
    out.set(signal, padLen);
    for (let i = 0; i < padLen; i++) {
      out[padLen + n + i] = signal[reflectIndex(n - 2 - i, n)];
    }
    return out;
  }

  function stftMag(signal, cfg, fft, window) {
    const nFft = cfg.n_fft;
    const hop = cfg.hop_length;
    const nFreqs = (nFft >>> 1) + 1;
    const pad = nFft >>> 1;
    const padded = reflectPad(signal, pad);
    const nFrames = 1 + Math.floor((padded.length - nFft) / hop);

    const mag = new Float32Array(nFreqs * nFrames);
    const re = new Float32Array(nFft);
    const im = new Float32Array(nFft);

    for (let t = 0; t < nFrames; t++) {
      const start = t * hop;
      for (let i = 0; i < nFft; i++) {
        re[i] = padded[start + i] * window[i];
        im[i] = 0.0;
      }
      fft.forward(re, im);
      for (let k = 0; k < nFreqs; k++) {
        mag[k * nFrames + t] = Math.hypot(re[k], im[k]);
      }
    }

    return { mag, nFrames, nFreqs };
  }

  function magToLogMelNorm(mag, nFrames, melPack, cfg) {
    const { sparseRows, nMels } = melPack;
    const eps = cfg.log_eps;
    const mean = cfg.mel_mean;
    const invStd = 1.0 / Math.max(cfg.mel_std, 1e-6);
    const clip = cfg.norm_clip;
    const out = new Float32Array(nMels * nFrames);

    for (let m = 0; m < nMels; m++) {
      const { idxs, vals } = sparseRows[m];
      const outOff = m * nFrames;
      for (let t = 0; t < nFrames; t++) {
        let sum = 0.0;
        for (let j = 0; j < idxs.length; j++) {
          sum += vals[j] * mag[idxs[j] * nFrames + t];
        }
        const lm = Math.log(sum > eps ? sum : eps);
        let z = (lm - mean) * invStd;
        if (z > clip) z = clip;
        else if (z < -clip) z = -clip;
        out[outOff + t] = z;
      }
    }
    return out;
  }

  function logMelNormToMag(logMelNorm, nFrames, melPack, cfg) {
    const { sparseRows, colSum, nMels, nFreqs } = melPack;
    const mean = cfg.mel_mean;
    const std = cfg.mel_std;
    const refineIters = cfg.mel_inv_iters != null ? cfg.mel_inv_iters : 3;

    const melMag = new Float32Array(nMels * nFrames);
    for (let i = 0; i < melMag.length; i++) {
      const v = Math.exp(logMelNorm[i] * std + mean);
      melMag[i] = v > 0 ? v : 0;
    }

    // Initial normalized transpose estimate: W^T / max(colSum, 1e-8) @ melMag
    const est = new Float32Array(nFreqs * nFrames);
    const invCol = new Float32Array(nFreqs);
    for (let k = 0; k < nFreqs; k++) {
      invCol[k] = colSum[k] > 1e-8 ? 1.0 / colSum[k] : 0.0;
    }

    for (let m = 0; m < nMels; m++) {
      const { idxs, vals } = sparseRows[m];
      const mOff = m * nFrames;
      for (let j = 0; j < idxs.length; j++) {
        const k = idxs[j];
        const w = vals[j] * invCol[k];
        const kOff = k * nFrames;
        for (let t = 0; t < nFrames; t++) {
          est[kOff + t] += w * melMag[mOff + t];
        }
      }
    }

    // KL multiplicative refinement (strictly non-negative, sharpens harmonics)
    if (refineIters > 0) {
      const ratio = new Float32Array(nMels);
      const grad = new Float32Array(nFreqs);
      for (let t = 0; t < nFrames; t++) {
        for (let it = 0; it < refineIters; it++) {
          for (let m = 0; m < nMels; m++) {
            const { idxs, vals } = sparseRows[m];
            let recon = 0.0;
            for (let j = 0; j < idxs.length; j++) {
              recon += vals[j] * est[idxs[j] * nFrames + t];
            }
            ratio[m] = melMag[m * nFrames + t] / Math.max(recon, 1e-8);
          }
          grad.fill(0.0);
          for (let m = 0; m < nMels; m++) {
            const { idxs, vals } = sparseRows[m];
            const rm = ratio[m];
            for (let j = 0; j < idxs.length; j++) {
              grad[idxs[j]] += vals[j] * rm;
            }
          }
          for (let k = 0; k < nFreqs; k++) {
            if (colSum[k] > 1e-6) {
              est[k * nFrames + t] *= grad[k] * invCol[k];
            } else {
              est[k * nFrames + t] = 0.0;
            }
          }
        }
      }
    }

    return est;
  }

  function buildWinSqSum(window, nFrames, nFft, hop) {
    const padLen = (nFrames - 1) * hop + nFft;
    const winSq = new Float32Array(padLen);
    for (let t = 0; t < nFrames; t++) {
      const start = t * hop;
      for (let i = 0; i < nFft; i++) {
        const w = window[i];
        winSq[start + i] += w * w;
      }
    }
    return winSq;
  }

  function griffinLimAsync(targetMag, nFrames, cfg, fft, window, iters, outLength, onProgress) {
    return new Promise((resolve) => {
      const nFft = cfg.n_fft;
      const hop = cfg.hop_length;
      const pad = nFft >>> 1;
      const nFreqs = (nFft >>> 1) + 1;
      const totalLen = (nFrames - 1) * hop + nFft;
      const alpha = cfg.fast_gl_momentum != null ? cfg.fast_gl_momentum : 0.99;
      const momFactor = alpha / (1.0 + alpha);

      const winSq = buildWinSqSum(window, nFrames, nFft, hop);
      const specRe = new Float32Array(nFreqs * nFrames);
      const specIm = new Float32Array(nFreqs * nFrames);
      const prevRe = new Float32Array(nFreqs * nFrames);
      const prevIm = new Float32Array(nFreqs * nFrames);

      // Deterministic PRNG for reproducible initial phase
      let seed = 1337;
      function rand() {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296.0;
      }

      const twoPi = 2.0 * Math.PI;
      for (let i = 0; i < specRe.length; i++) {
        const angle = rand() * twoPi;
        const m = targetMag[i];
        const r = m * Math.cos(angle);
        const im = m * Math.sin(angle);
        specRe[i] = r;
        specIm[i] = im;
        prevRe[i] = r;
        prevIm[i] = im;
      }

      const re = new Float32Array(nFft);
      const im = new Float32Array(nFft);
      const wavBuf = new Float32Array(totalLen);
      const outWav = new Float32Array(outLength);

      function istftStep() {
        wavBuf.fill(0.0);
        for (let t = 0; t < nFrames; t++) {
          re[0] = specRe[t];
          im[0] = 0.0;
          const nyq = nFreqs - 1;
          re[nyq] = specRe[nyq * nFrames + t];
          im[nyq] = 0.0;
          for (let k = 1; k < nyq; k++) {
            const idx = k * nFrames + t;
            const rk = specRe[idx];
            const ik = specIm[idx];
            re[k] = rk;
            im[k] = ik;
            re[nFft - k] = rk;
            im[nFft - k] = -ik;
          }
          fft.inverse(re, im);
          const start = t * hop;
          for (let i = 0; i < nFft; i++) {
            wavBuf[start + i] += re[i] * window[i];
          }
        }
        for (let i = 0; i < outLength; i++) {
          const w = winSq[i + pad];
          outWav[i] = w > 1e-8 ? wavBuf[i + pad] / w : 0.0;
        }
      }

      istftStep();
      let iter = 0;
      const numIters = Math.max(1, iters);

      function step() {
        const chunkEnd = Math.min(numIters, iter + 4);
        while (iter < chunkEnd) {
          const padded = reflectPad(outWav, pad);
          for (let t = 0; t < nFrames; t++) {
            const start = t * hop;
            for (let i = 0; i < nFft; i++) {
              re[i] = padded[start + i] * window[i];
              im[i] = 0.0;
            }
            fft.forward(re, im);
            for (let k = 0; k < nFreqs; k++) {
              const idx = k * nFrames + t;
              const rr = re[k];
              const ri = im[k];
              const er = rr - momFactor * prevRe[idx];
              const ei = ri - momFactor * prevIm[idx];
              const norm = Math.hypot(er, ei);
              const mag = targetMag[idx];
              prevRe[idx] = rr;
              prevIm[idx] = ri;
              if (norm > 1e-8) {
                const s = mag / norm;
                specRe[idx] = er * s;
                specIm[idx] = ei * s;
              } else {
                specRe[idx] = mag;
                specIm[idx] = 0.0;
              }
            }
          }
          istftStep();
          iter++;
        }

        if (onProgress) onProgress(iter / numIters, iter, numIters);
        if (iter < numIters) {
          setTimeout(step, 0);
        } else {
          resolve(outWav);
        }
      }

      setTimeout(step, 0);
    });
  }

  function makeCenterMask(totalFrames, gapFrames) {
    const g = Math.max(4, Math.min(gapFrames, totalFrames - 16));
    const start = Math.floor((totalFrames - g) / 2);
    const mask = new Float32Array(totalFrames);
    for (let t = start; t < start + g; t++) {
      mask[t] = 1.0;
    }
    return { mask, gapStart: start, gapEnd: start + g };
  }

  function smoothFallbackInpaint(logMelNorm, mask, nMels, nFrames, gapStart, gapEnd) {
    // Clean DSP-only preview if model.onnx is not yet loaded:
    // blends edge spectra smoothly across the gap so users can preview the full audio flow.
    const out = new Float32Array(logMelNorm);
    const leftEdge = Math.max(0, gapStart - 1);
    const rightEdge = Math.min(nFrames - 1, gapEnd);
    const span = Math.max(1, gapEnd - gapStart);

    for (let m = 0; m < nMels; m++) {
      const row = m * nFrames;
      // Average 4 frames on each side for a stable timbre anchor
      let lVal = 0.0;
      let lCnt = 0;
      for (let t = Math.max(0, leftEdge - 3); t <= leftEdge; t++) {
        lVal += logMelNorm[row + t];
        lCnt++;
      }
      lVal /= Math.max(1, lCnt);

      let rVal = 0.0;
      let rCnt = 0;
      for (let t = rightEdge; t <= Math.min(nFrames - 1, rightEdge + 3); t++) {
        rVal += logMelNorm[row + t];
        rCnt++;
      }
      rVal /= Math.max(1, rCnt);

      for (let t = gapStart; t < gapEnd; t++) {
        const u = (t - gapStart) / span;
        const w = 0.5 - 0.5 * Math.cos(Math.PI * u);
        // Subtle mid-gap swell to sound musical rather than flat
        const dip = -0.18 * Math.sin(Math.PI * u);
        out[row + t] = (1.0 - w) * lVal + w * rVal + dip;
      }
    }
    return out;
  }

  function stitchWithCrossfade(original, generated, cfg, gapStart, gapEnd, crossfadeMs) {
    const n = original.length;
    const out = new Float32Array(generated);
    const xfSamples = Math.max(1, Math.round((crossfadeMs / 1000.0) * cfg.sample_rate));
    const sStart = gapStart * cfg.hop_length;
    const sEnd = Math.min(n, gapEnd * cfg.hop_length);

    const xfL = Math.min(xfSamples, sStart, n - sStart);
    for (let i = 0; i < sStart - xfL; i++) out[i] = original[i];
    for (let i = 0; i < xfL; i++) {
      const idx = sStart - xfL + i;
      const wOrig = 0.5 * (1.0 + Math.cos((Math.PI * i) / Math.max(1, xfL - 1)));
      out[idx] = wOrig * original[idx] + (1.0 - wOrig) * generated[idx];
    }

    const xfR = Math.min(xfSamples, n - sEnd, sEnd);
    for (let i = sEnd + xfR; i < n; i++) out[i] = original[i];
    for (let i = 0; i < xfR; i++) {
      const idx = sEnd + i;
      const wGen = 0.5 * (1.0 + Math.cos((Math.PI * i) / Math.max(1, xfR - 1)));
      out[idx] = wGen * generated[idx] + (1.0 - wGen) * original[idx];
    }

    let peak = 0.0;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.99) {
      const gain = 0.99 / peak;
      for (let i = 0; i < n; i++) out[i] *= gain;
    }
    return out;
  }

  async function decodeAudioToMono(file, targetSr) {
    const arrayBuffer = await file.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const tempCtx = new AudioCtx();
    let decoded;
    try {
      decoded = await tempCtx.decodeAudioData(arrayBuffer);
    } finally {
      if (tempCtx.close) await tempCtx.close().catch(() => {});
    }

    const srcRate = decoded.sampleRate;
    const srcLen = decoded.length;
    const nCh = decoded.numberOfChannels;

    // Mix down to mono
    const mono = new Float32Array(srcLen);
    for (let ch = 0; ch < nCh; ch++) {
      const chData = decoded.getChannelData(ch);
      for (let i = 0; i < srcLen; i++) {
        mono[i] += chData[i];
      }
    }
    const invCh = 1.0 / nCh;
    for (let i = 0; i < srcLen; i++) mono[i] *= invCh;

    if (srcRate === targetSr) {
      return mono;
    }

    // Resample cleanly with OfflineAudioContext (hardware sinc), fallback to linear
    const targetLen = Math.max(1, Math.round((srcLen * targetSr) / srcRate));
    if (typeof OfflineAudioContext !== "undefined") {
      try {
        const off = new OfflineAudioContext(1, targetLen, targetSr);
        const buf = off.createBuffer(1, srcLen, srcRate);
        buf.copyToChannel(mono, 0);
        const src = off.createBufferSource();
        src.buffer = buf;
        src.connect(off.destination);
        src.start(0);
        const rendered = await off.startRendering();
        return new Float32Array(rendered.getChannelData(0));
      } catch (_) {
        // Fallback below
      }
    }

    const out = new Float32Array(targetLen);
    const ratio = (srcLen - 1) / Math.max(1, targetLen - 1);
    for (let i = 0; i < targetLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = mono[idx];
      const s1 = mono[Math.min(srcLen - 1, idx + 1)];
      out[i] = s0 + (s1 - s0) * frac;
    }
    return out;
  }

  function encodeWavMono(samples, sampleRate) {
    const n = samples.length;
    const buffer = new ArrayBuffer(44 + n * 2);
    const view = new DataView(buffer);

    function writeStr(offset, s) {
      for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
    }

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + n * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, n * 2, true);

    let offset = 44;
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
    return new Blob([buffer], { type: "audio/wav" });
  }

  global.SoundBridgeDSP = {
    createHannWindow,
    createMelFilterbank,
    stftMag,
    magToLogMelNorm,
    logMelNormToMag,
    griffinLimAsync,
    makeCenterMask,
    smoothFallbackInpaint,
    stitchWithCrossfade,
    decodeAudioToMono,
    encodeWavMono
  };
})(typeof window !== "undefined" ? window : globalThis);
