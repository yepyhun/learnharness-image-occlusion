import type {
  PluginFrontendContext,
  PluginToolRenderer,
  PluginToolRenderProps,
} from "learnharness-plugin-api";
import type { AcquiredImageUrl, ImageUrlCache } from "./image-client.ts";
import { svgEl } from "./svg-stage.ts";
import type {
  CommitProposalResult,
  DismissProposalResult,
  GetProposalResult,
  OcclusionMask,
  OcclusionProposal,
  ProposalToolDetails,
  RegenerateProposalResult,
  StateSnapshot,
} from "./types.ts";

export type StudioIntent =
  | { kind: "edit-proposal"; proposalId: string }
  | { kind: "edit-note"; noteId: string }
  | { kind: "review-note"; noteId: string; mode: "practice" | "fsrs" };

export interface ProposalToolRendererDeps {
  ctx: PluginFrontendContext;
  imageCache: ImageUrlCache;
  openStudioWithIntent: (intent: StudioIntent) => void;
  onStateUpdated: (state: StateSnapshot) => void;
}

const NEW_DECK_OPTION = "__new_deck__";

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

function extractProposalDetails(tool: PluginToolRenderProps): ProposalToolDetails | null {
  const candidates = [tool.output, tool.result?.details];
  for (const raw of candidates) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.proposalId === "string" && obj.proposalId.trim()) {
      return {
        proposalId: obj.proposalId.trim(),
        title: typeof obj.title === "string" ? obj.title : "AI képkitakarás",
        maskCount: typeof obj.maskCount === "number" ? obj.maskCount : 0,
        imageWidth: typeof obj.imageWidth === "number" ? obj.imageWidth : 0,
        imageHeight: typeof obj.imageHeight === "number" ? obj.imageHeight : 0,
        mode: obj.mode === "hide-one-guess-one" ? "hide-one-guess-one" : "hide-all-guess-one",
        suggestedDeckName: typeof obj.suggestedDeckName === "string" ? obj.suggestedDeckName : undefined,
        modelUsed: typeof obj.modelUsed === "string" ? obj.modelUsed : "",
      };
    }
  }
  return null;
}

function buildStaticOverlaySvg(
  width: number,
  height: number,
  masks: readonly OcclusionMask[],
): SVGSVGElement {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const svg = svgEl("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "io-proposal-svg",
    "aria-hidden": "true",
  });

  for (let i = 0; i < masks.length; i++) {
    const m = masks[i]!;
    if (m.kind === "rect") {
      svg.append(
        svgEl("rect", {
          x: (m.x * w).toFixed(2),
          y: (m.y * h).toFixed(2),
          width: (m.w * w).toFixed(2),
          height: (m.h * h).toFixed(2),
          rx: Math.max(2, Math.min(w, h) * 0.004).toFixed(1),
          class: "io-proposal-mask-rect",
        }),
      );
      const badgeSize = Math.max(11, Math.min(22, Math.min(w, h) * 0.028));
      const label = svgEl("text", {
        x: ((m.x + m.w / 2) * w).toFixed(2),
        y: ((m.y + m.h / 2) * h).toFixed(2),
        "font-size": badgeSize.toFixed(1),
        "text-anchor": "middle",
        "dominant-baseline": "central",
        class: "io-proposal-mask-num",
      });
      label.textContent = String(i + 1);
      svg.append(label);
    } else if (m.points.length >= 3) {
      svg.append(
        svgEl("polygon", {
          points: m.points.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(" "),
          class: "io-proposal-mask-rect",
        }),
      );
    }
  }

  return svg;
}

export function createProposalToolRenderer(deps: ProposalToolRendererDeps): PluginToolRenderer {
  const { ctx, imageCache, openStudioWithIntent, onStateUpdated } = deps;

  return {
    toolName: "propose_image_occlusion",
    mount(container: HTMLElement, tool: PluginToolRenderProps): () => void {
      const scope = new AbortController();
      const abort = () => scope.abort();
      if (tool.signal.aborted || ctx.signal.aborted) {
        abort();
      } else {
        tool.signal.addEventListener("abort", abort, { once: true });
        ctx.signal.addEventListener("abort", abort, { once: true });
      }
      const signal = scope.signal;

      const root = el("section", "io-root io-proposal-card");
      container.append(root);

      let acquiredImage: AcquiredImageUrl | null = null;
      let acquiredImageId: string | null = null;
      let currentData: GetProposalResult | null = null;
      let busy = false;
      let cardError = "";
      let selectedDeckValue = "";
      let newDeckNameDraft = "";
      let renderScope: AbortController | null = null;
      let loadGen = 0;

      function releaseImage(): void {
        if (acquiredImage) {
          acquiredImage.release();
          acquiredImage = null;
          acquiredImageId = null;
        }
      }

      if (tool.state === "input-streaming" || tool.state === "input-available") {
        const header = el("div", "io-proposal-header");
        header.append(
          el("span", "io-proposal-title", "Képkitakarás elemzése…"),
          el("span", "io-proposal-badge io-badge-pending", "Folyamatban"),
        );
        const desc = el(
          "p",
          "io-muted io-proposal-msg",
          "Az AI Vision modell éppen azonosítja a képen található feliratokat és maszkokat.",
        );
        root.append(header, desc);
        return () => {
          tool.signal.removeEventListener("abort", abort);
          ctx.signal.removeEventListener("abort", abort);
          scope.abort();
          root.remove();
        };
      }

      if (tool.state === "output-error" || tool.result?.isError) {
        const header = el("div", "io-proposal-header");
        header.append(
          el("span", "io-proposal-title", "Képkitakarás sikertelen"),
          el("span", "io-proposal-badge io-badge-error", "Hiba"),
        );
        const errText =
          tool.errorText?.trim() ||
          "Nem sikerült elkészíteni a képkitakarásos kártyajavaslatot.";
        root.append(header, el("p", "io-error io-proposal-msg", errText));
        return () => {
          tool.signal.removeEventListener("abort", abort);
          ctx.signal.removeEventListener("abort", abort);
          scope.abort();
          root.remove();
        };
      }

      const details = extractProposalDetails(tool);
      if (!details) {
        root.append(
          el("p", "io-muted io-proposal-msg", "A képkitakarásos javaslat részletei nem olvashatók ki."),
        );
        return () => {
          tool.signal.removeEventListener("abort", abort);
          ctx.signal.removeEventListener("abort", abort);
          scope.abort();
          root.remove();
        };
      }

      const proposalId = details.proposalId;
      newDeckNameDraft = details.suggestedDeckName ?? "Általános";

      function renderCard(): void {
        if (signal.aborted) return;
        renderScope?.abort();
        renderScope = new AbortController();
        const rs = renderScope.signal;
        root.replaceChildren();

        if (!currentData) {
          const header = el("div", "io-proposal-header");
          header.append(el("span", "io-proposal-title", details!.title));
          if (cardError) {
            header.append(el("span", "io-proposal-badge io-badge-muted", "Nem elérhető"));
            root.append(header, el("p", "io-muted io-proposal-msg", cardError));
          } else {
            header.append(el("span", "io-proposal-badge io-badge-pending", "Betöltés…"));
            root.append(header, el("p", "io-muted io-proposal-msg", "Javaslat betöltése…"));
          }
          return;
        }

        const { proposal, decks } = currentData;

        // Compact dismissed view
        if (proposal.status === "dismissed") {
          const bar = el("div", "io-proposal-dismissed");
          const left = el("div", "io-proposal-dismissed-info");
          left.append(
            el("span", "io-proposal-title", proposal.title),
            el("span", "io-proposal-badge io-badge-muted", "Elvetve"),
          );
          const btnRegen = el("button", "io-btn io-btn-sm", busy ? "Újragenerálás…" : "Újragenerálás");
          btnRegen.type = "button";
          btnRegen.disabled = busy;
          btnRegen.addEventListener("click", () => void handleRegenerate(), { signal: rs });
          bar.append(left, btnRegen);
          root.append(bar);
          if (cardError) {
            const errP = el("p", "io-error io-proposal-msg", cardError);
            errP.setAttribute("role", "alert");
            root.append(errP);
          }
          return;
        }

        // Header
        const header = el("div", "io-proposal-header");
        const titleWrap = el("div", "io-proposal-title-wrap");
        titleWrap.append(
          el("span", "io-proposal-title", proposal.title),
          el(
            "span",
            "io-muted io-proposal-meta",
            `${proposal.masks.length} maszk · ${proposal.mode === "hide-all-guess-one" ? "Mindet takar" : "Egyet takar"} · ${proposal.modelUsed}`,
          ),
        );
        const badge = el(
          "span",
          `io-proposal-badge ${proposal.status === "saved" ? "io-badge-saved" : "io-badge-pending"}`,
          proposal.status === "saved" ? "Mentve pakliba" : "Előnézet",
        );
        header.append(titleWrap, badge);
        root.append(header);

        // Preview image + static SVG overlay (non-interactive, does not hijack chat scroll)
        const preview = el("div", "io-proposal-preview");
        preview.style.aspectRatio = `${Math.max(1, proposal.imageWidth)} / ${Math.max(1, proposal.imageHeight)}`;
        if (acquiredImage && acquiredImageId === proposal.imageId) {
          const img = el("img", "io-proposal-img");
          img.src = acquiredImage.url;
          img.alt = proposal.title;
          preview.append(img);
        } else {
          preview.append(el("span", "io-muted", "Kép betöltése…"));
        }
        preview.append(buildStaticOverlaySvg(proposal.imageWidth, proposal.imageHeight, proposal.masks));
        root.append(preview);

        if (cardError) {
          const errP = el("p", "io-error io-proposal-msg", cardError);
          errP.setAttribute("role", "alert");
          root.append(errP);
        }

        // Action area by status
        if (proposal.status === "saved") {
          const savedDeck = decks.find((d) => d.id === proposal.savedDeckId);
          if (savedDeck) {
            root.append(el("p", "io-muted io-proposal-msg", `Mentve ide: ${savedDeck.name}`));
          }
          const actions = el("div", "io-proposal-actions");
          if (proposal.savedNoteId) {
            const noteId = proposal.savedNoteId;
            const btnEdit = el("button", "io-btn io-btn-sm", "Megnyitás szerkesztőben");
            btnEdit.type = "button";
            btnEdit.addEventListener(
              "click",
              () => openStudioWithIntent({ kind: "edit-note", noteId }),
              { signal: rs },
            );

            const btnPractice = el("button", "io-btn io-btn-sm io-btn-primary", "Gyakorlás");
            btnPractice.type = "button";
            btnPractice.addEventListener(
              "click",
              () => openStudioWithIntent({ kind: "review-note", noteId, mode: "practice" }),
              { signal: rs },
            );

            actions.append(btnPractice, btnEdit);
          }
          root.append(actions);
          return;
        }

        // Pending controls: deck selector + optional new deck input + action buttons
        const deckControls = el("div", "io-proposal-deck-row");
        const deckLabel = el("label", "io-proposal-deck-label");
        deckLabel.append(el("span", "io-label", "Pakli:"));
        const deckSelect = el("select", "io-input io-proposal-select");
        deckSelect.disabled = busy;
        for (const d of decks) {
          const opt = el("option", undefined, d.name);
          opt.value = d.id;
          deckSelect.append(opt);
        }
        const newOpt = el("option", undefined, "+ Új pakli létrehozása…");
        newOpt.value = NEW_DECK_OPTION;
        deckSelect.append(newOpt);

        if (!selectedDeckValue) {
          selectedDeckValue = currentData.defaultDeckId ?? NEW_DECK_OPTION;
        } else if (
          selectedDeckValue !== NEW_DECK_OPTION &&
          !decks.some((d) => d.id === selectedDeckValue)
        ) {
          selectedDeckValue = currentData.defaultDeckId ?? NEW_DECK_OPTION;
        }
        deckSelect.value = selectedDeckValue;

        const newDeckInput = el("input", "io-input io-proposal-new-deck");
        newDeckInput.type = "text";
        newDeckInput.maxLength = 120;
        newDeckInput.placeholder = "Új pakli neve…";
        newDeckInput.value = newDeckNameDraft;
        newDeckInput.hidden = selectedDeckValue !== NEW_DECK_OPTION;
        newDeckInput.disabled = busy;

        deckSelect.addEventListener(
          "change",
          () => {
            selectedDeckValue = deckSelect.value;
            newDeckInput.hidden = selectedDeckValue !== NEW_DECK_OPTION;
          },
          { signal: rs },
        );
        newDeckInput.addEventListener(
          "input",
          () => {
            newDeckNameDraft = newDeckInput.value;
          },
          { signal: rs },
        );

        deckLabel.append(deckSelect);
        deckControls.append(deckLabel, newDeckInput);
        root.append(deckControls);

        const actions = el("div", "io-proposal-actions");
        const btnSave = el(
          "button",
          "io-btn io-btn-sm io-btn-primary",
          busy ? "Feldolgozás…" : "Mentés pakliba",
        );
        btnSave.type = "button";
        btnSave.disabled = busy;
        btnSave.addEventListener("click", () => void handleCommit(), { signal: rs });

        const btnStudio = el("button", "io-btn io-btn-sm", "Szerkesztés stúdióban");
        btnStudio.type = "button";
        btnStudio.disabled = busy;
        btnStudio.addEventListener(
          "click",
          () => openStudioWithIntent({ kind: "edit-proposal", proposalId: proposal.id }),
          { signal: rs },
        );

        const btnRegen = el("button", "io-btn io-btn-sm", "Újragenerálás");
        btnRegen.type = "button";
        btnRegen.disabled = busy;
        btnRegen.addEventListener("click", () => void handleRegenerate(), { signal: rs });

        const btnDismiss = el("button", "io-btn io-btn-sm io-btn-danger", "Elvetés");
        btnDismiss.type = "button";
        btnDismiss.disabled = busy;
        btnDismiss.addEventListener("click", () => void handleDismiss(), { signal: rs });

        actions.append(btnSave, btnStudio, btnRegen, btnDismiss);
        root.append(actions);
      }

      async function ensureImage(proposal: OcclusionProposal): Promise<void> {
        if (acquiredImage && acquiredImageId === proposal.imageId) return;
        const gen = loadGen;
        try {
          const nextImg = await imageCache.acquireImageUrl(proposal.imageId);
          if (signal.aborted || gen !== loadGen) {
            nextImg.release();
            return;
          }
          releaseImage();
          acquiredImage = nextImg;
          acquiredImageId = proposal.imageId;
          renderCard();
        } catch {
          // Keep preview fallback text if image fetch fails
        }
      }

      async function loadProposal(): Promise<void> {
        if (signal.aborted || busy) return;
        const gen = ++loadGen;
        try {
          const data = await ctx.call<GetProposalResult>("get-proposal", { proposalId });
          if (signal.aborted || gen !== loadGen || busy) return;
          currentData = data;
          cardError = "";
          if (data.proposal.suggestedDeckName && !newDeckNameDraft) {
            newDeckNameDraft = data.proposal.suggestedDeckName;
          }
          renderCard();
          void ensureImage(data.proposal);
        } catch (cause) {
          if (signal.aborted || gen !== loadGen || busy) return;
          currentData = null;
          cardError = errorMessage(cause);
          renderCard();
        }
      }

      async function handleCommit(): Promise<void> {
        if (busy || signal.aborted || !currentData) return;
        loadGen += 1;
        busy = true;
        cardError = "";
        renderCard();
        try {
          const payload: Record<string, unknown> = { proposalId };
          if (selectedDeckValue === NEW_DECK_OPTION) {
            const trimmed = newDeckNameDraft.trim();
            if (!trimmed) throw new Error("Add meg az új pakli nevét.");
            payload.newDeckName = trimmed;
          } else if (selectedDeckValue) {
            payload.deckId = selectedDeckValue;
          }
          const res = await ctx.call<CommitProposalResult>("commit-proposal", payload);
          if (signal.aborted) return;
          onStateUpdated(res.state);
          currentData = {
            proposal: res.proposal,
            decks: res.state.decks,
            defaultDeckId: res.deckId,
          };
        } catch (cause) {
          cardError = errorMessage(cause);
        } finally {
          loadGen += 1;
          busy = false;
          if (!signal.aborted) {
            renderCard();
            if (currentData && currentData.proposal.status !== "dismissed") {
              void ensureImage(currentData.proposal);
            }
          }
        }
      }

      async function handleRegenerate(): Promise<void> {
        if (busy || signal.aborted) return;
        loadGen += 1;
        busy = true;
        cardError = "";
        renderCard();
        try {
          const res = await ctx.call<RegenerateProposalResult>("regenerate-proposal", { proposalId });
          if (signal.aborted) return;
          if (currentData) {
            currentData = { ...currentData, proposal: res.proposal };
          }
        } catch (cause) {
          cardError = errorMessage(cause);
        } finally {
          loadGen += 1;
          busy = false;
          if (!signal.aborted) {
            renderCard();
            if (currentData && currentData.proposal.status !== "dismissed") {
              void ensureImage(currentData.proposal);
            }
          }
        }
      }

      async function handleDismiss(): Promise<void> {
        if (busy || signal.aborted) return;
        loadGen += 1;
        busy = true;
        cardError = "";
        renderCard();
        try {
          const res = await ctx.call<DismissProposalResult>("dismiss-proposal", { proposalId });
          if (signal.aborted) return;
          if (currentData) {
            currentData = { ...currentData, proposal: res.proposal };
          }
        } catch (cause) {
          cardError = errorMessage(cause);
        } finally {
          loadGen += 1;
          busy = false;
          if (!signal.aborted) {
            renderCard();
          }
        }
      }

      const unsubNotif = ctx.onNotification((event) => {
        if (
          !signal.aborted &&
          (!event.pluginId || event.pluginId === ctx.manifest.id) &&
          event.topic === "changed" &&
          !busy
        ) {
          void loadProposal();
        }
      });

      renderCard();
      void loadProposal();

      return () => {
        unsubNotif();
        renderScope?.abort();
        tool.signal.removeEventListener("abort", abort);
        ctx.signal.removeEventListener("abort", abort);
        scope.abort();
        releaseImage();
        root.remove();
      };
    },
  };
}
