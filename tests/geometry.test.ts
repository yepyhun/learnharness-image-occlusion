import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  validateMasks,
  validateNoteMetadata,
  syncNoteCards,
  pointInMask,
  shoelaceArea,
  getMaskVisibility,
  getMaskTargetKey,
} from "../src/geometry.ts";
import { createSchedule, rate } from "../src/scheduler.ts";
import type { OcclusionCard, OcclusionMask, OcclusionNote } from "../src/types.ts";

function makeRect(id: string, x: number, order: number, groupId: string | null = null): OcclusionMask {
  return { id, kind: "rect", x, y: 0.1, w: 0.1, h: 0.1, groupId, order };
}

function makeNote(masks: OcclusionMask[]): OcclusionNote {
  return {
    id: "note-1",
    deckId: "deck-1",
    title: "Ábra 1",
    imageId: "11111111-1111-4111-8111-111111111111",
    imageExt: "png",
    imageMime: "image/png",
    imageWidth: 800,
    imageHeight: 600,
    mode: "hide-all-guess-one",
    masks,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe("EARS-02: syncNoteCards 4-branch schedule preservation", () => {
  it("(a) preserves unchanged targetKey card id, schedule, and createdAt 1:1", () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const m1 = makeRect("m1", 0.1, 0);
    const oldNote = makeNote([m1]);
    const trainedSchedule = rate(createSchedule(t0), 4, t0);
    const existing: OcclusionCard[] = [
      { id: "card-1", noteId: "note-1", deckId: "deck-1", targetKey: "mask:m1", schedule: trainedSchedule, createdAt: t0 },
    ];

    const movedM1 = { ...m1, x: 0.25 };
    const { nextCards } = syncNoteCards(oldNote, [movedM1], existing, "deck-1", t0 + 5000);
    assert.equal(nextCards.length, 1);
    assert.equal(nextCards[0]!.id, "card-1");
    assert.equal(nextCards[0]!.targetKey, "mask:m1");
    assert.equal(nextCards[0]!.createdAt, t0);
    assert.deepEqual(nextCards[0]!.schedule, trainedSchedule);
  });

  it("(b) dissolves 1-mask group into mask:<id> while preserving group card id and FsrsSchedule", () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const m1 = makeRect("m1", 0.1, 0, "g1");
    const m2 = makeRect("m2", 0.3, 1, "g1");
    const oldNote = makeNote([m1, m2]);
    const groupSchedule = rate(createSchedule(t0), 4, t0);
    const existing: OcclusionCard[] = [
      { id: "card-g1", noteId: "note-1", deckId: "deck-1", targetKey: "group:g1", schedule: groupSchedule, createdAt: t0 },
    ];

    // Delete m2 -> m1 left alone in g1, pre-normalized to groupId: null
    const { normalizedMasks, nextCards } = syncNoteCards(oldNote, [m1], existing, "deck-1", t0 + 1000);
    assert.equal(normalizedMasks[0]!.groupId, null);
    assert.equal(nextCards.length, 1);
    assert.equal(nextCards[0]!.id, "card-g1");
    assert.equal(nextCards[0]!.targetKey, "mask:m1");
    assert.deepEqual(nextCards[0]!.schedule, groupSchedule);
  });

  it("(c) merge inherits lowest-stability seen source card schedule (tie-break due asc, id asc), else fresh schedule", () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const m1 = makeRect("m1", 0.1, 0, null);
    const m2 = makeRect("m2", 0.3, 1, null);
    const m3 = makeRect("m3", 0.5, 2, null);
    const oldNote = makeNote([m1, m2, m3]);

    const schedLow = { ...rate(createSchedule(t0), 1, t0), stability: 1.5, due: t0 + 60_000 };
    const schedTieEarlierDue = { ...rate(createSchedule(t0), 2, t0), stability: 1.5, due: t0 + 30_000 };
    const schedUnseen = createSchedule(t0);

    const existing: OcclusionCard[] = [
      { id: "card-b", noteId: "note-1", deckId: "deck-1", targetKey: "mask:m1", schedule: schedLow, createdAt: t0 },
      { id: "card-a", noteId: "note-1", deckId: "deck-1", targetKey: "mask:m2", schedule: schedTieEarlierDue, createdAt: t0 },
      { id: "card-c", noteId: "note-1", deckId: "deck-1", targetKey: "mask:m3", schedule: schedUnseen, createdAt: t0 },
    ];

    const grouped = [
      { ...m1, groupId: "g-merged" },
      { ...m2, groupId: "g-merged" },
      { ...m3, groupId: "g-merged" },
    ];
    const { nextCards } = syncNoteCards(oldNote, grouped, existing, "deck-1", t0 + 5000);
    assert.equal(nextCards.length, 1);
    assert.equal(nextCards[0]!.targetKey, "group:g-merged");
    assert.deepEqual(nextCards[0]!.schedule, schedTieEarlierDue);
    // Old source cards are removed
    assert.ok(!["card-a", "card-b", "card-c"].includes(nextCards[0]!.id));

    // All unseen -> fresh createSchedule(now)
    const unseenOnly: OcclusionCard[] = [
      { id: "u1", noteId: "note-1", deckId: "deck-1", targetKey: "mask:m1", schedule: createSchedule(t0), createdAt: t0 },
      { id: "u2", noteId: "note-1", deckId: "deck-1", targetKey: "mask:m2", schedule: createSchedule(t0), createdAt: t0 },
    ];
    const now2 = t0 + 99_000;
    const mergedUnseen = syncNoteCards(
      makeNote([m1, m2]),
      [{ ...m1, groupId: "g2" }, { ...m2, groupId: "g2" }],
      unseenOnly,
      "deck-1",
      now2,
    );
    assert.equal(mergedUnseen.nextCards.length, 1);
    assert.equal(mergedUnseen.nextCards[0]!.schedule.state, 0);
    assert.equal(mergedUnseen.nextCards[0]!.schedule.due, now2);
  });

  it("(d) split gives group card id+schedule to first mask by order (then id) and fresh schedules to rest", () => {
    const t0 = Date.UTC(2026, 4, 1, 10, 0, 0);
    const mB = makeRect("m-b", 0.3, 2, "g1");
    const mA = makeRect("m-a", 0.1, 1, "g1");
    const mC = makeRect("m-c", 0.5, 1, "g1"); // tie on order=1 with m-a -> m-a wins by id
    const oldNote = makeNote([mB, mA, mC]);
    const groupSched = rate(createSchedule(t0), 4, t0);
    const existing: OcclusionCard[] = [
      { id: "card-group-1", noteId: "note-1", deckId: "deck-1", targetKey: "group:g1", schedule: groupSched, createdAt: t0 },
    ];

    const splitNow = t0 + 20_000;
    const ungrouped = [
      { ...mB, groupId: null },
      { ...mC, groupId: null },
      { ...mA, groupId: null },
    ];
    const { nextCards } = syncNoteCards(oldNote, ungrouped, existing, "deck-1", splitNow);
    assert.equal(nextCards.length, 3);
    assert.equal(nextCards.some((c) => c.targetKey === "group:g1"), false);

    const cardA = nextCards.find((c) => c.targetKey === "mask:m-a")!;
    const cardC = nextCards.find((c) => c.targetKey === "mask:m-c")!;
    const cardB = nextCards.find((c) => c.targetKey === "mask:m-b")!;
    assert.equal(cardA.id, "card-group-1");
    assert.deepEqual(cardA.schedule, groupSched);
    assert.equal(cardC.schedule.state, 0);
    assert.equal(cardC.schedule.due, splitNow);
    assert.equal(cardB.schedule.state, 0);
    assert.equal(cardB.schedule.due, splitNow);
  });
});

describe("EARS-03: validateMasks, geometry hit-testing & mode visibility", () => {
  it("enforces all mask & metadata invariants", () => {
    assert.throws(() => validateMasks([]), /maszk|mask/i);
    const tooMany = Array.from({ length: 201 }, (_, i) => makeRect(`m${i}`, 0.1, i));
    assert.throws(() => validateMasks(tooMany), /200/);

    assert.throws(() => validateMasks([makeRect("dup", 0.1, 0), makeRect("dup", 0.2, 1)]), /egyedi|duplicate/i);
    assert.throws(() => validateMasks([{ ...makeRect("m1", 0.1, 0), note: "x".repeat(2001) }]), /2000/);
    assert.throws(() => validateMasks([{ ...makeRect("m1", 0.1, 0), w: 0.004 }]), /0\.005/);
    assert.throws(() => validateMasks([{ ...makeRect("m1", 0.95, 0), w: 0.1 }]), /1/);
    assert.throws(() => validateMasks([{ ...makeRect("m1", Number.NaN, 0) }]));

    // Polygon invariants
    assert.throws(() =>
      validateMasks([
        { id: "p1", kind: "polygon", points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }], groupId: null, order: 0 },
      ]),
    );
    // Collinear zero-area polygon
    assert.throws(() =>
      validateMasks([
        {
          id: "p2",
          kind: "polygon",
          points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }, { x: 0.3, y: 0.3 }],
          groupId: null,
          order: 0,
        },
      ]),
    );
    // Valid triangle
    const tri = validateMasks([
      {
        id: "p3",
        kind: "polygon",
        points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }, { x: 0.25, y: 0.4 }],
        groupId: null,
        order: 0,
      },
    ]);
    assert.equal(tri.length, 1);
    assert.ok(Math.abs(shoelaceArea((tri[0] as Extract<OcclusionMask, { kind: "polygon" }>).points)) > 0.04);

    // Metadata bounds
    assert.throws(() => validateNoteMetadata("   ", 100, 100));
    assert.throws(() => validateNoteMetadata("x".repeat(201), 100, 100));
    assert.throws(() => validateNoteMetadata("Valid", 0, 100));
    assert.throws(() => validateNoteMetadata("Valid", 16385, 100));
    assert.throws(() => validateNoteMetadata("Valid", 100.5, 100));
    assert.equal(validateNoteMetadata("  Térkép 1  ", 1200, 800).title, "Térkép 1");
  });

  it("supports pointInMask for rect and polygon and visibility for both occlusion modes", () => {
    const rect = makeRect("r1", 0.2, 0);
    assert.equal(pointInMask({ x: 0.25, y: 0.15 }, rect), true);
    assert.equal(pointInMask({ x: 0.05, y: 0.05 }, rect), false);

    const poly: OcclusionMask = {
      id: "p1",
      kind: "polygon",
      points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }, { x: 0.3, y: 0.5 }],
      groupId: null,
      order: 1,
    };
    assert.equal(pointInMask({ x: 0.3, y: 0.2 }, poly), true);
    assert.equal(pointInMask({ x: 0.8, y: 0.8 }, poly), false);

    const key = getMaskTargetKey(rect);
    // hide-all-guess-one: non-target is occluded on question & answer unless toggled
    assert.equal(getMaskVisibility(rect, key, "hide-all-guess-one", false, false), "target");
    assert.equal(getMaskVisibility(poly, key, "hide-all-guess-one", false, false), "occluded");
    assert.equal(getMaskVisibility(rect, key, "hide-all-guess-one", true, false), "revealed-target");
    assert.equal(getMaskVisibility(poly, key, "hide-all-guess-one", true, false), "occluded");
    assert.equal(getMaskVisibility(poly, key, "hide-all-guess-one", true, true), "revealed-outline");

    // hide-one-guess-one: non-target is hidden
    assert.equal(getMaskVisibility(poly, key, "hide-one-guess-one", false, false), "hidden");
    assert.equal(getMaskVisibility(rect, key, "hide-one-guess-one", false, false), "target");
  });
});
