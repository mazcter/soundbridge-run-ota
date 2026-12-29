# Benchmarks, Methodology & Honest Limitations

[← Back to README](../README.md) · [Architecture →](architecture.md) · [Evolution →](evolution.md)

<p align="center">
  <img src="assets/mobile_dj_benchmark.png" alt="Quantitative Held-Out Benchmarks" width="100%" />
</p>

All metrics reported here come directly from JSON evaluation artifacts saved during training/export (`data/mobile_dj_net_report.json`, `data/bridge_ranker_v2_report.json`, `data/director_dataset.summary.json`, `mobile_web/models/director_config.json`, `mobile_web/models/policy_config.json`, and live server verification on `v1.8.96`).

---

## 1. `MobileStemDJNet` — Held-Out Transition Benchmark

- **Source tracks:** `61` balanced tracks (`5` user running defaults + `56` Creative Commons FMA tracks across `8` genres), separated via `HTDemucs` into cached `float16` 4-stem heads/tails (`12s` each).
- **Training data:** `280` real beat-aligned pairs optimized by `DiffDJMixer` (PyTorch CUDA `Adam`, 16 curves × 16 steps).
- **Model:** Conv1D Residual Mixer Net (`27,856` parameters, `in_ch=26`, `hidden=48`, `out_ch=16`, `steps=16`), **`val_MAE = 0.0599`**.
- **Held-out split:** `36` unseen real song pairs.

| Method | Vocal Clash ↓ | Bass Clash ↓ | Energy Std (dB) ↓ | Max Step (dB) |
| :--- | :---: | :---: | :---: | :---: |
| `naive` *(equal-power crossfade)* | `0.266` | `0.885` | `2.301` | `4.280` |
| `static_dj` *(fixed bass-swap template)* | `0.264` | `0.141` | `2.347` | `4.310` |
| **`mobile_dj_net` (ours)** | **`0.061`** *(−77.1%)* | **`0.030`** *(−96.6%)* | **`1.809`** *(−21.4%)* | `4.383` |

**Honest note:** `max_step_db` is slightly higher (`4.383` vs `4.280` naive) because decisive stem exits/entries occasionally drop percussion crisply on a beat boundary rather than smearing energy across bars — matching how club DJs phrase-cut drums.

### Live End-to-End Server Verification (`v1.8.96`)
Pair: **`FMA #074348 → FMA #086761`** (`120.0 BPM` electronic, `POST /api/corpus_bridge_8k`):
- Engine: `mobile_stem_dj_v1` (`neural_bass_swap`)
- Bar-1 phase alignment shift: **`+10.0 ms`**
- `vocal_clash = 0.000`, `bass_clash = 0.022`, `energy_std_db = 1.11`, `max_step_db = 3.01`
- Seam diagnostics: `seamJumpADb = −1.0 dB`, `seamJumpBDb = +0.7 dB`, `onsetContinuityPct = 89%`, `centroidShiftHz = 29 Hz`
- Rendered WAV: `HTTP 200`, `1,834,604 bytes` (`audio/wav`)

### Cross-Runtime Parity
- **`PyTorch vs ONNX`:** `max_abs_err = 0.000864`
- **`ONNX` size:** `113.6 KB`
- **Browser `JSON` size:** `228.9 KB` (`mobile_dj_engine.js`, `<0.5 ms` inference)

---

## 2. `BridgeRankerV2` — 8K Corpus Triplet Ranking

- **Dataset:** `450` uniformly shuffled real `A → M → B` triplets (`360` train / `90` held-out validation).
- **Features:** Time-series seam jumps, bass/onset continuity, spectral centroid shift, `AST-527` genre compatibility, tempo/energy delta alignment, and Meta `audiobox-aesthetics` `PQ` target scoring.

| Model | Val MAE (pts / 100) ↓ | Val Spearman ρ ↑ | Val `R²` ↑ |
| :--- | :---: | :---: | :---: |
| `v1` *(heuristic)* | `14.78` | `0.618` | — |
| **`v2` (AST + Meta PQ)** | **`5.77`** *(−61.0%)* | **`0.810`** *(+0.192)* | **`0.640`** |

*(Run 1 lesson: unshuffled partial `PQ` labeling caused target shift and dropped Spearman to `0.662`. Uniformly scoring all 450 triplets fixed it cleanly.)*

---

## 3. `DirectorNet` — Transition Tool Selector

- **Dataset:** `300` scored pairs (`151` cross-song, `78` same-song, `71` distant in-song) across 5 candidate tools (`neural_unet`, `bass_swap_eq`, `filter_sweep`, `reverb_wash`, `hybrid_neural_eq`).
- **Validation (`60` held-out pairs):**
  - `DirectorNet` average score: **`86.67`**
  - Best single fixed tool (`filter_sweep`): `86.60`
  - Oracle upper bound (per-pair best): **`86.94`**
  - Top-1 accuracy: `43.33%` (margins among top tools are very tight: `86.31–86.60`)
  - Exported ONNX: **`23.06 KB`**, `max_abs_err = 1e-7`

---

## 4. `PolicyRanker` — Recipe Scoring & Risk Prediction

- **Training data:** `416` self-play transition ratings across `26` candidate recipes and `12` explicit risk tags.
- **Validation MAE:** **`2.602 pts`**
- **Exported ONNX:** `94.6 KB` (`JS Float32 parity err = 3.8e-6`)

---

## 5. Quantization Parity & Audio Integrity

### Native Android INT8 Verification
| Model | Variant | Size | Key Parity Metric |
| :--- | :--- | :---: | :--- |
| **`AST-527`** | Dynamic INT8 | `90.1 MB` (`85.95 MiB`) | `cos_sim = 0.99997`, `top1_match = 1` |
| **`HTDemucs`** | Full Dynamic INT8 *(rejected)* | `58.7 MB` | `cos_spec = 0.809` *(too lossy)* |
| **`HTDemucs`** | **`MatMul`-only INT8 *(shipped)*** | `84.9 MB` (`80.98 MiB`) | **`cos_wav = 1.00000`, `cos_spec = 0.99946`** |
| **`MobileDSUNet`** | Static QDQ INT8 | `4.49 MB` | `cos_sim = 0.99930` |

### Bundled Offline Running Pack Integrity (5 Tracks + 20 Pre-Baked Bridges)
- Peak normalization: **`−1.4 dBTP` (`peak = 0.85`)**
- Clipped samples across all 25 MP3s: **`0`**
- Seam loudness jumps reduced from **`−7.1 dB / +3.9 dB`** down to **`±0.0 to ±0.7 dB`**
- Trigger timing check: every transition verified **`≤ 20.0s`** from Song A's end (**`ISSUES: 0`**)

---

## 6. Dataset Coverage (`7,999` Indexed Tracks)

<p align="center">
  <img src="assets/corpus_and_models.png" alt="AST-527 Genre Distribution and Model Footprint" width="100%" />
</p>

- **Corpus:** `7,997` valid `fma_small` tracks + `5` default running tracks (`3` corrupt MP3s skipped).
- **Strong coverage (`≥300` tracks):** `electronic (1,719)`, `mixed (1,583)`, `folk_country (1,030)`, `rock (971)`, `hip_hop (575)`, `ambient (575)`, `funk_soul_rnb (458)`.
- **Known thin tail (`<100` tracks):** `indian (66)`, `pop (65)`, `dance_edm (31)`.

---

## 7. Honest Limitations & Future Work

1. **Human listening study needed:** `MobileStemDJNet`'s quantitative gains (`−96.6%` bass clash, `−77.1%` vocal clash) are measured against objective stem/energy/clash proxies; a blinded multi-listener MOS study across genres is the logical next evaluation.
2. **Small stem-cache footprint:** `MobileStemDJNet` currently trains on `61` cached tracks (`280` pairs). Scaling to `300+` tracks with stronger representation in Indian, Pop, and modern EDM will widen generalization.
3. **Full native JS wiring for heavy models:** `AST-527 INT8` and `HTDemucs MM-INT8` are compiled inside `NativeAIPlugin.java`, while live real-time stem separation currently runs on the optional RTX 4060 server. Connecting the JS caller + benchmarking thermal/battery cost on mid-range phones is next.
4. **Native `mobile_dj_net.onnx` bundling:** Currently executed via Float32 JS (`mobile_dj_engine.js`) for instant OTA updates; bundling the `113.6 KB` ONNX into the `v1.9` APK will unify all models under C++ ORT.
5. **External streaming API limits:** Spotify restricts remote volume control on Android (`403 VOLUME_CONTROL_DISALLOWED`) and blocks audio stream access, which is why the core AI DJ engine prioritizes local/offline audio.
