import type { PluginFrontendContext, PluginSurfaceProps, PluginWidgetHandle } from "learnharness-plugin-api";
import { getMaskTargetKey, getMaskVisibility, getReviewHeaderTitle } from "./geometry.ts";
import type { AcquiredImageUrl, ImageUrlCache } from "./image-client.ts";
import { computeDueTimerDelayMs, formatIntervalHu } from "./scheduler.ts";
import { SvgStage } from "./svg-stage.ts";
import type {
  NextReviewResult,
  OcclusionCard,
  OcclusionNote,
  PracticeQueueItem,
  PracticeQueueResult,
  RateCardResult,
  Rating,
  ReviewTicketPayload,
  StateSnapshot,
} from "./types.ts";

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

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

const RATINGS: ReadonlyArray<{ value: Rating; label: string; key: string; cls: string }> = [
  { value: 1, label: "Újra", key: "1", cls: "io-rate-again" },
  { value: 2, label: "Nehéz", key: "2", cls: "io-rate-hard" },
  { value: 3, label: "Jó", key: "3", cls: "io-rate-good" },
  { value: 4, label: "Könnyű", key: "4", cls: "io-rate-easy" },
];

const STALE_TICKET_RE =
  /expired|changed elsewhere|no longer|not due|selection changed|new-proposition limit|Elavult ismétlési jegy|Érvénytelen vagy lejárt|nem ehhez a kártyához|már nem létezik|új kártya limitet|még nem esedékes/i;

const RICH_TEXT_RE = /[$`*_\\]|\\\[|\\\(/;

export const STALE_TICKET_NOTICE = "A kártya másik lapon frissült — következő kártya betöltve.";

function isStaleTicketError(cause: unknown): boolean {
  const msg = cause instanceof Error ? cause.message : String(cause);
  return STALE_TICKET_RE.test(msg);
}

type ReviewPhase =
  | { kind: "loading-next" }
  | {
      kind: "loading-image";
      itemGen: number;
      card: OcclusionCard;
      note: OcclusionNote;
      counterText: string;
      ticket: ReviewTicketPayload | null;
    }
  | {
      kind: "front";
      itemGen: number;
      card: OcclusionCard;
      note: OcclusionNote;
      counterText: string;
      ticket: ReviewTicketPayload | null;
    }
  | {
      kind: "revealed";
      itemGen: number;
      card: OcclusionCard;
      note: OcclusionNote;
      counterText: string;
      ticket: ReviewTicketPayload | null;
    }
  | {
      kind: "rating";
      itemGen: number;
      card: OcclusionCard;
      note: OcclusionNote;
      counterText: string;
      ticket: ReviewTicketPayload;
    }
  | {
      kind: "empty";
      heading: string;
      detail: string;
      nextDueAt: number | null;
    }
  | {
      kind: "error";
      message: string;
      retry: () => void;
      skip?: () => void;
    };

export interface OpenReviewOptions {
  ctx: PluginFrontendContext;
  parentSignal: AbortSignal;
  imageCache: ImageUrlCache;
  mode: "fsrs" | "practice";
  deckId?: string;
  noteId?: string;
  title?: string;
  onStateChanged: (state: StateSnapshot) => void;
}

export function openReviewSurface(options: OpenReviewOptions): PluginWidgetHandle<PluginSurfaceProps> {
  const { ctx, parentSignal, imageCache, mode, deckId, noteId, title, onStateChanged } = options;
  const isPractice = mode === "practice";

  // Synchronous openSurface BEFORE any await!
  const handle = ctx.ui.openSurface(
    {
      title: title ?? (isPractice ? "Képkitakarás — Gyakorló mód" : "Képkitakarás — Ismétlés"),
      background: "opaque",
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;

        const root = el("div", `io-root io-surface io-review-surface${isPractice ? " io-practice-mode" : ""}`);
        root.tabIndex = -1;
        root.setAttribute("data-plugin-initial-focus", "");

        // Header with padding-right: 48px for host X button
        const header = el("header", "io-surface-header");
        const titleEl = el("h2", "io-surface-title", isPractice ? "Gyakorló mód" : "FSRS-6 Ismétlés");
        const counterEl = el("span", "io-muted io-review-counter", "Betöltés…");
        const controls = el("div", "io-toolbar-group");

        const btnToggleMasks = el("button", "io-btn io-btn-sm", "Maszkok ki/be (T)");
        btnToggleMasks.type = "button";
        const btnZoomOut = el("button", "io-btn io-btn-sm", "−");
        btnZoomOut.type = "button";
        const zoomLabel = el("span", "io-zoom-label", "100%");
        const btnZoomIn = el("button", "io-btn io-btn-sm", "+");
        btnZoomIn.type = "button";
        const btnFit = el("button", "io-btn io-btn-sm", "Igazítás");
        btnFit.type = "button";

        controls.append(btnToggleMasks, btnZoomOut, zoomLabel, btnZoomIn, btnFit);
        header.append(titleEl, counterEl, controls);

        const practiceBanner = isPractice
          ? el("p", "io-practice-banner", "Gyakorló mód: az itt látott kártyák nem módosítják az FSRS-6 ütemezést.")
          : null;

        const stageWrap = el("div", "io-review-stage-wrap");
        const emptyBox = el("div", "io-review-empty");
        emptyBox.hidden = true;

        const stage = new SvgStage({
          container: stageWrap,
          signal,
          interactivePan: true,
          onTransformChange: (t) => {
            zoomLabel.textContent = `${Math.round(t.zoom * 100)}%`;
          },
        });
        stage.setPanToolActive(true);

        btnZoomOut.addEventListener("click", () => stage.zoomBy(1 / 1.25), { signal });
        btnZoomIn.addEventListener("click", () => stage.zoomBy(1.25), { signal });
        btnFit.addEventListener("click", () => stage.fitToView(), { signal });

        const noteCallout = el("div", "io-review-note-callout");
        noteCallout.hidden = true;

        const footer = el("footer", "io-review-footer");
        const actionRow = el("div", "io-review-actions");
        const noticeBox = el("p", "io-status io-review-notice");
        noticeBox.setAttribute("role", "status");
        noticeBox.hidden = true;
        const errorBox = el("p", "io-error");
        errorBox.setAttribute("role", "alert");
        footer.append(noteCallout, actionRow, noticeBox, errorBox);

        root.append(header);
        if (practiceBanner) root.append(practiceBanner);
        root.append(stageWrap, emptyBox, footer);
        container.append(root);

        // Explicit review lifecycle state machine
        let phase: ReviewPhase = { kind: "loading-next" };
        let itemGen = 0;
        let practiceItems: PracticeQueueItem[] = [];
        let practiceIndex = 0;
        let currentImage: AcquiredImageUrl | null = null;
        let actionsRenderScope: AbortController | null = null;
        let noteRenderScope: AbortController | null = null;
        const noteMdHandles: Array<{ dispose(): void }> = [];
        let toggleAllHidden = false;
        let pendingRequestIds = new Map<Rating, string>();
        let dueTimer: number | null = null;
        let lastScheduledDueAt: number | null = null;
        let staleDueRetries = 0;
        let pollErrorRetries = 0;

        function clearDueTimer(): void {
          if (dueTimer !== null) {
            window.clearTimeout(dueTimer);
            dueTimer = null;
          }
        }

        function releaseCurrentImage(): void {
          if (currentImage) {
            currentImage.release();
            currentImage = null;
          }
        }

        function showError(msg: string): void {
          if (!signal.aborted) errorBox.textContent = msg;
        }

        function showNotice(msg: string): void {
          if (!signal.aborted) {
            noticeBox.textContent = msg;
            noticeBox.hidden = msg.length === 0;
          }
        }

        function disposeNoteWidgets(): void {
          while (noteMdHandles.length > 0) {
            const h = noteMdHandles.pop();
            try {
              h?.dispose();
            } catch {
              // Ignore cleanup errors.
            }
          }
          if (noteRenderScope) {
            noteRenderScope.abort();
            noteRenderScope = null;
          }
        }

        signal.addEventListener("abort", disposeNoteWidgets, { once: true });

        function renderRichNote(target: HTMLElement, text: string, scopeSignal: AbortSignal): void {
          if (text && typeof ctx.ui?.mountMarkdown === "function" && RICH_TEXT_RE.test(text)) {
            try {
              const mdHandle = ctx.ui.mountMarkdown(target, { text }, { signal: scopeSignal });
              if (mdHandle && typeof mdHandle.dispose === "function") {
                noteMdHandles.push(mdHandle);
              }
              return;
            } catch {
              // Fall back cleanly to plain text if markdown mount fails.
            }
          }
          target.textContent = text;
        }

        function createCalloutNoteEl(text: string, scopeSignal: AbortSignal): HTMLElement {
          const node = el("div", "io-callout-note");
          renderRichNote(node, text, scopeSignal);
          return node;
        }

        function renderNoteCallout(): void {
          disposeNoteWidgets();
          noteCallout.replaceChildren();
          if (phase.kind !== "front" && phase.kind !== "revealed" && phase.kind !== "rating") {
            noteCallout.hidden = true;
            return;
          }
          const currentNote = phase.note;
          const currentCard = phase.card;
          const isRevealed = phase.kind === "revealed" || phase.kind === "rating";

          if (currentNote.cardMode === "recognition") {
            const filledFields = (currentNote.recognitionFields ?? []).filter(
              (f) => f.value.trim().length > 0,
            );
            if (!isRevealed) {
              const promptWrap = el("div", "io-rec-prompt-box");
              promptWrap.append(
                el(
                  "p",
                  "io-rec-prompt-text",
                  "Azonosítsd a képen látható struktúrákat és főbb jellemzőket!",
                ),
              );
              const cueLabels = filledFields
                .map((f) => f.label.trim())
                .filter((lbl) => lbl.length > 0);
              if (cueLabels.length > 0) {
                const cueRow = el("div", "io-rec-cue-row");
                for (const lbl of cueLabels) {
                  cueRow.append(el("span", "io-rec-cue", lbl));
                }
                promptWrap.append(cueRow);
              }
              noteCallout.append(promptWrap);
              noteCallout.hidden = false;
              return;
            }

            noteRenderScope = lifetime(signal);
            const noteSignal = noteRenderScope.signal;

            const list = el("div", "io-rec-answer-list");
            for (const field of filledFields) {
              const row = el("div", "io-rec-answer-row");
              if (field.label.trim()) {
                row.append(el("strong", "io-callout-label", field.label.trim()));
              }
              row.append(createCalloutNoteEl(field.value.trim(), noteSignal));
              list.append(row);
            }
            const noteText = currentNote.note?.trim();
            if (noteText) {
              const noteRow = el("div", "io-rec-answer-row");
              noteRow.append(
                el("strong", "io-callout-label", "Jegyzet"),
                createCalloutNoteEl(noteText, noteSignal),
              );
              list.append(noteRow);
            }
            if (list.childElementCount === 0) {
              disposeNoteWidgets();
              noteCallout.hidden = true;
              return;
            }
            noteCallout.append(list);
            noteCallout.hidden = false;
            return;
          }

          if (!isRevealed) {
            noteCallout.hidden = true;
            return;
          }
          const matching = currentNote.masks.filter(
            (m) => getMaskTargetKey(m) === currentCard.targetKey && (m.label || m.note),
          );
          const sharedNote = currentNote.note?.trim();
          if (matching.length === 0 && !sharedNote) {
            noteCallout.hidden = true;
            return;
          }
          noteRenderScope = lifetime(signal);
          const noteSignal = noteRenderScope.signal;
          for (const m of matching) {
            if (m.label) noteCallout.append(el("strong", "io-callout-label", m.label));
            if (m.note) noteCallout.append(createCalloutNoteEl(m.note, noteSignal));
          }
          if (sharedNote) {
            const noteRow = el("div", "io-rec-answer-row");
            noteRow.append(
              el("strong", "io-callout-label", "Jegyzet"),
              createCalloutNoteEl(sharedNote, noteSignal),
            );
            noteCallout.append(noteRow);
          }
          noteCallout.hidden = false;
        }

        function renderStageMasks(): void {
          if (phase.kind !== "front" && phase.kind !== "revealed" && phase.kind !== "rating") return;
          const currentNote = phase.note;
          const currentCard = phase.card;
          const isRevealed = phase.kind === "revealed" || phase.kind === "rating";
          if (currentNote.cardMode === "recognition") {
            btnToggleMasks.hidden = true;
            stage.renderMasks([], () => ({}));
            renderNoteCallout();
            return;
          }
          btnToggleMasks.hidden = false;
          stage.renderMasks(currentNote.masks, (m) => ({
            visualState: getMaskVisibility(
              m,
              currentCard.targetKey,
              currentNote.mode,
              isRevealed,
              toggleAllHidden,
            ),
          }));
          btnToggleMasks.classList.toggle("is-active", toggleAllHidden);
          renderNoteCallout();
        }

        function renderActions(emptyRetry?: () => void): void {
          actionsRenderScope?.abort();
          actionsRenderScope = lifetime(signal);
          const actionSignal = actionsRenderScope.signal;
          actionRow.replaceChildren();

          if (phase.kind === "loading-next" || phase.kind === "loading-image") {
            const btnLoading = el(
              "button",
              "io-btn io-btn-primary io-btn-lg",
              phase.kind === "loading-image" ? "Kép betöltése…" : "Betöltés…",
            );
            btnLoading.type = "button";
            btnLoading.disabled = true;
            actionRow.append(btnLoading);
            return;
          }

          if (phase.kind === "empty") {
            if (emptyRetry) {
              const btnRetry = el("button", "io-btn io-btn-primary io-btn-lg", "Újrapróbálás");
              btnRetry.type = "button";
              btnRetry.addEventListener("click", () => emptyRetry(), { signal: actionSignal });
              actionRow.append(btnRetry);
            }
            return;
          }

          if (phase.kind === "error") {
            const retryFn = phase.retry;
            const skipFn = phase.skip;
            const btnRetry = el("button", "io-btn io-btn-primary io-btn-lg", "Újrapróbálás");
            btnRetry.type = "button";
            btnRetry.addEventListener("click", () => retryFn(), { signal: actionSignal });
            actionRow.append(btnRetry);
            if (skipFn) {
              const btnSkip = el("button", "io-btn io-btn-lg", "Következő kártya");
              btnSkip.type = "button";
              btnSkip.addEventListener("click", () => skipFn(), { signal: actionSignal });
              actionRow.append(btnSkip);
            }
            return;
          }

          if (phase.kind === "front") {
            const btnReveal = el("button", "io-btn io-btn-primary io-btn-lg", "Válasz felfedése (Space)");
            btnReveal.type = "button";
            btnReveal.disabled = false;
            btnReveal.addEventListener("click", () => revealAnswer(), { signal: actionSignal });
            actionRow.append(btnReveal);
            return;
          }

          // phase.kind === "revealed" | "rating"
          if (isPractice) {
            const isLast = practiceIndex >= practiceItems.length - 1;
            const btnNext = el(
              "button",
              "io-btn io-btn-primary io-btn-lg",
              isLast ? "Gyakorlás befejezése (Space)" : "Következő kártya (Space)",
            );
            btnNext.type = "button";
            btnNext.disabled = phase.kind !== "revealed";
            btnNext.addEventListener("click", () => advancePractice(), { signal: actionSignal });
            actionRow.append(btnNext);
            return;
          }

          const ticket = phase.ticket;
          if (!ticket) return;
          const isRating = phase.kind === "rating";
          for (const r of RATINGS) {
            const wrap = el("div", "io-rating-col");
            const btn = el("button", `io-btn io-rate-btn ${r.cls}`);
            btn.type = "button";
            btn.disabled = isRating;
            btn.append(
              el("span", "io-rate-label", r.label),
              el("span", "io-rate-interval", formatIntervalHu(ticket.intervals[r.value])),
            );
            btn.addEventListener("click", () => void submitRating(r.value), { signal: actionSignal });
            wrap.append(btn, el("span", "io-shortcut-hint", r.key));
            actionRow.append(wrap);
          }
        }

        function revealAnswer(): void {
          if (signal.aborted || phase.kind !== "front") return;
          phase = { ...phase, kind: "revealed" };
          titleEl.textContent = getReviewHeaderTitle(phase.note, true);
          renderStageMasks();
          renderActions();
        }

        function showErrorState(message: string, retry: () => void, skip?: () => void): void {
          clearDueTimer();
          releaseCurrentImage();
          stage.clearImage();
          stageWrap.hidden = true;
          emptyBox.hidden = true;
          noteCallout.hidden = true;
          btnToggleMasks.disabled = true;
          phase = { kind: "error", message, retry, ...(skip ? { skip } : {}) };
          showError(message);
          renderActions();
        }

        async function showItem(
          card: OcclusionCard,
          note: OcclusionNote,
          counterText: string,
          ticket: ReviewTicketPayload | null,
          myGen: number,
          opts?: { preserveNotice?: boolean },
        ): Promise<void> {
          clearDueTimer();
          releaseCurrentImage();
          stage.clearImage();
          toggleAllHidden = false;
          pendingRequestIds.clear();
          showError("");
          if (!opts?.preserveNotice) {
            showNotice("");
          }

          phase = {
            kind: "loading-image",
            itemGen: myGen,
            card,
            note,
            counterText,
            ticket,
          };

          titleEl.textContent = getReviewHeaderTitle(note, false);
          counterEl.textContent = counterText;
          emptyBox.hidden = true;
          stageWrap.hidden = false;
          noteCallout.hidden = true;
          btnToggleMasks.hidden = note.cardMode === "recognition";
          btnToggleMasks.disabled = true;
          renderActions();

          try {
            const acquired = await imageCache.acquireImageUrl(note.imageId);
            if (signal.aborted || myGen !== itemGen || phase.kind !== "loading-image") {
              acquired.release();
              return;
            }
            currentImage = acquired;
            phase = {
              kind: "front",
              itemGen: myGen,
              card,
              note,
              counterText,
              ticket,
            };
            btnToggleMasks.disabled = false;
            stage.setImage(acquired.url, note.imageWidth, note.imageHeight);
            renderStageMasks();
            renderActions();
          } catch (cause) {
            if (signal.aborted || myGen !== itemGen) return;
            const msg = cause instanceof Error ? cause.message : String(cause);
            if (isPractice) {
              const hasMore = practiceIndex < practiceItems.length - 1;
              showErrorState(
                msg,
                () => {
                  const retryGen = ++itemGen;
                  void showItem(card, note, counterText, null, retryGen);
                },
                hasMore ? () => advancePracticeFromIndex() : undefined,
              );
            } else {
              showErrorState(msg, () => void loadNextFsrs());
            }
          }
        }

        function showEmpty(
          heading: string,
          detail: string,
          nextDueAt: number | null = null,
          emptyRetry?: () => void,
        ): void {
          clearDueTimer();
          releaseCurrentImage();
          stage.clearImage();
          phase = { kind: "empty", heading, detail, nextDueAt };
          stageWrap.hidden = true;
          noteCallout.hidden = true;
          btnToggleMasks.disabled = true;
          emptyBox.replaceChildren(
            el("h3", "io-empty-title", heading),
            el("p", "io-muted", detail),
          );
          emptyBox.hidden = false;
          titleEl.textContent = isPractice ? "Gyakorlás" : "Ismétlés";
          counterEl.textContent = "";
          renderActions(emptyRetry);
        }

        function scheduleDuePoll(delayMs: number): void {
          clearDueTimer();
          if (signal.aborted) return;
          dueTimer = window.setTimeout(() => {
            dueTimer = null;
            if (signal.aborted || phase.kind !== "empty") return;
            if (lastScheduledDueAt !== null && Date.now() >= lastScheduledDueAt) {
              staleDueRetries += 1;
            }
            void loadNextFsrs({ fromDueTimer: true });
          }, delayMs);
        }

        async function loadNextFsrs(opts?: {
          preserveNotice?: boolean;
          fromDueTimer?: boolean;
        }): Promise<void> {
          if (signal.aborted) return;
          const myGen = ++itemGen;
          clearDueTimer();
          const prevEmpty = opts?.fromDueTimer && phase.kind === "empty" ? phase : null;
          if (!opts?.preserveNotice) {
            showNotice("");
          }
          showError("");
          phase = { kind: "loading-next" };
          if (!prevEmpty) {
            releaseCurrentImage();
            stage.clearImage();
            noteCallout.hidden = true;
            btnToggleMasks.disabled = true;
            renderActions();
          }

          try {
            const res = await ctx.call<NextReviewResult>("next-review", { deckId, noteId });
            if (signal.aborted || myGen !== itemGen) return;
            pollErrorRetries = 0;
            if (!res.item) {
              const detail = res.nextDueAt
                ? `Következő esedékes kártya: ${formatIntervalHu(Math.max(0, res.nextDueAt - Date.now()))} múlva.`
                : "Nincs több esedékes kártya ebben a nézetben.";
              showEmpty("Mára minden esedékes kártyával végeztél!", detail, res.nextDueAt ?? null);
              if (res.nextDueAt) {
                if (res.nextDueAt !== lastScheduledDueAt) {
                  staleDueRetries = 0;
                  lastScheduledDueAt = res.nextDueAt;
                }
                const delay = computeDueTimerDelayMs(res.nextDueAt, Date.now(), {
                  staleRetries: staleDueRetries,
                });
                if (delay !== null && !signal.aborted) {
                  scheduleDuePoll(delay);
                }
              } else {
                lastScheduledDueAt = null;
                staleDueRetries = 0;
              }
              return;
            }
            lastScheduledDueAt = null;
            staleDueRetries = 0;
            await showItem(
              res.item.card,
              res.item.note,
              `Hátralévő: ${res.remainingDue}`,
              res.item,
              myGen,
              { preserveNotice: opts?.preserveNotice },
            );
          } catch (cause) {
            if (signal.aborted || myGen !== itemGen) return;
            const msg = cause instanceof Error ? cause.message : String(cause);
            if (prevEmpty) {
              pollErrorRetries += 1;
              showEmpty(prevEmpty.heading, prevEmpty.detail, prevEmpty.nextDueAt, () => {
                pollErrorRetries = 0;
                void loadNextFsrs();
              });
              showError(msg);
              const backoffDelay = Math.min(60_000, 1_000 * 2 ** Math.min(pollErrorRetries - 1, 6));
              scheduleDuePoll(backoffDelay);
              return;
            }
            showErrorState(msg, () => void loadNextFsrs());
          }
        }

        async function submitRating(rating: Rating): Promise<void> {
          if (signal.aborted || phase.kind !== "revealed" || !phase.ticket) return;
          const { itemGen: myGen, card, note, counterText, ticket } = phase;
          phase = { kind: "rating", itemGen: myGen, card, note, counterText, ticket };
          showNotice("");
          showError("");
          renderActions();

          let reqId = pendingRequestIds.get(rating);
          if (!reqId) {
            reqId = crypto.randomUUID();
            pendingRequestIds.set(rating, reqId);
          }
          try {
            const res = await ctx.call<RateCardResult>("rate-card", {
              cardId: card.id,
              rating,
              requestId: reqId,
              ticketId: ticket.ticketId,
            });
            if (signal.aborted || myGen !== itemGen || phase.kind !== "rating") return;
            onStateChanged(res.state);
            await loadNextFsrs();
          } catch (cause) {
            if (signal.aborted || myGen !== itemGen || phase.kind !== "rating") return;
            if (isStaleTicketError(cause)) {
              showError("");
              showNotice(STALE_TICKET_NOTICE);
              await loadNextFsrs({ preserveNotice: true });
              return;
            }
            phase = { kind: "revealed", itemGen: myGen, card, note, counterText, ticket };
            showError(cause instanceof Error ? cause.message : String(cause));
            renderActions();
          }
        }

        async function loadPractice(): Promise<void> {
          if (signal.aborted) return;
          const myGen = ++itemGen;
          phase = { kind: "loading-next" };
          showNotice("");
          showError("");
          btnToggleMasks.disabled = true;
          renderActions();
          try {
            const res = await ctx.call<PracticeQueueResult>("get-practice-queue", { deckId, noteId });
            if (signal.aborted || myGen !== itemGen) return;
            practiceItems = res.items;
            practiceIndex = 0;
            if (practiceItems.length === 0) {
              showEmpty("Nincs gyakorolható kártya", "Hozz létre legalább egy képkitakarás kártyát a gyakorláshoz.", null);
              return;
            }
            const first = practiceItems[0]!;
            await showItem(first.card, first.note, `1 / ${practiceItems.length}`, null, myGen);
          } catch (cause) {
            if (signal.aborted || myGen !== itemGen) return;
            const msg = cause instanceof Error ? cause.message : String(cause);
            showErrorState(msg, () => void loadPractice());
          }
        }

        function advancePracticeFromIndex(): void {
          if (signal.aborted || !isPractice) return;
          practiceIndex += 1;
          const next = practiceItems[practiceIndex];
          if (!next) {
            showEmpty("Gyakorlás kész!", `Mind a(z) ${practiceItems.length} kártyát átnézted.`, null);
            return;
          }
          const myGen = ++itemGen;
          void showItem(next.card, next.note, `${practiceIndex + 1} / ${practiceItems.length}`, null, myGen);
        }

        function advancePractice(): void {
          if (signal.aborted || !isPractice || phase.kind !== "revealed") return;
          advancePracticeFromIndex();
        }

        btnToggleMasks.addEventListener(
          "click",
          () => {
            if (phase.kind !== "front" && phase.kind !== "revealed") return;
            if (phase.note.cardMode === "recognition") return;
            toggleAllHidden = !toggleAllHidden;
            renderStageMasks();
          },
          { signal },
        );

        // Keyboard shortcuts: Space, 1-4, T (Esc intentionally untouched -> host closes surface)
        window.addEventListener(
          "keydown",
          (event) => {
            if (signal.aborted || isEditableTarget(event.target)) return;
            if (event.ctrlKey || event.metaKey || event.altKey) return;

            if (event.code === "Space") {
              if (phase.kind === "front") {
                event.preventDefault();
                revealAnswer();
              } else if (isPractice && phase.kind === "revealed") {
                event.preventDefault();
                advancePractice();
              }
              return;
            }

            if (
              event.key.toLowerCase() === "t" &&
              (phase.kind === "front" || phase.kind === "revealed") &&
              phase.note.cardMode !== "recognition"
            ) {
              event.preventDefault();
              toggleAllHidden = !toggleAllHidden;
              renderStageMasks();
              return;
            }

            if (!isPractice && phase.kind === "revealed" && phase.ticket) {
              if (event.key === "1" || event.key === "2" || event.key === "3" || event.key === "4") {
                event.preventDefault();
                void submitRating(Number(event.key) as Rating);
              }
            }
          },
          { signal },
        );

        if (!isPractice) {
          document.addEventListener(
            "visibilitychange",
            () => {
              if (
                signal.aborted ||
                document.hidden ||
                phase.kind !== "empty" ||
                lastScheduledDueAt === null ||
                Date.now() < lastScheduledDueAt
              ) {
                return;
              }
              staleDueRetries = 0;
              pollErrorRetries = 0;
              void loadNextFsrs({ fromDueTimer: true });
            },
            { signal },
          );
        }

        if (isPractice) {
          void loadPractice();
        } else {
          void loadNextFsrs();
        }

        return () => {
          itemGen += 1;
          clearDueTimer();
          disposeNoteWidgets();
          actionsRenderScope?.abort();
          scope.abort();
          releaseCurrentImage();
          stage.clearImage();
          root.remove();
        };
      },
    },
    { signal: parentSignal },
  );

  return handle;
}
