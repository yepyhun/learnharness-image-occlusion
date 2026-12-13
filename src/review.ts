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
        const errorBox = el("p", "io-error");
        errorBox.setAttribute("role", "alert");
        footer.append(noteCallout, actionRow, errorBox);

        root.append(header);
        if (practiceBanner) root.append(practiceBanner);
        root.append(stageWrap, emptyBox, footer);
        container.append(root);

        // Session state
        let currentTicket: ReviewTicketPayload | null = null;
        let practiceItems: PracticeQueueItem[] = [];
        let practiceIndex = 0;
        let currentCard: OcclusionCard | null = null;
        let currentNote: OcclusionNote | null = null;
        let currentImage: AcquiredImageUrl | null = null;
        let actionsRenderScope: AbortController | null = null;
        let revealed = false;
        let toggleAllHidden = false;
        let busy = false;
        let pendingRequestIds = new Map<Rating, string>();
        let dueTimer: number | null = null;
        let lastScheduledDueAt: number | null = null;
        let staleDueRetries = 0;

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

        function renderNoteCallout(): void {
          noteCallout.replaceChildren();
          if (!currentNote || !currentCard) {
            noteCallout.hidden = true;
            return;
          }

          if (currentNote.cardMode === "recognition") {
            const filledFields = (currentNote.recognitionFields ?? []).filter(
              (f) => f.value.trim().length > 0,
            );
            if (!revealed) {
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

            const list = el("div", "io-rec-answer-list");
            for (const field of filledFields) {
              const row = el("div", "io-rec-answer-row");
              if (field.label.trim()) {
                row.append(el("strong", "io-callout-label", field.label.trim()));
              }
              row.append(el("p", "io-callout-note", field.value.trim()));
              list.append(row);
            }
            const noteText = currentNote.note?.trim();
            if (noteText) {
              const noteRow = el("div", "io-rec-answer-row");
              noteRow.append(
                el("strong", "io-callout-label", "Jegyzet"),
                el("p", "io-callout-note", noteText),
              );
              list.append(noteRow);
            }
            if (list.childElementCount === 0) {
              noteCallout.hidden = true;
              return;
            }
            noteCallout.append(list);
            noteCallout.hidden = false;
            return;
          }

          if (!revealed) {
            noteCallout.hidden = true;
            return;
          }
          const matching = currentNote.masks.filter(
            (m) => getMaskTargetKey(m) === currentCard!.targetKey && (m.label || m.note),
          );
          const sharedNote = currentNote.note?.trim();
          if (matching.length === 0 && !sharedNote) {
            noteCallout.hidden = true;
            return;
          }
          for (const m of matching) {
            if (m.label) noteCallout.append(el("strong", "io-callout-label", m.label));
            if (m.note) noteCallout.append(el("p", "io-callout-note", m.note));
          }
          if (sharedNote) {
            const noteRow = el("div", "io-rec-answer-row");
            noteRow.append(
              el("strong", "io-callout-label", "Jegyzet"),
              el("p", "io-callout-note", sharedNote),
            );
            noteCallout.append(noteRow);
          }
          noteCallout.hidden = false;
        }

        function renderStageMasks(): void {
          if (!currentNote || !currentCard) return;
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
              currentCard!.targetKey,
              currentNote!.mode,
              revealed,
              toggleAllHidden,
            ),
          }));
          btnToggleMasks.classList.toggle("is-active", toggleAllHidden);
          renderNoteCallout();
        }

        function renderActions(): void {
          actionsRenderScope?.abort();
          actionsRenderScope = lifetime(signal);
          const actionSignal = actionsRenderScope.signal;
          actionRow.replaceChildren();
          if (!currentCard || !currentNote) return;

          if (!revealed) {
            const btnReveal = el("button", "io-btn io-btn-primary io-btn-lg", "Válasz felfedése (Space)");
            btnReveal.type = "button";
            btnReveal.disabled = busy;
            btnReveal.addEventListener("click", () => revealAnswer(), { signal: actionSignal });
            actionRow.append(btnReveal);
            return;
          }

          if (isPractice) {
            const isLast = practiceIndex >= practiceItems.length - 1;
            const btnNext = el(
              "button",
              "io-btn io-btn-primary io-btn-lg",
              isLast ? "Gyakorlás befejezése (Space)" : "Következő kártya (Space)",
            );
            btnNext.type = "button";
            btnNext.addEventListener("click", () => advancePractice(), { signal: actionSignal });
            actionRow.append(btnNext);
            return;
          }

          if (!currentTicket) return;
          for (const r of RATINGS) {
            const wrap = el("div", "io-rating-col");
            const btn = el("button", `io-btn io-rate-btn ${r.cls}`);
            btn.type = "button";
            btn.disabled = busy;
            btn.append(
              el("span", "io-rate-label", r.label),
              el("span", "io-rate-interval", formatIntervalHu(currentTicket.intervals[r.value])),
            );
            btn.addEventListener("click", () => void submitRating(r.value), { signal: actionSignal });
            wrap.append(btn, el("span", "io-shortcut-hint", r.key));
            actionRow.append(wrap);
          }
        }

        function revealAnswer(): void {
          if (!currentCard || !currentNote || revealed || busy) return;
          revealed = true;
          titleEl.textContent = getReviewHeaderTitle(currentNote, true);
          renderStageMasks();
          renderActions();
        }

        async function showItem(card: OcclusionCard, note: OcclusionNote, counterText: string): Promise<void> {
          clearDueTimer();
          currentCard = card;
          currentNote = note;
          revealed = false;
          toggleAllHidden = false;
          pendingRequestIds.clear();
          showError("");

          titleEl.textContent = getReviewHeaderTitle(note, false);
          counterEl.textContent = counterText;
          emptyBox.hidden = true;
          stageWrap.hidden = false;

          releaseCurrentImage();
          try {
            const acquired = await imageCache.acquireImageUrl(note.imageId);
            if (signal.aborted || currentCard?.id !== card.id) {
              acquired.release();
              return;
            }
            currentImage = acquired;
            stage.setImage(acquired.url, note.imageWidth, note.imageHeight);
            renderStageMasks();
            renderActions();
          } catch (cause) {
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }

        function showEmpty(heading: string, detail: string): void {
          clearDueTimer();
          releaseCurrentImage();
          stage.clearImage();
          currentCard = null;
          currentNote = null;
          currentTicket = null;
          revealed = false;
          stageWrap.hidden = true;
          noteCallout.hidden = true;
          actionsRenderScope?.abort();
          actionsRenderScope = null;
          actionRow.replaceChildren();
          emptyBox.replaceChildren(
            el("h3", "io-empty-title", heading),
            el("p", "io-muted", detail),
          );
          emptyBox.hidden = false;
          titleEl.textContent = isPractice ? "Gyakorlás" : "Ismétlés";
          counterEl.textContent = "";
        }

        async function loadNextFsrs(): Promise<void> {
          if (signal.aborted) return;
          clearDueTimer();
          busy = true;
          try {
            const res = await ctx.call<NextReviewResult>("next-review", { deckId, noteId });
            if (signal.aborted) return;
            busy = false;
            if (!res.item) {
              currentTicket = null;
              const detail = res.nextDueAt
                ? `Következő esedékes kártya: ${formatIntervalHu(Math.max(0, res.nextDueAt - Date.now()))} múlva.`
                : "Nincs több esedékes kártya ebben a nézetben.";
              showEmpty("Mára minden esedékes kártyával végeztél!", detail);
              if (res.nextDueAt) {
                if (res.nextDueAt !== lastScheduledDueAt) {
                  staleDueRetries = 0;
                  lastScheduledDueAt = res.nextDueAt;
                }
                const delay = computeDueTimerDelayMs(res.nextDueAt, Date.now(), {
                  staleRetries: staleDueRetries,
                });
                if (delay !== null && !signal.aborted) {
                  dueTimer = window.setTimeout(() => {
                    dueTimer = null;
                    if (signal.aborted || busy || currentCard) return;
                    if (lastScheduledDueAt !== null && Date.now() >= lastScheduledDueAt) {
                      staleDueRetries += 1;
                    }
                    void loadNextFsrs();
                  }, delay);
                }
              } else {
                lastScheduledDueAt = null;
                staleDueRetries = 0;
              }
              return;
            }
            lastScheduledDueAt = null;
            staleDueRetries = 0;
            currentTicket = res.item;
            await showItem(res.item.card, res.item.note, `Hátralévő: ${res.remainingDue}`);
          } catch (cause) {
            busy = false;
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }

        async function submitRating(rating: Rating): Promise<void> {
          if (busy || !currentTicket || !currentCard || signal.aborted) return;
          busy = true;
          renderActions();
          showError("");
          let reqId = pendingRequestIds.get(rating);
          if (!reqId) {
            reqId = crypto.randomUUID();
            pendingRequestIds.set(rating, reqId);
          }
          try {
            const res = await ctx.call<RateCardResult>("rate-card", {
              cardId: currentCard.id,
              rating,
              requestId: reqId,
              ticketId: currentTicket.ticketId,
            });
            if (signal.aborted) return;
            onStateChanged(res.state);
            busy = false;
            await loadNextFsrs();
          } catch (cause) {
            busy = false;
            showError(cause instanceof Error ? cause.message : String(cause));
            renderActions();
          }
        }

        async function loadPractice(): Promise<void> {
          if (signal.aborted) return;
          try {
            const res = await ctx.call<PracticeQueueResult>("get-practice-queue", { deckId, noteId });
            if (signal.aborted) return;
            practiceItems = res.items;
            practiceIndex = 0;
            if (practiceItems.length === 0) {
              showEmpty("Nincs gyakorolható kártya", "Hozz létre legalább egy képkitakarás kártyát a gyakorláshoz.");
              return;
            }
            const first = practiceItems[0]!;
            await showItem(first.card, first.note, `1 / ${practiceItems.length}`);
          } catch (cause) {
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }

        function advancePractice(): void {
          if (signal.aborted) return;
          practiceIndex += 1;
          const next = practiceItems[practiceIndex];
          if (!next) {
            showEmpty("Gyakorlás kész!", `Mind a(z) ${practiceItems.length} kártyát átnézted.`);
            return;
          }
          void showItem(next.card, next.note, `${practiceIndex + 1} / ${practiceItems.length}`);
        }

        btnToggleMasks.addEventListener(
          "click",
          () => {
            if (!currentCard || currentNote?.cardMode === "recognition") return;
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
              if (!currentCard) return;
              event.preventDefault();
              if (!revealed) {
                revealAnswer();
              } else if (isPractice) {
                advancePractice();
              }
              return;
            }

            if (event.key.toLowerCase() === "t" && currentCard && currentNote?.cardMode !== "recognition") {
              event.preventDefault();
              toggleAllHidden = !toggleAllHidden;
              renderStageMasks();
              return;
            }

            if (!isPractice && revealed && !busy && currentTicket) {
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
                busy ||
                currentCard ||
                lastScheduledDueAt === null ||
                Date.now() < lastScheduledDueAt
              ) {
                return;
              }
              staleDueRetries = 0;
              void loadNextFsrs();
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
          clearDueTimer();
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
