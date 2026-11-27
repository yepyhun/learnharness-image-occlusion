export type Rating = 1 | 2 | 3 | 4;
export type CardState = 0 | 1 | 2 | 3;

export interface FsrsSchedule {
  due: number;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  learning_steps: number;
  state: CardState;
  last_review: number | null;
  dueDay?: string;
}

export interface FsrsSettings {
  retention: number;
  learningSteps: number[];
  relearningSteps: number[];
  dayStart: number;
  defaultNewLimit: number;
}

export type OcclusionMode = "hide-all-guess-one" | "hide-one-guess-one";
export type ImageExt = "png" | "jpg" | "webp" | "gif";
export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface Point {
  x: number;
  y: number;
}

export interface MaskBase {
  id: string;
  groupId: string | null;
  order: number;
  label?: string;
  note?: string;
}

export interface RectMask extends MaskBase {
  kind: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PolygonMask extends MaskBase {
  kind: "polygon";
  points: Point[];
}

export type OcclusionMask = RectMask | PolygonMask;

export interface OcclusionDeck {
  id: string;
  name: string;
  newLimit: number;
  createdAt: number;
  updatedAt: number;
}

export interface OcclusionNote {
  id: string;
  deckId: string;
  title: string;
  imageId: string;
  imageExt: ImageExt;
  imageMime: ImageMime;
  imageWidth: number;
  imageHeight: number;
  mode: OcclusionMode;
  masks: OcclusionMask[];
  createdAt: number;
  updatedAt: number;
}

export interface OcclusionCard {
  id: string;
  noteId: string;
  deckId: string;
  targetKey: string;
  schedule: FsrsSchedule;
  createdAt: number;
}

export interface ReviewLog {
  id: string;
  cardId: string;
  noteId: string;
  deckId: string;
  rating: Rating;
  stateBefore: CardState;
  stateAfter: CardState;
  scheduledDays: number;
  elapsedDays: number;
  reviewedAt: number;
  studyDay: string;
}

export interface PendingImageRemoval {
  imageId: string;
  imageExt: ImageExt;
}

export interface IdempotencyRecord {
  requestId: string;
  cardId: string;
  rating: Rating;
  ticketId: string;
  createdAt: number;
}

export interface StoreState {
  version: 1;
  revision: number;
  settings: FsrsSettings;
  decks: OcclusionDeck[];
  notes: OcclusionNote[];
  cards: OcclusionCard[];
  logs: ReviewLog[];
  pendingImageRemovals: PendingImageRemoval[];
  recentRateRequests: IdempotencyRecord[];
}

export interface DeckStats {
  deckId: string;
  totalNotes: number;
  totalCards: number;
  dueCount: number;
  newAvailable: number;
  learningCount: number;
  reviewCount: number;
  relearningCount: number;
}

export interface GlobalStats {
  byDeck: Record<string, DeckStats>;
  totalDue: number;
  totalCards: number;
  totalNotes: number;
  reviewedToday: number;
  streakDays: number;
  stateCounts: {
    new: number;
    learning: number;
    review: number;
    relearning: number;
  };
}

export interface StateSnapshot {
  revision: number;
  settings: FsrsSettings;
  decks: OcclusionDeck[];
  notes: OcclusionNote[];
  cards: OcclusionCard[];
  stats: GlobalStats;
}

export interface SaveNoteImageInput {
  base64: string;
  width: number;
  height: number;
}

export interface SaveNoteInput {
  id?: string;
  deckId: string;
  title: string;
  mode: OcclusionMode;
  masks: OcclusionMask[];
  image?: SaveNoteImageInput;
}

export interface SaveNoteResult {
  noteId: string;
  state: StateSnapshot;
}

export interface ImagePayload {
  imageId: string;
  mime: ImageMime;
  base64: string;
}

export interface ReviewTicketPayload {
  ticketId: string;
  card: OcclusionCard;
  note: OcclusionNote;
  intervals: Record<Rating, number>;
  remainingDue: number;
  studyDay: string;
}

export interface NextReviewResult {
  item: ReviewTicketPayload | null;
  remainingDue: number;
  nextDueAt: number | null;
}

export interface RateCardInput {
  cardId: string;
  rating: Rating;
  requestId: string;
  ticketId: string;
}

export interface RateCardResult {
  deduplicated: boolean;
  state: StateSnapshot;
}

export interface PracticeQueueItem {
  card: OcclusionCard;
  note: OcclusionNote;
}

export interface PracticeQueueResult {
  items: PracticeQueueItem[];
}

export type MaskVisualState =
  | "target"
  | "occluded"
  | "hidden"
  | "revealed-target"
  | "revealed-outline";
