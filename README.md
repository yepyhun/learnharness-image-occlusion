# Image Occlusion for LearnHarness

AI-assisted SVG image occlusion and zero-mask recognition flashcards for LearnHarness v0.7.0+, with built-in FSRS-6 scheduling, batch image/PDF import, Stable-GUID Anki ZIP export, and zero external runtime dependencies.

> [!IMPORTANT]
> **Language notice:** The plugin's UI labels and agent instructions are currently written in **Hungarian** by default. If you want to use it in English (or another language), ask your coding agent to translate the UI/prompt strings in `src/` and rebuild with `npm run build` before installing.

## Features

- **Vision AI Auto-Occlusion (`propose_image_occlusion` & Studio 1-Click Detect):** Registers the `propose_image_occlusion` tool for `teacher` and `practice` agents (resolving `show_image`, visual subagent PDF crops, and `Ctrl+V` chat images chronologically) alongside 1-click label detection in the Studio editor, with optional focus prompts, server-side cancellation, and single-step `Ctrl+Z` undo.
- **Interactive Chat Preview Card:** Renders detected SVG masks live inside chat with a deck selector, instant save, regenerate, dismiss, and direct handoff to Studio editing or review.
- **Interactive SVG Mask Editor:** Draw rectangles (`R`) and polygons (`P`), select/move/resize (`V`), pan (`H`), group and ungroup masks (`G` / `U`), undo/redo (`Ctrl+Z` / `Ctrl+Y`), and attach notes.
- **Occlusion & Zero-Mask Recognition Cards:** Supports **Hide All, Guess One** (`hide-all-guess-one`) and **Hide One, Guess One** (`hide-one-guess-one`) masking modes, plus **0-mask Recognition cards** with structured Q&A fields for whole-image recall without masks.
- **Flexible Image, Batch & PDF Import:** Clipboard paste (`Ctrl+V`), multi-file drag-and-drop, and file picker (`PNG`, `JPEG`, `WebP`, `GIF` with client-side `<= 2400px` downscaling and optional auto-detect on paste), host PDF page-range rasterization, and the `cards.importBatch` RPC (1-10 items / up to 12 MiB per batch, `externalKey` deduplication, and `updateExisting` metadata updates that preserve FSRS-6 schedules).
- **Built-in FSRS-6 Review & Practice Mode:** 4-grade review (`1`-`4`) with live interval previews, `Space` to reveal, `T` to toggle all masks, smooth zoom/pan, and a zero-mutation Practice Mode for extra drilling without changing schedules.
- **Stable-GUID Anki Export (`.zip`):** One-click Anki package export (single deck or all decks) with zero external dependencies — bundles `anki-import.tsv`, deduplicated `media/` images, and `README-ANKI.txt` with SVG mask overlays, HTML escaping, MathJax conversion, and stable `io_<cardId>` GUIDs so re-imports preserve Anki review history.
- **Hardened Storage & Zero Runtime Dependencies:** Atomic JSON writes with atomic `.bak` fail-closed recovery, magic-byte and binary image-dimension validation, image reference protection, bounded proposal garbage collection (`<= 50`), and zero direct arbitrary local file reads.

## Compatibility

- **LearnHarness:** `v0.7.0+` (Plugin API `v1`)
- **Plugin version:** `2.2.1`
- **Runtime dependencies:** `0` (`package.json` has empty `dependencies`)

## Installation

1. Clone this repository or download the release files.
2. Build the distributable bundle (or use the pre-built `dist/` directory):
   ```bash
   npm install
   npm run build
   ```
3. Copy `dist/` into your LearnHarness plugins directory as `image-occlusion/dist/` (or install via LearnHarness's local plugin installer) and enable **Image Occlusion** in LearnHarness settings.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

To also run host manifest validation and local-install smoke tests in `tests/manifest-build.test.ts`, set `LEARNHARNESS_HOST_ROOT` to your local LearnHarness checkout before running `npm test`.

## License

MPL-2.0 (`LICENSE`). The built-in FSRS-6 scheduler is derived from `ts-fsrs@5.2.3` (MIT) — see `FSRS-LICENSE.txt`.
