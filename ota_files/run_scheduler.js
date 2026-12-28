/* SoundBridge Run — Adaptive Song Queue, Zone Inference & Cadence-Lock Scheduler.
 * Works 100% offline in Android Chrome & desktop browsers.
 */
(function (global) {
  "use strict";

  const ZONE_META = {
    1: { name: "Warm-up / Recovery", short: "Z1", targetCadence: 148, targetEnergy: 0.30, paceLabel: "7:00+ /km", color: "#60a5fa" },
    2: { name: "Easy Aerobic",       short: "Z2", targetCadence: 162, targetEnergy: 0.46, paceLabel: "6:00–7:00 /km", color: "#34d399" },
    3: { name: "Steady Tempo",       short: "Z3", targetCadence: 170, targetEnergy: 0.62, paceLabel: "5:15–6:00 /km", color: "#fbbf24" },
    4: { name: "Threshold Push",     short: "Z4", targetCadence: 178, targetEnergy: 0.78, paceLabel: "4:30–5:15 /km", color: "#f97316" },
    5: { name: "All-Out Sprint",     short: "Z5", targetCadence: 188, targetEnergy: 0.92, paceLabel: "< 4:30 /km", color: "#f43f5e" }
  };

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function camelotFit(a, b) {
    if (!a || !b) return 0.6;
    const ma = String(a).match(/^(\d+)([AB])$/i);
    const mb = String(b).match(/^(\d+)([AB])$/i);
    if (!ma || !mb) return 0.6;
    const na = parseInt(ma[1], 10), la = ma[2].toUpperCase();
    const nb = parseInt(mb[1], 10), lb = mb[2].toUpperCase();
    const dist = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
    if (dist === 0 && la === lb) return 1.0;
    if (dist === 0 && la !== lb) return 0.9;
    if (dist === 1 && la === lb) return 0.88;
    if (dist === 2 && la === lb) return 0.65;
    return 0.35;
  }

  /** Sample drawn curve [{x:0..1, zone:1..5}, ...] at normalized progress t in [0,1]. */
  function sampleCurve(points, t) {
    if (!points || !points.length) return 2.5;
    const u = clamp(t, 0, 1);
    const sorted = points.slice().sort((a, b) => a.x - b.x);
    if (u <= sorted[0].x) return clamp(sorted[0].zone, 1, 5);
    if (u >= sorted[sorted.length - 1].x) return clamp(sorted[sorted.length - 1].zone, 1, 5);
    for (let i = 0; i < sorted.length - 1; i++) {
      const p0 = sorted[i], p1 = sorted[i + 1];
      if (u >= p0.x && u <= p1.x) {
        const frac = (u - p0.x) / Math.max(1e-5, p1.x - p0.x);
        return clamp(p0.zone + (p1.zone - p0.zone) * frac, 1, 5);
      }
    }
    return 2.5;
  }

  /** Infer runner's live intensity zone (1..5) from pace (min/km) & cadence (spm). */
  function inferActualZone(paceMinKm, cadenceSpm) {
    let zPace = 2.5;
    if (paceMinKm && isFinite(paceMinKm) && paceMinKm > 2.5 && paceMinKm < 15.0) {
      zPace = clamp(1.0 + ((7.5 - paceMinKm) / 3.5) * 4.0, 1.0, 5.0);
    }
    let zCad = zPace;
    if (cadenceSpm && isFinite(cadenceSpm) && cadenceSpm > 100 && cadenceSpm < 230) {
      zCad = clamp(1.0 + ((cadenceSpm - 146.0) / 42.0) * 4.0, 1.0, 5.0);
    }
    return 0.62 * zPace + 0.38 * zCad;
  }

  /** Re-anchor the remaining curve smoothly from where the runner ACTUALLY stands right now.
   *  Returns clear motivation & coaching basis so the user sees exact real-time logic.
   */
  function inferAdaptiveTarget(points, progress, actualZone) {
    const rawTarget = sampleCurve(points, progress);
    const lookAhead = sampleCurve(points, clamp(progress + 0.08, 0, 1));
    const gap = lookAhead - actualZone;
    // Gently pull the runner toward the drawn line without whiplash
    const coachStep = clamp(gap * 0.62, -1.0, 1.0);
    const desiredZone = clamp(actualZone + coachStep, 1.0, 5.0);
    const desiredEnergy = clamp(0.18 + (desiredZone - 1.0) * 0.19, 0.20, 0.96);
    const desiredCadence = 148 + (desiredZone - 1.0) * 10.0;

    // Motivation index: 50% = steady maintenance, >60% = push/boost, <40% = ease down/recover
    const motivationPct = Math.round(clamp(50 + gap * 28, 8, 98));
    let status, actionMode, basisText;
    if (gap > 0.35) {
      status = gap > 1.0 ? "Big Push Needed" : "Push Up Gently";
      actionMode = "push";
      basisText = `Below curve by ${gap.toFixed(1)} zone → boosting high-energy & faster cadence`;
    } else if (gap < -0.35) {
      status = gap < -1.0 ? "Cool Down Now" : "Ease Down Slightly";
      actionMode = "ease";
      basisText = `Above curve by ${Math.abs(gap).toFixed(1)} zone → favoring calmer groove & lower BPM`;
    } else {
      status = "Locked On Line";
      actionMode = "hold";
      basisText = `Within ±0.35 zone of target → optimizing harmonic key & cadence lock`;
    }

    return {
      rawTarget,
      lookAhead,
      actualZone,
      delta: gap,
      gap,
      coachStep,
      desiredZone,
      desiredEnergy,
      desiredCadence,
      motivationPct,
      actionMode,
      status,
      basisText
    };
  }

  /** Match natural full/double/half-time BPM to cadence WITHOUT altering playback speed. */
  function computeTempoNudge(trackBpm, targetCadence) {
    if (!trackBpm || trackBpm < 40) return { rate: 1.0, pct: 0.0, matchedBpm: trackBpm || 120, baseCadenceBpm: trackBpm || 120 };
    const cands = [trackBpm, trackBpm * 2.0, trackBpm * 0.5];
    const best = cands.reduce((prev, cur) =>
      Math.abs(cur - targetCadence) < Math.abs(prev - targetCadence) ? cur : prev
    );
    return {
      rate: 1.0,
      pct: 0.0,
      matchedBpm: Math.round(best * 10) / 10,
      baseCadenceBpm: Math.round(best * 10) / 10
    };
  }

  /** Rank ALL unused songs dynamically with an explicit per-factor breakdown. */
  function rankTracks(tracks, usedSet, currentTrack, plan) {
    const curKey = currentTrack ? (currentTrack.index != null ? currentTrack.index : currentTrack.id) : null;
    const candidates = tracks.filter((t) => {
      const k = t.index != null ? t.index : t.id;
      return k !== curKey && !usedSet.has(k);
    });
    if (!candidates.length) return [];

    // Compute pool min/max energy so motivation shifts remain crisp even across tight playlists
    const energies = candidates.map((t) => (t.features && t.features.energy != null ? t.features.energy : 0.65));
    const minE = Math.min(...energies);
    const maxE = Math.max(...energies);
    const spanE = Math.max(0.06, maxE - minE);

    const ranked = candidates.map((tr) => {
      const f = tr.features || {};
      const energy = f.energy != null ? f.energy : (0.2 + ((tr.zone || 3) - 1) * 0.18);
      const runability = f.runability != null ? f.runability : 0.6;
      const dance = f.danceability != null ? f.danceability : 0.55;
      const relEnergy = (energy - minE) / spanE; // 0 = calmest track left, 1 = most intense track left

      const energyFit = Math.max(0, 1.0 - Math.abs(energy - plan.desiredEnergy) / 0.50);
      const zoneFit = Math.max(0, 1.0 - Math.abs((tr.zone || 3) - plan.desiredZone) / 3.0);
      const nudge = computeTempoNudge(tr.bpm, plan.desiredCadence);
      const cadDiff = Math.abs(nudge.baseCadenceBpm - plan.desiredCadence);
      const cadFit = Math.max(0, 1.0 - cadDiff / 36.0);
      const keyScore = currentTrack ? camelotFit(currentTrack.camelot, tr.camelot) : 0.85;

      // Dynamic motivation tilt: pushes energetic tracks UP when behind curve,
      // and promotes steadier/lower-BPM tracks UP when above curve!
      const pushStrength = clamp(plan.gap / 1.4, -1.0, 1.0);
      const cadNorm = clamp((nudge.baseCadenceBpm - 120.0) / 55.0, 0.0, 1.0);
      const driveFactor = 0.65 * relEnergy + 0.35 * cadNorm;
      const motivationTilt = pushStrength * (driveFactor - 0.5) * 0.34; // up to ±17 pts swing

      // Genre/vibe continuity bonus if AudioSet tags overlap
      let tagBonus = 0.0;
      if (currentTrack && currentTrack.tags && tr.tags && currentTrack.tags.length && tr.tags.length) {
        const sA = new Set(currentTrack.tags.map((x) => x.toLowerCase()));
        const shared = tr.tags.filter((x) => sA.has(x.toLowerCase())).length;
        tagBonus = Math.min(0.10, shared * 0.05);
      }

      const rawScore =
        0.26 * energyFit +
        0.22 * cadFit +
        0.14 * zoneFit +
        0.16 * keyScore +
        0.12 * (0.6 * runability + 0.4 * dance) +
        tagBonus +
        motivationTilt;

      const score = Math.round(clamp(rawScore, 0.01, 0.999) * 1000) / 10;

      const whyParts = [];
      if (plan.actionMode === "push" && relEnergy >= 0.6) whyParts.push("High-energy boost");
      else if (plan.actionMode === "ease" && relEnergy <= 0.4) whyParts.push("Calmer recovery pick");
      else whyParts.push(plan.status);
      whyParts.push(`E ${Math.round(energy * 100)}%`);
      whyParts.push(`${nudge.matchedBpm} spm (${nudge.pct >= 0 ? "+" : ""}${nudge.pct}%)`);
      if (currentTrack && tr.camelot) whyParts.push(`${currentTrack.camelot}→${tr.camelot}`);
      else if (tr.camelot) whyParts.push(tr.camelot);

      return {
        track: tr,
        key: tr.index != null ? tr.index : tr.id,
        score,
        nudge,
        breakdown: {
          energyPct: Math.round(energyFit * 100),
          cadencePct: Math.round(cadFit * 100),
          zonePct: Math.round(zoneFit * 100),
          keyPct: Math.round(keyScore * 100),
          motivationPts: Math.round(motivationTilt * 1000) / 10,
          relEnergy: Math.round(relEnergy * 100)
        },
        reason: whyParts.join(" · ")
      };
    });

    ranked.sort((a, b) => b.score - a.score);
    return ranked;
  }

  /** Choose the single best next song from unused tracks based on live curve + cadence + key. */
  function pickNextTrack(tracks, usedSet, currentTrack, plan) {
    const ranked = rankTracks(tracks, usedSet, currentTrack, plan);
    return ranked.length ? ranked[0] : null;
  }

  /** Lightweight preset curves for 1-tap run planning. */
  const PRESETS = {
    easy_z2:     [{ x: 0, zone: 1.3 }, { x: 0.14, zone: 2.0 }, { x: 0.84, zone: 2.2 }, { x: 1, zone: 1.2 }],
    pyramid:     [{ x: 0, zone: 1.2 }, { x: 0.25, zone: 2.5 }, { x: 0.50, zone: 4.0 }, { x: 0.78, zone: 2.5 }, { x: 1, zone: 1.2 }],
    intervals:   [{ x: 0, zone: 1.4 }, { x: 0.18, zone: 2.2 }, { x: 0.30, zone: 4.4 }, { x: 0.44, zone: 2.0 }, { x: 0.58, zone: 4.6 }, { x: 0.72, zone: 2.0 }, { x: 0.86, zone: 4.2 }, { x: 1, zone: 1.3 }],
    progressive: [{ x: 0, zone: 1.3 }, { x: 0.30, zone: 2.3 }, { x: 0.62, zone: 3.3 }, { x: 0.86, zone: 4.4 }, { x: 1, zone: 2.0 }]
  };

  global.SoundBridgeRun = {
    ZONE_META,
    PRESETS,
    clamp,
    camelotFit,
    sampleCurve,
    inferActualZone,
    inferAdaptiveTarget,
    computeTempoNudge,
    rankTracks,
    pickNextTrack
  };
})(window);
