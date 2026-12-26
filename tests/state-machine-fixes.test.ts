import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type {
  PluginFrontendContext,
  PluginSettingsRow,
  PluginToolRenderer,
  PluginToolRenderProps,
} from "learnharness-plugin-api";
import { createBackendService } from "../src/backend.ts";
import {
  openBatchImageImportDialog,
  openEditorSurface,
  openPdfImportDialog,
} from "../src/editor.ts";
import { ImageUrlCache } from "../src/image-client.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { openReviewSurface, STALE_TICKET_NOTICE } from "../src/review.ts";
import { createProposalToolRenderer } from "../src/tool-card.ts";
import type {
  GetProposalResult,
  NextReviewResult,
  OcclusionCard,
  OcclusionDeck,
  OcclusionNote,
  OcclusionProposal,
  StateSnapshot,
} from "../src/types.ts";

// Valid 1x1 GIF (bypasses canvas re-encoding in prepareImageForUpload)
const GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const GIF_BYTES = Buffer.from(GIF_BASE64, "base64");
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
]);

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "io-sm-test-"));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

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
  rows = 0;
  maxLength = 0;
  width = 0;
  height = 0;
  isContentEditable = false;
  parentElement: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private readonly capturedPointers = new Set<number>();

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

  addEventListener(
    type: string,
    fn: (ev: unknown) => void,
    opts?: { signal?: AbortSignal; once?: boolean; capture?: boolean },
  ) {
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

  dispatchEvent(type: string, ev: Record<string, unknown> = {}) {
    const event = {
      preventDefault() {},
      stopPropagation() {},
      target: this,
      ...ev,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  click() {
    this.dispatchEvent("click");
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, width: 1000, height: 1000, right: 1000, bottom: 1000 };
  }

  setPointerCapture(pointerId: number) {
    this.capturedPointers.add(pointerId);
  }
  hasPointerCapture(pointerId: number) {
    return this.capturedPointers.has(pointerId);
  }
  releasePointerCapture(pointerId: number) {
    this.capturedPointers.delete(pointerId);
  }

  getContext(kind: string) {
    if (kind !== "2d") return null;
    return {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      drawImage() {},
    };
  }

  toBlob(cb: (b: Blob | null) => void, mime: string) {
    if (mime === "image/webp") {
      cb(null);
      return;
    }
    cb(new Blob([JPEG_BYTES], { type: "image/jpeg" }));
  }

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

interface ControlledImageRequest {
  url: string;
  resolve: (w: number, h: number) => void;
  reject: () => void;
}

function installFakeDom(opts?: { manualImageLoad?: boolean; defaultImageDims?: { w: number; h: number } }) {
  const saved = {
    document: (globalThis as Record<string, unknown>).document,
    window: (globalThis as Record<string, unknown>).window,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    Image: (globalThis as Record<string, unknown>).Image,
    IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
  };

  let nextTimerId = 1;
  const timers = new Map<number, FakeTimerEntry>();
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  let urlSeq = 0;
  const createdUrls = new Set<string>();
  const revokedUrls = new Set<string>();
  const pendingImages: ControlledImageRequest[] = [];
  const defaultDims = opts?.defaultImageDims ?? { w: 400, h: 300 };

  class FakeImage {
    naturalWidth = 0;
    naturalHeight = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = "";

    get src() {
      return this._src;
    }

    set src(url: string) {
      this._src = url;
      const req: ControlledImageRequest = {
        url,
        resolve: (w: number, h: number) => {
          this.naturalWidth = w;
          this.naturalHeight = h;
          this.onload?.();
        },
        reject: () => {
          this.onerror?.();
        },
      };
      if (opts?.manualImageLoad) {
        pendingImages.push(req);
      } else {
        queueMicrotask(() => req.resolve(defaultDims.w, defaultDims.h));
      }
    }
  }

  const fakeDocument = {
    hidden: false,
    activeElement: null as unknown,
    body: new FakeElement("body"),
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    addEventListener: (type: string, fn: (ev: unknown) => void, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) return;
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
      o?.signal?.addEventListener("abort", () => set?.delete(fn), { once: true });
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
    addEventListener: (type: string, fn: (ev: unknown) => void, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) return;
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
      o?.signal?.addEventListener("abort", () => set?.delete(fn), { once: true });
    },
    dispatchEvent: (type: string, ev: unknown = {}) => {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(ev);
    },
  };

  (globalThis as Record<string, unknown>).document = fakeDocument;
  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
  (globalThis as Record<string, unknown>).Image = FakeImage;
  (globalThis as Record<string, unknown>).IntersectionObserver = undefined;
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
    pendingImages,
    restore() {
      (globalThis as Record<string, unknown>).document = saved.document;
      (globalThis as Record<string, unknown>).window = saved.window;
      (globalThis as Record<string, unknown>).HTMLElement = saved.HTMLElement;
      (globalThis as Record<string, unknown>).Image = saved.Image;
      (globalThis as Record<string, unknown>).IntersectionObserver = saved.IntersectionObserver;
      URL.createObjectURL = saved.createObjectURL;
      URL.revokeObjectURL = saved.revokeObjectURL;
    },
  };
}

function makeSnapshot(overrides: Partial<StateSnapshot> = {}): StateSnapshot {
  return {
    revision: 1,
    settings: {
      retention: 0.87,
      learningSteps: [1, 10],
      relearningSteps: [10],
      dayStart: 4,
      defaultNewLimit: 20,
    },
    aiSettings: { visionModel: null, autoDetectOnPaste: false },
    decks: [{ id: "d1", name: "Deck 1", newLimit: 20, createdAt: 1, updatedAt: 1 }],
    notes: [],
    cards: [],
    stats: {
      byDeck: {
        d1: {
          deckId: "d1",
          totalNotes: 0,
          totalCards: 0,
          dueCount: 0,
          newAvailable: 20,
          learningCount: 0,
          reviewCount: 0,
          relearningCount: 0,
          nextDueAt: null,
        },
      },
      totalDue: 0,
      totalCards: 0,
      totalNotes: 0,
      reviewedToday: 0,
      streakDays: 0,
      stateCounts: { new: 0, learning: 0, review: 0, relearning: 0 },
      nextDueAt: null,
    },
    ...overrides,
  };
}

function makeSampleNote(overrides: Partial<OcclusionNote> = {}): OcclusionNote {
  return {
    id: "n1",
    deckId: "d1",
    title: "Diagram 1",
    imageId: crypto.randomUUID(),
    imageExt: "png",
    imageMime: "image/png",
    imageWidth: 1000,
    imageHeight: 800,
    mode: "hide-all-guess-one",
    masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeSampleCard(note: OcclusionNote, overrides: Partial<OcclusionCard> = {}): OcclusionCard {
  return {
    id: `c-${note.id}`,
    noteId: note.id,
    deckId: note.deckId,
    targetKey: note.masks[0] ? `mask:${note.masks[0].id}` : "recognition",
    schedule: {
      due: Date.now(),
      stability: 0,
      difficulty: 0,
      elapsed_days: 0,
      scheduled_days: 0,
      reps: 0,
      lapses: 0,
      learning_steps: 0,
      state: 0,
      last_review: null,
    },
    createdAt: 1,
    ...overrides,
  };
}

function makeFakeGifFile(name: string): File {
  const blob = new Blob([GIF_BYTES], { type: "image/gif" });
  Object.defineProperty(blob, "name", { value: name });
  return blob as unknown as File;
}

describe("IO-1: Monotonic imageLoadGen in openEditorSurface", () => {
  it("discards late initial existing-image load after user pastes a replacement image, and cancels mid-encode AI detect", async () => {
    const dom = installFakeDom({ manualImageLoad: true });
    try {
      const ac = new AbortController();
      const container = new FakeElement("div");
      const existingNote = makeSampleNote({ imageWidth: 1000, imageHeight: 800 });

      const initialImgDef = deferred<{ imageId: string; mime: string; base64: string }>();
      const detectDef = deferred<{
        title: string;
        mode: "hide-all-guess-one";
        masks: Array<{
          id: string;
          kind: "rect";
          x: number;
          y: number;
          w: number;
          h: number;
          groupId: null;
          order: number;
        }>;
        modelUsed: string;
        imageWidth: number;
        imageHeight: number;
      }>();
      const cancelledDetectIds: string[] = [];
      let savedPayload: Record<string, unknown> | undefined;
      let aiButtonClick: (() => void) | null = null;

      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-image") return initialImgDef.promise;
          if (op === "detect-masks") return detectDef.promise;
          if (op === "cancel-detect") {
            cancelledDetectIds.push(String(payload?.requestId));
            return { cancelled: true };
          }
          if (op === "save-note") {
            savedPayload = payload;
            return { noteId: existingNote.id, state: makeSnapshot({ revision: 2 }) };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
          mountButton: (_slot: HTMLElement, props: { onClick?: () => void }) => {
            aiButtonClick = props.onClick ?? null;
            return { update() {}, dispose() {} };
          },
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      openEditorSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        decks: [{ id: "d1", name: "Deck 1", newLimit: 20, createdAt: 1, updatedAt: 1 }],
        existingNote,
        aiSettings: { visionModel: null, autoDetectOnPaste: false },
        onSaved: () => {},
      });

      // Paste replacement Image B BEFORE initial Image A resolves
      const fileB = makeFakeGifFile("replacement-b.gif");
      dom.fakeWindow.dispatchEvent("paste", {
        target: container,
        preventDefault() {},
        clipboardData: {
          items: [{ kind: "file", type: "image/gif", getAsFile: () => fileB }],
        },
      });
      assert.equal(dom.pendingImages.length, 1, "loadFile(fileB) should start decoding Image B");

      // Trigger AI detection while loadFile(fileB) is still awaiting prepareImageForUpload
      aiButtonClick!();
      await flushMicrotasks();

      // Now finish decoding Image B (2000x1200)
      dom.pendingImages[0]!.resolve(2000, 1200);
      await flushMicrotasks(12);

      // Post-await cancelActiveAiDetect() must have cancelled the mid-encode AI detect
      assert.equal(cancelledDetectIds.length, 1, "Mid-encode AI detect must be cancelled after loadFile completes");

      // Late resolution of old AI detect must NOT replace masks on Image B
      detectDef.resolve({
        title: "Stale AI Title",
        mode: "hide-all-guess-one",
        masks: [{ id: "m-stale", kind: "rect", x: 0.5, y: 0.5, w: 0.3, h: 0.3, groupId: null, order: 0 }],
        modelUsed: "vision-test",
        imageWidth: 1000,
        imageHeight: 800,
      });
      await flushMicrotasks();

      const stageSvg = container.findOne((el) => el.className.includes("io-stage-svg"))!;
      const stageImg = container.findOne((el) => el.className.includes("io-stage-image"))!;
      const urlB = stageImg.src;
      assert.equal(stageSvg.getAttribute("viewBox"), "0 0 2000 1200");

      // Now late initial Image A resolves -> MUST be discarded & released immediately
      initialImgDef.resolve({ imageId: existingNote.imageId, mime: "image/png", base64: PNG_BASE64 });
      await flushMicrotasks(10);

      assert.equal(stageSvg.getAttribute("viewBox"), "0 0 2000 1200", "Stale Image A must not overwrite viewBox");
      assert.equal(stageImg.src, urlB, "Stale Image A must not overwrite stage image URL");
      assert.equal(cache.pinnedCount, 0, "Discarded initial image must be released from ImageUrlCache");

      // Save -> payload must carry Image B (2000x1200) and original mask (not stale AI mask)
      const btnSave = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Mentés")!;
      btnSave.click();
      await flushMicrotasks(10);
      assert.ok(savedPayload);
      const payloadRec = savedPayload as Record<string, unknown>;
      const savedImg = payloadRec.image as { width: number; height: number };
      assert.equal(savedImg.width, 2000);
      assert.equal(savedImg.height, 1200);
      const savedMasks = payloadRec.masks as Array<{ id: string }>;
      assert.deepEqual(savedMasks.map((m) => m.id), ["m1"]);

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });

  it("discards slower overlapping loadFile(file1) and revokes its previewUrl without clobbering file2", async () => {
    const dom = installFakeDom({ manualImageLoad: true });
    try {
      const ac = new AbortController();
      const container = new FakeElement("div");

      const ctx = {
        signal: ac.signal,
        call: async () => {
          throw new Error("Unexpected RPC");
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
          mountButton: () => ({ update() {}, dispose() {} }),
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      openEditorSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        decks: [{ id: "d1", name: "Deck 1", newLimit: 20, createdAt: 1, updatedAt: 1 }],
        aiSettings: { visionModel: null, autoDetectOnPaste: false },
        onSaved: () => {},
      });

      const file1 = makeFakeGifFile("slow-1.gif");
      const file2 = makeFakeGifFile("fast-2.gif");

      dom.fakeWindow.dispatchEvent("paste", {
        target: container,
        preventDefault() {},
        clipboardData: { items: [{ kind: "file", type: "image/gif", getAsFile: () => file1 }] },
      });
      dom.fakeWindow.dispatchEvent("paste", {
        target: container,
        preventDefault() {},
        clipboardData: { items: [{ kind: "file", type: "image/gif", getAsFile: () => file2 }] },
      });
      assert.equal(dom.pendingImages.length, 2);

      // File 2 finishes first (1600x900)
      dom.pendingImages[1]!.resolve(1600, 900);
      await flushMicrotasks(10);

      const stageSvg = container.findOne((el) => el.className.includes("io-stage-svg"))!;
      const stageImg = container.findOne((el) => el.className.includes("io-stage-image"))!;
      const url2 = stageImg.src;
      assert.equal(stageSvg.getAttribute("viewBox"), "0 0 1600 900");
      assert.equal(dom.revokedUrls.has(url2), false);

      // File 1 finishes second (640x480) -> MUST be discarded & its previewUrl revoked
      const createdBefore = new Set(dom.createdUrls);
      dom.pendingImages[0]!.resolve(640, 480);
      await flushMicrotasks(10);

      const newlyCreated = [...dom.createdUrls].filter((u) => !createdBefore.has(u));
      assert.equal(newlyCreated.length, 1, "file1 previewUrl should be created then immediately revoked");
      assert.equal(dom.revokedUrls.has(newlyCreated[0]!), true, "stale file1 previewUrl must be revoked");
      assert.equal(dom.revokedUrls.has(url2), false, "active file2 previewUrl must stay alive");
      assert.equal(stageSvg.getAttribute("viewBox"), "0 0 1600 900");
      assert.equal(stageImg.src, url2);

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });
});

describe("IO-2: Explicit review lifecycle FSM, locked image loading, stale-ticket recovery & poll backoff", () => {
  it("locks reveal/rating/keyboard during loading-image, auto-reloads with inline notice on stale ticket, and backs off on dueTimer poll failures", async () => {
    const dom = installFakeDom();
    try {
      const note1 = makeSampleNote({ id: "n1", title: "Card 1", imageId: crypto.randomUUID() });
      const note2 = makeSampleNote({ id: "n2", title: "Card 2", imageId: crypto.randomUUID() });
      const note3 = makeSampleNote({ id: "n3", title: "Card 3", imageId: crypto.randomUUID() });
      const card1 = makeSampleCard(note1);
      const card2 = makeSampleCard(note2);
      const card3 = makeSampleCard(note3);

      const img2Def = deferred<{ imageId: string; mime: string; base64: string }>();
      let img2FailOnce = false;
      const rateCalls: Array<{ cardId: string; rating: number; requestId: string; ticketId: string }> = [];
      let nextCalls = 0;
      let rateAttempt = 0;

      const ac = new AbortController();
      const container = new FakeElement("div");

      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-image") {
            const id = String(payload?.imageId);
            if (id === note2.imageId) {
              if (img2FailOnce) {
                img2FailOnce = false;
                throw new Error("Image fetch boom");
              }
              return img2Def.promise;
            }
            return { imageId: id, mime: "image/png", base64: PNG_BASE64 };
          }
          if (op === "next-review") {
            nextCalls += 1;
            if (nextCalls === 1) {
              return {
                item: { ticketId: "t1", card: card1, note: note1, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 2, studyDay: "2026-05-15" },
                remainingDue: 2,
                nextDueAt: null,
              } satisfies NextReviewResult;
            }
            if (nextCalls === 2) {
              return {
                item: { ticketId: "t2", card: card2, note: note2, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 2, studyDay: "2026-05-15" },
                remainingDue: 2,
                nextDueAt: null,
              } satisfies NextReviewResult;
            }
            if (nextCalls === 3) {
              return {
                item: { ticketId: "t3", card: card3, note: note3, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 1, studyDay: "2026-05-15" },
                remainingDue: 1,
                nextDueAt: null,
              } satisfies NextReviewResult;
            }
            if (nextCalls === 4) {
              return { item: null, remainingDue: 0, nextDueAt: Date.now() + 5_000 } satisfies NextReviewResult;
            }
            if (nextCalls === 5) {
              throw new Error("Transient IPC timeout");
            }
            if (nextCalls === 6) {
              throw new Error("Transient IPC timeout 2");
            }
            return { item: null, remainingDue: 0, nextDueAt: null } satisfies NextReviewResult;
          }
          if (op === "rate-card") {
            rateCalls.push({
              cardId: String(payload?.cardId),
              rating: Number(payload?.rating),
              requestId: String(payload?.requestId),
              ticketId: String(payload?.ticketId),
            });
            rateAttempt += 1;
            if (rateAttempt === 1) {
              return { deduplicated: false, state: makeSnapshot({ revision: 2 }) };
            }
            if (rateAttempt === 2) {
              // Stale ticket error on card 2!
              throw new Error("Elavult ismétlési jegy (a kártya már értékelve lett).");
            }
            if (rateAttempt === 3) {
              // Transient non-stale error on card 3 -> should preserve ticket & requestId
              throw new Error("Temporary write error");
            }
            return { deduplicated: false, state: makeSnapshot({ revision: 3 }) };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      openReviewSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        mode: "fsrs",
        onStateChanged: () => {},
      });

      // Card 1 loads into front
      await flushMicrotasks(12);
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      dom.fakeWindow.dispatchEvent("keydown", { code: "Digit3", key: "3", target: container, preventDefault() {} });
      await flushMicrotasks(12);

      // Now Card 2 is in loading-image (img2Def is still pending)!
      const stageImg = container.findOne((el) => el.className.includes("io-stage-image"))!;
      assert.equal(stageImg.src, "", "Card 1 image must be cleared during Card 2 loading-image");
      const loadingBtn = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Kép betöltése"))!;
      assert.ok(loadingBtn && loadingBtn.disabled, "Interactions must be locked while loading image");

      // Pressing Space and '3' during loading-image must NOT reveal or submit rating for unseen Card 2
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      dom.fakeWindow.dispatchEvent("keydown", { code: "Digit3", key: "3", target: container, preventDefault() {} });
      await flushMicrotasks();
      assert.equal(rateCalls.length, 1, "Must NOT rate unseen Card 2 during loading-image");

      // Resolve Card 2 image -> now front!
      img2Def.resolve({ imageId: note2.imageId, mime: "image/png", base64: PNG_BASE64 });
      await flushMicrotasks(12);

      // Reveal & rate Card 2 -> hits stale-ticket error -> shows inline notice & auto-loads Card 3!
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      dom.fakeWindow.dispatchEvent("keydown", { code: "Digit3", key: "3", target: container, preventDefault() {} });
      await flushMicrotasks(16);

      const noticeEl = container.findOne((el) => el.className.includes("io-review-notice"))!;
      const errorEl = container.findOne((el) => el.className.includes("io-error"))!;
      const titleEl = container.findOne((el) => el.className.includes("io-surface-title"))!;
      assert.equal(noticeEl.hidden, false, "Stale-ticket recovery must show inline notice");
      assert.equal(noticeEl.textContent, STALE_TICKET_NOTICE);
      assert.equal(errorEl.textContent, "", "Stale-ticket recovery must clear error box");
      assert.equal(titleEl.textContent, "Card 3", "Stale-ticket recovery must automatically load Card 3");
      assert.equal(nextCalls, 3);

      // Reveal & rate Card 3 -> hits transient error -> keeps revealed state & reuses requestId on retry
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      dom.fakeWindow.dispatchEvent("keydown", { code: "Digit3", key: "3", target: container, preventDefault() {} });
      await flushMicrotasks(12);
      assert.equal(errorEl.textContent, "Temporary write error");
      assert.equal(rateCalls.length, 3);
      const firstCard3ReqId = rateCalls[2]!.requestId;

      // Retry rating Card 3 -> succeeds with SAME idempotent requestId, then loads empty screen with dueTimer
      dom.fakeWindow.dispatchEvent("keydown", { code: "Digit3", key: "3", target: container, preventDefault() {} });
      await flushMicrotasks(16);
      assert.equal(rateCalls.length, 4);
      assert.equal(rateCalls[3]!.requestId, firstCard3ReqId, "Transient error retry must reuse requestId");
      assert.equal(dom.timers.size, 1, "Empty screen must schedule dueTimer");

      // Fire dueTimer -> next-review #5 fails -> MUST reschedule dueTimer with 1000ms backoff!
      const t1 = [...dom.timers.values()][0]!;
      dom.timers.delete(t1.id);
      t1.fn();
      await flushMicrotasks(12);
      assert.equal(dom.timers.size, 1, "dueTimer must be rescheduled after transient poll failure");
      const t2 = [...dom.timers.values()][0]!;
      assert.equal(t2.delay, 1000, "1st poll failure backoff should be 1000ms");

      // Fire dueTimer again -> next-review #6 fails -> MUST back off to 2000ms!
      dom.timers.delete(t2.id);
      t2.fn();
      await flushMicrotasks(12);
      assert.equal(dom.timers.size, 1);
      const t3 = [...dom.timers.values()][0]!;
      assert.equal(t3.delay, 2000, "2nd poll failure backoff should be 2000ms");

      // Fire dueTimer again -> next-review #7 succeeds (empty, no nextDueAt) -> clears error cleanly
      dom.timers.delete(t3.id);
      t3.fn();
      await flushMicrotasks(12);
      assert.equal(errorEl.textContent, "");
      assert.equal(dom.timers.size, 0);

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });

  it("prevents Practice mode double-advance during loading-image and recovers from image load error via Retry", async () => {
    const dom = installFakeDom();
    try {
      const note1 = makeSampleNote({ id: "p1", title: "Practice 1", imageId: crypto.randomUUID() });
      const note2 = makeSampleNote({ id: "p2", title: "Practice 2", imageId: crypto.randomUUID() });
      const note3 = makeSampleNote({ id: "p3", title: "Practice 3", imageId: crypto.randomUUID() });

      const img2Def = deferred<{ imageId: string; mime: string; base64: string }>();
      let img2Attempts = 0;

      const ac = new AbortController();
      const container = new FakeElement("div");

      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-practice-queue") {
            return {
              items: [
                { card: makeSampleCard(note1), note: note1 },
                { card: makeSampleCard(note2), note: note2 },
                { card: makeSampleCard(note3), note: note3 },
              ],
            };
          }
          if (op === "get-image") {
            const id = String(payload?.imageId);
            if (id === note2.imageId) {
              img2Attempts += 1;
              if (img2Attempts === 1) return img2Def.promise;
              return { imageId: id, mime: "image/png", base64: PNG_BASE64 };
            }
            return { imageId: id, mime: "image/png", base64: PNG_BASE64 };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      openReviewSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        mode: "practice",
        onStateChanged: () => {},
      });

      await flushMicrotasks(12);
      // Reveal Card 1 and advance to Card 2
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      await flushMicrotasks(4);

      // Spam Space while Card 2 is in loading-image -> MUST NOT skip Card 2
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      const counterEl = container.findOne((el) => el.className.includes("io-review-counter"))!;
      assert.equal(counterEl.textContent, "2 / 3", "Double-advance during loading-image must not skip Card 2");

      // Fail Card 2 image load -> must enter error state with Retry button
      img2Def.reject(new Error("Image decode error"));
      await flushMicrotasks(12);
      const retryBtn = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Újrapróbálás")!;
      assert.ok(retryBtn, "Image error must render a Retry button");

      // Click Retry -> recovers Card 2 cleanly into front state
      retryBtn.click();
      await flushMicrotasks(12);
      const revealBtn = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Válasz felfedése"))!;
      assert.ok(revealBtn && !revealBtn.disabled, "Retry must recover into front state");
      assert.equal(counterEl.textContent, "2 / 3");

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });
});

describe("IO-3: tool-card.ts loadProposal() mutation epoch guard", () => {
  it("ignores stale pre-mutation loadProposal() resolving after commit, dismiss, or regenerate", async () => {
    const dom = installFakeDom();
    try {
      const baseProposal: OcclusionProposal = {
        id: "prop-1",
        chatId: "chat-1",
        status: "pending",
        sourceKind: "chat-inline",
        title: "Cell Diagram",
        mode: "hide-all-guess-one",
        imageId: crypto.randomUUID(),
        imageExt: "png",
        imageMime: "image/png",
        imageWidth: 800,
        imageHeight: 600,
        masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        modelUsed: "vision-test",
        createdAt: 1,
        updatedAt: 1,
      };
      const deck: OcclusionDeck = { id: "d1", name: "Bio", newLimit: 20, createdAt: 1, updatedAt: 1 };

      // Subtest 1: commit vs stale in-flight get-proposal
      {
        const ac = new AbortController();
        const container = new FakeElement("div");
        const notifListeners: Array<(ev: { pluginId?: string; topic: string }) => void> = [];
        let getCalls = 0;
        const staleGetDef = deferred<GetProposalResult>();

        const ctx = {
          manifest: { id: "image-occlusion" },
          signal: ac.signal,
          onNotification: (fn: (ev: { pluginId?: string; topic: string }) => void) => {
            notifListeners.push(fn);
            return () => {};
          },
          call: async (op: string) => {
            if (op === "get-image") return { imageId: baseProposal.imageId, mime: "image/png", base64: PNG_BASE64 };
            if (op === "get-proposal") {
              getCalls += 1;
              if (getCalls === 1) return { proposal: { ...baseProposal }, decks: [deck], defaultDeckId: deck.id };
              return staleGetDef.promise;
            }
            if (op === "commit-proposal") {
              const saved: OcclusionProposal = {
                ...baseProposal,
                status: "saved",
                savedNoteId: "n-saved",
                savedDeckId: deck.id,
              };
              return {
                noteId: "n-saved",
                deckId: deck.id,
                deckName: deck.name,
                proposal: saved,
                alreadySaved: false,
                state: makeSnapshot({ revision: 2, decks: [deck] }),
              };
            }
            throw new Error(`Unexpected op: ${op}`);
          },
        } as unknown as PluginFrontendContext;

        const cache = new ImageUrlCache(ctx, 10);
        const renderer = createProposalToolRenderer({
          ctx,
          imageCache: cache,
          openStudioWithIntent: () => {},
          onStateUpdated: () => {},
        });
        const unmount = renderer.mount(
          container as unknown as HTMLElement,
          {
            state: "output-available",
            output: { proposalId: baseProposal.id, title: baseProposal.title },
            signal: ac.signal,
          } as unknown as PluginToolRenderProps,
        );
        await flushMicrotasks(12);

        // Trigger a background loadProposal (gen=2) that stays in-flight
        notifListeners[0]!({ pluginId: "image-occlusion", topic: "changed" });
        assert.equal(getCalls, 2);

        // User clicks Save while get-proposal #2 is still in-flight
        const btnSave = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Mentés pakliba")!;
        btnSave.click();
        await flushMicrotasks(12);
        assert.ok(container.findOne((el) => el.textContent === "Mentve pakliba"));

        // Now stale get-proposal #2 resolves with "pending" -> MUST be ignored!
        staleGetDef.resolve({ proposal: { ...baseProposal, status: "pending" }, decks: [deck], defaultDeckId: deck.id });
        await flushMicrotasks(12);
        assert.ok(
          container.findOne((el) => el.textContent === "Mentve pakliba"),
          "Stale loadProposal must NOT revert saved proposal back to pending",
        );

        if (typeof unmount === "function") unmount();
        cache.disposeAll();
      }

      // Subtest 2: dismiss and regenerate vs stale in-flight get-proposal
      for (const action of ["dismiss", "regenerate"] as const) {
        const ac = new AbortController();
        const container = new FakeElement("div");
        const notifListeners: Array<(ev: { pluginId?: string; topic: string }) => void> = [];
        let getCalls = 0;
        const staleGetDef = deferred<GetProposalResult>();

        const ctx = {
          manifest: { id: "image-occlusion" },
          signal: ac.signal,
          onNotification: (fn: (ev: { pluginId?: string; topic: string }) => void) => {
            notifListeners.push(fn);
            return () => {};
          },
          call: async (op: string) => {
            if (op === "get-image") return { imageId: baseProposal.imageId, mime: "image/png", base64: PNG_BASE64 };
            if (op === "get-proposal") {
              getCalls += 1;
              if (getCalls === 1) return { proposal: { ...baseProposal }, decks: [deck], defaultDeckId: deck.id };
              return staleGetDef.promise;
            }
            if (op === "dismiss-proposal") {
              return { proposal: { ...baseProposal, status: "dismissed" as const } };
            }
            if (op === "regenerate-proposal") {
              return { proposal: { ...baseProposal, title: "Regenerated Title", status: "pending" as const } };
            }
            throw new Error(`Unexpected op: ${op}`);
          },
        } as unknown as PluginFrontendContext;

        const cache = new ImageUrlCache(ctx, 10);
        const renderer = createProposalToolRenderer({
          ctx,
          imageCache: cache,
          openStudioWithIntent: () => {},
          onStateUpdated: () => {},
        });
        const unmount = renderer.mount(
          container as unknown as HTMLElement,
          {
            state: "output-available",
            output: { proposalId: baseProposal.id, title: baseProposal.title },
            signal: ac.signal,
          } as unknown as PluginToolRenderProps,
        );
        await flushMicrotasks(12);

        notifListeners[0]!({ pluginId: "image-occlusion", topic: "changed" });
        const label = action === "dismiss" ? "Elvetés" : "Újragenerálás";
        const btn = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === label)!;
        btn.click();
        await flushMicrotasks(12);

        staleGetDef.resolve({
          proposal: { ...baseProposal, title: "Old Pending Title", status: "pending" },
          decks: [deck],
          defaultDeckId: deck.id,
        });
        await flushMicrotasks(12);

        if (action === "dismiss") {
          assert.ok(
            container.findOne((el) => el.textContent === "Elvetve"),
            "Stale loadProposal must NOT revert dismissed proposal back to pending",
          );
        } else {
          assert.ok(
            container.findOne((el) => el.textContent === "Regenerated Title"),
            "Stale loadProposal must NOT overwrite regenerated proposal",
          );
        }

        if (typeof unmount === "function") unmount();
        cache.disposeAll();
      }
    } finally {
      dom.restore();
    }
  });
});

describe("IO-4: cancelDrag() cancels active dragOp on mutations, mode/tool switches, and Escape", () => {
  it("prevents active dragOp from overwriting masks after AI detect, Delete, Undo/Redo, Group/Ungroup, Escape, or mode switch", async () => {
    const dom = installFakeDom();
    try {
      const ac = new AbortController();
      const container = new FakeElement("div");
      const existingNote = makeSampleNote({
        masks: [
          { id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 },
          { id: "m2", kind: "rect", x: 0.5, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 1 },
        ],
      });

      const detectDef = deferred<{
        title: string;
        mode: "hide-all-guess-one";
        masks: Array<{
          id: string;
          kind: "rect";
          x: number;
          y: number;
          w: number;
          h: number;
          groupId: null;
          order: number;
        }>;
        modelUsed: string;
        imageWidth: number;
        imageHeight: number;
      }>();
      let aiClick: (() => void) | null = null;
      let lastSavedMasks: Array<{ id: string; x?: number }> = [];

      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-image") return { imageId: existingNote.imageId, mime: "image/png", base64: PNG_BASE64 };
          if (op === "detect-masks") return detectDef.promise;
          if (op === "cancel-detect") return { cancelled: true };
          if (op === "save-note") {
            lastSavedMasks = (payload?.masks as Array<{ id: string; x?: number }>) ?? [];
            return { noteId: existingNote.id, state: makeSnapshot({ revision: 2 }) };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
          mountButton: (_slot: HTMLElement, props: { onClick?: () => void }) => {
            aiClick = props.onClick ?? null;
            return { update() {}, dispose() {} };
          },
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      openEditorSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        decks: [{ id: "d1", name: "Deck 1", newLimit: 20, createdAt: 1, updatedAt: 1 }],
        existingNote,
        aiSettings: { visionModel: null, autoDetectOnPaste: false },
        onSaved: () => {},
      });
      await flushMicrotasks(12);

      const svg = container.findOne((el) => el.className.includes("io-stage-svg"))!;
      const maskLayer = container.findOne((el) => el.className.includes("io-mask-layer"))!;

      // 1. Start AI detect, then start dragging m1 (center = 0.2, 0.2 -> clientX=200, clientY=200)
      aiClick!();
      svg.dispatchEvent("pointerdown", { button: 0, clientX: 200, clientY: 200, pointerId: 1 });
      svg.dispatchEvent("pointermove", { clientX: 220, clientY: 220, pointerId: 1 });

      // AI detect resolves mid-drag with new mask m-ai-1
      detectDef.resolve({
        title: existingNote.title,
        mode: "hide-all-guess-one",
        masks: [{ id: "m-ai-1", kind: "rect", x: 0.7, y: 0.7, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        modelUsed: "vision-test",
        imageWidth: 1000,
        imageHeight: 800,
      });
      await flushMicrotasks(12);

      // Subsequent 1px pointermove MUST NOT restore pre-AI originMasks!
      svg.dispatchEvent("pointermove", { clientX: 221, clientY: 221, pointerId: 1 });
      const idsAfterAiMove = maskLayer.children.map((g) => g.getAttribute("data-mask-id"));
      assert.equal(idsAfterAiMove.length, 1, "pointermove after AI detect must not resurrect old masks");
      assert.ok(
        idsAfterAiMove[0] && idsAfterAiMove[0] !== "m1" && idsAfterAiMove[0] !== "m2",
        "mask must remain the AI-detected mask",
      );
      const aiMaskId = idsAfterAiMove[0]!;

      // 2. Start dragging m-ai-1 (center 0.8, 0.8 -> 800, 800), press Delete -> pointermove must NOT resurrect it!
      svg.dispatchEvent("pointerdown", { button: 0, clientX: 800, clientY: 800, pointerId: 2 });
      svg.dispatchEvent("pointermove", { clientX: 810, clientY: 810, pointerId: 2 });
      container.dispatchEvent("keydown", { key: "Delete", target: container });
      assert.equal(maskLayer.children.length, 0);
      svg.dispatchEvent("pointermove", { clientX: 820, clientY: 820, pointerId: 2 });
      assert.equal(maskLayer.children.length, 0, "pointermove after Delete must not resurrect deleted mask");

      // 3. Undo brings m-ai-1 back; drag it, press Escape -> pointermove must NOT keep dragging it
      container.dispatchEvent("keydown", { key: "z", ctrlKey: true, target: container });
      assert.equal(maskLayer.children.length, 1);
      svg.dispatchEvent("pointerdown", { button: 0, clientX: 810, clientY: 810, pointerId: 3 });
      svg.dispatchEvent("pointermove", { clientX: 830, clientY: 830, pointerId: 3 });
      const rectBeforeEsc = maskLayer.findOne((el) => el.tagName === "RECT")!.getAttribute("x");
      container.dispatchEvent("keydown", { key: "Escape", target: container });
      svg.dispatchEvent("pointermove", { clientX: 900, clientY: 900, pointerId: 3 });
      const rectAfterEsc = maskLayer.findOne((el) => el.tagName === "RECT")!.getAttribute("x");
      assert.equal(rectAfterEsc, rectBeforeEsc, "pointermove after Escape must not continue dragging");

      // 4. Drag m-ai-1, then switch to recognition mode -> pointermove must be a no-op
      svg.dispatchEvent("pointerdown", { button: 0, clientX: 830, clientY: 830, pointerId: 4 });
      const btnRec = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Felismerés"))!;
      btnRec.click();
      assert.equal(maskLayer.children.length, 0);
      svg.dispatchEvent("pointermove", { clientX: 500, clientY: 500, pointerId: 4 });
      assert.equal(maskLayer.children.length, 0, "pointermove in recognition mode must be a no-op");

      // Switch back to occlusion, save and verify mask wasn't corrupted
      const btnOcc = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Kitakarás"))!;
      btnOcc.click();
      const btnSave = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Mentés")!;
      btnSave.click();
      await flushMicrotasks(10);
      assert.equal(lastSavedMasks.length, 1);
      assert.equal(lastSavedMasks[0]!.id, aiMaskId);

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });
});

describe("IO-5: Idempotent retries in batch import, PDF import, and zero-deck editor save", () => {
  it("deduplicates committed chunks on batch image import retry and resets runtimeErrors per run", async () => {
    const dom = installFakeDom();
    const dir = mkTmpDir();
    try {
      const svc = createBackendService(dir, { clock: () => Date.UTC(2026, 4, 15, 10, 0, 0) });
      const ac = new AbortController();
      const container = new FakeElement("div");
      let importCalls = 0;
      let importedSummary = "";

      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: unknown) => {
          if (op === "cards.importBatch") {
            importCalls += 1;
            if (importCalls === 2) {
              throw new Error("Simulated Chunk 2 transient failure");
            }
            return svc.importBatch(payload);
          }
          if (op === "get-state") return svc.getState();
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openDialog: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
        },
      } as unknown as PluginFrontendContext;

      // 12 valid GIF files + 1 invalid SVG file (triggers runtimeError on prepareImageForUpload)
      // -> 2 chunks (10 + 2) with empty initial decks (creates new deck on Chunk 0)
      const badSvg = new Blob([Buffer.from("<svg></svg>")], { type: "image/svg+xml" });
      Object.defineProperty(badSvg, "name", { value: "bad.svg" });
      const files = [
        ...Array.from({ length: 12 }, (_, i) => makeFakeGifFile(`slide-${i + 1}.gif`)),
        badSvg as unknown as File,
      ];
      openBatchImageImportDialog({
        ctx,
        parentSignal: ac.signal,
        decks: [],
        files,
        validationErrors: [{ fileName: "bad.txt", reason: "Unsupported" }],
        onImported: (_state, summary) => {
          importedSummary = summary;
        },
      });

      const btnImport = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Importálás"))!;
      // Attempt 1: Chunk 0 commits 10 notes + creates deck, Chunk 1 fails
      btnImport.click();
      await flushMicrotasks(80);
      const afterFail = await svc.getState();
      assert.equal(afterFail.decks.length, 1);
      assert.equal(afterFail.notes.length, 10);
      const errListAfter1 = container.findAll((el) => el.tagName === "LI");
      assert.equal(errListAfter1.length, 2, "Should list initial validation error + bad.svg runtime error");

      // Attempt 2: Retry -> Chunk 0 is deduplicated by externalKey + persisted deckId, Chunk 1 commits remaining 2
      btnImport.click();
      await flushMicrotasks(80);

      const finalState = await svc.getState();
      assert.equal(finalState.decks.length, 1, "Retry must reuse created deck (0 duplicate decks)");
      assert.equal(finalState.notes.length, 12, "Retry must not duplicate Chunk 0 notes");
      assert.equal(finalState.cards.length, 12);
      assert.ok(
        importedSummary.includes("2 kártya létrehozva") &&
          importedSummary.includes("10 kihagyva") &&
          importedSummary.includes("(2 hibás fájl)"),
        `Expected reset runtimeErrors (2 hibás fájl, not 3), got: ${importedSummary}`,
      );

      ac.abort();
    } finally {
      dom.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates committed chunks on multi-page PDF import retry and resets runtimeErrors per run", async () => {
    const dom = installFakeDom();
    const dir = mkTmpDir();
    try {
      const svc = createBackendService(dir, { clock: () => Date.UTC(2026, 4, 15, 10, 0, 0) });
      const ac = new AbortController();
      const container = new FakeElement("div");
      let importCalls = 0;
      let renderAttempt = 0;

      const ctx = {
        signal: ac.signal,
        documents: {
          pdfInfo: async () => ({ pageCount: 12, title: "Anatomy Atlas", maxRenderPixels: 4_000_000, maxBytes: 10_000_000 }),
          renderPdfPage: async (_file: Blob, opts: { page: number }) => {
            renderAttempt += 1;
            return {
              page: opts.page,
              pageCount: 12,
              width: 1,
              height: 1,
              mimeType: "image/png" as const,
              dataBase64: PNG_BASE64,
            };
          },
        },
        call: async (op: string, payload?: unknown) => {
          if (op === "cards.importBatch") {
            importCalls += 1;
            if (importCalls === 2) throw new Error("Simulated PDF Chunk 2 failure");
            return svc.importBatch(payload);
          }
          if (op === "get-state") return svc.getState();
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openDialog: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
        },
      } as unknown as PluginFrontendContext;

      const pdfBlob = new Blob([Buffer.from("%PDF-1.4")], { type: "application/pdf" });
      Object.defineProperty(pdfBlob, "name", { value: "atlas.pdf" });

      openPdfImportDialog({
        ctx,
        parentSignal: ac.signal,
        decks: [],
        file: pdfBlob as unknown as File,
        onImported: () => {},
      });
      await flushMicrotasks(12);

      const rangeInput = container.findOne((el) => el.tagName === "INPUT" && el.type === "text")!;
      rangeInput.value = "1-12";
      const btnImport = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Oldalak importálása")!;

      // Attempt 1: Chunk 0 succeeds (10 pages), Chunk 1 fails
      btnImport.click();
      await flushMicrotasks(120);
      assert.equal((await svc.getState()).notes.length, 10);

      // Attempt 2: Retry -> Chunk 0 skipped via deterministic externalKey, Chunk 1 creates pages 11-12
      btnImport.click();
      await flushMicrotasks(120);
      const finalState = await svc.getState();
      assert.equal(finalState.decks.length, 1, "PDF retry must reuse created deck");
      assert.equal(finalState.notes.length, 12, "PDF retry must not duplicate Chunk 0 pages");
      assert.ok(renderAttempt >= 24);

      ac.abort();
    } finally {
      dom.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists newly created deckId in zero-deck openEditorSurface so Save retry does not create duplicate decks", async () => {
    const dom = installFakeDom();
    try {
      const ac = new AbortController();
      const container = new FakeElement("div");
      let createDeckCalls = 0;
      let saveNoteCalls = 0;
      const savedDeckIds: string[] = [];

      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "create-deck") {
            createDeckCalls += 1;
            const deck: OcclusionDeck = {
              id: `deck-created-${createDeckCalls}`,
              name: String(payload?.name ?? "Általános"),
              newLimit: 20,
              createdAt: 1,
              updatedAt: 1,
            };
            return makeSnapshot({ revision: 2, decks: [deck] });
          }
          if (op === "save-note") {
            saveNoteCalls += 1;
            savedDeckIds.push(String(payload?.deckId));
            if (saveNoteCalls === 1) {
              throw new Error("Simulated save-note transient failure");
            }
            return { noteId: "n-ok", state: makeSnapshot({ revision: 3 }) };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const unmount = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: unmount };
          },
          mountButton: () => ({ update() {}, dispose() {} }),
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      const initialFile = makeFakeGifFile("zero-deck.gif");
      openEditorSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        decks: [],
        initialFile,
        aiSettings: { visionModel: null, autoDetectOnPaste: false },
        onSaved: () => {},
      });
      await flushMicrotasks(20);

      // Switch to recognition mode and fill note so save validation passes
      const btnRec = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes("Felismerés"))!;
      btnRec.click();
      const noteArea = container.findOne((el) => el.tagName === "TEXTAREA" && el.placeholder.includes("Általános jegyzet"))!;
      noteArea.value = "Key features";
      noteArea.dispatchEvent("input");

      const btnSave = container.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Mentés")!;
      // Attempt 1: create-deck succeeds, save-note fails
      btnSave.click();
      await flushMicrotasks(12);
      assert.equal(createDeckCalls, 1);
      assert.equal(saveNoteCalls, 1);

      // Attempt 2: Retry -> MUST reuse deck-created-1 without calling create-deck again!
      btnSave.click();
      await flushMicrotasks(12);
      assert.equal(createDeckCalls, 1, "Save retry must NOT create a duplicate deck");
      assert.equal(saveNoteCalls, 2);
      assert.deepEqual(savedDeckIds, ["deck-created-1", "deck-created-1"]);

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });
});

describe("IO-6 & IO-7: main.ts snapshotDirty, surfaceOpenGen & monotonic settings revisions", () => {
  it("IO-6: defers pendingStudioIntent until fresh refresh() completes when snapshotDirty and fences slow openEditProposal with surfaceOpenGen", async () => {
    const dom = installFakeDom();
    try {
      const ac = new AbortController();
      const note1 = makeSampleNote({ id: "n1", title: "Old Note" });
      const note2 = makeSampleNote({ id: "n2", title: "Brand New Note" });
      const snap1 = makeSnapshot({ revision: 1, notes: [note1], cards: [makeSampleCard(note1)] });
      const snap2 = makeSnapshot({
        revision: 2,
        notes: [note1, note2],
        cards: [makeSampleCard(note1), makeSampleCard(note2)],
        stats: {
          byDeck: {
            d1: {
              deckId: "d1",
              totalNotes: 2,
              totalCards: 2,
              dueCount: 2,
              newAvailable: 20,
              learningCount: 0,
              reviewCount: 0,
              relearningCount: 0,
              nextDueAt: null,
            },
          },
          totalDue: 2,
          totalCards: 2,
          totalNotes: 2,
          reviewedToday: 0,
          streakDays: 0,
          stateCounts: { new: 2, learning: 0, review: 0, relearning: 0 },
          nextDueAt: null,
        },
      });

      let mountStudioFn: ((el: HTMLElement, sig: AbortSignal) => () => void) | null = null;
      let toolRenderer: PluginToolRenderer | null = null;
      const notifListeners: Array<(ev: { pluginId?: string; topic: string }) => void> = [];
      let getStateCalls = 0;
      const secondGetStateDef = deferred<StateSnapshot>();
      const slowProposalDef = deferred<GetProposalResult>();
      const openedSurfaces: Array<{ title: string; disposed: boolean }> = [];

      const ctx = {
        manifest: { id: "image-occlusion" },
        signal: ac.signal,
        registerView: (v: { id: string; mount: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
          if (v.id === "studio") mountStudioFn = v.mount;
          return () => {};
        },
        registerAction: () => () => {},
        placeAction: () => () => {},
        registerSettings: () => () => {},
        registerToolRenderer: (r: PluginToolRenderer) => {
          toolRenderer = r;
          return () => {};
        },
        onNotification: (fn: (ev: { pluginId?: string; topic: string }) => void) => {
          notifListeners.push(fn);
          return () => {};
        },
        onResync: () => () => {},
        cleanup: () => {},
        app: {
          openView: () => {},
          openSettings: () => {},
        },
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-state") {
            getStateCalls += 1;
            if (getStateCalls === 1) return snap1;
            return secondGetStateDef.promise;
          }
          if (op === "get-proposal") {
            if (payload?.proposalId === "p-saved") {
              return {
                proposal: {
                  id: "p-saved",
                  chatId: "c1",
                  status: "saved",
                  savedNoteId: "n2",
                  savedDeckId: "d1",
                  sourceKind: "chat-inline",
                  title: "Saved Prop",
                  mode: "hide-all-guess-one",
                  imageId: note2.imageId,
                  imageExt: "png",
                  imageMime: "image/png",
                  imageWidth: 1000,
                  imageHeight: 800,
                  masks: note2.masks,
                  modelUsed: "vision",
                  createdAt: 1,
                  updatedAt: 1,
                },
                decks: snap2.decks,
                defaultDeckId: "d1",
              };
            }
            return slowProposalDef.promise;
          }
          if (op === "get-image") return { imageId: String(payload?.imageId), mime: "image/png", base64: PNG_BASE64 };
          if (op === "next-review") return { item: null, remainingDue: 0, nextDueAt: null };
          if (op === "get-practice-queue") return { items: [] };
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          mountButton: (slot: HTMLElement, props: { label: string; onClick?: () => void }) => {
            const btn = new FakeElement("button");
            btn.textContent = props.label;
            btn.addEventListener("click", () => {
              void props.onClick?.();
            });
            (slot as unknown as FakeElement).append(btn);
            return {
              update(next: { label?: string; disabled?: boolean }) {
                if (next.label !== undefined) btn.textContent = next.label;
                if (next.disabled !== undefined) btn.disabled = next.disabled;
              },
              dispose() {
                btn.remove();
              },
            };
          },
          openSurface: (props: { title: string; content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            const entry = { title: props.title, disposed: false };
            openedSurfaces.push(entry);
            const surfContainer = new FakeElement("div");
            const surfAc = new AbortController();
            const unmount = props.content(surfContainer as unknown as HTMLElement, surfAc.signal);
            return {
              update() {},
              dispose() {
                entry.disposed = true;
                surfAc.abort();
                unmount();
              },
            };
          },
          openDialog: () => ({ update() {}, dispose() {} }),
          mountSettingsRows: () => ({ update() {}, dispose() {} }),
        },
      } as unknown as PluginFrontendContext;

      const disposePlugin = activateFrontend(ctx);

      // 1. Mount Studio once so snapshot = snap1, then unmount (observers.size === 0)
      const studioAc1 = new AbortController();
      const studioEl1 = new FakeElement("div");
      const unmount1 = mountStudioFn!(studioEl1 as unknown as HTMLElement, studioAc1.signal);
      await flushMicrotasks(12);
      studioAc1.abort();
      unmount1();

      // 2. Notification arrives while observers.size === 0 -> marks snapshotDirty = true
      for (const fn of notifListeners) fn({ pluginId: "image-occlusion", topic: "changed" });
      assert.equal(getStateCalls, 1, "Refresh must not run with 0 observers");

      // 3. Mount tool card for saved proposal pointing at note n2, click "Megnyitás szerkesztőben"
      const tcAc = new AbortController();
      const tcEl = new FakeElement("div");
      const unmountTc = toolRenderer!.mount(
        tcEl as unknown as HTMLElement,
        {
          state: "output-available",
          output: { proposalId: "p-saved", title: "Saved Prop" },
          signal: tcAc.signal,
        } as unknown as PluginToolRenderProps,
      );
      await flushMicrotasks(12);
      const btnOpenInEditor = tcEl.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Megnyitás szerkesztőben")!;
      btnOpenInEditor.click();

      // 4. Studio remounts: observe() delivers stale snap1 synchronously, get-state #2 still pending
      const studioAc2 = new AbortController();
      const studioEl2 = new FakeElement("div");
      const unmount2 = mountStudioFn!(studioEl2 as unknown as HTMLElement, studioAc2.signal);
      await flushMicrotasks(6);

      const errorEl = studioEl2.findOne((el) => el.className.includes("io-error"))!;
      assert.equal(errorEl.textContent, "", "Must NOT fail with 'note not found' against stale snapshot");
      assert.equal(openedSurfaces.length, 0, "Intent must wait for fresh refresh() to finish");

      // 5. Resolve fresh get-state #2 (snap2 containing n2) -> intent consumed and opens editor for n2!
      secondGetStateDef.resolve(snap2);
      await flushMicrotasks(12);
      assert.equal(openedSurfaces.length, 1);
      assert.equal(openedSurfaces[0]!.title, "Szerkesztés: Brand New Note");

      // 6. Test surfaceOpenGen: trigger slow openEditProposal("p-slow"), then user clicks "Gyakorlás"
      const tcAc2 = new AbortController();
      const tcEl2 = new FakeElement("div");
      // First load pending proposal via a separate tool card or trigger edit-proposal directly:
      // Use a pending proposal tool card with "Szerkesztés stúdióban"
      const pendingProp: OcclusionProposal = {
        id: "p-slow",
        chatId: "c1",
        status: "pending",
        sourceKind: "chat-inline",
        title: "Slow Proposal",
        mode: "hide-all-guess-one",
        imageId: note1.imageId,
        imageExt: "png",
        imageMime: "image/png",
        imageWidth: 1000,
        imageHeight: 800,
        masks: note1.masks,
        modelUsed: "vision",
        createdAt: 1,
        updatedAt: 1,
      };
      // Temporarily have get-proposal return pendingProp once for tool-card mount, then defer for Studio openEditProposal
      let slowPropCalls = 0;
      const origCall = ctx.call;
      (ctx as unknown as { call: (op: string, payload?: Record<string, unknown>) => Promise<unknown> }).call = async (
        op: string,
        payload?: Record<string, unknown>,
      ) => {
        if (op === "get-proposal" && payload?.proposalId === "p-slow") {
          slowPropCalls += 1;
          if (slowPropCalls === 1) return { proposal: pendingProp, decks: snap2.decks, defaultDeckId: "d1" };
          return slowProposalDef.promise;
        }
        return origCall(op, payload);
      };

      const unmountTc2 = toolRenderer!.mount(
        tcEl2 as unknown as HTMLElement,
        {
          state: "output-available",
          output: { proposalId: "p-slow", title: "Slow Proposal" },
          signal: tcAc2.signal,
        } as unknown as PluginToolRenderProps,
      );
      await flushMicrotasks(12);
      const btnStudioEdit = tcEl2.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Szerkesztés stúdióban")!;
      btnStudioEdit.click();
      await flushMicrotasks(4);

      // While openEditProposal("p-slow") is awaiting slowProposalDef, user clicks "Gyakorlás"
      const btnPractice = studioEl2.findOne((el) => el.tagName === "BUTTON" && el.textContent === "Gyakorlás")!;
      btnPractice.click();
      await flushMicrotasks(6);
      assert.equal(openedSurfaces.length, 2);
      const practiceSurface = openedSurfaces[1]!;
      assert.equal(practiceSurface.disposed, false);

      // Now slowProposalDef resolves -> MUST NOT dispose practiceSurface or open another surface!
      slowProposalDef.resolve({ proposal: pendingProp, decks: snap2.decks, defaultDeckId: "d1" });
      await flushMicrotasks(12);
      assert.equal(practiceSurface.disposed, false, "Stale openEditProposal must NOT dispose newer activeSurface");
      assert.equal(openedSurfaces.length, 2, "Stale openEditProposal must NOT open a new surface");

      if (typeof unmountTc === "function") unmountTc();
      if (typeof unmountTc2 === "function") unmountTc2();
      studioAc2.abort();
      unmount2();
      disposePlugin();
    } finally {
      dom.restore();
    }
  });

  it("IO-7: mountSettings savePatch respects publish() monotonic revision guard and ignores out-of-order older revisions", async () => {
    const dom = installFakeDom();
    try {
      const ac = new AbortController();
      let mountSettingsFn: ((el: HTMLElement, sig: AbortSignal) => () => void) | null = null;
      let latestRows: PluginSettingsRow[] = [];

      const rev1 = makeSnapshot({ revision: 1, settings: { retention: 0.87, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 } });
      const rev2 = makeSnapshot({ revision: 2, settings: { retention: 0.82, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 } });
      const rev3 = makeSnapshot({ revision: 3, settings: { retention: 0.94, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 } });

      const saveSlowDef = deferred<StateSnapshot>();
      const saveFastDef = deferred<StateSnapshot>();
      let saveCalls = 0;

      const ctx = {
        manifest: { id: "image-occlusion" },
        signal: ac.signal,
        registerView: () => () => {},
        registerAction: () => () => {},
        placeAction: () => () => {},
        registerSettings: (fn: (el: HTMLElement, sig: AbortSignal) => () => void) => {
          mountSettingsFn = fn;
          return () => {};
        },
        registerToolRenderer: () => () => {},
        onNotification: () => () => {},
        onResync: () => () => {},
        cleanup: () => {},
        app: { openView: () => {}, openSettings: () => {} },
        call: async (op: string) => {
          if (op === "get-state") return rev1;
          if (op === "list-vision-models") return { models: [], activeDefault: null, aiSettings: rev1.aiSettings };
          if (op === "save-settings") {
            saveCalls += 1;
            return saveCalls === 1 ? saveSlowDef.promise : saveFastDef.promise;
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          mountSettingsRows: (_el: HTMLElement, props: { rows: PluginSettingsRow[] }) => {
            latestRows = props.rows;
            return {
              update(next: { rows: PluginSettingsRow[] }) {
                latestRows = next.rows;
              },
              dispose() {},
            };
          },
          mountButton: () => ({ update() {}, dispose() {} }),
          openSurface: () => ({ update() {}, dispose() {} }),
          openDialog: () => ({ update() {}, dispose() {} }),
        },
      } as unknown as PluginFrontendContext;

      const disposePlugin = activateFrontend(ctx);
      const settingsAc = new AbortController();
      const settingsEl = new FakeElement("div");
      const unmountSettings = mountSettingsFn!(settingsEl as unknown as HTMLElement, settingsAc.signal);
      await flushMicrotasks(12);

      const getRetentionRow = () => latestRows.find((r) => r.key === "retention") as { value: number; onChange: (v: number) => Promise<void> };
      assert.equal(getRetentionRow().value, 87);

      // Fire overlapping patches: slow rev2 (82%), fast rev3 (94%)
      const pSlow = getRetentionRow().onChange(82);
      const pFast = getRetentionRow().onChange(94);

      saveFastDef.resolve(rev3);
      await pFast;
      assert.equal(getRetentionRow().value, 94);

      // Older rev2 resolves AFTER rev3 -> MUST NOT overwrite rows back to 82!
      saveSlowDef.resolve(rev2);
      await pSlow;
      assert.equal(getRetentionRow().value, 94, "Stale older save-settings revision must not overwrite newer settings UI");

      settingsAc.abort();
      unmountSettings();
      disposePlugin();
    } finally {
      dom.restore();
    }
  });
});

describe("IO-8: backend.ts saveNote preserves prevNote imageWidth/imageHeight inside store.change()", () => {
  it("keeps concurrent replacement image dimensions when a queued metadata-only saveNote commits afterwards", async () => {
    const dir = mkTmpDir();
    try {
      const svc = createBackendService(dir, { clock: () => Date.UTC(2026, 4, 15, 10, 0, 0) });
      const deckState = await svc.createDeck({ name: "Concurrent Deck" });
      const deckId = deckState.decks[0]!.id;

      const created = await svc.saveNote({
        deckId,
        title: "Original Title",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        image: { base64: PNG_BASE64, width: 400, height: 300 },
      });
      const noteId = created.noteId;
      const origImageId = created.state.notes[0]!.imageId;

      // Launch concurrently BEFORE Call 1's store.change() finishes:
      // Call 1 replaces image with 1200x800; Call 2 reads pre-transaction existingNote (400x300) and edits only title!
      const pReplace = svc.saveNote({
        id: noteId,
        deckId,
        title: "With New Image",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        image: { base64: PNG_BASE64, width: 1200, height: 800 },
      });
      const pTitleOnly = svc.saveNote({
        id: noteId,
        deckId,
        title: "Renamed Title",
        mode: "hide-all-guess-one",
        masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
      });

      const [resReplace, resTitle] = await Promise.all([pReplace, pTitleOnly]);
      const replacedImageId = resReplace.state.notes[0]!.imageId;
      assert.notEqual(replacedImageId, origImageId);

      const finalNote = resTitle.state.notes.find((n) => n.id === noteId)!;
      assert.equal(finalNote.title, "Renamed Title");
      assert.equal(finalNote.imageId, replacedImageId, "Must keep replacement imageId");
      assert.equal(finalNote.imageWidth, 1200, "Must preserve prevNote.imageWidth (1200), not stale 400");
      assert.equal(finalNote.imageHeight, 800, "Must preserve prevNote.imageHeight (800), not stale 300");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1: Review callout renders LaTeX/Markdown via ctx.ui.mountMarkdown and disposes handles on card change/unmount/abort", () => {
  it("mounts markdown for recognition fields/notes and occlusion mask/shared notes, leaves plain text untouched, and disposes handles cleanly", async () => {
    const dom = installFakeDom();
    try {
      const ac = new AbortController();
      const container = new FakeElement("div");

      const activeHandles = new Set<number>();
      let nextHandleId = 1;
      const mountedTexts: string[] = [];

      const recNote: OcclusionNote = makeSampleNote({
        id: "n-rec-md",
        title: "Szövettan",
        imageId: crypto.randomUUID(),
        cardMode: "recognition",
        masks: [],
        recognitionFields: [
          { label: "Képlet", value: "$E = h\\nu$" },
          { label: "Egyszerű", value: "Sima szöveg" },
        ],
        note: "Kiemelt **megjegyzés**",
      });
      const recCard: OcclusionCard = {
        ...makeSampleCard(recNote),
        id: "c-rec-md",
        targetKey: "recognition",
      };

      const occNote: OcclusionNote = makeSampleNote({
        id: "n-occ-md",
        title: "Ábra",
        imageId: crypto.randomUUID(),
        cardMode: "occlusion",
        masks: [
          {
            id: "m1",
            kind: "rect",
            x: 0.1,
            y: 0.1,
            w: 0.2,
            h: 0.2,
            groupId: null,
            order: 0,
            label: "Struktúra",
            note: "Maszk képlet: $\\nabla f = 0$",
          },
        ],
        note: "Közös `kód` jegyzet",
      });
      const occCard: OcclusionCard = {
        ...makeSampleCard(occNote),
        id: "c-occ-md",
        targetKey: "mask:m1",
      };

      let nextCount = 0;
      const unmountRef: { fn?: () => void } = {};
      const ctx = {
        signal: ac.signal,
        call: async (op: string, payload?: Record<string, unknown>) => {
          if (op === "get-image") {
            return { imageId: String(payload?.imageId ?? "img"), mime: "image/png", base64: PNG_BASE64 };
          }
          if (op === "next-review") {
            nextCount += 1;
            if (nextCount === 1) {
              return {
                item: { ticketId: "t1", card: recCard, note: recNote, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 2, studyDay: "2026-05-15" },
                remainingDue: 2,
                nextDueAt: null,
              } satisfies NextReviewResult;
            }
            if (nextCount === 2) {
              return {
                item: { ticketId: "t2", card: occCard, note: occNote, intervals: { 1: 60_000, 2: 300_000, 3: 600_000, 4: 86_400_000 }, remainingDue: 1, studyDay: "2026-05-15" },
                remainingDue: 1,
                nextDueAt: null,
              } satisfies NextReviewResult;
            }
            return { item: null, remainingDue: 0, nextDueAt: null } satisfies NextReviewResult;
          }
          if (op === "rate-card") {
            return {
              deduplicated: false,
              state: makeSnapshot({ revision: nextCount + 1 }),
            };
          }
          throw new Error(`Unexpected op: ${op}`);
        },
        ui: {
          openSurface: (props: { content: (el: HTMLElement, sig: AbortSignal) => () => void }) => {
            unmountRef.fn = props.content(container as unknown as HTMLElement, ac.signal);
            return { update() {}, dispose: () => unmountRef.fn?.() };
          },
          mountMarkdown: (host: HTMLElement, props: { text: string }) => {
            const id = nextHandleId++;
            activeHandles.add(id);
            mountedTexts.push(props.text);
            const w = new FakeElement("div");
            w.setAttribute("data-plugin-ui-widget", "markdown");
            w.textContent = props.text;
            (host as unknown as FakeElement).append(w);
            return {
              update() {},
              dispose() {
                activeHandles.delete(id);
              },
            };
          },
        },
      } as unknown as PluginFrontendContext;

      const cache = new ImageUrlCache(ctx, 10);
      openReviewSurface({
        ctx,
        parentSignal: ac.signal,
        imageCache: cache,
        mode: "fsrs",
        onStateChanged: () => {},
      });

      // Card 1 (recognition): before reveal -> 0 markdown mounts
      await flushMicrotasks(12);
      assert.equal(mountedTexts.length, 0);
      assert.equal(activeHandles.size, 0);

      // Reveal card 1 -> mounts markdown for "$E = h\\nu$" and "Kiemelt **megjegyzés**", plain text for "Sima szöveg"
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      await flushMicrotasks(6);
      assert.deepEqual(mountedTexts, ["$E = h\\nu$", "Kiemelt **megjegyzés**"]);
      assert.equal(activeHandles.size, 2);

      // Rate card 1 -> transitions to card 2 (occlusion, front) -> card 1 handles MUST be disposed!
      dom.fakeWindow.dispatchEvent("keydown", { code: "Digit3", key: "3", target: container, preventDefault() {} });
      await flushMicrotasks(12);
      assert.equal(activeHandles.size, 0, "Previous card's markdown handles must be disposed on card change");

      // Reveal card 2 (occlusion) -> mounts markdown for mask note + shared note
      mountedTexts.length = 0;
      dom.fakeWindow.dispatchEvent("keydown", { code: "Space", key: " ", target: container, preventDefault() {} });
      await flushMicrotasks(6);
      assert.deepEqual(mountedTexts, ["Maszk képlet: $\\nabla f = 0$", "Közös `kód` jegyzet"]);
      assert.equal(activeHandles.size, 2);

      // Unmount surface -> disposes remaining handles!
      unmountRef.fn?.();
      assert.equal(activeHandles.size, 0, "Unmount must dispose all active markdown handles");

      // CSS normalization check
      const css = fs.readFileSync(path.resolve(import.meta.dirname, "..", "src/styles.css"), "utf8");
      assert.ok(css.includes(".io-callout-note [data-plugin-ui-widget] p"));

      ac.abort();
      cache.disposeAll();
    } finally {
      dom.restore();
    }
  });
});
