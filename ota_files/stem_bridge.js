/* SoundBridge v4: Continuous Full-Window Musical Arc (Calm Down -> Breathe -> Build Up).
 *
 * Instead of patching a tiny abrupt 2s hole between two hard cliffs, this shapes
 * the ENTIRE ~8s transition window as one cohesive DJ/AutoMix arc using 100% real
 * Song A and Song B audio:
 *   1. Snaps A's exit and B's entry toward the nearest clean beat/energy anchor.
 *   2. Phase 1 (Calm Down): Song A gradually exhales — silky 2-pole low-pass sweeps
 *      from full spectrum down to warm lows, easing energy gently into the pocket.
 *   3. Phase 2 (Breathe / Blend): Song A's softened, dark real echo dissolves into
 *      Song B's distant, low-passed real opening — bass swaps cleanly once so kicks
 *      never fight.
 *   4. Phase 3 (Build Up): Song B's filter smoothly opens (350 Hz -> 11 kHz) and
 *      its bass + energy rise seamlessly on an S-curve right to full full-track loudness.
 */
(function (global) {
  "use strict";

  function onePoleLP(x, cutoffHz, sr) {
    const a = 1.0 - Math.exp((-2.0 * Math.PI * cutoffHz) / sr);
    const y = new Float32Array(x.length);
    let acc = 0.0;
    for (let i = 0; i < x.length; i++) {
      acc += a * (x[i] - acc);
      y[i] = acc;
    }
    return y;
  }

  function rmsOf(x) {
    if (!x.length) return 0;
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return Math.sqrt(s / x.length);
  }

  function smoothstep(edge0, edge1, x) {
    const t = Math.max(0.0, Math.min(1.0, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
    return t * t * (3.0 - 2.0 * t);
  }

  /* Find a clean beat/low-energy boundary near targetIdx (avoids cutting mid-word/mid-kick). */
  function snapToBeatBoundary(wav, targetIdx, searchWinSamples, sr) {
    const frame = Math.max(256, Math.round(sr * 0.04));
    const lo = Math.max(frame, targetIdx - searchWinSamples);
    const hi = Math.min(wav.length - frame, targetIdx + searchWinSamples);
    if (hi <= lo) return Math.max(0, Math.min(wav.length, targetIdx));

    let bestIdx = targetIdx;
    let bestEnergy = Infinity;
    for (let i = lo; i <= hi; i += Math.floor(frame / 2)) {
      let e = 0;
      for (let j = i; j < i + frame; j++) e += wav[j] * wav[j];
      if (e < bestEnergy) {
        bestEnergy = e;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function separateElements(wav, sr) {
    const lp200 = onePoleLP(wav, 200.0, sr);
    const lp2200 = onePoleLP(wav, 2200.0, sr);
    const n = wav.length;
    const bass = new Float32Array(n);
    const mid = new Float32Array(n);
    const high = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      bass[i] = lp200[i];
      mid[i] = lp2200[i] - lp200[i];
      high[i] = wav[i] - lp2200[i];
    }
    const bassRms = rmsOf(bass);
    const midRms = rmsOf(mid);
    const highRms = rmsOf(high);
    const total = bassRms + midRms + highRms + 1e-6;
    return {
      bass, mid, high,
      profile: {
        bassRms, midRms, highRms,
        bassShare: bassRms / total,
        midShare: midRms / total,
        highShare: highRms / total
      }
    };
  }

  function planElementTransition(profA, profB, infoA, infoB) {
    const bOpensAiry = profB.bassShare < 0.28;
    const aEndsBassy = profA.bassShare > 0.34;
    const bassCenter = aEndsBassy && bOpensAiry ? 0.44 : (aEndsBassy ? 0.50 : 0.55);
    return {
      bassSwapCenter: bassCenter,
      summary:
        `Full-Window Arc (Calm → Breathe → Build) · ` +
        `${Math.round(infoA.bpm)}→${Math.round(infoB.bpm)} BPM · ` +
        `${infoA.key} → ${infoB.key} · Real audio only`
    };
  }

  /* Apply a smooth time-varying 2-pole low-pass sweep (exp Hz curve, zero ringing). */
  function sweepLowPass(buf, sr, freqAtU) {
    const n = buf.length;
    const out = new Float32Array(n);
    let lp1 = 0.0;
    let lp2 = 0.0;
    for (let i = 0; i < n; i++) {
      const u = i / Math.max(1, n - 1);
      const fc = freqAtU(u);
      const alpha = 1.0 - Math.exp((-2.0 * Math.PI * fc) / sr);
      lp1 += alpha * (buf[i] - lp1);
      lp2 += alpha * (lp1 - lp2);
      out[i] = lp2;
    }
    return out;
  }

  /* Build a gentle full-length Song A track segment (fading out naturally if past end). */
  function pullTrackA(audioA, endIdxA, totalLen, sr) {
    const buf = new Float32Array(totalLen);
    const startIdx = endIdxA - totalLen;
    const fadeTail = Math.max(256, Math.round(sr * 0.8));
    for (let i = 0; i < totalLen; i++) {
      const src = startIdx + i;
      if (src >= 0 && src < audioA.length) {
        buf[i] = audioA[src];
      }
    }
    // Gentle natural fade if track A ends early
    const avail = Math.min(totalLen, Math.max(0, audioA.length - Math.max(0, startIdx)));
    if (avail < totalLen) {
      const f = Math.min(fadeTail, avail);
      const startOff = Math.max(0, -startIdx);
      for (let i = 0; i < f; i++) {
        const idx = startOff + avail - f + i;
        if (idx >= 0 && idx < totalLen) buf[idx] *= 0.5 * (1.0 + Math.cos((Math.PI * i) / Math.max(1, f - 1)));
      }
    }
    return buf;
  }

  /* Build a gentle full-length Song B track segment aligned so B enters smoothly. */
  function pullTrackB(audioB, startIdxB, totalLen, sr) {
    const buf = new Float32Array(totalLen);
    const startOffset = Math.max(0, totalLen - (audioB.length - startIdxB));
    // We want B's audio to be audible during the build-up starting around 28% into the window
    const bStartInWindow = Math.round(totalLen * 0.28);
    const copyLen = Math.min(totalLen - bStartInWindow, Math.max(0, audioB.length - startIdxB));
    for (let i = 0; i < copyLen; i++) {
      buf[bStartInWindow + i] = audioB[startIdxB + i];
    }
    // Gentle 80 ms fade-in at B's very first sample in the window
    const fi = Math.min(Math.round(sr * 0.08), copyLen);
    for (let i = 0; i < fi; i++) {
      buf[bStartInWindow + i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / Math.max(1, fi - 1));
    }
    return buf;
  }

  function buildSymbolicStemBridge(audioA, audioB, activeEndA, activeStartB, s0, s1, numSamples, cfg, fft, window) {
    const sr = cfg.sample_rate;

    // 1. Gently snap A's exit & B's entry to nearest clean low-energy pocket (within ±0.35s)
    const snapWin = Math.round(sr * 0.35);
    const endA = snapToBeatBoundary(audioA, Math.min(audioA.length, activeEndA + Math.round(sr * 0.9)), snapWin, sr);
    const startB = snapToBeatBoundary(audioB, Math.max(0, activeStartB), snapWin, sr);

    // 2. Pull LONG overlapping segments across the entire ~8s window so it arcs smoothly!
    const rawA = pullTrackA(audioA, endA, numSamples, sr);
    const rawB = pullTrackB(audioB, startB, numSamples, sr);

    // Normalize both tracks to comparable listening loudness before shaping the arc
    const rmsA = rmsOf(rawA.subarray(0, Math.round(numSamples * 0.4)));
    const rmsB = rmsOf(rawB.subarray(Math.round(numSamples * 0.6), numSamples));
    const targetRms = Math.max(0.08, Math.min(0.24, 0.5 * (rmsA + rmsB)));
    if (rmsA > 1e-4) {
      const gA = Math.max(0.5, Math.min(2.0, targetRms / rmsA));
      for (let i = 0; i < numSamples; i++) rawA[i] *= gA;
    }
    if (rmsB > 1e-4) {
      const gB = Math.max(0.5, Math.min(2.0, targetRms / rmsB));
      for (let i = 0; i < numSamples; i++) rawB[i] *= gB;
    }

    // 3. Analyze context for UI + smart bass-swap position
    const GRADER = global.SoundBridgeGrader;
    const infoA = GRADER.analyzeSegment(rawA.subarray(0, s0), cfg, fft, window);
    const infoB = GRADER.analyzeSegment(rawB.subarray(s1, numSamples), cfg, fft, window);
    const elemA = separateElements(rawA, sr);
    const elemB = separateElements(rawB, sr);
    const plan = planElementTransition(elemA.profile, elemB.profile, infoA, infoB);

    // 4. Shape the silky 3-phase DJ Arc across the FULL window:
    //    Song A calms down: 10.5 kHz -> 550 Hz (starts exhaling around u=0.14!)
    const filtA = sweepLowPass(rawA, sr, (u) => {
      const t = smoothstep(0.14, 0.72, u);
      return 10500.0 * Math.pow(550.0 / 10500.0, t);
    });
    //    Song B builds up: 350 Hz -> 10.5 kHz (rises organically from u=0.28 -> u=0.86!)
    const filtB = sweepLowPass(rawB, sr, (u) => {
      const t = smoothstep(0.28, 0.86, u);
      return 350.0 * Math.pow(10500.0 / 350.0, t);
    });

    // Separate swept signals for crisp independent bass-swap (never muddy double-kick)
    const lowA = onePoleLP(filtA, 190.0, sr);
    const lowB = onePoleLP(filtB, 190.0, sr);

    // Add a subtle, warm darkened reverb tail strictly on Song A as it dissolves (u=0.35..0.75)
    const taps = [0.067, 0.119, 0.193, 0.277].map((d) => Math.round(sr * d));
    const tailA = new Float32Array(numSamples);
    for (let t = 0; t < taps.length; t++) {
      const d = taps[t];
      for (let i = d; i < numSamples; i++) tailA[i] += 0.22 * filtA[i - d];
    }
    const warmTailA = onePoleLP(tailA, 950.0, sr);

    // 5. Combine with continuous equal-power S-curves + natural calm/breathe/build envelope!
    const out = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
      const u = i / Math.max(1, numSamples - 1);

      // Mids/highs smoothly exhale A (0.18 -> 0.72) and build B (0.28 -> 0.80)
      const fadeOutA = Math.cos(0.5 * Math.PI * smoothstep(0.18, 0.72, u));
      const fadeInB = Math.sin(0.5 * Math.PI * smoothstep(0.28, 0.80, u));

      // Bass swaps tighter right at the breath point so two kicks never fight
      const bT = smoothstep(plan.bassSwapCenter - 0.14, plan.bassSwapCenter + 0.14, u);
      const loGainA = Math.cos(0.5 * Math.PI * bT);
      const loGainB = Math.sin(0.5 * Math.PI * bT);

      // Very gentle ~18% atmospheric breath at midpoint (makes the build-up FEEL rewarding!)
      const breathEnv = 1.0 - 0.18 * Math.sin(Math.PI * smoothstep(0.22, 0.78, u));
      const tailEnv = smoothstep(0.25, 0.50, u) * (1.0 - smoothstep(0.55, 0.84, u));

      const hiMidA = filtA[i] - lowA[i];
      const hiMidB = filtB[i] - lowB[i];

      out[i] =
        breathEnv * (fadeOutA * hiMidA + fadeInB * hiMidB + loGainA * lowA[i] + loGainB * lowB[i]) +
        0.28 * tailEnv * warmTailA[i];
    }

    // 6. Clean peak ceiling (zero clipping, zero distortion)
    let peak = 0;
    for (let i = 0; i < numSamples; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.96) {
      const g = 0.96 / peak;
      for (let i = 0; i < numSamples; i++) out[i] *= g;
    }

    return {
      wav: out,
      plan,
      profileA: elemA.profile,
      profileB: elemB.profile
    };
  }

  global.SoundBridgeV3 = {
    separateElements,
    planElementTransition,
    buildSymbolicStemBridge
  };
})(typeof window !== "undefined" ? window : globalThis);
