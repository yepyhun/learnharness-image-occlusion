"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/backend.ts
var backend_exports = {};
__export(backend_exports, {
  activate: () => activate,
  createBackendService: () => createBackendService
});
module.exports = __toCommonJS(backend_exports);
var import_node_crypto3 = __toESM(require("node:crypto"), 1);

// src/scheduler.ts
var W = Object.freeze([
  0.212,
  1.2931,
  2.3065,
  8.2956,
  6.4133,
  0.8334,
  3.0194,
  1e-3,
  1.8722,
  0.1666,
  0.796,
  1.4835,
  0.0614,
  0.2629,
  1.6483,
  0.6014,
  1.8729,
  0.5425,
  0.0912,
  0.0658,
  0.1542
]);
var MINUTE = 6e4;
var DAY = 864e5;
var clamp = (v, min, max) => Math.min(Math.max(v, min), max);
var round8 = (v) => +v.toFixed(8);
var DECAY = -W[20];
var FACTOR = round8(Math.exp(Math.pow(DECAY, -1) * Math.log(0.9)) - 1);
function timestamp(now) {
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) {
    throw new RangeError("Expected a finite epoch-millisecond timestamp");
  }
  return now;
}
function dayBounds(now, startHour = 4) {
  timestamp(now);
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    throw new RangeError("dayStart must be an integer from 0 to 23");
  }
  const start = new Date(now);
  start.setHours(startHour, 0, 0, 0);
  if (+start > now) {
    start.setDate(start.getDate() - 1);
    start.setHours(startHour, 0, 0, 0);
  }
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  end.setHours(startHour, 0, 0, 0);
  return { start: +start, end: +end };
}
function studyDay(now, startHour = 4) {
  const date = new Date(dayBounds(now, startHour).start);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function ordinal(now, startHour) {
  const date = new Date(dayBounds(now, startHour).start);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}
function reviewDue(now, days, dayStart) {
  const date = new Date(dayBounds(now, dayStart).start);
  date.setDate(date.getDate() + days);
  date.setHours(dayStart, 0, 0, 0);
  return +date;
}
function settingsFor(settings = {}) {
  const retention = settings.retention ?? 0.9;
  if (!Number.isFinite(retention) || retention <= 0 || retention > 1) {
    throw new RangeError("retention must be in (0, 1]");
  }
  const learningSteps = settings.learningSteps ?? [1, 10];
  const relearningSteps = settings.relearningSteps ?? [10];
  for (const steps of [learningSteps, relearningSteps]) {
    if (!Array.isArray(steps) || steps.some((step) => !Number.isFinite(step) || step <= 0)) {
      throw new RangeError("Learning steps must be arrays of positive minutes");
    }
  }
  const dayStart = settings.dayStart ?? 4;
  dayBounds(0, dayStart);
  return {
    learningSteps,
    relearningSteps,
    dayStart,
    modifier: round8((Math.pow(retention, 1 / DECAY) - 1) / FACTOR)
  };
}
function createSchedule(now = Date.now()) {
  return {
    due: timestamp(now),
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    learning_steps: 0,
    state: 0,
    last_review: null
  };
}
function initDifficulty(rating) {
  return round8(W[4] - Math.exp((rating - 1) * W[5]) + 1);
}
function nextDifficulty(difficulty, rating) {
  const delta = round8(-W[6] * (rating - 3) * (10 - difficulty) / 9);
  return clamp(round8(W[7] * initDifficulty(4) + (1 - W[7]) * (difficulty + delta)), 1, 10);
}
function shortStability(stability, rating) {
  const increase = Math.pow(stability, -W[19]) * Math.exp(W[17] * (rating - 3 + W[18]));
  return round8(clamp(stability * (rating >= 3 ? Math.max(increase, 1) : increase), 1e-3, 36500));
}
function reviewStability(schedule, rating, elapsed) {
  const { difficulty: d, stability: s } = schedule;
  const r = round8(Math.pow(1 + FACTOR * elapsed / s, DECAY));
  if (rating === 1) {
    const forgotten = round8(
      clamp(W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]), 1e-3, 36500)
    );
    return clamp(round8(s / Math.exp(W[17] * W[18])), 1e-3, forgotten);
  }
  const hard = rating === 2 ? W[15] : 1;
  const easy = rating === 4 ? W[16] : 1;
  return round8(
    clamp(s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * hard * easy), 1e-3, 36500)
  );
}
function interval(stability, settings) {
  return clamp(Math.round(stability * settings.modifier), 1, 36500);
}
function learningInfo(schedule, rating, settings) {
  const steps = schedule.state === 2 || schedule.state === 3 ? settings.relearningSteps : settings.learningSteps;
  let step = schedule.learning_steps || 0;
  if (schedule.state === 1 && rating >= 3) step += 1;
  if (steps.length === 0 || step >= steps.length) return { minutes: 0, step: 0 };
  const currentStep = steps[step];
  if (schedule.state === 2) return { minutes: currentStep, step: 0 };
  if (rating === 1) return { minutes: steps[0], step: 0 };
  if (rating === 2) {
    return {
      minutes: Math.round(steps.length === 1 ? steps[0] * 1.5 : (steps[0] + steps[1]) / 2),
      step
    };
  }
  const nextStep = steps[step + 1];
  if (rating === 3 && nextStep !== void 0) return { minutes: Math.round(nextStep), step: step + 1 };
  return { minutes: 0, step: 0 };
}
function applySteps(next, previous, rating, now, settings) {
  const { minutes, step } = learningInfo(previous, rating, settings);
  if (minutes > 0) {
    next.learning_steps = step;
    next.scheduled_days = Math.floor(minutes / 1440);
    next.state = minutes < 1440 ? previous.state === 2 ? 3 : previous.state || 1 : 2;
    next.due = now + Math.round(minutes) * MINUTE;
  } else {
    next.learning_steps = 0;
    next.state = 2;
    next.scheduled_days = interval(next.stability, settings);
    next.due = reviewDue(now, next.scheduled_days, settings.dayStart);
  }
}
function rate(inputSchedule, rating, now = Date.now(), settings = {}) {
  timestamp(now);
  if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
    throw new RangeError("rating must be 1\u20134");
  }
  if (!inputSchedule || !Number.isInteger(inputSchedule.state) || inputSchedule.state < 0 || inputSchedule.state > 3) {
    throw new RangeError("Invalid schedule state");
  }
  const options = settingsFor(settings);
  let schedule = inputSchedule;
  const steps = schedule.state === 2 || schedule.state === 3 ? options.relearningSteps : options.learningSteps;
  if (steps.length && schedule.learning_steps >= steps.length) {
    schedule = { ...schedule, learning_steps: steps.length - 1 };
  }
  const elapsed = schedule.state === 0 || schedule.last_review == null ? 0 : Math.max(0, ordinal(now, options.dayStart) - ordinal(schedule.last_review, options.dayStart));
  const next = {
    ...schedule,
    elapsed_days: elapsed,
    reps: schedule.reps + 1,
    last_review: now
  };
  if (schedule.state === 0) {
    const initialW = W[rating - 1] ?? W[0];
    next.stability = Math.max(initialW, 0.1);
    next.difficulty = clamp(initDifficulty(rating), 1, 10);
  } else {
    next.difficulty = nextDifficulty(schedule.difficulty, rating);
    next.stability = schedule.state === 2 ? reviewStability(schedule, rating, elapsed) : shortStability(schedule.stability, rating);
  }
  if (schedule.state !== 2 || rating === 1) {
    if (schedule.state === 2) next.lapses += 1;
    applySteps(next, schedule, rating, now, options);
  } else {
    const hard = Math.min(
      interval(reviewStability(schedule, 2, elapsed), options),
      interval(reviewStability(schedule, 3, elapsed), options)
    );
    const good = Math.max(interval(reviewStability(schedule, 3, elapsed), options), hard + 1);
    const easy = Math.max(interval(reviewStability(schedule, 4, elapsed), options), good + 1);
    const byRating = { 2: hard, 3: good, 4: easy };
    next.scheduled_days = byRating[rating];
    next.state = 2;
    next.learning_steps = 0;
    next.due = reviewDue(now, next.scheduled_days, options.dayStart);
  }
  if (next.state === 2) {
    next.dueDay = studyDay(next.due, options.dayStart);
  } else {
    delete next.dueDay;
  }
  return next;
}
function preview(schedule, now = Date.now(), settings = {}) {
  return {
    1: rate(schedule, 1, now, settings),
    2: rate(schedule, 2, now, settings),
    3: rate(schedule, 3, now, settings),
    4: rate(schedule, 4, now, settings)
  };
}
function previewIntervalsMs(schedule, now = Date.now(), settings = {}) {
  const p = preview(schedule, now, settings);
  return {
    1: Math.max(0, p[1].due - now),
    2: Math.max(0, p[2].due - now),
    3: Math.max(0, p[3].due - now),
    4: Math.max(0, p[4].due - now)
  };
}
function isDue(schedule, now = Date.now(), startHour = 4) {
  const today = studyDay(now, startHour);
  if (schedule.state === 2 && schedule.dueDay) return today >= schedule.dueDay;
  return schedule.due <= now;
}
function countNewIntroducedToday(logs, deckId, day) {
  let count = 0;
  for (const log of logs) {
    if (log.deckId === deckId && log.studyDay === day && log.stateBefore === 0) {
      count += 1;
    }
  }
  return count;
}
function canIntroduceNewCard(deck, logs, day) {
  if (deck.newLimit <= 0) return false;
  return countNewIntroducedToday(logs, deck.id, day) < deck.newLimit;
}

// src/geometry.ts
var MIN_MASKS = 1;
var MAX_MASKS = 200;
var MIN_RECT_DIM = 5e-3;
var MIN_POLYGON_POINTS = 3;
var MAX_POLYGON_POINTS = 256;
var MIN_POLYGON_AREA = 1e-5;
var MAX_MASK_NOTE_LEN = 2e3;
var MAX_MASK_LABEL_LEN = 200;
var MAX_TITLE_LEN = 200;
var MAX_IMAGE_DIM = 16384;
var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function shoelaceArea(points) {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}
function getMaskTargetKey(mask) {
  return mask.groupId ? `group:${mask.groupId}` : `mask:${mask.id}`;
}
function normalizeMaskGroups(masks) {
  const groupCounts = /* @__PURE__ */ new Map();
  for (const m of masks) {
    if (m.groupId) {
      groupCounts.set(m.groupId, (groupCounts.get(m.groupId) ?? 0) + 1);
    }
  }
  return masks.map((m) => {
    const normalizedGroup = m.groupId && (groupCounts.get(m.groupId) ?? 0) >= 2 ? m.groupId : null;
    return m.kind === "rect" ? { ...m, groupId: normalizedGroup } : { ...m, groupId: normalizedGroup, points: m.points.map((p) => ({ x: p.x, y: p.y })) };
  });
}
function isUnitFinite(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}
function validateNoteMetadata(title, imageWidth, imageHeight) {
  if (typeof title !== "string") throw new Error("A k\xE1rtya c\xEDme k\xF6telez\u0151.");
  const trimmed = title.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_TITLE_LEN) {
    throw new Error(`A k\xE1rtya c\xEDme 1\u2013${MAX_TITLE_LEN} karakter lehet.`);
  }
  if (typeof imageWidth !== "number" || !Number.isInteger(imageWidth) || imageWidth < 1 || imageWidth > MAX_IMAGE_DIM) {
    throw new Error(`A k\xE9p sz\xE9less\xE9ge 1\u2013${MAX_IMAGE_DIM} eg\xE9sz pixel lehet.`);
  }
  if (typeof imageHeight !== "number" || !Number.isInteger(imageHeight) || imageHeight < 1 || imageHeight > MAX_IMAGE_DIM) {
    throw new Error(`A k\xE9p magass\xE1ga 1\u2013${MAX_IMAGE_DIM} eg\xE9sz pixel lehet.`);
  }
  return { title: trimmed, imageWidth, imageHeight };
}
function validateMasks(rawMasks) {
  if (!Array.isArray(rawMasks)) {
    throw new Error("A maszkok list\xE1ja \xE9rv\xE9nytelen.");
  }
  if (rawMasks.length < MIN_MASKS) {
    throw new Error("Legal\xE1bb 1 maszk sz\xFCks\xE9ges a ment\xE9shez.");
  }
  if (rawMasks.length > MAX_MASKS) {
    throw new Error(`Legfeljebb ${MAX_MASKS} maszk enged\xE9lyezett k\xE1rty\xE1nk\xE9nt.`);
  }
  const seenIds = /* @__PURE__ */ new Set();
  const validated = [];
  for (let idx = 0; idx < rawMasks.length; idx++) {
    const item = rawMasks[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`\xC9rv\xE9nytelen maszk objektum (#${idx + 1}).`);
    }
    const id = item.id;
    if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new Error(`\xC9rv\xE9nytelen maszk azonos\xEDt\xF3 (#${idx + 1}).`);
    }
    if (seenIds.has(id)) {
      throw new Error(`A maszk azonos\xEDt\xF3k nem lehetnek ism\xE9tl\u0151d\u0151ek (egyedi id sz\xFCks\xE9ges): ${id}`);
    }
    seenIds.add(id);
    let groupId = null;
    if (item.groupId !== null && item.groupId !== void 0) {
      if (typeof item.groupId !== "string" || !ID_RE.test(item.groupId)) {
        throw new Error(`\xC9rv\xE9nytelen csoport-azonos\xEDt\xF3: ${id}`);
      }
      groupId = item.groupId;
    }
    const orderRaw = item.order ?? idx;
    if (typeof orderRaw !== "number" || !Number.isFinite(orderRaw) || orderRaw < 0) {
      throw new Error(`\xC9rv\xE9nytelen maszk sorrend: ${id}`);
    }
    const order = Math.trunc(orderRaw);
    let label;
    if (item.label !== void 0 && item.label !== "") {
      if (typeof item.label !== "string" || item.label.length > MAX_MASK_LABEL_LEN) {
        throw new Error(`A maszk c\xEDmk\xE9je legfeljebb ${MAX_MASK_LABEL_LEN} karakter lehet.`);
      }
      label = item.label;
    }
    let note;
    if (item.note !== void 0 && item.note !== "") {
      if (typeof item.note !== "string" || item.note.length > MAX_MASK_NOTE_LEN) {
        throw new Error(`A maszk megjegyz\xE9se legfeljebb ${MAX_MASK_NOTE_LEN} karakter lehet.`);
      }
      note = item.note;
    }
    if (item.kind === "rect") {
      const { x, y, w, h } = item;
      if (!isUnitFinite(x) || !isUnitFinite(y) || !isUnitFinite(w) || !isUnitFinite(h)) {
        throw new Error(`A t\xE9glalap koordin\xE1t\xE1i [0, 1] k\xF6z\xF6tti v\xE9ges sz\xE1mok lehetnek (${id}).`);
      }
      if (w < MIN_RECT_DIM || h < MIN_RECT_DIM) {
        throw new Error(`A t\xE9glalap minim\xE1lis m\xE9rete ${MIN_RECT_DIM} (${id}).`);
      }
      if (x + w > 1 || y + h > 1) {
        throw new Error(`A t\xE9glalap nem l\xF3ghat t\xFAl az [0, 1] hat\xE1ron (${id}).`);
      }
      const rect = {
        id,
        kind: "rect",
        x,
        y,
        w,
        h,
        groupId,
        order,
        ...label !== void 0 ? { label } : {},
        ...note !== void 0 ? { note } : {}
      };
      validated.push(rect);
    } else if (item.kind === "polygon") {
      if (!Array.isArray(item.points)) {
        throw new Error(`A soksz\xF6g pontjai hi\xE1nyoznak (${id}).`);
      }
      if (item.points.length < MIN_POLYGON_POINTS || item.points.length > MAX_POLYGON_POINTS) {
        throw new Error(`A soksz\xF6g ${MIN_POLYGON_POINTS}\u2013${MAX_POLYGON_POINTS} cs\xFAcsb\xF3l \xE1llhat (${id}).`);
      }
      const points = [];
      for (const rawPt of item.points) {
        const pt = rawPt;
        if (!pt || typeof pt !== "object" || !isUnitFinite(pt.x) || !isUnitFinite(pt.y)) {
          throw new Error(`A soksz\xF6g pontjai [0, 1] k\xF6z\xF6tti v\xE9ges sz\xE1mok lehetnek (${id}).`);
        }
        points.push({ x: pt.x, y: pt.y });
      }
      if (Math.abs(shoelaceArea(points)) < MIN_POLYGON_AREA) {
        throw new Error(`A soksz\xF6g ter\xFClete t\xFAl kicsi (min. ${MIN_POLYGON_AREA}) (${id}).`);
      }
      const poly = {
        id,
        kind: "polygon",
        points,
        groupId,
        order,
        ...label !== void 0 ? { label } : {},
        ...note !== void 0 ? { note } : {}
      };
      validated.push(poly);
    } else {
      throw new Error(`Ismeretlen maszk t\xEDpus (${id}).`);
    }
  }
  return normalizeMaskGroups(validated);
}
function compareMasksByOrderThenId(a, b) {
  if (a.order !== b.order) return a.order - b.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
function compareSeenSourceCards(a, b) {
  if (a.schedule.stability !== b.schedule.stability) {
    return a.schedule.stability - b.schedule.stability;
  }
  if (a.schedule.due !== b.schedule.due) {
    return a.schedule.due - b.schedule.due;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
function defaultCardId() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `card-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
function syncNoteCards(oldNote, nextMasks, existingCards, deckId, now, noteId, idFactory = defaultCardId) {
  const resolvedNoteId = noteId ?? oldNote?.id ?? "";
  const normalizedMasks = normalizeMaskGroups(nextMasks);
  const existingByKey = /* @__PURE__ */ new Map();
  for (const card of existingCards) {
    if (!resolvedNoteId || card.noteId === resolvedNoteId) {
      existingByKey.set(card.targetKey, card);
    }
  }
  const oldMaskById = /* @__PURE__ */ new Map();
  if (oldNote) {
    for (const m of normalizeMaskGroups(oldNote.masks)) {
      oldMaskById.set(m.id, m);
    }
  }
  const nextTargets = /* @__PURE__ */ new Map();
  for (const mask of normalizedMasks) {
    const key = getMaskTargetKey(mask);
    const list = nextTargets.get(key);
    if (list) list.push(mask);
    else nextTargets.set(key, [mask]);
  }
  for (const list of nextTargets.values()) {
    list.sort(compareMasksByOrderThenId);
  }
  const nextByKey = /* @__PURE__ */ new Map();
  const consumedOldKeys = /* @__PURE__ */ new Set();
  for (const key of nextTargets.keys()) {
    const existing = existingByKey.get(key);
    if (existing) {
      nextByKey.set(key, {
        ...existing,
        deckId,
        noteId: resolvedNoteId || existing.noteId,
        schedule: { ...existing.schedule }
      });
      consumedOldKeys.add(key);
    }
  }
  for (const [oldKey, oldCard] of existingByKey.entries()) {
    if (consumedOldKeys.has(oldKey) || !oldKey.startsWith("group:")) continue;
    const oldGid = oldKey.slice("group:".length);
    const candidates = [];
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
    const inheritor = candidates[0];
    const inheritorKey = getMaskTargetKey(inheritor);
    nextByKey.set(inheritorKey, {
      ...oldCard,
      deckId,
      noteId: resolvedNoteId || oldCard.noteId,
      targetKey: inheritorKey,
      schedule: { ...oldCard.schedule }
    });
    consumedOldKeys.add(oldKey);
    for (let i = 1; i < candidates.length; i++) {
      const m = candidates[i];
      const k = getMaskTargetKey(m);
      nextByKey.set(k, {
        id: idFactory(),
        noteId: resolvedNoteId,
        deckId,
        targetKey: k,
        schedule: createSchedule(now),
        createdAt: now
      });
    }
  }
  for (const [key, masksInTarget] of nextTargets.entries()) {
    if (nextByKey.has(key) || !key.startsWith("group:")) continue;
    const sourceCards = [];
    const seenOldKeysForGroup = /* @__PURE__ */ new Set();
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
      createdAt: now
    });
  }
  for (const key of nextTargets.keys()) {
    if (nextByKey.has(key)) continue;
    nextByKey.set(key, {
      id: idFactory(),
      noteId: resolvedNoteId,
      deckId,
      targetKey: key,
      schedule: createSchedule(now),
      createdAt: now
    });
  }
  const orderedKeys = [...nextTargets.entries()].sort((a, b) => compareMasksByOrderThenId(a[1][0], b[1][0])).map(([k]) => k);
  const nextCards = orderedKeys.map((k) => nextByKey.get(k));
  return { normalizedMasks, nextCards };
}

// src/image-store.ts
var import_node_crypto = __toESM(require("node:crypto"), 1);
var import_node_fs = __toESM(require("node:fs"), 1);
var import_node_path = __toESM(require("node:path"), 1);
var MAX_BASE64_LENGTH = 14e6;
var MAX_IMAGE_BYTES = 10 * 1024 * 1024;
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var VALID_EXTS = /* @__PURE__ */ new Set(["png", "jpg", "webp", "gif"]);
var BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
var RETRYABLE_CODES = /* @__PURE__ */ new Set(["EPERM", "EBUSY", "EACCES"]);
var RETRY_DELAYS_MS = [10, 20, 40, 80, 120];
var SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}
function withRetrySync(fn) {
  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      const code = error?.code;
      const delay = RETRY_DELAYS_MS[attempt];
      if (!code || !RETRYABLE_CODES.has(code) || delay === void 0) {
        throw error;
      }
      sleepSync(delay);
    }
  }
  throw lastError;
}
function detectImageFormat(buf) {
  if (buf.length >= 8 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71 && buf[4] === 13 && buf[5] === 10 && buf[6] === 26 && buf[7] === 10) {
    return { ext: "png", mime: "image/png" };
  }
  if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (buf.length >= 12 && buf[0] === 82 && buf[1] === 73 && buf[2] === 70 && buf[3] === 70 && buf[8] === 87 && buf[9] === 69 && buf[10] === 66 && buf[11] === 80) {
    return { ext: "webp", mime: "image/webp" };
  }
  if (buf.length >= 6 && buf[0] === 71 && buf[1] === 73 && buf[2] === 70 && buf[3] === 56 && (buf[4] === 55 || buf[4] === 57) && buf[5] === 97) {
    return { ext: "gif", mime: "image/gif" };
  }
  return null;
}
function decodeAndValidateBase64Image(rawBase64) {
  if (typeof rawBase64 !== "string" || rawBase64.length === 0) {
    throw new Error("A k\xE9p base64 adata \xFCres vagy \xE9rv\xE9nytelen.");
  }
  if (rawBase64.length > MAX_BASE64_LENGTH) {
    throw new Error(`A k\xE9p t\xFAl nagy (base64 limit: ${MAX_BASE64_LENGTH} karakter).`);
  }
  if (!BASE64_RE.test(rawBase64)) {
    throw new Error("A k\xE9p base64 k\xF3dol\xE1sa \xE9rv\xE9nytelen.");
  }
  const buffer = Buffer.from(rawBase64, "base64");
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error("A k\xE9p m\xE9rete meghaladja a 10 MiB korl\xE1tot.");
  }
  const detected = detectImageFormat(buffer);
  if (!detected) {
    throw new Error("Nem t\xE1mogatott k\xE9pform\xE1tum (csak PNG, JPEG, WebP vagy GIF enged\xE9lyezett).");
  }
  return { buffer, ext: detected.ext, mime: detected.mime };
}
function ensureImagesDir(dataDir) {
  const rootStat = import_node_fs.default.lstatSync(dataDir, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) {
    throw new Error("Refusing symlink dataDirectory");
  }
  if (!rootStat) {
    import_node_fs.default.mkdirSync(dataDir, { recursive: true });
  }
  const imagesDir = import_node_path.default.join(dataDir, "images");
  const imgStat = import_node_fs.default.lstatSync(imagesDir, { throwIfNoEntry: false });
  if (imgStat) {
    if (imgStat.isSymbolicLink() || !imgStat.isDirectory()) {
      throw new Error("Refusing symlink or non-directory images folder");
    }
  } else {
    import_node_fs.default.mkdirSync(imagesDir, { recursive: true });
  }
  return import_node_fs.default.realpathSync(imagesDir);
}
function writeImageAtomic(dataDir, rawBase64, imageId = import_node_crypto.default.randomUUID()) {
  if (!UUID_RE.test(imageId)) {
    throw new Error("Invalid image UUID");
  }
  const { buffer, ext, mime } = decodeAndValidateBase64Image(rawBase64);
  const realImagesDir = ensureImagesDir(dataDir);
  const finalPath = import_node_path.default.join(realImagesDir, `${imageId}.${ext}`);
  const tempPath = import_node_path.default.join(realImagesDir, `.tmp-${imageId}-${process.pid}-${import_node_crypto.default.randomUUID()}`);
  const existing = import_node_fs.default.lstatSync(finalPath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error("Refusing symlink target image path");
  }
  let fd = null;
  try {
    fd = import_node_fs.default.openSync(tempPath, "wx", 384);
    import_node_fs.default.writeFileSync(fd, buffer);
    import_node_fs.default.fsyncSync(fd);
    import_node_fs.default.closeSync(fd);
    fd = null;
    withRetrySync(() => import_node_fs.default.renameSync(tempPath, finalPath));
    return { imageId, ext, mime, bytes: buffer.length };
  } catch (error) {
    if (fd !== null) {
      try {
        import_node_fs.default.closeSync(fd);
      } catch {
      }
    }
    try {
      import_node_fs.default.rmSync(tempPath, { force: true });
    } catch {
    }
    throw error;
  }
}
function readOwnedImage(dataDir, imageId, expectedExt) {
  if (!UUID_RE.test(imageId)) {
    throw new Error("Invalid image UUID");
  }
  if (!VALID_EXTS.has(expectedExt)) {
    throw new Error("Invalid image extension");
  }
  const imagesDir = import_node_path.default.join(dataDir, "images");
  const dirStat = import_node_fs.default.lstatSync(imagesDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Images directory missing or invalid");
  }
  const realImagesDir = import_node_fs.default.realpathSync(imagesDir);
  const candidate = import_node_path.default.join(realImagesDir, `${imageId}.${expectedExt}`);
  const fileStat = import_node_fs.default.lstatSync(candidate, { throwIfNoEntry: false });
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error("Image file missing or invalid");
  }
  const realTarget = import_node_fs.default.realpathSync(candidate);
  if (!realTarget.startsWith(realImagesDir + import_node_path.default.sep)) {
    throw new Error("Refusing image path outside images directory");
  }
  const buf = import_node_fs.default.readFileSync(realTarget);
  if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
    throw new Error("Stored image exceeds size limit");
  }
  const detected = detectImageFormat(buf);
  if (!detected || detected.ext !== expectedExt) {
    throw new Error("Stored image magic bytes mismatch");
  }
  return buf;
}
function deleteImageFile(dataDir, imageId, ext) {
  if (!UUID_RE.test(imageId) || !VALID_EXTS.has(ext)) {
    return true;
  }
  const imagesDir = import_node_path.default.join(dataDir, "images");
  const dirStat = import_node_fs.default.lstatSync(imagesDir, { throwIfNoEntry: false });
  if (!dirStat) return true;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  const realImagesDir = import_node_fs.default.realpathSync(imagesDir);
  const candidate = import_node_path.default.join(realImagesDir, `${imageId}.${ext}`);
  const fileStat = import_node_fs.default.lstatSync(candidate, { throwIfNoEntry: false });
  if (!fileStat) return true;
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
  const realTarget = import_node_fs.default.realpathSync(candidate);
  if (!realTarget.startsWith(realImagesDir + import_node_path.default.sep)) return false;
  try {
    withRetrySync(() => import_node_fs.default.unlinkSync(realTarget));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  }
}

// src/store.ts
var import_node_crypto2 = __toESM(require("node:crypto"), 1);
var import_node_fs2 = __toESM(require("node:fs"), 1);
var import_node_path2 = __toESM(require("node:path"), 1);
var DEFAULT_SETTINGS = Object.freeze({
  retention: 0.9,
  learningSteps: [1, 10],
  relearningSteps: [10],
  dayStart: 4,
  defaultNewLimit: 20
});
var MAX_RECENT_RATE_REQUESTS = 500;
var UnsupportedStoreVersionError = class extends Error {
  constructor(version) {
    super(`Unsupported store version: ${String(version)} (expected 1)`);
    this.name = "UnsupportedStoreVersionError";
  }
};
function createEmptyStore() {
  return {
    version: 1,
    revision: 0,
    settings: {
      retention: DEFAULT_SETTINGS.retention,
      learningSteps: [...DEFAULT_SETTINGS.learningSteps],
      relearningSteps: [...DEFAULT_SETTINGS.relearningSteps],
      dayStart: DEFAULT_SETTINGS.dayStart,
      defaultNewLimit: DEFAULT_SETTINGS.defaultNewLimit
    },
    decks: [],
    notes: [],
    cards: [],
    logs: [],
    pendingImageRemovals: [],
    recentRateRequests: []
  };
}
function parseAndValidateStoreJson(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Store root must be a JSON object");
  }
  const obj = parsed;
  if (obj.version !== 1) {
    throw new UnsupportedStoreVersionError(obj.version);
  }
  if (typeof obj.revision !== "number" || !Number.isInteger(obj.revision) || obj.revision < 0) {
    throw new Error("Invalid store revision");
  }
  if (!obj.settings || typeof obj.settings !== "object" || Array.isArray(obj.settings)) {
    throw new Error("Invalid store settings");
  }
  const st = obj.settings;
  if (typeof st.retention !== "number" || !Number.isFinite(st.retention) || !Array.isArray(st.learningSteps) || !Array.isArray(st.relearningSteps) || typeof st.dayStart !== "number" || !Number.isInteger(st.dayStart) || typeof st.defaultNewLimit !== "number" || !Number.isInteger(st.defaultNewLimit)) {
    throw new Error("Malformed store settings fields");
  }
  for (const key of ["decks", "notes", "cards", "logs", "pendingImageRemovals", "recentRateRequests"]) {
    if (!Array.isArray(obj[key])) {
      throw new Error(`Invalid store field: ${key}`);
    }
  }
  return structuredClone(parsed);
}
function assertNotSymlink(filePath) {
  const stat = import_node_fs2.default.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlink store path: ${filePath}`);
  }
  return stat;
}
function writeFileAtomicSync(targetPath, content) {
  const existing = assertNotSymlink(targetPath);
  if (existing && !existing.isFile()) {
    throw new Error(`Refusing non-file store path: ${targetPath}`);
  }
  const tempPath = `${targetPath}.tmp.${process.pid}.${import_node_crypto2.default.randomUUID()}`;
  let fd = null;
  try {
    fd = import_node_fs2.default.openSync(tempPath, "wx", 384);
    import_node_fs2.default.writeFileSync(fd, content, "utf8");
    import_node_fs2.default.fsyncSync(fd);
    import_node_fs2.default.closeSync(fd);
    fd = null;
    withRetrySync(() => import_node_fs2.default.renameSync(tempPath, targetPath));
  } catch (error) {
    if (fd !== null) {
      try {
        import_node_fs2.default.closeSync(fd);
      } catch {
      }
    }
    try {
      import_node_fs2.default.rmSync(tempPath, { force: true });
    } catch {
    }
    throw error;
  }
}
var JsonStore = class {
  dataDir;
  storePath;
  bakPath;
  state;
  queue = Promise.resolve();
  constructor(dataDir) {
    this.dataDir = import_node_path2.default.resolve(dataDir);
    const dirStat = import_node_fs2.default.lstatSync(this.dataDir, { throwIfNoEntry: false });
    if (dirStat?.isSymbolicLink()) {
      throw new Error(`Refusing symlink dataDirectory: ${this.dataDir}`);
    }
    if (!dirStat) {
      import_node_fs2.default.mkdirSync(this.dataDir, { recursive: true });
    }
    this.storePath = import_node_path2.default.join(this.dataDir, "store.json");
    this.bakPath = import_node_path2.default.join(this.dataDir, "store.json.bak");
    this.state = this.loadInitial();
  }
  loadInitial() {
    const primaryStat = assertNotSymlink(this.storePath);
    const bakStat = assertNotSymlink(this.bakPath);
    if (!primaryStat && !bakStat) {
      return createEmptyStore();
    }
    if (primaryStat) {
      if (!primaryStat.isFile()) {
        throw new Error("store.json is not a regular file");
      }
      const primaryRaw = import_node_fs2.default.readFileSync(this.storePath, "utf8");
      try {
        return parseAndValidateStoreJson(primaryRaw);
      } catch (primaryErr) {
        if (primaryErr instanceof UnsupportedStoreVersionError) {
          throw primaryErr;
        }
        if (bakStat && bakStat.isFile()) {
          const bakRaw2 = import_node_fs2.default.readFileSync(this.bakPath, "utf8");
          try {
            const recovered = parseAndValidateStoreJson(bakRaw2);
            const corruptPath = import_node_path2.default.join(this.dataDir, `store.json.corrupt.${Date.now()}`);
            withRetrySync(() => import_node_fs2.default.renameSync(this.storePath, corruptPath));
            writeFileAtomicSync(this.storePath, bakRaw2);
            return recovered;
          } catch (bakErr) {
            if (bakErr instanceof UnsupportedStoreVersionError) throw bakErr;
            throw new Error(
              "Fail-closed: store.json \xE9s store.json.bak is s\xE9r\xFClt; adatveszt\xE9s elker\xFCl\xE9se \xE9rdek\xE9ben nincs fel\xFCl\xEDr\xE1s.",
              { cause: primaryErr }
            );
          }
        }
        throw new Error(
          "Fail-closed: store.json s\xE9r\xFClt \xE9s nincs \xE9rv\xE9nyes .bak ment\xE9s; nincs fel\xFCl\xEDr\xE1s.",
          { cause: primaryErr }
        );
      }
    }
    if (!bakStat.isFile()) {
      throw new Error("store.json.bak is not a regular file");
    }
    const bakRaw = import_node_fs2.default.readFileSync(this.bakPath, "utf8");
    try {
      const recovered = parseAndValidateStoreJson(bakRaw);
      writeFileAtomicSync(this.storePath, bakRaw);
      return recovered;
    } catch (bakErr) {
      if (bakErr instanceof UnsupportedStoreVersionError) throw bakErr;
      throw new Error("Fail-closed: store.json hi\xE1nyzik \xE9s a store.json.bak s\xE9r\xFClt.", { cause: bakErr });
    }
  }
  getState() {
    return structuredClone(this.state);
  }
  change(mutator) {
    const run = this.queue.then(() => {
      const draft = structuredClone(this.state);
      const result = mutator(draft);
      if (draft.recentRateRequests.length > MAX_RECENT_RATE_REQUESTS) {
        draft.recentRateRequests = draft.recentRateRequests.slice(-MAX_RECENT_RATE_REQUESTS);
      }
      draft.revision += 1;
      const nextRaw = JSON.stringify(draft, null, 2) + "\n";
      const prevStat = assertNotSymlink(this.storePath);
      if (prevStat && prevStat.isFile()) {
        const prevRaw = import_node_fs2.default.readFileSync(this.storePath, "utf8");
        try {
          parseAndValidateStoreJson(prevRaw);
          writeFileAtomicSync(this.bakPath, prevRaw);
        } catch {
        }
      }
      writeFileAtomicSync(this.storePath, nextRaw);
      this.state = draft;
      return result;
    });
    this.queue = run.catch(() => void 0);
    return run;
  }
  async flushPendingImageRemovals() {
    const pending = this.state.pendingImageRemovals;
    if (pending.length === 0) return;
    const removedKeys = /* @__PURE__ */ new Set();
    for (const item of pending) {
      const ok = deleteImageFile(this.dataDir, item.imageId, item.imageExt);
      if (ok) {
        removedKeys.add(`${item.imageId}.${item.imageExt}`);
      }
    }
    if (removedKeys.size > 0) {
      await this.change((draft) => {
        draft.pendingImageRemovals = draft.pendingImageRemovals.filter(
          (item) => !removedKeys.has(`${item.imageId}.${item.imageExt}`)
        );
      });
    }
  }
};

// src/backend.ts
var MAX_TICKETS = 200;
var VALID_MODES = /* @__PURE__ */ new Set(["hide-all-guess-one", "hide-one-guess-one"]);
function asRecord(input, name) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Invalid input for ${name}`);
  }
  return input;
}
function validateDeckName(raw) {
  if (typeof raw !== "string") throw new Error("A pakli neve k\xF6telez\u0151.");
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 120) {
    throw new Error("A pakli neve 1\u2013120 karakter lehet.");
  }
  return trimmed;
}
function validateNewLimit(raw) {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 1e4) {
    throw new Error("A napi \xFAj k\xE1rtya limit 0\u201310000 k\xF6z\xF6tti eg\xE9sz sz\xE1m lehet.");
  }
  return raw;
}
function validateStepsArray(raw, label) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
    throw new Error(`${label}: legal\xE1bb 1, legfeljebb 20 eg\xE9sz perc sz\xFCks\xE9ges.`);
  }
  const steps = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== "number" || !Number.isInteger(val) || val <= 0 || val >= 1440) {
      throw new Error(`${label}: minden l\xE9p\xE9s 1 \xE9s 1439 k\xF6z\xF6tti eg\xE9sz perc lehet.`);
    }
    if (i > 0 && val <= steps[i - 1]) {
      throw new Error(`${label}: a l\xE9p\xE9seknek szigor\xFAan n\xF6vekv\u0151 sorrendben kell \xE1llniuk.`);
    }
    steps.push(val);
  }
  return steps;
}
function computeStreakDays(logs, now, dayStart) {
  if (logs.length === 0) return 0;
  const activeDays = /* @__PURE__ */ new Set();
  for (const l of logs) activeDays.add(l.studyDay);
  let streak = 0;
  let cursor = now;
  const today = studyDay(now, dayStart);
  if (!activeDays.has(today)) {
    cursor = now - 864e5;
  }
  for (let i = 0; i < 3650; i++) {
    const d = studyDay(cursor - i * 864e5, dayStart);
    if (activeDays.has(d)) streak += 1;
    else break;
  }
  return streak;
}
function buildSnapshot(state, now) {
  const { settings, decks, notes, cards, logs } = state;
  const today = studyDay(now, settings.dayStart);
  const byDeck = {};
  const deckMap = /* @__PURE__ */ new Map();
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
      relearningCount: 0
    };
  }
  for (const note of notes) {
    const ds = byDeck[note.deckId];
    if (ds) ds.totalNotes += 1;
  }
  const stateCounts = { new: 0, learning: 0, review: 0, relearning: 0 };
  const newCardsPerDeck = /* @__PURE__ */ new Map();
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
    const ds = byDeck[deck.id];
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
  const stats = {
    byDeck,
    totalDue,
    totalCards: cards.length,
    totalNotes: notes.length,
    reviewedToday,
    streakDays: computeStreakDays(logs, now, settings.dayStart),
    stateCounts
  };
  return {
    revision: state.revision,
    settings: state.settings,
    decks: state.decks,
    notes: state.notes,
    cards: state.cards,
    stats
  };
}
function createBackendService(dataDir, options = {}) {
  const clock = options.clock ?? (() => Date.now());
  const store = options.store ?? new JsonStore(dataDir);
  const notify = options.onChanged ?? (() => void 0);
  const tickets = /* @__PURE__ */ new Map();
  function putTicket(ticketId, ticket) {
    if (tickets.size >= MAX_TICKETS) {
      const oldestKey = tickets.keys().next().value;
      if (oldestKey !== void 0) tickets.delete(oldestKey);
    }
    tickets.set(ticketId, ticket);
  }
  async function getState() {
    return buildSnapshot(store.getState(), clock());
  }
  async function createDeck(rawInput) {
    const input = asRecord(rawInput, "create-deck");
    const name = validateDeckName(input.name);
    const now = clock();
    await store.change((draft) => {
      const newLimit = input.newLimit !== void 0 ? validateNewLimit(input.newLimit) : draft.settings.defaultNewLimit;
      draft.decks.push({
        id: import_node_crypto3.default.randomUUID(),
        name,
        newLimit,
        createdAt: now,
        updatedAt: now
      });
    });
    notify();
    return buildSnapshot(store.getState(), clock());
  }
  async function saveDeck(rawInput) {
    const input = asRecord(rawInput, "save-deck");
    if (typeof input.id !== "string" || !input.id) {
      throw new Error("Pakli azonos\xEDt\xF3 k\xF6telez\u0151.");
    }
    const name = input.name !== void 0 ? validateDeckName(input.name) : void 0;
    const newLimit = input.newLimit !== void 0 ? validateNewLimit(input.newLimit) : void 0;
    const now = clock();
    await store.change((draft) => {
      const deck = draft.decks.find((d) => d.id === input.id);
      if (!deck) throw new Error("A megadott pakli nem tal\xE1lhat\xF3.");
      if (name !== void 0) deck.name = name;
      if (newLimit !== void 0) deck.newLimit = newLimit;
      deck.updatedAt = now;
    });
    notify();
    return buildSnapshot(store.getState(), clock());
  }
  async function deleteDeck(rawInput) {
    const input = asRecord(rawInput, "delete-deck");
    if (typeof input.id !== "string" || !input.id) {
      throw new Error("Pakli azonos\xEDt\xF3 k\xF6telez\u0151.");
    }
    await store.change((draft) => {
      const idx = draft.decks.findIndex((d) => d.id === input.id);
      if (idx === -1) throw new Error("A megadott pakli nem tal\xE1lhat\xF3.");
      draft.decks.splice(idx, 1);
      const removedNoteIds = /* @__PURE__ */ new Set();
      draft.notes = draft.notes.filter((note) => {
        if (note.deckId === input.id) {
          removedNoteIds.add(note.id);
          draft.pendingImageRemovals.push({ imageId: note.imageId, imageExt: note.imageExt });
          return false;
        }
        return true;
      });
      draft.cards = draft.cards.filter((card) => card.deckId !== input.id && !removedNoteIds.has(card.noteId));
    });
    await store.flushPendingImageRemovals();
    notify();
    return buildSnapshot(store.getState(), clock());
  }
  async function saveNote(rawInput) {
    const input = asRecord(rawInput, "save-note");
    if (typeof input.deckId !== "string" || !input.deckId) {
      throw new Error("A pakli kiv\xE1laszt\xE1sa k\xF6telez\u0151.");
    }
    if (!VALID_MODES.has(input.mode)) {
      throw new Error("\xC9rv\xE9nytelen kitakar\xE1si m\xF3d.");
    }
    const normalizedMasks = validateMasks(input.masks);
    const current = store.getState();
    const deck = current.decks.find((d) => d.id === input.deckId);
    if (!deck) throw new Error("A kiv\xE1lasztott pakli nem tal\xE1lhat\xF3.");
    const existingNote = input.id ? current.notes.find((n) => n.id === input.id) ?? null : null;
    if (input.id && !existingNote) {
      throw new Error("A szerkesztend\u0151 k\xE1rtya nem tal\xE1lhat\xF3.");
    }
    if (!existingNote && !input.image) {
      throw new Error("\xDAj k\xE1rty\xE1hoz k\xE9p megad\xE1sa k\xF6telez\u0151.");
    }
    const width = input.image ? input.image.width : existingNote.imageWidth;
    const height = input.image ? input.image.height : existingNote.imageHeight;
    const meta = validateNoteMetadata(input.title, width, height);
    let writtenImage = null;
    if (input.image) {
      writtenImage = writeImageAtomic(dataDir, input.image.base64);
    }
    const now = clock();
    const noteId = existingNote ? existingNote.id : import_node_crypto3.default.randomUUID();
    try {
      await store.change((draft) => {
        const draftDeck = draft.decks.find((d) => d.id === input.deckId);
        if (!draftDeck) throw new Error("A kiv\xE1lasztott pakli nem tal\xE1lhat\xF3.");
        const prevIdx = existingNote ? draft.notes.findIndex((n) => n.id === existingNote.id) : -1;
        if (existingNote && prevIdx === -1) {
          throw new Error("A szerkesztend\u0151 k\xE1rtya id\u0151k\xF6zben t\xF6rl\u0151d\xF6tt.");
        }
        const prevNote = prevIdx >= 0 ? draft.notes[prevIdx] : null;
        const existingNoteCards = draft.cards.filter((c) => c.noteId === noteId);
        const synced = syncNoteCards(prevNote, normalizedMasks, existingNoteCards, input.deckId, now, noteId);
        const nextNote = {
          id: noteId,
          deckId: input.deckId,
          title: meta.title,
          imageId: writtenImage ? writtenImage.imageId : prevNote.imageId,
          imageExt: writtenImage ? writtenImage.ext : prevNote.imageExt,
          imageMime: writtenImage ? writtenImage.mime : prevNote.imageMime,
          imageWidth: meta.imageWidth,
          imageHeight: meta.imageHeight,
          mode: input.mode,
          masks: synced.normalizedMasks,
          createdAt: prevNote ? prevNote.createdAt : now,
          updatedAt: now
        };
        if (prevNote && writtenImage && prevNote.imageId !== writtenImage.imageId) {
          draft.pendingImageRemovals.push({
            imageId: prevNote.imageId,
            imageExt: prevNote.imageExt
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
  async function deleteNote(rawInput) {
    const input = asRecord(rawInput, "delete-note");
    if (typeof input.id !== "string" || !input.id) {
      throw new Error("K\xE1rtya azonos\xEDt\xF3 k\xF6telez\u0151.");
    }
    await store.change((draft) => {
      const idx = draft.notes.findIndex((n) => n.id === input.id);
      if (idx === -1) throw new Error("A t\xF6rlend\u0151 k\xE1rtya nem tal\xE1lhat\xF3.");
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
  async function getImage(rawInput) {
    const input = asRecord(rawInput, "get-image");
    const imageId = input.imageId;
    if (typeof imageId !== "string" || !UUID_RE.test(imageId)) {
      throw new Error("Invalid image UUID");
    }
    const state = store.getState();
    const owner = state.notes.find((n) => n.imageId === imageId);
    if (!owner) {
      throw new Error("A k\xE9p nem tal\xE1lhat\xF3 vagy nem tartozik akt\xEDv k\xE1rty\xE1hoz (tulajdonjog-ellen\u0151rz\xE9s).");
    }
    const buf = readOwnedImage(dataDir, owner.imageId, owner.imageExt);
    return {
      imageId: owner.imageId,
      mime: owner.imageMime,
      base64: buf.toString("base64")
    };
  }
  async function nextReview(rawInput = {}) {
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
    const deckId = typeof input.deckId === "string" && input.deckId ? input.deckId : void 0;
    const noteId = typeof input.noteId === "string" && input.noteId ? input.noteId : void 0;
    const now = clock();
    const state = store.getState();
    const { settings, decks, notes, cards, logs } = state;
    const today = studyDay(now, settings.dayStart);
    const deckById = new Map(decks.map((d) => [d.id, d]));
    const noteById = new Map(notes.map((n) => [n.id, n]));
    const newRemainingByDeck = /* @__PURE__ */ new Map();
    for (const d of decks) {
      const used = countNewIntroducedToday(logs, d.id, today);
      newRemainingByDeck.set(d.id, Math.max(0, d.newLimit - used));
    }
    const learningDue = [];
    const reviewDueList = [];
    const newEligible = [];
    let nextDueAt = null;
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
    const cappedNew = [];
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
    const note = noteById.get(chosen.noteId);
    const ticketId = import_node_crypto3.default.randomUUID();
    putTicket(ticketId, {
      cardId: chosen.id,
      reps: chosen.schedule.reps,
      deckId: chosen.deckId,
      noteUpdatedAt: note.updatedAt,
      studyDay: today
    });
    const intervals = previewIntervalsMs(chosen.schedule, now, settings);
    return {
      item: {
        ticketId,
        card: chosen,
        note,
        intervals,
        remainingDue,
        studyDay: today
      },
      remainingDue,
      nextDueAt: null
    };
  }
  async function rateCard(rawInput) {
    const input = asRecord(rawInput, "rate-card");
    if (Object.prototype.hasOwnProperty.call(input, "now") && input.now !== void 0) {
      throw new Error("A kliens oldali 'now' id\u0151b\xE9lyeg nem enged\xE9lyezett.");
    }
    const cardId = input.cardId;
    const rating = input.rating;
    const requestId = input.requestId;
    const ticketId = input.ticketId;
    if (typeof cardId !== "string" || cardId.length < 1 || cardId.length > 128) {
      throw new Error("\xC9rv\xE9nytelen cardId.");
    }
    if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 4) {
      throw new Error("Az \xE9rt\xE9kel\xE9s 1 \xE9s 4 k\xF6z\xF6tti eg\xE9sz sz\xE1m lehet.");
    }
    if (typeof requestId !== "string" || requestId.length < 1 || requestId.length > 128) {
      throw new Error("A requestId k\xF6telez\u0151 (1\u2013128 karakter).");
    }
    if (typeof ticketId !== "string" || ticketId.length < 1 || ticketId.length > 128) {
      throw new Error("A ticketId k\xF6telez\u0151 (1\u2013128 karakter).");
    }
    const validRating = rating;
    const preState = store.getState();
    const existingReq = preState.recentRateRequests.find((r) => r.requestId === requestId);
    if (existingReq) {
      if (existingReq.cardId === cardId && existingReq.rating === validRating && existingReq.ticketId === ticketId) {
        return { deduplicated: true, state: buildSnapshot(preState, clock()) };
      }
      throw new Error("Elt\xE9r\u0151 payload ugyanazzal a requestId azonos\xEDt\xF3val (conflict).");
    }
    const ticket = tickets.get(ticketId);
    if (!ticket) {
      throw new Error("\xC9rv\xE9nytelen vagy lej\xE1rt ism\xE9tl\xE9si jegy (ticketId).");
    }
    if (ticket.cardId !== cardId) {
      throw new Error("A ticketId nem ehhez a k\xE1rty\xE1hoz tartozik.");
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
        throw new Error("Elt\xE9r\u0151 payload ugyanazzal a requestId azonos\xEDt\xF3val (conflict).");
      }
      const card = draft.cards.find((c) => c.id === cardId);
      if (!card) throw new Error("A k\xE1rtya m\xE1r nem l\xE9tezik.");
      const note = draft.notes.find((n) => n.id === card.noteId);
      if (!note) throw new Error("A k\xE1rty\xE1hoz tartoz\xF3 k\xE9p m\xE1r nem l\xE9tezik.");
      const deck = draft.decks.find((d) => d.id === card.deckId);
      if (!deck) throw new Error("A k\xE1rtya paklija m\xE1r nem l\xE9tezik.");
      const today = studyDay(now, draft.settings.dayStart);
      if (card.schedule.reps !== ticket.reps) {
        throw new Error("Elavult ism\xE9tl\xE9si jegy (a k\xE1rtya m\xE1r \xE9rt\xE9kelve lett).");
      }
      if (card.deckId !== ticket.deckId) {
        throw new Error("Elavult ism\xE9tl\xE9si jegy (a k\xE1rtya paklija megv\xE1ltozott).");
      }
      if (note.updatedAt !== ticket.noteUpdatedAt) {
        throw new Error("Elavult ism\xE9tl\xE9si jegy (a k\xE1rtya m\xF3dosult az\xF3ta).");
      }
      if (today !== ticket.studyDay) {
        throw new Error("Elavult ism\xE9tl\xE9si jegy (\xFAj tanul\xE1si nap kezd\u0151d\xF6tt).");
      }
      if (card.schedule.state === 0) {
        if (!canIntroduceNewCard(deck, draft.logs, today)) {
          throw new Error("El\xE9rted a mai \xFAj k\xE1rtya limitet ebben a pakliban.");
        }
      } else if (!isDue(card.schedule, now, draft.settings.dayStart)) {
        throw new Error("Ez a k\xE1rtya m\xE9g nem esed\xE9kes.");
      }
      const stateBefore = card.schedule.state;
      const nextSchedule = rate(card.schedule, validRating, now, draft.settings);
      card.schedule = nextSchedule;
      draft.logs.push({
        id: import_node_crypto3.default.randomUUID(),
        cardId: card.id,
        noteId: note.id,
        deckId: deck.id,
        rating: validRating,
        stateBefore,
        stateAfter: nextSchedule.state,
        scheduledDays: nextSchedule.scheduled_days,
        elapsedDays: nextSchedule.elapsed_days,
        reviewedAt: now,
        studyDay: today
      });
      draft.recentRateRequests.push({
        requestId,
        cardId,
        rating: validRating,
        ticketId,
        createdAt: now
      });
    });
    if (!deduplicated) {
      tickets.delete(ticketId);
      notify();
    }
    return { deduplicated, state: buildSnapshot(store.getState(), clock()) };
  }
  async function getPracticeQueue(rawInput = {}) {
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
    const deckId = typeof input.deckId === "string" && input.deckId ? input.deckId : void 0;
    const noteId = typeof input.noteId === "string" && input.noteId ? input.noteId : void 0;
    const state = store.getState();
    const noteById = new Map(state.notes.map((n) => [n.id, n]));
    const items = [];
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
  async function saveSettings(rawInput) {
    const input = asRecord(rawInput, "save-settings");
    const patch = {};
    if (input.retention !== void 0) {
      if (typeof input.retention !== "number" || !Number.isFinite(input.retention) || input.retention < 0.7 || input.retention > 0.99) {
        throw new Error("A c\xE9lzott meg\u0151rz\xE9s 0.70 \xE9s 0.99 k\xF6z\xF6tt lehet.");
      }
      patch.retention = input.retention;
    }
    if (input.learningSteps !== void 0) {
      patch.learningSteps = validateStepsArray(input.learningSteps, "Tanul\xE1si l\xE9p\xE9sek");
    }
    if (input.relearningSteps !== void 0) {
      patch.relearningSteps = validateStepsArray(input.relearningSteps, "\xDAjratanul\xE1si l\xE9p\xE9sek");
    }
    if (input.dayStart !== void 0) {
      if (typeof input.dayStart !== "number" || !Number.isInteger(input.dayStart) || input.dayStart < 0 || input.dayStart > 23) {
        throw new Error("A nap kezdete 0 \xE9s 23 k\xF6z\xF6tti eg\xE9sz \xF3ra lehet.");
      }
      patch.dayStart = input.dayStart;
    }
    if (input.defaultNewLimit !== void 0) {
      patch.defaultNewLimit = validateNewLimit(input.defaultNewLimit);
    }
    await store.change((draft) => {
      draft.settings = { ...draft.settings, ...patch };
    });
    notify();
    return buildSnapshot(store.getState(), clock());
  }
  async function flushRemovals() {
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
    flushRemovals
  };
}
function activate(ctx) {
  const service = createBackendService(ctx.dataDirectory, {
    onChanged: () => {
      if (!ctx.signal.aborted) {
        ctx.events.emit("changed");
      }
    }
  });
  void service.flushRemovals().catch(() => void 0);
  const unregisters = [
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
    ctx.handle("save-settings", (input) => service.saveSettings(input))
  ];
  const dispose = () => {
    for (const unregister of unregisters.splice(0).reverse()) {
      unregister();
    }
  };
  ctx.cleanup(dispose);
  return dispose;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  activate,
  createBackendService
});
