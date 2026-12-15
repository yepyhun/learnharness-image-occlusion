# Image Occlusion for LearnHarness

**AI-assisted SVG image occlusion and zero-mask recognition flashcards for LearnHarness — powered by FSRS-6 spaced repetition, spatial mask reconciliation, batch image/PDF import, and Stable-GUID Anki ZIP export with zero runtime dependencies.**

[![Version](https://img.shields.io/badge/version-v2.2.3-blue)](./manifest.json)
[![Tests](https://img.shields.io/badge/tests-69%20passing-brightgreen)](#development--testing)
[![Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-success)](#engineering-guarantees)
[![LearnHarness](https://img.shields.io/badge/LearnHarness-v0.7.0%2B%20(API%20v1)-purple)](./manifest.json)
[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-orange)](./LICENSE)

> [!NOTE]
> **Language notice:** The plugin UI labels and agent prompt instructions currently ship in **Hungarian** by default. To localize it into English (or any other language), ask your coding agent to translate the UI and prompt strings in `src/` in a single pass, then rebuild with `npm run build`.

---

## Why Image Occlusion?

Visual subjects — anatomy atlases, histology slides, biochemical pathways, circuit schematics, and lecture diagrams — break down when forced into plain text cards. **Image Occlusion for LearnHarness** turns any diagram from chat, clipboard, disk, or PDF pages into interactive SVG flashcards in seconds:

- **No manual box-drawing tax:** Vision AI proposes labeled SVG masks right inside chat (`propose_image_occlusion`) or with 1-click detection in Studio, while spatial IoU reconciliation keeps your existing FSRS-6 schedules intact when you re-detect or refine masks.
- **True FSRS-6 spaced repetition:** Built-in FSRS-6 scheduling with configurable retention, proper multi-step learning/relearning intervals, automatic due-timer refresh, and zero-mutation Practice Mode.
- **Zero lock-in, zero bloat:** `0` runtime dependencies, hardened local JSON storage compatible with read-only Exam Planner card-load projections, and 1-click Stable-GUID Anki `.zip` export.

---

## At a Glance

| Capability | Highlights |
| --- | --- |
| **Vision AI Auto-Occlusion** | `propose_image_occlusion` tool for `teacher` & `practice` agents + Studio 1-click detect, optional focus prompts, server-side cancel, live Chat Preview Card |
| **SVG Mask Editor** | Rectangles (`R`), polygons (`P`), select/move/resize (`V`), pan (`H`), group/ungroup (`G` / `U`), undo/redo (`Ctrl+Z` / `Ctrl+Y`), fully opaque masks (`opacity: 1`) |
| **Card Modes** | **Hide All, Guess One**, **Hide One, Guess One**, and **0-Mask Recognition** cards with structured Q&A fields + persistent study notes |
| **FSRS-6 Scheduling** | Built-in FSRS-6 (`ts-fsrs@5.2.3`), learning `[1, 10]` & relearning `[10]` min steps, live interval previews, automatic due-timer refresh, Practice Mode |
| **Spatial Mask Reconciliation** | Preserves mask IDs, groups, and FSRS-6 review history across re-detection via bounding-box IoU, centroid proximity, and label matching |
| **Import & Export** | Clipboard paste (`Ctrl+V`), multi-file drop, PDF page-range rasterization, `cards.importBatch` RPC, and 0-dep Stable-GUID Anki `.zip` export |
| **Performance & Interop** | `IntersectionObserver` lazy gallery thumbnails + versioned `data/store.json` (`v1`) compatible with Exam Planner read-only daily card-load sync |

---

## Architecture

```mermaid
flowchart LR
    Sources["Sources (Chat / Clipboard / Files / PDF)"] --> Vision["Vision AI & Import Pipeline"]
    Vision --> Preview["Chat Preview Card & SVG Studio"]
    Preview --> Reconcile["Spatial Mask Reconciliation (IoU)"]
    Reconcile --> Store["Hardened Local Store (data/store.json + images)"]
    Store --> FSRS["FSRS-6 Scheduler & Due Timer"]
    FSRS --> Review["Review & Practice Mode"]
    Store --> Anki["Stable-GUID Anki ZIP Export"]
    Store -. "Read-only card load" .-> Planner["LearnHarness Exam Planner"]
```

---

## Feature Deep Dive (`v2.2.3`)

### Vision AI Auto-Occlusion & Chat Preview Card
- Registers the `propose_image_occlusion` tool for `teacher` and `practice` agents, resolving `show_image` outputs, visual subagent PDF crops, and `Ctrl+V` chat images chronologically without arbitrary local file reads.
- Renders detected SVG masks live inside an interactive **Chat Preview Card** with deck selector, instant save, regenerate, dismiss, and direct handoff to Studio editing or review.
- Studio **1-click label detection** supports optional focus prompts, server-side abort/cancellation (`cancel-detect`), and single-step `Ctrl+Z` undo.

### Interactive SVG Mask Editor & Opaque Masks
- Full keyboard-first vector editor: Select/Move/Resize (`V`), Rectangle (`R`), Polygon (`P`, `Enter` to close), Pan (`H`), Group (`G`), Ungroup (`U`), Undo/Redo (`Ctrl+Z` / `Ctrl+Y`), and `Delete` / `Backspace`.
- Supports **Hide All, Guess One** (`hide-all-guess-one`), **Hide One, Guess One** (`hide-one-guess-one`), and **0-Mask Recognition** (`recognition`) cards with structured Q&A fields for whole-image recall.
- Renders active and inactive occlusion shapes with **100% opaque fills** (`opacity: 1`, `fill-opacity: 1`) so underlying labels never bleed through during recall.

### FSRS-6 Spaced Repetition, Learning Steps & Due-Timer Refresh
- Built-in **FSRS-6** engine (derived from `ts-fsrs@5.2.3`, MIT) with configurable desired retention (default `0.87`), study-day rollover (`dayStart`, default `4`), and configurable learning (`[1, 10]` min) and relearning (`[10]` min) step sequences.
- Advances learning and relearning steps faithfully without skipping intermediate steps, displaying live interval previews for all 4 grades (`1`-`4`).
- Tracks `nextDueAt` across decks and arms precision refresh timers (`computeDueTimerDelayMs`) so cards automatically surface the moment a short-term learning step elapses.
- Keyboard-driven review (`Space` to reveal, `1`-`4` to rate, `T` to toggle all masks, smooth zoom/pan) plus a zero-mutation **Practice Mode** for extra drilling without altering FSRS-6 schedules.

### Spatial Mask Reconciliation, Persistent Notes & Lazy Gallery
- **Spatial Mask Reconciliation (`reconcileMasks`):** Re-running Vision AI detection matches incoming boxes to existing masks via IoU (`>= 0.35`, or centroid proximity + label similarity), preserving mask IDs, mask groups, and accumulated FSRS-6 review history instead of resetting cards.
- **Persistent Study Notes:** Card-level study notes and exam tips persist across editor saves and display cleanly alongside answers on reveal in both occlusion and recognition modes.
- **Lazy-Loaded Gallery:** Uses `IntersectionObserver` thumbnail slots with abortable render scopes and deterministic cleanup so decks with hundreds of high-resolution diagrams stay responsive.

### Batch Image, PDF Import & Stable-GUID Anki Export
- **Import anywhere:** Clipboard paste (`Ctrl+V` with optional auto-detect on paste), multi-file drag-and-drop, file picker (`PNG`, `JPEG`, `WebP`, `GIF` with client-side `<= 2400px` downscaling), and host PDF page-range rasterization.
- **Programmatic batch RPC (`cards.importBatch`):** Accepts 1-10 items (up to 12 MiB per batch) with `externalKey` deduplication and `updateExisting` metadata updates that preserve existing FSRS-6 schedules.
- **Stable-GUID Anki Export (`.zip`):** Zero-dependency ZIP writer exporting single decks or all decks into `anki-import.tsv`, deduplicated `media/` images, and `README-ANKI.txt` with SVG overlays, HTML escaping, MathJax conversion, and stable `io_<cardId>` GUIDs so re-imports preserve Anki review history.

### Read-Only Exam Planner Compatibility
- Persists decks, notes, cards, review logs, and FSRS-6 schedules in a versioned `data/store.json` (`version: 1`) layout designed for read-only consumption by [LearnHarness Exam Planner](https://github.com/yepyhun/learnharness-exam-planner), projecting daily card load and topic health with zero writes to Image Occlusion data.

---

## Quick Start (30 Seconds)

```bash
git clone https://github.com/yepyhun/learnharness-image-occlusion.git
cd learnharness-image-occlusion
npm install
npm run build
```

Then install into LearnHarness:
1. Copy the generated `dist/` directory into your LearnHarness plugins folder as `image-occlusion/dist/` (or install via LearnHarness's local plugin installer).
2. Enable **Image Occlusion** in LearnHarness settings (requires **LearnHarness `v0.7.0+`**, Plugin API `v1`).

---

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

- **Standalone suite (`npm test`):** Runs **67 passing** tests across 28 suites (`0` failed, `2` host-integration smoke tests skipped without a local host checkout).
- **Full suite with host smoke tests (`69 passing`):** Set `LEARNHARNESS_HOST_ROOT` to your local LearnHarness checkout before running `npm test` to execute the 2 additional manifest-validation and local-install smoke tests in `tests/manifest-build.test.ts`.

---

## Engineering Guarantees

- **Zero Runtime Dependencies:** `package.json` keeps `"dependencies": {}`, and `scripts/build.mjs` fails the build if any `node_modules/` module leaks into the bundled `dist/main.js` or `dist/backend.cjs` esbuild metafiles.
- **Fail-Closed Atomic Storage:** `data/store.json` is written atomically with an atomic `store.json.bak` snapshot. If both files are corrupted, the store refuses to overwrite user data.
- **Strict Boundary & Input Hardening:** Refuses symlinks on `src/`, `dist/`, and `dataDirectory`; validates magic bytes and binary image dimensions; guards referenced images against premature deletion; caps pending proposals (`<= 50`); and performs zero arbitrary local filesystem reads.

---

## LearnHarness Community Plugin Suite

| Plugin | Purpose |
| --- | --- |
| [Exam Planner](https://github.com/yepyhun/learnharness-exam-planner) | Adaptive FSRS-6 multi-exam planner, interleaved mock exam studio, live focus ring, study clips flipbook & AI strategist |
| [Hover Glossary](https://github.com/yepyhun/learnharness-hover-glossary) | Language-agnostic inline concept highlights, hover definitions, detail drawers & side-chat jump |
| **Image Occlusion** *(this repo)* | FSRS-6 SVG image occlusion decks for diagrams, anatomy & visual recall |
| [Math Verifier](https://github.com/yepyhun/learnharness-math-verifier) | Zero-dependency pure AST math & physics verifier with 9D SI/angle unit conversion & CODATA 2022 constants |

---

## License

Licensed under **MPL-2.0** ([LICENSE](./LICENSE)).  
The built-in FSRS-6 scheduler is selectively adapted from `ts-fsrs@5.2.3` (MIT) — see [FSRS-LICENSE.txt](./FSRS-LICENSE.txt).
