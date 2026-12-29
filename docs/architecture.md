# Architecture Deep Dive

[← Back to README](../README.md) · [Evolution →](evolution.md) · [Benchmarks →](benchmarks.md)

<p align="center">
  <img src="assets/system_architecture.png" alt="SoundBridge Run System Architecture" width="100%" />
</p>

SoundBridge Run is structured as a **two-tier ML + real-time DSP system**:
- **Offline PC Lab (`NVIDIA RTX 4060 Laptop GPU`):** runs heavy foundation models (`HTDemucs`, `MIT AudioSet AST-527`, `LAION CLAP`, `Meta audiobox-aesthetics`), differentiable transition optimization, and quantization verification.
- **Zero-Cloud Mobile Runtime (`arm64-v8a` Android APK + Web Audio):** runs compact neural models (`23 KB`–`114 KB` live, `85–90 MB` native INT8 bundled), local feature extraction, 8K retrieval (`45 ms`), GPS/cadence smoothing, and sample-accurate audio scheduling.

---

## 1. Adaptive Running Coach & Effort Control Loop

Rather than reacting instantaneously to noisy GPS or foot-strike jitter, SoundBridge Run smooths runner state over a **rolling 20-second window**:

1. **Instant Zone Mapping (`run_scheduler.js`):**
   - Pace (`7.5 min/km → Z1`, `4.0 min/km → Z5`): `zPace = clamp(1 + ((7.5 − pace) / 3.5) × 4, 1, 5)`
   - Cadence (`146 spm → Z1`, `188 spm → Z5`): `zCad = clamp(1 + ((cadence − 146) / 42) × 4, 1, 5)`
   - Combined zone: `actualZone = 0.62 × zPace + 0.38 × zCad`
2. **20-Second Rolling Smoothing (`getAvg20`):**
   - Retains `{tMs, pace, cad, zone}` samples inside the last `20,000 ms`. Instant metrics drive the HUD; smoothed `avgZone` drives song reshuffling.
3. **Look-Ahead Re-Anchoring:**
   - Compares `avgZone` against the user's drawn curve slightly ahead (`progress + 0.08`):
     - `gap = Z_lookAhead − Z_avg20`
     - `coachStep = clamp(0.62 × gap, −1.0, +1.0)`
     - `Z_desired = clamp(Z_avg20 + coachStep, 1.0, 5.0)`
   - Motivation meter: `clamp(round(50 + gap × 28), 8, 98)%`.

---

## 2. Dynamic Queue Scoring (Original BPM Preserved)

Time-stretching pop/electronic tracks dynamically by 8–15% introduces audible warble and kills running groove. SoundBridge Run **preserves original BPM (`playbackRate = 1.0`)** and uses runner state to choose *which track comes next*:

```text
Score = 0.26 · EnergyFit
      + 0.22 · CadenceFit          (best of BPM, 2×BPM, 0.5×BPM)
      + 0.14 · ZoneFit
      + 0.16 · CamelotKeyFit       (same=1.0, rel=0.90, ±1=0.88, ±2=0.68, clash=0.35)
      + 0.12 · (0.6·Runability + 0.4·Danceability)
      + TagContinuityBonus         (+0.05 per shared AudioSet tag, max +0.10)
      + MotivationTilt             (up to ±17 pts swing pushing energy/cadence)
```

A stability lock (`220–450 ms`) prevents thrashing before triggering asynchronous bridge pre-rendering.

---

## 3. On-Device Audio Analysis (Zero Server)

When a user adds a local song directly on Android (`ondevice_analyzer.js`), a duration gate decides the path:
- **`duration > 60s`:** full analysis over a 28-second slice past the intro + full neural transition stack.
- **`duration ≤ 60s`:** fast algorithmic handoff so short snippets remain intact.

Features extracted purely in JS:
- **BPM:** positive energy-diff onset envelope (`~100 Hz`) → autocorrelation over `68–185 BPM` with a soft Gaussian prior at `126 BPM` to suppress half/double-time errors.
- **Key & Camelot Wheel (`1A–12B`):** 4-window **Goertzel** DFT over MIDI `48–71` (`C3–B4`) folded into a 12-bin chromagram, correlated against **Krumhansl–Schmuckler** major/minor templates.
- **Spectral & Vibe Proxies:** one-pole low-pass splits at `220 Hz` and `2,200 Hz` yield bass/mid/high ratios, RMS dBFS, zero-crossing centroid proxy, energy, danceability, runability, valence, and Z1–Z5 zone assignment.

---

## 4. `MobileStemDJNet` — Differentiable Oracle Distillation

### Why Not Scrape DJ Mixes?
Scraping YouTube/Mixcloud DJ sets fails on both **copyright/ToS** and **data availability** (you do not have the isolated clean Track A / Track B stems paired with ground-truth mixer knob trajectories).

### Step A — Beat & Bar-1 Phase Aligner (`beat_align.py`)
1. Splits each clip into **kick band (`40–170 Hz`)** and **snare/percussion band (`180–4,000 Hz`)**.
2. Estimates tempo, 4-beat downbeat (**Bar 1**), and fine cross-correlation phase shift (`±0.28s`) so downbeats lock cleanly before mixing.

### Step B — Differentiable Pro-DJ Oracle (`diff_dj_oracle.py`)
`DiffDJMixer` models a real 4-stem DJ mixer as a differentiable PyTorch computation graph on CUDA. For each beat-aligned pair of `HTDemucs` stem clips, **`Adam` optimizes 16 continuous curves × `T = 16` steps**:
- Track A stem gains: `ga_drums`, `ga_bass`, `ga_vocals`, `ga_other`
- Track B stem gains: `gb_drums`, `gb_bass`, `gb_vocals`, `gb_other`
- Dual-band EQs: `eq_low_a`, `eq_low_b`, `eq_high_a`, `eq_high_b`
- Low-pass filter sweeps: `lpf_a`, `lpf_b`
- Reverb sends: `rev_a`, `rev_b`

Composite differentiable objective:
```text
L = L_energy + L_bass_clash + L_vocal_clash + L_drum_flam
  + L_smooth + L_anchor + L_rev + L_bright + L_mono
```

### Step C — Compact Conv1D Student (`train_mobile_dj_net.py`)
- **Dataset:** real `HTDemucs` 4-stem heads/tails (`12s`, `float16`) cached for **61 balanced tracks** (all 5 `running_defaults` + 56 Creative Commons FMA tracks across 8 genres) → **280 real pairs** optimized by the oracle.
- **Architecture:** Conv1D Residual Mixer Net (`in_ch = 26`, `hidden = 48`, `out_ch = 16`, `steps = 16`), **`27,856` parameters**.
- **Validation error:** **`val_MAE = 0.0599`**.
- **Artifacts:** `mobile_dj_net.onnx` (`113.6 KB`) and `mobile_dj_net.json` (`228.9 KB`, pure Float32 JS weights).
- **Cross-runtime parity:** `PyTorch vs ONNX max_err = 0.000864`; JS engine outputs `16×16` curves identically in `< 0.5 ms`.

<p align="center">
  <img src="assets/neural_dj_curves.png" alt="Real MobileStemDJNet Transition Output" width="100%" />
</p>

---

## 5. Complementary Neural Stack

| Model | Input → Output | Role | Runtime Size | Verified Parity / Score |
| :--- | :--- | :--- | :---: | :--- |
| **`MobileStemDJNet`** | `[26, 16] → [16, 16]` | 4-stem + EQ + LPF + reverb automation | `113.6 KB` ONNX / `228.9 KB` JSON | `val_MAE = 0.0599`, `−96.6%` bass clash |
| **`PolicyRanker`** | `[26, 36] → {1 score, 12 risks}` | Ranks 26 bridge recipes + flags failure modes | `94.6 KB` ONNX | `val_MAE = 2.602 pts` (416 ratings), `3.8e-6` JS err |
| **`DirectorNet`** | `[1, 18] → [5]` | Selects optimal DSP/neural tool per pair | `23.1 KB` ONNX | `avg 86.67` vs `86.94` oracle ceiling, `1e-7` ONNX err |
| **`BridgeRankerV2`** | Seam + AST-527 + delta features → score | Scores 8K corpus `A→M→B` triplets | `57.1 KB` JSON | `MAE = 5.77`, `Spearman ρ = 0.810`, `R² = 0.640` |
| **`MobileDSUNet`** | `[1, 2, 80, 688] → [1, 1, 80, 688]` | Mel-spectrogram gap inpainting + Griffin-Lim | `4.49 MB` INT8 | `cos_sim = 0.99930` *(Bridge Lab)* |
| **`HTDemucs MM-INT8`** | `mix + mag → spec + wav` | 4-stem source separation (`drums/bass/other/vocals`) | `84.9 MB` (`80.98 MiB`) | `cos_wav = 1.00000`, `cos_spec = 0.99946` |
| **`AST-527 INT8`** | `[1, 1024, 128] → [1, 527]` | AudioSet zero-shot genre/instrument tagging | `90.1 MB` (`85.95 MiB`) | `cos_sim = 0.99997`, `top1_match = 1` |

### Key Quantization Lesson: Why `MatMul`-Only INT8 for `HTDemucs`?
Naive **full dynamic INT8** shrank `HTDemucs` to `58.7 MB` but severely degraded the spectral branch (`cos_spec = 0.809`). Keeping the convolutional spectral layers in FP32 and quantizing **only `MatMul` transformer weights** recovered **`cos_spec = 0.99946`** and **`cos_wav = 1.00000`** at `84.9 MB`.

---

## 6. 8K Retrieval Corpus & Time-Series Diagnostics

- **Source:** `7,997` valid `fma_small` tracks + `5` bundled running tracks (`3` corrupt MP3s skipped → **`7,999` indexed tracks**).
- **AudioSet Tagging:** Batch FP16 `AST-527` inference on RTX 4060 (`325.0s`, `24.7 tracks/s`) produced `527`-class probabilities collapsed into `15` primary genre buckets.
- **Compact Mobile Representation:** `corpus_8k_feats.bin` (`0.67 MB`) + `corpus_8k_meta.json` (`0.52 MB`) = **`1.20 MB` total**, searched purely offline on-device in **`45–47 ms`**.
- **Diagnostics (`bridge_diagnostics.py`):** Outputs 12 objective transition metrics, letter grade (`A+` to `D`), and human-readable `why_good` / `why_bad` explanations (e.g., bass continuity, centroid shift, RMS jump, onset continuity).

---

## 7. Gapless Hardware Audio Clock & Safety Limiter

Older browser builds chained three `<audio>` tags, producing noticeable `50–250 ms` Android switching cuts. `gapless_engine.js` replaces that with:
- A single `AudioContext({ latencyHint: "playback" })` routed through `DynamicsCompressorNode` (`−2 dB` threshold, `4:1` ratio, `5 ms` attack, `120 ms` release) → `masterGain`.
- At `remaining ≤ 3.0s`, all three `AudioBufferSourceNode`s (`Song A`, `Bridge`, `Song B`) are scheduled simultaneously on `ctx.currentTime` with precomputed 64-point equal-power `cos/sin` curves (`80 ms` overlap edges).
- Soft-knee `tanh` limiter (`0.88` ceiling) normalized to **`−1.4 dBTP`** — verified **`0` clipped samples** across all 25 bundled pre-baked MP3s.

---

## 8. Compact Android APK & Incremental Cumulative Delta OTA

Shipping a `215+ MB` APK for every JS or model tweak is impractical. SoundBridge Run splits delivery into two layers:
- **Native Shell (`v1.8`, `arm64-v8a`, `215.8 MiB`):** Restricting ABIs to `arm64-v8a` saved **`55.3 MB`**; stripping unused `ort-wasm*` files saved **`3.5 MB`**. Bundles `NativeAIPlugin.java` (ONNX Runtime C++), `OtaOverlay.java`, and `AppUpdaterPlugin.java`.
- **Zero-Duplication Overlay OTA (`v1.8.96`, `web=#96`):** `OtaOverlay.java` serves only SHA-256-changed files from `files/ota_www/`, supports resumable downloads skipping already-verified blobs, deletes orphaned assets & stale APK caches after upgrades, and publishes cumulative manifests in **`< 0.5s`**.
