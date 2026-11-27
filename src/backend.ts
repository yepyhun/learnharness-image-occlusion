import crypto from "node:crypto";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { syncNoteCards, validateMasks, validateNoteMetadata } from "./geometry.ts";
import { deleteImageFile, readOwnedImage, UUID_RE, writeImageAtomic } from "./image-store.ts";
import {
  canIntroduceNewCard,
  countNewIntroducedToday,
  isDue,
  previewIntervalsMs,
  rate,
  studyDay,
} from "./scheduler.ts";
import { JsonStore } from "./store.ts";
import type {
  DeckStats,
  FsrsSettings,
  GlobalStats,
  ImageExt,
  ImageMime,
  ImagePayload,
  NextReviewResult,
  OcclusionCard,
  OcclusionDeck,
  OcclusionMode,
  OcclusionNote,
  PracticeQueueItem,
  PracticeQueueResult,
  RateCardInput,
  RateCardResult,
  Rating,
  SaveNoteInput,
  SaveNoteResult,
  StateSnapshot,
  StoreState,
} from "./types.ts";

const MAX_TICKETS = 200;
const VALID_MODES = new Set<OcclusionMode>(["hide-all-guess-one", "hide-one-guess-one"]);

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

function buildSnapshot(state: StoreState, now: number): StateSnapshot {
  const { settings, decks, notes, cards, logs } = state;
  const today = studyDay(now, settings.dayStart);
  const byDeck: Record<string, DeckStats> = {};
  const deckMap = new Map<string, OcclusionDeck>();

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
    if (card.schedule.state === 0) {
      stateCounts.new += 1;
      newCardsPerDeck.set(card.deckId, (newCardsPerDeck.get(card.deckId) ?? 0) + 1);
    } else if (card.schedule.state === 1) {
      stateCounts.learning += 1;
      if (ds) ds.learningCount += 1;
      if (ds && isDue(card.schedule, now, settings.dayStart)) ds.dueCount += 1;
    } else if (card.schedule.state === 2) {
      stateCounts.review += 1;
      if (ds) ds.reviewCount += 1;
      if (ds && isDue(card.schedule, now, settings.dayStart)) ds.dueCount += 1;
    } else {
      stateCounts.relearning += 1;
      if (ds) ds.relearningCount += 1;
      if (ds && isDue(card.schedule, now, settings.dayStart)) ds.dueCount += 1;
    }
  }

  let totalDue = 0;
  for (const deck of decks) {
    const ds = byDeck[deck.id]!;
    const newInDeck = newCardsPerDeck.get(deck.id) ?? 0;
    const effectiveNew = Math.min(newInDeck, ds.newAvailable);
    ds.newAvailable = effectiveNew;
    ds.dueCount += effectiveNew;
    totalDue += ds.dueCount;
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
  };

  return {
    revision: state.revision,
    settings: state.settings,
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
  const tickets = new Map<string, ActiveTicket>();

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
      draft.notes = draft.notes.filter((note) => {
        if (note.deckId === input.id) {
          removedNoteIds.add(note.id);
          draft.pendingImageRemovals.push({ imageId: note.imageId, imageExt: note.imageExt });
          return false;
        }
        return true;
      });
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
    if (!VALID_MODES.has(input.mode)) {
      throw new Error("Érvénytelen kitakarási mód.");
    }

    const normalizedMasks = validateMasks(input.masks);
    const current = store.getState();
    const deck = current.decks.find((d) => d.id === input.deckId);
    if (!deck) throw new Error("A kiválasztott pakli nem található.");

    const existingNote = input.id ? current.notes.find((n) => n.id === input.id) ?? null : null;
    if (input.id && !existingNote) {
      throw new Error("A szerkesztendő kártya nem található.");
    }
    if (!existingNote && !input.image) {
      throw new Error("Új kártyához kép megadása kötelező.");
    }

    const width = input.image ? input.image.width : existingNote!.imageWidth;
    const height = input.image ? input.image.height : existingNote!.imageHeight;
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
        const existingNoteCards = draft.cards.filter((c) => c.noteId === noteId);

        const synced = syncNoteCards(prevNote, normalizedMasks, existingNoteCards, input.deckId, now, noteId);

        const nextNote: OcclusionNote = {
          id: noteId,
          deckId: input.deckId,
          title: meta.title,
          imageId: writtenImage ? writtenImage.imageId : prevNote!.imageId,
          imageExt: writtenImage ? writtenImage.ext : prevNote!.imageExt,
          imageMime: writtenImage ? writtenImage.mime : prevNote!.imageMime,
          imageWidth: meta.imageWidth,
          imageHeight: meta.imageHeight,
          mode: input.mode,
          masks: synced.normalizedMasks,
          createdAt: prevNote ? prevNote.createdAt : now,
          updatedAt: now,
        };

        if (prevNote && writtenImage && prevNote.imageId !== writtenImage.imageId) {
          draft.pendingImageRemovals.push({
            imageId: prevNote.imageId,
            imageExt: prevNote.imageExt,
          });
        }

        if (prevIdx >= 0) {
          draft.notes[prevIdx] = nextNote;
        } else {
          draft.notes.push(nextNote);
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
        draft.pendingImageRemovals.push({ imageId: removed.imageId, imageExt: removed.imageExt });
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
    const owner = state.notes.find((n) => n.imageId === imageId);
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
        }
      } else if (isDue(card.schedule, now, settings.dayStart)) {
        if (card.schedule.state === 1 || card.schedule.state === 3) {
          learningDue.push(card);
        } else {
          reviewDueList.push(card);
        }
      } else {
        if (nextDueAt === null || card.schedule.due < nextDueAt) {
          nextDueAt = card.schedule.due;
        }
      }
    }

    learningDue.sort((a, b) => a.schedule.due - b.schedule.due || (a.id < b.id ? -1 : 1));
    reviewDueList.sort((a, b) => a.schedule.due - b.schedule.due || (a.id < b.id ? -1 : 1));
    newEligible.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

    // Cap counted new cards per deck to each deck's remaining daily new limit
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

    // Strictly forbid client-supplied timestamp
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

    // 1. Idempotency check BEFORE ticketId lookup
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

    // 2. ticketId lookup & stale validation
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
      // Re-check idempotency inside serialized transaction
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
    // Strictly read-only: 0 store mutations, 0 tickets, 0 logs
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

    await store.change((draft) => {
      draft.settings = { ...draft.settings, ...patch };
    });
    notify();
    return buildSnapshot(store.getState(), clock());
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
    flushRemovals,
  };
}

export function activate(ctx: PluginBackendContext): () => void {
  const service = createBackendService(ctx.dataDirectory, {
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
  ];

  const dispose = () => {
    for (const unregister of unregisters.splice(0).reverse()) {
      unregister();
    }
  };
  ctx.cleanup(dispose);
  return dispose;
}
