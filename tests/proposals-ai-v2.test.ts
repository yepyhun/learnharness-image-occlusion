import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import type {
  ChatRecord,
  ModelCatalogResponse,
  PluginInference,
  PluginLearningData,
} from "learnharness-plugin-api";
import { createBackendService } from "../src/backend.ts";
import { JsonStore, isImageReferenced, pruneProposals } from "../src/store.ts";
import { PROPOSE_TOOL_SCHEMA } from "../src/agent-tools.ts";
import type { OcclusionMask, OcclusionProposal } from "../src/types.ts";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const HOST_ROOT = process.env.LEARNHARNESS_HOST_ROOT?.trim() || "";

function makePngBuffer(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

const PNG_800x600_B64 = makePngBuffer(800, 600).toString("base64");

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "io-ai-v2-test-"));
}

function makeCatalog(): ModelCatalogResponse {
  return {
    models: [
      {
        id: "gemini-3-flash",
        name: "Gemini 3 Flash",
        provider: "antigravity",
        reasoning: true,
        input: ["text", "image"],
        supportedLevels: ["low", "medium", "high"],
        cost: null,
        contextWindow: 1_000_000,
        maxTokens: 65_536,
      },
    ],
    defaults: {
      model: { provider: "antigravity", id: "gemini-3-flash" },
      thinkingLevel: "high",
    },
    rolePins: {
      extractor: null,
      auditor: null,
      transcription: null,
      compaction: null,
      researcher: null,
      demoBuilder: null,
      visualMaker: null,
      sideQuestion: null,
    } as ModelCatalogResponse["rolePins"],
    slots: {
      vision: {
        model: { provider: "antigravity", id: "gemini-3-flash" },
        thinkingLevel: "high",
      },
      strong: null,
      cheap: null,
    } as ModelCatalogResponse["slots"],
    providers: [{ id: "antigravity", envVar: "", keyPresent: true }],
  };
}

function makeVisionReply(title: string, labels: string[]) {
  const masks = labels.map((label, idx) => ({
    box_2d: [100 + idx * 150, 100, 200 + idx * 150, 400],
    label,
  }));
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: JSON.stringify({ title, mode: "hide-all-guess-one", masks }) }],
    api: "google-generative-ai" as const,
    provider: "antigravity",
    model: "gemini-3-flash",
    usage: {
      input: 100,
      output: 60,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 160,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

function makeSession(chatId: string): ChatRecord {
  return {
    id: chatId,
    title: "Ábra gyakorlás",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    messages: [
      {
        id: "u1",
        role: "user",
        content: [
          { type: "text", text: "Csinálj ebből kitakarós kártyát!" },
          { type: "image", data: PNG_800x600_B64, mimeType: "image/png" },
        ],
        timestamp: 1000,
      },
    ] as ChatRecord["messages"],
    imageSnapshots: {},
  };
}

function makeLearning(session: ChatRecord): PluginLearningData {
  return {
    directory: "/virtual",
    listSessions: () => [],
    getSession: (id: string) => (id === session.id ? session : null),
    graph: () => {
      throw new Error("not used");
    },
    readGraphFile: () => {
      throw new Error("not used");
    },
  };
}

const SAMPLE_MASK: OcclusionMask = {
  id: "m1",
  kind: "rect",
  x: 0.1,
  y: 0.1,
  w: 0.25,
  h: 0.15,
  groupId: null,
  order: 0,
  label: "Alfa",
};

describe("EARS-04: Proposal lifecycle, idempotency, CAS, bounded GC <= 50, ref-check & v1->v2 compatibility", () => {
  it("loads legacy v1 store.json seamlessly with default aiSettings and empty proposals", () => {
    const dir = mkTmpDir();
    try {
      const legacyV1 = {
        version: 1,
        revision: 3,
        settings: {
          retention: 0.9,
          learningSteps: [1, 10],
          relearningSteps: [10],
          dayStart: 4,
          defaultNewLimit: 20,
        },
        decks: [{ id: "d1", name: "Földrajz", newLimit: 20, createdAt: 1, updatedAt: 1 }],
        notes: [],
        cards: [],
        logs: [],
        pendingImageRemovals: [],
        recentRateRequests: [],
      };
      fs.writeFileSync(path.join(dir, "store.json"), JSON.stringify(legacyV1, null, 2), "utf8");

      const store = new JsonStore(dir);
      const state = store.getState();
      assert.equal(state.version, 1);
      assert.equal(state.decks.length, 1);
      assert.deepEqual(state.aiSettings, { visionModel: null, autoDetectOnPaste: true });
      assert.deepEqual(state.proposals, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles idempotent commit-proposal, save-note(proposalId) image inheritance, and image reference protection", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 5, 1, 10, 0, 0);
      const inference: PluginInference = {
        catalog: async () => makeCatalog(),
        stream: async function* () {
          throw new Error("not used");
        },
        complete: async () =>
          makeVisionReply("Térkép főpontok", ["Észak", "Dél"]) as unknown as Awaited<
            ReturnType<PluginInference["complete"]>
          >,
      };

      const svc = createBackendService(dir, {
        clock: () => now,
        inference,
        learning: makeLearning(makeSession("chat-a")),
      });

      // 1. Create proposal from chat
      const created1 = await svc.createProposalFromChat("chat-a", {
        source: "latest_chat_image",
        deckName: "Térképészet",
      });
      assert.equal(created1.proposal.status, "pending");
      assert.equal(created1.proposal.masks.length, 2);

      // get-image allows reading proposal-owned image
      const propImg = await svc.getImage({ imageId: created1.proposal.imageId });
      assert.equal(propImg.mime, "image/png");

      // Double commit-proposal -> idempotent, 0 duplicate notes/cards!
      const c1 = await svc.commitProposal({
        proposalId: created1.proposal.id,
        newDeckName: "Térképészet",
      });
      assert.equal(c1.alreadySaved, false);
      assert.equal(c1.state.notes.length, 1);
      assert.equal(c1.state.cards.length, 2);

      const c2 = await svc.commitProposal({
        proposalId: created1.proposal.id,
        newDeckName: "Másik név",
      });
      assert.equal(c2.alreadySaved, true);
      assert.equal(c2.noteId, c1.noteId);
      assert.equal(c2.state.notes.length, 1);
      assert.equal(c2.state.cards.length, 2);

      // Dismissing an already saved proposal fails
      await assert.rejects(() => svc.dismissProposal({ proposalId: created1.proposal.id }), /mentve|saved/i);

      // 2. Second proposal -> save-note(proposalId) WITHOUT input.image inherits image atomically
      now += 1000;
      const created2 = await svc.createProposalFromChat("chat-a", { source: "latest_chat_image" });
      const deckId = c1.deckId;
      const savedFromStudio = await svc.saveNote({
        deckId,
        title: "Stúdióból mentett ábra",
        mode: "hide-one-guess-one",
        masks: [SAMPLE_MASK],
        proposalId: created2.proposal.id,
      });
      assert.equal(savedFromStudio.state.notes.length, 2);
      const savedNote2 = savedFromStudio.state.notes.find((n) => n.id === savedFromStudio.noteId)!;
      assert.equal(savedNote2.imageId, created2.proposal.imageId);

      // Proposal is now marked saved -> second save-note with same proposalId rejected!
      const p2After = await svc.getProposal({ proposalId: created2.proposal.id });
      assert.equal(p2After.proposal.status, "saved");
      assert.equal(p2After.proposal.savedNoteId, savedNote2.id);

      await assert.rejects(
        () =>
          svc.saveNote({
            deckId,
            title: "Dupla mentés",
            mode: "hide-all-guess-one",
            masks: [SAMPLE_MASK],
            proposalId: created2.proposal.id,
          }),
        /már mentve|pending|saved/i,
      );

      // Delete note2 -> image still referenced by proposal2 -> file MUST survive on disk!
      const imgPath2 = path.join(dir, "images", `${savedNote2.imageId}.png`);
      assert.equal(fs.existsSync(imgPath2), true);
      await svc.deleteNote({ id: savedNote2.id });
      assert.equal(fs.existsSync(imgPath2), true, "Image still referenced by saved proposal must NOT be deleted");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces CAS on regenerate-proposal when proposal is committed concurrently during Vision call", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 5, 2, 10, 0, 0);
      let visionCall = 0;
      let releaseSecondVision!: () => void;
      const secondVisionStarted = new Promise<void>((resolve) => {
        // assigned below
        void resolve;
      });
      let notifySecondStarted!: () => void;
      const secondStartedP = new Promise<void>((r) => {
        notifySecondStarted = r;
      });
      const secondGate = new Promise<void>((r) => {
        releaseSecondVision = r;
      });

      const inference: PluginInference = {
        catalog: async () => makeCatalog(),
        stream: async function* () {
          throw new Error("not used");
        },
        complete: async () => {
          visionCall += 1;
          if (visionCall === 2) {
            notifySecondStarted();
            await secondGate;
          }
          return makeVisionReply(`Verzió ${visionCall}`, ["A", "B"]) as unknown as Awaited<
            ReturnType<PluginInference["complete"]>
          >;
        },
      };
      void secondVisionStarted;

      const svc = createBackendService(dir, {
        clock: () => now,
        inference,
        learning: makeLearning(makeSession("chat-cas")),
      });

      const created = await svc.createProposalFromChat("chat-cas", {});
      now += 1000;

      // Start regenerate (pauses inside Vision call #2)
      const regenPromise = svc.regenerateProposal({ proposalId: created.proposal.id, focus: "Új fókusz" });
      await secondStartedP;

      // Concurrently commit the proposal while Vision is in flight
      now += 1000;
      await svc.commitProposal({ proposalId: created.proposal.id, newDeckName: "CAS Pakli" });

      // Release Vision -> CAS must reject overwriting the saved proposal!
      releaseSecondVision();
      await assert.rejects(() => regenPromise, /módosult|konfliktus|mentve|CAS/i);

      const finalProp = await svc.getProposal({ proposalId: created.proposal.id });
      assert.equal(finalProp.proposal.status, "saved");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict <= 50 bounded GC priority order and re-checks isImageReferenced in flushPendingImageRemovals", async () => {
    const dir = mkTmpDir();
    try {
      const store = new JsonStore(dir);
      const now = Date.UTC(2026, 6, 1, 12, 0, 0);
      const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;

      const makeProp = (
        idx: number,
        status: OcclusionProposal["status"],
        updatedAt: number,
        imageId = crypto.randomUUID(),
      ): OcclusionProposal => ({
        id: `p-${idx}`,
        chatId: "c1",
        status,
        sourceKind: "chat-inline",
        title: `P${idx}`,
        mode: "hide-all-guess-one",
        imageId,
        imageExt: "png",
        imageMime: "image/png",
        imageWidth: 800,
        imageHeight: 600,
        masks: [SAMPLE_MASK],
        modelUsed: "antigravity/gemini-3-flash",
        createdAt: updatedAt,
        updatedAt,
      });

      // Build 55 proposals: 2 dismissed, 2 stale pending (>30d), 2 saved, 49 fresh pending
      const proposals: OcclusionProposal[] = [
        makeProp(1, "dismissed", now - 5000),
        makeProp(2, "dismissed", now - 4000),
        makeProp(3, "pending", fortyDaysAgo),
        makeProp(4, "pending", fortyDaysAgo + 1000),
        makeProp(5, "saved", now - 3000),
        makeProp(6, "saved", now - 2000),
      ];
      for (let i = 7; i <= 55; i++) {
        proposals.push(makeProp(i, "pending", now - (60 - i) * 100));
      }

      await store.change((draft) => {
        draft.proposals = proposals;
        pruneProposals(draft, now);
      });

      const after = store.getState();
      assert.equal(after.proposals.length, 50);
      const remainingIds = new Set(after.proposals.map((p) => p.id));
      // 2 dismissed + 2 stale pending + 1 oldest saved (p-5) were evicted first!
      assert.equal(remainingIds.has("p-1"), false);
      assert.equal(remainingIds.has("p-2"), false);
      assert.equal(remainingIds.has("p-3"), false);
      assert.equal(remainingIds.has("p-4"), false);
      assert.equal(remainingIds.has("p-5"), false);
      assert.equal(remainingIds.has("p-6"), true);

      // flushPendingImageRemovals MUST re-check isImageReferenced before deleting!
      const sharedImgId = crypto.randomUUID();
      const imagesDir = path.join(dir, "images");
      fs.mkdirSync(imagesDir, { recursive: true });
      const imgFile = path.join(imagesDir, `${sharedImgId}.png`);
      fs.writeFileSync(imgFile, Buffer.from(PNG_800x600_B64, "base64"));

      await store.change((draft) => {
        draft.proposals.push(makeProp(99, "pending", now, sharedImgId));
        draft.pendingImageRemovals.push({ imageId: sharedImgId, imageExt: "png" });
      });
      assert.equal(isImageReferenced(store.getState(), sharedImgId), true);

      await store.flushPendingImageRemovals();
      assert.equal(fs.existsSync(imgFile), true, "flushPendingImageRemovals must NOT delete a referenced image");
      assert.equal(
        store.getState().pendingImageRemovals.some((r) => r.imageId === sharedImgId),
        false,
        "Referenced entry should be cleared from pendingImageRemovals",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("EARS-05: detect-masks(imageId/imageBase64), cancel-detect, schema & hygiene checks", () => {
  it("supports detect-masks with imageBase64 and imageId, rejects both/neither, and aborts via cancel-detect", async () => {
    const dir = mkTmpDir();
    try {
      let observedAborted = false;
      let notifyStarted!: () => void;
      const startedP = new Promise<void>((r) => {
        notifyStarted = r;
      });

      const inference: PluginInference = {
        catalog: async () => makeCatalog(),
        stream: async function* () {
          throw new Error("not used");
        },
        complete: async (req) => {
          if (req.context.messages.length > 0 && req.signal) {
            const firstText = JSON.stringify(req.context.messages[0]);
            if (firstText.includes("WAIT_CANCEL")) {
              notifyStarted();
              await new Promise<void>((_, reject) => {
                if (req.signal!.aborted) {
                  observedAborted = true;
                  reject(new Error("aborted"));
                  return;
                }
                req.signal!.addEventListener(
                  "abort",
                  () => {
                    observedAborted = true;
                    reject(new Error("aborted"));
                  },
                  { once: true },
                );
              });
            }
          }
          return makeVisionReply("Felismert ábra", ["Első", "Második"]) as unknown as Awaited<
            ReturnType<PluginInference["complete"]>
          >;
        },
      };

      const svc = createBackendService(dir, { inference });
      const deckState = await svc.createDeck({ name: "Műszaki" });
      const deckId = deckState.decks[0]!.id;

      // Mutually exclusive imageBase64 vs imageId
      await assert.rejects(() => svc.detectMasks({}), /imageBase64|imageId|kép/i);
      await assert.rejects(
        () => svc.detectMasks({ imageBase64: PNG_800x600_B64, imageId: crypto.randomUUID() }),
        /egyszerre|kölcsönösen|csak/i,
      );

      // imageBase64 detection
      const resB64 = await svc.detectMasks({ imageBase64: PNG_800x600_B64 });
      assert.equal(resB64.masks.length, 2);
      assert.equal(resB64.imageWidth, 800);
      assert.equal(resB64.imageHeight, 600);

      // Save note -> detect-masks by owned imageId
      const saved = await svc.saveNote({
        deckId,
        title: "Alaprajz",
        mode: "hide-all-guess-one",
        masks: [SAMPLE_MASK],
        image: { base64: PNG_800x600_B64, width: 800, height: 600 },
      });
      const noteImgId = saved.state.notes[0]!.imageId;
      const resId = await svc.detectMasks({ imageId: noteImgId });
      assert.equal(resId.masks.length, 2);

      // Server-side cancel-detect aborts in-flight inference signal
      const reqId = crypto.randomUUID();
      const inflight = svc.detectMasks({
        requestId: reqId,
        imageBase64: PNG_800x600_B64,
        focus: "WAIT_CANCEL",
      });
      await startedP;
      const cancelRes = await svc.cancelDetect({ requestId: reqId });
      assert.equal(cancelRes.cancelled, true);
      await assert.rejects(() => inflight, /abort|megszakít/i);
      assert.equal(observedAborted, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates PROPOSE_TOOL_SCHEMA with host validatePluginSchema and verifies 0 forbidden imports or privacy leaks", async () => {
    if (HOST_ROOT) {
      const { validatePluginSchema } = await import(
        pathToFileURL(path.join(HOST_ROOT, "src", "core", "plugin-validation.ts")).href
      );
      const validator = validatePluginSchema(PROPOSE_TOOL_SCHEMA);
      assert.equal(validator.Check({ source: "latest_chat_image", focus: "Fő címkék" }), true);
      assert.equal(validator.Check({ filePath: "bad.png" }), false);
    }

    const srcDir = path.join(PLUGIN_ROOT, "src");
    const forbiddenImports = [
      /@earendil-works\//,
      /\bfrom\s+["']typebox["']/,
      /\bnew\s+Function\b/,
      /\bfrom\s+["']node:(?:http|https|net|child_process)["']/,
    ];

    for (const name of fs.readdirSync(srcDir)) {
      if (!name.endsWith(".ts")) continue;
      const content = fs.readFileSync(path.join(srcDir, name), "utf8");
      for (const re of forbiddenImports) {
        assert.equal(re.test(content), false, `Forbidden import/API ${re} found in src/${name}`);
      }
    }
  });
});
