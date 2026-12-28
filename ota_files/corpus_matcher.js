/* SoundBridge — Time-Series Corpus Matcher & Real Audio Seam Analyzer (100% On-Device).
 *
 * Honest capability boundary:
 *  - Spotify/ReccoBeats gives TRACK-LEVEL features (BPM, Camelot, energy, danceability, loudness,
 *    valence, acousticness, instrumentalness, speechiness) — NOT per-second DRM waveforms.
 *  - Our local corpus (offline_audio/0..4.mp3 + offline_bridges/b_i_j.mp3) gives FULL time-series
 *    waveforms, decoded on-device to measure RMS slope, bass (<220Hz) curve, brightness trajectory,
 *    onset density, and seam continuity across the real transition!
 */
(function (global) {
  "use strict";

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function parseCamelot(c) {
    const m = String(c || "").match(/(\d+)\s*([AB])/i);
    if (!m) return null;
    return { n: parseInt(m[1], 10), l: m[2].toUpperCase() };
  }

  function camelotFit(a, b) {
    const pa = parseCamelot(a), pb = parseCamelot(b);
    if (!pa || !pb) return 0.62;
    const d = Math.min((pa.n - pb.n + 12) % 12, (pb.n - pa.n + 12) % 12);
    if (d === 0 && pa.l === pb.l) return 1.0;
    if (d === 0 && pa.l !== pb.l) return 0.90;
    if (d === 1 && pa.l === pb.l) return 0.88;
    if (d === 1 && pa.l !== pb.l) return 0.72;
    if (d === 2 && pa.l === pb.l) return 0.68;
    return 0.35;
  }

  function bestBpmRatio(a, b) {
    const ba = Math.max(40, Number(a) || 120);
    const bb = Math.max(40, Number(b) || 120);
    const cands = [bb, bb * 2, bb * 0.5];
    let best = bb, bestDist = 999;
    for (const c of cands) {
      const dist = Math.abs(Math.log2(ba / c));
      if (dist < bestDist) { bestDist = dist; best = c; }
    }
    return { effB: best, logDist: bestDist, delta: best - ba };
  }

  function tempoFit(bpmA, bpmB) {
    return clamp(1.0 - bestBpmRatio(bpmA, bpmB).logDist / 0.38, 0, 1);
  }

  function cosineSim(va, vb) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < va.length; i++) {
      dot += va[i] * vb[i]; na += va[i] * va[i]; nb += vb[i] * vb[i];
    }
    if (na < 1e-8 || nb < 1e-8) return 0.65;
    return clamp(dot / Math.sqrt(na * nb), 0, 1);
  }

  function feat(t, key, def) {
    return (t && t.features && t.features[key] != null) ? Number(t.features[key]) : def;
  }

  function matchPairToCorpus(spA, spB, corpusTracks, corpusBridgesObj) {
    if (!spA || !spB || !Array.isArray(corpusTracks) || !corpusBridgesObj) return [];
    const spR = bestBpmRatio(spA.bpm, spB.bpm);
    const spCam = camelotFit(spA.camelot, spB.camelot);
    const spEA = feat(spA, "energy", 0.6), spEB = feat(spB, "energy", 0.6);
    const spDE = spEB - spEA;
    const spTex = [
      feat(spA, "danceability", 0.65), feat(spB, "danceability", 0.65),
      feat(spA, "acousticness", 0.25), feat(spB, "acousticness", 0.25),
      feat(spA, "instrumentalness", 0.15), feat(spB, "instrumentalness", 0.15),
      feat(spA, "speechiness", 0.08), feat(spB, "speechiness", 0.08)
    ];
    const spValAvg = 0.5 * (feat(spA, "valence", 0.5) + feat(spB, "valence", 0.5));
    const spLoudAvg = 0.5 * (feat(spA, "loudness", -8) + feat(spB, "loudness", -8));

    const results = [];
    for (const [key, br] of Object.entries(corpusBridgesObj)) {
      const ca = corpusTracks[br.index_a];
      const cb = corpusTracks[br.index_b];
      if (!ca || !cb) continue;

      const cBpmA = br.bpm_a || ca.bpm || 124;
      const cBpmB = br.bpm_b || cb.bpm || 124;
      const cR = bestBpmRatio(cBpmA, cBpmB);
      const tempoSim =
        0.38 * tempoFit(spA.bpm, cBpmA) +
        0.38 * tempoFit(spR.effB, cR.effB) +
        0.24 * clamp(1 - Math.abs(spR.delta - cR.delta) / 28, 0, 1);

      const cCam = br.camelot_fit != null ? Number(br.camelot_fit) : camelotFit(ca.camelot, cb.camelot);
      const harmSim =
        0.55 * clamp(1 - Math.abs(spCam - cCam) / 0.65, 0, 1) +
        0.45 * (0.5 * camelotFit(spA.camelot, ca.camelot) + 0.5 * camelotFit(spB.camelot, cb.camelot));

      const cEA = feat(ca, "energy", 0.7), cEB = feat(cb, "energy", 0.7);
      const cDE = cEB - cEA;
      const slopeAlign = (spDE * cDE >= -0.004) ? clamp(1 - Math.abs(spDE - cDE) / 0.45, 0, 1) : clamp(0.45 - Math.abs(spDE - cDE), 0, 0.45);
      const energySim =
        0.30 * clamp(1 - Math.abs(spEA - cEA) / 0.55, 0, 1) +
        0.30 * clamp(1 - Math.abs(spEB - cEB) / 0.55, 0, 1) +
        0.40 * slopeAlign;

      const cTex = [
        feat(ca, "danceability", 0.75), feat(cb, "danceability", 0.75),
        feat(ca, "acousticness", 0.25), feat(cb, "acousticness", 0.25),
        feat(ca, "instrumentalness", 0.15), feat(cb, "instrumentalness", 0.15),
        feat(ca, "speechiness", 0.55), feat(cb, "speechiness", 0.55)
      ];
      const texSim = cosineSim(spTex, cTex);

      const cValAvg = 0.5 * (feat(ca, "valence", 0.5) + feat(cb, "valence", 0.5));
      const cLoudAvg = 0.5 * (feat(ca, "loudness", -10) + feat(cb, "loudness", -10));
      const moodSim =
        0.55 * clamp(1 - Math.abs(spValAvg - cValAvg) / 0.65, 0, 1) +
        0.45 * clamp(1 - Math.abs(spLoudAvg - cLoudAvg) / 14, 0, 1);

      const total = 100 * (0.28 * tempoSim + 0.24 * harmSim + 0.24 * energySim + 0.14 * texSim + 0.10 * moodSim);
      const verdict = total >= 80 ? "Strong" : (total >= 62 ? "Partial" : "Weak");
      results.push({
        key,
        bridge: br,
        ca,
        cb,
        score: Math.round(total * 10) / 10,
        verdict,
        spDeltaBpm: Math.round(spR.delta * 10) / 10,
        cDeltaBpm: Math.round(cR.delta * 10) / 10,
        spDeltaE: Math.round(spDE * 100) / 100,
        cDeltaE: Math.round(cDE * 100) / 100,
        breakdown: {
          tempo: Math.round(tempoSim * 100),
          harmonic: Math.round(harmSim * 100),
          energySlope: Math.round(energySim * 100),
          texture: Math.round(texSim * 100),
          moodLoud: Math.round(moodSim * 100)
        }
      });
    }
    results.sort((a, b) => b.score - a.score);
    return results;
  }

  function linearSlope(vals, dtSec) {
    const n = vals.length;
    if (n < 2) return 0;
    const xm = (n - 1) / 2;
    let ym = 0;
    for (let i = 0; i < n; i++) ym += vals[i];
    ym /= n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) {
      const dx = i - xm;
      num += dx * (vals[i] - ym);
      den += dx * dx;
    }
    return den > 1e-8 ? (num / den) / Math.max(dtSec, 0.05) : 0;
  }

  function extractSeries(mono, sr, startSec, durSec, bins = 24) {
    const s0 = clamp(Math.floor(startSec * sr), 0, Math.max(0, mono.length - 1));
    const s1 = clamp(Math.floor((startSec + durSec) * sr), s0 + 1, mono.length);
    const len = s1 - s0;
    const hop = Math.max(1, Math.floor(len / bins));
    const actualDur = len / sr;
    const dt = actualDur / bins;

    const alphaLow = 1.0 - Math.exp((-2 * Math.PI * 220) / sr);
    let lp = 0;
    const rmsDb = [], bassRatio = [], centroidHz = [], onsetFlux = [];
    let prevRms = 0;
    for (let b = 0; b < bins; b++) {
      const a = s0 + b * hop;
      const e = Math.min(s1, a + hop);
      const cnt = Math.max(1, e - a);
      let eTot = 1e-9, eLow = 0, zcr = 0, prev = mono[a];
      for (let i = a; i < e; i++) {
        const v = mono[i];
        lp += alphaLow * (v - lp);
        eTot += v * v;
        eLow += lp * lp;
        if ((v >= 0) !== (prev >= 0)) zcr++;
        prev = v;
      }
      const rms = Math.sqrt(eTot / cnt);
      rmsDb.push(Math.max(-48, 20 * Math.log10(Math.max(rms, 1e-4))));
      bassRatio.push(clamp(eLow / eTot, 0, 1));
      centroidHz.push(clamp(220 + (zcr / cnt) * sr * 0.55, 220, 6000));
      onsetFlux.push(b === 0 ? 0 : Math.max(0, rms - prevRms));
      prevRms = rms;
    }
    const mean = (arr) => arr.reduce((p, c) => p + c, 0) / Math.max(1, arr.length);
    const rmsMeanDb = mean(rmsDb);
    const slopeDbPerSec = linearSlope(rmsDb, dt);
    const bassMean = mean(bassRatio);
    const centroidMean = mean(centroidHz);
    const onsetMean = mean(onsetFlux);
    const profileLabel =
      slopeDbPerSec > 0.6 ? "build-up"
      : slopeDbPerSec < -0.6 ? "fade-out"
      : bassMean < 0.22 ? "sparse/vocal"
      : "steady-drop";

    return {
      rmsDb, bassRatio, centroidHz, onsetFlux,
      rmsMeanDb: Math.round(rmsMeanDb * 10) / 10,
      slopeDbPerSec: Math.round(slopeDbPerSec * 100) / 100,
      bassMean: Math.round(bassMean * 1000) / 1000,
      centroidMean: Math.round(centroidMean),
      onsetMean: Math.round(onsetMean * 1000) / 1000,
      durSec: Math.round(actualDur * 100) / 100,
      profileLabel
    };
  }

  const _bufCache = new Map();
  async function decodeMono(audioCtx, url) {
    if (_bufCache.has(url)) return _bufCache.get(url);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    const ab = await r.arrayBuffer();
    const buf = await audioCtx.decodeAudioData(ab.slice(0));
    const n = buf.length;
    const ch0 = buf.getChannelData(0);
    const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
    const mono = new Float32Array(n);
    for (let i = 0; i < n; i++) mono[i] = 0.5 * (ch0[i] + ch1[i]);
    const entry = { mono, sr: buf.sampleRate, dur: n / buf.sampleRate };
    if (_bufCache.size >= 10) _bufCache.delete(_bufCache.keys().next().value);
    _bufCache.set(url, entry);
    return entry;
  }

  async function analyzeMatchedCorpusBridge(match) {
    const AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) throw new Error("Web Audio unavailable");
    const ctx = new AC();
    try {
      const [aData, brData, bData] = await Promise.all([
        decodeMono(ctx, match.ca.audio_url),
        decodeMono(ctx, match.bridge.audio_url),
        decodeMono(ctx, match.cb.audio_url)
      ]);
      const sp = match.bridge.splice || {};
      const aEnd = sp.a_bridge_start_sec != null ? Math.min(aData.dur, sp.a_bridge_start_sec) : Math.max(0, aData.dur - 6);
      const aWin = Math.min(10, aEnd);
      const bStart = sp.b_resume_sec != null ? Math.min(bData.dur - 1, sp.b_resume_sec) : 0;
      const bWin = Math.min(10, Math.max(1, bData.dur - bStart));

      const tsA = extractSeries(aData.mono, aData.sr, Math.max(0, aEnd - aWin), aWin, 22);
      const tsBr = extractSeries(brData.mono, brData.sr, 0, brData.dur, 26);
      const tsB = extractSeries(bData.mono, bData.sr, bStart, bWin, 22);

      const seamJumpADb = Math.round((tsBr.rmsDb[0] - tsA.rmsDb[tsA.rmsDb.length - 1]) * 10) / 10;
      const seamJumpBDb = Math.round((tsB.rmsDb[0] - tsBr.rmsDb[tsBr.rmsDb.length - 1]) * 10) / 10;
      const bassGap = 0.5 * (Math.abs(tsBr.bassRatio[0] - tsA.bassRatio[tsA.bassRatio.length - 1]) + Math.abs(tsB.bassRatio[0] - tsBr.bassRatio[tsBr.bassRatio.length - 1]));
      const bassContinuityPct = Math.round(clamp((1 - bassGap * 1.4) * 100, 0, 100));
      const centroidShiftHz = Math.round(Math.abs(tsB.centroidMean - tsA.centroidMean));
      const avgOnsetAB = Math.max(1e-4, 0.5 * (tsA.onsetMean + tsB.onsetMean));
      const onsetContinuityPct = Math.round(clamp((1 - Math.abs(tsBr.onsetMean - avgOnsetAB) / avgOnsetAB) * 100, 0, 100));
      const avgRmsAB = 0.5 * (tsA.rmsMeanDb + tsB.rmsMeanDb);
      const energyRetentionPct = Math.round(clamp(Math.pow(10, (tsBr.rmsMeanDb - avgRmsAB) / 20) * 100, 0, 130));

      return {
        tsA, tsBr, tsB,
        metrics: {
          tailSlopeDbPerSec: tsA.slopeDbPerSec,
          bridgeSlopeDbPerSec: tsBr.slopeDbPerSec,
          headSlopeDbPerSec: tsB.slopeDbPerSec,
          seamJumpADb,
          seamJumpBDb,
          bassContinuityPct,
          centroidShiftHz,
          onsetContinuityPct,
          energyRetentionPct,
          tailProfile: tsA.profileLabel,
          headProfile: tsB.profileLabel
        }
      };
    } finally {
      try { await ctx.close(); } catch (_) {}
    }
  }

  function drawTimeSeriesCanvas(canvas, tsA, tsBr, tsB) {
    if (!canvas || !tsA || !tsBr || !tsB) return;
    const dpr = Math.min(2, global.devicePixelRatio || 1);
    const w = Math.max(280, canvas.clientWidth || 320);
    const h = 112;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext("2d");
    g.scale(dpr, dpr);

    g.fillStyle = "#0b1220";
    g.fillRect(0, 0, w, h);

    const nA = tsA.rmsDb.length, nM = tsBr.rmsDb.length, nB = tsB.rmsDb.length;
    const tot = nA + nM + nB;
    const xA = (nA / tot) * w;
    const xM = ((nA + nM) / tot) * w;

    // Highlight bridge zone
    g.fillStyle = "rgba(16, 185, 129, 0.11)";
    g.fillRect(xA, 0, xM - xA, h);

    // Subtle horizontal grid
    g.strokeStyle = "rgba(148, 163, 184, 0.12)";
    g.lineWidth = 1;
    for (let y = 24; y < h; y += 24) {
      g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke();
    }

    // Seam markers
    g.strokeStyle = "rgba(248, 250, 252, 0.35)";
    g.setLineDash([3, 3]);
    g.beginPath(); g.moveTo(xA, 0); g.lineTo(xA, h); g.stroke();
    g.beginPath(); g.moveTo(xM, 0); g.lineTo(xM, h); g.stroke();
    g.setLineDash([]);

    const rmsAll = tsA.rmsDb.concat(tsBr.rmsDb, tsB.rmsDb);
    const bassAll = tsA.bassRatio.concat(tsBr.bassRatio, tsB.bassRatio);
    const cenAll = tsA.centroidHz.concat(tsBr.centroidHz, tsB.centroidHz);

    function plot(arr, normFn, color, lw) {
      g.strokeStyle = color;
      g.lineWidth = lw;
      g.beginPath();
      for (let i = 0; i < arr.length; i++) {
        const x = (i / Math.max(1, arr.length - 1)) * w;
        const y = h - 14 - clamp(normFn(arr[i]), 0, 1) * (h - 30);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }

    plot(bassAll, (v) => v / 0.85, "#f59e0b", 1.6);            // Bass (<220Hz)
    plot(cenAll, (v) => (v - 220) / 3800, "#38bdf8", 1.5);     // Brightness
    plot(rmsAll, (v) => (v + 36) / 34, "#34d399", 2.1);        // RMS loudness

    g.font = "10px system-ui, sans-serif";
    g.fillStyle = "#cbd5e1";
    g.fillText("A tail", 5, 11);
    g.fillStyle = "#6ee7b7";
    g.fillText("Bridge", xA + 4, 11);
    g.fillStyle = "#cbd5e1";
    g.fillText("B head", xM + 4, 11);

    g.fillStyle = "#34d399"; g.fillText("RMS", 5, h - 3);
    g.fillStyle = "#f59e0b"; g.fillText("Bass<220Hz", 34, h - 3);
    g.fillStyle = "#38bdf8"; g.fillText("Brightness", 96, h - 3);
  }

  global.SoundBridgeCorpusMatcher = {
    camelotFit,
    tempoFit,
    matchPairToCorpus,
    analyzeMatchedCorpusBridge,
    drawTimeSeriesCanvas
  };
})(window);
