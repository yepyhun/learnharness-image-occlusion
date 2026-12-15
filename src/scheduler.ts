// Selectively adapted from ts-fsrs 5.2.3 (FSRS-6), MIT, Open Spaced Repetition.
// See ../FSRS-LICENSE.txt. No Date prototype extensions or runtime dependencies.
import type { FsrsSchedule, FsrsSettings, OcclusionDeck, Rating, ReviewLog } from "./types.ts";

const W = Object.freeze([
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194,
  0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
  1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
] as const);

const MINUTE = 60_000;
const DAY = 86_400_000;
const clamp = (v: number, min: number, max: number): number => Math.min(Math.max(v, min), max);
const round8 = (v: number): number => +v.toFixed(8);
const DECAY = -W[20];
const FACTOR = round8(Math.exp(Math.pow(DECAY, -1) * Math.log(0.9)) - 1);

interface NormalizedSchedulerOptions {
  learningSteps: readonly number[];
  relearningSteps: readonly number[];
  dayStart: number;
  modifier: number;
}

function timestamp(now: number): number {
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) {
    throw new RangeError("Expected a finite epoch-millisecond timestamp");
  }
  return now;
}

export function dayBounds(now: number, startHour = 4): { start: number; end: number } {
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

export function studyDay(now: number, startHour = 4): string {
  const date = new Date(dayBounds(now, startHour).start);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function ordinal(now: number, startHour: number): number {
  const date = new Date(dayBounds(now, startHour).start);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

function reviewDue(now: number, days: number, dayStart: number): number {
  const date = new Date(dayBounds(now, dayStart).start);
  date.setDate(date.getDate() + days);
  date.setHours(dayStart, 0, 0, 0);
  return +date;
}

function settingsFor(settings: Partial<FsrsSettings> = {}): NormalizedSchedulerOptions {
  const retention = settings.retention ?? 0.87;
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
    modifier: round8((Math.pow(retention, 1 / DECAY) - 1) / FACTOR),
  };
}

export function createSchedule(now = Date.now()): FsrsSchedule {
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
    last_review: null,
  };
}

function initDifficulty(rating: Rating): number {
  return round8(W[4] - Math.exp((rating - 1) * W[5]) + 1);
}

function nextDifficulty(difficulty: number, rating: Rating): number {
  const delta = round8((-W[6] * (rating - 3) * (10 - difficulty)) / 9);
  return clamp(round8(W[7] * initDifficulty(4) + (1 - W[7]) * (difficulty + delta)), 1, 10);
}

function shortStability(stability: number, rating: Rating): number {
  const increase = Math.pow(stability, -W[19]) * Math.exp(W[17] * (rating - 3 + W[18]));
  return round8(clamp(stability * (rating >= 3 ? Math.max(increase, 1) : increase), 0.001, 36500));
}

function reviewStability(schedule: FsrsSchedule, rating: Rating, elapsed: number): number {
  const { difficulty: d, stability: s } = schedule;
  const r = round8(Math.pow(1 + (FACTOR * elapsed) / s, DECAY));
  if (rating === 1) {
    const forgotten = round8(
      clamp(W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]), 0.001, 36500),
    );
    return clamp(round8(s / Math.exp(W[17] * W[18])), 0.001, forgotten);
  }
  const hard = rating === 2 ? W[15] : 1;
  const easy = rating === 4 ? W[16] : 1;
  return round8(
    clamp(s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * hard * easy), 0.001, 36500),
  );
}

function interval(stability: number, settings: NormalizedSchedulerOptions): number {
  return clamp(Math.round(stability * settings.modifier), 1, 36500);
}

function learningInfo(
  schedule: FsrsSchedule,
  rating: Rating,
  settings: NormalizedSchedulerOptions,
): { minutes: number; step: number } {
  const steps = schedule.state === 2 || schedule.state === 3 ? settings.relearningSteps : settings.learningSteps;
  const step = schedule.learning_steps || 0;
  if (steps.length === 0 || step >= steps.length) return { minutes: 0, step: 0 };
  const currentStep = steps[step]!;
  if (schedule.state === 2) return { minutes: currentStep, step: 0 };
  if (rating === 1) return { minutes: steps[0]!, step: 0 };
  if (rating === 2) {
    if (step === 0) {
      return {
        minutes: Math.round(steps.length === 1 ? steps[0]! * 1.5 : (steps[0]! + steps[1]!) / 2),
        step,
      };
    }
    return { minutes: Math.round(steps[step]!), step };
  }
  const nextStep = steps[step + 1];
  if (rating === 3 && nextStep !== undefined) return { minutes: Math.round(nextStep), step: step + 1 };
  return { minutes: 0, step: 0 };
}

function applySteps(
  next: FsrsSchedule,
  previous: FsrsSchedule,
  rating: Rating,
  now: number,
  settings: NormalizedSchedulerOptions,
): void {
  const { minutes, step } = learningInfo(previous, rating, settings);
  if (minutes > 0) {
    next.learning_steps = step;
    next.scheduled_days = Math.floor(minutes / 1440);
    next.state = minutes < 1440 ? (previous.state === 2 ? 3 : previous.state || 1) : 2;
    next.due = now + Math.round(minutes) * MINUTE;
  } else {
    next.learning_steps = 0;
    next.state = 2;
    next.scheduled_days = interval(next.stability, settings);
    next.due = reviewDue(now, next.scheduled_days, settings.dayStart);
  }
}

export function rate(
  inputSchedule: FsrsSchedule,
  rating: Rating,
  now = Date.now(),
  settings: Partial<FsrsSettings> = {},
): FsrsSchedule {
  timestamp(now);
  if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
    throw new RangeError("rating must be 1–4");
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
  const elapsed =
    schedule.state === 0 || schedule.last_review == null
      ? 0
      : Math.max(0, ordinal(now, options.dayStart) - ordinal(schedule.last_review, options.dayStart));
  const next: FsrsSchedule = {
    ...schedule,
    elapsed_days: elapsed,
    reps: schedule.reps + 1,
    last_review: now,
  };
  if (schedule.state === 0) {
    const initialW = W[rating - 1] ?? W[0];
    next.stability = Math.max(initialW, 0.1);
    next.difficulty = clamp(initDifficulty(rating), 1, 10);
  } else {
    next.difficulty = nextDifficulty(schedule.difficulty, rating);
    next.stability =
      schedule.state === 2 ? reviewStability(schedule, rating, elapsed) : shortStability(schedule.stability, rating);
  }
  if (schedule.state !== 2 || rating === 1) {
    if (schedule.state === 2) next.lapses += 1;
    applySteps(next, schedule, rating, now, options);
  } else {
    const hard = Math.min(
      interval(reviewStability(schedule, 2, elapsed), options),
      interval(reviewStability(schedule, 3, elapsed), options),
    );
    const good = Math.max(interval(reviewStability(schedule, 3, elapsed), options), hard + 1);
    const easy = Math.max(interval(reviewStability(schedule, 4, elapsed), options), good + 1);
    const byRating: Record<2 | 3 | 4, number> = { 2: hard, 3: good, 4: easy };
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

export function preview(
  schedule: FsrsSchedule,
  now = Date.now(),
  settings: Partial<FsrsSettings> = {},
): Record<Rating, FsrsSchedule> {
  return {
    1: rate(schedule, 1, now, settings),
    2: rate(schedule, 2, now, settings),
    3: rate(schedule, 3, now, settings),
    4: rate(schedule, 4, now, settings),
  };
}

export function previewIntervalsMs(
  schedule: FsrsSchedule,
  now = Date.now(),
  settings: Partial<FsrsSettings> = {},
): Record<Rating, number> {
  const p = preview(schedule, now, settings);
  return {
    1: Math.max(0, p[1].due - now),
    2: Math.max(0, p[2].due - now),
    3: Math.max(0, p[3].due - now),
    4: Math.max(0, p[4].due - now),
  };
}

export function isDue(schedule: FsrsSchedule, now = Date.now(), startHour = 4): boolean {
  const today = studyDay(now, startHour);
  if (schedule.state === 2 && schedule.dueDay) return today >= schedule.dueDay;
  return schedule.due <= now;
}

export function countNewIntroducedToday(logs: readonly ReviewLog[], deckId: string, day: string): number {
  let count = 0;
  for (const log of logs) {
    if (log.deckId === deckId && log.studyDay === day && log.stateBefore === 0) {
      count += 1;
    }
  }
  return count;
}

export function canIntroduceNewCard(deck: OcclusionDeck, logs: readonly ReviewLog[], day: string): boolean {
  if (deck.newLimit <= 0) return false;
  return countNewIntroducedToday(logs, deck.id, day) < deck.newLimit;
}

export function computeDueTimerDelayMs(
  nextDueAt: number | null | undefined,
  now: number,
  opts?: { cushionMs?: number; minDelayMs?: number; maxDelayMs?: number; staleRetries?: number },
): number | null {
  if (nextDueAt == null || !Number.isFinite(nextDueAt)) return null;
  const cushionMs = opts?.cushionMs ?? 250;
  const minDelayMs = opts?.minDelayMs ?? 250;
  const maxDelayMs = opts?.maxDelayMs ?? 2_147_000_000;
  const staleRetries = opts?.staleRetries ?? 0;
  if (nextDueAt <= now && staleRetries > 0) {
    return Math.min(60_000, 1_000 * 2 ** Math.min(staleRetries - 1, 6));
  }
  const raw = nextDueAt - now + cushionMs;
  return Math.min(maxDelayMs, Math.max(minDelayMs, Math.ceil(raw)));
}

export function formatIntervalHu(ms: number): string {
  if (!Number.isFinite(ms) || ms < MINUTE) return "< 1 perc";
  if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)} perc`;
  if (ms < DAY) return `${Math.round(ms / (60 * MINUTE))} óra`;
  const days = ms / DAY;
  if (days < 30) return `${Math.max(1, Math.round(days))} nap`;
  if (days < 365) {
    const months = Math.round((days / 30) * 10) / 10;
    const text = Number.isInteger(months) ? String(months) : months.toFixed(1).replace(".", ",");
    return `${text} hónap`;
  }
  const years = Math.round((days / 365) * 10) / 10;
  const text = Number.isInteger(years) ? String(years) : years.toFixed(1).replace(".", ",");
  return `${text} év`;
}
