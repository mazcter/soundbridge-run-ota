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

  let _off8kCache = null;
  async function loadOffline8kIndex() {
    if (_off8kCache) return _off8kCache;
    const [binR, metaR] = await Promise.all([
      fetch("./data/corpus_8k_feats.bin"),
      fetch("./data/corpus_8k_meta.json")
    ]);
    if (!binR.ok || !metaR.ok) throw new Error("Offline 8K index missing");
    const feats = new Float32Array(await binR.arrayBuffer());
    const meta = await metaR.json();
    _off8kCache = { feats, count: meta.count || 0, tracks: meta.tracks || [] };
    return _off8kCache;
  }

  function camLabel(num, letBit) {
    return `${num}${letBit === 1 ? "B" : "A"}`;
  }

  function profileLbl(slope, bass) {
    if (slope > 0.55) return "build-up";
    if (slope < -0.55) return "fade-out";
    if (bass < 0.20) return "sparse/vocal";
    return "steady-drop";
  }

  async function searchOffline8kPairs(spA, spB, topK = 5) {
    const t0 = performance.now();
    const idx = await loadOffline8kIndex();
    const f = idx.feats, n = idx.count, D = 21;
    const pA = parseCamelot(spA.camelot) || { n: 0, l: "A" };
    const pB = parseCamelot(spB.camelot) || { n: 0, l: "A" };

    function nodeSim(sp, cp, i) {
      const o = i * D;
      const tFit = tempoFit(sp.bpm, f[o]);
      let cFit = 0.65;
      if (cp.n > 0) {
        const cn = idx.tracks[i][2], cl = idx.tracks[i][3] === 1 ? "B" : "A";
        const diff = Math.min((cn - cp.n + 12) % 12, (cp.n - cn + 12) % 12);
        if (diff === 0 && cl === cp.l) cFit = 1.0;
        else if (diff === 0) cFit = 0.90;
        else if (diff === 1 && cl === cp.l) cFit = 0.88;
        else if (diff === 1) cFit = 0.72;
        else if (diff === 2 && cl === cp.l) cFit = 0.68;
        else cFit = 0.35;
      }
      const eFit = clamp(1 - Math.abs(f[o + 2] - feat(sp, "energy", 0.65)) / 0.50, 0, 1);
      const dFit = clamp(1 - Math.abs(f[o + 5] - feat(sp, "danceability", 0.65)) / 0.55, 0, 1);
      const aFit = clamp(1 - Math.abs(f[o + 6] - feat(sp, "acousticness", 0.25)) / 0.65, 0, 1);
      const vFit = clamp(1 - Math.abs(f[o + 7] - feat(sp, "valence", 0.50)) / 0.60, 0, 1);
      const lFit = clamp(1 - Math.abs(f[o + 3] - feat(sp, "loudness", -10)) / 14, 0, 1);
      return 0.30 * tFit + 0.26 * cFit + 0.22 * eFit + 0.22 * (0.35 * dFit + 0.30 * aFit + 0.20 * vFit + 0.15 * lFit);
    }

    const simA = new Float32Array(n), simB = new Float32Array(n);
    const ordA = new Array(n), ordB = new Array(n);
    for (let i = 0; i < n; i++) {
      simA[i] = nodeSim(spA, pA, i);
      simB[i] = nodeSim(spB, pB, i);
      ordA[i] = i; ordB[i] = i;
    }
    ordA.sort((a, b) => simA[b] - simA[a]);
    ordB.sort((a, b) => simB[b] - simB[a]);
    const topA = ordA.slice(0, Math.min(26, n));
    const topB = ordB.slice(0, Math.min(26, n));
    const spDE = feat(spB, "energy", 0.65) - feat(spA, "energy", 0.65);
    const spDBpm = bestBpmRatio(spA.bpm, spB.bpm).delta;

    const pairs = [];
    for (const ia of topA) {
      const oa = ia * D;
      for (const ib of topB) {
        if (ia === ib) continue;
        const ob = ib * D;
        const cDBpm = bestBpmRatio(f[oa], f[ob]).delta;
        const cDE = f[ob + 2] - f[oa + 2];
        const dBpmFit = clamp(1 - Math.abs(spDBpm - cDBpm) / 28, 0, 1);
        const dEFit = (spDE * cDE >= -0.005) ? clamp(1 - Math.abs(spDE - cDE) / 0.45, 0, 1) : clamp(0.45 - Math.abs(spDE - cDE), 0, 0.45);
        const deltaFit = 0.5 * dBpmFit + 0.5 * dEFit;

        const rmsJump = f[ob + 10] - f[oa + 15];
        const rmsCont = clamp(1 - Math.abs(rmsJump) / 14, 0, 1);
        const bassCont = clamp(1 - Math.abs(f[ob + 12] - f[oa + 17]) / 0.45, 0, 1);
        const cenShift = Math.abs(f[ob + 13] - f[oa + 18]);
        const cenCont = clamp(1 - cenShift / 2400, 0, 1);
        const onCont = clamp(1 - Math.abs(f[ob + 14] - f[oa + 20]) / Math.max(1.5, f[oa + 20], f[ob + 14]), 0, 1);
        const seamTs = 0.30 * rmsCont + 0.28 * bassCont + 0.22 * cenCont + 0.20 * onCont;
        const score = 100 * (0.55 * 0.5 * (simA[ia] + simB[ib]) + 0.20 * deltaFit + 0.25 * seamTs);
        const ta = idx.tracks[ia], tb = idx.tracks[ib];
        pairs.push({
          index_a: ia, index_b: ib,
          path_a: ta[5], path_b: tb[5],
          title_a: ta[0], title_b: tb[0],
          bpm_a: ta[1], bpm_b: tb[1],
          camelot_a: camLabel(ta[2], ta[3]), camelot_b: camLabel(tb[2], tb[3]),
          dur_a: ta[4], dur_b: tb[4],
          energy_a: Math.round(f[oa + 2] * 100) / 100,
          energy_b: Math.round(f[ob + 2] * 100) / 100,
          c_delta_bpm: Math.round(cDBpm * 10) / 10,
          c_delta_e: Math.round(cDE * 100) / 100,
          tail_profile: profileLbl(f[oa + 16], f[oa + 17]),
          head_profile: profileLbl(f[ob + 11], f[ob + 12]),
          score: Math.round(score * 10) / 10,
          verdict: score >= 82 ? "Strong" : (score >= 70 ? "Good" : (score >= 58 ? "Partial" : "Weak")),
          breakdown: {
            match_a: Math.round(simA[ia] * 100),
            match_b: Math.round(simB[ib] * 100),
            delta_fit: Math.round(deltaFit * 100),
            seam_ts: Math.round(seamTs * 100),
            bass_cont: Math.round(bassCont * 100),
            brightness_shift_hz: Math.round(cenShift),
            onset_cont: Math.round(onCont * 100),
            rms_jump_db: Math.round(rmsJump * 10) / 10
          }
        });
      }
    }
    pairs.sort((a, b) => b.score - a.score);
    const picked = [], uA = new Set(), uB = new Set();
    for (const p of pairs) {
      if (uA.has(p.index_a) || uB.has(p.index_b)) continue;
      picked.push(p); uA.add(p.index_a); uB.add(p.index_b);
      if (picked.length >= topK) break;
    }
    return {
      ok: true,
      offline: true,
      corpus_count: n,
      possible_pairs: n * Math.max(0, n - 1),
      search_ms: Math.round((performance.now() - t0) * 10) / 10,
      matches: picked
    };
  }

  async function findOffline8kBridgeSongs(spA, spB, topK = 5) {
    const t0 = performance.now();
    const idx = await loadOffline8kIndex();
    const f = idx.feats, n = idx.count, D = 21;
    const pA = parseCamelot(spA.camelot) || { n: 0, l: "A" };
    const pB = parseCamelot(spB.camelot) || { n: 0, l: "A" };
    const eA = feat(spA, "energy", 0.65), eB = feat(spB, "energy", 0.65);
    const dDbTarget = (feat(spB, "loudness", -22 + 16 * eB) - feat(spA, "loudness", -22 + 16 * eA));
    const avgD = 0.5 * (feat(spA, "danceability", 0.65) + feat(spB, "danceability", 0.65));
    const avgAc = 0.5 * (feat(spA, "acousticness", 0.25) + feat(spB, "acousticness", 0.25));
    const avgV = 0.5 * (feat(spA, "valence", 0.50) + feat(spB, "valence", 0.50));

    function cFit(cp, i) {
      if (cp.n === 0) return 0.65;
      const cn = idx.tracks[i][2], cl = idx.tracks[i][3] === 1 ? "B" : "A";
      const d = Math.min((cn - cp.n + 12) % 12, (cp.n - cn + 12) % 12);
      if (d === 0 && cl === cp.l) return 1.0;
      if (d === 0) return 0.90;
      if (d === 1 && cl === cp.l) return 0.88;
      if (d === 1) return 0.72;
      if (d === 2 && cl === cp.l) return 0.68;
      return 0.35;
    }

    const scored = new Float32Array(n);
    const ord = new Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * D;
      const tA = tempoFit(spA.bpm, f[o]), tB = tempoFit(spB.bpm, f[o]);
      const kA = cFit(pA, i), kB = cFit(pB, i);
      const eH = clamp((f[o + 10] + 28) / 22, 0, 1), eT = clamp((f[o + 15] + 28) / 22, 0, 1);
      const eFA = clamp(1 - Math.abs(eH - eA) / 0.50, 0, 1), eFB = clamp(1 - Math.abs(eT - eB) / 0.50, 0, 1);
      const tex = 0.40 * clamp(1 - Math.abs(f[o + 5] - avgD) / 0.55, 0, 1)
        + 0.35 * clamp(1 - Math.abs(f[o + 6] - avgAc) / 0.65, 0, 1)
        + 0.25 * clamp(1 - Math.abs(f[o + 7] - avgV) / 0.60, 0, 1);
      const mDDb = f[o + 15] - f[o + 10];
      const traj = (Math.abs(dDbTarget) < 1.2 || mDDb * dDbTarget >= -0.5)
        ? clamp(1 - Math.abs(mDDb - dDbTarget) / 9, 0, 1)
        : clamp(0.45 - Math.abs(mDDb - dDbTarget) / 16, 0, 0.45);
      const alive = clamp((Math.min(f[o + 10], f[o + 15]) + 32) / 14, 0.15, 1.0);
      scored[i] = (0.16 * tA + 0.16 * tB + 0.15 * kA + 0.15 * kB + 0.10 * eFA + 0.10 * eFB + 0.10 * tex + 0.08 * traj) * (0.72 + 0.28 * alive);
      ord[i] = i;
    }
    ord.sort((a, b) => scored[b] - scored[a]);
    const matches = ord.slice(0, Math.max(1, topK)).map((i) => {
      const o = i * D, tr = idx.tracks[i], sc = Math.round(scored[i] * 1000) / 10;
      const dDb = Math.round((f[o + 15] - f[o + 10]) * 10) / 10;
      return {
        index: i, title: tr[0], bpm: tr[1], camelot: camLabel(tr[2], tr[3]),
        duration_sec: tr[4], path: tr[5], energy: Math.round(f[o + 2] * 100) / 100,
        arc: dDb > 1.5 ? "build-up" : (dDb < -1.5 ? "cooldown" : "steady-groove"),
        d_db: dDb, score: sc,
        verdict: sc >= 82 ? "Strong" : (sc >= 70 ? "Good" : (sc >= 58 ? "Partial" : "Weak"))
      };
    });
    return { ok: true, offline: true, corpus_count: n, search_ms: Math.round((performance.now() - t0) * 10) / 10, matches };
  }

  global.SoundBridgeCorpusMatcher = {
    camelotFit,
    tempoFit,
    matchPairToCorpus,
    searchOffline8kPairs,
    findOffline8kBridgeSongs,
    analyzeMatchedCorpusBridge,
    drawTimeSeriesCanvas
  };
})(window);
