import crypto from "node:crypto";
import type {
  PluginBackendContext,
  PluginInference,
  PluginLearningData,
} from "learnharness-plugin-api";
import { registerOcclusionAgentContributions } from "./agent-tools.ts";
import { buildAnkiExportZip } from "./anki-export.ts";
import {
  MAX_EXTERNAL_KEY_LEN,
  MAX_TITLE_LEN,
  resolveCardMode,
  syncNoteCards,
  validateMasks,
  validateNoteMetadata,
  validateRecognitionContent,
} from "./geometry.ts";
import { resolveImageSource, type ResolveImageSourceInput } from "./image-sources.ts";
import {
  decodeAndValidateBase64Image,
  deleteImageFile,
  readImageDimensions,
  readOwnedImage,
  UUID_RE,
  writeImageAtomic,
} from "./image-store.ts";
import {
  canIntroduceNewCard,
  countNewIntroducedToday,
  dayBounds,
  isDue,
  previewIntervalsMs,
  rate,
  studyDay,
} from "./scheduler.ts";
import { isImageReferenced, JsonStore, pruneProposals } from "./store.ts";
import type {
  AiSettings,
  CancelDetectResult,
  CardMode,
  CommitProposalInput,
  CommitProposalResult,
  DeckStats,
  DetectMasksInput,
  DetectMasksResult,
  DismissProposalResult,
  ExportAnkiResult,
  FsrsSettings,
  GetProposalResult,
  GlobalStats,
  ImageExt,
  ImageMime,
  ImagePayload,
  ImportBatchInput,
  ImportBatchResult,
  ListVisionModelsResult,
  NextReviewResult,
  OcclusionCard,
  OcclusionDeck,
  OcclusionMask,
  OcclusionMode,
  OcclusionNote,
  OcclusionProposal,
  PracticeQueueItem,
  PracticeQueueResult,
  ProposalToolDetails,
  RateCardResult,
  Rating,
  RecognitionField,
  RegenerateProposalInput,
  RegenerateProposalResult,
  SaveNoteInput,
  SaveNoteResult,
  StateSnapshot,
  StoreState,
} from "./types.ts";
import {
  detectOcclusionMasks,
  listEligibleVisionModels,
  MAX_FOCUS_LEN,
  resolveActiveVisionDefault,
} from "./vision.ts";

const MAX_TICKETS = 200;
const VALID_MODES = new Set<OcclusionMode>(["hide-all-guess-one", "hide-one-guess-one"]);
const ALLOWED_IMPORT_MIMES = new Set<ImageMime>(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const IMPORT_BATCH_MIN_ITEMS = 1;
export const IMPORT_BATCH_MAX_ITEMS = 10;
export const IMPORT_BATCH_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const IMPORT_BATCH_MAX_RAW_BASE64 = 17_000_000;

function recognitionFieldsEqual(
  a: readonly RecognitionField[] | undefined,
  b: readonly RecognitionField[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i]!.label !== right[i]!.label || left[i]!.value !== right[i]!.value) {
      return false;
    }
  }
  return true;
}

function computeNoteMetadataUpdate(
  existingNote: OcclusionNote,
  item: { title: string; recognitionFields: RecognitionField[]; rawNote?: string },
): {
  title: string;
  note: string | undefined;
  recognitionFields: RecognitionField[] | undefined;
  changed: boolean;
} {
  const existingMode = resolveCardMode(existingNote.cardMode);
  const nextRecognitionFields =
    existingMode === "recognition" && item.recognitionFields.length > 0
      ? item.recognitionFields
      : undefined;
  const nextNote =
    existingMode === "recognition" && !nextRecognitionFields && !item.rawNote
      ? item.title
      : item.rawNote;

  const changed =
    existingNote.title !== item.title ||
    (existingNote.note ?? undefined) !== (nextNote ?? undefined) ||
    !recognitionFieldsEqual(existingNote.recognitionFields, nextRecognitionFields);

  return {
    title: item.title,
    note: nextNote,
    recognitionFields: nextRecognitionFields,
    changed,
  };
}

function applyNoteMetadataUpdate(
  existingNote: OcclusionNote,
  update: { title: string; note: string | undefined; recognitionFields: RecognitionField[] | undefined },
  updatedAt: number,
): void {
  existingNote.title = update.title;
  if (update.note !== undefined) {
    existingNote.note = update.note;
  } else {
    delete existingNote.note;
  }
  if (update.recognitionFields !== undefined) {
    existingNote.recognitionFields = update.recognitionFields.map((f) => ({ ...f }));
  } else {
    delete existingNote.recognitionFields;
  }
  existingNote.updatedAt = updatedAt;
}

function validateOptionalExternalKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new Error("Az externalKey csak szöveg lehet.");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_EXTERNAL_KEY_LEN || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Érvénytelen externalKey (1–${MAX_EXTERNAL_KEY_LEN} nyomtatható karakter).`);
  }
  return trimmed;
}

interface ActiveTicket {
  cardId: string;
  reps: number;
  deckId: string;
  noteUpdatedAt: number;
  studyDay: string;
}

export interface BackendServiceOptions {
  clock?: () => number;
  store?: JsonStore;
  onChanged?: () => void;
  inference?: PluginInference;
  learning?: PluginLearningData;
  activationSignal?: AbortSignal;
}

function asRecord(input: unknown, name: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Invalid input for ${name}`);
  }
  return input as Record<string, unknown>;
}

function validateDeckName(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("A pakli neve kötelező.");
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 120) {
    throw new Error("A pakli neve 1–120 karakter lehet.");
  }
  return trimmed;
}

function validateNewLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 10_000) {
    throw new Error("A napi új kártya limit 0–10000 közötti egész szám lehet.");
  }
  return raw;
}

function validateStepsArray(raw: unknown, label: string): number[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
    throw new Error(`${label}: legalább 1, legfeljebb 20 egész perc szükséges.`);
  }
  const steps: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== "number" || !Number.isInteger(val) || val <= 0 || val >= 1440) {
      throw new Error(`${label}: minden lépés 1 és 1439 közötti egész perc lehet.`);
    }
    if (i > 0 && val <= steps[i - 1]!) {
      throw new Error(`${label}: a lépéseknek szigorúan növekvő sorrendben kell állniuk.`);
    }
    steps.push(val);
  }
  return steps;
}

function validateOptionalFocus(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new Error("A fókusz szöveges mező lehet.");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_FOCUS_LEN) {
    throw new Error(`A fókusz legfeljebb ${MAX_FOCUS_LEN} karakter lehet.`);
  }
  return trimmed;
}

function queueImageRemovalIfUnreferenced(
  draft: StoreState,
  imageId: string,
  imageExt: ImageExt,
): void {
  if (isImageReferenced(draft, imageId)) return;
  const exists = draft.pendingImageRemovals.some(
    (item) => item.imageId === imageId && item.imageExt === imageExt,
  );
  if (!exists) {
    draft.pendingImageRemovals.push({ imageId, imageExt });
  }
}

function computeStreakDays(logs: StoreState["logs"], now: number, dayStart: number): number {
  if (logs.length === 0) return 0;
  const activeDays = new Set<string>();
  for (const l of logs) activeDays.add(l.studyDay);

  let streak = 0;
  let cursor = now;
  const today = studyDay(now, dayStart);
  if (!activeDays.has(today)) {
    cursor = now - 86_400_000;
  }
  for (let i = 0; i < 3650; i++) {
    const d = studyDay(cursor - i * 86_400_000, dayStart);
    if (activeDays.has(d)) streak += 1;
    else break;
  }
  return streak;
}

function considerNextDue(current: number | null, candidate: number): number {
  return current === null || candidate < current ? candidate : current;
}

function nonDueCardNextDueAt(card: OcclusionCard, rollover: number): number {
  if (card.schedule.state === 2 && card.schedule.dueDay) {
    return Math.max(card.schedule.due, rollover);
  }
  return card.schedule.due;
}

function buildSnapshot(state: StoreState, now: number): StateSnapshot {
  const { settings, aiSettings, decks, notes, cards, logs } = state;
  const today = studyDay(now, settings.dayStart);
  const rollover = dayBounds(now, settings.dayStart).end;
  const byDeck: Record<string, DeckStats> = {};
  const deckMap = new Map<string, OcclusionDeck>();
  const noteIds = new Set<string>(notes.map((n) => n.id));

  for (const deck of decks) {
    deckMap.set(deck.id, deck);
    const introToday = countNewIntroducedToday(logs, deck.id, today);
    byDeck[deck.id] = {
      deckId: deck.id,
      totalNotes: 0,
      totalCards: 0,
      dueCount: 0,
      newAvailable: Math.max(0, deck.newLimit - introToday),
      learningCount: 0,
      reviewCount: 0,
      relearningCount: 0,
      nextDueAt: null,
    };
  }

  for (const note of notes) {
    const ds = byDeck[note.deckId];
    if (ds) ds.totalNotes += 1;
  }

  const stateCounts = { new: 0, learning: 0, review: 0, relearning: 0 };
  const newCardsPerDeck = new Map<string, number>();

  for (const card of cards) {
    const ds = byDeck[card.deckId];
    if (ds) ds.totalCards += 1;
    const hasNote = noteIds.has(card.noteId);
    if (card.schedule.state === 0) {
      stateCounts.new += 1;
      if (hasNote) {
        newCardsPerDeck.set(card.deckId, (newCardsPerDeck.get(card.deckId) ?? 0) + 1);
      }
    } else if (card.schedule.state === 1) {
      stateCounts.learning += 1;
      if (ds) ds.learningCount += 1;
      if (ds && hasNote) {
        if (isDue(card.schedule, now, settings.dayStart)) ds.dueCount += 1;
        else ds.nextDueAt = considerNextDue(ds.nextDueAt ?? null, nonDueCardNextDueAt(card, rollover));
      }
    } else if (card.schedule.state === 2) {
      stateCounts.review += 1;
      if (ds) ds.reviewCount += 1;
      if (ds && hasNote) {
        if (isDue(card.schedule, now, settings.dayStart)) ds.dueCount += 1;
        else ds.nextDueAt = considerNextDue(ds.nextDueAt ?? null, nonDueCardNextDueAt(card, rollover));
      }
    } else {
      stateCounts.relearning += 1;
      if (ds) ds.relearningCount += 1;
      if (ds && hasNote) {
        if (isDue(card.schedule, now, settings.dayStart)) ds.dueCount += 1;
        else ds.nextDueAt = considerNextDue(ds.nextDueAt ?? null, nonDueCardNextDueAt(card, rollover));
      }
    }
  }

  let totalDue = 0;
  let globalNextDueAt: number | null = null;
  for (const deck of decks) {
    const ds = byDeck[deck.id]!;
    const newInDeck = newCardsPerDeck.get(deck.id) ?? 0;
    const effectiveNew = Math.min(newInDeck, ds.newAvailable);
    ds.newAvailable = effectiveNew;
    ds.dueCount += effectiveNew;
    totalDue += ds.dueCount;
    if (deck.newLimit > 0 && newInDeck > 0 && ds.newAvailable === 0) {
      ds.nextDueAt = considerNextDue(ds.nextDueAt ?? null, rollover);
    }
    if (ds.nextDueAt != null) {
      globalNextDueAt = considerNextDue(globalNextDueAt, ds.nextDueAt);
    }
  }

  let reviewedToday = 0;
  for (const l of logs) {
    if (l.studyDay === today) reviewedToday += 1;
  }

  const stats: GlobalStats = {
    byDeck,
    totalDue,
    totalCards: cards.length,
    totalNotes: notes.length,
    reviewedToday,
    streakDays: computeStreakDays(logs, now, settings.dayStart),
    stateCounts,
    nextDueAt: globalNextDueAt,
  };

  return {
    revision: state.revision,
    settings: state.settings,
    aiSettings: state.aiSettings,
    decks: state.decks,
    notes: state.notes,
    cards: state.cards,
    stats,
  };
}

export function createBackendService(dataDir: string, options: BackendServiceOptions = {}) {
  const clock = options.clock ?? (() => Date.now());
  const store = options.store ?? new JsonStore(dataDir);
  const notify = options.onChanged ?? (() => undefined);
  const inference = options.inference;
  const learning = options.learning;
  const activationSignal = options.activationSignal;
  const tickets = new Map<string, ActiveTicket>();
  const activeDetections = new Map<string, AbortController>();

  function abortAllDetections(): void {
    for (const [, controller] of activeDetections) {
      controller.abort(new Error("A plugin leállt, a képelemzés megszakítva."));
    }
    activeDetections.clear();
  }

  if (activationSignal) {
    if (activationSignal.aborted) {
      abortAllDetections();
    } else {
      activationSignal.addEventListener("abort", abortAllDetections, { once: true });
    }
  }

  function requireInference(): PluginInference {
    if (!inference) {
      throw new Error("A Vision AI szolgáltatás jelenleg nem érhető el ebben a futási környezetben.");
    }
    return inference;
  }

  function requireLearning(): PluginLearningData {
    if (!learning) {
      throw new Error("A chat-adatok elérése jelenleg nem elérhető ebben a futási környezetben.");
    }
    return learning;
  }

  function findOwnedImageMeta(
    state: StoreState,
    imageId: string,
  ): { imageId: string; imageExt: ImageExt; imageMime: ImageMime; imageWidth: number; imageHeight: number } | null {
    const note = state.notes.find((n) => n.imageId === imageId);
    if (note) {
      return {
        imageId: note.imageId,
        imageExt: note.imageExt,
        imageMime: note.imageMime,
        imageWidth: note.imageWidth,
        imageHeight: note.imageHeight,
      };
    }
    const prop = state.proposals.find((p) => p.imageId === imageId);
    if (prop) {
      return {
        imageId: prop.imageId,
        imageExt: prop.imageExt,
        imageMime: prop.imageMime,
        imageWidth: prop.imageWidth,
        imageHeight: prop.imageHeight,
      };
    }
    return null;
  }

  function putTicket(ticketId: string, ticket: ActiveTicket): void {
    if (tickets.size >= MAX_TICKETS) {
      const oldestKey = tickets.keys().next().value;
      if (oldestKey !== undefined) tickets.delete(oldestKey);
    }
    tickets.set(ticketId, ticket);
  }

  async function getState(): Promise<StateSnapshot> {
    return buildSnapshot(store.getState(), clock());
  }

  async function createDeck(rawInput: unknown): Promise<StateSnapshot> {
    const input = asRecord(rawInput, "create-deck");
    const name = validateDeckName(input.name);
    const now = clock();
    await store.change((draft) => {
      const newLimit =
        input.newLimit !== undefined ? validateNewLimit(input.newLimit) : draft.settings.defaultNewLimit;
      draft.decks.push({
        id: crypto.randomUUID(),
        name,
        newLimit,
        createdAt: now,
        updatedAt: now,
      });
    });
    notify();
    return buildSnapshot(store.getState(), clock());
  }

  async function saveDeck(rawInput: unknown): Promise<StateSnapshot> {
    const input = asRecord(rawInput, "save-deck");
    if (typeof input.id !== "string" || !input.id) {
      throw new Error("Pakli azonosító kötelező.");
    }
    const name = input.name !== undefined ? validateDeckName(input.name) : undefined;
    const newLimit = input.newLimit !== undefined ? validateNewLimit(input.newLimit) : undefined;
    const now = clock();

    await store.change((draft) => {
      const deck = draft.decks.find((d) => d.id === input.id);
      if (!deck) throw new Error("A megadott pakli nem található.");
      if (name !== undefined) deck.name = name;
      if (newLimit !== undefined) deck.newLimit = newLimit;
      deck.updatedAt = now;
    });
    notify();
    return buildSnapshot(store.getState(), clock());
  }

  async function deleteDeck(rawInput: unknown): Promise<StateSnapshot> {
    const input = asRecord(rawInput, "delete-deck");
    if (typeof input.id !== "string" || !input.id) {
      throw new Error("Pakli azonosító kötelező.");
    }
    await store.change((draft) => {
      const idx = draft.decks.findIndex((d) => d.id === input.id);
      if (idx === -1) throw new Error("A megadott pakli nem található.");
      draft.decks.splice(idx, 1);

      const removedNoteIds = new Set<string>();
      const removedImages: Array<{ imageId: string; imageExt: ImageExt }> = [];
      draft.notes = draft.notes.filter((note) => {
        if (note.deckId === input.id) {
          removedNoteIds.add(note.id);
          removedImages.push({ imageId: note.imageId, imageExt: note.imageExt });
          return false;
        }
        return true;
      });
      for (const img of removedImages) {
        queueImageRemovalIfUnreferenced(draft, img.imageId, img.imageExt);
      }
      draft.cards = draft.cards.filter((card) => card.deckId !== input.id && !removedNoteIds.has(card.noteId));
      // ReviewLog is append-only and never deleted.
    });
    await store.flushPendingImageRemovals();
    notify();
    return buildSnapshot(store.getState(), clock());
  }

  async function saveNote(rawInput: unknown): Promise<SaveNoteResult> {
    const input = asRecord(rawInput, "save-note") as unknown as SaveNoteInput;
    if (typeof input.deckId !== "string" || !input.deckId) {
      throw new Error("A pakli kiválasztása kötelező.");
    }
    const cardMode: CardMode = resolveCardMode(input.cardMode);
    const resolvedMode: OcclusionMode =
      input.mode === undefined && cardMode === "recognition"
        ? "hide-all-guess-one"
        : input.mode;
    if (!VALID_MODES.has(resolvedMode)) {
      throw new Error("Érvénytelen kitakarási mód.");
    }

    const proposalId =
      typeof input.proposalId === "string" && input.proposalId.trim()
        ? input.proposalId.trim()
        : undefined;

    const rawMasks = cardMode === "recognition" && input.masks === undefined ? [] : input.masks;
    const normalizedMasks = validateMasks(rawMasks, cardMode);
    const hasNoteProp =
      Object.prototype.hasOwnProperty.call(input, "note") && input.note !== undefined;
    const recContent =
      cardMode === "recognition"
        ? validateRecognitionContent(input.recognitionFields, input.note)
        : validateRecognitionContent(undefined, input.note, { allowEmpty: true });
    const externalKey = validateOptionalExternalKey(input.externalKey);

    const current = store.getState();
    const deck = current.decks.find((d) => d.id === input.deckId);
    if (!deck) throw new Error("A kiválasztott pakli nem található.");

    const existingNote = input.id ? current.notes.find((n) => n.id === input.id) ?? null : null;
    if (input.id && !existingNote) {
      throw new Error("A szerkesztendő kártya nem található.");
    }
    if (existingNote && proposalId) {
      throw new Error("Meglévő kártya frissítésekor nem adható meg proposalId.");
    }

    let sourceProposal: OcclusionProposal | null = null;
    if (!existingNote && proposalId) {
      sourceProposal = current.proposals.find((p) => p.id === proposalId) ?? null;
      if (!sourceProposal) {
        throw new Error("A hivatkozott kártyajavaslat nem található.");
      }
      if (sourceProposal.status !== "pending") {
        throw new Error(
          sourceProposal.status === "saved"
            ? "Ez a kártyajavaslat már mentve lett."
            : "Ez a kártyajavaslat el lett vetve, nem menthető.",
        );
      }
    }

    if (!existingNote && !input.image && !sourceProposal) {
      throw new Error("Új kártyához kép megadása kötelező.");
    }

    const width = input.image
      ? input.image.width
      : existingNote
        ? existingNote.imageWidth
        : sourceProposal!.imageWidth;
    const height = input.image
      ? input.image.height
      : existingNote
        ? existingNote.imageHeight
        : sourceProposal!.imageHeight;
    const meta = validateNoteMetadata(input.title, width, height);

    let writtenImage: { imageId: string; ext: ImageExt; mime: ImageMime } | null = null;
    if (input.image) {
      writtenImage = writeImageAtomic(dataDir, input.image.base64);
    }

    const now = clock();
    const noteId = existingNote ? existingNote.id : crypto.randomUUID();

    try {
      await store.change((draft) => {
        const draftDeck = draft.decks.find((d) => d.id === input.deckId);
        if (!draftDeck) throw new Error("A kiválasztott pakli nem található.");

        const prevIdx = existingNote ? draft.notes.findIndex((n) => n.id === existingNote.id) : -1;
        if (existingNote && prevIdx === -1) {
          throw new Error("A szerkesztendő kártya időközben törlődött.");
        }
        const prevNote = prevIdx >= 0 ? draft.notes[prevIdx]! : null;

        let draftProposal: OcclusionProposal | null = null;
        if (!prevNote && proposalId) {
          draftProposal = draft.proposals.find((p) => p.id === proposalId) ?? null;
          if (!draftProposal) {
            throw new Error("A hivatkozott kártyajavaslat időközben törlődött.");
          }
          if (draftProposal.status !== "pending") {
            throw new Error(
              draftProposal.status === "saved"
                ? "Ez a kártyajavaslat már mentve lett."
                : "Ez a kártyajavaslat időközben el lett vetve.",
            );
          }
        }

        const existingNoteCards = draft.cards.filter((c) => c.noteId === noteId);
        const synced = syncNoteCards(
          prevNote,
          normalizedMasks,
          existingNoteCards,
          input.deckId,
          now,
          noteId,
          undefined,
          cardMode,
        );

        const imageId = writtenImage
          ? writtenImage.imageId
          : prevNote
            ? prevNote.imageId
            : draftProposal!.imageId;
        const imageExt = writtenImage
          ? writtenImage.ext
          : prevNote
            ? prevNote.imageExt
            : draftProposal!.imageExt;
        const imageMime = writtenImage
          ? writtenImage.mime
          : prevNote
            ? prevNote.imageMime
            : draftProposal!.imageMime;
        const imageWidth = writtenImage
          ? meta.imageWidth
          : prevNote
            ? prevNote.imageWidth
            : draftProposal!.imageWidth;
        const imageHeight = writtenImage
          ? meta.imageHeight
          : prevNote
            ? prevNote.imageHeight
            : draftProposal!.imageHeight;

        const effectiveExternalKey = externalKey ?? prevNote?.externalKey;
        const effectiveNote =
          cardMode === "occlusion" && prevNote && !hasNoteProp ? prevNote.note : recContent.note;
        const nextNote: OcclusionNote = {
          id: noteId,
          deckId: input.deckId,
          title: meta.title,
          imageId,
          imageExt,
          imageMime,
          imageWidth,
          imageHeight,
          mode: resolvedMode,
          ...(cardMode === "recognition" ? { cardMode } : input.cardMode ? { cardMode } : {}),
          masks: synced.normalizedMasks,
          ...(cardMode === "recognition" && recContent.recognitionFields.length > 0
            ? { recognitionFields: recContent.recognitionFields }
            : {}),
          ...(effectiveNote !== undefined ? { note: effectiveNote } : {}),
          ...(effectiveExternalKey !== undefined ? { externalKey: effectiveExternalKey } : {}),
          createdAt: prevNote ? prevNote.createdAt : now,
          updatedAt: now,
        };

        if (prevIdx >= 0) {
          draft.notes[prevIdx] = nextNote;
        } else {
          draft.notes.push(nextNote);
        }

        if (prevNote && writtenImage && prevNote.imageId !== writtenImage.imageId) {
          queueImageRemovalIfUnreferenced(draft, prevNote.imageId, prevNote.imageExt);
        }

        if (draftProposal) {
          draftProposal.status = "saved";
          draftProposal.savedNoteId = noteId;
          draftProposal.savedDeckId = input.deckId;
          draftProposal.updatedAt = now;
        }

        draft.cards = [...draft.cards.filter((c) => c.noteId !== noteId), ...synced.nextCards];
      });
    } catch (error) {
      if (writtenImage) {
        deleteImageFile(dataDir, writtenImage.imageId, writtenImage.ext);
      }
      throw error;
    }

    await store.flushPendingImageRemovals();
    notify();
    return { noteId, state: buildSnapshot(store.getState(), clock()) };
  }

  async function deleteNote(rawInput: unknown): Promise<StateSnapshot> {
    const input = asRecord(rawInput, "delete-note");
    if (typeof input.id !== "string" || !input.id) {
      throw new Error("Kártya azonosító kötelező.");
    }
    await store.change((draft) => {
      const idx = draft.notes.findIndex((n) => n.id === input.id);
      if (idx === -1) throw new Error("A törlendő kártya nem található.");
      const [removed] = draft.notes.splice(idx, 1);
      if (removed) {
        queueImageRemovalIfUnreferenced(draft, removed.imageId, removed.imageExt);
      }
      draft.cards = draft.cards.filter((c) => c.noteId !== input.id);
    });
    await store.flushPendingImageRemovals();
    notify();
    return buildSnapshot(store.getState(), clock());
  }

  async function getImage(rawInput: unknown): Promise<ImagePayload> {
    const input = asRecord(rawInput, "get-image");
    const imageId = input.imageId;
    if (typeof imageId !== "string" || !UUID_RE.test(imageId)) {
      throw new Error("Invalid image UUID");
    }
    const state = store.getState();
    const owner = findOwnedImageMeta(state, imageId);
    if (!owner) {
      throw new Error("A kép nem található vagy nem tartozik aktív kártyához (tulajdonjog-ellenőrzés).");
    }
    const buf = readOwnedImage(dataDir, owner.imageId, owner.imageExt);
    return {
      imageId: owner.imageId,
      mime: owner.imageMime,
      base64: buf.toString("base64"),
    };
  }

  async function nextReview(rawInput: unknown = {}): Promise<NextReviewResult> {
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
    const deckId = typeof input.deckId === "string" && input.deckId ? input.deckId : undefined;
    const noteId = typeof input.noteId === "string" && input.noteId ? input.noteId : undefined;

    const now = clock();
    const state = store.getState();
    const { settings, decks, notes, cards, logs } = state;
    const today = studyDay(now, settings.dayStart);
    const rollover = dayBounds(now, settings.dayStart).end;

    const deckById = new Map(decks.map((d) => [d.id, d]));
    const noteById = new Map(notes.map((n) => [n.id, n]));
    const newRemainingByDeck = new Map<string, number>();
    for (const d of decks) {
      const used = countNewIntroducedToday(logs, d.id, today);
      newRemainingByDeck.set(d.id, Math.max(0, d.newLimit - used));
    }

    const learningDue: OcclusionCard[] = [];
    const reviewDueList: OcclusionCard[] = [];
    const newEligible: OcclusionCard[] = [];
    let nextDueAt: number | null = null;

    for (const card of cards) {
      if (deckId && card.deckId !== deckId) continue;
      if (noteId && card.noteId !== noteId) continue;
      if (!noteById.has(card.noteId)) continue;
      const deck = deckById.get(card.deckId);
      if (!deck) continue;

      if (card.schedule.state === 0) {
        if ((newRemainingByDeck.get(deck.id) ?? 0) > 0) {
          newEligible.push(card);
        } else if (deck.newLimit > 0) {
          nextDueAt = considerNextDue(nextDueAt, rollover);
        }
      } else if (isDue(card.schedule, now, settings.dayStart)) {
        if (card.schedule.state === 1 || card.schedule.state === 3) {
          learningDue.push(card);
        } else {
          reviewDueList.push(card);
        }
      } else {
        nextDueAt = considerNextDue(nextDueAt, nonDueCardNextDueAt(card, rollover));
      }
    }

    learningDue.sort((a, b) => a.schedule.due - b.schedule.due || (a.id < b.id ? -1 : 1));
    reviewDueList.sort((a, b) => a.schedule.due - b.schedule.due || (a.id < b.id ? -1 : 1));
    newEligible.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

    const cappedNew: OcclusionCard[] = [];
    const quotaLeft = new Map(newRemainingByDeck);
    for (const c of newEligible) {
      const rem = quotaLeft.get(c.deckId) ?? 0;
      if (rem > 0) {
        cappedNew.push(c);
        quotaLeft.set(c.deckId, rem - 1);
      }
    }

    const remainingDue = learningDue.length + reviewDueList.length + cappedNew.length;
    const chosen = learningDue[0] ?? reviewDueList[0] ?? cappedNew[0] ?? null;

    if (!chosen) {
      return { item: null, remainingDue: 0, nextDueAt };
    }

    const note = noteById.get(chosen.noteId)!;
    const ticketId = crypto.randomUUID();
    putTicket(ticketId, {
      cardId: chosen.id,
      reps: chosen.schedule.reps,
      deckId: chosen.deckId,
      noteUpdatedAt: note.updatedAt,
      studyDay: today,
    });

    const intervals = previewIntervalsMs(chosen.schedule, now, settings);
    return {
      item: {
        ticketId,
        card: chosen,
        note,
        intervals,
        remainingDue,
        studyDay: today,
      },
      remainingDue,
      nextDueAt: null,
    };
  }

  async function rateCard(rawInput: unknown): Promise<RateCardResult> {
    const input = asRecord(rawInput, "rate-card");

    if (Object.prototype.hasOwnProperty.call(input, "now") && input.now !== undefined) {
      throw new Error("A kliens oldali 'now' időbélyeg nem engedélyezett.");
    }

    const cardId = input.cardId;
    const rating = input.rating;
    const requestId = input.requestId;
    const ticketId = input.ticketId;

    if (typeof cardId !== "string" || cardId.length < 1 || cardId.length > 128) {
      throw new Error("Érvénytelen cardId.");
    }
    if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 4) {
      throw new Error("Az értékelés 1 és 4 közötti egész szám lehet.");
    }
    if (typeof requestId !== "string" || requestId.length < 1 || requestId.length > 128) {
      throw new Error("A requestId kötelező (1–128 karakter).");
    }
    if (typeof ticketId !== "string" || ticketId.length < 1 || ticketId.length > 128) {
      throw new Error("A ticketId kötelező (1–128 karakter).");
    }

    const validRating = rating as Rating;

    const preState = store.getState();
    const existingReq = preState.recentRateRequests.find((r) => r.requestId === requestId);
    if (existingReq) {
      if (
        existingReq.cardId === cardId &&
        existingReq.rating === validRating &&
        existingReq.ticketId === ticketId
      ) {
        return { deduplicated: true, state: buildSnapshot(preState, clock()) };
      }
      throw new Error("Eltérő payload ugyanazzal a requestId azonosítóval (conflict).");
    }

    const ticket = tickets.get(ticketId);
    if (!ticket) {
      throw new Error("Érvénytelen vagy lejárt ismétlési jegy (ticketId).");
    }
    if (ticket.cardId !== cardId) {
      throw new Error("A ticketId nem ehhez a kártyához tartozik.");
    }

    const now = clock();
    let deduplicated = false;

    await store.change((draft) => {
      const dup = draft.recentRateRequests.find((r) => r.requestId === requestId);
      if (dup) {
        if (dup.cardId === cardId && dup.rating === validRating && dup.ticketId === ticketId) {
          deduplicated = true;
          return;
        }
        throw new Error("Eltérő payload ugyanazzal a requestId azonosítóval (conflict).");
      }

      const card = draft.cards.find((c) => c.id === cardId);
      if (!card) throw new Error("A kártya már nem létezik.");
      const note = draft.notes.find((n) => n.id === card.noteId);
      if (!note) throw new Error("A kártyához tartozó kép már nem létezik.");
      const deck = draft.decks.find((d) => d.id === card.deckId);
      if (!deck) throw new Error("A kártya paklija már nem létezik.");

      const today = studyDay(now, draft.settings.dayStart);
      if (card.schedule.reps !== ticket.reps) {
        throw new Error("Elavult ismétlési jegy (a kártya már értékelve lett).");
      }
      if (card.deckId !== ticket.deckId) {
        throw new Error("Elavult ismétlési jegy (a kártya paklija megváltozott).");
      }
      if (note.updatedAt !== ticket.noteUpdatedAt) {
        throw new Error("Elavult ismétlési jegy (a kártya módosult azóta).");
      }
      if (today !== ticket.studyDay) {
        throw new Error("Elavult ismétlési jegy (új tanulási nap kezdődött).");
      }

      if (card.schedule.state === 0) {
        if (!canIntroduceNewCard(deck, draft.logs, today)) {
          throw new Error("Elérted a mai új kártya limitet ebben a pakliban.");
        }
      } else if (!isDue(card.schedule, now, draft.settings.dayStart)) {
        throw new Error("Ez a kártya még nem esedékes.");
      }

      const stateBefore = card.schedule.state;
      const nextSchedule = rate(card.schedule, validRating, now, draft.settings);
      card.schedule = nextSchedule;

      draft.logs.push({
        id: crypto.randomUUID(),
        cardId: card.id,
        noteId: note.id,
        deckId: deck.id,
        rating: validRating,
        stateBefore,
        stateAfter: nextSchedule.state,
        scheduledDays: nextSchedule.scheduled_days,
        elapsedDays: nextSchedule.elapsed_days,
        reviewedAt: now,
        studyDay: today,
      });

      draft.recentRateRequests.push({
        requestId,
        cardId,
        rating: validRating,
        ticketId,
        createdAt: now,
      });
    });

    if (!deduplicated) {
      tickets.delete(ticketId);
      notify();
    }

    return { deduplicated, state: buildSnapshot(store.getState(), clock()) };
  }

  async function getPracticeQueue(rawInput: unknown = {}): Promise<PracticeQueueResult> {
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
    const deckId = typeof input.deckId === "string" && input.deckId ? input.deckId : undefined;
    const noteId = typeof input.noteId === "string" && input.noteId ? input.noteId : undefined;

    const state = store.getState();
    const noteById = new Map(state.notes.map((n) => [n.id, n]));
    const items: PracticeQueueItem[] = [];

    for (const card of state.cards) {
      if (deckId && card.deckId !== deckId) continue;
      if (noteId && card.noteId !== noteId) continue;
      const note = noteById.get(card.noteId);
      if (!note) continue;
      items.push({ card, note });
    }

    items.sort((a, b) => {
      if (a.note.createdAt !== b.note.createdAt) return a.note.createdAt - b.note.createdAt;
      if (a.card.createdAt !== b.card.createdAt) return a.card.createdAt - b.card.createdAt;
      return a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0;
    });

    return { items };
  }

  async function saveSettings(rawInput: unknown): Promise<StateSnapshot> {
    const input = asRecord(rawInput, "save-settings");
    const patch: Partial<FsrsSettings> = {};
    const aiPatch: Partial<AiSettings> = {};

    if (input.retention !== undefined) {
      if (
        typeof input.retention !== "number" ||
        !Number.isFinite(input.retention) ||
        input.retention < 0.7 ||
        input.retention > 0.99
      ) {
        throw new Error("A célzott megőrzés 0.70 és 0.99 között lehet.");
      }
      patch.retention = input.retention;
    }
    if (input.learningSteps !== undefined) {
      patch.learningSteps = validateStepsArray(input.learningSteps, "Tanulási lépések");
    }
    if (input.relearningSteps !== undefined) {
      patch.relearningSteps = validateStepsArray(input.relearningSteps, "Újratanulási lépések");
    }
    if (input.dayStart !== undefined) {
      if (typeof input.dayStart !== "number" || !Number.isInteger(input.dayStart) || input.dayStart < 0 || input.dayStart > 23) {
        throw new Error("A nap kezdete 0 és 23 közötti egész óra lehet.");
      }
      patch.dayStart = input.dayStart;
    }
    if (input.defaultNewLimit !== undefined) {
      patch.defaultNewLimit = validateNewLimit(input.defaultNewLimit);
    }

    if (input.aiSettings !== undefined) {
      const aiObj = asRecord(input.aiSettings, "save-settings.aiSettings");
      if (Object.prototype.hasOwnProperty.call(aiObj, "visionModel")) {
        if (aiObj.visionModel === null) {
          aiPatch.visionModel = null;
        } else {
          const vm = asRecord(aiObj.visionModel, "save-settings.aiSettings.visionModel");
          if (
            typeof vm.provider !== "string" ||
            !vm.provider.trim() ||
            vm.provider.trim().length > 120 ||
            typeof vm.id !== "string" ||
            !vm.id.trim() ||
            vm.id.trim().length > 200
          ) {
            throw new Error("Érvénytelen Vision modell választás.");
          }
          const provider = vm.provider.trim();
          const id = vm.id.trim();
          if (provider === "claude-code") {
            throw new Error("A claude-code provider nem támogatott közvetlen Vision képelemzéshez.");
          }
          aiPatch.visionModel = { provider, id };
        }
      }
      if (Object.prototype.hasOwnProperty.call(aiObj, "autoDetectOnPaste")) {
        if (typeof aiObj.autoDetectOnPaste !== "boolean") {
          throw new Error("Az automatikus felismerés beállítása logikai érték lehet.");
        }
        aiPatch.autoDetectOnPaste = aiObj.autoDetectOnPaste;
      }
    }

    await store.change((draft) => {
      draft.settings = { ...draft.settings, ...patch };
      if (Object.keys(aiPatch).length > 0) {
        draft.aiSettings = { ...draft.aiSettings, ...aiPatch };
      }
    });
    notify();
    return buildSnapshot(store.getState(), clock());
  }

  async function listVisionModels(): Promise<ListVisionModelsResult> {
    const inf = requireInference();
    const catalog = await inf.catalog();
    return {
      models: listEligibleVisionModels(catalog),
      activeDefault: resolveActiveVisionDefault(catalog),
      aiSettings: store.getState().aiSettings,
    };
  }

  async function detectMasks(rawInput: unknown): Promise<DetectMasksResult> {
    const inf = requireInference();
    const input = asRecord(rawInput, "detect-masks") as unknown as DetectMasksInput;

    const hasBase64 = typeof input.imageBase64 === "string" && input.imageBase64.length > 0;
    const hasImageId = typeof input.imageId === "string" && input.imageId.length > 0;
    if (hasBase64 === hasImageId) {
      throw new Error(
        hasBase64
          ? "Egyszerre csak imageBase64 vagy imageId adható meg (kölcsönösen kizáró)."
          : "A képelemzéshez kötelező imageBase64 vagy imageId megadása.",
      );
    }

    const focus = validateOptionalFocus(input.focus);
    const titleHint = typeof input.titleHint === "string" ? input.titleHint.trim().slice(0, MAX_TITLE_LEN) : undefined;
    const modeHint =
      typeof input.modeHint === "string" && VALID_MODES.has(input.modeHint as OcclusionMode)
        ? (input.modeHint as OcclusionMode)
        : undefined;

    let requestId: string;
    if (input.requestId !== undefined) {
      if (typeof input.requestId !== "string" || input.requestId.length < 1 || input.requestId.length > 128) {
        throw new Error("Érvénytelen requestId.");
      }
      requestId = input.requestId;
    } else {
      requestId = crypto.randomUUID();
    }

    let imageBase64: string;
    let imageMime: ImageMime;
    let imageWidth: number;
    let imageHeight: number;

    const state = store.getState();

    if (hasImageId) {
      const imageId = input.imageId!;
      if (!UUID_RE.test(imageId)) {
        throw new Error("Invalid image UUID");
      }
      const owner = findOwnedImageMeta(state, imageId);
      if (!owner) {
        throw new Error("A kép nem található vagy nem tartozik aktív kártyához/javaslathoz.");
      }
      const buf = readOwnedImage(dataDir, owner.imageId, owner.imageExt);
      const dims = readImageDimensions(buf, owner.imageExt);
      imageBase64 = buf.toString("base64");
      imageMime = owner.imageMime;
      imageWidth = dims.width;
      imageHeight = dims.height;
    } else {
      const decoded = decodeAndValidateBase64Image(input.imageBase64);
      const dims = readImageDimensions(decoded.buffer, decoded.ext);
      imageBase64 = input.imageBase64!;
      imageMime = decoded.mime;
      imageWidth = dims.width;
      imageHeight = dims.height;
    }

    // Cancel any existing detection with the same requestId
    const prevCtrl = activeDetections.get(requestId);
    if (prevCtrl) {
      prevCtrl.abort(new Error("Felülírt kérés"));
      activeDetections.delete(requestId);
    }

    const controller = new AbortController();
    activeDetections.set(requestId, controller);
    const combinedSignal = activationSignal
      ? AbortSignal.any([controller.signal, activationSignal])
      : controller.signal;

    try {
      const detected = await detectOcclusionMasks({
        inference: inf,
        aiSettings: state.aiSettings,
        imageBase64,
        imageMime,
        imageWidth,
        imageHeight,
        focus,
        titleHint,
        modeHint,
        signal: combinedSignal,
        clock,
      });

      return {
        title: detected.title,
        mode: detected.mode,
        masks: detected.masks,
        modelUsed: detected.modelUsed,
        imageWidth,
        imageHeight,
      };
    } finally {
      if (activeDetections.get(requestId) === controller) {
        activeDetections.delete(requestId);
      }
    }
  }

  async function cancelDetect(rawInput: unknown): Promise<CancelDetectResult> {
    const input = asRecord(rawInput, "cancel-detect");
    const requestId = input.requestId;
    if (typeof requestId !== "string" || requestId.length < 1 || requestId.length > 128) {
      throw new Error("Érvénytelen requestId.");
    }
    const controller = activeDetections.get(requestId);
    if (!controller) {
      return { cancelled: false };
    }
    activeDetections.delete(requestId);
    controller.abort(new Error("A felhasználó megszakította a képelemzést."));
    return { cancelled: true };
  }

  async function createProposalFromChat(
    chatId: string,
    rawInput: unknown,
    signal?: AbortSignal,
  ): Promise<{ proposal: OcclusionProposal; details: ProposalToolDetails }> {
    const inf = requireInference();
    const learn = requireLearning();
    const input =
      rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};

    const resolvedImg = resolveImageSource(learn, chatId, input as ResolveImageSourceInput);
    const focus = validateOptionalFocus(input.focus);
    const suggestedDeckName =
      typeof input.deckName === "string" && input.deckName.trim()
        ? validateDeckName(input.deckName)
        : undefined;
    const titleHint =
      typeof input.title === "string" && input.title.trim()
        ? input.title.trim().slice(0, MAX_TITLE_LEN)
        : undefined;
    const modeHint =
      typeof input.mode === "string" && VALID_MODES.has(input.mode as OcclusionMode)
        ? (input.mode as OcclusionMode)
        : undefined;

    const combinedSignal =
      signal && activationSignal
        ? AbortSignal.any([signal, activationSignal])
        : signal ?? activationSignal;

    const aiSettings = store.getState().aiSettings;
    const detected = await detectOcclusionMasks({
      inference: inf,
      aiSettings,
      imageBase64: resolvedImg.base64,
      imageMime: resolvedImg.mime,
      imageWidth: resolvedImg.width,
      imageHeight: resolvedImg.height,
      focus,
      titleHint,
      modeHint,
      signal: combinedSignal,
      clock,
    });

    const written = writeImageAtomic(dataDir, resolvedImg.base64);
    const now = clock();
    const proposal: OcclusionProposal = {
      id: crypto.randomUUID(),
      chatId,
      status: "pending",
      sourceKind: resolvedImg.sourceKind,
      title: titleHint || detected.title,
      ...(suggestedDeckName ? { suggestedDeckName } : {}),
      ...(focus ? { focus } : {}),
      mode: modeHint ?? detected.mode,
      imageId: written.imageId,
      imageExt: written.ext,
      imageMime: written.mime,
      imageWidth: resolvedImg.width,
      imageHeight: resolvedImg.height,
      masks: detected.masks,
      modelUsed: detected.modelUsed,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await store.change((draft) => {
        draft.proposals.push(proposal);
        pruneProposals(draft, now);
      });
    } catch (error) {
      deleteImageFile(dataDir, written.imageId, written.ext);
      throw error;
    }

    await store.flushPendingImageRemovals();
    notify();

    const details: ProposalToolDetails = {
      proposalId: proposal.id,
      title: proposal.title,
      maskCount: proposal.masks.length,
      imageWidth: proposal.imageWidth,
      imageHeight: proposal.imageHeight,
      mode: proposal.mode,
      ...(proposal.suggestedDeckName ? { suggestedDeckName: proposal.suggestedDeckName } : {}),
      modelUsed: proposal.modelUsed,
    };

    return { proposal, details };
  }

  async function getProposal(rawInput: unknown): Promise<GetProposalResult> {
    const input = asRecord(rawInput, "get-proposal");
    const proposalId = input.proposalId;
    if (typeof proposalId !== "string" || !proposalId.trim()) {
      throw new Error("A proposalId megadása kötelező.");
    }
    const state = store.getState();
    const proposal = state.proposals.find((p) => p.id === proposalId);
    if (!proposal) {
      throw new Error("A kártyajavaslat nem található (lehet, hogy korábban lejárt vagy törlődött).");
    }

    let defaultDeckId: string | null = null;
    if (proposal.savedDeckId && state.decks.some((d) => d.id === proposal.savedDeckId)) {
      defaultDeckId = proposal.savedDeckId;
    } else if (proposal.suggestedDeckName) {
      const target = proposal.suggestedDeckName.trim().toLowerCase();
      const matched = state.decks.find((d) => d.name.trim().toLowerCase() === target);
      if (matched) defaultDeckId = matched.id;
    }
    if (!defaultDeckId) {
      defaultDeckId = state.decks[0]?.id ?? null;
    }

    return {
      proposal,
      decks: state.decks,
      defaultDeckId,
    };
  }

  async function commitProposal(rawInput: unknown): Promise<CommitProposalResult> {
    const input = asRecord(rawInput, "commit-proposal") as unknown as CommitProposalInput;
    if (typeof input.proposalId !== "string" || !input.proposalId.trim()) {
      throw new Error("A proposalId megadása kötelező.");
    }
    const proposalId = input.proposalId.trim();
    const overrideTitle =
      input.title !== undefined
        ? validateNoteMetadata(input.title, 1, 1).title
        : undefined;
    const overrideMode =
      input.mode !== undefined
        ? (() => {
            if (!VALID_MODES.has(input.mode)) throw new Error("Érvénytelen kitakarási mód.");
            return input.mode;
          })()
        : undefined;
    const explicitDeckId =
      typeof input.deckId === "string" && input.deckId.trim() ? input.deckId.trim() : undefined;
    const explicitNewDeckName =
      typeof input.newDeckName === "string" && input.newDeckName.trim()
        ? validateDeckName(input.newDeckName)
        : undefined;

    const now = clock();
    let resultInfo!: {
      noteId: string;
      deckId: string;
      deckName: string;
      proposal: OcclusionProposal;
      alreadySaved: boolean;
    };

    await store.change((draft) => {
      const proposal = draft.proposals.find((p) => p.id === proposalId);
      if (!proposal) {
        throw new Error("A kártyajavaslat nem található.");
      }

      // Idempotent guard inside serialized transaction: 0 duplicate notes/cards!
      if (proposal.status === "saved") {
        const existingDeck = draft.decks.find((d) => d.id === proposal.savedDeckId);
        resultInfo = {
          noteId: proposal.savedNoteId ?? "",
          deckId: proposal.savedDeckId ?? "",
          deckName: existingDeck?.name ?? "",
          proposal: structuredClone(proposal),
          alreadySaved: true,
        };
        return;
      }

      if (proposal.status === "dismissed") {
        throw new Error("Elvetett javaslat nem menthető közvetlenül; előbb generáld újra.");
      }

      // Resolve or create destination deck
      let targetDeck: OcclusionDeck | undefined;
      if (explicitDeckId) {
        targetDeck = draft.decks.find((d) => d.id === explicitDeckId);
        if (!targetDeck) throw new Error("A kiválasztott pakli nem található.");
      } else if (explicitNewDeckName) {
        const lower = explicitNewDeckName.toLowerCase();
        targetDeck = draft.decks.find((d) => d.name.trim().toLowerCase() === lower);
        if (!targetDeck) {
          targetDeck = {
            id: crypto.randomUUID(),
            name: explicitNewDeckName,
            newLimit: draft.settings.defaultNewLimit,
            createdAt: now,
            updatedAt: now,
          };
          draft.decks.push(targetDeck);
        }
      } else if (proposal.suggestedDeckName) {
        const lower = proposal.suggestedDeckName.trim().toLowerCase();
        targetDeck = draft.decks.find((d) => d.name.trim().toLowerCase() === lower);
        if (!targetDeck) {
          targetDeck = {
            id: crypto.randomUUID(),
            name: validateDeckName(proposal.suggestedDeckName),
            newLimit: draft.settings.defaultNewLimit,
            createdAt: now,
            updatedAt: now,
          };
          draft.decks.push(targetDeck);
        }
      } else {
        targetDeck = draft.decks[0];
        if (!targetDeck) {
          targetDeck = {
            id: crypto.randomUUID(),
            name: "Általános",
            newLimit: draft.settings.defaultNewLimit,
            createdAt: now,
            updatedAt: now,
          };
          draft.decks.push(targetDeck);
        }
      }

      const finalTitle = overrideTitle ?? proposal.title;
      const finalMode = overrideMode ?? proposal.mode;
      const validMasks = validateMasks(proposal.masks);
      const meta = validateNoteMetadata(finalTitle, proposal.imageWidth, proposal.imageHeight);

      const noteId = crypto.randomUUID();
      const synced = syncNoteCards(null, validMasks, [], targetDeck.id, now, noteId);

      const note: OcclusionNote = {
        id: noteId,
        deckId: targetDeck.id,
        title: meta.title,
        imageId: proposal.imageId,
        imageExt: proposal.imageExt,
        imageMime: proposal.imageMime,
        imageWidth: proposal.imageWidth,
        imageHeight: proposal.imageHeight,
        mode: finalMode,
        masks: synced.normalizedMasks,
        createdAt: now,
        updatedAt: now,
      };

      draft.notes.push(note);
      draft.cards.push(...synced.nextCards);

      proposal.status = "saved";
      proposal.savedNoteId = noteId;
      proposal.savedDeckId = targetDeck.id;
      proposal.title = meta.title;
      proposal.mode = finalMode;
      proposal.updatedAt = now;

      resultInfo = {
        noteId,
        deckId: targetDeck.id,
        deckName: targetDeck.name,
        proposal: structuredClone(proposal),
        alreadySaved: false,
      };
    });

    if (!resultInfo.alreadySaved) {
      notify();
    }

    return {
      ...resultInfo,
      state: buildSnapshot(store.getState(), clock()),
    };
  }

  async function dismissProposal(rawInput: unknown): Promise<DismissProposalResult> {
    const input = asRecord(rawInput, "dismiss-proposal");
    if (typeof input.proposalId !== "string" || !input.proposalId.trim()) {
      throw new Error("A proposalId megadása kötelező.");
    }
    const proposalId = input.proposalId.trim();
    const now = clock();
    let updated!: OcclusionProposal;
    let changed = false;

    await store.change((draft) => {
      const proposal = draft.proposals.find((p) => p.id === proposalId);
      if (!proposal) throw new Error("A kártyajavaslat nem található.");
      if (proposal.status === "saved") {
        throw new Error("Ez a kártyajavaslat már mentve lett, nem vethető el.");
      }
      if (proposal.status === "pending") {
        proposal.status = "dismissed";
        proposal.updatedAt = now;
        changed = true;
      }
      updated = structuredClone(proposal);
    });

    if (changed) notify();
    return { proposal: updated };
  }

  async function regenerateProposal(rawInput: unknown): Promise<RegenerateProposalResult> {
    const inf = requireInference();
    const input = asRecord(rawInput, "regenerate-proposal") as unknown as RegenerateProposalInput;
    if (typeof input.proposalId !== "string" || !input.proposalId.trim()) {
      throw new Error("A proposalId megadása kötelező.");
    }
    const proposalId = input.proposalId.trim();
    const nextFocus =
      input.focus !== undefined ? validateOptionalFocus(input.focus) : undefined;

    const preState = store.getState();
    const snapshotProposal = preState.proposals.find((p) => p.id === proposalId);
    if (!snapshotProposal) {
      throw new Error("A kártyajavaslat nem található.");
    }
    if (snapshotProposal.status === "saved") {
      throw new Error("A már mentett kártyajavaslat nem generálható újra.");
    }

    // Capture CAS preconditions BEFORE Vision inference
    const expectedStatus = snapshotProposal.status;
    const expectedUpdatedAt = snapshotProposal.updatedAt;

    const buf = readOwnedImage(dataDir, snapshotProposal.imageId, snapshotProposal.imageExt);
    const effectiveFocus = input.focus !== undefined ? nextFocus : snapshotProposal.focus;

    const detected = await detectOcclusionMasks({
      inference: inf,
      aiSettings: preState.aiSettings,
      imageBase64: buf.toString("base64"),
      imageMime: snapshotProposal.imageMime,
      imageWidth: snapshotProposal.imageWidth,
      imageHeight: snapshotProposal.imageHeight,
      focus: effectiveFocus,
      titleHint: snapshotProposal.title,
      modeHint: snapshotProposal.mode,
      signal: activationSignal,
      clock,
    });

    const now = clock();
    let updated!: OcclusionProposal;

    await store.change((draft) => {
      const current = draft.proposals.find((p) => p.id === proposalId);
      if (!current) {
        throw new Error("A kártyajavaslat időközben törlődött (konfliktus).");
      }
      if (
        current.status === "saved" ||
        current.status !== expectedStatus ||
        current.updatedAt !== expectedUpdatedAt
      ) {
        throw new Error(
          "A kártyajavaslat időközben módosult vagy mentve lett (CAS konfliktus) — az újragenerálás elutasítva.",
        );
      }

      current.status = "pending";
      current.title = detected.title;
      current.mode = detected.mode;
      current.masks = detected.masks;
      current.modelUsed = detected.modelUsed;
      if (effectiveFocus) current.focus = effectiveFocus;
      else delete current.focus;
      current.updatedAt = now;
      updated = structuredClone(current);
    });

    notify();
    return { proposal: updated };
  }

  async function exportAnki(rawInput: unknown = {}): Promise<ExportAnkiResult> {
    if (rawInput !== undefined && rawInput !== null && (typeof rawInput !== "object" || Array.isArray(rawInput))) {
      throw new Error("Invalid input for export-anki");
    }
    const input = (rawInput ?? {}) as Record<string, unknown>;
    let deckId: string | undefined;
    if (input.deckId !== undefined && input.deckId !== null && input.deckId !== "") {
      if (typeof input.deckId !== "string") {
        throw new Error("Érvénytelen pakli azonosító.");
      }
      const trimmed = input.deckId.trim();
      if (trimmed) deckId = trimmed;
    }

    const built = buildAnkiExportZip(store.getState(), dataDir, {
      deckId,
      now: new Date(clock()),
    });

    return {
      filename: built.filename,
      mime: "application/zip",
      base64: Buffer.from(built.zipBytes).toString("base64"),
      cardCount: built.cardCount,
      noteCount: built.noteCount,
      mediaCount: built.mediaCount,
      bytes: built.zipBytes.byteLength,
    };
  }

  async function importBatch(rawInput: unknown): Promise<ImportBatchResult> {
    const input = asRecord(rawInput, "cards.importBatch") as unknown as ImportBatchInput;
    const cardMode: CardMode = resolveCardMode(input.cardMode ?? "recognition");
    if (input.updateExisting !== undefined && typeof input.updateExisting !== "boolean") {
      throw new Error("Az updateExisting mező csak logikai (boolean) érték lehet.");
    }
    const updateExisting = input.updateExisting === true;

    const explicitDeckId =
      typeof input.deckId === "string" && input.deckId.trim() ? input.deckId.trim() : undefined;
    const explicitDeckName =
      typeof input.deckName === "string" && input.deckName.trim()
        ? validateDeckName(input.deckName)
        : undefined;

    if (!Array.isArray(input.items)) {
      throw new Error("A cards.importBatch 'items' mezője kötelező tömb.");
    }
    if (input.items.length < IMPORT_BATCH_MIN_ITEMS || input.items.length > IMPORT_BATCH_MAX_ITEMS) {
      throw new Error(
        `A cards.importBatch hívásonként ${IMPORT_BATCH_MIN_ITEMS}–${IMPORT_BATCH_MAX_ITEMS} elemet fogad el.`,
      );
    }

    // Pre-check target deck existence if deckId is explicitly specified
    const preState = store.getState();
    let preResolvedDeck: OcclusionDeck | undefined;
    if (explicitDeckId) {
      preResolvedDeck = preState.decks.find((d) => d.id === explicitDeckId);
      if (!preResolvedDeck) {
        throw new Error("A kiválasztott pakli nem található.");
      }
    } else if (explicitDeckName) {
      const lower = explicitDeckName.toLowerCase();
      preResolvedDeck = preState.decks.find((d) => d.name.trim().toLowerCase() === lower);
    } else {
      preResolvedDeck = preState.decks[0];
    }

    const existingNotesByKey = new Map<string, OcclusionNote>();
    if (preResolvedDeck) {
      for (const n of preState.notes) {
        if (n.deckId === preResolvedDeck.id && n.externalKey && !existingNotesByKey.has(n.externalKey)) {
          existingNotesByKey.set(n.externalKey, n);
        }
      }
    }

    interface ValidatedBatchItem {
      externalKey?: string;
      title: string;
      dataBase64: string;
      imageWidth: number;
      imageHeight: number;
      mode: OcclusionMode;
      masks: OcclusionMask[];
      recognitionFields: RecognitionField[];
      note?: string;
      rawNote?: string;
    }

    type PlannedBatchOp =
      | { kind: "create"; item: ValidatedBatchItem; createIndex: number }
      | {
          kind: "update";
          externalKey: string;
          title: string;
          recognitionFields: RecognitionField[];
          rawNote?: string;
        };

    let rawBase64Sum = 0;
    let totalDecodedBytes = 0;
    const seenBatchKeys = new Set<string>();
    const toCreate: ValidatedBatchItem[] = [];
    const plannedOps: PlannedBatchOp[] = [];
    let preSkippedCount = 0;

    // Validate ALL items strictly BEFORE writing a single file to disk
    for (let i = 0; i < input.items.length; i++) {
      const itemObj = asRecord(input.items[i], `cards.importBatch.items[${i}]`);

      const mimeType = itemObj.mimeType;
      if (typeof mimeType !== "string" || !ALLOWED_IMPORT_MIMES.has(mimeType as ImageMime)) {
        throw new Error(
          `Nem támogatott MIME típus (#${i + 1}): csak image/png, image/jpeg, image/webp vagy image/gif engedélyezett.`,
        );
      }

      const dataBase64 = itemObj.dataBase64;
      if (typeof dataBase64 !== "string" || dataBase64.length === 0) {
        throw new Error(`Üres vagy érvénytelen dataBase64 (#${i + 1}).`);
      }
      rawBase64Sum += dataBase64.length;
      if (rawBase64Sum > IMPORT_BATCH_MAX_RAW_BASE64) {
        throw new Error("A batch import összmérete meghaladja a 12 MiB korlátot.");
      }

      const decoded = decodeAndValidateBase64Image(dataBase64);
      if (decoded.mime !== mimeType) {
        throw new Error(
          `A megadott MIME típus (${mimeType}) nem egyezik a fájl valódi (magic-byte) formátumával (${decoded.mime}) (#${i + 1}).`,
        );
      }

      totalDecodedBytes += decoded.buffer.length;
      if (totalDecodedBytes > IMPORT_BATCH_MAX_TOTAL_BYTES) {
        throw new Error("A batch import összes dekódolt mérete meghaladja a 12 MiB korlátot.");
      }

      const dims = readImageDimensions(decoded.buffer, decoded.ext);
      const externalKey = validateOptionalExternalKey(itemObj.externalKey);

      const rawTitle =
        typeof itemObj.title === "string" && itemObj.title.trim()
          ? itemObj.title.trim()
          : externalKey
            ? externalKey.slice(0, MAX_TITLE_LEN)
            : `Importált ábra #${i + 1}`;
      const meta = validateNoteMetadata(rawTitle, dims.width, dims.height);

      const itemMode: OcclusionMode =
        itemObj.mode !== undefined
          ? (() => {
              if (typeof itemObj.mode !== "string" || !VALID_MODES.has(itemObj.mode as OcclusionMode)) {
                throw new Error(`Érvénytelen kitakarási mód (#${i + 1}).`);
              }
              return itemObj.mode as OcclusionMode;
            })()
          : "hide-all-guess-one";

      let masks: OcclusionMask[];
      if (cardMode === "recognition") {
        masks = validateMasks(itemObj.masks === undefined ? [] : itemObj.masks, "recognition");
      } else if (itemObj.masks !== undefined) {
        masks = validateMasks(itemObj.masks, "occlusion");
      } else {
        // Occlusion draft card with 1 editable placeholder mask
        masks = [
          {
            id: `m-${crypto.randomUUID().slice(0, 8)}`,
            kind: "rect",
            x: 0.25,
            y: 0.25,
            w: 0.5,
            h: 0.5,
            groupId: null,
            order: 0,
            label: "Kitakarás (szerkesztendő)",
          },
        ];
      }

      const recContent = validateRecognitionContent(itemObj.recognitionFields, itemObj.note, {
        allowEmpty: true,
      });
      // Ensure recognition notes always have non-empty content (fallback to title in note if both empty)
      const effectiveNote =
        cardMode === "recognition" && recContent.recognitionFields.length === 0 && !recContent.note
          ? meta.title
          : recContent.note;

      // Intra-batch duplicate externalKey is always skipped
      if (externalKey && seenBatchKeys.has(externalKey)) {
        preSkippedCount += 1;
        continue;
      }
      if (externalKey) {
        seenBatchKeys.add(externalKey);
      }

      // Existing externalKey in target deck: skip or plan in-place metadata refresh (0 new image files)
      const existingNote = externalKey ? existingNotesByKey.get(externalKey) : undefined;
      if (existingNote) {
        if (!updateExisting) {
          preSkippedCount += 1;
          continue;
        }
        const diff = computeNoteMetadataUpdate(existingNote, {
          title: meta.title,
          recognitionFields: recContent.recognitionFields,
          ...(recContent.note !== undefined ? { rawNote: recContent.note } : {}),
        });
        if (!diff.changed) {
          preSkippedCount += 1;
          continue;
        }
        plannedOps.push({
          kind: "update",
          externalKey: externalKey!,
          title: meta.title,
          recognitionFields: recContent.recognitionFields,
          ...(recContent.note !== undefined ? { rawNote: recContent.note } : {}),
        });
        continue;
      }

      const createIndex = toCreate.length;
      const validatedItem: ValidatedBatchItem = {
        ...(externalKey !== undefined ? { externalKey } : {}),
        title: meta.title,
        dataBase64,
        imageWidth: meta.imageWidth,
        imageHeight: meta.imageHeight,
        mode: itemMode,
        masks,
        recognitionFields: recContent.recognitionFields,
        ...(effectiveNote !== undefined ? { note: effectiveNote } : {}),
        ...(recContent.note !== undefined ? { rawNote: recContent.note } : {}),
      };
      toCreate.push(validatedItem);
      plannedOps.push({ kind: "create", item: validatedItem, createIndex });
    }

    // Fast-path idempotent return when all items are skipped / unchanged in an existing deck (0 disk writes)
    if (plannedOps.length === 0 && preResolvedDeck) {
      return {
        deckId: preResolvedDeck.id,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: preSkippedCount,
        cardIds: [],
      };
    }

    // Write image files atomically ONLY for newly created items, with full rollback on any failure
    const writtenImages: Array<{ imageId: string; ext: ImageExt; mime: ImageMime }> = [];
    try {
      for (const item of toCreate) {
        writtenImages.push(writeImageAtomic(dataDir, item.dataBase64));
      }
    } catch (error) {
      for (const img of writtenImages) {
        deleteImageFile(dataDir, img.imageId, img.ext);
      }
      throw error;
    }

    const now = clock();
    let resolvedDeckId = "";
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = preSkippedCount;
    const cardIds: string[] = [];
    const unusedWritten: Array<{ imageId: string; ext: ImageExt }> = [];

    try {
      await store.change((draft) => {
        let targetDeck: OcclusionDeck | undefined;
        if (explicitDeckId) {
          targetDeck = draft.decks.find((d) => d.id === explicitDeckId);
          if (!targetDeck) throw new Error("A kiválasztott pakli nem található.");
        } else if (explicitDeckName) {
          const lower = explicitDeckName.toLowerCase();
          targetDeck = draft.decks.find((d) => d.name.trim().toLowerCase() === lower);
          if (!targetDeck) {
            targetDeck = {
              id: crypto.randomUUID(),
              name: explicitDeckName,
              newLimit: draft.settings.defaultNewLimit,
              createdAt: now,
              updatedAt: now,
            };
            draft.decks.push(targetDeck);
          }
        } else {
          targetDeck = draft.decks[0];
          if (!targetDeck) {
            targetDeck = {
              id: crypto.randomUUID(),
              name: "Általános",
              newLimit: draft.settings.defaultNewLimit,
              createdAt: now,
              updatedAt: now,
            };
            draft.decks.push(targetDeck);
          }
        }

        resolvedDeckId = targetDeck.id;
        const draftNotesByKey = new Map<string, OcclusionNote>();
        for (const n of draft.notes) {
          if (n.deckId === targetDeck.id && n.externalKey && !draftNotesByKey.has(n.externalKey)) {
            draftNotesByKey.set(n.externalKey, n);
          }
        }

        for (let opIdx = 0; opIdx < plannedOps.length; opIdx++) {
          const op = plannedOps[opIdx]!;
          const itemNow = now + opIdx;

          if (op.kind === "update") {
            const existingNote = draftNotesByKey.get(op.externalKey);
            if (!existingNote) {
              skippedCount += 1;
              continue;
            }
            const diff = computeNoteMetadataUpdate(existingNote, op);
            if (!diff.changed) {
              skippedCount += 1;
              continue;
            }
            applyNoteMetadataUpdate(existingNote, diff, itemNow);
            updatedCount += 1;
            for (const card of draft.cards) {
              if (card.noteId === existingNote.id) {
                cardIds.push(card.id);
              }
            }
            continue;
          }

          const item = op.item;
          const img = writtenImages[op.createIndex]!;
          // Re-check inside serialized transaction to eliminate TOCTOU duplicate creation
          const existingInDraft = item.externalKey ? draftNotesByKey.get(item.externalKey) : undefined;
          if (existingInDraft) {
            unusedWritten.push({ imageId: img.imageId, ext: img.ext });
            if (updateExisting) {
              const diff = computeNoteMetadataUpdate(existingInDraft, {
                title: item.title,
                recognitionFields: item.recognitionFields,
                ...(item.rawNote !== undefined ? { rawNote: item.rawNote } : {}),
              });
              if (diff.changed) {
                applyNoteMetadataUpdate(existingInDraft, diff, itemNow);
                updatedCount += 1;
                for (const card of draft.cards) {
                  if (card.noteId === existingInDraft.id) {
                    cardIds.push(card.id);
                  }
                }
                continue;
              }
            }
            skippedCount += 1;
            continue;
          }

          const noteId = crypto.randomUUID();
          const synced = syncNoteCards(null, item.masks, [], targetDeck.id, itemNow, noteId, undefined, cardMode);

          const nextNote: OcclusionNote = {
            id: noteId,
            deckId: targetDeck.id,
            title: item.title,
            imageId: img.imageId,
            imageExt: img.ext,
            imageMime: img.mime,
            imageWidth: item.imageWidth,
            imageHeight: item.imageHeight,
            mode: item.mode,
            ...(cardMode === "recognition" ? { cardMode } : {}),
            masks: synced.normalizedMasks,
            ...(cardMode === "recognition" && item.recognitionFields.length > 0
              ? { recognitionFields: item.recognitionFields }
              : {}),
            ...(item.note !== undefined ? { note: item.note } : {}),
            ...(item.externalKey !== undefined ? { externalKey: item.externalKey } : {}),
            createdAt: itemNow,
            updatedAt: itemNow,
          };

          draft.notes.push(nextNote);
          if (item.externalKey) {
            draftNotesByKey.set(item.externalKey, nextNote);
          }
          draft.cards.push(...synced.nextCards);
          createdCount += 1;
          for (const card of synced.nextCards) {
            cardIds.push(card.id);
          }
        }
      });
    } catch (error) {
      for (const img of writtenImages) {
        deleteImageFile(dataDir, img.imageId, img.ext);
      }
      throw error;
    }

    for (const img of unusedWritten) {
      deleteImageFile(dataDir, img.imageId, img.ext);
    }

    if (createdCount > 0 || updatedCount > 0) {
      notify();
    }

    return {
      deckId: resolvedDeckId,
      createdCount,
      updatedCount,
      skippedCount,
      cardIds,
    };
  }

  async function flushRemovals(): Promise<void> {
    await store.flushPendingImageRemovals();
  }

  return {
    getState,
    createDeck,
    saveDeck,
    deleteDeck,
    saveNote,
    deleteNote,
    getImage,
    nextReview,
    rateCard,
    getPracticeQueue,
    saveSettings,
    listVisionModels,
    detectMasks,
    cancelDetect,
    createProposalFromChat,
    getProposal,
    commitProposal,
    dismissProposal,
    regenerateProposal,
    exportAnki,
    importBatch,
    flushRemovals,
    abortAllDetections,
  };
}

export function activate(ctx: PluginBackendContext): () => void {
  const service = createBackendService(ctx.dataDirectory, {
    inference: ctx.inference,
    learning: ctx.learning,
    activationSignal: ctx.signal,
    onChanged: () => {
      if (!ctx.signal.aborted) {
        ctx.events.emit("changed");
      }
    },
  });

  // Best-effort cleanup of any leftover pending image removals on activation
  void service.flushRemovals().catch(() => undefined);

  const unregisters: Array<() => void> = [
    ctx.handle("get-state", () => service.getState()),
    ctx.handle("create-deck", (input) => service.createDeck(input)),
    ctx.handle("save-deck", (input) => service.saveDeck(input)),
    ctx.handle("delete-deck", (input) => service.deleteDeck(input)),
    ctx.handle("save-note", (input) => service.saveNote(input)),
    ctx.handle("delete-note", (input) => service.deleteNote(input)),
    ctx.handle("get-image", (input) => service.getImage(input)),
    ctx.handle("next-review", (input) => service.nextReview(input)),
    ctx.handle("rate-card", (input) => service.rateCard(input)),
    ctx.handle("get-practice-queue", (input) => service.getPracticeQueue(input)),
    ctx.handle("save-settings", (input) => service.saveSettings(input)),
    ctx.handle("list-vision-models", () => service.listVisionModels()),
    ctx.handle("detect-masks", (input) => service.detectMasks(input)),
    ctx.handle("cancel-detect", (input) => service.cancelDetect(input)),
    ctx.handle("get-proposal", (input) => service.getProposal(input)),
    ctx.handle("commit-proposal", (input) => service.commitProposal(input)),
    ctx.handle("dismiss-proposal", (input) => service.dismissProposal(input)),
    ctx.handle("regenerate-proposal", (input) => service.regenerateProposal(input)),
    ctx.handle("export-anki", (input) => service.exportAnki(input)),
    ctx.handle("cards.importBatch", (input) => service.importBatch(input)),
    registerOcclusionAgentContributions(ctx, service),
  ];

  const dispose = () => {
    service.abortAllDetections();
    for (const unregister of unregisters.splice(0).reverse()) {
      unregister();
    }
  };
  ctx.cleanup(dispose);
  return dispose;
}
