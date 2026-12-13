import { createSchedule } from "./scheduler.ts";
import type {
  CardMode,
  MaskVisualState,
  OcclusionCard,
  OcclusionMask,
  OcclusionMode,
  OcclusionNote,
  Point,
  PolygonMask,
  RecognitionField,
  RectMask,
} from "./types.ts";

export const MIN_MASKS = 1;
export const MAX_MASKS = 200;
export const MIN_RECT_DIM = 0.005;
export const MIN_POLYGON_POINTS = 3;
export const MAX_POLYGON_POINTS = 256;
export const MIN_POLYGON_AREA = 1e-5;
export const MAX_MASK_NOTE_LEN = 2000;
export const MAX_MASK_LABEL_LEN = 200;
export const MAX_TITLE_LEN = 200;
export const MAX_IMAGE_DIM = 16384;
export const RECOGNITION_TARGET_KEY = "recognition";
export const MAX_RECOGNITION_FIELDS = 20;
export const MAX_RECOGNITION_LABEL_LEN = 120;
export const MAX_RECOGNITION_VALUE_LEN = 2000;
export const MAX_NOTE_TEXT_LEN = 4000;
export const MAX_EXTERNAL_KEY_LEN = 256;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function resolveCardMode(cardMode?: unknown): CardMode {
  if (cardMode === undefined || cardMode === null || cardMode === "occlusion") {
    return "occlusion";
  }
  if (cardMode === "recognition") {
    return "recognition";
  }
  throw new Error("Érvénytelen kártyamód (csak occlusion vagy recognition engedélyezett).");
}

export function validateRecognitionContent(
  rawFields: unknown,
  rawNote: unknown,
  options: { allowEmpty?: boolean } = {},
): { recognitionFields: RecognitionField[]; note?: string } {
  let recognitionFields: RecognitionField[] = [];
  if (rawFields !== undefined && rawFields !== null) {
    if (!Array.isArray(rawFields)) {
      throw new Error("A felismerés szempontmezők listája érvénytelen.");
    }
    if (rawFields.length > MAX_RECOGNITION_FIELDS) {
      throw new Error(`Legfeljebb ${MAX_RECOGNITION_FIELDS} szempontmező engedélyezett.`);
    }
    const cleaned: RecognitionField[] = [];
    for (let i = 0; i < rawFields.length; i++) {
      const item = rawFields[i] as Record<string, unknown> | null;
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`Érvénytelen szempontmező (#${i + 1}).`);
      }
      if (typeof item.label !== "string") {
        throw new Error(`A szempontmező címe szöveg lehet (#${i + 1}).`);
      }
      if (typeof item.value !== "string") {
        throw new Error(`A szempontmező értéke szöveg lehet (#${i + 1}).`);
      }
      const label = item.label.trim();
      const value = item.value.trim();
      if (label.length > MAX_RECOGNITION_LABEL_LEN) {
        throw new Error(`A szempontmező címe legfeljebb ${MAX_RECOGNITION_LABEL_LEN} karakter lehet.`);
      }
      if (value.length > MAX_RECOGNITION_VALUE_LEN) {
        throw new Error(`A szempontmező értéke legfeljebb ${MAX_RECOGNITION_VALUE_LEN} karakter lehet.`);
      }
      if (value.length > 0) {
        cleaned.push({ label, value });
      }
    }
    recognitionFields = cleaned;
  }

  let note: string | undefined;
  if (rawNote !== undefined && rawNote !== null && rawNote !== "") {
    if (typeof rawNote !== "string") {
      throw new Error("A kártya jegyzete szöveg lehet.");
    }
    const trimmed = rawNote.trim();
    if (trimmed.length > MAX_NOTE_TEXT_LEN) {
      throw new Error(`A kártya jegyzete legfeljebb ${MAX_NOTE_TEXT_LEN} karakter lehet.`);
    }
    if (trimmed.length > 0) {
      note = trimmed;
    }
  }

  if (!options.allowEmpty && recognitionFields.length === 0 && !note) {
    throw new Error("Felismerés módban legalább egy kitöltött szempontmező vagy jegyzet kötelező.");
  }

  return { recognitionFields, ...(note !== undefined ? { note } : {}) };
}

export function shoelaceArea(points: readonly Point[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

export function pointInPolygon(pt: Point, points: readonly Point[]): boolean {
  if (points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const pi = points[i]!;
    const pj = points[j]!;
    const intersects =
      pi.y > pt.y !== pj.y > pt.y &&
      pt.x < ((pj.x - pi.x) * (pt.y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function pointInMask(pt: Point, mask: OcclusionMask): boolean {
  if (mask.kind === "rect") {
    return pt.x >= mask.x && pt.x <= mask.x + mask.w && pt.y >= mask.y && pt.y <= mask.y + mask.h;
  }
  return pointInPolygon(pt, mask.points);
}

export function getMaskTargetKey(mask: Pick<OcclusionMask, "id" | "groupId">): string {
  return mask.groupId ? `group:${mask.groupId}` : `mask:${mask.id}`;
}

export function normalizeMaskGroups(masks: readonly OcclusionMask[]): OcclusionMask[] {
  const groupCounts = new Map<string, number>();
  for (const m of masks) {
    if (m.groupId) {
      groupCounts.set(m.groupId, (groupCounts.get(m.groupId) ?? 0) + 1);
    }
  }
  return masks.map((m) => {
    const normalizedGroup = m.groupId && (groupCounts.get(m.groupId) ?? 0) >= 2 ? m.groupId : null;
    return m.kind === "rect"
      ? { ...m, groupId: normalizedGroup }
      : { ...m, groupId: normalizedGroup, points: m.points.map((p) => ({ x: p.x, y: p.y })) };
  });
}

function isUnitFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

export function validateNoteMetadata(
  title: unknown,
  imageWidth: unknown,
  imageHeight: unknown,
): { title: string; imageWidth: number; imageHeight: number } {
  if (typeof title !== "string") throw new Error("A kártya címe kötelező.");
  const trimmed = title.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_TITLE_LEN) {
    throw new Error(`A kártya címe 1–${MAX_TITLE_LEN} karakter lehet.`);
  }
  if (
    typeof imageWidth !== "number" ||
    !Number.isInteger(imageWidth) ||
    imageWidth < 1 ||
    imageWidth > MAX_IMAGE_DIM
  ) {
    throw new Error(`A kép szélessége 1–${MAX_IMAGE_DIM} egész pixel lehet.`);
  }
  if (
    typeof imageHeight !== "number" ||
    !Number.isInteger(imageHeight) ||
    imageHeight < 1 ||
    imageHeight > MAX_IMAGE_DIM
  ) {
    throw new Error(`A kép magassága 1–${MAX_IMAGE_DIM} egész pixel lehet.`);
  }
  return { title: trimmed, imageWidth, imageHeight };
}

export function validateMasks(rawMasks: unknown, cardMode: CardMode = "occlusion"): OcclusionMask[] {
  if (!Array.isArray(rawMasks)) {
    throw new Error("A maszkok listája érvénytelen.");
  }
  if (cardMode === "recognition" && rawMasks.length === 0) {
    return [];
  }
  if (cardMode !== "recognition" && rawMasks.length < MIN_MASKS) {
    throw new Error("Legalább 1 maszk szükséges a mentéshez.");
  }
  if (rawMasks.length > MAX_MASKS) {
    throw new Error(`Legfeljebb ${MAX_MASKS} maszk engedélyezett kártyánként.`);
  }

  const seenIds = new Set<string>();
  const validated: OcclusionMask[] = [];

  for (let idx = 0; idx < rawMasks.length; idx++) {
    const item = rawMasks[idx] as Record<string, unknown> | null;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Érvénytelen maszk objektum (#${idx + 1}).`);
    }
    const id = item.id;
    if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new Error(`Érvénytelen maszk azonosító (#${idx + 1}).`);
    }
    if (seenIds.has(id)) {
      throw new Error(`A maszk azonosítók nem lehetnek ismétlődőek (egyedi id szükséges): ${id}`);
    }
    seenIds.add(id);

    let groupId: string | null = null;
    if (item.groupId !== null && item.groupId !== undefined) {
      if (typeof item.groupId !== "string" || !ID_RE.test(item.groupId)) {
        throw new Error(`Érvénytelen csoport-azonosító: ${id}`);
      }
      groupId = item.groupId;
    }

    const orderRaw = item.order ?? idx;
    if (typeof orderRaw !== "number" || !Number.isFinite(orderRaw) || orderRaw < 0) {
      throw new Error(`Érvénytelen maszk sorrend: ${id}`);
    }
    const order = Math.trunc(orderRaw);

    let label: string | undefined;
    if (item.label !== undefined && item.label !== "") {
      if (typeof item.label !== "string" || item.label.length > MAX_MASK_LABEL_LEN) {
        throw new Error(`A maszk címkéje legfeljebb ${MAX_MASK_LABEL_LEN} karakter lehet.`);
      }
      label = item.label;
    }

    let note: string | undefined;
    if (item.note !== undefined && item.note !== "") {
      if (typeof item.note !== "string" || item.note.length > MAX_MASK_NOTE_LEN) {
        throw new Error(`A maszk megjegyzése legfeljebb ${MAX_MASK_NOTE_LEN} karakter lehet.`);
      }
      note = item.note;
    }

    if (item.kind === "rect") {
      const { x, y, w, h } = item;
      if (!isUnitFinite(x) || !isUnitFinite(y) || !isUnitFinite(w) || !isUnitFinite(h)) {
        throw new Error(`A téglalap koordinátái [0, 1] közötti véges számok lehetnek (${id}).`);
      }
      if (w < MIN_RECT_DIM || h < MIN_RECT_DIM) {
        throw new Error(`A téglalap minimális mérete ${MIN_RECT_DIM} (${id}).`);
      }
      if (x + w > 1 || y + h > 1) {
        throw new Error(`A téglalap nem lóghat túl az [0, 1] határon (${id}).`);
      }
      const rect: RectMask = {
        id,
        kind: "rect",
        x,
        y,
        w,
        h,
        groupId,
        order,
        ...(label !== undefined ? { label } : {}),
        ...(note !== undefined ? { note } : {}),
      };
      validated.push(rect);
    } else if (item.kind === "polygon") {
      if (!Array.isArray(item.points)) {
        throw new Error(`A sokszög pontjai hiányoznak (${id}).`);
      }
      if (item.points.length < MIN_POLYGON_POINTS || item.points.length > MAX_POLYGON_POINTS) {
        throw new Error(`A sokszög ${MIN_POLYGON_POINTS}–${MAX_POLYGON_POINTS} csúcsból állhat (${id}).`);
      }
      const points: Point[] = [];
      for (const rawPt of item.points) {
        const pt = rawPt as Record<string, unknown> | null;
        if (!pt || typeof pt !== "object" || !isUnitFinite(pt.x) || !isUnitFinite(pt.y)) {
          throw new Error(`A sokszög pontjai [0, 1] közötti véges számok lehetnek (${id}).`);
        }
        points.push({ x: pt.x, y: pt.y });
      }
      if (Math.abs(shoelaceArea(points)) < MIN_POLYGON_AREA) {
        throw new Error(`A sokszög területe túl kicsi (min. ${MIN_POLYGON_AREA}) (${id}).`);
      }
      const poly: PolygonMask = {
        id,
        kind: "polygon",
        points,
        groupId,
        order,
        ...(label !== undefined ? { label } : {}),
        ...(note !== undefined ? { note } : {}),
      };
      validated.push(poly);
    } else {
      throw new Error(`Ismeretlen maszk típus (${id}).`);
    }
  }

  return normalizeMaskGroups(validated);
}

function compareMasksByOrderThenId(a: OcclusionMask, b: OcclusionMask): number {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareSeenSourceCards(a: OcclusionCard, b: OcclusionCard): number {
  if (a.schedule.stability !== b.schedule.stability) {
    return a.schedule.stability - b.schedule.stability;
  }
  if (a.schedule.due !== b.schedule.due) {
    return a.schedule.due - b.schedule.due;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function defaultCardId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `card-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function syncNoteCards(
  oldNote: OcclusionNote | null,
  nextMasks: readonly OcclusionMask[],
  existingCards: readonly OcclusionCard[],
  deckId: string,
  now: number,
  noteId?: string,
  idFactory: () => string = defaultCardId,
  cardMode?: CardMode,
): { normalizedMasks: OcclusionMask[]; nextCards: OcclusionCard[] } {
  const resolvedNoteId = noteId ?? oldNote?.id ?? "";
  const effectiveCardMode: CardMode = cardMode ?? resolveCardMode(oldNote?.cardMode);

  // Map existing cards for this note by targetKey
  const existingByKey = new Map<string, OcclusionCard>();
  for (const card of existingCards) {
    if (!resolvedNoteId || card.noteId === resolvedNoteId) {
      existingByKey.set(card.targetKey, card);
    }
  }

  if (effectiveCardMode === "recognition") {
    const existingRecog = existingByKey.get(RECOGNITION_TARGET_KEY);
    const recogCard: OcclusionCard = existingRecog
      ? {
          ...existingRecog,
          deckId,
          noteId: resolvedNoteId || existingRecog.noteId,
          schedule: { ...existingRecog.schedule },
        }
      : {
          id: idFactory(),
          noteId: resolvedNoteId,
          deckId,
          targetKey: RECOGNITION_TARGET_KEY,
          schedule: createSchedule(now),
          createdAt: now,
        };
    return { normalizedMasks: [], nextCards: [recogCard] };
  }

  const normalizedMasks = normalizeMaskGroups(nextMasks);

  // Previous mask -> old targetKey and old groupId
  const oldMaskById = new Map<string, OcclusionMask>();
  if (oldNote) {
    for (const m of normalizeMaskGroups(oldNote.masks)) {
      oldMaskById.set(m.id, m);
    }
  }

  // Group next masks by targetKey
  const nextTargets = new Map<string, OcclusionMask[]>();
  for (const mask of normalizedMasks) {
    const key = getMaskTargetKey(mask);
    const list = nextTargets.get(key);
    if (list) list.push(mask);
    else nextTargets.set(key, [mask]);
  }
  for (const list of nextTargets.values()) {
    list.sort(compareMasksByOrderThenId);
  }

  const nextByKey = new Map<string, OcclusionCard>();
  const consumedOldKeys = new Set<string>();

  // Branch (a): Unchanged targetKey -> preserve 1:1 (id, schedule, createdAt)
  for (const key of nextTargets.keys()) {
    const existing = existingByKey.get(key);
    if (existing) {
      nextByKey.set(key, {
        ...existing,
        deckId,
        noteId: resolvedNoteId || existing.noteId,
        schedule: { ...existing.schedule },
      });
      consumedOldKeys.add(key);
    }
  }

  // Branches (b) & (d): Old group:<gid> disappeared -> 1-mask dissolution (b) or multi-mask split (d)
  for (const [oldKey, oldCard] of existingByKey.entries()) {
    if (consumedOldKeys.has(oldKey) || !oldKey.startsWith("group:")) continue;
    const oldGid = oldKey.slice("group:".length);

    // Find next ungrouped masks (mask:<id>) that previously belonged to oldGid
    const candidates: OcclusionMask[] = [];
    for (const mask of normalizedMasks) {
      if (mask.groupId !== null) continue;
      const newKey = getMaskTargetKey(mask);
      if (nextByKey.has(newKey)) continue;
      const prevMask = oldMaskById.get(mask.id);
      if (prevMask && prevMask.groupId === oldGid) {
        candidates.push(mask);
      }
    }
    if (candidates.length === 0) continue;

    candidates.sort(compareMasksByOrderThenId);
    const inheritor = candidates[0]!;
    const inheritorKey = getMaskTargetKey(inheritor);
    // (b) single candidate or (d) first candidate inherits group card id + schedule
    nextByKey.set(inheritorKey, {
      ...oldCard,
      deckId,
      noteId: resolvedNoteId || oldCard.noteId,
      targetKey: inheritorKey,
      schedule: { ...oldCard.schedule },
    });
    consumedOldKeys.add(oldKey);

    // Remaining split candidates get fresh schedule (state: 0)
    for (let i = 1; i < candidates.length; i++) {
      const m = candidates[i]!;
      const k = getMaskTargetKey(m);
      nextByKey.set(k, {
        id: idFactory(),
        noteId: resolvedNoteId,
        deckId,
        targetKey: k,
        schedule: createSchedule(now),
        createdAt: now,
      });
    }
  }

  // Branch (c): Merge -> new group:<gid> inherits lowest-stability seen disappearing source card
  for (const [key, masksInTarget] of nextTargets.entries()) {
    if (nextByKey.has(key) || !key.startsWith("group:")) continue;

    const sourceCards: OcclusionCard[] = [];
    const seenOldKeysForGroup = new Set<string>();
    for (const m of masksInTarget) {
      const prevMask = oldMaskById.get(m.id);
      if (!prevMask) continue;
      const oldKey = getMaskTargetKey(prevMask);
      if (consumedOldKeys.has(oldKey) || seenOldKeysForGroup.has(oldKey)) continue;
      const oldCard = existingByKey.get(oldKey);
      if (oldCard) {
        sourceCards.push(oldCard);
        seenOldKeysForGroup.add(oldKey);
      }
    }

    const seenSources = sourceCards.filter((c) => c.schedule.state !== 0);
    seenSources.sort(compareSeenSourceCards);
    const winner = seenSources[0];

    for (const ok of seenOldKeysForGroup) {
      consumedOldKeys.add(ok);
    }

    nextByKey.set(key, {
      id: idFactory(),
      noteId: resolvedNoteId,
      deckId,
      targetKey: key,
      schedule: winner ? { ...winner.schedule } : createSchedule(now),
      createdAt: now,
    });
  }

  // Any remaining new targets get fresh cards
  for (const key of nextTargets.keys()) {
    if (nextByKey.has(key)) continue;
    nextByKey.set(key, {
      id: idFactory(),
      noteId: resolvedNoteId,
      deckId,
      targetKey: key,
      schedule: createSchedule(now),
      createdAt: now,
    });
  }

  // Stable deterministic order matching mask order
  const orderedKeys = [...nextTargets.entries()]
    .sort((a, b) => compareMasksByOrderThenId(a[1][0]!, b[1][0]!))
    .map(([k]) => k);

  const nextCards = orderedKeys.map((k) => nextByKey.get(k)!);
  return { normalizedMasks, nextCards };
}

export function getMaskVisibility(
  mask: Pick<OcclusionMask, "id" | "groupId">,
  activeTargetKey: string,
  mode: OcclusionMode,
  revealed: boolean,
  toggleAllHidden: boolean,
): MaskVisualState {
  const isTarget = getMaskTargetKey(mask) === activeTargetKey;

  if (!revealed) {
    if (toggleAllHidden) return "revealed-outline";
    if (isTarget) return "target";
    return mode === "hide-all-guess-one" ? "occluded" : "hidden";
  }

  if (toggleAllHidden) {
    return isTarget ? "revealed-target" : "revealed-outline";
  }
  if (isTarget) return "revealed-target";
  return mode === "hide-all-guess-one" ? "occluded" : "hidden";
}

export interface NormalizedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function computeBoxIoU(a: NormalizedBox, b: NormalizedBox): number {
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(a.x + a.w, b.x + b.w);
  const iy2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? Math.min(1, inter / union) : 0;
}

export function maskBoundingBox(mask: OcclusionMask): NormalizedBox {
  if (mask.kind === "rect") {
    return { x: mask.x, y: mask.y, w: mask.w, h: mask.h };
  }
  if (mask.points.length === 0) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  let minX = mask.points[0]!.x;
  let minY = mask.points[0]!.y;
  let maxX = minX;
  let maxY = minY;
  for (let i = 1; i < mask.points.length; i++) {
    const p = mask.points[i]!;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
}

export function generateAiMaskId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `m-ai-${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  }
  const hex = Math.floor(Math.random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, "0");
  return `m-ai-${hex}`;
}

function normalizeMaskLabel(label?: string): string {
  if (!label) return "";
  return label
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function computeLabelSimilarity(normA: string, normB: string): number {
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const setA = new Set(normA.split(" "));
  const setB = new Set(normB.split(" "));
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function reconcileMasks(
  existingMasks: readonly OcclusionMask[],
  incomingMasks: readonly RectMask[],
  idFactory: () => string = generateAiMaskId,
): RectMask[] {
  const existingNormLabels = existingMasks.map((m) => normalizeMaskLabel(m.label));
  const incomingNormLabels = incomingMasks.map((m) => normalizeMaskLabel(m.label));

  const existingLabelCounts = new Map<string, number>();
  for (const lbl of existingNormLabels) {
    if (lbl) existingLabelCounts.set(lbl, (existingLabelCounts.get(lbl) ?? 0) + 1);
  }
  const incomingLabelCounts = new Map<string, number>();
  for (const lbl of incomingNormLabels) {
    if (lbl) incomingLabelCounts.set(lbl, (incomingLabelCounts.get(lbl) ?? 0) + 1);
  }

  const existingBoxes = existingMasks.map((m) => maskBoundingBox(m));

  interface PairCandidate {
    ei: number;
    ii: number;
    score: number;
    iou: number;
  }
  const candidates: PairCandidate[] = [];

  for (let ei = 0; ei < existingMasks.length; ei++) {
    const eBox = existingBoxes[ei]!;
    const eCx = eBox.x + eBox.w / 2;
    const eCy = eBox.y + eBox.h / 2;
    const eLbl = existingNormLabels[ei]!;

    for (let ii = 0; ii < incomingMasks.length; ii++) {
      const iMask = incomingMasks[ii]!;
      const iCx = iMask.x + iMask.w / 2;
      const iCy = iMask.y + iMask.h / 2;
      const iLbl = incomingNormLabels[ii]!;

      const iou = computeBoxIoU(eBox, iMask);
      const centerDist = Math.hypot(eCx - iCx, eCy - iCy);
      const labelSim = computeLabelSimilarity(eLbl, iLbl);

      const eligible =
        iou >= 0.35 ||
        (iou >= 0.15 && centerDist <= 0.06 && labelSim >= 0.8) ||
        (labelSim === 1 &&
          centerDist <= 0.10 &&
          existingLabelCounts.get(eLbl) === 1 &&
          incomingLabelCounts.get(iLbl) === 1);

      if (!eligible) continue;

      const score = 0.65 * iou + 0.25 * labelSim + 0.10 * Math.max(0, 1 - centerDist / 0.15);
      candidates.push({ ei, ii, score, iou });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.iou !== a.iou) return b.iou - a.iou;
    if (a.ei !== b.ei) return a.ei - b.ei;
    return a.ii - b.ii;
  });

  const matchedExisting = new Set<number>();
  const matchByIncoming = new Map<number, OcclusionMask>();
  for (const c of candidates) {
    if (matchedExisting.has(c.ei) || matchByIncoming.has(c.ii)) continue;
    matchedExisting.add(c.ei);
    matchByIncoming.set(c.ii, existingMasks[c.ei]!);
  }

  const usedIds = new Set<string>(existingMasks.map((m) => m.id));
  const nextFreshId = (): string => {
    for (let attempt = 0; attempt < 64; attempt++) {
      const candidate = idFactory();
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate);
        return candidate;
      }
    }
    let fallback = generateAiMaskId();
    while (usedIds.has(fallback)) {
      fallback = generateAiMaskId();
    }
    usedIds.add(fallback);
    return fallback;
  };

  const assembled: RectMask[] = incomingMasks.map((inc, ii) => {
    const matched = matchByIncoming.get(ii);
    if (matched) {
      const label = inc.label ?? matched.label;
      const note = inc.note ?? matched.note;
      return {
        id: matched.id,
        kind: "rect",
        x: inc.x,
        y: inc.y,
        w: inc.w,
        h: inc.h,
        groupId: matched.groupId,
        order: inc.order,
        ...(label !== undefined ? { label } : {}),
        ...(note !== undefined ? { note } : {}),
      };
    }
    return {
      id: nextFreshId(),
      kind: "rect",
      x: inc.x,
      y: inc.y,
      w: inc.w,
      h: inc.h,
      groupId: null,
      order: inc.order,
      ...(inc.label !== undefined ? { label: inc.label } : {}),
      ...(inc.note !== undefined ? { note: inc.note } : {}),
    };
  });

  return normalizeMaskGroups(assembled) as RectMask[];
}

export function getReviewHeaderTitle(
  note: Pick<OcclusionNote, "title" | "cardMode">,
  revealed: boolean,
): string {
  if (resolveCardMode(note.cardMode) === "recognition" && !revealed) {
    return "Felismerés";
  }
  return note.title;
}
