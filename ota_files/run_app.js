/* SoundBridge Run — Gapless Hardware-Clock Adaptive DJ & Native Android AI Engine.
 *
 * Key architecture:
 *   - ONE unified Web Audio AudioContext mixer (GaplessEngine) with equal-power
 *     setValueCurveAtTime crossfades & master limiter -> ZERO cuts, ZERO seek lag!
 *   - Duration Gate: > 60s songs run full local AI (PolicyRanker + DirectorNet +
 *     on-device BPM/Key/Chroma analyzer); <= 60s clips use fast lightweight algo.
 *   - Taste Personalities (auto, dj, carnatic, acoustic, cinematic) + local 👍/👎 learning.
 *   - Rolling 20s pace/cadence average reshuffles the queue dynamically at original BPM.
 *   - Interactive OpenStreetMap + live Android GPS + accelerometer cadence + GPX export.
 */
(function () {
  "use strict";

  const R = window.SoundBridgeRun;
  const G = window.SoundBridgeGapless;
  const AI = window.SoundBridgeOnDeviceAI;
  const AZ = window.SoundBridgeAnalyzer;
  const HISTORY_KEY = "soundbridge_run_history_v1";
  const OFFLINE_CACHE_NAME = "soundbridge-offline-audio-v1";
  const AVG_WINDOW_MS = 20000;
  const LOCK_WINDOW_SEC = 3.0;

  const el = {
    statDist: document.getElementById("statDist"),
    statPace: document.getElementById("statPace"),
    statCad: document.getElementById("statCad"),
    statZone: document.getElementById("statZone"),
    startRunBtn: document.getElementById("startRunBtn"),
    jumpBridgeBtn: document.getElementById("jumpBridgeBtn"),
    nextSongBtn: document.getElementById("nextSongBtn"),
    stopRunBtn: document.getElementById("stopRunBtn"),
    simModeChk: document.getElementById("simModeChk"),
    simControls: document.getElementById("simControls"),
    simPaceRange: document.getElementById("simPaceRange"),
    simPaceVal: document.getElementById("simPaceVal"),
    simCadRange: document.getElementById("simCadRange"),
    simCadVal: document.getElementById("simCadVal"),
    runStatePill: document.getElementById("runStatePill"),
    coachStatus: document.getElementById("coachStatus"),
    curveCanvas: document.getElementById("curveCanvas"),
    goalMinSelect: document.getElementById("goalMinSelect"),
    mapCanvas: document.getElementById("mapCanvas"),
    mapZoomInBtn: document.getElementById("mapZoomInBtn"),
    mapZoomOutBtn: document.getElementById("mapZoomOutBtn"),
    mapLocateBtn: document.getElementById("mapLocateBtn"),
    mapFitBtn: document.getElementById("mapFitBtn"),
    mapThemeBtn: document.getElementById("mapThemeBtn"),
    gpsStatus: document.getElementById("gpsStatus"),
    coordText: document.getElementById("coordText"),
    cacheMapBtn: document.getElementById("cacheMapBtn"),
    saveOfflineBtn: document.getElementById("saveOfflineBtn"),
    offlineStatus: document.getElementById("offlineStatus"),
    elapsedText: document.getElementById("elapsedText"),
    packStatus: document.getElementById("packStatus"),
    npTitle: document.getElementById("npTitle"),
    npReason: document.getElementById("npReason"),
    npBridgeMeta: document.getElementById("npBridgeMeta"),
    playheadPill: document.getElementById("playheadPill"),
    trackBar: document.getElementById("trackBar"),
    trackRange: document.getElementById("trackRange"),
    trackFill: document.getElementById("trackFill"),
    trackThumb: document.getElementById("trackThumb"),
    bridgeMarker: document.getElementById("bridgeMarker"),
    seekBackBtn: document.getElementById("seekBackBtn"),
    seekFwdBtn: document.getElementById("seekFwdBtn"),
    seekMidBtn: document.getElementById("seekMidBtn"),
    seekOutroBtn: document.getElementById("seekOutroBtn"),
    playSectionSelect: document.getElementById("playSectionSelect"),
    customRangeRow: document.getElementById("customRangeRow"),
    clipStartRange: document.getElementById("clipStartRange"),
    clipEndRange: document.getElementById("clipEndRange"),
    clipStartVal: document.getElementById("clipStartVal"),
    clipEndVal: document.getElementById("clipEndVal"),
    basisModePill: document.getElementById("basisModePill"),
    motivationVal: document.getElementById("motivationVal"),
    motFill: document.getElementById("motFill"),
    basisExplain: document.getElementById("basisExplain"),
    avgWindowText: document.getElementById("avgWindowText"),
    flushAvgBtn: document.getElementById("flushAvgBtn"),
    bridgeStatePill: document.getElementById("bridgeStatePill"),
    aiModelStatus: document.getElementById("aiModelStatus"),
    djEngineSelect: document.getElementById("djEngineSelect"),
    personalitySelect: document.getElementById("personalitySelect"),
    voteStatus: document.getElementById("voteStatus"),
    voteGoodBtn: document.getElementById("voteGoodBtn"),
    voteBadBtn: document.getElementById("voteBadBtn"),
    bridgeDetail: document.getElementById("bridgeDetail"),
    lastShiftText: document.getElementById("lastShiftText"),
    loadPackBtn: document.getElementById("loadPackBtn"),
    phoneFilesInput: document.getElementById("phoneFilesInput"),
    demoTracksBtn: document.getElementById("demoTracksBtn"),
    queueList: document.getElementById("queueList"),
    historyList: document.getElementById("historyList"),
    exportGpxBtn: document.getElementById("exportGpxBtn")
  };

  const state = {
    running: false,
    curve: R.PRESETS.easy_z2.slice(),
    drawing: false,
    tracks: [],
    used: new Set(),
    current: null,
    lastTopKey: null,
    promotedKey: null,
    promotedUntil: 0,
    armed: null,            // { fromKey, toKey, pick, meta, bridgeBuf, nextBuf, scheduled, locked }
    pendingBridgeKey: null,
    desiredNextKey: null,
    stableTimer: null,
    lastRecipeId: null,
    phase: "idle",          // "idle" | "track" | "bridging"
    monitorTimer: null,
    timer: null,
    wakeLock: null,
    watchId: null,
    motionHandler: null,
    stepTimes: [],
    startTimeMs: 0,
    elapsedSec: 0,
    distKm: 0,
    paceMinKm: 5.75,
    cadenceSpm: 168,
    actualZone: 2.5,
    zoneSamples: [],
    scrubbing: false,
    route: [],
    currentPos: null,
    homeLat: 12.9716,
    homeLon: 77.5946,
    map: null,
    songLog: [],
    simAngle: 0,
    offlineBridges: null,
    serverPackLoaded: false,
    demoOscTimer: null
  };

  const trackKey = (tr) => (tr && tr.index != null ? tr.index : (tr ? tr.id : null));
  const setPill = (node, text, cls) => { if (node) { node.textContent = text; node.className = `pill ${cls || ""}`.trim(); } };

  function fmtPace(p) {
    if (!p || !isFinite(p) || p > 18 || p < 2) return "--:--";
    const m = Math.floor(p), s = Math.round((p - m) * 60);
    return `${m}:${String(s === 60 ? 0 : s).padStart(2, "0")}`;
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60), h = Math.floor(m / 60);
    return h > 0
      ? `${h}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function haversineKm(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  // ---- Rolling 20s Effort Average ----
  function recordEffortSample(pace, cad, zone, nowMs = Date.now()) {
    state.zoneSamples.push({ tMs: nowMs, pace, cad, zone });
    const cutoff = nowMs - AVG_WINDOW_MS;
    if (state.zoneSamples.length > 1) state.zoneSamples = state.zoneSamples.filter((s) => s.tMs >= cutoff);
  }

  function flushAvgToCurrent() {
    const now = Date.now();
    state.zoneSamples = [
      { tMs: now - 19000, pace: state.paceMinKm, cad: state.cadenceSpm, zone: state.actualZone },
      { tMs: now - 10000, pace: state.paceMinKm, cad: state.cadenceSpm, zone: state.actualZone },
      { tMs: now, pace: state.paceMinKm, cad: state.cadenceSpm, zone: state.actualZone }
    ];
    evaluateLiveAdaptation(true);
  }

  function getAvg20() {
    const now = Date.now(), cutoff = now - AVG_WINDOW_MS;
    const list = state.zoneSamples.filter((s) => s.tMs >= cutoff);
    if (!list.length) return { avgPace: state.paceMinKm, avgCad: state.cadenceSpm, avgZone: state.actualZone, spanSec: 0 };
    let sp = 0, sc = 0, sz = 0;
    for (const s of list) { sp += s.pace; sc += s.cad; sz += s.zone; }
    const n = list.length;
    return { avgPace: sp / n, avgCad: sc / n, avgZone: sz / n, spanSec: Math.min(20, Math.round((now - list[0].tMs) / 1000)) };
  }

  function computeClipBounds(dur) {
    const d = Math.max(0, Number(dur) || 0);
    if (d <= 1) return { startSec: 0, endSec: d, usesNaturalEnd: true };
    const mode = el.playSectionSelect ? el.playSectionSelect.value : "full";
    if (mode === "drop_30_120") {
      const s = Math.min(30, d * 0.18), e = Math.max(s + 5, Math.min(120, d * 0.92));
      return { startSec: s, endSec: Math.min(d, e), usesNaturalEnd: e >= d - 2 };
    }
    if (mode === "chorus_40_80") return { startSec: d * 0.40, endSec: d * 0.80, usesNaturalEnd: false };
    if (mode === "short_45") {
      const s = d * 0.35, e = Math.min(d, s + 45);
      return { startSec: s, endSec: e, usesNaturalEnd: e >= d - 2 };
    }
    if (mode === "last_40") return { startSec: Math.max(0, d - 40), endSec: d, usesNaturalEnd: true };
    if (mode === "custom") {
      const sp = Math.max(0, Math.min(90, parseInt(el.clipStartRange.value, 10) || 0));
      const ep = Math.max(sp + 5, Math.min(100, parseInt(el.clipEndRange.value, 10) || 100));
      return { startSec: d * (sp / 100), endSec: d * (ep / 100), usesNaturalEnd: ep >= 98 };
    }
    return { startSec: 0, endSec: d, usesNaturalEnd: true };
  }

  function getPlan() {
    const goalSec = Math.max(60, parseInt(el.goalMinSelect.value, 10) * 60);
    const prog = R.clamp(state.elapsedSec / goalSec, 0, 1);
    const avg = getAvg20();
    return { prog, avg, ...R.inferAdaptiveTarget(state.curve, prog, avg.avgZone) };
  }

  // ---- Drawable Intensity Curve Canvas ----
  function drawCurve() {
    const c = el.curveCanvas, ctx = c.getContext("2d"), W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);
    const colors = ["rgba(244,63,94,0.13)", "rgba(249,115,22,0.13)", "rgba(251,191,36,0.11)", "rgba(52,211,153,0.13)", "rgba(96,165,250,0.13)"];
    for (let i = 0; i < 5; i++) {
      const y = (i / 5) * H;
      ctx.fillStyle = colors[i]; ctx.fillRect(0, y, W, H / 5);
      ctx.strokeStyle = "rgba(148,163,184,0.14)";
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      ctx.fillStyle = "rgba(226,232,240,0.72)"; ctx.font = "bold 11px system-ui"; ctx.fillText(`Z${5 - i}`, 8, y + 16);
    }
    const xTo = (x) => x * W, zTo = (z) => H - ((R.clamp(z, 1, 5) - 0.5) / 5) * H;
    ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 3; ctx.beginPath();
    for (let i = 0; i <= 80; i++) {
      const u = i / 80, z = R.sampleCurve(state.curve, u);
      if (i === 0) ctx.moveTo(xTo(u), zTo(z)); else ctx.lineTo(xTo(u), zTo(z));
    }
    ctx.stroke();

    const plan = getPlan();
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = plan.actionMode === "push" ? "#fbbf24" : (plan.actionMode === "ease" ? "#60a5fa" : "#34d399");
    ctx.lineWidth = 2.5; ctx.beginPath();
    ctx.moveTo(xTo(plan.prog), zTo(plan.avg.avgZone));
    ctx.lineTo(xTo(R.clamp(plan.prog + 0.14, 0, 1)), zTo(plan.desiredZone));
    ctx.stroke(); ctx.setLineDash([]);

    ctx.fillStyle = "#34d399"; ctx.beginPath();
    ctx.arc(xTo(plan.prog), zTo(plan.avg.avgZone), 6, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#052e16"; ctx.lineWidth = 2; ctx.stroke();
    el.coachStatus.textContent = `${plan.status} · Target Z${plan.lookAhead.toFixed(1)} vs 20s Avg Z${plan.avg.avgZone.toFixed(1)}`;
  }

  function pointerToCurvePoint(evt) {
    const rect = el.curveCanvas.getBoundingClientRect();
    const cx = evt.touches ? evt.touches[0].clientX : evt.clientX;
    const cy = evt.touches ? evt.touches[0].clientY : evt.clientY;
    return { x: R.clamp((cx - rect.left) / rect.width, 0, 1), zone: R.clamp(0.5 + R.clamp(1 - (cy - rect.top) / rect.height, 0, 1) * 5, 1, 5) };
  }

  function updateCurveWithPoint(pt) {
    state.curve = state.curve.filter((p) => Math.abs(p.x - pt.x) > 0.045);
    state.curve.push(pt);
    state.curve.sort((a, b) => a.x - b.x);
    drawCurve();
    evaluateLiveAdaptation(true);
  }

  el.curveCanvas.addEventListener("pointerdown", (e) => {
    state.drawing = true; el.curveCanvas.setPointerCapture(e.pointerId);
    updateCurveWithPoint(pointerToCurvePoint(e));
    document.querySelectorAll(".preset-btn").forEach((b) => b.classList.remove("preset-active"));
  });
  el.curveCanvas.addEventListener("pointermove", (e) => { if (state.drawing) updateCurveWithPoint(pointerToCurvePoint(e)); });
  el.curveCanvas.addEventListener("pointerup", () => { state.drawing = false; });
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const k = btn.dataset.preset;
      if (!R.PRESETS[k]) return;
      state.curve = R.PRESETS[k].map((p) => ({ ...p }));
      document.querySelectorAll(".preset-btn").forEach((b) => b.classList.remove("preset-active"));
      btn.classList.add("preset-active");
      drawCurve(); evaluateLiveAdaptation(true);
    });
  });

  // ---- OpenStreetMap + GPS Map ----
  function initMap() {
    if (!window.SoundBridgeMap || !el.mapCanvas) return;
    state.map = new window.SoundBridgeMap(el.mapCanvas, {
      zoneMeta: R.ZONE_META, lat: state.homeLat, lon: state.homeLon, zoom: 15,
      onFollowChange: (on) => { if (el.mapLocateBtn) el.mapLocateBtn.classList.toggle("map-fab-active", !!on); }
    });
    if (el.mapZoomInBtn) el.mapZoomInBtn.addEventListener("click", () => state.map.zoomBy(1));
    if (el.mapZoomOutBtn) el.mapZoomOutBtn.addEventListener("click", () => state.map.zoomBy(-1));
    if (el.mapFitBtn) el.mapFitBtn.addEventListener("click", () => state.map.fitRoute());
    if (el.mapThemeBtn) el.mapThemeBtn.addEventListener("click", () => state.map.toggleDarkMode());
    if (el.mapLocateBtn) el.mapLocateBtn.addEventListener("click", () => { state.map.setFollow(true); locateUserOnce(true); });
  }

  function formatGpsError(err) {
    if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
      return `GPS blocked on HTTP — use the APK or enable chrome://flags/#unsafely-treat-insecure-origin-as-secure for ${location.origin}`;
    }
    return `GPS error: ${err && err.message ? err.message : "unavailable"}`;
  }

  function locateUserOnce(verbose = false) {
    if (!("geolocation" in navigator)) { if (verbose) el.gpsStatus.textContent = "GPS unavailable"; return; }
    if (verbose) el.gpsStatus.textContent = "Locating via GPS…";
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        state.homeLat = latitude; state.homeLon = longitude;
        state.currentPos = { lat: latitude, lon: longitude, accuracy };
        if (el.coordText) el.coordText.textContent = `GPS: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
        el.gpsStatus.textContent = `GPS ready (±${Math.round(accuracy)}m)`;
        if (state.map) { state.map.setCenter(latitude, longitude, Math.max(state.map.zoom, 15)); state.map.setFollow(true); drawMap(); }
      },
      (err) => { if (verbose) el.gpsStatus.textContent = formatGpsError(err); },
      { enableHighAccuracy: true, maximumAge: 15000, timeout: 10000 }
    );
  }

  const drawMap = () => { if (state.map) state.map.setState(state.route, state.currentPos); };

  // ---- Live Decision Basis & Dynamic Queue ----
  function evaluateLiveAdaptation(userAdjusted = false) {
    if (el.simModeChk.checked) {
      state.paceMinKm = parseFloat(el.simPaceRange.value);
      state.cadenceSpm = parseInt(el.simCadRange.value, 10);
    }
    state.actualZone = R.inferActualZone(state.paceMinKm, state.cadenceSpm);
    const zInt = Math.round(R.clamp(state.actualZone, 1, 5));
    el.statZone.textContent = `Z${zInt}`;
    el.statZone.style.color = R.ZONE_META[zInt].color;

    const plan = getPlan(), avg = plan.avg, gapSign = plan.gap >= 0 ? "+" : "";
    el.basisModePill.textContent = `Reshuffle Basis (20s Avg): ${plan.status} (${gapSign}${plan.gap.toFixed(1)} zone)`;
    el.motivationVal.textContent = `Motivation: ${plan.motivationPct}%`;
    el.motFill.style.width = `${plan.motivationPct}%`;
    el.basisExplain.textContent = `Target Z${plan.lookAhead.toFixed(1)} − 20s Avg Z${avg.avgZone.toFixed(1)} = ${gapSign}${plan.gap.toFixed(1)} · ${plan.basisText}`;
    if (el.avgWindowText) {
      el.avgWindowText.textContent = `20s avg: Z${avg.avgZone.toFixed(1)} (${fmtPace(avg.avgPace)}/km · ${Math.round(avg.avgCad)} spm · ${avg.spanSec}s/20s) | Instant: Z${state.actualZone.toFixed(1)}`;
    }

    const curTrack = state.current ? state.current.track : null;
    const ranked = R.rankTracks(state.tracks, state.used, curTrack, plan);
    const top = ranked.length ? ranked[0] : null;
    if (top && state.lastTopKey !== null && top.key !== state.lastTopKey) {
      state.promotedKey = top.key; state.promotedUntil = Date.now() + 5000;
      el.lastShiftText.textContent = `↑ "${top.track.title}" jumped to #1`;
      el.lastShiftText.style.color = "#fde68a";
    }
    if (top) state.lastTopKey = top.key;
    renderQueue(ranked);

    if (state.running && state.phase === "track" && state.current && top && top.track.audio_url && state.current.track.audio_url) {
      schedulePrebuffer(top, userAdjusted ? 450 : 220);
    }
  }

  function renderQueue(rankedOpt) {
    if (!state.tracks.length) { el.queueList.innerHTML = ""; return; }
    const plan = getPlan(), curTrack = state.current ? state.current.track : null;
    const curKey = curTrack ? trackKey(curTrack) : null;
    const ranked = rankedOpt || R.rankTracks(state.tracks, state.used, curTrack, plan);
    const armedTo = state.armed ? state.armed.toKey : null;
    const parts = [];
    if (curTrack) {
      const mTag = (curTrack.duration_sec || 0) > 60 ? "AI" : "FAST";
      parts.push(`<div class="q-item active"><div class="q-top"><span><b>▶ ${curTrack.title || curTrack.filename}</b></span><span class="q-badge">PLAYING · ${mTag}</span></div><div class="q-meta"><span>${curTrack.bpm} BPM</span><span>Z${curTrack.zone}</span><span>E ${Math.round(((curTrack.features && curTrack.features.energy) || 0.65) * 100)}%</span><span>${curTrack.camelot || ""}</span></div></div>`);
    }
    ranked.forEach((r, idx) => {
      const tr = r.track, isArmed = armedTo !== null && r.key === armedTo;
      const isPromoted = r.key === state.promotedKey && Date.now() < state.promotedUntil;
      const cls = isArmed ? "q-item armed" : (idx === 0 ? "q-item next-pick" : "q-item");
      const badge = isArmed ? `<span class="q-badge up">✓ ARMED</span>` : (idx === 0 ? `<span class="q-badge">#1 NEXT</span>` : `<span class="sub">#${idx + 1}</span>`);
      const prom = isPromoted ? `<span class="q-badge up">↑ MOVED UP</span>` : "";
      const motStr = r.breakdown.motivationPts >= 0 ? `+${r.breakdown.motivationPts}` : `${r.breakdown.motivationPts}`;
      parts.push(`<div class="${cls} clickable" data-pick-key="${String(r.key)}"><div class="q-top"><span>${tr.title || tr.filename} ${prom}</span><span>${badge} <b>${r.score.toFixed(1)}</b></span></div><div class="q-meta"><span>E-fit ${r.breakdown.energyPct}%</span><span>Cad ${r.breakdown.cadencePct}%</span><span>Key ${r.breakdown.keyPct}% (${tr.camelot || ""})</span><span>Mot ${motStr}</span><span>${tr.bpm} BPM</span></div></div>`);
    });
    state.tracks.filter((t) => trackKey(t) !== curKey && state.used.has(trackKey(t))).forEach((tr) => {
      parts.push(`<div class="q-item done clickable" data-pick-key="${String(trackKey(tr))}"><div class="q-top"><span>${tr.title || tr.filename}</span><span class="sub">Played · tap to replay</span></div></div>`);
    });
    el.queueList.innerHTML = parts.join("");
    el.queueList.querySelectorAll("[data-pick-key]").forEach((node) => {
      node.addEventListener("click", () => {
        const tr = state.tracks.find((t) => String(trackKey(t)) === node.dataset.pickKey);
        if (!tr) return;
        if (!state.running) el.startRunBtn.click();
        else startTrackNow({ track: tr, key: trackKey(tr), score: 100, nudge: R.computeTempoNudge(tr.bpm, getPlan().desiredCadence), reason: "Manual pick" });
      });
    });
  }

  // ---- Hardware-Clock Gapless Bridge Pre-Buffer & Scheduler ----
  G.onPhaseSwap = ({ phase, meta }) => {
    if (!state.running) return;
    if (phase === "bridging") {
      state.phase = "bridging";
      setPill(el.bridgeStatePill, "🎧 Bridging (gapless)…", "pill-hot");
      if (meta && meta.pick) el.npReason.textContent = `Seamless gapless → ${meta.pick.track.title} (${meta.strategy})`;
    } else if (phase === "track" && meta && meta.pick) {
      state.phase = "track";
      state.armed = null;
      state.pendingBridgeKey = null;
      state.desiredNextKey = null;
      markNowPlaying(meta.pick);
      if (meta.recipe_id) {
        state.lastRecipeId = meta.recipe_id;
        el.voteGoodBtn.disabled = false;
        el.voteBadBtn.disabled = false;
      }
      evaluateLiveAdaptation(false);
    }
  };

  function schedulePrebuffer(nextPick, delayMs = 250) {
    if (!state.current || !nextPick) return;
    const fromKey = state.current.key, toKey = nextPick.key;
    if (fromKey === toKey) return;
    if (state.armed && state.armed.fromKey === fromKey && state.armed.locked) return;
    if (state.armed && state.armed.fromKey === fromKey && state.armed.toKey === toKey) return;
    const pairKey = `${fromKey}->${toKey}`;
    if (state.pendingBridgeKey === pairKey) return;
    if (state.desiredNextKey === toKey && state.stableTimer) return;

    state.desiredNextKey = toKey;
    if (state.stableTimer) clearTimeout(state.stableTimer);
    state.stableTimer = setTimeout(() => {
      state.stableTimer = null;
      if (!state.running || !state.current || state.phase !== "track" || state.desiredNextKey !== toKey) return;
      buildAndArmBridge(state.current, nextPick);
    }, delayMs);
  }

  async function buildAndArmBridge(curPick, nextPick) {
    const fromKey = curPick.key, toKey = nextPick.key, pairKey = `${fromKey}->${toKey}`;
    if (fromKey === toKey || state.pendingBridgeKey === pairKey) return;
    state.pendingBridgeKey = pairKey;

    const mode = el.djEngineSelect ? el.djEngineSelect.value : "ondevice_ai";
    const personality = el.personalitySelect ? el.personalitySelect.value : "auto";
    setPill(el.bridgeStatePill, "AI analyzing…", "pill-warn");
    el.bridgeDetail.textContent = `Building gapless bridge: "${curPick.track.title}" → "${nextPick.track.title}"…`;

    try {
      let meta = null, bridgeBuf = null;
      const nextBuf = await AI.decodeBuffer(nextPick.track.audio_url);

      if (mode === "prebaked" && state.offlineBridges && state.offlineBridges[pairKey]) {
        meta = state.offlineBridges[pairKey];
        bridgeBuf = await AI.decodeBuffer(meta.audio_url);
      } else {
        meta = await AI.generateBridge(curPick.track, nextPick.track, { personality });
        bridgeBuf = meta.buffer;
      }

      if (!state.running || !state.current || state.current.key !== fromKey) {
        state.pendingBridgeKey = null;
        return;
      }

      state.armed = { fromKey, toKey, pick: nextPick, meta, bridgeBuf, nextBuf, scheduled: false, locked: false };
      state.pendingBridgeKey = null;
      if (meta.recipe_id) {
        state.lastRecipeId = meta.recipe_id;
        el.voteGoodBtn.disabled = false;
        el.voteBadBtn.disabled = false;
      }

      const trig = meta.splice ? meta.splice.a_bridge_start_sec : 0;
      const bRes = meta.splice ? meta.splice.b_resume_sec : 0;
      const badge = meta.analysisMode === "fast_algo"
        ? "✓ Armed (Fast ≤60s)"
        : (meta.onDeviceAI ? `✓ Armed (AI ${meta.ai_score}/100)` : "✓ Armed (HTDemucs)");
      setPill(el.bridgeStatePill, badge, "");
      el.bridgeDetail.textContent = `"${curPick.track.title}" → "${nextPick.track.title}" @ ${fmtTime(trig)} → B@${fmtTime(bRes)} · ${meta.reason || ""}`;
      el.jumpBridgeBtn.disabled = false;
      renderQueue();
    } catch (err) {
      state.pendingBridgeKey = null;
      setPill(el.bridgeStatePill, "Direct crossfade", "pill-dim");
      el.bridgeDetail.textContent = `Fallback direct gapless crossfade (${err.message})`;
    }
  }

  function armHardwareSchedule(armed, delaySec, bridgeOffsetSec = 0) {
    if (!armed || armed.scheduled) return;
    armed.scheduled = true;
    armed.locked = true;
    const bRes = armed.meta.splice ? armed.meta.splice.b_resume_sec : 0;
    G.scheduleBridgeChain(
      delaySec,
      armed.bridgeBuf,
      bridgeOffsetSec,
      armed.nextBuf,
      bRes,
      0.08,
      { pick: armed.pick, strategy: armed.meta.strategy, recipe_id: armed.meta.recipe_id }
    );
    setPill(el.bridgeStatePill, "🔒 Locked (gapless)", "pill-warn");
  }

  function monitorAudio() {
    if (!state.running) return;
    const ph = G.getPlayhead();
    const cur = ph.currentTime || 0, dur = ph.duration || 0;
    if (ph.phase === "bridging") {
      el.playheadPill.textContent = `BRIDGE ${fmtTime(cur)} / ${fmtTime(dur)}`;
      return;
    }
    if (ph.phase !== "track") return;

    const bounds = computeClipBounds(dur);
    el.playheadPill.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    if (dur > 0 && !state.scrubbing) {
      const pct = R.clamp((cur / dur) * 100, 0, 100);
      el.trackFill.style.width = `${pct}%`;
      el.trackThumb.style.left = `${pct}%`;
      el.trackRange.style.left = `${R.clamp((bounds.startSec / dur) * 100, 0, 100)}%`;
      el.trackRange.style.right = `${R.clamp(((dur - bounds.endSec) / dur) * 100, 0, 100)}%`;
    }

    // Custom early clip end -> direct gapless crossfade
    if (dur > 2 && !bounds.usesNaturalEnd && cur >= bounds.endSec - 0.3 && cur > bounds.startSec + 1) {
      el.bridgeMarker.style.display = "none";
      advanceDirect();
      return;
    }

    const armed = state.armed && state.current && state.armed.fromKey === state.current.key ? state.armed : null;
    if (armed && dur > 0 && armed.meta && armed.meta.splice && bounds.usesNaturalEnd) {
      const trig = R.clamp(armed.meta.splice.a_bridge_start_sec, 0, Math.max(0, dur - 0.5));
      el.bridgeMarker.style.display = "block";
      el.bridgeMarker.style.left = `${R.clamp((trig / dur) * 100, 0, 99)}%`;
      const remain = trig - cur;
      if (remain <= 20 && remain > LOCK_WINDOW_SEC && !armed.scheduled) {
        setPill(el.bridgeStatePill, `⏱ Reshuffle 20s (${Math.ceil(remain)}s)`, "pill-warn");
      }
      // Lock directly onto the hardware AudioContext clock 3.0s ahead -> ZERO CUT!
      if (remain <= LOCK_WINDOW_SEC && !armed.scheduled) {
        const bOff = remain < -0.1 ? Math.min(armed.bridgeBuf.duration - 0.4, -remain) : 0;
        armHardwareSchedule(armed, Math.max(0.03, remain), bOff);
      }
    } else if (dur > 2 && cur >= dur - 0.4) {
      advanceDirect();
    }
  }

  function triggerBridgeNow() {
    if (!state.running || state.phase !== "track") return;
    const armed = state.armed && state.current && state.armed.fromKey === state.current.key ? state.armed : null;
    if (armed && !armed.scheduled) {
      armHardwareSchedule(armed, 0.05, 0);
      return;
    }
    if (!armed) {
      const ranked = R.rankTracks(state.tracks, state.used, state.current ? state.current.track : null, getPlan());
      if (ranked.length && state.current.track.audio_url) {
        buildAndArmBridge(state.current, ranked[0]).then(() => {
          const a = state.armed;
          if (a && !a.scheduled) armHardwareSchedule(a, 0.05, 0);
        });
      }
    }
  }

  function markNowPlaying(pick) {
    const tr = pick.track;
    state.used.add(pick.key);
    state.current = pick;
    el.npTitle.textContent = tr.title || tr.filename;
    el.npReason.textContent = `Picked because: ${pick.reason}`;
    el.npBridgeMeta.textContent = `Original BPM (${tr.bpm} BPM) · ${(tr.duration_sec || 0) > 60 ? "AI (>60s)" : "Fast Algo (≤60s)"} · Gapless Web Audio`;
    state.songLog.push({ title: tr.title || tr.filename, t: Math.round(state.elapsedSec), distKm: Number(state.distKm.toFixed(2)), zone: Number(state.actualZone.toFixed(1)), reason: pick.reason });
    if (state.route.length) state.route[state.route.length - 1].song = tr.title || tr.filename;
  }

  async function startTrackNow(pick) {
    if (!pick) return;
    G.ensureContext();
    AI.setAudioContext(G.ctx);
    state.phase = "track";
    state.armed = null;
    state.pendingBridgeKey = null;
    state.desiredNextKey = null;
    if (state.stableTimer) { clearTimeout(state.stableTimer); state.stableTimer = null; }

    if (pick.track.audio_url) {
      const buf = await AI.decodeBuffer(pick.track.audio_url);
      const bounds = computeClipBounds(buf.duration);
      G.playBuffer(buf, bounds.startSec, 0.06, "track");
      markNowPlaying(pick);
      evaluateLiveAdaptation(false);
    } else if (pick.track.demoFreq) {
      playDemoPulse(pick.track.bpm, pick.track.demoFreq);
      markNowPlaying(pick);
      evaluateLiveAdaptation(false);
    }
  }

  function advanceDirect() {
    if (!state.tracks.length) return;
    const curKey = state.current ? state.current.key : null;
    if (state.used.size >= state.tracks.length) {
      state.used.clear();
      if (curKey !== null) state.used.add(curKey);
    }
    const ranked = R.rankTracks(state.tracks, state.used, state.current ? state.current.track : null, getPlan());
    if (ranked.length) startTrackNow(ranked[0]);
  }

  function playDemoPulse(bpm, freq) {
    if (state.demoOscTimer) clearInterval(state.demoOscTimer);
    const ctx = G.ensureContext();
    const beatMs = Math.max(280, Math.round(60000 / Math.max(60, bpm)));
    state.demoOscTimer = setInterval(() => {
      if (!state.running) return;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = "triangle"; osc.frequency.setValueAtTime(freq, t); osc.frequency.exponentialRampToValueAtTime(52, t + 0.14);
      gain.gain.setValueAtTime(0.18, t); gain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
      osc.connect(gain); gain.connect(G.comp); osc.start(t); osc.stop(t + 0.17);
    }, beatMs);
  }

  // ---- Offline Pack & Phone Song Import (with real on-device >60s analyzer!) ----
  async function loadDefaultPack() {
    try {
      const [pResp, bResp] = await Promise.all([fetch("./offline_pack.json"), fetch("./offline_bridges.json")]);
      if (pResp.ok && bResp.ok) {
        const pData = await pResp.json(), bData = await bResp.json();
        if (pData && pData.tracks && pData.tracks.length) {
          state.tracks = pData.tracks;
          state.offlineBridges = bData.bridges || {};
          state.used.clear();
          state.serverPackLoaded = true;
          el.packStatus.textContent = `Offline pack · ${state.tracks.length} songs · ${Object.keys(state.offlineBridges).length} bridges`;
          checkOfflineCacheStatus();
          evaluateLiveAdaptation(false);
          return;
        }
      }
    } catch (_) {}
    el.packStatus.textContent = "Add songs from phone or load demo beats";
  }

  async function checkOfflineCacheStatus() {
    if (!el.offlineStatus || !("caches" in window)) return;
    const urls = ["./offline_pack.json", "./offline_bridges.json", ...state.tracks.map((t) => t.audio_url).filter((u) => u && u.startsWith("./offline_")), ...Object.values(state.offlineBridges || {}).map((b) => b.audio_url).filter(Boolean)];
    if (!urls.length) return;
    const cache = await caches.open(OFFLINE_CACHE_NAME);
    let hit = 0;
    for (const u of urls) if (await cache.match(u)) hit++;
    el.offlineStatus.textContent = hit === urls.length
      ? `✅ 100% Offline Ready (${hit}/${urls.length} files stored locally)`
      : `Cached ${hit}/${urls.length} — tap "Save All Offline" for browser offline mode.`;
    if (hit === urls.length && el.saveOfflineBtn) el.saveOfflineBtn.textContent = "✓ Offline Ready";
  }

  async function saveAllOffline() {
    if (!("caches" in window)) return;
    el.saveOfflineBtn.disabled = true;
    const urls = ["./offline_pack.json", "./offline_bridges.json", ...state.tracks.map((t) => t.audio_url).filter((u) => u && u.startsWith("./offline_")), ...Object.values(state.offlineBridges || {}).map((b) => b.audio_url).filter(Boolean)];
    const cache = await caches.open(OFFLINE_CACHE_NAME);
    let done = 0;
    for (const u of urls) {
      if (!(await cache.match(u))) {
        const r = await fetch(u);
        if (r.ok) await cache.put(u, r.clone());
      }
      done++;
      el.offlineStatus.textContent = `Saving offline… ${done}/${urls.length}`;
    }
    el.offlineStatus.textContent = `✅ 100% Offline Ready (${urls.length}/${urls.length} files!)`;
    el.saveOfflineBtn.textContent = "✓ Offline Ready";
    el.saveOfflineBtn.disabled = false;
  }

  async function cacheMapAreaOffline() {
    if (!state.map || !("caches" in window)) return;
    const lat = state.currentPos ? state.currentPos.lat : state.homeLat;
    const lon = state.currentPos ? state.currentPos.lon : state.homeLon;
    const cache = await caches.open("soundbridge-osm-tiles-v1");
    const urls = [];
    for (const z of [14, 15, 16]) {
      const n = Math.pow(2, z);
      const cx = Math.floor(((lon + 180) / 360) * n);
      const rad = (lat * Math.PI) / 180;
      const cy = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
      const r = z === 16 ? 2 : 1;
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        const tx = ((cx + dx) % n + n) % n, ty = cy + dy;
        if (ty >= 0 && ty < n) urls.push(`https://tile.openstreetmap.org/${z}/${tx}/${ty}.png`);
      }
    }
    el.cacheMapBtn.disabled = true;
    let ok = 0;
    for (let i = 0; i < urls.length; i++) {
      try {
        if (await cache.match(urls[i])) ok++;
        else { const r = await fetch(urls[i], { mode: "cors" }); if (r.ok) { await cache.put(urls[i], r.clone()); ok++; } }
      } catch (_) {}
      el.gpsStatus.textContent = `Caching map tiles… ${i + 1}/${urls.length}`;
    }
    el.gpsStatus.textContent = `✓ Saved ${ok} map tiles offline`;
    el.cacheMapBtn.disabled = false;
  }

  el.phoneFilesInput.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    G.ensureContext(); AI.setAudioContext(G.ctx);
    el.packStatus.textContent = `Analyzing ${files.length} phone song(s) locally…`;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const url = URL.createObjectURL(f);
      let info = { analysisMode: "fast_algo", duration_sec: 0, bpm: 124, zone: 3, camelot: "8A", key: "A min", rootMidi: 45, isMinor: true, tags: [], features: { energy: 0.65, runability: 0.72, danceability: 0.65 } };
      try {
        const buf = await AI.decodeBuffer(url);
        if (AZ) info = AZ.analyzeAudioBuffer(buf, {});
      } catch (_) {}
      state.tracks.push({
        id: `phone_${Date.now()}_${i}`,
        title: f.name.replace(/\.[^.]+$/, ""),
        filename: f.name,
        audio_url: url,
        ...info
      });
    }
    el.packStatus.textContent = `${state.tracks.length} songs ready (on-device analyzed!)`;
    evaluateLiveAdaptation(false);
  });

  el.demoTracksBtn.addEventListener("click", () => {
    state.tracks = [
      { id: "d1", title: "Easy Warmup Groove", bpm: 148, zone: 1, camelot: "8B", demoFreq: 130, duration_sec: 120, features: { energy: 0.32, runability: 0.70, danceability: 0.58 }, tags: ["ambient"] },
      { id: "d2", title: "Zone 2 Cruise", bpm: 162, zone: 2, camelot: "8B", demoFreq: 145, duration_sec: 120, features: { energy: 0.48, runability: 0.84, danceability: 0.72 }, tags: ["indie"] },
      { id: "d3", title: "Tempo Stride", bpm: 170, zone: 3, camelot: "9B", demoFreq: 165, duration_sec: 120, features: { energy: 0.64, runability: 0.88, danceability: 0.80 }, tags: ["pop"] },
      { id: "d4", title: "Threshold Surge", bpm: 178, zone: 4, camelot: "9A", demoFreq: 185, duration_sec: 120, features: { energy: 0.80, runability: 0.90, danceability: 0.82 }, tags: ["electronic"] },
      { id: "d5", title: "Sprint Kick", bpm: 186, zone: 5, camelot: "8A", demoFreq: 210, duration_sec: 120, features: { energy: 0.93, runability: 0.92, danceability: 0.78 }, tags: ["electronic"] }
    ];
    state.used.clear();
    el.packStatus.textContent = "5 Demo Beat Tracks loaded";
    evaluateLiveAdaptation(false);
  });

  // ---- Android Sensors ----
  function startSensors() {
    if ("wakeLock" in navigator) navigator.wakeLock.request("screen").then((wl) => { state.wakeLock = wl; }).catch(() => {});
    if (el.simModeChk.checked) { el.gpsStatus.textContent = "Simulator mode active"; return; }
    if ("geolocation" in navigator) {
      el.gpsStatus.textContent = "Acquiring Android GPS…";
      state.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          const { latitude, longitude, accuracy, speed } = pos.coords;
          state.homeLat = latitude; state.homeLon = longitude;
          state.currentPos = { lat: latitude, lon: longitude, accuracy };
          if (el.coordText) el.coordText.textContent = `GPS: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
          el.gpsStatus.textContent = `GPS ${accuracy <= 15 ? "Strong" : (accuracy <= 35 ? "Good" : "Weak")} (±${Math.round(accuracy)}m)`;
          if (accuracy && accuracy > 60) { drawMap(); return; }
          const pt = { lat: latitude, lon: longitude, t: state.elapsedSec, zone: state.actualZone };
          if (state.route.length) {
            const d = haversineKm(state.route[state.route.length - 1], pt);
            if (d >= 0.002 && d < 0.15) { state.distKm += d; state.route.push(pt); }
          } else state.route.push(pt);
          if (speed && speed > 0.6) state.paceMinKm = (1000 / speed) / 60;
          drawMap();
        },
        (err) => { el.gpsStatus.textContent = formatGpsError(err); },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
      );
    }
    if ("DeviceMotionEvent" in window) {
      let lastPeak = 0;
      state.motionHandler = (e) => {
        const a = e.accelerationIncludingGravity;
        if (!a) return;
        const mag = Math.sqrt((a.x || 0) ** 2 + (a.y || 0) ** 2 + (a.z || 0) ** 2);
        const now = performance.now();
        if (mag > 12.2 && now - lastPeak > 260) {
          lastPeak = now; state.stepTimes.push(now);
          state.stepTimes = state.stepTimes.filter((t) => now - t < 10000);
          if (state.stepTimes.length >= 4) {
            const spanMin = (state.stepTimes[state.stepTimes.length - 1] - state.stepTimes[0]) / 60000;
            if (spanMin > 0.02) state.cadenceSpm = Math.round((state.stepTimes.length - 1) / spanMin);
          }
        }
      };
      window.addEventListener("devicemotion", state.motionHandler);
    }
  }

  function stopSensors() {
    if (state.watchId != null && "geolocation" in navigator) { navigator.geolocation.clearWatch(state.watchId); state.watchId = null; }
    if (state.motionHandler) { window.removeEventListener("devicemotion", state.motionHandler); state.motionHandler = null; }
    if (state.wakeLock) { state.wakeLock.release().catch(() => {}); state.wakeLock = null; }
    if (state.demoOscTimer) { clearInterval(state.demoOscTimer); state.demoOscTimer = null; }
  }

  function tick() {
    state.elapsedSec = (Date.now() - state.startTimeMs) / 1000;
    if (el.simModeChk.checked) {
      state.paceMinKm = parseFloat(el.simPaceRange.value);
      state.cadenceSpm = parseInt(el.simCadRange.value, 10);
      state.distKm += 1 / (state.paceMinKm * 60);
      state.simAngle += 0.09;
      const r = 0.0005 + state.distKm * 0.003;
      const simLat = state.homeLat + Math.sin(state.simAngle) * r * 0.65;
      const simLon = state.homeLon + Math.cos(state.simAngle) * r;
      state.currentPos = { lat: simLat, lon: simLon, accuracy: 8 };
      if (el.coordText) el.coordText.textContent = `SIM: ${simLat.toFixed(5)}, ${simLon.toFixed(5)}`;
      state.route.push({ lat: simLat, lon: simLon, t: state.elapsedSec, zone: state.actualZone });
    }
    state.actualZone = R.inferActualZone(state.paceMinKm, state.cadenceSpm);
    recordEffortSample(state.paceMinKm, state.cadenceSpm, state.actualZone);
    el.statDist.textContent = `${state.distKm.toFixed(2)} km`;
    el.statPace.textContent = fmtPace(state.paceMinKm);
    el.statCad.textContent = `${state.cadenceSpm} spm`;
    el.elapsedText.textContent = `Elapsed: ${fmtTime(state.elapsedSec)}`;
    drawCurve(); drawMap(); evaluateLiveAdaptation(false);
  }

  // ---- Seek & Section Controls ----
  const setSeekEnabled = (on) => [el.seekBackBtn, el.seekFwdBtn, el.seekMidBtn, el.seekOutroBtn].forEach((b) => { b.disabled = !on; });
  function seekActiveTo(sec) {
    const ph = G.getPlayhead();
    if (!state.running || ph.phase !== "track" || ph.duration <= 0) return;
    if (state.armed && state.armed.scheduled) { state.armed.scheduled = false; state.armed.locked = false; }
    const target = R.clamp(sec, 0, Math.max(0, ph.duration - 0.5));
    G.seek(target);
    const pct = R.clamp((target / ph.duration) * 100, 0, 100);
    el.trackFill.style.width = `${pct}%`; el.trackThumb.style.left = `${pct}%`;
    el.playheadPill.textContent = `${fmtTime(target)} / ${fmtTime(ph.duration)}`;
  }
  function scrubFromPointer(evt) {
    const rect = el.trackBar.getBoundingClientRect();
    const cx = evt.touches ? evt.touches[0].clientX : evt.clientX;
    const frac = R.clamp((cx - rect.left) / Math.max(1, rect.width), 0, 1);
    const dur = G.getPlayhead().duration || 0;
    el.trackFill.style.width = `${frac * 100}%`; el.trackThumb.style.left = `${frac * 100}%`;
    if (dur > 0) el.playheadPill.textContent = `${fmtTime(frac * dur)} / ${fmtTime(dur)}`;
    return frac * dur;
  }
  el.trackBar.addEventListener("pointerdown", (e) => { if (!state.running || state.phase !== "track") return; state.scrubbing = true; el.trackBar.setPointerCapture(e.pointerId); scrubFromPointer(e); });
  el.trackBar.addEventListener("pointermove", (e) => { if (state.scrubbing) scrubFromPointer(e); });
  el.trackBar.addEventListener("pointerup", (e) => { if (!state.scrubbing) return; const t = scrubFromPointer(e); state.scrubbing = false; seekActiveTo(t); });
  el.seekBackBtn.addEventListener("click", () => seekActiveTo(G.getPlayhead().currentTime - 15));
  el.seekFwdBtn.addEventListener("click", () => seekActiveTo(G.getPlayhead().currentTime + 15));
  el.seekMidBtn.addEventListener("click", () => seekActiveTo((G.getPlayhead().duration || 0) * 0.45));
  el.seekOutroBtn.addEventListener("click", () => {
    const a = state.armed && state.current && state.armed.fromKey === state.current.key ? state.armed : null;
    const trig = (a && a.meta && a.meta.splice) ? a.meta.splice.a_bridge_start_sec : (G.getPlayhead().duration || 0);
    seekActiveTo(Math.max(0, trig - 20));
  });
  el.playSectionSelect.addEventListener("change", () => {
    el.customRangeRow.style.display = el.playSectionSelect.value === "custom" ? "grid" : "none";
    if (state.running && state.phase === "track") seekActiveTo(computeClipBounds(G.getPlayhead().duration).startSec);
  });
  el.clipStartRange.addEventListener("input", () => {
    let s = parseInt(el.clipStartRange.value, 10), e = parseInt(el.clipEndRange.value, 10);
    if (s >= e - 5) { s = Math.max(0, e - 5); el.clipStartRange.value = String(s); }
    el.clipStartVal.textContent = `${s}%`;
  });
  el.clipEndRange.addEventListener("input", () => {
    let e = parseInt(el.clipEndRange.value, 10), s = parseInt(el.clipStartRange.value, 10);
    if (e <= s + 5) { e = Math.min(100, s + 5); el.clipEndRange.value = String(e); }
    el.clipEndVal.textContent = `${e}%`;
  });

  // ---- Start / Stop / Votes / History ----
  el.startRunBtn.addEventListener("click", () => {
    if (!state.tracks.length) el.demoTracksBtn.click();
    G.ensureContext(); AI.setAudioContext(G.ctx);
    state.running = true; state.used.clear(); state.current = null; state.armed = null;
    state.pendingBridgeKey = null; state.desiredNextKey = null; state.phase = "idle";
    state.route = []; state.songLog = []; state.distKm = 0; state.elapsedSec = 0;
    state.zoneSamples = []; state.startTimeMs = Date.now();
    el.startRunBtn.disabled = true; el.jumpBridgeBtn.disabled = false; el.nextSongBtn.disabled = false; el.stopRunBtn.disabled = false;
    setSeekEnabled(true); el.runStatePill.textContent = "Running";
    startSensors();
    if (state.monitorTimer) clearInterval(state.monitorTimer);
    state.monitorTimer = setInterval(monitorAudio, 80);
    advanceDirect();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(tick, 1000);
  });

  el.jumpBridgeBtn.addEventListener("click", triggerBridgeNow);
  el.nextSongBtn.addEventListener("click", advanceDirect);
  el.flushAvgBtn.addEventListener("click", flushAvgToCurrent);
  el.loadPackBtn.addEventListener("click", loadDefaultPack);
  if (el.saveOfflineBtn) el.saveOfflineBtn.addEventListener("click", saveAllOffline);
  if (el.cacheMapBtn) el.cacheMapBtn.addEventListener("click", cacheMapAreaOffline);

  const rearm = () => {
    if (state.armed && !state.armed.scheduled) { state.armed = null; state.pendingBridgeKey = null; state.desiredNextKey = null; }
    evaluateLiveAdaptation(false);
  };
  if (el.djEngineSelect) el.djEngineSelect.addEventListener("change", rearm);
  if (el.personalitySelect) el.personalitySelect.addEventListener("change", rearm);

  if (el.voteGoodBtn) el.voteGoodBtn.addEventListener("click", () => {
    if (!state.lastRecipeId) return;
    const v = AI.recordVote(state.lastRecipeId, true);
    if (el.voteStatus) el.voteStatus.textContent = `👍 "${state.lastRecipeId}" (${v >= 0 ? "+" : ""}${v})`;
  });
  if (el.voteBadBtn) el.voteBadBtn.addEventListener("click", () => {
    if (!state.lastRecipeId) return;
    const v = AI.recordVote(state.lastRecipeId, false);
    if (el.voteStatus) el.voteStatus.textContent = `👎 "${state.lastRecipeId}" (${v >= 0 ? "+" : ""}${v})`;
  });

  el.stopRunBtn.addEventListener("click", () => {
    state.running = false; state.phase = "idle";
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (state.monitorTimer) { clearInterval(state.monitorTimer); state.monitorTimer = null; }
    if (state.stableTimer) { clearTimeout(state.stableTimer); state.stableTimer = null; }
    G.stop(); stopSensors();
    el.startRunBtn.disabled = false; el.jumpBridgeBtn.disabled = true; el.nextSongBtn.disabled = true; el.stopRunBtn.disabled = true;
    setSeekEnabled(false); el.runStatePill.textContent = "Saved";
    setPill(el.bridgeStatePill, "Idle", "pill-dim");
    if (state.elapsedSec >= 3) {
      const items = (() => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); } catch (_) { return []; } })();
      items.unshift({ id: Date.now(), date: new Date().toLocaleString(), durationSec: Math.round(state.elapsedSec), distKm: Number(state.distKm.toFixed(2)), avgPace: fmtPace(state.paceMinKm), avgCadence: state.cadenceSpm, songs: state.songLog, route: state.route.slice(-600) });
      localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 20)));
      renderHistory();
    }
  });

  function renderHistory() {
    const items = (() => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); } catch (_) { return []; } })();
    el.exportGpxBtn.disabled = !items.length;
    if (!items.length) return;
    el.historyList.innerHTML = items.slice(0, 6).map((h) => `<div class="h-item"><span><b>${h.distKm} km</b> · ${fmtTime(h.durationSec)} · ${h.avgPace}/km · ${h.avgCadence} spm</span><span class="sub">${h.songs.length} songs</span></div>`).join("");
  }

  el.exportGpxBtn.addEventListener("click", () => {
    const items = (() => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); } catch (_) { return []; } })();
    const latest = items[0];
    if (!latest || !latest.route.length) return;
    const pts = latest.route.map((p) => `    <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><time>${new Date(latest.id + (p.t || 0) * 1000).toISOString()}</time></trkpt>`).join("\n");
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="SoundBridge Run">\n  <trk><name>SoundBridge Run ${latest.distKm}km</name><trkseg>\n${pts}\n  </trkseg></trk>\n</gpx>`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" }));
    a.download = `soundbridge_run_${latest.distKm}km.gpx`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  el.simModeChk.addEventListener("change", () => { el.simControls.style.display = el.simModeChk.checked ? "grid" : "none"; });
  el.simPaceRange.addEventListener("input", () => { el.simPaceVal.textContent = `${fmtPace(parseFloat(el.simPaceRange.value))} /km`; drawCurve(); evaluateLiveAdaptation(true); });
  el.simCadRange.addEventListener("input", () => { el.simCadVal.textContent = `${el.simCadRange.value} spm`; drawCurve(); evaluateLiveAdaptation(true); });

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
  window.SoundBridgeLiveState = () => ({
    paceMinKm: state.paceMinKm,
    cadenceSpm: state.cadenceSpm,
    actualZone: state.actualZone,
    plan: getPlan()
  });
  initMap(); locateUserOnce(false); loadDefaultPack();
  AI.init((msg) => { if (el.aiModelStatus) el.aiModelStatus.textContent = msg; });
  drawCurve(); drawMap(); renderHistory();
})();
