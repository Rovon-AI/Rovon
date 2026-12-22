# Demo Sample Dataset Attribution & Licenses

This directory (`frontend/demo-assets/`) contains lightweight derivative samples prepared exclusively for the **Rovon** static Cloudflare Pages demo (`npm run build:demo`). All license texts and attribution notices for the bundled sample datasets are kept self-contained within this directory.

Normal production builds (`npm run build`) do **not** include any files from `frontend/demo-assets/`.

---

## 1. `svla_so100_sorting` (`demo-svla-so100-sorting`)

- **Upstream source:** https://huggingface.co/datasets/lerobot/svla_so100_sorting
- **Original format:** LeRobot v3.0 (AV1 MP4 + Parquet, 30 fps, 640×480, 2 cameras: `top`, `wrist`, 52 episodes)
- **License:** Apache License 2.0 (see [`LICENSE.svla_so100_sorting.txt`](./LICENSE.svla_so100_sorting.txt))
- **Upstream `NOTICE` file check:** Checked the local clone of `lerobot/svla_so100_sorting` at extraction time (2026-12-22); no `NOTICE`, `LICENSE`, or `COPYING` file was present in the upstream repository.
- **Modifications made for this demo:**
  - Extracted **3 episodes** (episode indices `0`, `1`, `2`) out of 52.
  - Transcoded video streams from AV1 (640×480) to H.264 Baseline (`yuv420p`, `faststart`, GOP 15, CRF 31) resized to **426×320** at 30 fps for cross-browser compatibility, fast seeking, and compact static hosting.
  - Extracted per-frame `observation.state` and `action` arrays (rounded to 4 decimal places) and the first 20 Parquet preview rows into JSON files under `data/svla_so100_sorting/`.
  - Stripped raw image/video byte columns, unused episodes, and full-dataset Parquet statistics.

---

## 2. `aloha_static_coffee` (`demo-aloha-static-coffee`)

- **Upstream source:** https://huggingface.co/datasets/lerobot/aloha_static_coffee
- **Project homepage:** https://tonyzhaozh.github.io/aloha/
- **Paper:** https://arxiv.org/abs/2304.13705
- **Original format:** LeRobot v3.0 (AV1 MP4 + Parquet, 50 fps, 640×480, 4 cameras: `cam_high`, `cam_low`, `cam_left_wrist`, `cam_right_wrist`, 50 episodes)
- **License:** MIT License (see [`LICENSE.aloha_static_coffee.txt`](./LICENSE.aloha_static_coffee.txt))
- **Upstream `NOTICE` file check:** Checked the local clone of `lerobot/aloha_static_coffee` at extraction time (2026-12-22); no `NOTICE`, `LICENSE`, or `COPYING` file was present in the upstream repository.
- **Modifications made for this demo:**
  - Extracted **2 episodes** (episode indices `0`, `1`) out of 50.
  - Transcoded video streams from AV1 (640×480, 50 fps) to H.264 Baseline (`yuv420p`, `faststart`, GOP 15, CRF 33) resized to **320×240** at **25 fps** (preserving original episode durations) for cross-browser compatibility, fast seeking, and compact static hosting.
  - Extracted per-frame `observation.state` and `action` arrays (rounded to 4 decimal places, original 50 Hz frame count preserved) and the first 20 Parquet preview rows into JSON files under `data/aloha_static_coffee/`.
  - Stripped raw image/video byte columns, unused episodes, and full-dataset Parquet statistics.
- **Citation (BibTeX from upstream README):**

```bibtex
@article{Zhao2023LearningFB,
    title={Learning Fine-Grained Bimanual Manipulation with Low-Cost Hardware},
    author={Tony Zhao and Vikash Kumar and Sergey Levine and Chelsea Finn},
    journal={RSS},
    year={2023},
    volume={abs/2304.13705},
    url={https://arxiv.org/abs/2304.13705}
}
```
