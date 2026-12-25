import type {
  PluginButtonProps,
  PluginFrontendContext,
  PluginSettingsRow,
  PluginWidgetHandle,
} from "learnharness-plugin-api";
import { openBatchImageImportDialog, openEditorSurface, openPdfImportDialog } from "./editor.ts";
import {
  ICON_DOWNLOAD,
  ICON_OCCLUSION,
  ICON_PLAY,
  ICON_PLUS,
  ICON_PRACTICE,
  ICON_SETTINGS,
  ICON_TRASH,
} from "./icons.ts";
import { base64ToBytes, classifyDroppedFiles, ImageUrlCache, type AcquiredImageUrl } from "./image-client.ts";
import { openReviewSurface } from "./review.ts";
import { computeDueTimerDelayMs } from "./scheduler.ts";
import { createProposalToolRenderer, type StudioIntent } from "./tool-card.ts";
import type {
  ExportAnkiResult,
  GetProposalResult,
  ListVisionModelsResult,
  OcclusionDeck,
  OcclusionNote,
  SaveSettingsInput,
  StateSnapshot,
} from "./types.ts";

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

function parseStepsInput(text: string): number[] {
  const parts = text
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Adj meg legalább egy tanulási lépést (pl. 1m 10m).");
  }
  const values = parts.map((part) => {
    const match = /^(\d+)(m|h)?$/i.exec(part);
    if (!match) {
      throw new Error("Egész perceket adj meg szóközökkel elválasztva (pl. 1m 10m vagy 1 10).");
    }
    const num = Number(match[1]);
    return match[2]?.toLowerCase() === "h" ? num * 60 : num;
  });
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (!Number.isSafeInteger(v) || v <= 0 || v >= 1440) {
      throw new Error("Minden lépés 1 és 1439 perc közötti egész szám lehet.");
    }
    if (i > 0 && v <= values[i - 1]!) {
      throw new Error("A lépéseknek szigorúan növekvő sorrendben kell állniuk.");
    }
  }
  return values;
}

export function activate(ctx: PluginFrontendContext): () => void {
  const imageCache = new ImageUrlCache(ctx, 60);
  let snapshot: StateSnapshot | null = null;
  let snapshotDirty = false;
  let refreshing: Promise<void> | null = null;
  let refreshAgain = false;
  let dueRefreshTimer: number | null = null;
  let lastScheduledDueAt: number | null = null;
  let staleDueRetries = 0;

  const clearDueRefreshTimer = () => {
    if (dueRefreshTimer !== null) {
      window.clearTimeout(dueRefreshTimer);
      dueRefreshTimer = null;
    }
  };

  const resetDueRefreshState = () => {
    clearDueRefreshTimer();
    lastScheduledDueAt = null;
    staleDueRetries = 0;
  };

  const observers = new Set<(state: StateSnapshot | null, err?: string, isFresh?: boolean) => void>();
  const registrations: Array<() => void> = [];
  let pendingStudioIntent: StudioIntent | null = null;
  let studioIntentConsumer: ((intent: StudioIntent, state: StateSnapshot) => void) | null = null;

  const intentMissingFromState = (intent: StudioIntent, state: StateSnapshot): boolean => {
    if (intent.kind === "edit-note" || intent.kind === "review-note") {
      return !state.notes.some((n) => n.id === intent.noteId);
    }
    return false;
  };

  const openStudioWithIntent = (intent: StudioIntent) => {
    if (ctx.signal.aborted) return;
    pendingStudioIntent = intent;
    if (studioIntentConsumer) {
      if (snapshot && !snapshotDirty && !intentMissingFromState(intent, snapshot)) {
        const nextIntent = pendingStudioIntent;
        pendingStudioIntent = null;
        studioIntentConsumer(nextIntent, snapshot);
      } else {
        void refresh();
      }
      return;
    }
    ctx.app.openView("studio");
  };

  const publish = (next: StateSnapshot | null, opts?: { fromRefresh?: boolean }) => {
    if (!next || ctx.signal.aborted) return;
    const isFresh = Boolean(opts?.fromRefresh && !refreshAgain);
    if (snapshot && next.revision < snapshot.revision) {
      if (isFresh) {
        snapshotDirty = false;
        for (const fn of observers) fn(snapshot, undefined, true);
      }
      return;
    }
    if (isFresh) {
      snapshotDirty = false;
    }
    const prevTotalDue = snapshot?.stats.totalDue ?? 0;
    snapshot = next;
    if (observers.size > 0) {
      const nextDueAt = next.stats.nextDueAt ?? null;
      if (nextDueAt !== lastScheduledDueAt || next.stats.totalDue > prevTotalDue) {
        staleDueRetries = 0;
        lastScheduledDueAt = nextDueAt;
      }
      clearDueRefreshTimer();
      const delay = computeDueTimerDelayMs(nextDueAt, Date.now(), { staleRetries: staleDueRetries });
      if (delay !== null) {
        dueRefreshTimer = window.setTimeout(() => {
          dueRefreshTimer = null;
          if (!observers.size || ctx.signal.aborted) return;
          if (lastScheduledDueAt !== null && Date.now() >= lastScheduledDueAt) {
            staleDueRetries += 1;
          }
          void refresh();
        }, delay);
      }
    }
    for (const fn of observers) fn(next, undefined, isFresh);
  };

  const reportError = (err: unknown) => {
    const msg = errorMessage(err);
    for (const fn of observers) fn(null, msg, false);
  };

  const refresh = (): Promise<void> => {
    if (!observers.size || ctx.signal.aborted) return Promise.resolve();
    if (refreshing) {
      refreshAgain = true;
      return refreshing;
    }
    refreshing = (async () => {
      do {
        refreshAgain = false;
        try {
          const state = await ctx.call<StateSnapshot>("get-state");
          if (observers.size && !ctx.signal.aborted) publish(state, { fromRefresh: true });
        } catch (err) {
          if (observers.size && !ctx.signal.aborted) reportError(err);
        }
      } while (refreshAgain && observers.size && !ctx.signal.aborted);
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  const observe = (
    fn: (state: StateSnapshot | null, err?: string, isFresh?: boolean) => void,
    signal: AbortSignal,
  ) => {
    observers.add(fn);
    signal.addEventListener(
      "abort",
      () => {
        observers.delete(fn);
        if (observers.size === 0) resetDueRefreshState();
      },
      { once: true },
    );
    if (snapshot) fn(snapshot, undefined, false);
    void refresh();
  };

  function widget<T>(handle: PluginWidgetHandle<T>, signal: AbortSignal): PluginWidgetHandle<T> {
    if (signal.aborted) handle.dispose();
    else signal.addEventListener("abort", () => handle.dispose(), { once: true });
    return handle;
  }

  function mountHostButton(
    parent: HTMLElement,
    label: string,
    action: () => void | Promise<void>,
    signal: AbortSignal,
    opts: Partial<Omit<PluginButtonProps, "label" | "onClick">> = {},
  ) {
    const slot = el("span", "io-btn-slot");
    parent.append(slot);
    let pending = false;
    let disabled = Boolean(opts.disabled);
    const handle = widget(
      ctx.ui.mountButton(
        slot,
        {
          label,
          size: "sm",
          variant: "outline",
          ...opts,
          onClick: async () => {
            if (pending || signal.aborted || disabled) return;
            pending = true;
            handle.update({ disabled: true });
            try {
              await action();
            } finally {
              pending = false;
              if (!signal.aborted) handle.update({ disabled });
            }
          },
        },
        { signal },
      ),
      signal,
    );
    return {
      update(props: Partial<PluginButtonProps>) {
        if (Object.prototype.hasOwnProperty.call(props, "disabled")) {
          disabled = Boolean(props.disabled);
        }
        handle.update({ ...props, disabled: pending || disabled });
      },
      dispose: () => handle.dispose(),
    };
  }

  function openFormDialog(
    title: string,
    parentSignal: AbortSignal,
    build: (api: {
      root: HTMLDivElement;
      actions: HTMLDivElement;
      signal: AbortSignal;
      run: (fn: () => Promise<void>) => () => Promise<void>;
      close: () => void;
    }) => void,
    closeLabel = "Mégse",
  ) {
    let handle: PluginWidgetHandle<unknown> | null = null;
    handle = ctx.ui.openDialog(
      {
        title,
        content: (container, hostSignal) => {
          const scope = lifetime(parentSignal, hostSignal, ctx.signal);
          const root = el("div", "io-root io-dialog");
          const heading = el("h2", "io-dialog-heading", title);
          const errEl = el("p", "io-error");
          errEl.setAttribute("role", "alert");
          const actions = el("div", "io-actions");
          root.append(heading);
          container.append(root);
          const run = (fn: () => Promise<void>) => async () => {
            try {
              errEl.textContent = "";
              await fn();
            } catch (cause) {
              if (!scope.signal.aborted) errEl.textContent = errorMessage(cause);
            }
          };
          build({
            root,
            actions,
            signal: scope.signal,
            run,
            close: () => handle?.dispose(),
          });
          root.append(errEl, actions);
          mountHostButton(actions, closeLabel, () => handle?.dispose(), scope.signal, { variant: "ghost" });
          return () => {
            scope.abort();
            root.remove();
          };
        },
      },
      { signal: parentSignal },
    );
    return widget(handle, parentSignal);
  }

  function openDeckDialog(deck: OcclusionDeck | null, signal: AbortSignal, onCreated?: (deckId: string) => void) {
    openFormDialog(deck ? "Pakli beállításai" : "Új pakli létrehozása", signal, ({ root, actions, signal: ds, run, close }) => {
      const nameWrap = el("label", "io-field");
      const nameInput = el("input", "io-input");
      nameInput.type = "text";
      nameInput.maxLength = 120;
      nameInput.placeholder = "Pl. Földrajz — Európa";
      nameInput.value = deck?.name ?? "";
      nameWrap.append(el("span", "io-label", "Pakli neve"), nameInput);

      const limitWrap = el("label", "io-field");
      const limitInput = el("input", "io-input");
      limitInput.type = "number";
      limitInput.min = "0";
      limitInput.max = "10000";
      limitInput.step = "1";
      limitInput.value = String(deck?.newLimit ?? snapshot?.settings.defaultNewLimit ?? 20);
      limitWrap.append(el("span", "io-label", "Napi új kártya limit"), limitInput);

      root.append(nameWrap, limitWrap);

      mountHostButton(
        actions,
        deck ? "Mentés" : "Létrehozás",
        run(async () => {
          const trimmed = nameInput.value.trim();
          if (!trimmed) throw new Error("Add meg a pakli nevét.");
          const newLimit = Number(limitInput.value);
          if (!Number.isInteger(newLimit) || newLimit < 0) {
            throw new Error("A napi limit 0 vagy nagyobb egész szám lehet.");
          }
          const nextState = deck
            ? await ctx.call<StateSnapshot>("save-deck", { id: deck.id, name: trimmed, newLimit })
            : await ctx.call<StateSnapshot>("create-deck", { name: trimmed, newLimit });
          if (ds.aborted) return;
          publish(nextState);
          close();
          if (!deck && onCreated) {
            const newest = nextState.decks[nextState.decks.length - 1];
            if (newest) onCreated(newest.id);
          }
        }),
        ds,
        { variant: "default" },
      );

      if (deck) {
        mountHostButton(
          actions,
          "Pakli törlése…",
          () => {
            close();
            openDeleteDeckDialog(deck, signal);
          },
          ds,
          { variant: "destructive", icon: ICON_TRASH },
        );
      }
    });
  }

  function openDeleteDeckDialog(deck: OcclusionDeck, signal: AbortSignal) {
    openFormDialog("Pakli törlése?", signal, ({ root, actions, signal: ds, run, close }) => {
      root.append(
        el(
          "p",
          "io-muted",
          `Biztosan törlöd a(z) „${deck.name}” paklit, az összes benne lévő képet és kártyát? A korábbi ismétlési napló megmarad.`,
        ),
      );
      mountHostButton(
        actions,
        "Végleges törlés",
        run(async () => {
          const nextState = await ctx.call<StateSnapshot>("delete-deck", { id: deck.id });
          if (ds.aborted) return;
          publish(nextState);
          close();
        }),
        ds,
        { variant: "destructive", icon: ICON_TRASH },
      );
    });
  }

  function openDeleteNoteDialog(note: OcclusionNote, signal: AbortSignal) {
    openFormDialog("Kártya törlése?", signal, ({ root, actions, signal: ds, run, close }) => {
      root.append(
        el(
          "p",
          "io-muted",
          `Biztosan törlöd a(z) „${note.title}” kártyát és a hozzátartozó képfájlt? Az ismétlési statisztika megmarad.`,
        ),
      );
      mountHostButton(
        actions,
        "Törlés",
        run(async () => {
          const nextState = await ctx.call<StateSnapshot>("delete-note", { id: note.id });
          if (ds.aborted) return;
          publish(nextState);
          close();
        }),
        ds,
        { variant: "destructive", icon: ICON_TRASH },
      );
    });
  }

  function mountStudio(container: HTMLElement, hostSignal: AbortSignal): () => void {
    const view = lifetime(hostSignal, ctx.signal);
    const signal = view.signal;

    const root = el("div", "io-root io-studio");
    const topBar = el("div", "io-studio-topbar");
    const titleGroup = el("div", "io-title-group");
    titleGroup.append(
      el("h1", "io-studio-heading", "Képkitakarás"),
      el("p", "io-muted", "SVG maszkszerkesztő & FSRS-6 ismétlés"),
    );

    const primaryActions = el("div", "io-actions");
    const errorEl = el("p", "io-error");
    errorEl.setAttribute("role", "alert");
    const statusEl = el("p", "io-status");
    statusEl.setAttribute("role", "status");

    let selectedDeckId: string | null = null;
    let searchQuery = "";
    let activeSurface: PluginWidgetHandle<unknown> | null = null;
    let surfaceOpenGen = 0;
    let deckRenderScope: AbortController | null = null;
    let galleryRenderScope: AbortController | null = null;
    interface GalleryThumbSlot {
      imageId: string;
      img: HTMLImageElement;
      thumbWrap: HTMLElement;
      acquired: AcquiredImageUrl | null;
      loadGen: number;
      loading: boolean;
    }

    let thumbObserver: IntersectionObserver | null = null;
    const thumbSlots = new Map<HTMLElement, GalleryThumbSlot>();
    let renderGeneration = 0;

    function releaseThumbnails(): void {
      if (thumbObserver) {
        thumbObserver.disconnect();
        thumbObserver = null;
      }
      for (const slot of thumbSlots.values()) {
        slot.loadGen += 1;
        slot.loading = false;
        if (slot.acquired) {
          slot.img.removeAttribute("src");
          slot.acquired.release();
          slot.acquired = null;
        }
      }
      thumbSlots.clear();
    }

    const openNewNote = (initialFile?: File | null) => {
      const state = snapshot;
      if (!state) return;
      const openGen = ++surfaceOpenGen;
      if (state.decks.length === 0) {
        openDeckDialog(null, signal, (newDeckId) => {
          selectedDeckId = newDeckId;
          if (!signal.aborted && openGen === surfaceOpenGen && snapshot) {
            activeSurface?.dispose();
            activeSurface = openEditorSurface({
              ctx,
              parentSignal: signal,
              imageCache,
              decks: snapshot.decks,
              defaultDeckId: newDeckId,
              initialFile: initialFile ?? null,
              aiSettings: snapshot.aiSettings,
              onSaved: (nextState) => publish(nextState),
            });
          }
        });
        return;
      }
      activeSurface?.dispose();
      activeSurface = openEditorSurface({
        ctx,
        parentSignal: signal,
        imageCache,
        decks: state.decks,
        defaultDeckId: selectedDeckId ?? state.decks[0]?.id,
        initialFile: initialFile ?? null,
        aiSettings: state.aiSettings,
        onSaved: (nextState) => publish(nextState),
      });
    };

    const studioFileInput = el("input");
    studioFileInput.type = "file";
    studioFileInput.accept = "image/png,image/jpeg,image/webp,image/gif,application/pdf";
    studioFileInput.multiple = true;
    studioFileInput.hidden = true;
    root.append(studioFileInput);

    const handleStudioFiles = (rawFiles: FileList | readonly File[] | null | undefined) => {
      const state = snapshot;
      if (!state) return;
      errorEl.textContent = "";
      statusEl.textContent = "";
      const classified = classifyDroppedFiles(rawFiles);

      if (classified.images.length === 0 && classified.pdfs.length === 0) {
        if (classified.errors.length > 0) {
          errorEl.textContent = classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n");
        }
        return;
      }

      if (classified.pdfs.length > 0 && classified.images.length === 0) {
        const pdfFile = classified.pdfs[0]!;
        const extraErrors = [...classified.errors];
        if (classified.pdfs.length > 1) {
          extraErrors.push({
            fileName: "(PDF)",
            reason: `Egyszerre 1 PDF importálható — ${classified.pdfs.length - 1} további PDF kihagyva.`,
          });
        }
        openPdfImportDialog({
          ctx,
          parentSignal: signal,
          decks: state.decks,
          defaultDeckId: selectedDeckId ?? state.decks[0]?.id,
          file: pdfFile,
          initialErrors: extraErrors,
          onImported: (nextState, summary) => {
            publish(nextState);
            if (!signal.aborted) statusEl.textContent = summary;
          },
        });
        return;
      }

      if (classified.images.length === 1 && classified.pdfs.length === 0) {
        if (classified.errors.length > 0) {
          errorEl.textContent = classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n");
        }
        openNewNote(classified.images[0]!);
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
        decks: state.decks,
        defaultDeckId: selectedDeckId ?? state.decks[0]?.id,
        files: classified.images,
        validationErrors: allErrors,
        onImported: (nextState, summary) => {
          publish(nextState);
          if (!signal.aborted) statusEl.textContent = summary;
        },
      });
    };

    studioFileInput.addEventListener(
      "change",
      () => {
        const files = studioFileInput.files ? Array.from(studioFileInput.files) : [];
        studioFileInput.value = "";
        if (files.length > 0) handleStudioFiles(files);
      },
      { signal },
    );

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
        handleStudioFiles(event.dataTransfer?.files);
      },
      { signal },
    );

    const openEditNote = (note: OcclusionNote) => {
      if (!snapshot) return;
      surfaceOpenGen += 1;
      activeSurface?.dispose();
      activeSurface = openEditorSurface({
        ctx,
        parentSignal: signal,
        imageCache,
        decks: snapshot.decks,
        existingNote: note,
        aiSettings: snapshot.aiSettings,
        onSaved: (nextState) => publish(nextState),
      });
    };

    const openEditProposal = async (proposalId: string, state: StateSnapshot) => {
      const openGen = ++surfaceOpenGen;
      try {
        const res = await ctx.call<GetProposalResult>("get-proposal", { proposalId });
        if (signal.aborted || openGen !== surfaceOpenGen) return;
        const latestState = snapshot ?? state;
        if (res.proposal.status === "saved" && res.proposal.savedNoteId) {
          const existing = latestState.notes.find((n) => n.id === res.proposal.savedNoteId);
          if (existing) {
            openEditNote(existing);
            return;
          }
        }
        activeSurface?.dispose();
        activeSurface = openEditorSurface({
          ctx,
          parentSignal: signal,
          imageCache,
          decks: res.decks,
          defaultDeckId: res.defaultDeckId ?? undefined,
          initialProposal: res.proposal,
          aiSettings: latestState.aiSettings,
          onSaved: (nextState) => publish(nextState),
        });
      } catch (cause) {
        if (!signal.aborted && openGen === surfaceOpenGen) errorEl.textContent = errorMessage(cause);
      }
    };

    const startReview = (mode: "fsrs" | "practice", noteId?: string) => {
      surfaceOpenGen += 1;
      activeSurface?.dispose();
      activeSurface = openReviewSurface({
        ctx,
        parentSignal: signal,
        imageCache,
        mode,
        deckId: noteId ? undefined : selectedDeckId ?? undefined,
        noteId,
        onStateChanged: (nextState) => publish(nextState),
      });
    };

    const consumeIntent = (intent: StudioIntent, state: StateSnapshot) => {
      if (signal.aborted) return;
      if (intent.kind === "edit-proposal") {
        void openEditProposal(intent.proposalId, state);
      } else if (intent.kind === "edit-note") {
        const note = state.notes.find((n) => n.id === intent.noteId);
        if (note) openEditNote(note);
        else errorEl.textContent = "A kért kártya nem található.";
      } else if (intent.kind === "review-note") {
        startReview(intent.mode, intent.noteId);
      }
    };
    studioIntentConsumer = consumeIntent;

    const exportAnki = async () => {
      errorEl.textContent = "";
      statusEl.textContent = "";
      try {
        const res = await ctx.call<ExportAnkiResult>(
          "export-anki",
          selectedDeckId ? { deckId: selectedDeckId } : {},
        );
        if (signal.aborted) return;
        const bytes = base64ToBytes(res.base64);
        const blob = new Blob([bytes], { type: res.mime });
        const url = URL.createObjectURL(blob);
        let revoked = false;
        const revoke = () => {
          if (revoked) return;
          revoked = true;
          URL.revokeObjectURL(url);
        };
        const onAbort = () => {
          window.clearTimeout(timer);
          revoke();
        };
        const timer = window.setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          revoke();
        }, 60_000);
        signal.addEventListener("abort", onAbort, { once: true });

        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = res.filename;
        anchor.style.display = "none";
        document.body.append(anchor);
        anchor.click();
        anchor.remove();

        statusEl.textContent = `Anki export elkészült: ${res.filename} (${res.cardCount} kártya, ${res.mediaCount} kép). Másold a media/ mappa képeit az Anki collection.media mappájába, majd importáld az anki-import.tsv fájlt.`;
      } catch (cause) {
        if (!signal.aborted) errorEl.textContent = errorMessage(cause);
      }
    };

    const btnNewNote = mountHostButton(primaryActions, "Új kártya", () => openNewNote(), signal, {
      variant: "default",
      icon: ICON_PLUS,
    });
    mountHostButton(primaryActions, "PDF / Kötegelt import", () => studioFileInput.click(), signal, {
      variant: "outline",
      icon: ICON_PLUS,
    });
    const btnReview = mountHostButton(primaryActions, "Ismétlés", () => startReview("fsrs"), signal, {
      variant: "secondary",
      icon: ICON_PLAY,
      disabled: true,
    });
    const btnPractice = mountHostButton(primaryActions, "Gyakorlás", () => startReview("practice"), signal, {
      variant: "outline",
      icon: ICON_PRACTICE,
      disabled: true,
    });
    const btnExportAnki = mountHostButton(primaryActions, "Anki export (.zip)", exportAnki, signal, {
      variant: "outline",
      icon: ICON_DOWNLOAD,
      disabled: true,
    });
    mountHostButton(primaryActions, "Beállítások", () => ctx.app.openSettings(), signal, {
      variant: "ghost",
      icon: ICON_SETTINGS,
      iconOnly: true,
      title: "FSRS-6 beállítások",
    });

    topBar.append(titleGroup, primaryActions);

    // Statistics strip
    const statsStrip = el("section", "io-stats-strip");
    statsStrip.setAttribute("aria-label", "Statisztika");

    // Main split: Decks rail + Gallery
    const contentGrid = el("div", "io-studio-grid");

    const deckRail = el("aside", "io-deck-rail");
    const deckRailHeader = el("div", "io-rail-header");
    deckRailHeader.append(el("h2", "io-section-title", "Paklik"));
    mountHostButton(deckRailHeader, "Új pakli", () => openDeckDialog(null, signal), signal, {
      variant: "ghost",
      icon: ICON_PLUS,
      size: "xs",
    });
    const deckList = el("div", "io-deck-list");
    deckRail.append(deckRailHeader, deckList);

    const galleryPanel = el("section", "io-gallery-panel");
    const galleryBar = el("div", "io-gallery-bar");
    const searchInput = el("input", "io-input io-search-input");
    searchInput.type = "search";
    searchInput.placeholder = "Keresés kártyák között…";
    searchInput.setAttribute("aria-label", "Keresés kártyák között");
    searchInput.addEventListener(
      "input",
      () => {
        searchQuery = searchInput.value.trim().toLowerCase();
        if (snapshot) renderGallery(snapshot);
      },
      { signal },
    );
    galleryBar.append(searchInput);

    const galleryGrid = el("div", "io-gallery-grid");
    galleryPanel.append(galleryBar, galleryGrid);

    contentGrid.append(deckRail, galleryPanel);
    root.append(topBar, errorEl, statusEl, statsStrip, contentGrid);
    container.append(root);

    function renderStats(state: StateSnapshot): void {
      const { stats } = state;
      statsStrip.replaceChildren();

      const cardsData: Array<[string, string]> = [
        ["Esedékes ma", String(stats.totalDue)],
        ["Ma átnézve", String(stats.reviewedToday)],
        ["Összes kártya", String(stats.totalCards)],
        ["Sorozat", `${stats.streakDays} nap`],
      ];
      const metricRow = el("div", "io-metrics-row");
      for (const [label, value] of cardsData) {
        const box = el("div", "io-metric-card");
        box.append(el("span", "io-metric-value", value), el("span", "io-muted", label));
        metricRow.append(box);
      }

      const total = Math.max(1, stats.totalCards);
      const bar = el("div", "io-state-bar");
      const segments: Array<[string, number, string]> = [
        ["new", stats.stateCounts.new, "Új"],
        ["learning", stats.stateCounts.learning, "Tanulás"],
        ["review", stats.stateCounts.review, "Ismétlés"],
        ["relearning", stats.stateCounts.relearning, "Újratanulás"],
      ];
      const legend = el("ul", "io-state-legend");
      for (const [key, count, label] of segments) {
        if (count > 0) {
          const seg = el("span", "io-state-seg");
          seg.setAttribute("data-state", key);
          seg.style.width = `${(count / total) * 100}%`;
          bar.append(seg);
        }
        const li = el("li", undefined, `${label}: ${count}`);
        li.setAttribute("data-state", key);
        legend.append(li);
      }

      statsStrip.append(metricRow, bar, legend);
    }

    function renderDecks(state: StateSnapshot): void {
      if (selectedDeckId && !state.decks.some((d) => d.id === selectedDeckId)) {
        selectedDeckId = null;
      }
      deckRenderScope?.abort();
      deckRenderScope = lifetime(signal);
      const deckSignal = deckRenderScope.signal;
      deckList.replaceChildren();

      const allRow = el("button", `io-deck-item${selectedDeckId === null ? " is-active" : ""}`);
      allRow.type = "button";
      allRow.append(
        el("span", "io-deck-name", "Összes pakli"),
        el("span", "io-deck-pill", `${state.stats.totalDue} esedékes`),
      );
      allRow.addEventListener(
        "click",
        () => {
          selectedDeckId = null;
          renderStudio(state);
        },
        { signal: deckSignal },
      );
      deckList.append(allRow);

      for (const deck of state.decks) {
        const ds = state.stats.byDeck[deck.id];
        const row = el("div", `io-deck-row${selectedDeckId === deck.id ? " is-active" : ""}`);
        const selectBtn = el("button", "io-deck-item");
        selectBtn.type = "button";
        selectBtn.append(
          el("span", "io-deck-name", deck.name),
          el("span", "io-deck-pill", `${ds?.dueCount ?? 0} / ${ds?.totalCards ?? 0}`),
        );
        selectBtn.addEventListener(
          "click",
          () => {
            selectedDeckId = deck.id;
            renderStudio(state);
          },
          { signal: deckSignal },
        );

        const editBtn = el("button", "io-icon-btn", "⚙");
        editBtn.type = "button";
        editBtn.title = `Pakli szerkesztése: ${deck.name}`;
        editBtn.setAttribute("aria-label", `Pakli szerkesztése: ${deck.name}`);
        editBtn.addEventListener("click", () => openDeckDialog(deck, signal), { signal: deckSignal });

        row.append(selectBtn, editBtn);
        deckList.append(row);
      }

      const activeDue = selectedDeckId
        ? state.stats.byDeck[selectedDeckId]?.dueCount ?? 0
        : state.stats.totalDue;
      const activeTotal = selectedDeckId
        ? state.stats.byDeck[selectedDeckId]?.totalCards ?? 0
        : state.stats.totalCards;

      btnReview.update({
        label: activeDue > 0 ? `Ismétlés (${activeDue})` : "Ismétlés",
        disabled: activeDue === 0,
      });
      btnPractice.update({
        disabled: activeTotal === 0,
      });
      btnExportAnki.update({
        disabled: activeTotal === 0,
      });
      btnNewNote.update({ disabled: false });
    }

    function renderGallery(state: StateSnapshot): void {
      const gen = ++renderGeneration;
      galleryRenderScope?.abort();
      galleryRenderScope = lifetime(signal);
      const gallerySignal = galleryRenderScope.signal;
      releaseThumbnails();
      galleryGrid.replaceChildren();

      const filtered = state.notes.filter((note) => {
        if (selectedDeckId && note.deckId !== selectedDeckId) return false;
        if (searchQuery && !note.title.toLowerCase().includes(searchQuery)) return false;
        return true;
      });

      if (filtered.length === 0) {
        const empty = el("div", "io-gallery-empty");
        empty.append(
          el("p", "io-empty-title", state.notes.length === 0 ? "Még nincs egyetlen képkitakarás kártyád sem." : "Nincs találat a szűrésre."),
          el("p", "io-muted", "Kattints az „Új kártya” gombra, és tölts fel vagy illessz be (Ctrl+V) egy képet!"),
        );
        galleryGrid.append(empty);
        return;
      }

      const deckNameById = new Map(state.decks.map((d) => [d.id, d.name]));
      const cardsByNote = new Map<string, number>();
      for (const c of state.cards) {
        cardsByNote.set(c.noteId, (cardsByNote.get(c.noteId) ?? 0) + 1);
      }

      const loadThumbSlot = (slot: GalleryThumbSlot): void => {
        if (slot.acquired || slot.loading) return;
        slot.loading = true;
        const reqGen = ++slot.loadGen;
        void imageCache
          .acquireImageUrl(slot.imageId)
          .then((acquired) => {
            if (signal.aborted || gen !== renderGeneration || slot.loadGen !== reqGen) {
              acquired.release();
              return;
            }
            slot.loading = false;
            slot.acquired = acquired;
            if (slot.img.parentElement !== slot.thumbWrap) {
              slot.thumbWrap.replaceChildren(slot.img);
            }
            slot.img.src = acquired.url;
          })
          .catch(() => {
            if (!signal.aborted && gen === renderGeneration && slot.loadGen === reqGen) {
              slot.loading = false;
              slot.thumbWrap.replaceChildren(el("span", "io-muted", "Kép nem elérhető"));
            }
          });
      };

      const unloadThumbSlot = (slot: GalleryThumbSlot): void => {
        slot.loadGen += 1;
        slot.loading = false;
        if (slot.acquired) {
          slot.img.removeAttribute("src");
          slot.acquired.release();
          slot.acquired = null;
        }
      };

      if (typeof IntersectionObserver !== "undefined") {
        thumbObserver = new IntersectionObserver(
          (entries) => {
            if (signal.aborted || gen !== renderGeneration) return;
            for (const entry of entries) {
              const slot = thumbSlots.get(entry.target as HTMLElement);
              if (!slot) continue;
              if (entry.isIntersecting) {
                loadThumbSlot(slot);
              } else {
                unloadThumbSlot(slot);
              }
            }
          },
          { rootMargin: "250px 0px" },
        );
      }

      for (let i = 0; i < filtered.length; i++) {
        const note = filtered[i]!;
        const cardEl = el("article", "io-note-card");
        const thumbWrap = el("div", "io-note-thumb");
        const img = el("img", "io-note-thumb-img");
        img.alt = note.title;
        img.loading = "lazy";
        thumbWrap.append(img);

        const slot: GalleryThumbSlot = {
          imageId: note.imageId,
          img,
          thumbWrap,
          acquired: null,
          loadGen: 0,
          loading: false,
        };
        thumbSlots.set(cardEl, slot);
        if (thumbObserver) {
          thumbObserver.observe(cardEl);
        } else if (i < 60) {
          loadThumbSlot(slot);
        }

        const body = el("div", "io-note-body");
        const titleEl = el("h3", "io-note-title", note.title);
        const cardCount = cardsByNote.get(note.id) ?? 0;
        const modeText =
          note.cardMode === "recognition"
            ? "Felismerés (0 maszk)"
            : note.mode === "hide-all-guess-one"
              ? "Mindet takar"
              : "Egyet takar";
        const deckLabel = deckNameById.get(note.deckId) ?? "";
        const meta = el("p", "io-muted", `${deckLabel ? deckLabel + " · " : ""}${cardCount} kártya · ${modeText}`);

        const actions = el("div", "io-note-actions");
        const btnEdit = el("button", "io-btn io-btn-sm", "Szerkesztés");
        btnEdit.type = "button";
        btnEdit.addEventListener("click", () => openEditNote(note), { signal: gallerySignal });

        const btnPr = el("button", "io-btn io-btn-sm", "Gyakorlás");
        btnPr.type = "button";
        btnPr.addEventListener("click", () => startReview("practice", note.id), { signal: gallerySignal });

        const btnDel = el("button", "io-btn io-btn-sm io-btn-danger", "Törlés");
        btnDel.type = "button";
        btnDel.addEventListener("click", () => openDeleteNoteDialog(note, signal), { signal: gallerySignal });

        actions.append(btnEdit, btnPr, btnDel);
        body.append(titleEl, meta, actions);
        cardEl.append(thumbWrap, body);
        galleryGrid.append(cardEl);
      }
    }

    function renderStudio(state: StateSnapshot): void {
      errorEl.textContent = "";
      renderStats(state);
      renderDecks(state);
      renderGallery(state);
    }

    document.addEventListener(
      "visibilitychange",
      () => {
        if (signal.aborted || document.hidden) return;
        const nextDueAt = snapshot?.stats.nextDueAt ?? null;
        if (nextDueAt !== null && Date.now() >= nextDueAt) {
          staleDueRetries = 0;
          void refresh();
        }
      },
      { signal },
    );

    observe((state, err, isFresh) => {
      if (signal.aborted) return;
      if (err) {
        errorEl.textContent = err;
        return;
      }
      if (state) {
        renderStudio(state);
        if (pendingStudioIntent) {
          const shouldDefer =
            !isFresh && (snapshotDirty || intentMissingFromState(pendingStudioIntent, state));
          if (!shouldDefer) {
            const nextIntent = pendingStudioIntent;
            pendingStudioIntent = null;
            consumeIntent(nextIntent, state);
          }
        }
      }
    }, signal);

    return () => {
      if (studioIntentConsumer === consumeIntent) {
        studioIntentConsumer = null;
      }
      surfaceOpenGen += 1;
      deckRenderScope?.abort();
      galleryRenderScope?.abort();
      view.abort();
      activeSurface?.dispose();
      releaseThumbnails();
      root.remove();
    };
  }

  function mountSettings(container: HTMLElement, hostSignal: AbortSignal): () => void {
    const scope = lifetime(hostSignal, ctx.signal);
    const signal = scope.signal;

    const root = el("div", "io-root io-settings");
    const fields = el("div", "io-settings-fields");
    const errorEl = el("p", "io-error");
    errorEl.setAttribute("role", "alert");
    root.append(fields, errorEl);
    container.append(root);

    let rowsHandle: PluginWidgetHandle<{ rows: PluginSettingsRow[] }> | null = null;
    let visionInfo: ListVisionModelsResult | null = null;
    let latestState: StateSnapshot | null = null;

    const showErr = (cause: unknown) => {
      if (!signal.aborted) errorEl.textContent = errorMessage(cause);
    };

    const syncRows = (state: StateSnapshot) => {
      if (signal.aborted) return;
      const rows = buildRows(state);
      if (!rowsHandle) {
        rowsHandle = widget(
          ctx.ui.mountSettingsRows(fields, { rows }, { signal }),
          signal,
        );
      } else {
        rowsHandle.update({ rows });
      }
    };

    const savePatch = async (patch: SaveSettingsInput) => {
      try {
        errorEl.textContent = "";
        const next = await ctx.call<StateSnapshot>("save-settings", patch);
        if (signal.aborted) return;
        publish(next);
      } catch (cause) {
        showErr(cause);
        throw cause;
      }
    };

    const buildVisionOptions = (state: StateSnapshot): Array<{ value: string; label: string }> => {
      const def = visionInfo?.activeDefault;
      const autoLabel = def
        ? `Automatikus — ${def.source === "vision-slot" ? "Vision slot" : "Alapértelmezett"} (${def.label})`
        : "Automatikus — Vision slot";
      const opts: Array<{ value: string; label: string }> = [{ value: "", label: autoLabel }];
      const seen = new Set<string>([""]);
      for (const m of visionInfo?.models ?? []) {
        const key = `${m.provider}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        opts.push({ value: key, label: `${m.name} (${m.provider})` });
      }
      const saved = state.aiSettings.visionModel;
      if (saved) {
        const savedKey = `${saved.provider}::${saved.id}`;
        if (!seen.has(savedKey)) {
          opts.push({
            value: savedKey,
            label: `Mentett (nem elérhető): ${saved.provider}/${saved.id}`,
          });
        }
      }
      return opts;
    };

    const buildRows = (state: StateSnapshot): PluginSettingsRow[] => {
      const { settings, aiSettings } = state;
      const visionVal = aiSettings.visionModel
        ? `${aiSettings.visionModel.provider}::${aiSettings.visionModel.id}`
        : "";
      return [
        {
          key: "visionModel",
          label: "AI Vision modell (automatikus kitakarás)",
          description:
            "Melyik képértő AI modell ismerje fel a feliratokat. Automatikus módban a LearnHarness Vision slotját használja.",
          type: "dropdown",
          options: buildVisionOptions(state),
          value: visionVal,
          onChange: async (val) => {
            const raw = String(val);
            if (!raw) {
              await savePatch({ aiSettings: { visionModel: null } });
              return;
            }
            const sepIdx = raw.indexOf("::");
            if (sepIdx <= 0) return;
            const provider = raw.slice(0, sepIdx);
            const id = raw.slice(sepIdx + 2);
            await savePatch({ aiSettings: { visionModel: { provider, id } } });
          },
        },
        {
          key: "autoDetectOnPaste",
          label: "Automatikus AI felismerés kép beillesztésekor",
          description:
            "Új üres kártya készítésekor kép beillesztése vagy feltöltése után azonnal elindítja az AI maszkfelismerést.",
          type: "toggle",
          value: aiSettings.autoDetectOnPaste,
          onChange: async (val) => savePatch({ aiSettings: { autoDetectOnPaste: Boolean(val) } }),
        },
        {
          key: "retention",
          label: "Célzott megőrzés (%)",
          description: "FSRS-6 megőrzési cél (70–99%).",
          type: "number",
          min: 70,
          max: 99,
          step: 1,
          value: Math.round(settings.retention * 100),
          onChange: async (val) => savePatch({ retention: Number(val) / 100 }),
        },
        {
          key: "learningSteps",
          label: "Tanulási lépések (perc)",
          description: "Szigorúan növekvő egész percek, pl. 1m 10m.",
          type: "text",
          value: settings.learningSteps.map((m) => `${m}m`).join(" "),
          onChange: async (val) => savePatch({ learningSteps: parseStepsInput(String(val)) }),
        },
        {
          key: "relearningSteps",
          label: "Újratanulási lépések (perc)",
          description: "Elfelejtett kártyák újratanulási lépései, pl. 10m.",
          type: "text",
          value: settings.relearningSteps.map((m) => `${m}m`).join(" "),
          onChange: async (val) => savePatch({ relearningSteps: parseStepsInput(String(val)) }),
        },
        {
          key: "dayStart",
          label: "Tanulási nap kezdete (óra)",
          description: "0–23 óra között (alapértelmezett: 4).",
          type: "number",
          min: 0,
          max: 23,
          step: 1,
          value: settings.dayStart,
          onChange: async (val) => savePatch({ dayStart: Math.trunc(Number(val)) }),
        },
        {
          key: "defaultNewLimit",
          label: "Alapértelmezett napi új kártya limit",
          description: "Új paklik alapértelmezett napi új kártya korlátja.",
          type: "number",
          min: 0,
          max: 10000,
          step: 1,
          value: settings.defaultNewLimit,
          onChange: async (val) => savePatch({ defaultNewLimit: Math.trunc(Number(val)) }),
        },
      ];
    };

    void ctx
      .call<ListVisionModelsResult>("list-vision-models")
      .then((res) => {
        if (signal.aborted) return;
        visionInfo = res;
        if (latestState) syncRows(latestState);
      })
      .catch(() => undefined);

    document.addEventListener(
      "visibilitychange",
      () => {
        if (signal.aborted || document.hidden) return;
        const nextDueAt = snapshot?.stats.nextDueAt ?? null;
        if (nextDueAt !== null && Date.now() >= nextDueAt) {
          staleDueRetries = 0;
          void refresh();
        }
      },
      { signal },
    );

    observe((state, err) => {
      if (signal.aborted) return;
      if (err) {
        errorEl.textContent = err;
        return;
      }
      if (!state) return;
      if (latestState && state.revision < latestState.revision) return;
      latestState = state;
      syncRows(state);
    }, signal);

    return () => {
      scope.abort();
      root.remove();
    };
  }

  registrations.push(ctx.registerView({ id: "studio", name: "Képkitakarás", mount: mountStudio }));
  registrations.push(
    ctx.registerAction({
      id: "open",
      name: "Képkitakarás",
      icon: ICON_OCCLUSION,
      run: () => ctx.app.openView("studio"),
    }),
  );
  registrations.push(ctx.placeAction({ id: "open-sidebar", actionId: "open", location: "sidebar" }));
  registrations.push(ctx.registerSettings(mountSettings));
  registrations.push(
    ctx.registerToolRenderer(
      createProposalToolRenderer({
        ctx,
        imageCache,
        openStudioWithIntent,
        onStateUpdated: publish,
      }),
    ),
  );
  registrations.push(
    ctx.onNotification((event) => {
      if ((!event.pluginId || event.pluginId === ctx.manifest.id) && event.topic === "changed") {
        snapshotDirty = true;
        void refresh();
      }
    }),
  );
  registrations.push(
    ctx.onResync(() => {
      snapshotDirty = true;
      void refresh();
    }),
  );

  const dispose = () => {
    for (const unregister of registrations.splice(0).reverse()) unregister();
    observers.clear();
    resetDueRefreshState();
    imageCache.disposeAll();
  };
  ctx.cleanup(dispose);
  return dispose;
}
