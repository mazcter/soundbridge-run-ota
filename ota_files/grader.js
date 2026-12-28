/* SoundBridge v2.5 Local Pattern Analyzer, 5-Tool Transition Renderer,
 * 0-100 Transition Grader, and 18-dim Director Agent Feature Extractor.
 * Runs 100% locally in JavaScript with zero cloud calls; mirrors audio_analyzer.py
 * and transition_tools.py.
 */
(function (global) {
  "use strict";

  const TOOL_NAMES = [
    "neural_unet",
    "bass_swap_eq",
    "filter_sweep",
    "reverb_wash",
    "hybrid_neural_eq"
  ];

  const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const KRUMHANSL_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KRUMHANSL_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
  const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

  function vecNorm(v) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * v[i];
    return Math.sqrt(s);
  }

  function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  function computeRms(wav, s0, s1) {
    const start = Math.max(0, s0 || 0);
    const end = Math.min(wav.length, s1 != null ? s1 : wav.length);
    const len = Math.max(1, end - start);
    let sum = 0;
    for (let i = start; i < end; i++) sum += wav[i] * wav[i];
    return Math.sqrt(sum / len);
  }

  function onepoleLowpass(x, cutoffHz, sr) {
    const alpha = 1.0 - Math.exp((-2.0 * Math.PI * cutoffHz) / sr);
    const y = new Float32Array(x.length);
    let acc = 0;
    for (let i = 0; i < x.length; i++) {
      acc += alpha * (x[i] - acc);
      y[i] = acc;
    }
    return y;
  }

  function computeBassRatio(wav, sr, cutoffHz) {
    if (!wav.length) return 0;
    const lp = onepoleLowpass(wav, cutoffHz || 220.0, sr);
    let tot = 1e-8;
    let low = 0;
    for (let i = 0; i < wav.length; i++) {
      tot += wav[i] * wav[i];
      low += lp[i] * lp[i];
    }
    return Math.max(0, Math.min(1, low / tot));
  }

  function matchBridgeRms(composite, bridge, s0, s1, sr) {
    const lRms = s0 > 0 ? computeRms(composite, Math.max(0, s0 - sr), s0) : 0.1;
    const rRms = s1 < composite.length ? computeRms(composite, s1, Math.min(composite.length, s1 + sr)) : 0.1;
    const bRms = s1 > s0 ? computeRms(bridge, s0, s1) : 0;
    const target = 0.5 * (lRms + rRms);
    if (bRms > 1e-4 && target > 1e-3) {
      const gain = Math.max(0.5, Math.min(2.2, target / bRms));
      for (let i = s0; i < s1; i++) bridge[i] *= gain;
    }
    return bridge;
  }

  function stitchWaveform(composite, generated, s0, s1, sr, crossfadeMs) {
    const n = composite.length;
    const out = new Float32Array(generated);
    const xf = Math.max(1, Math.round(((crossfadeMs || 80.0) / 1000.0) * sr));

    const xfL = Math.min(xf, s0, n - s0);
    for (let i = 0; i < s0 - xfL; i++) out[i] = composite[i];
    for (let i = 0; i < xfL; i++) {
      const idx = s0 - xfL + i;
      const w = 0.5 * (1.0 + Math.cos((Math.PI * i) / Math.max(1, xfL - 1)));
      out[idx] = w * composite[idx] + (1.0 - w) * generated[idx];
    }

    const xfR = Math.min(xf, n - s1, s1);
    for (let i = s1 + xfR; i < n; i++) out[i] = composite[i];
    for (let i = 0; i < xfR; i++) {
      const idx = s1 + i;
      const w = 0.5 * (1.0 + Math.cos((Math.PI * i) / Math.max(1, xfR - 1)));
      out[idx] = w * generated[idx] + (1.0 - w) * composite[idx];
    }

    let peak = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.98) {
      const g = 0.98 / peak;
      for (let i = 0; i < n; i++) out[i] *= g;
    }
    return out;
  }

  function estimateBpm(mag, nFreqs, nFrames, sr, hop) {
    if (nFrames < 16) return { bpm: 120.0, conf: 0.0 };
    const flux = new Float32Array(nFrames);
    for (let t = 1; t < nFrames; t++) {
      let sum = 0;
      for (let k = 0; k < nFreqs; k++) {
        const diff = Math.log1p(mag[k * nFrames + t]) - Math.log1p(mag[k * nFrames + t - 1]);
        if (diff > 0) sum += diff;
      }
      flux[t] = sum / nFreqs;
    }
    let mean = 0;
    for (let t = 0; t < nFrames; t++) mean += flux[t];
    mean /= nFrames;
    let varSum = 0;
    for (let t = 0; t < nFrames; t++) {
      const d = flux[t] - mean;
      flux[t] = d;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / nFrames) + 1e-8;
    for (let t = 0; t < nFrames; t++) flux[t] /= std;

    const fps = sr / hop;
    const minLag = Math.max(1, Math.round((fps * 60.0) / 180.0));
    const maxLag = Math.min(nFrames - 1, Math.round((fps * 60.0) / 70.0));
    if (maxLag <= minLag) return { bpm: 120.0, conf: 0.0 };

    let ac0 = 1e-8;
    for (let t = 0; t < nFrames; t++) ac0 += flux[t] * flux[t];
    let bestLag = minLag;
    let bestVal = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      for (let t = 0; t + lag < nFrames; t++) sum += flux[t] * flux[t + lag];
      const norm = sum / ac0;
      if (norm > bestVal) {
        bestVal = norm;
        bestLag = lag;
      }
    }
    const bpm = Math.round(((60.0 * fps) / bestLag) * 10) / 10;
    return { bpm, conf: Math.max(0, Math.min(1, bestVal)) };
  }

  function computeChroma(mag, nFreqs, nFrames, sr) {
    const chroma = new Float64Array(12);
    const nyquist = sr / 2.0;
    for (let k = 0; k < nFreqs; k++) {
      const f = (nyquist * k) / (nFreqs - 1);
      if (f < 65.0 || f > 2100.0) continue;
      const midi = 69.0 + 12.0 * Math.log2(f / 440.0);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      let avg = 0;
      const off = k * nFrames;
      for (let t = 0; t < nFrames; t++) avg += mag[off + t];
      chroma[pc] += avg / Math.max(1, nFrames);
    }
    const norm = vecNorm(chroma);
    if (norm > 1e-8) {
      for (let i = 0; i < 12; i++) chroma[i] /= norm;
    }
    return chroma;
  }

  function estimateKey(chroma) {
    if (vecNorm(chroma) < 1e-6) return { key: "Unknown", camelot: "?", conf: 0 };
    const majNorm = vecNorm(KRUMHANSL_MAJOR);
    const minNorm = vecNorm(KRUMHANSL_MINOR);
    let bestScore = -2;
    let bestKey = "C maj";
    let bestCam = "8B";

    for (let root = 0; root < 12; root++) {
      let sm = 0;
      let sn = 0;
      for (let i = 0; i < 12; i++) {
        const src = (i - root + 12) % 12;
        sm += chroma[i] * (KRUMHANSL_MAJOR[src] / majNorm);
        sn += chroma[i] * (KRUMHANSL_MINOR[src] / minNorm);
      }
      if (sm > bestScore) {
        bestScore = sm;
        bestKey = `${NOTE_NAMES[root]} maj`;
        bestCam = `${CAMELOT_MAJOR[root]}B`;
      }
      if (sn > bestScore) {
        bestScore = sn;
        bestKey = `${NOTE_NAMES[root]} min`;
        bestCam = `${CAMELOT_MINOR[root]}A`;
      }
    }
    return { key: bestKey, camelot: bestCam, conf: bestScore };
  }

  function camelotCompatibility(camA, camB) {
    if (camA === "?" || camB === "?") return 0.5;
    const numA = parseInt(camA.slice(0, -1), 10);
    const modeA = camA.slice(-1);
    const numB = parseInt(camB.slice(0, -1), 10);
    const modeB = camB.slice(-1);
    const ringDist = Math.min(Math.abs(numA - numB), 12 - Math.abs(numA - numB));
    if (ringDist === 0 && modeA === modeB) return 1.0;
    if (ringDist === 0) return 0.88;
    if (ringDist === 1 && modeA === modeB) return 0.90;
    if (ringDist === 1) return 0.68;
    if (ringDist === 2 && modeA === modeB) return 0.58;
    return Math.max(0.15, 1.0 - 0.14 * ringDist);
  }

  function analyzeSegment(samples, cfg, fft, window) {
    const DSP = global.SoundBridgeDSP;
    const { mag, nFrames, nFreqs } = DSP.stftMag(samples, cfg, fft, window);
    const { bpm, conf: bpmConf } = estimateBpm(mag, nFreqs, nFrames, cfg.sample_rate, cfg.hop_length);
    const chroma = computeChroma(mag, nFreqs, nFrames, cfg.sample_rate);
    const { key, camelot, conf: keyConf } = estimateKey(chroma);
    const rms = computeRms(samples, 0, samples.length);

    let flatSum = 0;
    let cenSum = 0;
    const nyquist = cfg.sample_rate / 2.0;
    for (let t = 0; t < nFrames; t++) {
      let logSum = 0;
      let aSum = 0;
      let fSum = 0;
      for (let k = 0; k < nFreqs; k++) {
        const v = mag[k * nFrames + t];
        logSum += Math.log(v > 1e-8 ? v : 1e-8);
        aSum += v;
        fSum += ((nyquist * k) / (nFreqs - 1)) * v;
      }
      flatSum += Math.exp(logSum / nFreqs) / (aSum / nFreqs + 1e-8);
      cenSum += fSum / (aSum + 1e-8);
    }
    const flatness = flatSum / Math.max(1, nFrames);
    const centroid = cenSum / Math.max(1, nFrames);
    const bassRatio = computeBassRatio(samples, cfg.sample_rate, 220.0);

    return { bpm, bpmConf, key, camelot, keyConf, chroma, rms, flatness, centroid, bassRatio };
  }

  function extractPairFeatures(segA, segB, cfg, fft, window) {
    const a = analyzeSegment(segA, cfg, fft, window);
    const b = analyzeSegment(segB, cfg, fft, window);
    const ratios = [a.bpm / Math.max(b.bpm, 1e-3), (2 * a.bpm) / Math.max(b.bpm, 1e-3), a.bpm / Math.max(2 * b.bpm, 1e-3)];
    const bpmRel = Math.min(1.0, Math.min(...ratios.map((r) => Math.abs(r - 1.0))));
    const camFit = camelotCompatibility(a.camelot, b.camelot);
    const chromaSim = dot(a.chroma, b.chroma);
    const cenA = a.centroid / 4000.0;
    const cenB = b.centroid / 4000.0;
    const sameProxy = Math.max(0, Math.min(1, 0.5 * camFit + 0.5 * chromaSim - 0.5 * bpmRel));

    const vec = new Float32Array([
      (a.bpm - 120.0) / 40.0,
      (b.bpm - 120.0) / 40.0,
      bpmRel,
      a.bpmConf,
      b.bpmConf,
      camFit,
      chromaSim,
      a.rms,
      b.rms,
      Math.abs(a.rms - b.rms),
      cenA,
      cenB,
      Math.abs(cenA - cenB),
      a.flatness,
      b.flatness,
      a.bassRatio,
      b.bassRatio,
      sameProxy
    ]);
    return { features: vec, infoA: a, infoB: b };
  }

  function gradeBridge(wav, gapStartSample, gapEndSample, cfg, fft, window) {
    const segA = wav.subarray(0, gapStartSample);
    const segM = wav.subarray(gapStartSample, gapEndSample);
    const segB = wav.subarray(gapEndSample);

    const a = analyzeSegment(segA, cfg, fft, window);
    const m = analyzeSegment(segM, cfg, fft, window);
    const b = analyzeSegment(segB, cfg, fft, window);

    const ratios = [a.bpm / Math.max(b.bpm, 1e-3), (2 * a.bpm) / Math.max(b.bpm, 1e-3), a.bpm / Math.max(2 * b.bpm, 1e-3)];
    const bestRel = Math.min(...ratios.map((r) => Math.abs(r - 1.0)));
    const beatScore = Math.round(25.0 * Math.max(0, Math.min(1, 1.0 - bestRel / 0.35)) * 10) / 10;

    const camFit = camelotCompatibility(a.camelot, b.camelot);
    const chromaSim = dot(a.chroma, b.chroma);
    const bridgeHarm = 0.5 * (dot(m.chroma, a.chroma) + dot(m.chroma, b.chroma));
    const harmNorm = Math.max(0, Math.min(1, 0.45 * camFit + 0.30 * chromaSim + 0.25 * bridgeHarm));
    const harmScore = Math.round(25.0 * harmNorm * 10) / 10;

    const rmsRef = Math.max(1e-4, 0.5 * (a.rms + b.rms));
    const ratioM = m.rms / rmsRef;
    const energyNorm = Math.max(0, Math.min(1, 1.0 - Math.abs(Math.log(Math.max(ratioM, 1e-3))) / 1.4));
    const energyScore = Math.round(20.0 * energyNorm * 10) / 10;

    const DSP = global.SoundBridgeDSP;
    const { mag, nFrames, nFreqs } = DSP.stftMag(wav, cfg, fft, window);
    const f0 = Math.min(nFrames - 2, Math.max(4, Math.floor(gapStartSample / cfg.hop_length)));
    const f1 = Math.min(nFrames - 2, Math.max(4, Math.floor(gapEndSample / cfg.hop_length)));
    const win = 4;
    function seamJump(frame) {
      let sum = 0;
      for (let k = 0; k < nFreqs; k++) {
        let l = 0;
        let r = 0;
        const off = k * nFrames;
        for (let i = 1; i <= win; i++) {
          l += Math.log1p(mag[off + Math.max(0, frame - i)]);
          r += Math.log1p(mag[off + Math.min(nFrames - 1, frame + i - 1)]);
        }
        sum += Math.abs(l / win - r / win);
      }
      return sum / nFreqs;
    }
    const avgJump = 0.5 * (seamJump(f0) + seamJump(f1));
    const seamScore = Math.round(15.0 * Math.max(0, Math.min(1, 1.0 - avgJump / 0.85)) * 10) / 10;

    const activity = Math.max(0, Math.min(1, m.rms / 0.04));
    const tonality = Math.max(0, Math.min(1, 1.0 - Math.max(0, m.flatness - 0.35) / 0.5));
    const clarityScore = Math.round(15.0 * (0.65 * activity + 0.35 * tonality) * 10) / 10;

    const total = Math.round((beatScore + harmScore + energyScore + seamScore + clarityScore) * 10) / 10;
    const grade = total >= 82 ? "A" : total >= 68 ? "B" : total >= 54 ? "C" : "D";

    return {
      total,
      grade,
      subscores: { beat: beatScore, harmonic: harmScore, energy: energyScore, seam: seamScore, clarity: clarityScore },
      songA: a,
      bridge: m,
      songB: b
    };
  }

  function buildGapBuffers(audioA, audioB, activeEndA, activeStartB, gapLen) {
    const bufA = new Float32Array(gapLen);
    const bufB = new Float32Array(gapLen);
    for (let i = 0; i < gapLen; i++) {
      const srcA = activeEndA + i;
      if (srcA < audioA.length) {
        bufA[i] = audioA[srcA];
      } else {
        const fbLen = Math.min(gapLen, activeEndA);
        bufA[i] = fbLen > 0 ? audioA[Math.max(0, activeEndA - fbLen + (i % fbLen))] : 0;
      }
      const srcB = activeStartB - gapLen + i;
      if (srcB >= 0 && srcB < audioB.length) {
        bufB[i] = audioB[srcB];
      } else {
        const fbLen = Math.min(gapLen, audioB.length - activeStartB);
        bufB[i] = fbLen > 0 ? audioB[Math.min(audioB.length - 1, activeStartB + (i % fbLen))] : 0;
      }
    }
    return { bufA, bufB };
  }

  function buildToolBridge(toolName, audioA, audioB, composite, activeEndA, activeStartB, s0, s1, sr, neuralWav, crossfadeMs) {
    const n = composite.length;
    const gapLen = Math.max(1, s1 - s0);
    const { bufA, bufB } = buildGapBuffers(audioA, audioB, activeEndA, activeStartB, gapLen);

    if (toolName === "neural_unet" && neuralWav) return neuralWav;

    const gen = new Float32Array(composite);

    if (toolName === "filter_sweep") {
      let lpA = 0;
      let lpB = 0;
      let lpR = 0;
      let rng = 7777;
      for (let i = 0; i < gapLen; i++) {
        const u = i / Math.max(1, gapLen - 1);
        const fcA = 260.0 + 3740.0 * Math.pow(1.0 - u, 2);
        const fcB = 260.0 + 4240.0 * Math.pow(u, 2);
        lpA += (1.0 - Math.exp((-2.0 * Math.PI * fcA) / sr)) * (bufA[i] - lpA);
        lpB += (1.0 - Math.exp((-2.0 * Math.PI * fcB) / sr)) * (bufB[i] - lpB);
        rng = (rng * 1664525 + 1013904223) >>> 0;
        const nVal = rng / 2147483648.0 - 1.0;
        const env = Math.sin(Math.PI * u);
        lpR += (0.04 + 0.25 * env) * (nVal - lpR);
        gen[s0 + i] = Math.cos(0.5 * Math.PI * u) * lpA + Math.sin(0.5 * Math.PI * u) * lpB + 0.06 * lpR * env;
      }
      matchBridgeRms(composite, gen, s0, s1, sr);
      return stitchWaveform(composite, gen, s0, s1, sr, crossfadeMs);
    }

    if (toolName === "reverb_wash") {
      const dry = new Float32Array(gapLen);
      for (let i = 0; i < gapLen; i++) {
        const u = i / Math.max(1, gapLen - 1);
        dry[i] = Math.cos(0.5 * Math.PI * u) * bufA[i] + Math.sin(0.5 * Math.PI * u) * bufB[i];
      }
      const taps = [0.047, 0.079, 0.123, 0.191].map((d) => Math.round(sr * d));
      const wet = new Float32Array(gapLen);
      for (let t = 0; t < taps.length; t++) {
        const d = taps[t];
        for (let i = d; i < gapLen; i++) wet[i] += 0.30 * dry[i - d];
      }
      const wetLp = onepoleLowpass(wet, 2400.0, sr);
      for (let i = 0; i < gapLen; i++) {
        const u = i / Math.max(1, gapLen - 1);
        const env = Math.sin(Math.PI * u);
        gen[s0 + i] = (1.0 - 0.35 * env) * dry[i] + 0.65 * env * wetLp[i];
      }
      matchBridgeRms(composite, gen, s0, s1, sr);
      return stitchWaveform(composite, gen, s0, s1, sr, crossfadeMs);
    }

    // Default: bass_swap_eq (also base for hybrid_neural_eq)
    const lpA = onepoleLowpass(bufA, 220.0, sr);
    const lpB = onepoleLowpass(bufB, 220.0, sr);
    for (let i = 0; i < gapLen; i++) {
      const u = i / Math.max(1, gapLen - 1);
      const uBass = Math.max(0, Math.min(1, (u - 0.5) * 2.6 + 0.5));
      gen[s0 + i] =
        Math.cos(0.5 * Math.PI * u) * (bufA[i] - lpA[i]) +
        Math.sin(0.5 * Math.PI * u) * (bufB[i] - lpB[i]) +
        Math.cos(0.5 * Math.PI * uBass) * lpA[i] +
        Math.sin(0.5 * Math.PI * uBass) * lpB[i];
    }
    matchBridgeRms(composite, gen, s0, s1, sr);
    const bassWav = stitchWaveform(composite, gen, s0, s1, sr, crossfadeMs);

    if (toolName === "hybrid_neural_eq" && neuralWav) {
      const hyb = new Float32Array(bassWav);
      for (let i = s0; i < s1; i++) {
        hyb[i] = 0.65 * bassWav[i] + 0.35 * neuralWav[i];
      }
      matchBridgeRms(bassWav, hyb, s0, s1, sr);
      return stitchWaveform(bassWav, hyb, s0, s1, sr, crossfadeMs);
    }
    return bassWav;
  }

  function buildDjEqBridge(audioA, audioB, activeEndA, activeStartB, s0, s1, numSamples, sr) {
    const composite = new Float32Array(numSamples);
    const aStart = Math.max(0, activeEndA - s0);
    for (let i = 0; i < s0; i++) {
      const src = aStart + i;
      composite[i] = src < audioA.length ? audioA[src] : 0;
    }
    for (let i = 0; i < numSamples - s1; i++) {
      const src = activeStartB + i;
      composite[s1 + i] = src < audioB.length ? audioB[src] : 0;
    }
    return buildToolBridge("bass_swap_eq", audioA, audioB, composite, activeEndA, activeStartB, s0, s1, sr, null, 80.0);
  }

  global.SoundBridgeGrader = {
    TOOL_NAMES,
    analyzeSegment,
    extractPairFeatures,
    gradeBridge,
    buildToolBridge,
    buildDjEqBridge,
    camelotCompatibility
  };
})(typeof window !== "undefined" ? window : globalThis);
