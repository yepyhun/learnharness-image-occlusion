import type { PluginFrontendContext, PluginWidgetHandle, PluginSurfaceProps } from "learnharness-plugin-api";
import {
  MAX_MASK_NOTE_LEN,
  MAX_NOTE_TEXT_LEN,
  MAX_RECOGNITION_FIELDS,
  MAX_RECOGNITION_LABEL_LEN,
  MAX_RECOGNITION_VALUE_LEN,
  MIN_POLYGON_AREA,
  MIN_RECT_DIM,
  normalizeMaskGroups,
  pointInMask,
  reconcileMasks,
  resolveCardMode,
  shoelaceArea,
  validateMasks,
  validateNoteMetadata,
  validateRecognitionContent,
} from "./geometry.ts";
import {
  classifyDroppedFiles,
  extractImageFileFromClipboard,
  getPdfDocumentsApi,
  MAX_PDF_IMPORT_PAGES,
  parsePdfPageRange,
  partitionBatchItems,
  pngBase64ToBlob,
  prepareImageForUpload,
  type AcquiredImageUrl,
  type BatchDropValidationError,
  type ImageUrlCache,
  type PreparedImage,
} from "./image-client.ts";
import { ICON_SPARKLES } from "./icons.ts";
import { SvgStage, svgEl } from "./svg-stage.ts";
import {
  DEFAULT_RECOGNITION_LABELS,
  type AiSettings,
  type CardMode,
  type DetectMasksInput,
  type DetectMasksResult,
  type ImportBatchItemInput,
  type ImportBatchResult,
  type OcclusionDeck,
  type OcclusionMask,
  type OcclusionMode,
  type OcclusionNote,
  type OcclusionProposal,
  type Point,
  type PolygonMask,
  type RecognitionField,
  type RectMask,
  type SaveNoteInput,
  type SaveNoteResult,
  type StateSnapshot,
} from "./types.ts";

type EditorTool = "select" | "rect" | "polygon" | "pan";
type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

const MAX_HISTORY = 100;

function lifetime(...parents: Array<AbortSignal | undefined>): AbortController {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const valid = parents.filter((p): p is AbortSignal => Boolean(p));
  for (const parent of valid) {
    if (parent.aborted) abort();
    else parent.addEventListener("abort", abort, { once: true });
  }
  controller.signal.addEventListener(
    "abort",
    () => {
      for (const parent of valid) parent.removeEventListener("abort", abort);
    },
    { once: true },
  );
  if (controller.signal.aborted) {
    for (const parent of valid) parent.removeEventListener("abort", abort);
  }
  return controller;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function cloneMasks(masks: readonly OcclusionMask[]): OcclusionMask[] {
  return masks.map((m) =>
    m.kind === "rect"
      ? { ...m }
      : { ...m, points: m.points.map((p) => ({ x: p.x, y: p.y })) },
  );
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function groupBadgeMap(masks: readonly OcclusionMask[]): Map<string, string> {
  const map = new Map<string, string>();
  let idx = 1;
  for (const m of masks) {
    if (m.groupId && !map.has(m.groupId)) {
      map.set(m.groupId, `C${idx++}`);
    }
  }
  return map;
}

export interface BatchImportDialogOptions {
  ctx: PluginFrontendContext;
  parentSignal: AbortSignal;
  decks: OcclusionDeck[];
  defaultDeckId?: string;
  files: File[];
  validationErrors?: BatchDropValidationError[];
  onImported: (state: StateSnapshot, summary: string) => void;
}

export interface PdfImportDialogOptions {
  ctx: PluginFrontendContext;
  parentSignal: AbortSignal;
  decks: OcclusionDeck[];
  defaultDeckId?: string;
  file: File;
  initialErrors?: BatchDropValidationError[];
  onSinglePageRendered?: (blob: Blob, title: string) => void;
  onImported: (state: StateSnapshot, summary: string) => void;
}

function buildDeckSelector(
  decks: readonly OcclusionDeck[],
  defaultDeckId?: string,
): { field: HTMLLabelElement; select: HTMLSelectElement; newDeckInput: HTMLInputElement | null } {
  const field = el("label", "io-field");
  const select = el("select", "io-input");
  for (const d of decks) {
    const opt = el("option", undefined, d.name);
    opt.value = d.id;
    select.append(opt);
  }
  let newDeckInput: HTMLInputElement | null = null;
  if (decks.length === 0) {
    const createOpt = el("option", undefined, "+ Új pakli létrehozása");
    createOpt.value = "__create_new__";
    select.append(createOpt);
    select.value = "__create_new__";
    newDeckInput = el("input", "io-input");
    newDeckInput.type = "text";
    newDeckInput.maxLength = 120;
    newDeckInput.placeholder = "Új pakli neve";
    newDeckInput.value = "Általános";
    field.append(el("span", "io-label", "Cél pakli"), select, newDeckInput);
  } else {
    select.value = defaultDeckId && decks.some((d) => d.id === defaultDeckId)
      ? defaultDeckId
      : decks[0]?.id ?? "";
    field.append(el("span", "io-label", "Cél pakli"), select);
  }
  return { field, select, newDeckInput };
}

function renderErrorList(container: HTMLElement, errors: readonly BatchDropValidationError[]): void {
  container.replaceChildren();
  if (errors.length === 0) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.append(el("strong", "io-label", `Kihagyott / hibás fájlok (${errors.length}):`));
  const ul = el("ul", "io-batch-error-list");
  for (const err of errors) {
    ul.append(el("li", undefined, `${err.fileName}: ${err.reason}`));
  }
  container.append(ul);
}

function estimateBase64Bytes(b64: string): number {
  return Math.floor((b64.length * 3) / 4);
}

export function openBatchImageImportDialog(
  options: BatchImportDialogOptions,
): PluginWidgetHandle<unknown> {
  const { ctx, parentSignal, decks, defaultDeckId, files, validationErrors = [], onImported } = options;
  let dialogHandle: PluginWidgetHandle<unknown> | null = null;

  dialogHandle = ctx.ui.openDialog(
    {
      title: `Kötegelt képimport (${files.length} kép)`,
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;
        const workCtrl = new AbortController();
        signal.addEventListener("abort", () => workCtrl.abort(), { once: true });

        const root = el("div", "io-root io-dialog io-batch-dialog");
        root.append(
          el("h2", "io-dialog-heading", `Kötegelt képimport (${files.length} érvényes kép)`),
          el(
            "p",
            "io-muted",
            "Minden képfájlból külön kártya készül a kiválasztott pakliban. Nagyobb kötegek automatikusan 10-es csomagokban kerülnek mentésre.",
          ),
        );

        const deckSel = buildDeckSelector(decks, defaultDeckId);

        const modeField = el("label", "io-field");
        const cardModeSelect = el("select", "io-input");
        const optRec = el("option", undefined, "Felismerés (0 maszk, ajánlott felirat nélküli ábráknál)");
        optRec.value = "recognition";
        const optOcc = el("option", undefined, "Kitakarás (szerkeszthető piszkozat)");
        optOcc.value = "occlusion";
        cardModeSelect.append(optRec, optOcc);
        cardModeSelect.value = "recognition";
        modeField.append(el("span", "io-label", "Kártyamód"), cardModeSelect);

        const sharedNoteField = el("label", "io-field");
        const sharedNoteInput = el("textarea", "io-input io-textarea");
        sharedNoteInput.rows = 2;
        sharedNoteInput.maxLength = MAX_NOTE_TEXT_LEN;
        sharedNoteInput.placeholder = "Opcionális közös megjegyzés minden importált kártyához…";
        sharedNoteField.append(el("span", "io-label", "Közös jegyzet (opcionális)"), sharedNoteInput);

        const errListBox = el("div", "io-batch-errors");
        renderErrorList(errListBox, validationErrors);

        const progressEl = el("p", "io-muted io-batch-progress");
        const errorEl = el("p", "io-error");
        errorEl.setAttribute("role", "alert");

        const actions = el("div", "io-actions");
        const btnImport = el("button", "io-btn io-btn-primary", `Importálás (${files.length} kép)`);
        btnImport.type = "button";
        btnImport.disabled = files.length === 0;
        const btnCancel = el("button", "io-btn", "Mégse");
        btnCancel.type = "button";
        actions.append(btnImport, btnCancel);

        root.append(deckSel.field, modeField, sharedNoteField, errListBox, progressEl, errorEl, actions);
        container.append(root);

        let running = false;
        const dialogBatchId = `batch-${crypto.randomUUID()}`;
        let persistedDeckId: string | undefined;

        btnCancel.addEventListener(
          "click",
          () => {
            workCtrl.abort();
            dialogHandle?.dispose();
          },
          { signal },
        );

        btnImport.addEventListener(
          "click",
          async () => {
            if (running || files.length === 0 || signal.aborted) return;
            running = true;
            btnImport.disabled = true;
            errorEl.textContent = "";
            const runtimeErrors: BatchDropValidationError[] = [...validationErrors];
            renderErrorList(errListBox, runtimeErrors);

            try {
              const chosenCardMode = cardModeSelect.value as CardMode;
              const sharedNote = sharedNoteInput.value.trim();
              const preparedItems: Array<{ item: ImportBatchItemInput; decodedBytes: number }> = [];

              for (let i = 0; i < files.length; i++) {
                if (workCtrl.signal.aborted || signal.aborted) return;
                const file = files[i]!;
                progressEl.textContent = `Képek előkészítése: ${i + 1} / ${files.length} (${file.name})…`;
                try {
                  const prep = await prepareImageForUpload(file);
                  URL.revokeObjectURL(prep.previewUrl);
                  if (workCtrl.signal.aborted || signal.aborted) return;
                  const cleanTitle = file.name.replace(/\.[^.]+$/, "").trim().slice(0, 200) || `Ábra #${i + 1}`;
                  preparedItems.push({
                    decodedBytes: estimateBase64Bytes(prep.base64),
                    item: {
                      externalKey: `${dialogBatchId}:${i}`,
                      title: cleanTitle,
                      mimeType: prep.mime,
                      dataBase64: prep.base64,
                      ...(sharedNote ? { note: sharedNote } : {}),
                    },
                  });
                } catch (cause) {
                  runtimeErrors.push({
                    fileName: file.name,
                    reason: cause instanceof Error ? cause.message : String(cause),
                  });
                  renderErrorList(errListBox, runtimeErrors);
                }
              }

              if (preparedItems.length === 0) {
                throw new Error("Egyetlen érvényes kép sem volt feldolgozható.");
              }

              const chunks = partitionBatchItems(preparedItems, 10, 12 * 1024 * 1024);
              let resolvedDeckId =
                persistedDeckId ??
                (deckSel.select.value !== "__create_new__" ? deckSel.select.value : undefined);
              const deckName =
                !resolvedDeckId && deckSel.select.value === "__create_new__"
                  ? deckSel.newDeckInput?.value.trim() || "Általános"
                  : undefined;

              let totalCreated = 0;
              let totalSkipped = 0;

              for (let c = 0; c < chunks.length; c++) {
                if (workCtrl.signal.aborted || signal.aborted) return;
                const chunk = chunks[c]!;
                progressEl.textContent = `Mentés (${c + 1} / ${chunks.length}. csomag, ${chunk.length} kép)…`;
                const res = await ctx.call<ImportBatchResult>("cards.importBatch", {
                  ...(resolvedDeckId ? { deckId: resolvedDeckId } : { deckName }),
                  cardMode: chosenCardMode,
                  items: chunk.map((entry) => entry.item),
                });
                resolvedDeckId = res.deckId;
                if (deckSel.select.value === "__create_new__" && res.deckId) {
                  persistedDeckId = res.deckId;
                  const opt = el("option", undefined, deckName ?? "Általános");
                  opt.value = res.deckId;
                  deckSel.select.replaceChildren(opt);
                  deckSel.select.value = res.deckId;
                  if (deckSel.newDeckInput) deckSel.newDeckInput.hidden = true;
                }
                totalCreated += res.createdCount;
                totalSkipped += res.skippedCount;
              }

              if (workCtrl.signal.aborted || signal.aborted) return;
              const freshState = await ctx.call<StateSnapshot>("get-state");
              if (signal.aborted) return;
              const summary =
                runtimeErrors.length > 0
                  ? `Kötegelt import kész: ${totalCreated} kártya létrehozva, ${totalSkipped} kihagyva (${runtimeErrors.length} hibás fájl).`
                  : `Kötegelt import kész: ${totalCreated} kártya létrehozva.`;
              onImported(freshState, summary);
              dialogHandle?.dispose();
            } catch (cause) {
              if (!signal.aborted && !workCtrl.signal.aborted) {
                errorEl.textContent = cause instanceof Error ? cause.message : String(cause);
                progressEl.textContent = "";
              }
            } finally {
              running = false;
              if (!signal.aborted) btnImport.disabled = false;
            }
          },
          { signal },
        );

        return () => {
          workCtrl.abort();
          scope.abort();
          root.remove();
        };
      },
    },
    { signal: parentSignal },
  );

  return dialogHandle;
}

export function openPdfImportDialog(
  options: PdfImportDialogOptions,
): PluginWidgetHandle<unknown> {
  const {
    ctx,
    parentSignal,
    decks,
    defaultDeckId,
    file,
    initialErrors = [],
    onSinglePageRendered,
    onImported,
  } = options;
  let dialogHandle: PluginWidgetHandle<unknown> | null = null;

  dialogHandle = ctx.ui.openDialog(
    {
      title: `PDF oldal importálása — ${file.name}`,
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;
        const workCtrl = new AbortController();
        signal.addEventListener("abort", () => workCtrl.abort(), { once: true });

        const root = el("div", "io-root io-dialog io-pdf-dialog");
        const heading = el("h2", "io-dialog-heading", "PDF oldal importálása");
        const infoEl = el("p", "io-muted", "PDF információk beolvasása…");
        const formWrap = el("div", "io-pdf-form");
        formWrap.hidden = true;

        const rangeField = el("label", "io-field");
        const rangeInput = el("input", "io-input");
        rangeInput.type = "text";
        rangeInput.placeholder = `pl. 1, 3-5 (max. ${MAX_PDF_IMPORT_PAGES} oldal)`;
        rangeInput.value = "1";
        rangeField.append(el("span", "io-label", "Oldalak / tartomány"), rangeInput);

        const scaleField = el("label", "io-field");
        const scaleSelect = el("select", "io-input");
        for (const [val, label] of [
          ["1", "1.0× (gyors)"],
          ["1.5", "1.5× (ajánlott)"],
          ["2", "2.0× (nagy felbontás)"],
        ] as const) {
          const opt = el("option", undefined, label);
          opt.value = val;
          scaleSelect.append(opt);
        }
        scaleSelect.value = "1.5";
        scaleField.append(el("span", "io-label", "Raszterizálási felbontás (scale)"), scaleSelect);

        const deckSel = buildDeckSelector(decks, defaultDeckId);

        const modeField = el("label", "io-field");
        const cardModeSelect = el("select", "io-input");
        const optRec = el("option", undefined, "Felismerés (0 maszk, ajánlott)");
        optRec.value = "recognition";
        const optOcc = el("option", undefined, "Kitakarás (szerkeszthető piszkozat)");
        optOcc.value = "occlusion";
        cardModeSelect.append(optRec, optOcc);
        cardModeSelect.value = "recognition";
        modeField.append(el("span", "io-label", "Többoldalas batch kártyamód"), cardModeSelect);

        const batchMetaHint = el(
          "p",
          "io-muted",
          onSinglePageRendered
            ? "1 oldal kiválasztásakor közvetlenül a Stúdió szerkesztőben nyílik meg; több oldalnál kötegelt mentés történik."
            : "A kiválasztott oldalak PNG képként mentődnek a választott pakliba.",
        );

        formWrap.append(rangeField, scaleField, deckSel.field, modeField, batchMetaHint);

        const errListBox = el("div", "io-batch-errors");
        renderErrorList(errListBox, initialErrors);

        const progressEl = el("p", "io-muted io-batch-progress");
        const errorEl = el("p", "io-error");
        errorEl.setAttribute("role", "alert");

        const actions = el("div", "io-actions");
        const btnImport = el("button", "io-btn io-btn-primary", "Oldalak importálása");
        btnImport.type = "button";
        btnImport.disabled = true;
        const btnCancel = el("button", "io-btn", "Mégse");
        btnCancel.type = "button";
        actions.append(btnImport, btnCancel);

        root.append(heading, infoEl, formWrap, errListBox, progressEl, errorEl, actions);
        container.append(root);

        btnCancel.addEventListener(
          "click",
          () => {
            workCtrl.abort();
            dialogHandle?.dispose();
          },
          { signal },
        );

        const pdfApi = getPdfDocumentsApi(ctx.documents);
        if (!pdfApi) {
          infoEl.textContent = "";
          errorEl.textContent =
            "A PDF-oldal importálás nem érhető el ebben a LearnHarness verzióban (a host nem biztosítja a documents.pdfInfo / renderPdfPage API-t).";
          return () => {
            workCtrl.abort();
            scope.abort();
            root.remove();
          };
        }

        let pdfPageCount = 0;
        let pdfTitle = file.name.replace(/\.pdf$/i, "").trim() || "PDF ábra";
        let busy = false;
        const dialogBatchId = `pdf-${crypto.randomUUID()}`;
        let persistedDeckId: string | undefined;

        void pdfApi
          .pdfInfo(file, { signal: workCtrl.signal })
          .then((info) => {
            if (signal.aborted || workCtrl.signal.aborted) return;
            pdfPageCount = info.pageCount;
            if (info.title?.trim()) {
              pdfTitle = info.title.trim().slice(0, 160);
            }
            infoEl.textContent = `${pdfTitle} • ${pdfPageCount} oldal (max. ${MAX_PDF_IMPORT_PAGES} oldal/köteg)`;
            rangeInput.value = pdfPageCount === 1 ? "1" : `1-${Math.min(pdfPageCount, 5)}`;
            formWrap.hidden = false;
            btnImport.disabled = false;
          })
          .catch((cause) => {
            if (signal.aborted || workCtrl.signal.aborted) return;
            infoEl.textContent = "";
            errorEl.textContent = cause instanceof Error ? cause.message : String(cause);
          });

        btnImport.addEventListener(
          "click",
          async () => {
            if (busy || pdfPageCount < 1 || signal.aborted) return;
            errorEl.textContent = "";
            try {
              const pages = parsePdfPageRange(rangeInput.value, pdfPageCount, MAX_PDF_IMPORT_PAGES);
              const scale = Number(scaleSelect.value) || 1.5;
              busy = true;
              btnImport.disabled = true;

              if (pages.length === 1 && onSinglePageRendered) {
                const targetPage = pages[0]!;
                progressEl.textContent = `${targetPage}. oldal raszterizálása…`;
                const rendered = await pdfApi.renderPdfPage(file, {
                  page: targetPage,
                  scale,
                  signal: workCtrl.signal,
                });
                if (signal.aborted || workCtrl.signal.aborted) return;
                const blob = pngBase64ToBlob(rendered.dataBase64);
                onSinglePageRendered(blob, `${pdfTitle} — ${rendered.page}. oldal`);
                dialogHandle?.dispose();
                return;
              }

              const chosenCardMode = cardModeSelect.value as CardMode;
              const preparedItems: Array<{ item: ImportBatchItemInput; decodedBytes: number }> = [];
              const runtimeErrors: BatchDropValidationError[] = [...initialErrors];
              renderErrorList(errListBox, runtimeErrors);

              for (let i = 0; i < pages.length; i++) {
                if (signal.aborted || workCtrl.signal.aborted) return;
                const pageNum = pages[i]!;
                progressEl.textContent = `PDF oldal renderelése: ${i + 1} / ${pages.length} (${pageNum}. oldal)…`;
                try {
                  const rendered = await pdfApi.renderPdfPage(file, {
                    page: pageNum,
                    scale,
                    signal: workCtrl.signal,
                  });
                  if (signal.aborted || workCtrl.signal.aborted) return;
                  const blob = pngBase64ToBlob(rendered.dataBase64);
                  const prep = await prepareImageForUpload(blob);
                  URL.revokeObjectURL(prep.previewUrl);
                  if (signal.aborted || workCtrl.signal.aborted) return;

                  preparedItems.push({
                    decodedBytes: estimateBase64Bytes(prep.base64),
                    item: {
                      externalKey: `${dialogBatchId}:${pageNum}`,
                      title: `${pdfTitle} — ${rendered.page}. oldal`.slice(0, 200),
                      mimeType: prep.mime,
                      dataBase64: prep.base64,
                    },
                  });
                } catch (cause) {
                  if (workCtrl.signal.aborted || signal.aborted) return;
                  runtimeErrors.push({
                    fileName: `${file.name} (${pageNum}. oldal)`,
                    reason: cause instanceof Error ? cause.message : String(cause),
                  });
                  renderErrorList(errListBox, runtimeErrors);
                }
              }

              if (preparedItems.length === 0) {
                throw new Error("Egyetlen PDF oldal sem volt renderelhető.");
              }

              const chunks = partitionBatchItems(preparedItems, 10, 12 * 1024 * 1024);
              let resolvedDeckId =
                persistedDeckId ??
                (deckSel.select.value !== "__create_new__" ? deckSel.select.value : undefined);
              const deckName =
                !resolvedDeckId && deckSel.select.value === "__create_new__"
                  ? deckSel.newDeckInput?.value.trim() || "Általános"
                  : undefined;

              let totalCreated = 0;
              for (let c = 0; c < chunks.length; c++) {
                if (signal.aborted || workCtrl.signal.aborted) return;
                const chunk = chunks[c]!;
                progressEl.textContent = `Mentés (${c + 1} / ${chunks.length}. csomag)…`;
                const res = await ctx.call<ImportBatchResult>("cards.importBatch", {
                  ...(resolvedDeckId ? { deckId: resolvedDeckId } : { deckName }),
                  cardMode: chosenCardMode,
                  items: chunk.map((entry) => entry.item),
                });
                resolvedDeckId = res.deckId;
                if (deckSel.select.value === "__create_new__" && res.deckId) {
                  persistedDeckId = res.deckId;
                  const opt = el("option", undefined, deckName ?? "Általános");
                  opt.value = res.deckId;
                  deckSel.select.replaceChildren(opt);
                  deckSel.select.value = res.deckId;
                  if (deckSel.newDeckInput) deckSel.newDeckInput.hidden = true;
                }
                totalCreated += res.createdCount;
              }

              if (signal.aborted || workCtrl.signal.aborted) return;
              const freshState = await ctx.call<StateSnapshot>("get-state");
              if (signal.aborted) return;
              onImported(
                freshState,
                `PDF import kész: ${totalCreated} oldal mentve („${pdfTitle}”).`,
              );
              dialogHandle?.dispose();
            } catch (cause) {
              if (!signal.aborted && !workCtrl.signal.aborted) {
                errorEl.textContent = cause instanceof Error ? cause.message : String(cause);
                progressEl.textContent = "";
              }
            } finally {
              busy = false;
              if (!signal.aborted) btnImport.disabled = false;
            }
          },
          { signal },
        );

        return () => {
          workCtrl.abort();
          scope.abort();
          root.remove();
        };
      },
    },
    { signal: parentSignal },
  );

  return dialogHandle;
}

export interface OpenEditorOptions {
  ctx: PluginFrontendContext;
  parentSignal: AbortSignal;
  imageCache: ImageUrlCache;
  decks: OcclusionDeck[];
  defaultDeckId?: string;
  existingNote?: OcclusionNote | null;
  initialProposal?: OcclusionProposal | null;
  initialFile?: File | null;
  aiSettings?: AiSettings;
  onSaved: (state: StateSnapshot, noteId: string) => void;
}

export function openEditorSurface(options: OpenEditorOptions): PluginWidgetHandle<PluginSurfaceProps> {
  const {
    ctx,
    parentSignal,
    imageCache,
    decks,
    defaultDeckId,
    existingNote,
    initialProposal,
    initialFile,
    aiSettings,
    onSaved,
  } = options;
  const activeProposal = existingNote ? null : initialProposal ?? null;

  let handle: PluginWidgetHandle<PluginSurfaceProps> | null = null;

  // Synchronous openSurface BEFORE any await!
  handle = ctx.ui.openSurface(
    {
      title: existingNote
        ? `Szerkesztés: ${existingNote.title}`
        : activeProposal
          ? `Javaslat szerkesztése: ${activeProposal.title}`
          : "Új képkitakarás kártya",
      background: "opaque",
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;

        const root = el("div", "io-root io-surface io-editor-surface");
        root.tabIndex = -1;
        root.setAttribute("data-plugin-initial-focus", "");

        // State
        let cardMode: CardMode = resolveCardMode(existingNote?.cardMode);
        let recognitionFields: RecognitionField[] =
          existingNote?.recognitionFields && existingNote.recognitionFields.length > 0
            ? existingNote.recognitionFields.map((f) => ({ label: f.label, value: f.value }))
            : DEFAULT_RECOGNITION_LABELS.map((label) => ({ label, value: "" }));
        let cardNoteText = existingNote?.note ?? "";

        let tool: EditorTool = existingNote || activeProposal ? "select" : "rect";
        let masks: OcclusionMask[] = existingNote
          ? cloneMasks(existingNote.masks)
          : activeProposal
            ? cloneMasks(activeProposal.masks)
            : [];
        let selectedIds = new Set<string>();
        let draftPolygon: Point[] = [];
        let draftRect: { start: Point; current: Point } | null = null;
        let pointerHover: Point | null = null;

        let undoStack: OcclusionMask[][] = [];
        let redoStack: OcclusionMask[][] = [];

        let uploadedImage: PreparedImage | null = null;
        let acquiredExisting: AcquiredImageUrl | null = null;
        let imageLoadGen = 0;
        let imageWidth = existingNote?.imageWidth ?? activeProposal?.imageWidth ?? 0;
        let imageHeight = existingNote?.imageHeight ?? activeProposal?.imageHeight ?? 0;
        let hasImage = Boolean(existingNote || activeProposal);
        let saving = false;
        let aiBusy = false;
        let aiGeneration = 0;
        let activeAiRequestId: string | null = null;

        // Drag state for select tool
        type DragOp =
          | { kind: "move"; startPt: Point; originMasks: OcclusionMask[]; moved: boolean }
          | { kind: "resize"; maskId: string; handle: ResizeHandle; origRect: RectMask; moved: boolean }
          | { kind: "vertex"; maskId: string; vertexIndex: number; origPoly: PolygonMask; moved: boolean };
        let dragOp: DragOp | null = null;
        let activePointerId: number | null = null;

        // Header (padding-right: 48px for host top-right X button)
        const header = el("header", "io-surface-header");
        const headerTitle = el(
          "h2",
          "io-surface-title",
          existingNote ? "Kártya szerkesztése" : "Új képkitakarás kártya",
        );
        const toolGroup = el("div", "io-toolbar-group");
        const zoomGroup = el("div", "io-toolbar-group");
        const headerRight = el("div", "io-toolbar-group io-header-actions");
        header.append(headerTitle, toolGroup, zoomGroup, headerRight);

        const toolButtons = new Map<EditorTool, HTMLButtonElement>();
        const toolDefs: Array<[EditorTool, string, string]> = [
          ["select", "Kijelölés (V)", "Kijelölés, mozgatás, átméretezés (V)"],
          ["rect", "Téglalap (R)", "Téglalap maszk rajzolása (R)"],
          ["polygon", "Sokszög (P)", "Sokszög maszk rajzolása (P) — duplakattintás vagy Enter lezárja"],
          ["pan", "Pásztázás (H)", "Kép mozgatása / pásztázása (H)"],
        ];
        for (const [id, label, tip] of toolDefs) {
          const btn = el("button", "io-btn io-btn-sm", label);
          btn.type = "button";
          btn.title = tip;
          btn.addEventListener("click", () => setTool(id), { signal });
          toolButtons.set(id, btn);
          toolGroup.append(btn);
        }

        const btnGroup = el("button", "io-btn io-btn-sm", "Csoport (G)");
        btnGroup.type = "button";
        btnGroup.title = "Kijelölt maszkok csoportosítása (G)";
        btnGroup.addEventListener("click", () => groupSelected(), { signal });

        const btnUngroup = el("button", "io-btn io-btn-sm", "Szétbont (U)");
        btnUngroup.type = "button";
        btnUngroup.title = "Csoport felbontása (U)";
        btnUngroup.addEventListener("click", () => ungroupSelected(), { signal });

        const btnUndo = el("button", "io-btn io-btn-sm", "Vissza");
        btnUndo.type = "button";
        btnUndo.title = "Visszavonás (Ctrl+Z)";
        btnUndo.addEventListener("click", () => undo(), { signal });

        const btnRedo = el("button", "io-btn io-btn-sm", "Újra");
        btnRedo.type = "button";
        btnRedo.title = "Újra (Ctrl+Y)";
        btnRedo.addEventListener("click", () => redo(), { signal });

        const btnDelete = el("button", "io-btn io-btn-sm io-btn-danger", "Törlés");
        btnDelete.type = "button";
        btnDelete.title = "Kijelölt maszk törlése (Del)";
        btnDelete.addEventListener("click", () => deleteSelected(), { signal });

        toolGroup.append(btnGroup, btnUngroup, btnUndo, btnRedo, btnDelete);

        const btnZoomOut = el("button", "io-btn io-btn-sm", "−");
        btnZoomOut.type = "button";
        btnZoomOut.title = "Kicsinyítés";
        const zoomLabel = el("span", "io-zoom-label", "100%");
        const btnZoomIn = el("button", "io-btn io-btn-sm", "+");
        btnZoomIn.type = "button";
        btnZoomIn.title = "Nagyítás";
        const btnFit = el("button", "io-btn io-btn-sm", "Igazítás");
        btnFit.type = "button";
        zoomGroup.append(btnZoomOut, zoomLabel, btnZoomIn, btnFit);

        const btnSave = el("button", "io-btn io-btn-primary", "Mentés");
        btnSave.type = "button";
        headerRight.append(btnSave);

        // Body layout: canvas area + inspector sidebar
        const body = el("div", "io-editor-body");
        const stageCol = el("div", "io-editor-stage-col");
        const dropHint = el("div", "io-drop-zone");
        const dropTitle = el(
          "p",
          "io-drop-title",
          "Illessz be képet (Ctrl+V), húzz ide 1–30 képet vagy PDF-et, vagy válassz fájlt",
        );
        const dropSub = el(
          "p",
          "io-muted",
          "PNG, JPEG, WebP, GIF (max. 10 MiB/kép) vagy PDF (oldalválasztó, max. 20 oldal)",
        );
        const fileInput = el("input");
        fileInput.type = "file";
        fileInput.accept = "image/png,image/jpeg,image/webp,image/gif,application/pdf";
        fileInput.multiple = true;
        fileInput.hidden = true;
        const btnChooseImg = el("button", "io-btn io-btn-primary", "Kép / PDF kiválasztása…");
        btnChooseImg.type = "button";
        btnChooseImg.addEventListener("click", () => fileInput.click(), { signal });
        dropHint.append(dropTitle, dropSub, btnChooseImg);

        const stageHost = el("div", "io-editor-stage-host");
        stageHost.hidden = !hasImage;
        dropHint.hidden = hasImage;
        stageCol.append(fileInput, dropHint, stageHost);

        const stage = new SvgStage({
          container: stageHost,
          signal,
          onTransformChange: (t) => {
            zoomLabel.textContent = `${Math.round(t.zoom * 100)}%`;
          },
        });

        btnZoomOut.addEventListener("click", () => stage.zoomBy(1 / 1.25), { signal });
        btnZoomIn.addEventListener("click", () => stage.zoomBy(1.25), { signal });
        btnFit.addEventListener("click", () => stage.fitToView(), { signal });

        // Inspector sidebar
        const sidebar = el("aside", "io-editor-sidebar");

        const titleField = el("label", "io-field");
        const titleInput = el("input", "io-input");
        titleInput.type = "text";
        titleInput.maxLength = 200;
        titleInput.placeholder = "Pl. Naprendszer bolygói";
        titleInput.value = existingNote?.title ?? activeProposal?.title ?? "";
        titleField.append(el("span", "io-label", "Kártya címe"), titleInput);

        const deckField = el("label", "io-field");
        const deckSelect = el("select", "io-input");
        for (const d of decks) {
          const opt = el("option", undefined, d.name);
          opt.value = d.id;
          deckSelect.append(opt);
        }
        let newDeckNameInput: HTMLInputElement | null = null;
        if (decks.length === 0) {
          const createOpt = el("option", undefined, "+ Új pakli létrehozása");
          createOpt.value = "__create_new__";
          deckSelect.append(createOpt);
          deckSelect.value = "__create_new__";
          newDeckNameInput = el("input", "io-input");
          newDeckNameInput.type = "text";
          newDeckNameInput.maxLength = 120;
          newDeckNameInput.placeholder = "Új pakli neve";
          newDeckNameInput.value = activeProposal?.suggestedDeckName ?? "Általános";
          deckField.append(el("span", "io-label", "Pakli"), deckSelect, newDeckNameInput);
        } else {
          deckSelect.value = existingNote?.deckId ?? defaultDeckId ?? decks[0]?.id ?? "";
          deckField.append(el("span", "io-label", "Pakli"), deckSelect);
        }

        const cardModeField = el("div", "io-field");
        cardModeField.append(el("span", "io-label", "Kártyatípus"));
        const cardModeSwitch = el("div", "io-mode-switch");
        const btnModeOcc = el("button", "io-btn io-btn-sm", "Kitakarás (maszkok)");
        btnModeOcc.type = "button";
        const btnModeRec = el("button", "io-btn io-btn-sm", "Felismerés (0 maszk, Q&A)");
        btnModeRec.type = "button";
        cardModeSwitch.append(btnModeOcc, btnModeRec);
        cardModeField.append(cardModeSwitch);

        const modeField = el("label", "io-field");
        const modeSelect = el("select", "io-input");
        const optAll = el("option", undefined, "Mindet takar, egyet kérdez");
        optAll.value = "hide-all-guess-one";
        const optOne = el("option", undefined, "Egyet takar, egyet kérdez");
        optOne.value = "hide-one-guess-one";
        modeSelect.append(optAll, optOne);
        modeSelect.value = existingNote?.mode ?? activeProposal?.mode ?? "hide-all-guess-one";
        modeField.append(el("span", "io-label", "Kitakarási mód"), modeSelect);

        const replaceRow = el("div", "io-field");
        const btnReplaceImg = el("button", "io-btn io-btn-sm", hasImage ? "Kép cseréje…" : "Kép betöltése…");
        btnReplaceImg.type = "button";
        btnReplaceImg.addEventListener("click", () => fileInput.click(), { signal });
        const imgInfo = el(
          "span",
          "io-muted io-img-dims",
          hasImage ? `${imageWidth} × ${imageHeight} px` : "Nincs kép betöltve",
        );
        replaceRow.append(btnReplaceImg, imgInfo);

        // AI Vision auto-occlusion section
        const aiBox = el("section", "io-inspector-card io-ai-card");
        const aiHeading = el("h3", "io-inspector-heading", "AI automatikus kitakarás");
        const aiFocusField = el("label", "io-field");
        const aiFocusInput = el("input", "io-input");
        aiFocusInput.type = "text";
        aiFocusInput.maxLength = 500;
        aiFocusInput.placeholder = "Opcionális fókusz (pl. csak a fő feliratok)";
        aiFocusInput.value = activeProposal?.focus ?? "";
        aiFocusField.append(el("span", "io-label", "Fókusz"), aiFocusInput);

        const aiActions = el("div", "io-ai-actions");
        const aiBtnSlot = el("span", "io-btn-slot");
        const btnAiCancel = el("button", "io-btn io-btn-sm io-btn-danger", "Mégse");
        btnAiCancel.type = "button";
        btnAiCancel.hidden = true;
        aiActions.append(aiBtnSlot, btnAiCancel);

        const aiStatusEl = el("p", "io-muted io-ai-status");
        aiBox.append(aiHeading, aiFocusField, aiActions, aiStatusEl);

        const aiDetectBtnHandle = ctx.ui.mountButton(
          aiBtnSlot,
          {
            label: "AI automatikus kitakarás",
            icon: ICON_SPARKLES,
            size: "sm",
            variant: "secondary",
            disabled: !hasImage,
            onClick: () => {
              void runAiDetect({ auto: false });
            },
          },
          { signal },
        );

        // Selected mask inspector
        const maskBox = el("section", "io-inspector-card");
        const maskHeading = el("h3", "io-inspector-heading", "Kijelölt maszk");
        const maskEmpty = el("p", "io-muted", "Jelölj ki egy maszkot a részletek szerkesztéséhez.");
        const maskFields = el("div", "io-mask-fields");
        maskFields.hidden = true;

        const maskLabelField = el("label", "io-field");
        const maskLabelInput = el("input", "io-input");
        maskLabelInput.type = "text";
        maskLabelInput.maxLength = 200;
        maskLabelInput.placeholder = "Opcionális címke (pl. 1. elem)";
        maskLabelField.append(el("span", "io-label", "Maszk címkéje"), maskLabelInput);

        const maskNoteField = el("label", "io-field");
        const maskNoteInput = el("textarea", "io-input io-textarea");
        maskNoteInput.maxLength = MAX_MASK_NOTE_LEN;
        maskNoteInput.rows = 4;
        maskNoteInput.placeholder = "Extra magyarázat / megjegyzés (válasz felfedésekor jelenik meg)";
        const maskNoteCounter = el("span", "io-muted io-char-count", `0 / ${MAX_MASK_NOTE_LEN}`);
        maskNoteField.append(el("span", "io-label", "Megjegyzés"), maskNoteInput, maskNoteCounter);

        const maskGroupInfo = el("p", "io-muted");
        maskFields.append(maskLabelField, maskNoteField, maskGroupInfo);
        maskBox.append(maskHeading, maskEmpty, maskFields);

        // Recognition mode structured Q&A inspector
        const recognitionBox = el("section", "io-inspector-card io-recognition-card");
        const recHeadingRow = el("div", "io-rec-heading-row");
        recHeadingRow.append(el("h3", "io-inspector-heading", "Felismerés szempontok (Q&A)"));
        const btnAddRecField = el("button", "io-btn io-btn-sm", "+ Szempont");
        btnAddRecField.type = "button";
        recHeadingRow.append(btnAddRecField);

        const recFieldsList = el("div", "io-rec-fields-list");
        let recFieldsRenderScope: AbortController | null = null;

        recognitionBox.append(recHeadingRow, recFieldsList);

        const cardNoteField = el("label", "io-field");
        const cardNoteInput = el("textarea", "io-input io-textarea");
        cardNoteInput.rows = 3;
        cardNoteInput.maxLength = MAX_NOTE_TEXT_LEN;
        cardNoteInput.placeholder = "Általános jegyzet / vizsgatipp (válasz felfedésekor jelenik meg)";
        cardNoteInput.value = cardNoteText;
        cardNoteInput.addEventListener(
          "input",
          () => {
            cardNoteText = cardNoteInput.value.slice(0, MAX_NOTE_TEXT_LEN);
            updateControls();
          },
          { signal },
        );
        cardNoteField.append(el("span", "io-label", "Kártya jegyzete"), cardNoteInput);

        function renderRecognitionFields(): void {
          recFieldsRenderScope?.abort();
          recFieldsRenderScope = lifetime(signal);
          const rowSignal = recFieldsRenderScope.signal;
          recFieldsList.replaceChildren();

          for (let idx = 0; idx < recognitionFields.length; idx++) {
            const field = recognitionFields[idx]!;
            const row = el("div", "io-rec-field-row");
            const top = el("div", "io-rec-row-top");
            const labelInput = el("input", "io-input io-rec-label-input");
            labelInput.type = "text";
            labelInput.maxLength = MAX_RECOGNITION_LABEL_LEN;
            labelInput.placeholder = "Szempont neve";
            labelInput.value = field.label;
            labelInput.addEventListener(
              "input",
              () => {
                recognitionFields[idx] = { ...recognitionFields[idx]!, label: labelInput.value };
              },
              { signal: rowSignal },
            );

            const removeBtn = el("button", "io-icon-btn", "×");
            removeBtn.type = "button";
            removeBtn.title = "Szempont eltávolítása";
            removeBtn.setAttribute("aria-label", "Szempont eltávolítása");
            removeBtn.addEventListener(
              "click",
              () => {
                recognitionFields.splice(idx, 1);
                renderRecognitionFields();
                updateControls();
              },
              { signal: rowSignal },
            );
            top.append(labelInput, removeBtn);

            const valueInput = el("textarea", "io-input io-rec-value-input");
            valueInput.rows = 2;
            valueInput.maxLength = MAX_RECOGNITION_VALUE_LEN;
            valueInput.placeholder = "Válasz / jellemzők (üresen hagyható)…";
            valueInput.value = field.value;
            valueInput.addEventListener(
              "input",
              () => {
                recognitionFields[idx] = { ...recognitionFields[idx]!, value: valueInput.value };
                updateControls();
              },
              { signal: rowSignal },
            );

            row.append(top, valueInput);
            recFieldsList.append(row);
          }
          btnAddRecField.disabled = recognitionFields.length >= MAX_RECOGNITION_FIELDS;
        }

        btnAddRecField.addEventListener(
          "click",
          () => {
            if (recognitionFields.length >= MAX_RECOGNITION_FIELDS) return;
            recognitionFields.push({ label: "", value: "" });
            renderRecognitionFields();
            updateControls();
          },
          { signal },
        );

        const statusBar = el("div", "io-editor-status");
        const maskSummary = el("p", "io-muted");
        const errorBox = el("p", "io-error");
        errorBox.setAttribute("role", "alert");
        statusBar.append(maskSummary, errorBox);

        sidebar.append(
          titleField,
          deckField,
          cardModeField,
          modeField,
          replaceRow,
          recognitionBox,
          aiBox,
          maskBox,
          cardNoteField,
          statusBar,
        );
        body.append(stageCol, sidebar);
        root.append(header, body);
        container.append(root);

        function cancelDrag(): void {
          dragOp = null;
          draftRect = null;
          if (activePointerId !== null) {
            try {
              if (
                typeof stage.svg.hasPointerCapture === "function" &&
                stage.svg.hasPointerCapture(activePointerId)
              ) {
                stage.svg.releasePointerCapture(activePointerId);
              }
            } catch {
              // Ignore if pointer capture is already released
            }
            activePointerId = null;
          }
        }

        function setCardMode(nextMode: CardMode): void {
          if (cardMode === nextMode) return;
          cancelDrag();
          cardMode = nextMode;
          if (cardMode === "recognition") {
            cancelActiveAiDetect();
            draftPolygon = [];
            selectedIds.clear();
            if (recognitionFields.length === 0) {
              recognitionFields = DEFAULT_RECOGNITION_LABELS.map((label) => ({ label, value: "" }));
              renderRecognitionFields();
            }
            stage.setPanToolActive(true);
          } else {
            stage.setPanToolActive(tool === "pan");
          }
          showError("");
          renderAll();
        }

        btnModeOcc.addEventListener("click", () => setCardMode("occlusion"), { signal });
        btnModeRec.addEventListener("click", () => setCardMode("recognition"), { signal });
        renderRecognitionFields();

        function showError(msg: string): void {
          if (!signal.aborted) errorBox.textContent = msg;
        }

        function pushHistory(): void {
          undoStack.push(cloneMasks(masks));
          if (undoStack.length > MAX_HISTORY) undoStack.shift();
          redoStack = [];
          updateControls();
        }

        function undo(): void {
          const prev = undoStack.pop();
          if (!prev) return;
          cancelDrag();
          redoStack.push(cloneMasks(masks));
          masks = prev;
          selectedIds = new Set([...selectedIds].filter((id) => masks.some((m) => m.id === id)));
          draftPolygon = [];
          renderAll();
        }

        function redo(): void {
          const next = redoStack.pop();
          if (!next) return;
          cancelDrag();
          undoStack.push(cloneMasks(masks));
          masks = next;
          selectedIds = new Set([...selectedIds].filter((id) => masks.some((m) => m.id === id)));
          draftPolygon = [];
          renderAll();
        }

        function setTool(nextTool: EditorTool): void {
          cancelDrag();
          tool = nextTool;
          if (tool !== "polygon") {
            draftPolygon = [];
          }
          stage.setPanToolActive(tool === "pan");
          renderAll();
        }

        function nextOrder(): number {
          return masks.reduce((max, m) => Math.max(max, m.order + 1), 0);
        }

        function groupSelected(): void {
          if (selectedIds.size < 2) {
            showError("Csoportosításhoz jelölj ki legalább 2 maszkot (Shift+kattintás).");
            return;
          }
          cancelDrag();
          pushHistory();
          const gid = `g-${crypto.randomUUID().slice(0, 8)}`;
          masks = normalizeMaskGroups(
            masks.map((m) => (selectedIds.has(m.id) ? { ...m, groupId: gid } : m)),
          );
          showError("");
          renderAll();
        }

        function ungroupSelected(): void {
          const hasGrouped = masks.some((m) => selectedIds.has(m.id) && m.groupId !== null);
          if (!hasGrouped) return;
          cancelDrag();
          pushHistory();
          masks = normalizeMaskGroups(
            masks.map((m) => (selectedIds.has(m.id) ? { ...m, groupId: null } : m)),
          );
          showError("");
          renderAll();
        }

        function deleteSelected(): void {
          if (selectedIds.size === 0) return;
          cancelDrag();
          pushHistory();
          masks = normalizeMaskGroups(masks.filter((m) => !selectedIds.has(m.id)));
          selectedIds.clear();
          showError("");
          renderAll();
        }

        function commitPolygon(): void {
          if (draftPolygon.length < 3) {
            showError("A sokszög lezárásához legalább 3 csúcs szükséges.");
            return;
          }
          if (Math.abs(shoelaceArea(draftPolygon)) < MIN_POLYGON_AREA) {
            showError("A sokszög területe túl kicsi (nem lehet egy vonalban).");
            return;
          }
          pushHistory();
          const id = `m-${crypto.randomUUID().slice(0, 8)}`;
          const newPoly: PolygonMask = {
            id,
            kind: "polygon",
            points: draftPolygon.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) })),
            groupId: null,
            order: nextOrder(),
          };
          masks = [...masks, newPoly];
          selectedIds = new Set([id]);
          draftPolygon = [];
          showError("");
          renderAll();
        }

        function updateInspector(): void {
          const singleId = selectedIds.size === 1 ? [...selectedIds][0] : undefined;
          const selected = singleId ? masks.find((m) => m.id === singleId) : undefined;
          if (!selected) {
            maskEmpty.hidden = false;
            maskEmpty.textContent =
              selectedIds.size > 1
                ? `${selectedIds.size} maszk kijelölve — használd a Csoport (G) vagy Törlés gombot.`
                : "Jelölj ki egy maszkot a részletek szerkesztéséhez.";
            maskFields.hidden = true;
            return;
          }
          maskEmpty.hidden = true;
          maskFields.hidden = false;
          if (document.activeElement !== maskLabelInput) {
            maskLabelInput.value = selected.label ?? "";
          }
          if (document.activeElement !== maskNoteInput) {
            maskNoteInput.value = selected.note ?? "";
          }
          maskNoteCounter.textContent = `${(selected.note ?? "").length} / ${MAX_MASK_NOTE_LEN}`;
          const badges = groupBadgeMap(masks);
          maskGroupInfo.textContent = selected.groupId
            ? `Csoport: ${badges.get(selected.groupId) ?? selected.groupId}`
            : "Nincs csoportban (önálló kártya)";
        }

        function updateControls(): void {
          const isRec = cardMode === "recognition";
          btnModeOcc.classList.toggle("is-active", !isRec);
          btnModeRec.classList.toggle("is-active", isRec);
          toolGroup.hidden = isRec;
          modeField.hidden = isRec;
          aiBox.hidden = isRec;
          maskBox.hidden = isRec;
          recognitionBox.hidden = !isRec;

          for (const [id, btn] of toolButtons) {
            btn.classList.toggle("is-active", tool === id);
          }
          btnGroup.disabled = selectedIds.size < 2;
          btnUngroup.disabled = !masks.some((m) => selectedIds.has(m.id) && m.groupId !== null);
          btnDelete.disabled = selectedIds.size === 0;
          btnUndo.disabled = undoStack.length === 0;
          btnRedo.disabled = redoStack.length === 0;

          if (isRec) {
            const hasRecContent =
              recognitionFields.some((f) => f.value.trim().length > 0) ||
              cardNoteText.trim().length > 0;
            maskSummary.textContent = hasRecContent
              ? "Felismerés mód (0 maszk) → 1 tanulókártya"
              : "Tölts ki legalább 1 szempontmezőt vagy jegyzetet a mentéshez.";
            btnSave.disabled = saving || !hasImage || !hasRecContent;
          } else {
            const cardCount = new Set(masks.map((m) => (m.groupId ? `g:${m.groupId}` : `m:${m.id}`))).size;
            maskSummary.textContent =
              masks.length === 0
                ? "Legalább 1 maszk szükséges a mentéshez."
                : `${masks.length} maszk → ${cardCount} tanulókártya`;
            btnSave.disabled = saving || !hasImage || masks.length === 0;
          }

          btnAiCancel.hidden = !aiBusy;
          aiDetectBtnHandle.update({
            label: aiBusy ? "AI elemzés…" : "AI automatikus kitakarás",
            disabled: aiBusy || saving || !hasImage || isRec,
          });
        }

        function cancelActiveAiDetect(statusMsg?: string): void {
          aiGeneration += 1;
          if (activeAiRequestId) {
            const reqId = activeAiRequestId;
            activeAiRequestId = null;
            void ctx.call("cancel-detect", { requestId: reqId }).catch(() => undefined);
          }
          if (aiBusy) {
            aiBusy = false;
            if (statusMsg !== undefined && !signal.aborted) {
              aiStatusEl.textContent = statusMsg;
            }
            if (!signal.aborted) updateControls();
          }
        }

        btnAiCancel.addEventListener(
          "click",
          () => cancelActiveAiDetect("AI elemzés megszakítva."),
          { signal },
        );

        async function runAiDetect(opts: { auto: boolean }): Promise<void> {
          if (!hasImage || signal.aborted) return;
          if (aiBusy) cancelActiveAiDetect();

          const gen = ++aiGeneration;
          const requestId = crypto.randomUUID();
          activeAiRequestId = requestId;
          aiBusy = true;
          showError("");
          aiStatusEl.textContent = opts.auto
            ? "Automatikus AI felirat-felismerés folyamatban…"
            : "AI képelemzés folyamatban…";
          updateControls();

          try {
            const payload: DetectMasksInput = {
              requestId,
              ...(uploadedImage
                ? { imageBase64: uploadedImage.base64 }
                : { imageId: existingNote?.imageId ?? activeProposal?.imageId }),
              ...(aiFocusInput.value.trim() ? { focus: aiFocusInput.value.trim() } : {}),
              ...(titleInput.value.trim() ? { titleHint: titleInput.value.trim() } : {}),
              modeHint: modeSelect.value as OcclusionMode,
            };

            const res = await ctx.call<DetectMasksResult>("detect-masks", payload);
            if (signal.aborted || gen !== aiGeneration) return;

            if (opts.auto && masks.length > 0) {
              aiStatusEl.textContent =
                "A kézi maszkok megmaradtak — az AI javaslatot nem írtuk felül.";
              return;
            }

            cancelDrag();
            pushHistory();
            const baseline = masks.length > 0 ? masks : (existingNote?.masks ?? []);
            masks = baseline.length > 0 ? reconcileMasks(baseline, res.masks) : cloneMasks(res.masks);
            selectedIds.clear();
            if (!titleInput.value.trim() && res.title) {
              titleInput.value = res.title;
            }
            aiStatusEl.textContent = `${res.masks.length} maszk felismerve (${res.modelUsed}) · Ctrl+Z visszavonja.`;
            tool = "select";
            stage.setPanToolActive(false);
            renderAll();
          } catch (cause) {
            if (signal.aborted || gen !== aiGeneration) return;
            const msg = cause instanceof Error ? cause.message : String(cause);
            aiStatusEl.textContent = "";
            if (!opts.auto) {
              showError(msg);
            } else {
              aiStatusEl.textContent = `Automatikus felismerés sikertelen: ${msg}`;
            }
          } finally {
            if (activeAiRequestId === requestId) {
              activeAiRequestId = null;
            }
            if (gen === aiGeneration) {
              aiBusy = false;
              if (!signal.aborted) updateControls();
            }
          }
        }

        function renderOverlay(): void {
          stage.overlayLayer.replaceChildren();
          const { width: w, height: h } = stage.getDimensions();
          const handleR = Math.max(5, Math.min(w, h) * 0.009);

          // Live rect preview
          if (draftRect) {
            const x = Math.min(draftRect.start.x, draftRect.current.x) * w;
            const y = Math.min(draftRect.start.y, draftRect.current.y) * h;
            const rw = Math.abs(draftRect.current.x - draftRect.start.x) * w;
            const rh = Math.abs(draftRect.current.y - draftRect.start.y) * h;
            stage.overlayLayer.append(
              svgEl("rect", {
                x,
                y,
                width: rw,
                height: rh,
                class: "io-draft-shape",
              }),
            );
          }

          // Live polygon preview
          if (draftPolygon.length > 0) {
            const pts = pointerHover ? [...draftPolygon, pointerHover] : draftPolygon;
            stage.overlayLayer.append(
              svgEl("polyline", {
                points: pts.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(" "),
                class: "io-draft-shape",
              }),
            );
            for (let i = 0; i < draftPolygon.length; i++) {
              const p = draftPolygon[i]!;
              stage.overlayLayer.append(
                svgEl("circle", {
                  cx: p.x * w,
                  cy: p.y * h,
                  r: i === 0 ? handleR * 1.25 : handleR,
                  class: i === 0 ? "io-handle-first" : "io-handle",
                }),
              );
            }
          }

          // Selection handles for single selected mask in select mode
          if (tool === "select" && selectedIds.size === 1) {
            const id = [...selectedIds][0]!;
            const m = masks.find((item) => item.id === id);
            if (m?.kind === "rect") {
              const rx = m.x * w;
              const ry = m.y * h;
              const rw = m.w * w;
              const rh = m.h * h;
              const handles: Array<[ResizeHandle, number, number]> = [
                ["nw", rx, ry],
                ["n", rx + rw / 2, ry],
                ["ne", rx + rw, ry],
                ["e", rx + rw, ry + rh / 2],
                ["se", rx + rw, ry + rh],
                ["s", rx + rw / 2, ry + rh],
                ["sw", rx, ry + rh],
                ["w", rx, ry + rh / 2],
              ];
              for (const [hKey, hx, hy] of handles) {
                stage.overlayLayer.append(
                  svgEl("rect", {
                    x: hx - handleR,
                    y: hy - handleR,
                    width: handleR * 2,
                    height: handleR * 2,
                    class: "io-resize-handle",
                    "data-resize-handle": hKey,
                    "data-mask-id": m.id,
                  }),
                );
              }
            } else if (m?.kind === "polygon") {
              for (let i = 0; i < m.points.length; i++) {
                const pt = m.points[i]!;
                stage.overlayLayer.append(
                  svgEl("circle", {
                    cx: pt.x * w,
                    cy: pt.y * h,
                    r: handleR,
                    class: "io-vertex-handle",
                    "data-vertex-index": i,
                    "data-mask-id": m.id,
                  }),
                );
              }
            }
          }
        }

        function renderAll(): void {
          if (cardMode === "recognition") {
            stage.renderMasks([], () => ({}));
            stage.overlayLayer.replaceChildren();
            updateControls();
            return;
          }
          const badges = groupBadgeMap(masks);
          stage.renderMasks(masks, (m) => ({
            selected: selectedIds.has(m.id),
            groupBadge: m.groupId ? badges.get(m.groupId) : undefined,
          }));
          renderOverlay();
          updateInspector();
          updateControls();
        }

        // Inspector field handlers
        maskLabelInput.addEventListener(
          "input",
          () => {
            if (selectedIds.size !== 1) return;
            const id = [...selectedIds][0]!;
            const val = maskLabelInput.value;
            masks = masks.map((m) => (m.id === id ? { ...m, label: val || undefined } : m));
          },
          { signal },
        );

        maskNoteInput.addEventListener(
          "input",
          () => {
            if (selectedIds.size !== 1) return;
            const id = [...selectedIds][0]!;
            const val = maskNoteInput.value.slice(0, MAX_MASK_NOTE_LEN);
            masks = masks.map((m) => (m.id === id ? { ...m, note: val || undefined } : m));
            maskNoteCounter.textContent = `${val.length} / ${MAX_MASK_NOTE_LEN}`;
          },
          { signal },
        );

        // Image loading
        async function loadFile(file: Blob, fallbackName?: string): Promise<void> {
          const loadGen = ++imageLoadGen;
          try {
            showError("");
            cancelActiveAiDetect();
            const prepared = await prepareImageForUpload(file);
            if (signal.aborted || loadGen !== imageLoadGen) {
              URL.revokeObjectURL(prepared.previewUrl);
              return;
            }
            cancelActiveAiDetect();
            cancelDrag();
            if (uploadedImage) {
              URL.revokeObjectURL(uploadedImage.previewUrl);
            }
            if (acquiredExisting) {
              acquiredExisting.release();
              acquiredExisting = null;
            }
            uploadedImage = prepared;
            imageWidth = prepared.width;
            imageHeight = prepared.height;
            hasImage = true;
            stageHost.hidden = false;
            dropHint.hidden = true;
            btnReplaceImg.textContent = "Kép cseréje…";
            imgInfo.textContent = `${imageWidth} × ${imageHeight} px`;
            stage.setImage(prepared.previewUrl, imageWidth, imageHeight);
            if (!titleInput.value.trim() && fallbackName) {
              titleInput.value = fallbackName.replace(/\.[^.]+$/, "").slice(0, 200);
            }
            renderAll();

            // Auto-detect masks on paste/drop/upload for new empty occlusion cards when enabled
            const autoEnabled = aiSettings?.autoDetectOnPaste !== false;
            if (autoEnabled && cardMode === "occlusion" && !existingNote && !activeProposal && masks.length === 0) {
              void runAiDetect({ auto: true });
            }
          } catch (cause) {
            if (signal.aborted || loadGen !== imageLoadGen) return;
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }

        function handleIncomingFiles(rawFiles: FileList | readonly File[] | null | undefined): void {
          const classified = classifyDroppedFiles(rawFiles);
          if (classified.images.length === 0 && classified.pdfs.length === 0) {
            if (classified.errors.length > 0) {
              showError(classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n"));
            }
            return;
          }

          if (classified.pdfs.length > 0 && classified.images.length === 0) {
            const pdfFile = classified.pdfs[0]!;
            const extraErrors = [...classified.errors];
            if (classified.pdfs.length > 1) {
              extraErrors.push({
                fileName: "(PDF)",
                reason: `Egyszerre 1 PDF nyitható meg — ${classified.pdfs.length - 1} további PDF kihagyva.`,
              });
            }
            openPdfImportDialog({
              ctx,
              parentSignal: signal,
              decks,
              defaultDeckId: deckSelect.value !== "__create_new__" ? deckSelect.value : defaultDeckId,
              file: pdfFile,
              initialErrors: extraErrors,
              onSinglePageRendered: (blob, suggestedTitle) => {
                void loadFile(blob, suggestedTitle);
              },
              onImported: (freshState) => {
                onSaved(freshState, "");
                handle?.dispose();
              },
            });
            return;
          }

          if (classified.images.length === 1 && classified.pdfs.length === 0) {
            const single = classified.images[0]!;
            void loadFile(single, single.name).then(() => {
              if (classified.errors.length > 0 && !signal.aborted) {
                showError(classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n"));
              }
            });
            return;
          }

          const allErrors = [...classified.errors];
          for (const skippedPdf of classified.pdfs) {
            allErrors.push({
              fileName: skippedPdf.name,
              reason: "Vegyes kép+PDF dropnál a PDF-et külön húzd be az oldalválasztóhoz.",
            });
          }
          openBatchImageImportDialog({
            ctx,
            parentSignal: signal,
            decks,
            defaultDeckId: deckSelect.value !== "__create_new__" ? deckSelect.value : defaultDeckId,
            files: classified.images,
            validationErrors: allErrors,
            onImported: (freshState) => {
              onSaved(freshState, "");
              handle?.dispose();
            },
          });
        }

        fileInput.addEventListener(
          "change",
          () => {
            const files = fileInput.files ? Array.from(fileInput.files) : [];
            fileInput.value = "";
            if (files.length > 0) handleIncomingFiles(files);
          },
          { signal },
        );

        // Drag and drop on entire editor surface
        root.addEventListener(
          "dragover",
          (event) => {
            event.preventDefault();
            root.classList.add("is-dragover");
          },
          { signal },
        );
        root.addEventListener(
          "dragleave",
          () => {
            root.classList.remove("is-dragover");
          },
          { signal },
        );
        root.addEventListener(
          "drop",
          (event) => {
            event.preventDefault();
            root.classList.remove("is-dragover");
            handleIncomingFiles(event.dataTransfer?.files);
          },
          { signal },
        );

        // Ctrl+V paste image
        window.addEventListener(
          "paste",
          (event) => {
            if (signal.aborted) return;
            if (isEditableTarget(event.target)) return;
            const file = extractImageFileFromClipboard(event);
            if (file) {
              event.preventDefault();
              void loadFile(file, "Vágólap kép");
            }
          },
          { signal },
        );

        // SVG Pointer Interactions
        stage.svg.addEventListener(
          "pointerdown",
          (event) => {
            if (!hasImage || event.button !== 0 || tool === "pan" || cardMode === "recognition") return;
            const target = event.target as Element | null;
            const pt = stage.clientToNormalized(event.clientX, event.clientY);

            if (tool === "rect") {
              event.preventDefault();
              draftRect = { start: pt, current: pt };
              activePointerId = event.pointerId;
              stage.svg.setPointerCapture(event.pointerId);
              renderOverlay();
              return;
            }

            if (tool === "polygon") {
              event.preventDefault();
              // Close if clicking near first point and >= 3 points
              if (draftPolygon.length >= 3) {
                const first = draftPolygon[0]!;
                const dx = (pt.x - first.x) * imageWidth;
                const dy = (pt.y - first.y) * imageHeight;
                const thresh = Math.max(12, Math.min(imageWidth, imageHeight) * 0.02);
                if (Math.hypot(dx, dy) <= thresh) {
                  commitPolygon();
                  return;
                }
              }
              draftPolygon = [...draftPolygon, pt];
              renderOverlay();
              return;
            }

            if (tool === "select") {
              event.preventDefault();
              // Check resize handle
              const resizeHandle = target?.getAttribute("data-resize-handle") as ResizeHandle | null;
              const handleMaskId = target?.getAttribute("data-mask-id");
              if (resizeHandle && handleMaskId) {
                const m = masks.find((item) => item.id === handleMaskId);
                if (m?.kind === "rect") {
                  dragOp = { kind: "resize", maskId: m.id, handle: resizeHandle, origRect: { ...m }, moved: false };
                  activePointerId = event.pointerId;
                  stage.svg.setPointerCapture(event.pointerId);
                  return;
                }
              }

              // Check polygon vertex handle
              const vIdxStr = target?.getAttribute("data-vertex-index");
              if (vIdxStr !== null && vIdxStr !== undefined && handleMaskId) {
                const m = masks.find((item) => item.id === handleMaskId);
                const vIdx = Number(vIdxStr);
                if (m?.kind === "polygon" && Number.isInteger(vIdx)) {
                  dragOp = {
                    kind: "vertex",
                    maskId: m.id,
                    vertexIndex: vIdx,
                    origPoly: { ...m, points: m.points.map((p) => ({ ...p })) },
                    moved: false,
                  };
                  activePointerId = event.pointerId;
                  stage.svg.setPointerCapture(event.pointerId);
                  return;
                }
              }

              // Hit test top-most mask
              let hit: OcclusionMask | null = null;
              for (let i = masks.length - 1; i >= 0; i--) {
                if (pointInMask(pt, masks[i]!)) {
                  hit = masks[i]!;
                  break;
                }
              }

              if (hit) {
                if (event.shiftKey) {
                  if (selectedIds.has(hit.id)) selectedIds.delete(hit.id);
                  else selectedIds.add(hit.id);
                } else if (!selectedIds.has(hit.id)) {
                  selectedIds = new Set([hit.id]);
                }
                dragOp = { kind: "move", startPt: pt, originMasks: cloneMasks(masks), moved: false };
                activePointerId = event.pointerId;
                stage.svg.setPointerCapture(event.pointerId);
              } else {
                selectedIds.clear();
              }
              renderAll();
            }
          },
          { signal },
        );

        stage.svg.addEventListener(
          "pointermove",
          (event) => {
            if (!hasImage || cardMode === "recognition") return;
            const pt = stage.clientToNormalized(event.clientX, event.clientY);

            if (tool === "polygon" && draftPolygon.length > 0) {
              pointerHover = pt;
              renderOverlay();
              return;
            }

            if (draftRect) {
              draftRect = { ...draftRect, current: pt };
              renderOverlay();
              return;
            }

            if (!dragOp) return;

            if (dragOp.kind === "move") {
              const dx = pt.x - dragOp.startPt.x;
              const dy = pt.y - dragOp.startPt.y;
              if (!dragOp.moved && Math.hypot(dx, dy) > 0.001) {
                pushHistory();
                dragOp.moved = true;
              }
              if (!dragOp.moved) return;

              masks = dragOp.originMasks.map((orig) => {
                if (!selectedIds.has(orig.id)) return orig;
                if (orig.kind === "rect") {
                  const nx = Math.min(1 - orig.w, Math.max(0, orig.x + dx));
                  const ny = Math.min(1 - orig.h, Math.max(0, orig.y + dy));
                  return { ...orig, x: nx, y: ny };
                }
                let minX = 1;
                let maxX = 0;
                let minY = 1;
                let maxY = 0;
                for (const p of orig.points) {
                  if (p.x < minX) minX = p.x;
                  if (p.x > maxX) maxX = p.x;
                  if (p.y < minY) minY = p.y;
                  if (p.y > maxY) maxY = p.y;
                }
                const cdx = Math.min(1 - maxX, Math.max(-minX, dx));
                const cdy = Math.min(1 - maxY, Math.max(-minY, dy));
                return { ...orig, points: orig.points.map((p) => ({ x: p.x + cdx, y: p.y + cdy })) };
              });
              renderAll();
              return;
            }

            if (dragOp.kind === "resize") {
              if (!dragOp.moved) {
                pushHistory();
                dragOp.moved = true;
              }
              const r = dragOp.origRect;
              let x1 = r.x;
              let y1 = r.y;
              let x2 = r.x + r.w;
              let y2 = r.y + r.h;
              const h = dragOp.handle;
              if (h.includes("w")) x1 = Math.min(x2 - MIN_RECT_DIM, clamp01(pt.x));
              if (h.includes("e")) x2 = Math.max(x1 + MIN_RECT_DIM, clamp01(pt.x));
              if (h.includes("n")) y1 = Math.min(y2 - MIN_RECT_DIM, clamp01(pt.y));
              if (h.includes("s")) y2 = Math.max(y1 + MIN_RECT_DIM, clamp01(pt.y));

              const targetMaskId = dragOp.maskId;
              masks = masks.map((m) =>
                m.id === targetMaskId && m.kind === "rect"
                  ? { ...m, x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
                  : m,
              );
              renderAll();
              return;
            }

            if (dragOp.kind === "vertex") {
              if (!dragOp.moved) {
                pushHistory();
                dragOp.moved = true;
              }
              const targetMaskId = dragOp.maskId;
              const vIdx = dragOp.vertexIndex;
              masks = masks.map((m) => {
                if (m.id !== targetMaskId || m.kind !== "polygon") return m;
                const nextPts = m.points.map((p, i) => (i === vIdx ? { x: clamp01(pt.x), y: clamp01(pt.y) } : p));
                return { ...m, points: nextPts };
              });
              renderAll();
            }
          },
          { signal },
        );

        const finishPointer = (event: PointerEvent) => {
          if (draftRect) {
            const x = clamp01(Math.min(draftRect.start.x, draftRect.current.x));
            const y = clamp01(Math.min(draftRect.start.y, draftRect.current.y));
            const w = Math.min(1 - x, Math.abs(draftRect.current.x - draftRect.start.x));
            const h = Math.min(1 - y, Math.abs(draftRect.current.y - draftRect.start.y));
            draftRect = null;
            if (w >= MIN_RECT_DIM && h >= MIN_RECT_DIM) {
              pushHistory();
              const id = `m-${crypto.randomUUID().slice(0, 8)}`;
              const rect: RectMask = { id, kind: "rect", x, y, w, h, groupId: null, order: nextOrder() };
              masks = [...masks, rect];
              selectedIds = new Set([id]);
              showError("");
            }
            if (stage.svg.hasPointerCapture?.(event.pointerId)) {
              stage.svg.releasePointerCapture(event.pointerId);
            }
            activePointerId = null;
            renderAll();
            return;
          }
          if (dragOp) {
            dragOp = null;
            if (stage.svg.hasPointerCapture?.(event.pointerId)) {
              stage.svg.releasePointerCapture(event.pointerId);
            }
            activePointerId = null;
          }
        };

        stage.svg.addEventListener("pointerup", finishPointer, { signal });
        stage.svg.addEventListener("pointercancel", finishPointer, { signal });
        stage.svg.addEventListener(
          "dblclick",
          (event) => {
            if (tool === "polygon" && draftPolygon.length >= 3) {
              event.preventDefault();
              commitPolygon();
            }
          },
          { signal },
        );

        // CAPTURE-PHASE Esc & Editor keyboard shortcuts!
        // Registered in capture phase on container so internal Esc ALWAYS intercepts
        // before host InteractionLayersProvider document bubble listener.
        const handleKeyDownCapture = (event: KeyboardEvent) => {
          if (signal.aborted) return;

          if (event.key === "Escape") {
            if (draftPolygon.length > 0) {
              event.preventDefault();
              event.stopPropagation();
              draftPolygon = [];
              pointerHover = null;
              renderAll();
              return;
            }
            if (draftRect || dragOp) {
              event.preventDefault();
              event.stopPropagation();
              cancelDrag();
              renderAll();
              return;
            }
            if (selectedIds.size > 0 && !isEditableTarget(event.target)) {
              event.preventDefault();
              event.stopPropagation();
              cancelDrag();
              selectedIds.clear();
              renderAll();
              return;
            }
            // Otherwise let host close surface cleanly!
            return;
          }

          if (isEditableTarget(event.target) || cardMode === "recognition") return;

          const mod = event.ctrlKey || event.metaKey;
          if (mod && event.key.toLowerCase() === "z") {
            event.preventDefault();
            if (event.shiftKey) redo();
            else undo();
            return;
          }
          if (mod && event.key.toLowerCase() === "y") {
            event.preventDefault();
            redo();
            return;
          }

          if (mod || event.altKey) return;

          const key = event.key.toLowerCase();
          if (key === "v") {
            event.preventDefault();
            setTool("select");
          } else if (key === "r") {
            event.preventDefault();
            setTool("rect");
          } else if (key === "p") {
            event.preventDefault();
            setTool("polygon");
          } else if (key === "h") {
            event.preventDefault();
            setTool("pan");
          } else if (key === "g") {
            event.preventDefault();
            groupSelected();
          } else if (key === "u") {
            event.preventDefault();
            ungroupSelected();
          } else if (key === "enter" && tool === "polygon" && draftPolygon.length >= 3) {
            event.preventDefault();
            commitPolygon();
          } else if (event.key === "Delete" || event.key === "Backspace") {
            if (selectedIds.size > 0) {
              event.preventDefault();
              deleteSelected();
            }
          }
        };

        container.addEventListener("keydown", handleKeyDownCapture, { capture: true, signal });

        // Save handler
        btnSave.addEventListener(
          "click",
          async () => {
            if (saving || signal.aborted) return;
            try {
              showError("");
              if (!hasImage) throw new Error("Előbb válassz ki egy képet.");
              let deckId = deckSelect.value;
              if (!deckId) throw new Error("Válassz egy paklit.");
              const meta = validateNoteMetadata(titleInput.value, imageWidth, imageHeight);
              const validMasks = cardMode === "recognition" ? [] : validateMasks(masks, "occlusion");
              const validRec =
                cardMode === "recognition"
                  ? validateRecognitionContent(recognitionFields, cardNoteText)
                  : null;
              const validNote =
                cardMode === "recognition"
                  ? validRec
                  : validateRecognitionContent(undefined, cardNoteText, { allowEmpty: true });

              saving = true;
              updateControls();

              if (deckId === "__create_new__") {
                const name = newDeckNameInput?.value.trim() || activeProposal?.suggestedDeckName || "Általános";
                const createdDeckState = await ctx.call<StateSnapshot>("create-deck", { name });
                if (signal.aborted) return;
                const created = createdDeckState.decks[createdDeckState.decks.length - 1];
                if (!created) throw new Error("A pakli létrehozása sikertelen.");
                deckId = created.id;
                const createdOpt = el("option", undefined, created.name);
                createdOpt.value = created.id;
                deckSelect.replaceChildren(createdOpt);
                deckSelect.value = created.id;
                if (newDeckNameInput) {
                  newDeckNameInput.hidden = true;
                }
              }

              const payload: SaveNoteInput = {
                ...(existingNote ? { id: existingNote.id } : {}),
                ...(activeProposal ? { proposalId: activeProposal.id } : {}),
                deckId,
                title: meta.title,
                mode: modeSelect.value as OcclusionMode,
                cardMode,
                masks: validMasks,
                ...(validRec
                  ? {
                      recognitionFields: validRec.recognitionFields,
                      ...(validRec.note !== undefined ? { note: validRec.note } : {}),
                    }
                  : {
                      note: validNote?.note ?? "",
                    }),
                ...(uploadedImage
                  ? {
                      image: {
                        base64: uploadedImage.base64,
                        width: uploadedImage.width,
                        height: uploadedImage.height,
                      },
                    }
                  : {}),
              };

              const result = await ctx.call<SaveNoteResult>("save-note", payload);
              if (signal.aborted) return;
              onSaved(result.state, result.noteId);
              handle?.dispose();
            } catch (cause) {
              showError(cause instanceof Error ? cause.message : String(cause));
            } finally {
              saving = false;
              if (!signal.aborted) updateControls();
            }
          },
          { signal },
        );

        // Async load of existing note or proposal image AFTER openSurface mounted synchronously
        const initialImageOwner = existingNote ?? activeProposal;
        if (initialImageOwner) {
          const loadGen = ++imageLoadGen;
          void imageCache
            .acquireImageUrl(initialImageOwner.imageId)
            .then((acquired) => {
              if (signal.aborted || loadGen !== imageLoadGen) {
                acquired.release();
                return;
              }
              if (acquiredExisting) {
                acquiredExisting.release();
              }
              acquiredExisting = acquired;
              stage.setImage(acquired.url, initialImageOwner.imageWidth, initialImageOwner.imageHeight);
              renderAll();
            })
            .catch((cause) => {
              if (signal.aborted || loadGen !== imageLoadGen) return;
              showError(cause instanceof Error ? cause.message : String(cause));
            });
        } else if (initialFile) {
          void loadFile(initialFile, initialFile.name);
        }

        if (cardMode === "recognition") {
          stage.setPanToolActive(true);
        }
        renderAll();

        return () => {
          imageLoadGen += 1;
          cancelDrag();
          recFieldsRenderScope?.abort();
          cancelActiveAiDetect();
          aiDetectBtnHandle.dispose();
          scope.abort();
          if (acquiredExisting) {
            acquiredExisting.release();
            acquiredExisting = null;
          }
          if (uploadedImage) {
            URL.revokeObjectURL(uploadedImage.previewUrl);
            uploadedImage = null;
          }
          stage.clearImage();
          root.remove();
        };
      },
    },
    { signal: parentSignal },
  );

  return handle;
}
