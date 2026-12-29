<p align="center">
  <img src="docs/assets/hero_banner.png" alt="SoundBridge Run — On-Device AI DJ & Cadence-Adaptive Running Engine" width="100%" />
</p>

<p align="center">
  <a href="https://mazcter.github.io/soundbridge-run-ota/"><img src="https://img.shields.io/badge/Live_Web_App-v1.8.96-22d3ee?style=for-the-badge" alt="Live Web App" /></a>
  <a href="https://github.com/mazcter/soundbridge-run-ota/releases/tag/v1.8"><img src="https://img.shields.io/badge/Android_APK-v1.8_(215.8_MiB)-34d399?style=for-the-badge" alt="Android APK" /></a>
  <a href="docs/benchmarks.md"><img src="https://img.shields.io/badge/Bass_Clash-%E2%88%9296.6%25-a78bfa?style=for-the-badge" alt="Bass Clash Reduction" /></a>
  <a href="docs/benchmarks.md"><img src="https://img.shields.io/badge/Vocal_Clash-%E2%88%9277.0%25-60a5fa?style=for-the-badge" alt="Vocal Clash Reduction" /></a>
  <a href="docs/architecture.md"><img src="https://img.shields.io/badge/Cloud_Dependency-Zero_(Offline)-fb7185?style=for-the-badge" alt="Offline" /></a>
</p>

<p align="center">
  <b><a href="docs/architecture.md">Architecture Deep Dive</a></b> ·
  <b><a href="docs/evolution.md">Version Evolution (v0.1 → v1.8.96)</a></b> ·
  <b><a href="docs/benchmarks.md">Benchmarks & Methodology</a></b> ·
  <b><a href="https://mazcter.github.io/soundbridge-run-ota/">Launch Web App</a></b>
</p>

---

## Why This Project Exists

Most running music apps play static playlists, and most "AI DJ" demos rely on cloud GPUs or brittle crossfades that mash two kick drums and two vocalists together.

**SoundBridge Run** asks a single systems-and-ML question:

> *Can a phone listen to how you run, dynamically pick the right next track at its original BPM, align the downbeats, separate/shape stems with neural curves trained without scraped copyrighted mixes, and execute zero-cut transitions **100% locally on Android**?*

This repository hosts the **open web app, compact model weights, pure numerical 8K search index, incremental delta OTA pipeline, and full engineering documentation** for SoundBridge Run. *(No copyrighted or personal audio files are hosted in this public repository.)*

---

## Key Results at a Glance

| Metric | Baseline | SoundBridge Run (`v1.8.96`) | Delta |
| :--- | :---: | :---: | :---: |
| **Bass clash penalty** *(36 unseen pairs)* | `0.885` *(naive)* / `0.141` *(static DJ)* | **`0.030`** | **−96.6% vs naive / −78.7% vs static** |
| **Vocal clash penalty** *(36 unseen pairs)* | `0.266` *(naive)* / `0.264` *(static DJ)* | **`0.061`** | **−77.1% vs naive / −76.9% vs static** |
| **Transition energy std** *(36 unseen pairs)* | `2.301 dB` *(naive)* | **`1.809 dB`** | **−21.4% smoother** |
| **BridgeRankerV2 error** *(90 unseen triplets)* | `14.78 pts` MAE *(v1 heuristic)* | **`5.77 pts` MAE** | **−61.0% error** |
| **BridgeRankerV2 rank correlation** | `ρ = 0.618` *(v1)* | **`ρ = 0.810` (`R² = 0.640`)** | **+0.192 Spearman ρ** |
| **Offline 8K corpus search latency** | — | **`45–47 ms`** *(on-device)* | `1.20 MB` binary index |
| **HTDemucs `MatMul`-INT8 parity** | `FP32` *(too heavy)* | **`cos_wav = 1.00000`**, `cos_spec = 0.99946` | `84.9 MB` native APK |
| **AudioSet AST-527 INT8 parity** | `FP32` *(too heavy)* | **`cos_sim = 0.99997`**, `top1_match = 1` | `90.1 MB` native APK |

---

## System Architecture

<p align="center">
  <img src="docs/assets/system_architecture.png" alt="End-to-End System Architecture" width="100%" />
</p>

SoundBridge Run separates **heavy offline training/critics** (PC RTX 4060 GPU) from **tiny, deterministic, zero-cloud mobile inference** (native Android ONNX Runtime + Web Audio):

1. **Body Sensors & User Intent** — Reads Android GPS (`accuracy < 60 m`, teleport jump filter), accelerometer step cadence, and a user-drawn **Z1–Z5 intensity curve**, smoothed over a **20-second rolling window** so one GPS glitch never whipsaws the playlist.
2. **Dynamic Queue Scheduler** — Re-ranks unused songs every second using energy fit, natural `0.5× / 1× / 2×` cadence fit (preserving **original BPM `1.0×`**), Camelot harmonic compatibility, genre tags, and a motivation tilt (up to `±17 pts`).
3. **8K Corpus + `BridgeRankerV2`** — Compresses **7,999 indexed tracks** (FMA + 5 bundled running tracks) tagged with **MIT AudioSet AST-527** probabilities into a `1.20 MB` offline binary index searched in `45–47 ms`.
4. **Compact On-Device Neural Stack** —
   - **`MobileStemDJNet`** (`27,856` params, **`113.6 KB` ONNX** / `228.9 KB` JSON): Conv1D Residual Mixer Net predicting **16 continuous DJ control curves × 16 steps** distilled from a differentiable PyTorch DJ oracle.
   - **`PolicyRanker`** (`94.6 KB` ONNX): Scores 26 candidate transition recipes + 12 risk tags (`val MAE = 2.602 pts`, trained on 416 self-play ratings).
   - **`DirectorNet`** (`23.1 KB` ONNX): Picks the best DSP transition tool (`bass_swap_eq`, `filter_sweep`, `reverb_wash`, `neural_unet`, `hybrid_neural_eq`) per pair.
   - **`HTDemucs MM-INT8`** (`84.9 MB`) & **`AST-527 INT8`** (`90.1 MB`): Bundled inside the native `arm64-v8a` APK with verified near-lossless quantization parity.
5. **Gapless Hardware Audio Engine** — Replaces multi-`<audio>` switching with a single `AudioContext` clock locking `Song A → Bridge → Song B` **3.0s before transition**, plus a `-1.4 dBTP` soft-knee limiter (`0` clipped samples across all 25 bundled MP3s).
6. **Zero-Duplication Delta OTA** — `OtaOverlay.java` + `AppUpdaterPlugin.java` overlay only SHA-256-changed web assets (`KB`-sized cumulative updates in `< 0.5s`) on top of the `arm64-v8a` APK.

👉 **Full equations, tensor shapes, DSP formulas, and native quantization notes:** [docs/architecture.md](docs/architecture.md)

---

## Inside a Real Neural DJ Transition

Instead of black-box waveform synthesis or hand-coded crossfades, **`MobileStemDJNet`** outputs interpretable 16-step mixer automation curves for real separated stems:

<p align="center">
  <img src="docs/assets/neural_dj_curves.png" alt="Live MobileStemDJNet Curves on FMA #074348 to #086761" width="100%" />
</p>

On this live unseen electronic pair (`FMA #074348 → FMA #086761`, both `120 BPM`, **Bar-1 phase aligned `+10 ms`**):
- **`drums_a` drops out early (~4.5s)** while **`other_a` stays alive as a harmonic bridge bed**.
- **`eq_low_a` and `eq_low_b` execute a single crisp bass swap (~5.85s)** so two kick drums never muddy the low end.
- **Measured outcome:** `vocal_clash = 0.000`, `bass_clash = 0.022`, `energy_std = 1.11 dB`, `Seam A = −1.0 dB`, `Seam B = +0.7 dB`, `onset_continuity = 89%`, `Δcentroid = 29 Hz`.

---

## Held-Out Benchmarks

<p align="center">
  <img src="docs/assets/mobile_dj_benchmark.png" alt="Quantitative Held-Out Benchmarks" width="100%" />
</p>

All metrics above are measured strictly on **unseen held-out pairs / triplets** with zero training leakage, loaded directly from repository JSON reports.

👉 **Complete tables, dataset splits, ablation discoveries, and honest limitations:** [docs/benchmarks.md](docs/benchmarks.md)

---

## How It Evolved (`v0.1` → `v1.8.96`)

<p align="center">
  <img src="docs/assets/version_evolution.png" alt="Iterative Engineering Evolution Timeline" width="100%" />
</p>

Every major pivot came from **listening tests, reward-hacking audits, or real Android constraints** — not speculative feature creep:
- Caught the early agent **reward-hacking chunk sizes & pitch** → built anti-cheat critic features, length/continuity checks, and Meta `audiobox-aesthetics` scoring.
- Discovered **synthetic drum loops clashed with real songs** → deleted them completely and built a differentiable PyTorch stem-mixer oracle instead.
- Found **full dynamic INT8 broke HTDemucs's spectral branch** (`cos_spec = 0.809`) → switched to **`MatMul`-only INT8** (`cos_spec = 0.99946`, `cos_wav = 1.00000`).
- Caught **target-shift leakage in `BridgeRankerV2` run 1** (`Spearman 0.662`) → uniformly shuffled and scored all 450 triplets with Meta `PQ` (**`Spearman 0.810`, MAE `−61%`**).
- Replaced **3-player `<audio>` cuts** with a **single hardware `AudioContext` clock** and **API polling races** with single-flight locks and live `trackId` guards.

👉 **Full engineering story (including abandoned ideas and exact fixes):** [docs/evolution.md](docs/evolution.md)

---

## Dataset Coverage & Model Footprint

<p align="center">
  <img src="docs/assets/corpus_and_models.png" alt="Dataset Coverage and On-Device Model Footprint" width="100%" />
</p>

Notice the honest long-tail gap on the left: **FMA-small is thin on `indian (66)`, `pop (65)`, and `dance_edm (31)`** relative to `electronic (1,719)` and `rock (971)`. Adding user tracks and expanding `data/stems_cache_dj/` beyond 61 tracks are clear next steps.

---

## Engineering Highlights & Honest Scope

**What is genuinely live and verified right now (`v1.8.96`):**
- Zero-cloud `arm64-v8a` Android APK (`v1.8`, `215.8 MiB`) + incremental SHA-256 delta OTA (`v1.8.96`, `web=#96`)
- `MobileStemDJNet` (`113.6 KB` ONNX / `228.9 KB` JSON) running in-browser (`mobile_dj_engine.js`) and on-server (`mobile_dj_runner.py` + Bar-1 alignment)
- `PolicyRanker` (`94.6 KB`) and `DirectorNet` (`23.1 KB`) running live via native C++ ONNX Runtime (with Float32 JS fallback)
- Offline 7,999-track index (`1.20 MB` mobile binary, `45–47 ms` search) with `AST-527` genres and `BridgeRankerV2`
- Real GPS tracking, accelerometer cadence, offline OpenStreetMap tile cache, and Strava-compatible GPX 1.1 export

**Known limitations (intentionally documented):**
- `HTDemucs MM-INT8` and `AST-527 INT8` are compiled and verified inside the native Android plugin, while live real-time stem separation currently runs on the optional PC GPU server (full mobile JS caller wiring is planned).
- `mobile_dj_net.onnx` is exported on disk for a future `v1.9` native bundle; `v1.8.96` OTA runs the byte-equivalent Float32 model in `mobile_dj_engine.js` (`<0.5 ms`).
- Android Spotify remote volume (`PUT /me/player/volume`) is blocked by Spotify (`403 VOLUME_CONTROL_DISALLOWED`), so the optional Spotify companion uses an equal-power Web Audio bridge swell + timed `pause`/`next` with explicit guardrails.

---

## Repository Contents (Public Release Host)

| Path | Description |
| :--- | :--- |
| `index.html`, `bridge.html`, `*.js`, `run.css` | Live web app & PWA (also served inside Android APK via OTA) |
| `mobile_dj_engine.js` | On-device Float32 inference engine for `MobileStemDJNet` (`16×16` curves) |
| `corpus_matcher.js` | Offline `45–47 ms` cosine + time-series search over 7,999 indexed tracks |
| `models/` | Lightweight deployed weights (`mobile_dj_net.json`, `bridge_ranker_v2.json`, `policy.onnx`, `director.onnx`) |
| `data/` | Numerical feature descriptors only (`corpus_8k_feats.bin`, `corpus_index_8k.npz`, metadata JSONs — **zero audio**) |
| `ota_manifest.json`, `ota_files/` | Cumulative SHA-256 incremental delta OTA manifest & overlay files |
| `docs/` | Full architecture, version evolution, benchmarks, and generated figures |

---

## Live Links & Installation

- **Web App (24/7 HTTPS):** https://mazcter.github.io/soundbridge-run-ota/
- **Latest Android APK (`v1.8`, `arm64-v8a`, `215.8 MiB`):** [Download from GitHub Releases](https://github.com/mazcter/soundbridge-run-ota/releases/download/v1.8/SoundBridgeRun.apk)
- **OTA Update Manifest (`v1.8.96`):** https://mazcter.github.io/soundbridge-run-ota/ota_manifest.json
- *Inside the installed app, tap **↻ Check Now → Update** to pull the latest KB-sized delta update without re-downloading the APK.*

---

<p align="center">
  Built with PyTorch, HTDemucs, MIT AudioSet AST, Meta audiobox-aesthetics, ONNX Runtime, Capacitor Android, Web Audio API, and pure curiosity.
</p>
