/* SoundBridge PWA controller.
 * Pipeline (100% local, zero cloud calls):
 *   1. Load Song A & Song B via <input type="file"> (or built-in demo synth clips)
 *   2. Extract last ~3s of Song A and first ~3s of Song B using Web Audio API (22050 Hz mono)
 *   3. Compute Log-Mel spectrogram + binary mask in JS
 *   4. Run quantized .onnx model locally via onnxruntime-web (WASM/WebGL)
 *   5. Reconstruct waveform via Fast Griffin-Lim + cosine seam crossfade and play directly
 */
(function () {
  "use strict";

  const DSP = window.SoundBridgeDSP;
  const FFTClass = window.Radix2FFT;
  const GRADER = window.SoundBridgeGrader;
  const V3 = window.SoundBridgeV3;
  const VOTES_KEY = "soundbridge_feedback_v1";

  const el = {
    modelPill: document.getElementById("modelPill"),
    modelInfoText: document.getElementById("modelInfoText"),
    fallbackNotice: document.getElementById("fallbackNotice"),
    customModelInput: document.getElementById("customModelInput"),
    fileA: document.getElementById("fileA"),
    fileB: document.getElementById("fileB"),
    boxA: document.getElementById("boxA"),
    boxB: document.getElementById("boxB"),
    nameA: document.getElementById("nameA"),
    nameB: document.getElementById("nameB"),
    metaA: document.getElementById("metaA"),
    metaB: document.getElementById("metaB"),
    demoSynthBtn: document.getElementById("demoSynthBtn"),
    loadStudioDemoBtn: document.getElementById("loadStudioDemoBtn"),
    playABtn: document.getElementById("playABtn"),
    playBBtn: document.getElementById("playBBtn"),
    gapRange: document.getElementById("gapRange"),
    gapVal: document.getElementById("gapVal"),
    xfadeRange: document.getElementById("xfadeRange"),
    xfadeVal: document.getElementById("xfadeVal"),
    glIterSelect: document.getElementById("glIterSelect"),
    backendSelect: document.getElementById("backendSelect"),
    joinModeSelect: document.getElementById("joinModeSelect"),
    personalitySelect: document.getElementById("personalitySelect"),
    generateBtn: document.getElementById("generateBtn"),
    progressWrap: document.getElementById("progressWrap"),
    progressFill: document.getElementById("progressFill"),
    statusText: document.getElementById("statusText"),
    inputSpecCanvas: document.getElementById("inputSpecCanvas"),
    outputSpecCanvas: document.getElementById("outputSpecCanvas"),
    waveCanvas: document.getElementById("waveCanvas"),
    shapeLabel: document.getElementById("shapeLabel"),
    modeLabel: document.getElementById("modeLabel"),
    durLabel: document.getElementById("durLabel"),
    resultAudio: document.getElementById("resultAudio"),
    downloadBtn: document.getElementById("downloadBtn"),
    statModelMs: document.getElementById("statModelMs"),
    statGlMs: document.getElementById("statGlMs"),
    statSr: document.getElementById("statSr"),
    graderCard: document.getElementById("graderCard"),
    gradeBadge: document.getElementById("gradeBadge"),
    pairMetaText: document.getElementById("pairMetaText"),
    compareLine: document.getElementById("compareLine"),
    barBeat: document.getElementById("barBeat"),
    barTempo: document.getElementById("barTempo"),
    barHarm: document.getElementById("barHarm"),
    barVox: document.getElementById("barVox"),
    barEnergy: document.getElementById("barEnergy"),
    barSeam: document.getElementById("barSeam"),
    barLen: document.getElementById("barLen"),
    barClarity: document.getElementById("barClarity"),
    rowTempo: document.getElementById("rowTempo"),
    rowVox: document.getElementById("rowVox"),
    rowLen: document.getElementById("rowLen"),
    rowClarity: document.getElementById("rowClarity"),
    lblEnergy: document.getElementById("lblEnergy"),
    valBeat: document.getElementById("valBeat"),
    valTempo: document.getElementById("valTempo"),
    valHarm: document.getElementById("valHarm"),
    valVox: document.getElementById("valVox"),
    valEnergy: document.getElementById("valEnergy"),
    valSeam: document.getElementById("valSeam"),
    valLen: document.getElementById("valLen"),
    valClarity: document.getElementById("valClarity"),
    neuralPanel: document.getElementById("neuralPanel"),
    neuralBadge: document.getElementById("neuralBadge"),
    barCE: document.getElementById("barCE"),
    barPQ: document.getElementById("barPQ"),
    barPC: document.getElementById("barPC"),
    barCU: document.getElementById("barCU"),
    valCE: document.getElementById("valCE"),
    valPQ: document.getElementById("valPQ"),
    valPC: document.getElementById("valPC"),
    valCU: document.getElementById("valCU"),
    voteUpBtn: document.getElementById("voteUpBtn"),
    voteDownBtn: document.getElementById("voteDownBtn"),
    exportVotesBtn: document.getElementById("exportVotesBtn"),
    voteStatus: document.getElementById("voteStatus")
  };

  const state = {
    cfg: null,
    fft: null,
    window: null,
    melPack: null,
    ortLoaded: false,
    session: null,
    directorSession: null,
    directorCfg: null,
    modelSource: null,
    modelBuffer: null,
    audioA: null,
    audioB: null,
    fileObjA: null,
    fileObjB: null,
    backendReady: false,
    backendGpu: "",
    resultUrl: null,
    lastReport: null,
    lastWinnerMode: null,
    running: false
  };

  function setStatus(msg, pct) {
    el.progressWrap.classList.add("active");
    el.statusText.textContent = msg;
    if (typeof pct === "number") {
      el.progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    }
  }

  function showNotice(msg) {
    if (!msg) {
      el.fallbackNotice.classList.remove("show");
      el.fallbackNotice.textContent = "";
      return;
    }
    el.fallbackNotice.textContent = msg;
    el.fallbackNotice.classList.add("show");
  }

  function updatePill(text, kind) {
    el.modelPill.textContent = text;
    el.modelPill.className = `pill ${kind || ""}`.trim();
  }

  function updateButtons() {
    const ready = !!(state.audioA && state.audioB && state.cfg && !state.running);
    el.generateBtn.disabled = !ready;
    el.playABtn.disabled = !state.audioA;
    el.playBBtn.disabled = !state.audioB;
  }

  function loadScriptLocal(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => reject(new Error(`Missing ${src}`));
      document.head.appendChild(s);
    });
  }

  async function initConfig() {
    const resp = await fetch("./models/mobile_config.json", { cache: "no-store" });
    if (!resp.ok) throw new Error(`Failed to load ./models/mobile_config.json (HTTP ${resp.status})`);
    state.cfg = await resp.json();
    state.fft = new FFTClass(state.cfg.n_fft);
    state.window = DSP.createHannWindow(state.cfg.win_length);
    state.melPack = DSP.createMelFilterbank(state.cfg);

    el.statSr.textContent = `${state.cfg.sample_rate} Hz`;
    el.shapeLabel.textContent = `[1, 2, ${state.cfg.n_mels}, ${state.cfg.segment_frames}]`;
    const defaultGapSec = state.cfg.gap_seconds || 2.0;
    el.gapRange.value = Math.max(0.8, Math.min(2.8, defaultGapSec)).toFixed(1);
    el.gapVal.textContent = `${parseFloat(el.gapRange.value).toFixed(1)}s`;
    el.xfadeRange.value = Math.round(state.cfg.crossfade_ms || 80);
    el.xfadeVal.textContent = `${el.xfadeRange.value} ms`;
    el.glIterSelect.value = [16, 24, 32, 48].includes(state.cfg.griffin_lim_iters)
      ? String(state.cfg.griffin_lim_iters)
      : "24";
  }

  async function ensureOrtLoaded() {
    if (window.ort) {
      configureOrtEnv();
      state.ortLoaded = true;
      return true;
    }
    try {
      await loadScriptLocal("./vendor/ort.min.js");
      configureOrtEnv();
      state.ortLoaded = !!window.ort;
      return state.ortLoaded;
    } catch (_) {
      state.ortLoaded = false;
      return false;
    }
  }

  function configureOrtEnv() {
    if (!window.ort || !window.ort.env || !window.ort.env.wasm) return;
    window.ort.env.wasm.wasmPaths = new URL("./vendor/", window.location.href).href;
    // Without COOP/COEP headers, SharedArrayBuffer is unavailable on phones -> run 1 thread safely.
    const isolated = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
    window.ort.env.wasm.numThreads = isolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    window.ort.env.wasm.simd = true;
  }

  function getExecutionProviders() {
    const choice = el.backendSelect.value;
    if (choice === "webgl") return ["webgl", "wasm"];
    if (choice === "auto") return ["wasm", "webgl"];
    return ["wasm"];
  }

  async function loadModelFromBuffer(buffer, label) {
    const ok = await ensureOrtLoaded();
    if (!ok) {
      showNotice(
        "onnxruntime-web is not yet placed in ./mobile_web/vendor/. Run 'python setup_mobile_web.py' " +
        "on your PC once for offline ONNX inference. Until then, DSP preview mode is active."
      );
      updatePill("DSP Preview", "warn");
      el.modelInfoText.textContent = "Runtime missing in ./vendor/ (DSP preview ready)";
      return false;
    }

    try {
      const providers = getExecutionProviders();
      const opts = { executionProviders: providers, graphOptimizationLevel: "all" };
      state.session = await window.ort.InferenceSession.create(buffer, opts);
      state.modelSource = label;
      state.modelBuffer = buffer;
      const mb = (buffer.byteLength / (1024 * 1024)).toFixed(2);
      el.modelInfoText.textContent = `Loaded ${label} (${mb} MB · ${providers[0].toUpperCase()})`;
      updatePill("ONNX Ready", "ok");
      showNotice("");
      return true;
    } catch (err) {
      console.error("Failed to create ORT session:", err);
      state.session = null;
      showNotice(`Failed to initialize ONNX model (${err.message}). Using DSP preview fallback.`);
      updatePill("DSP Preview", "warn");
      return false;
    }
  }

  async function tryAutoLoadModel() {
    const ortOk = await ensureOrtLoaded();
    if (!ortOk) {
      el.modelInfoText.textContent = "No ./vendor/ort.min.js (run setup_mobile_web.py)";
      updatePill("DSP Preview", "warn");
      showNotice(
        "Offline runtime not found in ./mobile_web/vendor/. Run 'python setup_mobile_web.py' once " +
        "to bundle onnxruntime-web locally (zero cloud calls). You can still preview audio transitions now."
      );
      return;
    }

    try {
      const resp = await fetch("./models/model.onnx", { cache: "no-store" });
      if (!resp.ok) {
        el.modelInfoText.textContent = `HTTP ${resp.status} for ${resp.url}`;
        updatePill("DSP Preview", "warn");
        showNotice(
          `No exported model.onnx found at ${resp.url} (HTTP ${resp.status}). ` +
          `Start the server with 'serve_mobile_web.py' or tap 'Load Local .onnx'.`
        );
        return;
      }
      const buf = await resp.arrayBuffer();
      await loadModelFromBuffer(buf, `model.onnx (${state.cfg.model_variant || "local"})`);

      // Also load optional learned Transition Director Agent (~25 KB ONNX)
      try {
        const dCfgResp = await fetch("./models/director_config.json", { cache: "no-store" });
        const dOnnxResp = await fetch("./models/director.onnx", { cache: "no-store" });
        if (dCfgResp.ok && dOnnxResp.ok && window.ort) {
          state.directorCfg = await dCfgResp.json();
          const dBuf = await dOnnxResp.arrayBuffer();
          state.directorSession = await window.ort.InferenceSession.create(dBuf, { executionProviders: ["wasm"] });
          el.modelInfoText.textContent += " + Director AI";
        }
      } catch (_) {}
    } catch (err) {
      el.modelInfoText.textContent = `Could not load ./models/model.onnx (${err.message})`;
      updatePill("DSP Preview", "warn");
      showNotice(
        `Fetch error loading ./models/model.onnx: ${err.message}. ` +
        `Make sure you open http://localhost:<port>/ (not file://).`
      );
    }
  }

  // ---- Visualization helpers (perceptually legible magma-inspired palette) ----
  function colorMap(t) {
    const x = Math.max(0, Math.min(1, t));
    const r = Math.round(Math.min(255, Math.max(0, 255 * (1.28 * x - 0.14) + 35 * Math.sin(x * Math.PI))));
    const g = Math.round(Math.min(255, Math.max(0, 255 * Math.pow(x, 1.55) * 0.92)));
    const b = Math.round(Math.min(255, Math.max(0, 42 + 190 * Math.sin(x * Math.PI * 0.92) + 80 * x)));
    return [r, g, b];
  }

  function drawSpectrogram(canvas, data, nMels, nFrames, gapStart, gapEnd, isInput) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const img = ctx.createImageData(w, h);
    const px = img.data;

    for (let x = 0; x < w; x++) {
      const t = Math.min(nFrames - 1, Math.floor((x / w) * nFrames));
      const inGap = t >= gapStart && t < gapEnd;
      for (let y = 0; y < h; y++) {
        // Flip vertically so low frequencies sit at the bottom
        const m = nMels - 1 - Math.min(nMels - 1, Math.floor((y / h) * nMels));
        const pIdx = (y * w + x) * 4;
        if (isInput && inGap) {
          // Subtle diagonal hatch inside the masked gap
          const stripe = ((x + y) & 15) < 3 ? 28 : 14;
          px[pIdx] = stripe;
          px[pIdx + 1] = stripe + 4;
          px[pIdx + 2] = stripe + 16;
          px[pIdx + 3] = 255;
        } else {
          // Normalize typical z-scored log-Mel range [-2.5, 2.5] -> [0, 1]
          const norm = (data[m * nFrames + t] + 2.5) / 5.0;
          const [r, g, b] = colorMap(norm);
          px[pIdx] = r;
          px[pIdx + 1] = g;
          px[pIdx + 2] = b;
          px[pIdx + 3] = 255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);

    // Seam markers
    const gx0 = (gapStart / nFrames) * w;
    const gx1 = (gapEnd / nFrames) * w;
    ctx.strokeStyle = isInput ? "rgba(251, 191, 36, 0.85)" : "rgba(167, 139, 250, 0.9)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(gx0, 0);
    ctx.lineTo(gx0, h);
    ctx.moveTo(gx1, 0);
    ctx.lineTo(gx1, h);
    ctx.stroke();
  }

  function drawWaveform(canvas, samples, gapStartSample, gapEndSample) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const mid = h / 2;
    ctx.fillStyle = "#060911";
    ctx.fillRect(0, 0, w, h);

    // Center baseline
    ctx.strokeStyle = "rgba(148,163,184,0.2)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    const n = samples.length;
    const step = Math.max(1, Math.floor(n / w));
    for (let x = 0; x < w; x++) {
      const s0 = Math.floor((x / w) * n);
      const s1 = Math.min(n, s0 + step);
      let minV = 1.0;
      let maxV = -1.0;
      for (let i = s0; i < s1; i++) {
        const v = samples[i];
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (s0 < gapStartSample) {
        ctx.fillStyle = "#38bdf8"; // Song A
      } else if (s0 >= gapEndSample) {
        ctx.fillStyle = "#34d399"; // Song B
      } else {
        ctx.fillStyle = "#a78bfa"; // Generated bridge
      }
      const yTop = mid - maxV * (mid - 4);
      const yBot = mid - minV * (mid - 4);
      ctx.fillRect(x, yTop, 1, Math.max(1, yBot - yTop));
    }
  }

  // ---- Built-in synthetic demo clips (zero downloads!) ----
  function makeDemoClip(sr, seconds, freqs, bpm) {
    const n = Math.round(sr * seconds);
    const out = new Float32Array(n);
    const beat = 60.0 / bpm;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      let s = 0.0;
      for (let f = 0; f < freqs.length; f++) {
        s += (0.2 / freqs.length) * Math.sin(2 * Math.PI * freqs[f] * t);
        s += (0.08 / freqs.length) * Math.sin(4 * Math.PI * freqs[f] * t);
      }
      // Gentle rhythmic pulse
      const phase = (t % beat) / beat;
      const kick = Math.sin(2 * Math.PI * (52 + 80 * Math.exp(-phase * 18)) * t) * Math.exp(-phase * 14);
      const env = Math.min(1, t / 0.05) * Math.min(1, (seconds - t) / 0.05);
      out[i] = (s + 0.22 * kick) * env * 0.9;
    }
    return out;
  }

  function formatSec(s) {
    return `${s.toFixed(1)}s`;
  }

  function playSlice(samples) {
    const blob = DSP.encodeWavMono(samples, state.cfg.sample_rate);
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    audio.play().catch(() => {});
  }

  async function handleFileSelect(inputEl, which) {
    const file = inputEl.files && inputEl.files[0];
    if (!file || !state.cfg) return;
    const isA = which === "A";
    const nameEl = isA ? el.nameA : el.nameB;
    const metaEl = isA ? el.metaA : el.metaB;
    const boxEl = isA ? el.boxA : el.boxB;

    nameEl.textContent = file.name;
    metaEl.textContent = "Decoding to 22050 Hz mono…";
    try {
      const mono = await DSP.decodeAudioToMono(file, state.cfg.sample_rate);
      if (isA) { state.audioA = mono; state.fileObjA = file; }
      else { state.audioB = mono; state.fileObjB = file; }
      const dur = mono.length / state.cfg.sample_rate;
      metaEl.textContent = `Ready · ${formatSec(dur)} (${mono.length.toLocaleString()} samples)`;
      boxEl.classList.add("loaded");
      updateButtons();
    } catch (err) {
      metaEl.textContent = `Decode error: ${err.message}`;
      boxEl.classList.remove("loaded");
    }
  }

  function extractActiveWindow(samples, wantLen, fromEnd, sr) {
    // Skip dead silence intros/outros so Song A tail and Song B head contain real audio,
    // then peak-normalize to 0.85 to match dataset.py training distribution exactly.
    const n = samples.length;
    if (n === 0) return { start: 0, end: 0, slice: new Float32Array(0) };
    const frame = Math.max(256, Math.round(sr * 0.05)); // 50 ms RMS check
    const thresh = 0.015;

    let start = 0;
    let end = n;
    if (fromEnd) {
      let lastActive = n;
      for (let i = n; i >= frame; i -= frame) {
        let sumSq = 0.0;
        for (let j = i - frame; j < i; j++) sumSq += samples[j] * samples[j];
        if (Math.sqrt(sumSq / frame) > thresh) {
          lastActive = i;
          break;
        }
      }
      end = lastActive;
      start = Math.max(0, end - wantLen);
    } else {
      let firstActive = 0;
      for (let i = 0; i + frame <= n; i += frame) {
        let sumSq = 0.0;
        for (let j = i; j < i + frame; j++) sumSq += samples[j] * samples[j];
        if (Math.sqrt(sumSq / frame) > thresh) {
          firstActive = i;
          break;
        }
      }
      start = firstActive;
      end = Math.min(n, start + wantLen);
    }

    const slice = samples.slice(start, end);
    let peak = 0.0;
    for (let i = 0; i < slice.length; i++) {
      const a = Math.abs(slice[i]);
      if (a > peak) peak = a;
    }
    if (peak > 1e-4) {
      const gain = 0.85 / peak;
      for (let i = 0; i < slice.length; i++) slice[i] *= gain;
    }
    return { start, end, slice };
  }

  function renderGradeCard(report, winnerLabel, compareText) {
    if (!report || !el.graderCard) return;
    el.graderCard.style.display = "block";
    el.gradeBadge.textContent = `${report.total.toFixed(1)} / 100 (${report.grade})`;
    el.gradeBadge.className = `pill ${report.total >= 68 ? "ok" : "warn"}`;
    el.pairMetaText.textContent =
      `Song A: ${report.songA.bpm} BPM · ${report.songA.key} (${report.songA.camelot})  →  ` +
      `Song B: ${report.songB.bpm} BPM · ${report.songB.key} (${report.songB.camelot})  ·  Winner: ${winnerLabel}`;

    if (compareText) {
      el.compareLine.style.display = "block";
      el.compareLine.textContent = compareText;
    } else {
      el.compareLine.style.display = "none";
    }

    if (el.neuralPanel) el.neuralPanel.style.display = "none";
    if (el.rowTempo) el.rowTempo.style.display = "none";
    if (el.rowVox) el.rowVox.style.display = "none";
    if (el.rowLen) el.rowLen.style.display = "none";
    if (el.rowClarity) el.rowClarity.style.display = "grid";
    if (el.lblEnergy) el.lblEnergy.textContent = "Energy / Pacing";

    const s = report.subscores;
    const setBar = (barEl, valEl, val, max) => {
      barEl.style.width = `${Math.max(0, Math.min(100, (val / max) * 100))}%`;
      valEl.textContent = `${val.toFixed(1)}/${max}`;
    };
    setBar(el.barBeat, el.valBeat, s.beat, 25);
    setBar(el.barHarm, el.valHarm, s.harmonic, 25);
    setBar(el.barEnergy, el.valEnergy, s.energy, 20);
    setBar(el.barSeam, el.valSeam, s.seam, 15);
    setBar(el.barClarity, el.valClarity, s.clarity, 15);
    el.voteStatus.textContent = "";
  }

  function saveVote(label) {
    if (!state.lastReport) return;
    let items = [];
    try {
      items = JSON.parse(localStorage.getItem(VOTES_KEY) || "[]");
    } catch (_) {}
    items.push({
      ts: new Date().toISOString(),
      vote: label,
      mode: state.lastWinnerMode,
      trackA: el.nameA.textContent,
      trackB: el.nameB.textContent,
      total: state.lastReport.total,
      subscores: state.lastReport.subscores,
      songA: { bpm: state.lastReport.songA.bpm, key: state.lastReport.songA.key, camelot: state.lastReport.songA.camelot },
      songB: { bpm: state.lastReport.songB.bpm, key: state.lastReport.songB.key, camelot: state.lastReport.songB.camelot }
    });
    localStorage.setItem(VOTES_KEY, JSON.stringify(items));
    el.voteStatus.textContent = `Saved (${items.length} total)`;
    if (el.voteUpBtn) el.voteUpBtn.disabled = true;
    if (el.voteDownBtn) el.voteDownBtn.disabled = true;
    setTimeout(() => {
      if (el.voteUpBtn) el.voteUpBtn.disabled = false;
      if (el.voteDownBtn) el.voteDownBtn.disabled = false;
    }, 1200);
  }

  function exportVotes() {
    const raw = localStorage.getItem(VOTES_KEY) || "[]";
    const blob = new Blob([raw], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "soundbridge_ratings.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function computeRms(arr, s0, s1) {
    let sumSq = 0.0;
    const len = Math.max(1, s1 - s0);
    for (let i = s0; i < s1; i++) sumSq += arr[i] * arr[i];
    return Math.sqrt(sumSq / len);
  }

  function renderHumanCriticCard(data) {
    if (!data || !el.graderCard) return;
    el.graderCard.style.display = "block";
    el.gradeBadge.textContent = `${data.total_score.toFixed(1)} / 100 (${data.grade})`;
    el.gradeBadge.className = `pill ${data.total_score >= 70 ? "ok" : "warn"}`;

    const d = data.diagnostics || {};
    const r = data.recipe || {};
    el.pairMetaText.textContent =
      `A: ${data.bpm_a_raw || d.bpm_a_eff} BPM ${d.key_a || ""}  →  ` +
      `B: ${data.bpm_b_raw || d.bpm_b_eff} BPM ${d.key_b || ""}  ·  ` +
      `Locked: ${d.bpm_a_eff} / ${d.bpm_b_eff} BPM (${d.beat_drift_ms} ms drift)`;
    el.compareLine.style.display = "block";
    const sp = data.spotify_features && data.spotify_features.bridge;
    const spText = sp
      ? `  |  Spotify Bridge: Dance ${(sp.danceability * 100).toFixed(0)}% · Run ${(sp.runability * 100).toFixed(0)}% · ` +
        `Energy ${(sp.energy * 100).toFixed(0)}% · Valence ${(sp.valence * 100).toFixed(0)}% · ` +
        `Acoustic ${(sp.acousticness * 100).toFixed(0)}% · Flow ${(d.spotify_flow * 100).toFixed(0)}%`
      : "";
    const instList = (r.toolkit_instruments && r.toolkit_instruments.length)
      ? r.toolkit_instruments.join(" + ")
      : (r.toolkit_instrument || "none");
    const na = data.neural_aesthetics;
    if (el.neuralPanel) {
      if (na) {
        el.neuralPanel.style.display = "block";
        el.neuralBadge.textContent = `Neural ${na.neural_0_100.toFixed(1)}/100 · DSP ${data.dsp_score != null ? data.dsp_score.toFixed(1) : data.total_score.toFixed(1)}`;
        const setM = (b, v, score) => {
          b.style.width = `${Math.max(0, Math.min(100, (score / 10) * 100))}%`;
          v.textContent = `${score.toFixed(2)}/10`;
        };
        setM(el.barCE, el.valCE, na.CE);
        setM(el.barPQ, el.valPQ, na.PQ);
        setM(el.barPC, el.valPC, na.PC);
        setM(el.barCU, el.valCU, na.CU);
      } else {
        el.neuralPanel.style.display = "none";
      }
    }
    const pol = data.policy && data.policy.policy_used
      ? ` · Policy: ${data.policy.policy_pruned ? "top-8 fast" : "ranked"}${data.policy.predicted_risks && data.policy.predicted_risks.length ? " (watch: " + data.policy.predicted_risks.slice(0, 2).join(", ") + ")" : ""}`
      : "";
    const clapText = data.clap_coherence != null
      ? `  |  CLAP Coherence: ${data.clap_coherence.toFixed(1)}/100`
      : "";
    const tasteText = data.taste
      ? `  |  Taste ${data.taste.taste_score.toFixed(1)}/100: ${data.taste.reason}`
      : "";
    const insText = (data.critic_insights && data.critic_insights.rules && data.critic_insights.rules.length)
      ? `  |  Learned (${data.critic_insights.num_rows} runs): ${data.critic_insights.rules[0]}`
      : "";
    const sem = data.semantic_plan;
    if (sem) {
      const ta = (sem.tags_a || []).slice(0, 3).map((t) => `${t.label} ${(t.prob * 100).toFixed(0)}%`).join(", ");
      const tb = (sem.tags_b || []).slice(0, 3).map((t) => `${t.label} ${(t.prob * 100).toFixed(0)}%`).join(", ");
      el.compareLine.textContent =
        `AudioSet AI → [${ta}]  →  [${tb}]  |  Strategy: ${sem.strategy}  ·  ` +
        `Smart cut: -${sem.a_trimmed_from_end_sec}s / +${sem.b_trimmed_from_start_sec}s  ·  ${sem.reason}`;
    } else {
      el.compareLine.textContent =
        `Agent picked → [${instList}] · A tail: ${r.a_tail_sec}s · B head: ${r.b_head_sec}s · ` +
        `xf: ${r.crossfade_sec}s (${d.bridge_bars != null ? d.bridge_bars + " bars" : ""}) · gap: ${r.interval_sec}s · ` +
        `buildup: ${((d.buildup_fit || 0) * 100).toFixed(0)}% · cont: ${((d.continuity_fit || 0) * 100).toFixed(0)}% · ` +
        `groove: ${((d.groove_reg || 0) * 100).toFixed(0)}% · harm: ${((d.bridge_harm || 0) * 100).toFixed(0)}%${pol}${clapText}${tasteText}${insText}${spText}`;
    }

    if (el.rowTempo) el.rowTempo.style.display = "grid";
    if (el.rowVox) el.rowVox.style.display = "grid";
    if (el.rowLen) el.rowLen.style.display = "grid";
    if (el.rowClarity) el.rowClarity.style.display = "none";
    if (el.lblEnergy) el.lblEnergy.textContent = "Loudness Pacing";

    const s = data.subscores;
    const setBar = (barEl, valEl, obj) => {
      if (!barEl || !valEl || !obj) return;
      barEl.style.width = `${Math.max(0, Math.min(100, (obj.score / obj.max) * 100))}%`;
      valEl.textContent = `${obj.score.toFixed(1)}/${obj.max}`;
    };
    setBar(el.barBeat, el.valBeat, s.beat_sync_phase);
    setBar(el.barTempo, el.valTempo, s.tempo_naturalness);
    setBar(el.barHarm, el.valHarm, s.harmony_and_bass);
    setBar(el.barVox, el.valVox, s.vocal_non_collision);
    setBar(el.barEnergy, el.valEnergy, s.loudness_pacing);
    setBar(el.barSeam, el.valSeam, s.seam_timbre);
    setBar(el.barLen, el.valLen, s.length_buildup_continuity);
    el.voteStatus.textContent = "";
    state.lastReport = {
      total: data.total_score,
      subscores: data.subscores,
      songA: { bpm: d.bpm_a_eff, key: d.key_a, camelot: "" },
      songB: { bpm: d.bpm_b_eff, key: d.key_b, camelot: "" }
    };
    state.lastWinnerMode = "htdemucs_agent";
  }

  async function runServerAutoMix() {
    if (!state.fileObjA || !state.fileObjB) {
      showNotice("Upload two real audio files (MP3/WAV/M4A/FLAC) to run the local HTDemucs 4-Stem GPU Agent.");
      return;
    }
    state.running = true;
    updateButtons();
    try {
      setStatus("Uploading locally to your RTX 4060 HTDemucs 4-Stem Engine (zero cloud calls)…", 18);
      const fd = new FormData();
      fd.append("song_a", state.fileObjA, state.fileObjA.name);
      fd.append("song_b", state.fileObjB, state.fileObjB.name);
      fd.append("personality", el.personalitySelect ? el.personalitySelect.value : "auto");
      const engMode = (el.joinModeSelect && el.joinModeSelect.value === "htdemucs_agent") ? "htdemucs_agent" : "semantic_dj";
      fd.append("engine", engMode);

      setStatus(
        engMode === "semantic_dj"
          ? "Classifying tracks with AudioSet AST (527 classes), finding clean mix points & rendering real-stem DJ bridge…"
          : "Separating stems (drums/bass/vocals/other), beat-snapping, & scoring 26 recipes…",
        52
      );
      const resp = await fetch("/api/automix", { method: "POST", body: fd });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);

      el.statModelMs.textContent = `${data.elapsed_sec}s (GPU)`;
      el.statGlMs.textContent = "Native 44.1k";
      el.statSr.textContent = `${data.sample_rate} Hz`;
      el.modeLabel.textContent = `HTDemucs Agent · ${data.total_score.toFixed(1)}/100 (${data.grade})`;
      el.durLabel.textContent = `${data.duration_sec}s stereo · drift ${data.diagnostics.beat_drift_ms} ms`;

      el.resultAudio.src = data.audio_url;
      el.downloadBtn.href = data.audio_url;
      el.downloadBtn.download = "soundbridge_automix.wav";
      el.downloadBtn.style.pointerEvents = "auto";
      el.downloadBtn.style.opacity = "1";

      renderHumanCriticCard(data);

      // Draw waveform preview of the studio output
      try {
        const wavResp = await fetch(data.audio_url);
        const ab = await wavResp.arrayBuffer();
        const AC = window.AudioContext || window.webkitAudioContext;
        const ctx = new AC();
        const decoded = await ctx.decodeAudioData(ab);
        if (ctx.close) await ctx.close().catch(() => {});
        const ch = decoded.getChannelData(0);
        const s0 = Math.floor(ch.length * 0.25);
        const s1 = Math.floor(ch.length * 0.72);
        drawWaveform(el.waveCanvas, ch, s0, s1);
      } catch (_) {}

      showNotice("");
      setStatus(`Done! ${data.engine_used === "semantic_dj" ? "Semantic AudioSet DJ" : "HTDemucs 4-Stem Agent"} scored ${data.total_score.toFixed(1)}/100 (${data.grade}) in ${data.elapsed_sec}s.`, 100);
    } catch (err) {
      console.error(err);
      setStatus(`Error: ${err.message}`, 0);
      showNotice(`HTDemucs backend error: ${err.message}. You can switch Bridge Engine to an offline browser mode.`);
    } finally {
      state.running = false;
      updateButtons();
    }
  }

  async function runInpaintingPipeline() {
    if (el.joinModeSelect && (el.joinModeSelect.value === "semantic_dj" || el.joinModeSelect.value === "htdemucs_agent")) {
      if (state.backendReady) {
        return runServerAutoMix();
      }
      showNotice("Local HTDemucs GPU backend is offline — running Continuous DJ Arc v4 in browser instead.");
      el.joinModeSelect.value = "symbolic_stem";
    }
    if (!state.audioA || !state.audioB || !state.cfg || state.running) return;
    if (el.rowTempo) el.rowTempo.style.display = "none";
    if (el.rowVox) el.rowVox.style.display = "none";
    if (el.neuralPanel) el.neuralPanel.style.display = "none";
    if (el.rowClarity) el.rowClarity.style.display = "grid";
    if (el.lblEnergy) el.lblEnergy.textContent = "Energy Continuity";
    state.running = true;
    updateButtons();

    const cfg = state.cfg;
    const nMels = cfg.n_mels;
    const nFrames = cfg.segment_frames;
    const numSamples = cfg.num_samples;
    const gapSec = parseFloat(el.gapRange.value);
    const gapFrames = Math.round((gapSec * cfg.sample_rate) / cfg.hop_length);
    const crossfadeMs = parseFloat(el.xfadeRange.value);
    const glIters = parseInt(el.glIterSelect.value, 10);
    const joinMode = el.joinModeSelect ? el.joinModeSelect.value : "symbolic_stem";
    const TOOL_LABELS = {
      symbolic_stem: "Symbolic + Stem v3",
      neural_unet: "ONNX U-Net",
      bass_swap_eq: "Bass-Swap EQ",
      filter_sweep: "Filter Sweep",
      reverb_wash: "Reverb Wash",
      hybrid_neural_eq: "Hybrid (EQ+Neural)"
    };

    try {
      setStatus("Step 1/4 · Trimming silence & normalizing Song A tail + Song B head…", 8);
      await new Promise((r) => setTimeout(r, 0));

      const { mask, gapStart, gapEnd } = DSP.makeCenterMask(nFrames, gapFrames);
      const gapStartSample = gapStart * cfg.hop_length;
      const gapEndSample = Math.min(numSamples, gapEnd * cfg.hop_length);

      const winA = extractActiveWindow(state.audioA, gapStartSample, true, cfg.sample_rate);
      const winB = extractActiveWindow(state.audioB, numSamples - gapEndSample, false, cfg.sample_rate);
      const sliceA = winA.slice;
      const sliceB = winB.slice;

      const composite = new Float32Array(numSamples);
      const leftAvail = Math.min(sliceA.length, gapStartSample);
      const aOffset = sliceA.length - leftAvail;
      for (let i = 0; i < leftAvail; i++) {
        composite[gapStartSample - leftAvail + i] = sliceA[aOffset + i];
      }
      const rightAvail = Math.min(sliceB.length, numSamples - gapEndSample);
      for (let i = 0; i < rightAvail; i++) {
        composite[gapEndSample + i] = sliceB[i];
      }

      setStatus("Step 2/4 · Computing Log-Mel Spectrogram & pair features…", 20);
      await new Promise((r) => setTimeout(r, 0));

      const { mag } = DSP.stftMag(composite, cfg, state.fft, state.window);
      const realMelNorm = DSP.magToLogMelNorm(mag, nFrames, state.melPack, cfg);

      const planeSize = nMels * nFrames;
      const inputTensorData = new Float32Array(2 * planeSize);
      const maskedMel = inputTensorData.subarray(0, planeSize);
      for (let m = 0; m < nMels; m++) {
        const row = m * nFrames;
        for (let t = 0; t < nFrames; t++) {
          const mk = mask[t];
          maskedMel[row + t] = mk > 0.5 ? 0.0 : realMelNorm[row + t];
          inputTensorData[planeSize + row + t] = mk;
        }
      }
      drawSpectrogram(el.inputSpecCanvas, maskedMel, nMels, nFrames, gapStart, gapEnd, true);

      // Optional learned Transition Director prediction (<1 ms)
      let directorPick = null;
      let directorPredText = "";
      if ((joinMode === "director_ai" || joinMode === "auto_best") && state.directorSession && state.directorCfg && GRADER) {
        const segACtx = composite.subarray(0, gapStartSample);
        const segBCtx = composite.subarray(gapEndSample);
        const { features } = GRADER.extractPairFeatures(segACtx, segBCtx, cfg, state.fft, state.window);
        const normF = new Float32Array(features.length);
        for (let i = 0; i < features.length; i++) {
          normF[i] = (features[i] - state.directorCfg.feat_mean[i]) / Math.max(state.directorCfg.feat_std[i], 1e-5);
        }
        const dIn = new window.ort.Tensor("float32", normF, [1, features.length]);
        const dOut = await state.directorSession.run({ [state.directorCfg.input_name]: dIn });
        const scores = dOut[state.directorCfg.output_name].data;
        let bestI = 0;
        for (let i = 1; i < scores.length; i++) {
          if (scores[i] > scores[bestI]) bestI = i;
        }
        directorPick = state.directorCfg.tool_names[bestI];
        directorPredText = state.directorCfg.tool_names
          .map((nm, i) => `${TOOL_LABELS[nm] || nm}: ${(scores[i] * 100).toFixed(1)}`)
          .join(" | ");
      }

      // Decide which tools to render
      let toolsToRun;
      let v3Summary = "";
      if (joinMode === "symbolic_stem") {
        toolsToRun = ["symbolic_stem"];
      } else if (joinMode === "auto_best") {
        toolsToRun = GRADER.TOOL_NAMES.slice();
      } else if (joinMode === "director_ai") {
        toolsToRun = [directorPick || "hybrid_neural_eq"];
      } else {
        toolsToRun = [joinMode];
      }

      const needNeural = toolsToRun.includes("neural_unet") || toolsToRun.includes("hybrid_neural_eq");
      let neuralWav = null;
      let modelMs = 0;
      let glMs = 0;
      let usedModel = false;

      if (needNeural) {
        let predMelNorm;
        const tModel0 = performance.now();
        if (state.session && window.ort) {
          setStatus("Step 3/4 · Running ONNX U-Net locally…", 38);
          await new Promise((r) => setTimeout(r, 0));
          const inputName = cfg.input_name || state.session.inputNames[0];
          const outputName = cfg.output_name || state.session.outputNames[0];
          const tensor = new window.ort.Tensor("float32", inputTensorData, [1, 2, nMels, nFrames]);
          const outputs = await state.session.run({ [inputName]: tensor });
          predMelNorm = outputs[outputName].data;
          usedModel = true;
        } else {
          setStatus("Step 3/4 · Generating DSP preview bridge…", 38);
          await new Promise((r) => setTimeout(r, 0));
          predMelNorm = DSP.smoothFallbackInpaint(realMelNorm, mask, nMels, nFrames, gapStart, gapEnd);
        }
        modelMs = performance.now() - tModel0;

        let pMin = Infinity, pMax = -Infinity, pSum = 0, pCnt = 0, nanCnt = 0;
        for (let m = 0; m < nMels; m++) {
          const row = m * nFrames;
          for (let t = gapStart; t < gapEnd; t++) {
            const v = predMelNorm[row + t];
            if (!Number.isFinite(v)) { nanCnt++; continue; }
            pSum += v;
            if (v < pMin) pMin = v;
            if (v > pMax) pMax = v;
            pCnt++;
          }
        }
        if (usedModel && (nanCnt > 0 || pMax - pMin < 1e-3)) {
          showNotice(
            `Warning: ONNX output inside gap looks flat/NaN (min=${pMin.toFixed(2)}, max=${pMax.toFixed(2)}, ` +
            `nan=${nanCnt}). Try loading exported/model_fp32.onnx.`
          );
        }

        const onnxMel = new Float32Array(planeSize);
        for (let m = 0; m < nMels; m++) {
          const row = m * nFrames;
          for (let t = 0; t < nFrames; t++) {
            const v = mask[t] > 0.5 ? predMelNorm[row + t] : realMelNorm[row + t];
            onnxMel[row + t] = Number.isFinite(v) ? v : -cfg.norm_clip;
          }
        }

        setStatus(`Step 4/4 · Fast Griffin-Lim (${glIters} iters)…`, 50);
        const tGl0 = performance.now();
        const targetMag = DSP.logMelNormToMag(onnxMel, nFrames, state.melPack, cfg);
        const reconWav = await DSP.griffinLimAsync(
          targetMag, nFrames, cfg, state.fft, state.window, glIters, numSamples,
          (frac, iter, total) => setStatus(`Step 4/4 · Fast Griffin-Lim ${iter}/${total}…`, 50 + frac * 34)
        );
        const leftRms = computeRms(composite, Math.max(0, gapStartSample - cfg.sample_rate), gapStartSample);
        const rightRms = computeRms(composite, gapEndSample, Math.min(numSamples, gapEndSample + cfg.sample_rate));
        const bridgeRms = computeRms(reconWav, gapStartSample, gapEndSample);
        const targetRms = 0.5 * (leftRms + rightRms);
        if (bridgeRms > 1e-4 && targetRms > 1e-3) {
          const boost = Math.max(0.5, Math.min(2.2, targetRms / bridgeRms));
          for (let i = gapStartSample; i < gapEndSample; i++) reconWav[i] *= boost;
        }
        neuralWav = DSP.stitchWithCrossfade(composite, reconWav, cfg, gapStart, gapEnd, crossfadeMs);
        glMs = performance.now() - tGl0;
      }

      // Render & score selected tool(s)
      setStatus("Scoring transition candidates…", 90);
      await new Promise((r) => setTimeout(r, 0));

      let winner = toolsToRun[0];
      let finalWav = null;
      let finalReport = null;
      const allScores = [];

      for (const toolName of toolsToRun) {
        let w;
        if (toolName === "symbolic_stem" && V3) {
          const res = V3.buildSymbolicStemBridge(
            state.audioA, state.audioB, winA.end, winB.start,
            gapStartSample, gapEndSample, numSamples, cfg, state.fft, state.window
          );
          w = res.wav;
          v3Summary = res.plan.summary;
        } else {
          w = GRADER.buildToolBridge(
            toolName, state.audioA, state.audioB, composite, winA.end, winB.start,
            gapStartSample, gapEndSample, cfg.sample_rate, neuralWav, crossfadeMs
          );
        }
        const rep = GRADER.gradeBridge(w, gapStartSample, gapEndSample, cfg, state.fft, state.window);
        allScores.push({ toolName, score: rep.total });
        if (!finalReport || rep.total > finalReport.total) {
          winner = toolName;
          finalWav = w;
          finalReport = rep;
        }
      }

      const { mag: outMag } = DSP.stftMag(finalWav, cfg, state.fft, state.window);
      const finalMel = DSP.magToLogMelNorm(outMag, nFrames, state.melPack, cfg);
      const winnerLabel = TOOL_LABELS[winner] || winner;
      state.lastReport = finalReport;
      state.lastWinnerMode = winner;

      el.statModelMs.textContent = needNeural ? `${modelMs.toFixed(0)} ms` : "Director <1 ms";
      el.statGlMs.textContent = needNeural ? `${glMs.toFixed(0)} ms` : "<10 ms";
      el.modeLabel.textContent = `${winnerLabel}${finalReport ? ` · ${finalReport.total.toFixed(1)}/100` : ""}`;

      drawSpectrogram(el.outputSpecCanvas, finalMel, nMels, nFrames, gapStart, gapEnd, false);
      const finalBridgeRms = computeRms(finalWav, gapStartSample, gapEndSample);
      drawWaveform(el.waveCanvas, finalWav, gapStartSample, gapEndSample);
      el.durLabel.textContent = `${(finalWav.length / cfg.sample_rate).toFixed(2)}s · bridge RMS ${finalBridgeRms.toFixed(3)}`;

      let compareText = "";
      if (v3Summary) {
        compareText = v3Summary;
      } else if (joinMode === "auto_best" && allScores.length > 1) {
        compareText = "Graded all 5 → " + allScores.map((s) => `${TOOL_LABELS[s.toolName]}: ${s.score.toFixed(1)}`).join(" | ");
      } else if (joinMode === "director_ai" && directorPredText) {
        compareText = `Director predicted → ${directorPredText}`;
      }
      renderGradeCard(finalReport, winnerLabel, compareText);

      const wavBlob = DSP.encodeWavMono(finalWav, cfg.sample_rate);
      if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
      state.resultUrl = URL.createObjectURL(wavBlob);
      el.resultAudio.src = state.resultUrl;
      el.downloadBtn.href = state.resultUrl;
      el.downloadBtn.style.pointerEvents = "auto";
      el.downloadBtn.style.opacity = "1";

      setStatus(
        `Done! Selected ${winnerLabel}${finalReport ? ` (${finalReport.total.toFixed(1)}/100)` : ""} in ${((modelMs + glMs) / 1000).toFixed(2)}s.`,
        100
      );
    } catch (err) {
      console.error(err);
      setStatus(`Error: ${err.message}`, 0);
      showNotice(`Pipeline error: ${err.message}`);
    } finally {
      state.running = false;
      updateButtons();
    }
  }

  function wireEvents() {
    el.fileA.addEventListener("change", () => handleFileSelect(el.fileA, "A"));
    el.fileB.addEventListener("change", () => handleFileSelect(el.fileB, "B"));

    el.gapRange.addEventListener("input", () => {
      el.gapVal.textContent = `${parseFloat(el.gapRange.value).toFixed(1)}s`;
    });
    el.xfadeRange.addEventListener("input", () => {
      el.xfadeVal.textContent = `${el.xfadeRange.value} ms`;
    });
    el.backendSelect.addEventListener("change", () => {
      if (state.modelBuffer && state.ortLoaded) {
        loadModelFromBuffer(state.modelBuffer, state.modelSource || "model.onnx");
      } else if (state.ortLoaded) {
        tryAutoLoadModel();
      }
    });

    el.customModelInput.addEventListener("change", async () => {
      const f = el.customModelInput.files && el.customModelInput.files[0];
      if (!f) return;
      const buf = await f.arrayBuffer();
      await loadModelFromBuffer(buf, f.name);
    });

    el.demoSynthBtn.addEventListener("click", () => {
      if (!state.cfg) return;
      const sr = state.cfg.sample_rate;
      state.audioA = makeDemoClip(sr, 4.0, [220.0, 261.63, 329.63], 96);
      state.audioB = makeDemoClip(sr, 4.0, [261.63, 329.63, 392.0], 108);
      state.fileObjA = null;
      state.fileObjB = null;
      el.nameA.textContent = "Demo Song A (A minor)";
      el.metaA.textContent = "Synthesized locally · 4.0s";
      el.boxA.classList.add("loaded");
      el.nameB.textContent = "Demo Song B (C major)";
      el.metaB.textContent = "Synthesized locally · 4.0s";
      el.boxB.classList.add("loaded");
      updateButtons();
    });

    if (el.loadStudioDemoBtn) {
      el.loadStudioDemoBtn.addEventListener("click", () => {
        const url = `./automix_demo.wav?t=${Date.now()}`;
        el.resultAudio.src = url;
        el.downloadBtn.href = url;
        el.downloadBtn.style.pointerEvents = "auto";
        el.downloadBtn.style.opacity = "1";
        el.modeLabel.textContent = "Cached Studio Demo (80.4/100 · 5.8 ms drift)";
        el.statSr.textContent = "44100 Hz";
        el.resultAudio.play().catch(() => {});
        setStatus("Playing cached HTDemucs studio demo (000002.mp3 → 000005.mp3).", 100);
      });
    }

    el.playABtn.addEventListener("click", () => {
      if (!state.audioA) return;
      const ctxSamples = state.cfg.context_samples || state.cfg.context_frames * state.cfg.hop_length;
      const len = Math.min(state.audioA.length, ctxSamples);
      playSlice(state.audioA.subarray(state.audioA.length - len));
    });
    el.playBBtn.addEventListener("click", () => {
      if (!state.audioB) return;
      const ctxSamples = state.cfg.context_samples || state.cfg.context_frames * state.cfg.hop_length;
      const len = Math.min(state.audioB.length, ctxSamples);
      playSlice(state.audioB.subarray(0, len));
    });

    el.generateBtn.addEventListener("click", runInpaintingPipeline);
    if (el.voteUpBtn) el.voteUpBtn.addEventListener("click", () => saveVote("good"));
    if (el.voteDownBtn) el.voteDownBtn.addEventListener("click", () => saveVote("needs_work"));
    if (el.exportVotesBtn) el.exportVotesBtn.addEventListener("click", exportVotes);
  }

  async function checkBackendStatus() {
    try {
      const resp = await fetch("/api/status", { cache: "no-store" });
      if (!resp.ok) return;
      const info = await resp.json();
      if (info && info.ok) {
        state.backendReady = true;
        state.backendGpu = info.gpu || "CPU";
        updatePill(info.cuda ? "HTDemucs GPU Ready" : "HTDemucs Ready", "ok");
        el.modelInfoText.textContent = `Studio backend: HTDemucs 4-Stem Agent (${state.backendGpu}) + ONNX offline modes`;
        if (info.has_demo && el.loadStudioDemoBtn) {
          el.loadStudioDemoBtn.style.display = "inline-flex";
        }
      }
    } catch (_) {
      state.backendReady = false;
    }
  }

  async function boot() {
    wireEvents();
    try {
      await initConfig();
      await tryAutoLoadModel();
      await checkBackendStatus();
      updateButtons();
    } catch (err) {
      updatePill("Config Error", "warn");
      showNotice(err.message);
    }

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  boot();
})();
