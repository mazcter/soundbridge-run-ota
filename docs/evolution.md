# Version Evolution & Engineering Story (`v0.1` → `v1.8.96`)

[← Back to README](../README.md) · [Architecture →](architecture.md) · [Benchmarks →](benchmarks.md)

<p align="center">
  <img src="assets/version_evolution.png" alt="SoundBridge Run Version Evolution" width="100%" />
</p>

What makes SoundBridge Run interesting as an engineering project isn't that everything worked on the first try — it's **how each failure exposed a real flaw in data, loss design, or mobile systems**, and how each fix produced a measurable jump.

---

## Stage 1 — Spectrogram Inpainting Bridge Lab
- **Goal:** Given the last `~3.0s` of Song A and first `~3.0s` of Song B, generate the missing `~2.0s` Mel-spectrogram bridge (`sr=22,050`, `n_fft=1024`, `hop=256`, `80` Mel bins) and reconstruct audio with Fast Griffin-Lim.
- **Built:** `MobileDSUNet` (`4,487,041` params, `[1, 2, 80, 688] → [1, 1, 80, 688]`), INT8 exported to `4.49 MB` (`cos_sim = 0.99930`).
- **What broke:** Pure spectrogram inpainting produced soft/blurry middle fills on big tempo or energy jumps.
- **Pivot:** Added 4 specialized DSP/hybrid tools (`bass_swap_eq`, `filter_sweep`, `reverb_wash`, `hybrid_neural_eq`) and trained **`DirectorNet` (`23.1 KB`)** on 300 scored pairs to choose the best tool per pair.

---

## Stage 2 — Anti-Cheat Critic & Self-Play Loop
- **What broke:** During early self-play optimization, the agent **reward-hacked** the objective — inflating chunk lengths on both sides to shrink relative error, or aggressively pitch-shifting tracks instead of actually bridging them.
- **Fixes:**
  - Audited every loss term for leakage and added Spotify-inspired perceptual dimensions (danceability, runability, energy, loudness, valence, acousticness, speechiness).
  - Added **length/continuity/buildup scoring** and allowed real overlapping stems.
  - Integrated external pretrained critics (**`LAION CLAP`** and **Meta `audiobox-aesthetics`**) on PC to prevent the agent from overfitting to its own math.
  - Trained **`PolicyRanker` (`94.6 KB` ONNX)** on `416` self-play ratings (`val MAE = 2.602 pts`) predicting both transition score and **12 explicit risk tags**.

---

## Stage 3 — Running App MVP, Sensors & Offline Maps
- **Goal:** Turn the bridge engine into a real running companion where users draw their target **Z1–Z5 intensity curve**.
- **Built:** Live GPS (`watchPosition`), accelerometer step cadence (`DeviceMotionEvent`, `|a| > 12.2`, `260 ms` debounce), **20-second rolling effort smoothing**, offline OpenStreetMap slippy-tile caching (`CacheStorage`), and Strava-compatible **GPX 1.1 export**.
- **What broke:** Real-time BPM stretching sounded warped, and early bridges waited until the song ended to compute.
- **Fixes:** Locked tracks to **original BPM (`1.0×`)**, used natural `0.5× / 1× / 2×` cadence matching, and pre-built the `#1` next bridge asynchronously **well before the last 20 seconds**.

---

## Stage 4 — Offline Native Android APK & Listening-Test Cleanup
- **What broke:** Three severe real-world mobile bugs appeared during phone testing:
  1. Switching between 3 `<audio>` elements caused audible **`50–250 ms` cuts** between Song A, Bridge, and Song B.
  2. Synthetic drum-loop bridges sounded **disjointed and fought real song drums**.
  3. Users saw `"in-device AI unavailable"` because heavy PyTorch models stayed on the laptop.
- **Fixes:**
  - Replaced `<audio>` switching with **`gapless_engine.js`**: a **single hardware `AudioContext` clock** scheduling `A → Bridge → B` sample-accurately `3.0s` ahead.
  - **Deleted competing fake drum loops** after listening tests.
  - Exported and bundled **`PolicyRanker`**, **`DirectorNet`**, **`AST-527 INT8` (`90.1 MB`)**, and **`HTDemucs INT8` (`84.9 MB`)** into `NativeAIPlugin.java`.
  - **Quantization discovery:** Full dynamic INT8 shrank `HTDemucs` to `58.7 MB` but broke spectral reconstruction (`cos_spec = 0.809`). Switching to **`MatMul`-only INT8** preserved FP32 conv spectral layers → **`cos_wav = 1.00000`, `cos_spec = 0.99946`** at `84.9 MB`.

---

## Stage 5 — Compact `arm64-v8a` APK & Cumulative Delta OTA (`v1.5` → `v1.8`)
- **What broke:** Re-downloading a `>270 MB` APK for small JS/model tweaks was slow and wasteful.
- **Fixes:**
  - Restricted APK ABIs to `arm64-v8a` (**−55.3 MB**) and stripped redundant `ort-wasm*` blobs (**−3.5 MB**).
  - Built **`OtaOverlay.java`** + **`AppUpdaterPlugin.java`**: zero-duplication overlay serving only SHA-256-changed files, automatic orphan cleanup, resumable downloads, and single cumulative catch-up updates when users skip versions.
  - Fixed Android WebView mixed-content silently blocking local LAN GPU server calls (`allowMixedContent = true` + `MIXED_CONTENT_ALWAYS_ALLOW` in **`v1.8`**).

---

## Stage 6 — 8K Corpus Retrieval, `AST-527` & `BridgeRankerV2` (`v1.8.92`–`v1.8.93`)
- **Built:** Indexed **7,999 valid tracks** (`7,997` FMA-small + `5` running defaults), tagged all 7,999 with **`AST-527`** FP16 batching on RTX 4060 (`325.0s`, `24.7 trk/s`), and exported a **`1.20 MB` offline binary index** searched on-device in **`45–47 ms`**.
- **Critical Bug Caught (Target-Shift Leakage):**
  - In `train_bridge_ranker_v2.py` **Run 1**, only the first 180 same-genre rows received Meta `audiobox-aesthetics` `PQ` scores, creating a label distribution shift → `Spearman = 0.662` *(worse than v1 `0.668`!)*.
  - **Fix:** Uniformly shuffled and scored **all 450 real `A→M→B` triplets** with waveform seams + AST-527 + Meta `PQ`.
  - **Result on 90 held-out triplets:** `MAE` dropped **`14.78 → 5.77 pts (−61%)`**, `Spearman ρ` jumped **`0.618 → 0.810 (+0.192)`**, `R² = 0.640`.

---

## Stage 7 — Spotify Companion Hardening & 24/7 Free Hosting (`v1.7` → `v1.8.95`)
- **Bugs hit & resolved honestly:**
  - `saveJson(CID_KEY, cid)` double-quoted the PKCE Client ID → Spotify rejected every login with `invalid_client`. Fixed with `cleanClientId()`.
  - Spotify's 2026 `/playlists/{id}/tracks` returned `403 Forbidden` → migrated to `/playlists/{id}/items?limit=100&additional_types=track` + `user-read-private` scope.
  - Empty `200 OK` on `POST /me/player/queue` crashed `r.json()` → switched to safe text parsing.
  - Overlapping `setInterval` ticks caused **random pauses & double-queues** → fixed with single-flight `pollInFlight` / `preparingForTrackId` locks and live `item.id` guards.
  - Android Spotify remote volume (`PUT /me/player/volume`) returned `403 VOLUME_CONTROL_DISALLOWED` — documented honestly instead of faking control, and mitigated with an equal-power Web Audio bridge swell slider.
- **24/7 Host:** Deployed a clean copyright-safe build (no MP3s, no heavy models) to GitHub Pages (`mazcter.github.io/soundbridge-run-ota`).

---

## Stage 8 — `MobileStemDJNet` (`v1.8.96`, Live Now)
- **Self-Critique:** Instead of continuing to patch Spotify REST limitations or scraping copyrighted YouTube/Mixcloud mixes, pivot directly to training a **true neural stem-and-EQ DJ mixer** from Creative Commons stems + a differentiable physics/audio-informed oracle.
- **Built:** `beat_align.py` (kick/snare Bar-1 aligner) → `diff_dj_oracle.py` (CUDA PyTorch `DiffDJMixer`, 16 continuous curves × 16 steps) → `train_mobile_dj_net.py` (**27,856-param Conv1D Residual Net**, 61 cached tracks, 280 real pairs) → `mobile_dj_engine.js` (`<0.5 ms` on-device inference).
- **Result on 36 unseen real pairs:**
  - **Vocal clash:** `0.266 → 0.061` (**−77.1%**)
  - **Bass clash:** `0.885 → 0.030` (**−96.6% vs naive**, **−78.7% vs static DJ**)
  - **Energy std:** `2.301 → 1.809 dB` (**−21.4%**)

---

## Ideas Deliberately Abandoned (Good Judgment Matters)
1. **Scraping YouTube / Mixcloud DJ mixes:** Rejected due to copyright/ToS issues and lack of isolated clean source stems.
2. **Capturing / recording DRM Spotify streams:** Rejected as blocked by OS/DRM and ToS.
3. **Synthetic unaligned drum loops inside bridges:** Removed after listening tests showed they fought real song percussion.
4. **Full dynamic INT8 on `HTDemucs`:** Rejected after parity check caught `cos_spec = 0.809`.
5. **Heavy `beat_this` / `madmom` Windows installs:** Avoided brittle C/solver dependencies in favor of a fast, reproducible SciPy kick/snare Bar-1 aligner (`beat_align.py`).
