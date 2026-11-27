import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createSchedule,
  rate,
  preview,
  previewIntervalsMs,
  studyDay,
  dayBounds,
  isDue,
  countNewIntroducedToday,
  canIntroduceNewCard,
  formatIntervalHu,
} from "../src/scheduler.ts";
import type { FsrsSettings, OcclusionDeck, ReviewLog } from "../src/types.ts";

const DEFAULT_SETTINGS: FsrsSettings = {
  retention: 0.9,
  learningSteps: [1, 10],
  relearningSteps: [10],
  dayStart: 4,
  defaultNewLimit: 20,
};

describe("EARS-01: FSRS-6 scheduler & daily new-card limit", () => {
  it("computes FSRS-6 state transitions across all 4 ratings and preserves monotonic review intervals", () => {
    const t0 = Date.UTC(2026, 4, 10, 10, 0, 0);
    const s0 = createSchedule(t0);
    assert.equal(s0.state, 0);
    assert.equal(s0.reps, 0);
    assert.equal(isDue(s0, t0, 4), true);

    const prev = preview(s0, t0, DEFAULT_SETTINGS);
    assert.equal(prev[1].state, 1);
    assert.equal(prev[1].due, t0 + 1 * 60_000);
    assert.equal(prev[3].state, 1);
    assert.equal(prev[3].due, t0 + 10 * 60_000);
    assert.equal(prev[4].state, 2);
    assert.ok(prev[4].scheduled_days >= 1);
    assert.ok(typeof prev[4].dueDay === "string");

    // Graduate via Good -> Good
    const s1 = rate(s0, 3, t0, DEFAULT_SETTINGS);
    const s2 = rate(s1, 3, s1.due, DEFAULT_SETTINGS);
    assert.equal(s2.state, 2);
    assert.equal(s2.reps, 2);
    assert.ok(s2.scheduled_days >= 1);
    assert.ok(s2.stability > 0);
    assert.ok(s2.difficulty >= 1 && s2.difficulty <= 10);

    // Review state ordering: hard <= good < easy
    const reviewTime = s2.due + 60_000;
    const revPrev = preview(s2, reviewTime, DEFAULT_SETTINGS);
    assert.equal(revPrev[1].state, 3);
    assert.equal(revPrev[1].lapses, 1);
    assert.ok(revPrev[2].scheduled_days < revPrev[3].scheduled_days);
    assert.ok(revPrev[3].scheduled_days < revPrev[4].scheduled_days);

    const intervals = previewIntervalsMs(s2, reviewTime, DEFAULT_SETTINGS);
    assert.ok(intervals[1] > 0);
    assert.ok(intervals[2] < intervals[3]);
    assert.ok(intervals[3] < intervals[4]);
  });

  it("respects dayStart rollover and logical dueDay across isDue", () => {
    const beforeRollover = new Date(2026, 4, 10, 3, 30, 0).getTime();
    const afterRollover = new Date(2026, 4, 10, 4, 5, 0).getTime();
    assert.notEqual(studyDay(beforeRollover, 4), studyDay(afterRollover, 4));

    const bounds = dayBounds(afterRollover, 4);
    assert.ok(bounds.start <= afterRollover && afterRollover < bounds.end);

    const s0 = createSchedule(afterRollover);
    const graduated = rate(s0, 4, afterRollover, DEFAULT_SETTINGS);
    assert.equal(graduated.state, 2);
    assert.equal(isDue(graduated, afterRollover, 4), false);
    assert.equal(isDue(graduated, graduated.due, 4), true);
  });

  it("enforces per-deck daily new limit using studyDay", () => {
    const deck: OcclusionDeck = {
      id: "deck-1",
      name: "Teszt pakli",
      newLimit: 2,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const day1 = "2026-05-10";
    const day2 = "2026-05-11";

    const logs: ReviewLog[] = [
      {
        id: "l1",
        cardId: "c1",
        noteId: "n1",
        deckId: "deck-1",
        rating: 3,
        stateBefore: 0,
        stateAfter: 1,
        scheduledDays: 0,
        elapsedDays: 0,
        reviewedAt: 1000,
        studyDay: day1,
      },
      {
        id: "l2",
        cardId: "c1",
        noteId: "n1",
        deckId: "deck-1",
        rating: 3,
        stateBefore: 1,
        stateAfter: 2,
        scheduledDays: 3,
        elapsedDays: 0,
        reviewedAt: 2000,
        studyDay: day1,
      },
      {
        id: "l3",
        cardId: "c2",
        noteId: "n1",
        deckId: "deck-1",
        rating: 4,
        stateBefore: 0,
        stateAfter: 2,
        scheduledDays: 5,
        elapsedDays: 0,
        reviewedAt: 3000,
        studyDay: day1,
      },
    ];

    assert.equal(countNewIntroducedToday(logs, "deck-1", day1), 2);
    assert.equal(canIntroduceNewCard(deck, logs, day1), false);
    assert.equal(canIntroduceNewCard(deck, logs, day2), true);
    assert.equal(canIntroduceNewCard({ ...deck, newLimit: 0 }, logs, day2), false);
  });

  it("formats Hungarian intervals cleanly", () => {
    assert.equal(formatIntervalHu(30_000), "< 1 perc");
    assert.equal(formatIntervalHu(10 * 60_000), "10 perc");
    assert.equal(formatIntervalHu(3 * 3_600_000), "3 óra");
    assert.equal(formatIntervalHu(4 * 86_400_000), "4 nap");
  });
});
