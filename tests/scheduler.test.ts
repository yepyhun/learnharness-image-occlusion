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
  computeDueTimerDelayMs,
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

  it("B1: preserves learning steps after Again -> Good on [1,10] and [1,10,30], Hard at step>0, and relearning [10,30]", () => {
    const t0 = Date.UTC(2026, 4, 10, 10, 0, 0);
    const s0 = createSchedule(t0);

    // [1, 10]: Again -> 1m (step 0) -> Good -> 10m (step 1, NOT graduated!) -> Good -> state 2
    const afterAgain = rate(s0, 1, t0, DEFAULT_SETTINGS);
    assert.equal(afterAgain.state, 1);
    assert.equal(afterAgain.learning_steps, 0);
    assert.equal(afterAgain.due, t0 + 1 * 60_000);

    const afterGood1 = rate(afterAgain, 3, afterAgain.due, DEFAULT_SETTINGS);
    assert.equal(afterGood1.state, 1, "Again -> Good on [1, 10] must stay in learning state 1");
    assert.equal(afterGood1.learning_steps, 1);
    assert.equal(afterGood1.due, afterAgain.due + 10 * 60_000);

    const afterGood2 = rate(afterGood1, 3, afterGood1.due, DEFAULT_SETTINGS);
    assert.equal(afterGood2.state, 2, "Second Good on [1, 10] must graduate");
    assert.equal(afterGood2.learning_steps, 0);

    // [1, 10, 30]: Again -> Good (10m) -> Hard (repeats 10m at step 1) -> Good (30m) -> Good (state 2)
    const threeSteps: FsrsSettings = { ...DEFAULT_SETTINGS, learningSteps: [1, 10, 30], relearningSteps: [10, 30] };
    const a1 = rate(createSchedule(t0), 1, t0, threeSteps);
    assert.equal(a1.state, 1);
    assert.equal(a1.learning_steps, 0);
    assert.equal(a1.due, t0 + 1 * 60_000);

    const g1 = rate(a1, 3, a1.due, threeSteps);
    assert.equal(g1.state, 1);
    assert.equal(g1.learning_steps, 1);
    assert.equal(g1.due, a1.due + 10 * 60_000);

    // Monotonic preview at step 1: Again (1m) < Hard (10m) < Good (30m) < Easy (days)
    const step1Intervals = previewIntervalsMs(g1, g1.due, threeSteps);
    assert.equal(step1Intervals[1], 1 * 60_000);
    assert.equal(step1Intervals[2], 10 * 60_000);
    assert.equal(step1Intervals[3], 30 * 60_000);
    assert.ok(step1Intervals[1] < step1Intervals[2]);
    assert.ok(step1Intervals[2] < step1Intervals[3]);
    assert.ok(step1Intervals[3] < step1Intervals[4]);

    const h1 = rate(g1, 2, g1.due, threeSteps);
    assert.equal(h1.state, 1);
    assert.equal(h1.learning_steps, 1);
    assert.equal(h1.due, g1.due + 10 * 60_000);

    const g2 = rate(g1, 3, g1.due, threeSteps);
    assert.equal(g2.state, 1);
    assert.equal(g2.learning_steps, 2);
    assert.equal(g2.due, g1.due + 30 * 60_000);

    const g3 = rate(g2, 3, g2.due, threeSteps);
    assert.equal(g3.state, 2);
    assert.equal(g3.learning_steps, 0);

    // Relearning [10, 30]: lapse -> Again (10m, step 0) -> Good (30m, step 1) -> Good (state 2)
    const reviewTime = g3.due + 60_000;
    const rel1 = rate(g3, 1, reviewTime, threeSteps);
    assert.equal(rel1.state, 3);
    assert.equal(rel1.learning_steps, 0);
    assert.equal(rel1.due, reviewTime + 10 * 60_000);

    const rel2 = rate(rel1, 3, rel1.due, threeSteps);
    assert.equal(rel2.state, 3);
    assert.equal(rel2.learning_steps, 1);
    assert.equal(rel2.due, rel1.due + 30 * 60_000);

    const relHard = rate(rel2, 2, rel2.due, threeSteps);
    assert.equal(relHard.state, 3);
    assert.equal(relHard.learning_steps, 1);
    assert.equal(relHard.due, rel2.due + 30 * 60_000);

    const relGrad = rate(rel2, 3, rel2.due, threeSteps);
    assert.equal(relGrad.state, 2);
  });

  it("B3: computeDueTimerDelayMs bounds delays, prevents 32-bit overflow, and applies capped exponential backoff", () => {
    const now = 1_700_000_000_000;
    assert.equal(computeDueTimerDelayMs(null, now), null);
    assert.equal(computeDueTimerDelayMs(undefined, now), null);
    assert.equal(computeDueTimerDelayMs(Number.NaN, now), null);
    assert.equal(computeDueTimerDelayMs(Number.POSITIVE_INFINITY, now), null);

    // Normal future timestamp (+250ms cushion)
    assert.equal(computeDueTimerDelayMs(now + 60_000, now), 60_250);
    // Imminent / just-past without stale retries clamps to minDelayMs = 250
    assert.equal(computeDueTimerDelayMs(now - 5_000, now), 250);
    // > 24.8 days clamps to 2_147_000_000 (safe 32-bit setTimeout)
    assert.equal(computeDueTimerDelayMs(now + 40 * 86_400_000, now), 2_147_000_000);

    // Clock-drift / stale retries when nextDueAt <= now: 1s, 2s, 4s, 8s, 16s, 32s, 60s, 60s
    const expectedBackoff = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (let i = 0; i < expectedBackoff.length; i++) {
      assert.equal(
        computeDueTimerDelayMs(now - 1000, now, { staleRetries: i + 1 }),
        expectedBackoff[i],
        `staleRetries=${i + 1}`,
      );
    }
    // Future nextDueAt ignores staleRetries and uses normal clamped delta
    assert.equal(computeDueTimerDelayMs(now + 5_000, now, { staleRetries: 4 }), 5_250);
  });

  it("P2.2: defaults omitted retention in scheduler settings to 0.87", () => {
    const t0 = Date.UTC(2026, 4, 10, 10, 0, 0);
    const s0 = createSchedule(t0);
    const s1 = rate(s0, 3, t0, {});
    const s2 = rate(s1, 3, s1.due, {});

    const reviewTime = s2.due + 60_000;
    const withDefault = rate(s2, 3, reviewTime);
    const withExplicit087 = rate(s2, 3, reviewTime, { retention: 0.87 });
    const withExplicit090 = rate(s2, 3, reviewTime, { retention: 0.9 });

    assert.deepEqual(withDefault, withExplicit087);
    assert.ok(
      withDefault.scheduled_days > withExplicit090.scheduled_days,
      `Expected 0.87 retention interval (${withDefault.scheduled_days}d) > 0.90 interval (${withExplicit090.scheduled_days}d)`,
    );
  });
});
