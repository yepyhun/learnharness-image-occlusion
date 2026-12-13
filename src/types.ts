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
export type CardMode = "occlusion" | "recognition";
export type ImageExt = "png" | "jpg" | "webp" | "gif";
export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface RecognitionField {
  label: string;
  value: string;
}

export const DEFAULT_RECOGNITION_LABELS: readonly string[] = Object.freeze([
  "Módszer / kontextus",
  "Látható elemek",
  "Működés / összefüggés",
  "Kulcspont / megjegyzés",
]);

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
  cardMode?: CardMode;
  masks: OcclusionMask[];
  recognitionFields?: RecognitionField[];
  note?: string;
  externalKey?: string;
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

export interface VisionModelRef {
  provider: string;
  id: string;
}

export interface AiSettings {
  visionModel: VisionModelRef | null;
  autoDetectOnPaste: boolean;
}

export type ProposalStatus = "pending" | "saved" | "dismissed";
export type ProposalSourceKind = "chat-inline" | "chat-snapshot";

export interface OcclusionProposal {
  id: string;
  chatId: string;
  status: ProposalStatus;
  sourceKind: ProposalSourceKind;
  title: string;
  suggestedDeckName?: string;
  focus?: string;
  mode: OcclusionMode;
  imageId: string;
  imageExt: ImageExt;
  imageMime: ImageMime;
  imageWidth: number;
  imageHeight: number;
  masks: OcclusionMask[];
  modelUsed: string;
  savedNoteId?: string;
  savedDeckId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoreState {
  version: 1;
  revision: number;
  settings: FsrsSettings;
  aiSettings: AiSettings;
  decks: OcclusionDeck[];
  notes: OcclusionNote[];
  cards: OcclusionCard[];
  logs: ReviewLog[];
  proposals: OcclusionProposal[];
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
  nextDueAt?: number | null;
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
  nextDueAt?: number | null;
}

export interface StateSnapshot {
  revision: number;
  settings: FsrsSettings;
  aiSettings: AiSettings;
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
  cardMode?: CardMode;
  masks: OcclusionMask[];
  recognitionFields?: RecognitionField[];
  note?: string;
  externalKey?: string;
  image?: SaveNoteImageInput;
  proposalId?: string;
}

export interface ImportBatchItemInput {
  externalKey?: string;
  title?: string;
  mimeType: string;
  dataBase64: string;
  note?: string;
  recognitionFields?: RecognitionField[];
  masks?: OcclusionMask[];
  mode?: OcclusionMode;
}

export interface ImportBatchInput {
  deckId?: string;
  deckName?: string;
  cardMode?: CardMode;
  updateExisting?: boolean;
  items: ImportBatchItemInput[];
}

export interface ImportBatchResult {
  deckId: string;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  cardIds: string[];
}

export interface HostPdfInfoResult {
  pageCount: number;
  title?: string;
  maxRenderPixels: number;
  maxBytes: number;
}

export interface HostPdfRenderPageResult {
  page: number;
  pageCount: number;
  width: number;
  height: number;
  mimeType: "image/png";
  dataBase64: string;
}

export interface HostPdfDocumentsApi {
  pdfInfo?: (
    file: File | Blob,
    options?: { signal?: AbortSignal },
  ) => Promise<HostPdfInfoResult>;
  renderPdfPage?: (
    file: File | Blob,
    options: { page: number; scale?: number; signal?: AbortSignal },
  ) => Promise<HostPdfRenderPageResult>;
}

export interface VisionModelOption {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
}

export interface ActiveVisionDefaultInfo {
  provider: string;
  id: string;
  label: string;
  source: "vision-slot" | "defaults";
}

export interface ListVisionModelsResult {
  models: VisionModelOption[];
  activeDefault: ActiveVisionDefaultInfo | null;
  aiSettings: AiSettings;
}

export interface DetectMasksInput {
  requestId?: string;
  imageBase64?: string;
  imageId?: string;
  focus?: string;
  titleHint?: string;
  modeHint?: OcclusionMode;
}

export interface DetectMasksResult {
  title: string;
  mode: OcclusionMode;
  masks: RectMask[];
  modelUsed: string;
  imageWidth: number;
  imageHeight: number;
}

export interface CancelDetectResult {
  cancelled: boolean;
}

export interface GetProposalResult {
  proposal: OcclusionProposal;
  decks: OcclusionDeck[];
  defaultDeckId: string | null;
}

export interface CommitProposalInput {
  proposalId: string;
  deckId?: string;
  newDeckName?: string;
  title?: string;
  mode?: OcclusionMode;
}

export interface CommitProposalResult {
  noteId: string;
  deckId: string;
  deckName: string;
  proposal: OcclusionProposal;
  state: StateSnapshot;
  alreadySaved: boolean;
}

export interface DismissProposalResult {
  proposal: OcclusionProposal;
}

export interface RegenerateProposalInput {
  proposalId: string;
  focus?: string;
}

export interface RegenerateProposalResult {
  proposal: OcclusionProposal;
}

export interface ProposalToolDetails {
  proposalId: string;
  title: string;
  maskCount: number;
  imageWidth: number;
  imageHeight: number;
  mode: OcclusionMode;
  suggestedDeckName?: string;
  modelUsed: string;
}

export type SaveSettingsInput = Partial<FsrsSettings> & {
  aiSettings?: Partial<AiSettings>;
};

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

export interface ExportAnkiInput {
  deckId?: string;
}

export interface ExportAnkiResult {
  filename: string;
  mime: "application/zip";
  base64: string;
  cardCount: number;
  noteCount: number;
  mediaCount: number;
  bytes: number;
}

export type MaskVisualState =
  | "target"
  | "occluded"
  | "hidden"
  | "revealed-target"
  | "revealed-outline";
