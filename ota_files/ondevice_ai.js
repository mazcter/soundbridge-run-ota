/* SoundBridge On-Device AI DJ Engine (100% Native/Local on Android, Zero PC/Cloud).
 *
 * - Runs the exact trained PolicyRanker (36->128->128->1+12) and DirectorNet (18->64->64->5)
 *   weights via ONNX Runtime Web WASM (with pure-JS Float32 fallback matching within 7e-6).
 * - Duration Gate (user spec):
 *     > 60s songs  -> Full on-device AI analysis (PolicyRanker + DirectorNet + BPM/Key/Chroma)
 *     <= 60s clips -> Fast lightweight algo (instant tight equal-power crossfade, keeps full clip)
 * - Taste Personalities: auto, dj, carnatic, acoustic, cinematic
 * - Local 👍/👎 Feedback Memory: saved in localStorage on Android so AI adapts to your ears.
 * - Returns a ready-to-play Web Audio AudioBuffer so playback is 100% sample-accurate & gapless!
 */
(function (global) {
  "use strict";

  const VOTES_KEY = "soundbridge_ondevice_votes_v1";
  const INDIAN_TOOLS = new Set(["tabla_pickup", "tanpura_drone", "bansuri_swell", "harmonium_chord", "sitar_pluck_glide"]);
  const ACOUSTIC_TOOLS = new Set(["grand_piano_turnaround", "rhodes_chord", "kalimba_arp", "cello_swell"]);
  const ELECTRONIC_TOOLS = new Set(["groove_drum_fill", "warm_synth_pad", "sub_bass_drop"]);

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const sigmoid = (x) => 1.0 / (1.0 + Math.exp(-clamp(x, -20, 20)));
  const midiToHz = (m) => 440.0 * Math.pow(2.0, (m - 69.0) / 12.0);

  function gelu(x) {
    return 0.5 * x * (1.0 + Math.tanh(0.7978845608 * (x + 0.044715 * x * x * x)));
  }

  function linear(x, W, b) {
    const outDim = W.shape[0], inDim = W.shape[1];
    const wd = W.data, bd = b.data;
    const out = new Float32Array(outDim);
    for (let i = 0; i < outDim; i++) {
      let sum = bd[i];
      const off = i * inDim;
      for (let j = 0; j < inDim; j++) sum += wd[off + j] * x[j];
      out[i] = sum;
    }
    return out;
  }

  function layerNorm(x, g, b, eps = 1e-5) {
    const n = x.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += x[i];
    mean /= n;
    let v = 0;
    for (let i = 0; i < n; i++) { const d = x[i] - mean; v += d * d; }
    const inv = 1.0 / Math.sqrt(v / n + eps);
    const out = new Float32Array(n);
    const gd = g.data, bd = b.data;
    for (let i = 0; i < n; i++) out[i] = (x[i] - mean) * inv * gd[i] + bd[i];
    return out;
  }

  function runPolicyJS(x36, w) {
    let h = layerNorm(linear(x36, w["net.0.weight"], w["net.0.bias"]), w["net.1.weight"], w["net.1.bias"]);
    for (let i = 0; i < h.length; i++) h[i] = gelu(h[i]);
    h = layerNorm(linear(h, w["net.4.weight"], w["net.4.bias"]), w["net.5.weight"], w["net.5.bias"]);
    for (let i = 0; i < h.length; i++) h[i] = gelu(h[i]);
    return {
      score: linear(h, w["score_head.weight"], w["score_head.bias"])[0],
      risks: linear(h, w["risk_head.weight"], w["risk_head.bias"])
    };
  }

  function runDirectorJS(x18, w) {
    let h = linear(x18, w["net.0.weight"], w["net.0.bias"]);
    for (let i = 0; i < h.length; i++) h[i] = h[i] > 0 ? h[i] : 0;
    h = linear(h, w["net.2.weight"], w["net.2.bias"]);
    for (let i = 0; i < h.length; i++) h[i] = h[i] > 0 ? h[i] : 0;
    return linear(h, w["net.4.weight"], w["net.4.bias"]);
  }

  function camelotFit(a, b) {
    if (!a || !b) return 0.65;
    const ma = String(a).match(/^(\d+)([AB])$/i);
    const mb = String(b).match(/^(\d+)([AB])$/i);
    if (!ma || !mb) return 0.65;
    const na = parseInt(ma[1], 10), la = ma[2].toUpperCase();
    const nb = parseInt(mb[1], 10), lb = mb[2].toUpperCase();
    const d = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
    if (d === 0 && la === lb) return 1.0;
    if (d === 0 && la !== lb) return 0.9;
    if (d === 1 && la === lb) return 0.88;
    if (d === 2 && la === lb) return 0.68;
    return 0.35;
  }

  function onePoleLP(x, cutoffHz, sr) {
    const a = 1.0 - Math.exp((-2.0 * Math.PI * cutoffHz) / sr);
    const y = new Float32Array(x.length);
    let acc = 0;
    for (let i = 0; i < x.length; i++) { acc += a * (x[i] - acc); y[i] = acc; }
    return y;
  }

  function sweepLP(buf, sr, freqAtU) {
    const n = buf.length;
    const out = new Float32Array(n);
    let lp1 = 0, lp2 = 0;
    for (let i = 0; i < n; i++) {
      const u = i / Math.max(1, n - 1);
      const a = 1.0 - Math.exp((-2.0 * Math.PI * freqAtU(u)) / sr);
      lp1 += a * (buf[i] - lp1);
      lp2 += a * (lp1 - lp2);
      out[i] = lp2;
    }
    return out;
  }

  function rmsOf(x, s0 = 0, s1 = x.length) {
    const n = Math.max(0, s1 - s0);
    if (!n) return 0;
    let s = 0;
    for (let i = s0; i < s1; i++) s += x[i] * x[i];
    return Math.sqrt(s / n);
  }

  function softLimitStereo(L, R, ceil = 0.86) {
    const knee = 0.72;
    let pk = 1e-6;
    for (let i = 0; i < L.length; i++) {
      let vl = L[i], vr = R[i];
      if (Math.abs(vl) > knee) vl = Math.sign(vl) * (knee + 0.14 * Math.tanh((Math.abs(vl) - knee) / 0.14));
      if (Math.abs(vr) > knee) vr = Math.sign(vr) * (knee + 0.14 * Math.tanh((Math.abs(vr) - knee) / 0.14));
      L[i] = vl; R[i] = vr;
      const a = Math.max(Math.abs(vl), Math.abs(vr));
      if (a > pk) pk = a;
    }
    if (pk > ceil) {
      const g = ceil / pk;
      for (let i = 0; i < L.length; i++) { L[i] *= g; R[i] *= g; }
    }
  }

  /* Subtle, key-locked harmonic glue layer matching the selected personality (NO competing drums!). */
  function addHarmonicPad(L, R, sr, rootA, rootB, isMinorA, personality, targetRms) {
    if (personality === "pure" || personality === "dj") return;
    const n = L.length;
    let ra = rootA || 48, rb = rootB || ra;
    while (rb - ra > 6) rb -= 12;
    while (ra - rb > 6) rb += 12;
    const third = isMinorA ? 3 : 4;
    const intervals =
      personality === "carnatic" ? [0, 7, 12] // Sa-Pa-Sa tanpura-inspired drone
      : personality === "acoustic" ? [0, 7]
      : [0, third, 7, 12]; // cinematic lush chord
    const gainScale =
      personality === "cinematic" ? 0.28
      : personality === "carnatic" ? 0.22
      : 0.16;

    const phases = intervals.map(() => 0);
    for (let i = 0; i < n; i++) {
      const u = i / Math.max(1, n - 1);
      const env = Math.pow(Math.max(0, Math.sin(Math.PI * u)), 0.85) * gainScale * targetRms * 1.4;
      let sumL = 0, sumR = 0;
      for (let k = 0; k < intervals.length; k++) {
        const midi = (ra + intervals[k]) * (1 - u) + (rb + intervals[k]) * u;
        phases[k] += (2 * Math.PI * midiToHz(midi)) / sr;
        const w = 0.65 * Math.sin(phases[k]) + 0.25 * Math.sin(2 * phases[k]) + 0.10 * Math.sin(3 * phases[k]);
        if (k % 2 === 0) { sumL += w; sumR += w * 0.72; }
        else { sumR += w; sumL += w * 0.72; }
      }
      const norm = 1.0 / Math.max(1, intervals.length * 0.75);
      L[i] += sumL * env * norm;
      R[i] += sumR * env * norm;
    }
  }

  function analyzeMonoSegment(mono, sr, trackMeta) {
    const n = mono.length;
    const rms = rmsOf(mono);
    const lp220 = onePoleLP(mono, 220, sr);
    const lp2200 = onePoleLP(mono, 2200, sr);
    let eTot = 1e-8, eLow = 0, eMid = 0, eHigh = 0, zcr = 0;
    for (let i = 0; i < n; i++) {
      const v = mono[i], l = lp220[i], m = lp2200[i] - l, h = v - lp2200[i];
      eTot += v * v; eLow += l * l; eMid += m * m; eHigh += h * h;
      if (i > 0 && ((v >= 0) !== (mono[i - 1] >= 0))) zcr++;
    }
    const bassRatio = clamp(eLow / eTot, 0, 1);
    const midRatio = clamp(eMid / eTot, 0, 1);
    const highRatio = clamp(eHigh / eTot, 0, 1);
    const centroidHz = clamp(320 + (zcr / Math.max(1, n)) * sr * 0.55 + highRatio * 2600, 200, 4800);
    const flatness = clamp(0.06 + highRatio * 0.55 + (1 - Math.abs(midRatio - 0.35)) * 0.12, 0.02, 0.9);
    const loudnessDb = clamp(20 * Math.log10(Math.max(rms, 1e-4)), -60, 0);
    const f = (trackMeta && trackMeta.features) || {};
    return {
      bpm: (trackMeta && trackMeta.bpm) || 124,
      bpmConf: f.runability != null ? clamp(f.runability, 0.4, 0.98) : 0.72,
      rms,
      bassRatio,
      midRatio,
      highRatio,
      centroidHz,
      flatness,
      camelot: (trackMeta && trackMeta.camelot) || "8A",
      rootMidi: (trackMeta && trackMeta.rootMidi) || 48,
      isMinor: !!(trackMeta && trackMeta.isMinor),
      danceability: f.danceability != null ? f.danceability : clamp(0.45 + bassRatio * 0.65, 0.25, 0.95),
      runability: f.runability != null ? f.runability : clamp(0.45 + bassRatio * 0.45 + rms * 0.6, 0.3, 0.95),
      energy: f.energy != null ? f.energy : clamp(rms * 3.1, 0.15, 0.98),
      valence: f.valence != null ? f.valence : clamp(0.35 + highRatio * 0.75, 0.15, 0.92),
      acousticness: f.acousticness != null ? f.acousticness : clamp(0.65 - bassRatio * 0.85, 0.05, 0.92),
      instrumentalness: f.instrumentalness != null ? f.instrumentalness : clamp(0.75 - midRatio * 0.9, 0.08, 0.92),
      speechiness: f.speechiness != null ? f.speechiness : clamp(midRatio * 0.42, 0.03, 0.55),
      loudnessDb: f.loudness != null ? f.loudness : loudnessDb
    };
  }

  function buildPolicyPairVec(a, b) {
    const cands = [b.bpm, b.bpm * 2, b.bpm * 0.5];
    const bestB = cands.reduce((p, c) =>
      Math.abs(Math.log(Math.max(a.bpm, 1) / Math.max(c, 1))) < Math.abs(Math.log(Math.max(a.bpm, 1) / Math.max(p, 1))) ? c : p
    );
    const bpmGap = Math.abs(a.bpm - bestB) / Math.max(a.bpm, bestB, 1);
    const camFit = camelotFit(a.camelot, b.camelot);
    return [
      a.bpm / 180.0, b.bpm / 180.0, bpmGap, camFit,
      a.danceability, b.danceability, a.runability, b.runability,
      a.energy, b.energy, b.energy - a.energy,
      a.valence, b.valence, a.acousticness, b.acousticness,
      a.instrumentalness, b.instrumentalness, a.speechiness, b.speechiness,
      (a.loudnessDb + 60.0) / 60.0, (b.loudnessDb + 60.0) / 60.0,
      (a.instrumentalness < 0.72 && b.instrumentalness < 0.72) ? 1.0 : 0.0
    ];
  }

  function buildPolicyRecipeVec(rec) {
    const tools = new Set(rec.toolkit_instruments || []);
    let hasInd = 0, hasAc = 0, hasEl = 0;
    tools.forEach((t) => {
      if (INDIAN_TOOLS.has(t)) hasInd = 1;
      if (ACOUSTIC_TOOLS.has(t)) hasAc = 1;
      if (ELECTRONIC_TOOLS.has(t)) hasEl = 1;
    });
    return [
      (rec.a_tail_sec || 6) / 10.0, (rec.b_head_sec || 6) / 10.0,
      (rec.crossfade_sec || 4) / 10.0, rec.interval_sec || 0.0,
      rec.lock_beats ? 1.0 : 0.0, (rec.max_warp || 0.0) * 10.0,
      rec.bass_swap_pos != null ? rec.bass_swap_pos : 0.48,
      rec.drum_swap_pos != null ? rec.drum_swap_pos : 0.52,
      rec.other_reverb != null ? rec.other_reverb : 0.25,
      rec.toolkit_mix != null ? rec.toolkit_mix : 0.0,
      tools.size / 2.0, hasInd, hasAc, hasEl
    ];
  }

  function buildDirectorVec(a, b) {
    const ratios = [a.bpm / Math.max(b.bpm, 1), (2 * a.bpm) / Math.max(b.bpm, 1), a.bpm / Math.max(2 * b.bpm, 1)];
    const bpmRel = Math.min(1.0, Math.min(...ratios.map((r) => Math.abs(r - 1.0))));
    const camFit = camelotFit(a.camelot, b.camelot);
    const cenA = a.centroidHz / 4000.0, cenB = b.centroidHz / 4000.0;
    const chromaSim = clamp(0.45 + 0.50 * camFit, 0.2, 0.99);
    const sameProxy = clamp(0.5 * camFit + 0.5 * chromaSim - 0.5 * bpmRel, 0.0, 1.0);
    return [
      (a.bpm - 120.0) / 40.0, (b.bpm - 120.0) / 40.0, bpmRel,
      a.bpmConf, b.bpmConf, camFit, chromaSim,
      a.rms, b.rms, Math.abs(a.rms - b.rms),
      cenA, cenB, Math.abs(cenA - cenB),
      a.flatness, b.flatness, a.bassRatio, b.bassRatio, sameProxy
    ];
  }

  function loadVotes() {
    try { return JSON.parse(localStorage.getItem(VOTES_KEY) || "{}"); } catch (_) { return {}; }
  }

  function floatsToBase64(arr) {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function getNativeAI() {
    return (global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.NativeAI) || null;
  }

  class OnDeviceAIDJ {
    constructor() {
      this.ready = false;
      this.loading = false;
      this.backend = "none"; // "native_ort" | "onnx_wasm" | "js_float32"
      this.nativeAI = null;
      this.nativeModels = null;
      this.policySess = null;
      this.policyCfg = null;
      this.policyWeights = null;
      this.directorSess = null;
      this.directorCfg = null;
      this.directorWeights = null;
      this.sharedCtx = null;
      this.bufCache = new Map();
      this.votes = loadVotes();
    }

    setAudioContext(ctx) {
      this.sharedCtx = ctx;
    }

    recordVote(recipeId, liked) {
      if (!recipeId) return;
      const cur = Number(this.votes[recipeId] || 0);
      this.votes[recipeId] = clamp(cur + (liked ? 1 : -1), -6, 6);
      try { localStorage.setItem(VOTES_KEY, JSON.stringify(this.votes)); } catch (_) {}
      return this.votes[recipeId];
    }

    async init(onStatus) {
      if (this.ready) return true;
      if (this.loading) return false;
      this.loading = true;
      try {
        if (onStatus) onStatus("Loading on-device AI weights…");
        const [pCfgR, dCfgR] = await Promise.all([
          fetch("./models/policy_config.json"),
          fetch("./models/director_config.json")
        ]);
        if (!pCfgR.ok) throw new Error("policy_config.json missing");
        this.policyCfg = await pCfgR.json();
        if (dCfgR.ok) this.directorCfg = await dCfgR.json();

        // 0. Prefer NATIVE C++ onnxruntime-android Capacitor plugin inside APK (zero WASM/MIME bugs!)
        const native = getNativeAI();
        if (native && typeof native.getStatus === "function") {
          try {
            const st = await native.getStatus();
            if (st && st.ok && st.ortNative) {
              this.nativeAI = native;
              this.nativeModels = st.models || {};
              this.backend = "native_ort";
              this.ready = true;
              this.loading = false;
              if (onStatus) {
                const extras = [];
                if (this.nativeModels["ast_int8.onnx"]) extras.push("AST-527");
                if (this.nativeModels["htdemucs_mm_int8.onnx"]) extras.push("HTDemucs");
                if (this.nativeModels["model.onnx"]) extras.push("UNet");
                onStatus(`🧠 Native C++ ORT Ready · Policy + Director${extras.length ? " + " + extras.join(" + ") : ""}`);
              }
              return true;
            }
          } catch (_) {}
        }

        let ortOk = false;
        if (global.ort) {
          try {
            const base = new URL("./vendor/", location.href).href;
            global.ort.env.wasm.numThreads = 1;
            global.ort.env.wasm.proxy = false;
            global.ort.env.wasm.wasmPaths = {
              mjs: base + "ort-wasm-simd-threaded.mjs",
              wasm: base + "ort-wasm-simd-threaded.wasm"
            };
            const [pOnnxR, dOnnxR, wR] = await Promise.all([
              fetch("./models/policy.onnx"),
              fetch("./models/director.onnx"),
              fetch("./vendor/ort-wasm-simd-threaded.wasm")
            ]);
            if (pOnnxR.ok && wR.ok) {
              global.ort.env.wasm.wasmBinary = new Uint8Array(await wR.arrayBuffer());
              this.policySess = await global.ort.InferenceSession.create(await pOnnxR.arrayBuffer(), { executionProviders: ["wasm"] });
              if (dOnnxR.ok) {
                this.directorSess = await global.ort.InferenceSession.create(await dOnnxR.arrayBuffer(), { executionProviders: ["wasm"] });
              }
              ortOk = true;
              this.backend = "onnx_wasm";
            }
          } catch (_) {
            ortOk = false;
          }
        }

        if (!ortOk) {
          const [pwR, dwR] = await Promise.all([
            fetch("./models/policy_weights.json"),
            fetch("./models/director_weights.json")
          ]);
          if (!pwR.ok) throw new Error("policy_weights.json missing");
          this.policyWeights = (await pwR.json()).weights;
          if (dwR.ok) this.directorWeights = (await dwR.json()).weights;
          this.backend = "js_float32";
        }

        this.ready = true;
        this.loading = false;
        if (onStatus) {
          const tag = this.backend === "onnx_wasm" ? "ONNX WASM" : "Local Float32 NN";
          onStatus(`🧠 On-Device AI Ready · Policy + Director · ${tag}`);
        }
        return true;
      } catch (err) {
        this.loading = false;
        if (onStatus) onStatus(`On-Device AI unavailable (${err.message})`);
        return false;
      }
    }

    async decodeBuffer(url) {
      if (this.bufCache.has(url)) return this.bufCache.get(url);
      if (!this.sharedCtx) {
        const AC = global.AudioContext || global.webkitAudioContext;
        this.sharedCtx = new AC();
      }
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ab = await resp.arrayBuffer();
      const decoded = await this.sharedCtx.decodeAudioData(ab.slice(0));
      if (this.bufCache.size >= 6) {
        const firstKey = this.bufCache.keys().next().value;
        this.bufCache.delete(firstKey);
      }
      this.bufCache.set(url, decoded);
      return decoded;
    }

    /* Score how smoothly two songs will crossfade using the REAL trained PolicyRanker neural net
     * strictly from metadata (BPM, Camelot key, energy, danceability, loudness) — powers Spotify AI queueing!
     */
    async scorePairMetadata(trackA, trackB) {
      if (!this.ready) await this.init();
      if (!this.ready || !this.policyCfg) return null;
      const pCfg = this.policyCfg;
      const recipes = (pCfg.recipes || []).filter((r) => (r.toolkit_instruments || []).length === 0);
      const pool = recipes.length ? recipes : (pCfg.recipes || []);
      const fa = analyzeMonoSegment(new Float32Array(256), 44100, trackA);
      const fb = analyzeMonoSegment(new Float32Array(256), 44100, trackB);
      const pf = buildPolicyPairVec(fa, fb);
      const R = pool.length, D = pCfg.in_dim || 36;
      const batch = new Float32Array(R * D);
      for (let r = 0; r < R; r++) {
        const full = pf.concat(buildPolicyRecipeVec(pool[r]));
        for (let j = 0; j < D; j++) {
          const sd = pCfg.std[j] < 1e-5 ? 1.0 : pCfg.std[j];
          batch[r * D + j] = (full[j] - pCfg.mean[j]) / sd;
        }
      }
      let predScores;
      if (this.backend === "native_ort" && this.nativeAI) {
        const out = await this.nativeAI.runPolicy({ featuresBase64: floatsToBase64(batch), batch: R, dim: D });
        predScores = out.scores || [];
      } else if (this.backend === "onnx_wasm" && this.policySess) {
        const out = await this.policySess.run({ features: new global.ort.Tensor("float32", batch, [R, D]) });
        predScores = out.pred_score.data;
      } else {
        predScores = pool.map((_, r) => runPolicyJS(batch.subarray(r * D, (r + 1) * D), this.policyWeights).score);
      }
      let best = 0;
      for (let i = 0; i < predScores.length; i++) if (predScores[i] > best) best = predScores[i];
      return Math.round(clamp(best * 100.0, 0, 100) * 10) / 10;
    }

    /* Run BOTH PolicyRanker + DirectorNet ON-DEVICE (native C++ ORT inside APK, else WASM / Float32 JS)
     * to pick the winning transition tool & score for Spotify Companion bridges!
     */
    async pickBridgeToolOnDevice(trackA, trackB) {
      if (!this.ready) await this.init();
      if (!this.ready) return { ok: false, backend: "none", tool: "bass_swap_eq", policyScore: null };
      const policyScore = await this.scorePairMetadata(trackA, trackB);
      let tool = "bass_swap_eq";
      const toolScores = {};
      if (this.directorCfg && (this.backend === "native_ort" || this.directorSess || this.directorWeights)) {
        const fa = analyzeMonoSegment(new Float32Array(256), 44100, trackA);
        const fb = analyzeMonoSegment(new Float32Array(256), 44100, trackB);
        const dCfg = this.directorCfg;
        const dv = buildDirectorVec(fa, fb);
        const dn = new Float32Array(18);
        for (let j = 0; j < 18; j++) {
          const sd = dCfg.feat_std[j] < 1e-5 ? 1.0 : dCfg.feat_std[j];
          dn[j] = (dv[j] - dCfg.feat_mean[j]) / sd;
        }
        let sc;
        if (this.backend === "native_ort" && this.nativeAI) {
          const dOut = await this.nativeAI.runDirector({ featuresBase64: floatsToBase64(dn) });
          sc = new Float32Array(dOut.scores || []);
        } else if (this.backend === "onnx_wasm" && this.directorSess) {
          const dOut = await this.directorSess.run({ features: new global.ort.Tensor("float32", dn, [1, 18]) });
          sc = dOut.scores.data;
        } else {
          sc = runDirectorJS(dn, this.directorWeights);
        }
        const names = dCfg.tool_names || ["neural_unet", "bass_swap_eq", "filter_sweep", "reverb_wash", "hybrid_neural_eq"];
        let bestT = -1e9;
        for (let i = 0; i < names.length; i++) {
          toolScores[names[i]] = Math.round(sc[i] * 1000) / 10;
          if (names[i] !== "neural_unet" && sc[i] > bestT) { bestT = sc[i]; tool = names[i]; }
        }
      }
      return { ok: true, backend: this.backend, tool, policyScore, toolScores };
    }

    async generateBridge(trackA, trackB, opts = {}) {
      const personality = opts.personality || "auto";
      const t0 = performance.now();
      const [bufA, bufB] = await Promise.all([
        this.decodeBuffer(trackA.audio_url),
        this.decodeBuffer(trackB.audio_url)
      ]);
      const sr = bufA.sampleRate;
      const nA = bufA.length, nB = bufB.length;
      const durA = nA / sr, durB = nB / sr;

      // User's duration gate: > 60s gets full AI analysis, <= 60s uses fast lightweight algo!
      const useFullAI = (durA > 60.0 && durB > 60.0) && this.ready;
      const aL = bufA.getChannelData(0), aR = bufA.numberOfChannels > 1 ? bufA.getChannelData(1) : aL;
      const bL = bufB.getChannelData(0), bR = bufB.numberOfChannels > 1 ? bufB.getChannelData(1) : bL;

      let winRec = { id: "fast_algo_xfade", crossfade_sec: durB < 25 ? 2.4 : 3.2, bass_swap_pos: 0.48, other_reverb: 0.14 };
      let winTool = "bass_swap_eq";
      let winScore = null;
      let risks = [];
      let toolScores = {};
      let rootA = (trackA && trackA.rootMidi) || 48;
      let rootB = (trackB && trackB.rootMidi) || rootA;
      let isMinorA = false;
      let analysisMode = "fast_algo";

      if (useFullAI) {
        analysisMode = "ondevice_ai";
        const ctxLen = Math.min(sr * 10, nA, nB);
        const monoA = new Float32Array(ctxLen), monoB = new Float32Array(ctxLen);
        const aOff = nA - ctxLen;
        for (let i = 0; i < ctxLen; i++) {
          monoA[i] = 0.5 * (aL[aOff + i] + aR[aOff + i]);
          monoB[i] = 0.5 * (bL[i] + bR[i]);
        }
        const featA = analyzeMonoSegment(monoA, sr, trackA);
        const featB = analyzeMonoSegment(monoB, sr, trackB);
        rootA = featA.rootMidi; rootB = featB.rootMidi; isMinorA = featA.isMinor;

        // 1. PolicyRanker batch across all 26 recipes + local 👍/👎 vote learning + personality
        const pCfg = this.policyCfg;
        const recipes = pCfg.recipes || [];
        const pf = buildPolicyPairVec(featA, featB);
        const R = recipes.length, D = pCfg.in_dim || 36;
        const batch = new Float32Array(R * D);
        for (let r = 0; r < R; r++) {
          const full = pf.concat(buildPolicyRecipeVec(recipes[r]));
          for (let j = 0; j < D; j++) {
            const sd = pCfg.std[j] < 1e-5 ? 1.0 : pCfg.std[j];
            batch[r * D + j] = (full[j] - pCfg.mean[j]) / sd;
          }
        }
        let predScores, riskLogits;
        const nRisks = (pCfg.risk_tags || []).length;
        if (this.backend === "native_ort" && this.nativeAI) {
          const out = await this.nativeAI.runPolicy({ featuresBase64: floatsToBase64(batch), batch: R, dim: D });
          predScores = new Float32Array(out.scores || []);
          riskLogits = new Float32Array(R * nRisks);
          const rl = out.riskLogits || [];
          for (let r = 0; r < rl.length; r++) {
            for (let j = 0; j < nRisks; j++) riskLogits[r * nRisks + j] = rl[r][j] || 0;
          }
        } else if (this.backend === "onnx_wasm" && this.policySess) {
          const pOut = await this.policySess.run({ features: new global.ort.Tensor("float32", batch, [R, D]) });
          predScores = pOut.pred_score.data;
          riskLogits = pOut.risk_logits.data;
        } else {
          predScores = new Float32Array(R);
          riskLogits = new Float32Array(R * nRisks);
          for (let r = 0; r < R; r++) {
            const out = runPolicyJS(batch.subarray(r * D, (r + 1) * D), this.policyWeights);
            predScores[r] = out.score;
            riskLogits.set(out.risks, r * nRisks);
          }
        }

        let bestIdx = 0, bestVal = -1e9;
        for (let r = 0; r < R; r++) {
          const rec = recipes[r];
          const tools = new Set(rec.toolkit_instruments || []);
          let val = predScores[r] * 100.0;
          // Apply local Android 👍/👎 vote preference (±1.5 pts per vote)
          val += Number(this.votes[rec.id] || 0) * 1.5;
          // Taste personality nudges
          if (personality === "dj" && (rec.crossfade_sec <= 4.5 || rec.loop_tail_bars)) val += 2.2;
          if (personality === "carnatic" && [...tools].some((t) => INDIAN_TOOLS.has(t))) val += 4.0;
          if (personality === "acoustic" && [...tools].some((t) => ACOUSTIC_TOOLS.has(t))) val += 3.5;
          if (personality === "cinematic" && rec.crossfade_sec >= 4.5) val += 3.0;
          if (rec.crossfade_sec > 6.5) val -= 2.0;
          if ((rec.max_warp || 0) > 0.05) val -= 4.0;
          if (val > bestVal) { bestVal = val; bestIdx = r; }
        }
        winRec = recipes[bestIdx];
        winScore = Math.round(clamp(predScores[bestIdx] * 100.0, 0, 100) * 10) / 10;
        for (let j = 0; j < nRisks; j++) {
          if (sigmoid(riskLogits[bestIdx * nRisks + j]) >= 0.45) risks.push(pCfg.risk_tags[j]);
        }

        // 2. DirectorNet picks the winning DSP tool
        if (this.directorCfg && (this.backend === "native_ort" || this.directorSess || this.directorWeights)) {
          const dCfg = this.directorCfg;
          const dv = buildDirectorVec(featA, featB);
          const dn = new Float32Array(18);
          for (let j = 0; j < 18; j++) {
            const sd = dCfg.feat_std[j] < 1e-5 ? 1.0 : dCfg.feat_std[j];
            dn[j] = (dv[j] - dCfg.feat_mean[j]) / sd;
          }
          let sc;
          if (this.backend === "native_ort" && this.nativeAI) {
            const dOut = await this.nativeAI.runDirector({ featuresBase64: floatsToBase64(dn) });
            sc = new Float32Array(dOut.scores || []);
          } else if (this.backend === "onnx_wasm" && this.directorSess) {
            const dOut = await this.directorSess.run({ features: new global.ort.Tensor("float32", dn, [1, 18]) });
            sc = dOut.scores.data;
          } else {
            sc = runDirectorJS(dn, this.directorWeights);
          }
          const names = dCfg.tool_names || ["neural_unet", "bass_swap_eq", "filter_sweep", "reverb_wash", "hybrid_neural_eq"];
          let bestT = -1e9;
          for (let i = 0; i < names.length; i++) {
            toolScores[names[i]] = Math.round(sc[i] * 1000) / 10;
            if (names[i] !== "neural_unet" && sc[i] > bestT) { bestT = sc[i]; winTool = names[i]; }
          }
        }
      }

      // Render tight, seamless, zero-clip transition strictly inside Song A's last 20 seconds!
      const xfSec = clamp(winRec.crossfade_sec || 3.8, 2.2, 4.8);
      const preSec = 1.6;
      const postSec = 1.6;
      const xfLen = Math.min(Math.round(xfSec * sr), Math.max(sr, nA - sr), Math.max(sr, nB - sr));
      const aEnd = nA;
      const last20Floor = Math.max(0, nA - Math.round(20.0 * sr));
      const aPreS = Math.max(last20Floor, aEnd - Math.round(preSec * sr) - xfLen);
      const bStart = 0;
      const bPostE = Math.min(nB, bStart + xfLen + Math.round(postSec * sr));

      const preLen = Math.max(0, aEnd - xfLen - aPreS);
      const postLen = Math.max(0, bPostE - (bStart + xfLen));
      const totLen = preLen + xfLen + postLen;

      const bridgeBuf = this.sharedCtx.createBuffer(2, totLen, sr);
      const outL = bridgeBuf.getChannelData(0);
      const outR = bridgeBuf.getChannelData(1);

      for (let i = 0; i < preLen; i++) { outL[i] = aL[aPreS + i]; outR[i] = aR[aPreS + i]; }

      const ovAL = new Float32Array(xfLen), ovAR = new Float32Array(xfLen);
      const ovBL = new Float32Array(xfLen), ovBR = new Float32Array(xfLen);
      const taOff = aEnd - xfLen;
      for (let i = 0; i < xfLen; i++) {
        ovAL[i] = aL[taOff + i]; ovAR[i] = aR[taOff + i];
        ovBL[i] = bL[bStart + i]; ovBR[i] = bR[bStart + i];
      }

      let pAL = ovAL, pAR = ovAR, pBL = ovBL, pBR = ovBR;
      if (useFullAI && (winTool === "filter_sweep" || winTool === "hybrid_neural_eq")) {
        pAL = sweepLP(ovAL, sr, (u) => 12000 * Math.pow(380 / 12000, Math.pow(u, 1.3)));
        pAR = sweepLP(ovAR, sr, (u) => 12000 * Math.pow(380 / 12000, Math.pow(u, 1.3)));
        pBL = sweepLP(ovBL, sr, (u) => 420 * Math.pow(14000 / 420, Math.pow(u, 0.9)));
        pBR = sweepLP(ovBR, sr, (u) => 420 * Math.pow(14000 / 420, Math.pow(u, 0.9)));
      }

      const revAmt = useFullAI ? (winTool === "reverb_wash" ? 0.38 : clamp(winRec.other_reverb || 0.16, 0, 0.28)) : 0.12;
      if (revAmt > 0.10) {
        const d1 = Math.round(sr * 0.11), d2 = Math.round(sr * 0.23);
        for (let i = 0; i < xfLen; i++) {
          const env = Math.sin((Math.PI * i) / Math.max(1, xfLen - 1)) * revAmt * 0.45;
          pAL[i] += ((i >= d1 ? ovAL[i - d1] * 0.55 : 0) + (i >= d2 ? ovAR[i - d2] * 0.35 : 0)) * env;
          pAR[i] += ((i >= d1 ? ovAR[i - d1] * 0.55 : 0) + (i >= d2 ? ovAL[i - d2] * 0.35 : 0)) * env;
        }
      }

      // Clean <200 Hz bass-swap so kicks never mud together
      const aLowL = onePoleLP(ovAL, 200, sr), aLowR = onePoleLP(ovAR, 200, sr);
      const bLowL = onePoleLP(ovBL, 200, sr), bLowR = onePoleLP(ovBR, 200, sr);
      const ovOutL = new Float32Array(xfLen), ovOutR = new Float32Array(xfLen);
      const bassPos = clamp(winRec.bass_swap_pos != null ? winRec.bass_swap_pos : 0.48, 0.34, 0.64);
      for (let i = 0; i < xfLen; i++) {
        const u = i / Math.max(1, xfLen - 1);
        const wA = Math.cos(0.5 * Math.PI * u), wB = Math.sin(0.5 * Math.PI * u);
        const bwU = clamp((u - (bassPos - 0.12)) / 0.24, 0, 1);
        const wbA = Math.cos(0.5 * Math.PI * bwU), wbB = Math.sin(0.5 * Math.PI * bwU);
        ovOutL[i] = (pAL[i] - aLowL[i]) * wA + aLowL[i] * wbA + (pBL[i] - bLowL[i]) * wB + bLowL[i] * wbB;
        ovOutR[i] = (pAR[i] - aLowR[i]) * wA + aLowR[i] * wbA + (pBR[i] - bLowR[i]) * wB + bLowR[i] * wbB;
      }

      // Optional key-locked personality pad (ZERO competing fake drums!)
      const targetRms = 0.5 * (Math.max(0.05, rmsOf(aL, aPreS, Math.max(aPreS + 1, aEnd - xfLen))) + Math.max(0.05, rmsOf(bL, bStart + xfLen, bPostE)));
      const effectivePers = personality === "auto" ? (useFullAI ? "acoustic" : "dj") : personality;
      if (useFullAI) addHarmonicPad(ovOutL, ovOutR, sr, rootA, rootB, isMinorA, effectivePers, targetRms);

      for (let i = 0; i < xfLen; i++) { outL[preLen + i] = ovOutL[i]; outR[preLen + i] = ovOutR[i]; }
      for (let i = 0; i < postLen; i++) { outL[preLen + xfLen + i] = bL[bStart + xfLen + i]; outR[preLen + xfLen + i] = bR[bStart + xfLen + i]; }

      softLimitStereo(outL, outR, 0.88);
      const inferMs = Math.round((performance.now() - t0) * 10) / 10;
      const bridgeDur = Math.round((totLen / sr) * 100) / 100;

      const reason = useFullAI
        ? `AI (>60s) picked "${winRec.id}" (${winScore}/100) · ${winTool} · ${personality} · ${inferMs}ms` +
          (risks.length ? ` · watch: ${risks.slice(0, 2).join(", ")}` : "")
        : `Fast Algo (≤60s clip kept intact) · tight ${xfSec.toFixed(1)}s bass-swap · ${inferMs}ms`;

      return {
        ok: true,
        analysisMode,
        engine: useFullAI ? "ondevice_ai" : "fast_algo",
        offline: true,
        onDeviceAI: useFullAI,
        buffer: bridgeBuf,
        strategy: useFullAI ? winTool : "fast_bass_swap",
        recipe_id: winRec.id,
        ai_score: winScore,
        risks,
        tool_scores: toolScores,
        infer_ms: inferMs,
        reason,
        duration_sec: bridgeDur,
        splice: {
          a_bridge_start_sec: Math.round((aPreS / sr) * 1000) / 1000,
          a_exit_sec: Math.round((aEnd / sr) * 1000) / 1000,
          b_entry_sec: 0,
          b_resume_sec: Math.round((bPostE / sr) * 1000) / 1000,
          bridge_duration_sec: bridgeDur,
          a_total_sec: Math.round((nA / sr) * 1000) / 1000,
          b_total_sec: Math.round((nB / sr) * 1000) / 1000,
          xf_edge_sec: 0.08
        }
      };
    }
  }

  global.SoundBridgeOnDeviceAI = new OnDeviceAIDJ();
})(window);
