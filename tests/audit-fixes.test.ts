import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { PluginFrontendContext } from "learnharness-plugin-api";
import { createBackendService } from "../src/backend.ts";
import { ImageUrlCache } from "../src/image-client.ts";
import { dayBounds, studyDay } from "../src/scheduler.ts";
import { openReviewSurface } from "../src/review.ts";
import { activate as activateFrontend } from "../src/main.ts";
import type { ImagePayload, NextReviewResult, OcclusionCard, OcclusionNote, StateSnapshot } from "../src/types.ts";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "io-audit-test-"));
}

// Minimal real DOM + timer + IntersectionObserver harness for frontend module tests
class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean) {
    if (force === true) {
      this.set.add(token);
      return true;
    }
    if (force === false) {
      this.set.delete(token);
      return false;
    }
    if (this.set.has(token)) {
      this.set.delete(token);
      return false;
    }
    this.set.add(token);
    return true;
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class FakeElement {
  readonly tagName: string;
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  tabIndex = 0;
  type = "";
  title = "";
  alt = "";
  loading = "";
  value = "";
  placeholder = "";
  accept = "";
  multiple = false;
  draggable = false;
  src = "";
  isContentEditable = false;
  parentElement: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get childElementCount(): number {
    return this.children.length;
  }

  append(...nodes: Array<FakeElement | string>) {
    for (const n of nodes) {
      if (typeof n === "string") {
        this.textContent += n;
        continue;
      }
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>) {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.textContent = "";
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === "class") this.className = String(v);
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === "src") this.src = "";
  }

  addEventListener(type: string, fn: (ev: unknown) => void, opts?: { signal?: AbortSignal; once?: boolean }) {
    if (opts?.signal?.aborted) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    const wrapped = opts?.once
      ? (ev: unknown) => {
          set!.delete(wrapped);
          fn(ev);
        }
      : fn;
    set.add(wrapped);
    opts?.signal?.addEventListener("abort", () => set?.delete(wrapped), { once: true });
  }

  dispatchEvent(type: string, ev: unknown = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  click() {
    this.dispatchEvent("click", { preventDefault() {} });
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 };
  }

  setPointerCapture() {}
  releasePointerCapture() {}

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      if (predicate(node)) out.push(node);
      for (const c of node.children) visit(c);
    };
    visit(this);
    return out;
  }

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | null {
    return this.findAll(predicate)[0] ?? null;
  }
}

interface FakeTimerEntry {
  id: number;
  fn: () => void;
  delay: number;
  cleared: boolean;
}

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly callback: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void;
  readonly options: IntersectionObserverInit | undefined;
  readonly observed = new Set<FakeElement>();
  disconnected = false;

  constructor(
    callback: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void,
    options?: IntersectionObserverInit,
  ) {
    this.callback = callback;
    this.options = options;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(el: FakeElement) {
    this.observed.add(el);
  }

  unobserve(el: FakeElement) {
    this.observed.delete(el);
  }

  disconnect() {
    this.disconnected = true;
    this.observed.clear();
  }

  trigger(entries: Array<{ target: FakeElement; isIntersecting: boolean }>) {
    if (this.disconnected) return;
    this.callback(entries);
  }
}

function installFakeDom() {
  const saved = {
    document: (globalThis as Record<string, unknown>).document,
    window: (globalThis as Record<string, unknown>).window,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };

  FakeIntersectionObserver.instances = [];
  let nextTimerId = 1;
  const timers = new Map<number, FakeTimerEntry>();
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  let urlSeq = 0;
  const createdUrls = new Set<string>();
  const revokedUrls = new Set<string>();

  const fakeDocument = {
    hidden: false,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    addEventListener: (type: string, fn: (ev: unknown) => void, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) return;
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
      opts?.signal?.addEventListener("abort", () => set?.delete(fn), { once: true });
    },
    dispatchEvent: (type: string, ev: unknown = {}) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev);
    },
  };

  const fakeWindow = {
    setTimeout: (fn: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id: number) => {
      const entry = timers.get(id);
      if (entry) {
        entry.cleared = true;
        timers.delete(id);
      }
    },
    addEventListener: (type: string, fn: (ev: unknown) => void, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) return;
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
      opts?.signal?.addEventListener("abort", () => set?.delete(fn), { once: true });
    },
    dispatchEvent: (type: string, ev: unknown = {}) => {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(ev);
    },
  };

  (globalThis as Record<string, unknown>).document = fakeDocument;
  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
  (globalThis as Record<string, unknown>).IntersectionObserver = FakeIntersectionObserver;
  URL.createObjectURL = () => {
    const url = `blob:fake-${++urlSeq}`;
    createdUrls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.add(url);
  };

  return {
    fakeDocument,
    fakeWindow,
    timers,
    createdUrls,
    revokedUrls,
    restore() {
      (globalThis as Record<string, unknown>).document = saved.document;
      (globalThis as Record<string, unknown>).window = saved.window;
      (globalThis as Record<string, unknown>).HTMLElement = saved.HTMLElement;
      (globalThis as Record<string, unknown>).IntersectionObserver = saved.IntersectionObserver;
      URL.createObjectURL = saved.createObjectURL;
      URL.revokeObjectURL = saved.revokeObjectURL;
    },
  };
}

describe("B3 Backend: nextDueAt dayStart clamp, deck.newLimit === 0 guard & quota rollover", () => {
  it("reports nextDueAt on snapshot & nextReview, clamps state=2 due after dayStart change, and respects newLimit === 0", async () => {
    const dir = mkTmpDir();
    try {
      let now = new Date(2026, 4, 15, 10, 0, 0).getTime();
      const svc = createBackendService(dir, { clock: () => now });

      // Deck A: newLimit === 0 with 1 new card -> nextDueAt MUST be null in BOTH snapshot and nextReview
      const sDeck0 = await svc.createDeck({ name: "Zero New Deck", newLimit: 0 });
      const zeroDeckId = sDeck0.decks[0]!.id;
      await svc.saveNote({
        deckId: zeroDeckId,
        title: "Zero Limit Card",
        mode: "hide-all-guess-one",
        masks: [{ id: "m0", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        image: { base64: PNG_BASE64, width: 400, height: 300 },
      });

      const snap0 = await svc.getState();
      assert.equal(snap0.stats.byDeck[zeroDeckId]!.nextDueAt, null);
      assert.equal(snap0.stats.nextDueAt, null);
      const nr0 = await svc.nextReview({ deckId: zeroDeckId });
      assert.equal(nr0.item, null);
      assert.equal(nr0.nextDueAt, null);

      // Deck B: newLimit === 1 with 2 new cards -> rate 1st card Again (1m learning), then 2nd card is blocked by quota
      const sDeckB = await svc.createDeck({ name: "Quota Deck", newLimit: 1 });
      const quotaDeckId = sDeckB.decks.find((d) => d.name === "Quota Deck")!.id;
      await svc.saveNote({
        deckId: quotaDeckId,
        title: "Card One",
        mode: "hide-all-guess-one",
        masks: [
          { id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 },
          { id: "m2", kind: "rect", x: 0.5, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 1 },
        ],
        image: { base64: PNG_BASE64, width: 400, height: 300 },
      });

      // Rate 1st card Again (state=1 due in 1m)
      const t1 = await svc.nextReview({ deckId: quotaDeckId });
      assert.ok(t1.item);
      const r1 = await svc.rateCard({
        cardId: t1.item.card.id,
        rating: 1,
        requestId: "req-b3-1",
        ticketId: t1.item.ticketId,
      });
      const expectedLearningDue = now + 60_000;
      assert.equal(r1.state.stats.byDeck[quotaDeckId]!.dueCount, 0);
      assert.equal(r1.state.stats.byDeck[quotaDeckId]!.nextDueAt, expectedLearningDue);
      assert.equal(r1.state.stats.nextDueAt, expectedLearningDue);
      const nrLearning = await svc.nextReview({ deckId: quotaDeckId });
      assert.equal(nrLearning.item, null);
      assert.equal(nrLearning.nextDueAt, expectedLearningDue);

      // Graduate 1st card with Easy (state=2 due in days), leaving 2nd new card quota-exhausted for today
      now += 61_000;
      const t2 = await svc.nextReview({ deckId: quotaDeckId });
      assert.ok(t2.item);
      const r2 = await svc.rateCard({
        cardId: t2.item.card.id,
        rating: 4,
        requestId: "req-b3-2",
        ticketId: t2.item.ticketId,
      });
      const rollover = dayBounds(now, r2.state.settings.dayStart).end;
      assert.equal(r2.state.stats.byDeck[quotaDeckId]!.nextDueAt, rollover);
      assert.equal(r2.state.stats.nextDueAt, rollover);
      const nrQuota = await svc.nextReview({ deckId: quotaDeckId });
      assert.equal(nrQuota.item, null);
      assert.equal(nrQuota.nextDueAt, rollover);

      // dayStart clamp: Deck C with 1 graduated review card (state=2, dueDay=tomorrow, due = tomorrow 04:00)
      // Advance clock to tomorrow 05:00 and change dayStart to 12 -> tomorrow 05:00 is STILL previous studyDay,
      // so card is NOT due yet, even though card.schedule.due (04:00) <= now (05:00)!
      const sDeckC = await svc.createDeck({ name: "Clamp Deck", newLimit: 20 });
      const clampDeckId = sDeckC.decks.find((d) => d.name === "Clamp Deck")!.id;
      await svc.saveNote({
        deckId: clampDeckId,
        title: "Clamp Card",
        mode: "hide-all-guess-one",
        masks: [{ id: "mc1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        image: { base64: PNG_BASE64, width: 400, height: 300 },
      });
      // Graduate to state=2 with 1-day-ish interval via Good -> Good
      const tc1 = await svc.nextReview({ deckId: clampDeckId });
      assert.ok(tc1.item);
      await svc.rateCard({ cardId: tc1.item.card.id, rating: 3, requestId: "rc1", ticketId: tc1.item.ticketId });
      now += 11 * 60_000;
      const tc2 = await svc.nextReview({ deckId: clampDeckId });
      assert.ok(tc2.item);
      const rc2 = await svc.rateCard({ cardId: tc2.item.card.id, rating: 3, requestId: "rc2", ticketId: tc2.item.ticketId });
      const reviewCard = rc2.state.cards.find((c) => c.deckId === clampDeckId)!;
      assert.equal(reviewCard.schedule.state, 2);
      assert.ok(reviewCard.schedule.dueDay);

      // Move now to 1 hour AFTER reviewCard.schedule.due (05:00 on dueDay), and set dayStart = 12
      // Now studyDay(now, 12) is STILL the day BEFORE reviewCard.schedule.dueDay, so isDue === false,
      // while reviewCard.schedule.due < now!
      now = reviewCard.schedule.due + 60 * 60_000;
      await svc.saveSettings({ dayStart: 12 });
      assert.ok(studyDay(now, 12) < reviewCard.schedule.dueDay!);

      const clampedSnap = await svc.getState();
      const clampedRollover = dayBounds(now, 12).end;
      assert.ok(clampedRollover > now);
      assert.equal(clampedSnap.stats.byDeck[clampDeckId]!.nextDueAt, clampedRollover);
      const clampedNr = await svc.nextReview({ deckId: clampDeckId });
      assert.equal(clampedNr.item, null);
      assert.equal(clampedNr.nextDueAt, clampedRollover);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("W1: Opaque review occlusion fills in styles.css", () => {
  it("uses 100% opaque fills and fill-opacity/opacity: 1 for active review masks while keeping editor/revealed translucent", () => {
    const css = fs.readFileSync(path.join(PLUGIN_ROOT, "src", "styles.css"), "utf8");
    assert.match(css, /--io-target-fill:\s*#f97316\s*;/);
    assert.match(css, /--io-mask-fill:\s*#facc15\s*;/);
    assert.match(css, /--io-editor-fill:\s*rgba\(/);

    const targetRule = /\.io-mask-target\s+\.io-mask-shape\s*\{([^}]*)\}/.exec(css);
    assert.ok(targetRule, "Missing .io-mask-target .io-mask-shape rule");
    assert.match(targetRule[1]!, /fill-opacity:\s*1\s*;/);
    assert.match(targetRule[1]!, /(?:^|[\s;])opacity:\s*1\s*;/);

    const occludedRule = /\.io-mask-occluded\s+\.io-mask-shape\s*\{([^}]*)\}/.exec(css);
    assert.ok(occludedRule, "Missing .io-mask-occluded .io-mask-shape rule");
    assert.match(occludedRule[1]!, /fill-opacity:\s*1\s*;/);
    assert.match(occludedRule[1]!, /(?:^|[\s;])opacity:\s*1\s*;/);

    // Editor selected and revealed-target remain translucent
    assert.match(css, /\.io-mask-editor\.is-selected\s+\.io-mask-shape\s*\{[^}]*rgba\(/);
    assert.match(css, /\.io-mask-revealed-target\s+\.io-mask-shape\s*\{[^}]*rgba\(/);
  });
});

describe("W2 Backend: Preserve occlusion note on edit (omitted vs updated vs explicit empty clear)", () => {
  it("preserves prevNote.note when omitted in saveNote, updates when provided, and clears when explicitly ''", async () => {
    const dir = mkTmpDir();
    try {
      const svc = createBackendService(dir, { clock: () => Date.UTC(2026, 4, 15, 10, 0, 0) });
      const deckState = await svc.createDeck({ name: "Notes Deck" });
      const deckId = deckState.decks[0]!.id;

      const created = await svc.saveNote({
        deckId,
        title: "Diagram W2",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        note: "Imported shared note",
        image: { base64: PNG_BASE64, width: 400, height: 300 },
      });
      assert.equal(created.state.notes[0]!.note, "Imported shared note");

      // Legacy caller omits `note` (undefined) -> MUST preserve existing note
      const editedOmitted = await svc.saveNote({
        id: created.noteId,
        deckId,
        title: "Diagram W2 (renamed)",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.15, y: 0.15, w: 0.2, h: 0.2, groupId: null, order: 0 }],
      });
      assert.equal(editedOmitted.state.notes[0]!.note, "Imported shared note");

      // Explicit updated note -> updates
      const editedUpdated = await svc.saveNote({
        id: created.noteId,
        deckId,
        title: "Diagram W2 (updated)",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.15, y: 0.15, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        note: "Edited shared note",
      });
      assert.equal(editedUpdated.state.notes[0]!.note, "Edited shared note");

      // Explicit empty string -> clears note
      const editedCleared = await svc.saveNote({
        id: created.noteId,
        deckId,
        title: "Diagram W2 (cleared)",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.15, y: 0.15, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        note: "",
      });
      assert.equal(editedCleared.state.notes[0]!.note, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("W4: ImageUrlCache 60-cap, inflightWaiters atomic finally, invalidate & disposeAll", () => {
  it("caps cache size at 60 when 100 images are acquired and released, and tracks pinnedCount", async () => {
    const dom = installFakeDom();
    try {
      const ctx = {
        call: async (_op: string, payload: { imageId: string }): Promise<ImagePayload> => ({
          imageId: payload.imageId,
          mime: "image/png",
          base64: PNG_BASE64,
        }),
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 60);
      for (let i = 0; i < 100; i++) {
        const acq = await cache.acquireImageUrl(`img-${i}`);
        assert.equal(cache.pinnedCount, 1);
        acq.release();
        assert.equal(cache.pinnedCount, 0);
        assert.ok(cache.size <= 60, `Expected cache.size <= 60, got ${cache.size}`);
      }
      assert.equal(cache.size, 60);
      assert.equal(dom.revokedUrls.size, 40);

      cache.disposeAll();
      assert.equal(cache.size, 0);
      assert.equal(cache.pinnedCount, 0);
      assert.equal(dom.revokedUrls.size, 100);
    } finally {
      dom.restore();
    }
  });

  it("protects concurrent waiters from premature revoke/invalidate and cleans up inflightWaiters on rejection", async () => {
    const dom = installFakeDom();
    try {
      let resolveFetch: ((v: ImagePayload) => void) | null = null;
      let rejectFetch: ((e: Error) => void) | null = null;
      let calls = 0;
      const ctx = {
        call: async (_op: string, payload: { imageId: string }): Promise<ImagePayload> => {
          calls += 1;
          return new Promise<ImagePayload>((resolve, reject) => {
            resolveFetch = () => resolve({ imageId: payload.imageId, mime: "image/png", base64: PNG_BASE64 });
            rejectFetch = reject;
          });
        },
      } as unknown as PluginFrontendContext;

      // Max 1 entry so releasing caller 1 would evict if waiter 2 weren't protected by inflightWaiters
      const cache = new ImageUrlCache(ctx, 1);
      const p1 = cache.acquireImageUrl("shared-1");
      const p2 = cache.acquireImageUrl("shared-1");
      assert.equal(calls, 1, "Concurrent callers should share single inflight RPC");

      resolveFetch!({ imageId: "shared-1", mime: "image/png", base64: PNG_BASE64 });

      // Caller 1 gets it first, releases immediately, and calls invalidate while caller 2 hasn't finished resuming
      const acq1 = await p1;
      acq1.release();
      cache.invalidate("shared-1");

      const acq2 = await p2;
      assert.equal(
        dom.revokedUrls.has(acq2.url),
        false,
        "Waiter 2 must NOT receive a revoked object URL when caller 1 releases/invalidates immediately",
      );
      assert.equal(cache.pinnedCount, 1);
      acq2.release();
      assert.equal(cache.pinnedCount, 0);

      // Now inflightWaiters is 0, so invalidate MUST evict & revoke
      cache.invalidate("shared-1");
      assert.equal(dom.revokedUrls.has(acq2.url), true);
      assert.equal(cache.size, 0);

      // Rejection path: both waiters fail, inflightWaiters returns to 0 via finally, subsequent retry + invalidate work
      const r1 = cache.acquireImageUrl("fail-1");
      const r2 = cache.acquireImageUrl("fail-1");
      rejectFetch!(new Error("IPC failure"));
      await assert.rejects(() => r1, /IPC failure/);
      await assert.rejects(() => r2, /IPC failure/);

      // Retry succeeds and can be cleanly invalidated (proving inflightWaiters did not leak > 0)
      const retryP = cache.acquireImageUrl("fail-1");
      resolveFetch!({ imageId: "fail-1", mime: "image/png", base64: PNG_BASE64 });
      const retryAcq = await retryP;
      retryAcq.release();
      cache.invalidate("fail-1");
      assert.equal(cache.size, 0, "invalidate must succeed after prior rejected waiters cleaned up");
      assert.equal(dom.revokedUrls.has(retryAcq.url), true);
    } finally {
      dom.restore();
    }
  });
});

describe("B3 + W2 + W3 Frontend Review Surface: timer ordering, shared note reveal & recognition title masking", () => {
  it("hides recognition title pre-reveal, reveals occlusion shared note with 0 mask annotations, resets title in showEmpty, and keeps dueTimer alive after showEmpty", async () => {
    const dom = installFakeDom();
    try {
      const now = Date.now();
      const recNote: OcclusionNote = {
        id: "n-rec",
        deckId: "d1",
        title: "Sample Specimen Alpha",
        imageId: crypto.randomUUID(),
        imageExt: "png",
        imageMime: "image/png",
        imageWidth: 400,
        imageHeight: 300,
        mode: "hide-all-guess-one",
        cardMode: "recognition",
        masks: [],
        note: "Key features of specimen alpha",
        createdAt: 1,
        updatedAt: 1,
      };
      const occNote: OcclusionNote = {
        id: "n-occ",
        deckId: "d1",
        title: "Diagram Occlusion Shared",
        imageId: crypto.randomUUID(),
        imageExt: "png",
        imageMime: "image/png",
        imageWidth: 400,
        imageHeight: 300,
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        note: "Shared occlusion explanation",
        createdAt: 2,
        updatedAt: 2,
      };
      const baseSched = {
        due: now,
        stability: 0,
        difficulty: 0,
        elapsed_days: 0,
        scheduled_days: 0,
        reps: 0,
        lapses: 0,
        learning_steps: 0,
        state: 0 as const,
        last_review: null,
      };
      const recCard: OcclusionCard = { id: "c-rec", noteId: "n-rec", deckId: "d1", targetKey: "recognition", schedule: baseSched, createdAt: 1 };
      const occCard: OcclusionCard = { id: "c-occ", noteId: "n-occ", deckId: "d1", targetKey: "mask:m1", schedule: baseSched, createdAt: 2 };

      let nextReviewCalls = 0;
      const queue: NextReviewResult[] = [
        {
          item: { ticketId: "t1", card: recCard, note: recNote, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 2, studyDay: "2026-05-15" },
          remainingDue: 2,
          nextDueAt: null,
        },
        {
          item: { ticketId: "t2", card: occCard, note: occNote, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 1, studyDay: "2026-05-15" },
          remainingDue: 1,
          nextDueAt: null,
        },
        {
          item: null,
          remainingDue: 0,
          nextDueAt: now + 5_000,
        },
        {
          item: null,
          remainingDue: 0,
          nextDueAt: now + 5_000,
        },
      ];

      const surfaceAc = new AbortController();
      const container = new FakeElement("div");
      let unmountFn: (() => void) | null = null;

      const ctx = {
        signal: surfaceAc.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-image") {
            return { imageId: String(payload?.imageId), mime: "image/png", base64: PNG_BASE64 };
          }
          if (op === "next-review") {
            const idx = Math.min(nextReviewCalls, queue.length - 1);
            nextReviewCalls += 1;
            return queue[idx];
          }
          if (op === "rate-card") {
            return {
              deduplicated: false,
              state: { revision: 1, settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 }, aiSettings: { visionModel: null, autoDetectOnPaste: false }, decks: [], notes: [], cards: [], stats: { byDeck: {}, totalDue: 0, totalCards: 0, totalNotes: 0, reviewedToday: 1, streakDays: 1, stateCounts: { new: 0, learning: 0, review: 0, relearning: 0 } } },
            };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            unmountFn = props.content(container as unknown as HTMLElement, surfaceAc.signal);
            return {
              update() {},
              dispose() {
                unmountFn?.();
              },
            };
          },
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 60);
      openReviewSurface({
        ctx,
        parentSignal: surfaceAc.signal,
        imageCache: cache,
        mode: "fsrs",
        onStateChanged: () => {},
      });

      // Flush microtasks for initial loadNextFsrs -> showItem (recognition card)
      await new Promise((r) => setTimeout(r, 20));
      const titleEl = container.findOne((el) => el.className.includes("io-surface-title"))!;
      assert.equal(titleEl.textContent, "Felismerés", "W3: Recognition title must be hidden as 'Felismerés' pre-reveal");

      // Click reveal -> title becomes note.title
      const btnReveal1 = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Válasz felfedése"))!;
      btnReveal1.click();
      assert.equal(titleEl.textContent, "Sample Specimen Alpha", "W3: Recognition title must show after reveal");

      // Rate Good -> loads occlusion card with shared note & 0 mask annotations
      const btnGood1 = container.findOne((el) => el.className.includes("io-rate-good"))!;
      btnGood1.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(titleEl.textContent, "Diagram Occlusion Shared", "W3: Occlusion card keeps title pre-reveal");

      const noteCallout = container.findOne((el) => el.className.includes("io-review-note-callout"))!;
      assert.equal(noteCallout.hidden, true);
      const btnReveal2 = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Válasz felfedése"))!;
      btnReveal2.click();
      assert.equal(noteCallout.hidden, false, "W2: Shared occlusion note must be shown even when matching.length === 0");
      assert.ok(
        noteCallout.findOne((el) => el.textContent.includes("Shared occlusion explanation")),
        "W2: Shared occlusion note text must be rendered",
      );

      // Rate Good -> empty state with nextDueAt
      const btnGood2 = container.findOne((el) => el.className.includes("io-rate-good"))!;
      btnGood2.click();
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(titleEl.textContent, "Ismétlés", "W3: showEmpty must reset titleEl so revealed title never lingers");
      assert.equal(dom.timers.size, 1, "B3: dueTimer must survive showEmpty() (showEmpty called BEFORE scheduling timer)");

      // Firing the dueTimer must trigger another next-review call
      const [timerEntry] = [...dom.timers.values()];
      dom.timers.delete(timerEntry!.id);
      timerEntry!.fn();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(nextReviewCalls, 4, "B3: dueTimer callback must invoke loadNextFsrs()");

      // Unmount cleanup must clear any active timer
      assert.equal(dom.timers.size, 1);
      unmountFn!();
      assert.equal(dom.timers.size, 0, "B3: Unmount cleanup must clear dueTimer");
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });
});

describe("W4 + B3 Studio Gallery: IntersectionObserver lazy pin/release, fast-scroll reset & stale error guard", () => {
  it("lazily acquires only intersecting thumbnails, resets loading on scroll-out, ignores stale errors, and re-attaches img on retry", async () => {
    const dom = installFakeDom();
    try {
      const ac = new AbortController();
      const notes: OcclusionNote[] = Array.from({ length: 80 }, (_, i) => ({
        id: `n-${i}`,
        deckId: "d1",
        title: `Diagram ${i}`,
        imageId: `img-${i}`,
        imageExt: "png",
        imageMime: "image/png",
        imageWidth: 400,
        imageHeight: 300,
        mode: "hide-all-guess-one",
        masks: [{ id: `m-${i}`, kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        createdAt: i + 1,
        updatedAt: i + 1,
      }));
      const snapshot: StateSnapshot = {
        revision: 1,
        settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 },
        aiSettings: { visionModel: null, autoDetectOnPaste: false },
        decks: [{ id: "d1", name: "Deck One", newLimit: 20, createdAt: 1, updatedAt: 1 }],
        notes,
        cards: [],
        stats: {
          byDeck: {
            d1: { deckId: "d1", totalNotes: 80, totalCards: 0, dueCount: 0, newAvailable: 0, learningCount: 0, reviewCount: 0, relearningCount: 0, nextDueAt: Date.now() + 10_000 },
          },
          totalDue: 0,
          totalCards: 0,
          totalNotes: 80,
          reviewedToday: 0,
          streakDays: 0,
          stateCounts: { new: 0, learning: 0, review: 0, relearning: 0 },
          nextDueAt: Date.now() + 10_000,
        },
      };

      const pendingImages = new Map<string, { resolve: (p: ImagePayload) => void; reject: (e: Error) => void }>();
      let getImageCalls = 0;
      let getStateCalls = 0;
      let studioMount: ((el: HTMLElement, sig: AbortSignal) => () => void) | undefined;

      const ctx = {
        manifest: { id: "image-occlusion" },
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-state") {
            getStateCalls += 1;
            return snapshot;
          }
          if (op === "get-image") {
            getImageCalls += 1;
            const imageId = String(payload?.imageId);
            return new Promise<ImagePayload>((resolve, reject) => {
              pendingImages.set(imageId, { resolve, reject });
            });
          }
          throw new Error(`Unexpected op ${op}`);
        },
        registerView: (v: { id: string; mount: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
          if (v.id === "studio") studioMount = v.mount;
          return () => {};
        },
        registerAction: () => () => {},
        placeAction: () => () => {},
        registerSettings: () => () => {},
        registerToolRenderer: () => () => {},
        onNotification: () => () => {},
        onResync: () => () => {},
        cleanup: () => {},
        app: { openView: () => {} },
        ui: {
          mountButton: () => ({ update() {}, dispose() {} }),
          mountSettingsRows: () => ({ update() {}, dispose() {} }),
          openDialog: () => ({ update() {}, dispose() {} }),
          openSurface: () => ({ update() {}, dispose() {} }),
        },
      } as unknown as PluginFrontendContext;

      const disposePlugin = activateFrontend(ctx);
      const mountFn = studioMount as ((el: HTMLElement, sig: AbortSignal) => () => void) | undefined;
      assert.ok(mountFn);
      const container = new FakeElement("div");
      const unmountStudio = mountFn(container as unknown as HTMLElement, ac.signal);

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(getStateCalls, 1);
      assert.equal(getImageCalls, 0, "W4: renderGallery must NOT eagerly fetch all 80 images");
      assert.equal(FakeIntersectionObserver.instances.length, 1);
      const obs = FakeIntersectionObserver.instances[0]!;
      assert.equal(obs.options?.rootMargin, "250px 0px");
      assert.equal(obs.observed.size, 80);

      // B3: Studio scheduled dueRefreshTimer for snapshot.stats.nextDueAt
      assert.equal(dom.timers.size, 1, "B3: Studio must schedule dueRefreshTimer when nextDueAt is set");

      const cards = container.findAll((el) => el.className === "io-note-card");
      const card0 = cards[0]!;
      const thumbWrap0 = card0.findOne((el) => el.className === "io-note-thumb")!;
      const card1 = cards[1]!;
      const thumbWrap1 = card1.findOne((el) => el.className === "io-note-thumb")!;

      // Scenario A: Scroll card 0 in -> scroll out mid-fetch -> scroll back in before RPC settles.
      // Because slot.loading reset on scroll-out, scroll-back joins the inflight fetch and renders img.src!
      // (Without loading reset, scroll-back would return early and card 0 would stay permanently blank.)
      obs.trigger([{ target: card0, isIntersecting: true }]);
      assert.equal(getImageCalls, 1);
      const req0 = pendingImages.get("img-0")!;
      pendingImages.delete("img-0");

      obs.trigger([{ target: card0, isIntersecting: false }]);
      obs.trigger([{ target: card0, isIntersecting: true }]);
      req0.resolve({ imageId: "img-0", mime: "image/png", base64: PNG_BASE64 });
      await new Promise((r) => setTimeout(r, 15));

      const img0 = thumbWrap0.findOne((el) => el.tagName === "IMG");
      assert.ok(img0 && img0.src.startsWith("blob:fake-"), "W4: Scroll-out mid-fetch must reset slot.loading so scroll-back loads");

      // Scroll out releases handle & removes src
      obs.trigger([{ target: card0, isIntersecting: false }]);
      assert.equal(img0.src, "");

      // Scenario B: Stale .catch() after scroll-out must be ignored; real error shows fallback; retry re-attaches img!
      obs.trigger([{ target: card1, isIntersecting: true }]);
      assert.equal(getImageCalls, 2);
      const req1Stale = pendingImages.get("img-1")!;
      pendingImages.delete("img-1");

      // Scroll out mid-fetch, then stale RPC rejects -> MUST be ignored (no error fallback)
      obs.trigger([{ target: card1, isIntersecting: false }]);
      req1Stale.reject(new Error("Stale failure"));
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        thumbWrap1.findOne((el) => el.textContent.includes("Kép nem elérhető")),
        null,
        "W4: Stale .catch() after scroll-out must NOT render error fallback",
      );

      // Scroll back in -> real error (current gen) shows fallback
      obs.trigger([{ target: card1, isIntersecting: true }]);
      assert.equal(getImageCalls, 3);
      const req1Fail = pendingImages.get("img-1")!;
      pendingImages.delete("img-1");
      req1Fail.reject(new Error("Real failure"));
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(thumbWrap1.findOne((el) => el.textContent.includes("Kép nem elérhető")));

      // Scroll out & scroll back in -> retry succeeds and re-attaches slot.img into slot.thumbWrap
      obs.trigger([{ target: card1, isIntersecting: false }]);
      obs.trigger([{ target: card1, isIntersecting: true }]);
      assert.equal(getImageCalls, 4);
      const req1Ok = pendingImages.get("img-1")!;
      pendingImages.delete("img-1");
      req1Ok.resolve({ imageId: "img-1", mime: "image/png", base64: PNG_BASE64 });
      await new Promise((r) => setTimeout(r, 15));

      const img1 = thumbWrap1.findOne((el) => el.tagName === "IMG");
      assert.ok(img1, "W4: Successful retry after error fallback must re-attach slot.img into slot.thumbWrap");
      assert.ok(img1.src.startsWith("blob:fake-"));

      // B3: visibilitychange when visible and past nextDueAt triggers refresh
      snapshot.stats.nextDueAt = Date.now() - 1_000;
      dom.fakeDocument.hidden = false;
      dom.fakeDocument.dispatchEvent("visibilitychange");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(getStateCalls, 2, "B3: visibilitychange past nextDueAt must refresh studio");

      // Unmount & dispose cleans up observer and dueRefreshTimer
      unmountStudio();
      assert.equal(obs.disconnected, true);
      disposePlugin();
      assert.equal(dom.timers.size, 0, "B3: dispose() must clear dueRefreshTimer");
    } finally {
      dom.restore();
    }
  });
});

describe("EARS-GATE: Version 2.2.2 consistency", () => {
  it("reports 2.2.2 in manifest.json and package.json", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "manifest.json"), "utf8"));
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    assert.equal(manifest.version, "2.2.2");
    assert.equal(pkg.version, "2.2.2");
  });
});
