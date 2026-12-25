import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ModelCatalogResponse, PluginInference, PluginInferenceRequest } from "learnharness-plugin-api";
import {
  computeBoxIoU,
  detectOcclusionMasks,
  extractJsonObject,
  isEligibleVisionModel,
  listEligibleVisionModels,
  normalizeDetectedMasks,
  resolveVisionModel,
} from "../src/vision.ts";
import type { AiSettings } from "../src/types.ts";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeCatalog(overrides: Partial<ModelCatalogResponse> = {}): ModelCatalogResponse {
  return {
    models: [
      {
        id: "claude-sonnet-4",
        name: "Claude Code Sonnet",
        provider: "claude-code",
        reasoning: true,
        input: ["text", "image"],
        supportedLevels: ["low", "medium", "high"],
        cost: null,
        contextWindow: null,
        maxTokens: null,
      },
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
      {
        id: "gpt-5-mini",
        name: "GPT-5 Mini",
        provider: "openai-codex",
        reasoning: true,
        input: ["text", "image"],
        supportedLevels: ["low", "medium", "high"],
        cost: null,
        contextWindow: 400_000,
        maxTokens: 32_768,
      },
      {
        id: "text-only-model",
        name: "Text Only",
        provider: "antigravity",
        reasoning: false,
        input: ["text"],
        supportedLevels: [],
        cost: null,
        contextWindow: 128_000,
        maxTokens: 8192,
      },
      {
        id: "disconnected-vision",
        name: "Disconnected Vision",
        provider: "google",
        reasoning: true,
        input: ["text", "image"],
        supportedLevels: ["high"],
        cost: null,
        contextWindow: 1_000_000,
        maxTokens: 8192,
      },
    ],
    defaults: {
      model: { provider: "openai-codex", id: "gpt-5-mini" },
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
      strong: {
        model: { provider: "openai-codex", id: "gpt-5-mini" },
        thinkingLevel: "xhigh",
      },
      cheap: {
        model: { provider: "antigravity", id: "gemini-3-flash" },
        thinkingLevel: "low",
      },
    } as ModelCatalogResponse["slots"],
    providers: [
      { id: "claude-code", envVar: "", keyPresent: true },
      { id: "antigravity", envVar: "", keyPresent: true },
      { id: "openai-codex", envVar: "", keyPresent: true },
      { id: "google", envVar: "GEMINI_API_KEY", keyPresent: false },
    ],
    ...overrides,
  };
}

function makeAssistantMessage(
  text: string,
  stopReason: "stop" | "length" | "error" | "aborted" = "stop",
  errorMessage?: string,
) {
  return {
    role: "assistant" as const,
    content: text ? [{ type: "text" as const, text }] : [],
    api: "google-generative-ai" as const,
    provider: "antigravity",
    model: "gemini-3-flash",
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

describe("EARS-01: Vision model resolution, thinkingLevel preservation & stopReason gate", () => {
  it("excludes claude-code, text-only, and keyPresent=false models", () => {
    const catalog = makeCatalog();
    const eligible = listEligibleVisionModels(catalog);
    const ids = eligible.map((m) => `${m.provider}/${m.id}`);
    assert.deepEqual(ids, ["antigravity/gemini-3-flash", "openai-codex/gpt-5-mini"]);

    const claudeEntry = catalog.models.find((m) => m.provider === "claude-code")!;
    assert.equal(isEligibleVisionModel(claudeEntry, catalog.providers), false);
    const textOnly = catalog.models.find((m) => m.id === "text-only-model")!;
    assert.equal(isEligibleVisionModel(textOnly, catalog.providers), false);
    const disconnected = catalog.models.find((m) => m.id === "disconnected-vision")!;
    assert.equal(isEligibleVisionModel(disconnected, catalog.providers), false);
  });

  it("resolves vision slot then defaults, preserves full thinkingLevel, and throws with 0 silent fallback on stale explicit model", () => {
    const catalog = makeCatalog();
    const autoSettings: AiSettings = { visionModel: null, autoDetectOnPaste: true };

    const fromVisionSlot = resolveVisionModel(catalog, autoSettings);
    assert.equal(fromVisionSlot.source, "vision-slot");
    assert.deepEqual(fromVisionSlot.model, {
      provider: "antigravity",
      id: "gemini-3-flash",
      thinkingLevel: "high",
    });

    // When vision slot is null, falls back to defaults preserving its thinkingLevel
    const catalogNoVisionSlot = makeCatalog({
      slots: { ...catalog.slots, vision: null },
    });
    const fromDefaults = resolveVisionModel(catalogNoVisionSlot, autoSettings);
    assert.equal(fromDefaults.source, "defaults");
    assert.deepEqual(fromDefaults.model, {
      provider: "openai-codex",
      id: "gpt-5-mini",
      thinkingLevel: "high",
    });

    // Explicit model matches slot thinkingLevel in order: vision -> defaults -> strong -> cheap
    const catalogStrongOnly = makeCatalog({
      defaults: { model: { provider: "antigravity", id: "gemini-3-flash" }, thinkingLevel: "medium" },
      slots: {
        vision: null,
        strong: { model: { provider: "openai-codex", id: "gpt-5-mini" }, thinkingLevel: "xhigh" },
        cheap: null,
      } as ModelCatalogResponse["slots"],
    });
    const explicitStrong = resolveVisionModel(catalogStrongOnly, {
      visionModel: { provider: "openai-codex", id: "gpt-5-mini" },
      autoDetectOnPaste: true,
    });
    assert.equal(explicitStrong.source, "explicit");
    assert.equal(explicitStrong.model.thinkingLevel, "xhigh");

    // Explicit model not in any slot keeps thinkingLevel undefined (NEVER nerfed to low/medium/off)
    const catalogNoSlotMatch = makeCatalog({
      defaults: null,
      slots: { vision: null, strong: null, cheap: null } as ModelCatalogResponse["slots"],
    });
    const explicitUnmatched = resolveVisionModel(catalogNoSlotMatch, {
      visionModel: { provider: "openai-codex", id: "gpt-5-mini" },
      autoDetectOnPaste: true,
    });
    assert.equal(explicitUnmatched.model.thinkingLevel, undefined);

    // Explicit claude-code or missing model throws with ZERO silent fallback
    assert.throws(
      () =>
        resolveVisionModel(catalog, {
          visionModel: { provider: "claude-code", id: "claude-sonnet-4" },
          autoDetectOnPaste: true,
        }),
      /nem elérhető|nem támogat|modell/i,
    );
    assert.throws(
      () =>
        resolveVisionModel(catalog, {
          visionModel: { provider: "antigravity", id: "deleted-model" },
          autoDetectOnPaste: true,
        }),
      /nem elérhető|nem található|modell/i,
    );
  });

  it("calls inference with purpose='user', never sets options.reasoning/thinkingBudgets, and does 0 retry on stopReason error or aborted", async () => {
    const catalog = makeCatalog();
    const capturedRequests: PluginInferenceRequest[] = [];

    const errorInference: PluginInference = {
      catalog: async () => catalog,
      stream: async function* () {
        throw new Error("not used");
      },
      complete: async (req) => {
        capturedRequests.push(req);
        return makeAssistantMessage("", "error", "Provider quota exceeded") as unknown as Awaited<
          ReturnType<PluginInference["complete"]>
        >;
      },
    };

    await assert.rejects(
      () =>
        detectOcclusionMasks({
          inference: errorInference,
          aiSettings: { visionModel: null, autoDetectOnPaste: true },
          imageBase64: PNG_BASE64,
          imageMime: "image/png",
          imageWidth: 800,
          imageHeight: 600,
        }),
      /Provider quota exceeded/,
    );

    assert.equal(capturedRequests.length, 1, "Must NOT retry on stopReason === 'error'");
    assert.equal(capturedRequests[0]!.purpose, "user");
    assert.equal(capturedRequests[0]!.model.thinkingLevel, "high");
    assert.equal(capturedRequests[0]!.options?.reasoning, undefined);
    assert.equal(capturedRequests[0]!.options?.thinkingBudgets, undefined);

    // stopReason === "aborted" -> 0 retry
    let abortCalls = 0;
    const abortInference: PluginInference = {
      catalog: async () => catalog,
      stream: async function* () {
        throw new Error("not used");
      },
      complete: async () => {
        abortCalls += 1;
        return makeAssistantMessage("", "aborted") as unknown as Awaited<
          ReturnType<PluginInference["complete"]>
        >;
      },
    };

    await assert.rejects(
      () =>
        detectOcclusionMasks({
          inference: abortInference,
          aiSettings: { visionModel: null, autoDetectOnPaste: true },
          imageBase64: PNG_BASE64,
          imageMime: "image/png",
          imageWidth: 800,
          imageHeight: 600,
        }),
      /megszakít|abort/i,
    );
    assert.equal(abortCalls, 1, "Must NOT retry on stopReason === 'aborted'");
  });
});

describe("EARS-02: Coordinate conversion, IoU deduplication & single structured JSON retry", () => {
  it("extracts JSON from markdown code fences and balances braces across strings", () => {
    const raw = [
      "Íme az elemzés eredménye:",
      "```json",
      '{ "title": "Folyamatábra {v1}", "masks": [{ "box_2d": [100, 200, 300, 500], "label": "Kezdőpont" }] }',
      "```",
    ].join("\n");
    const parsed = extractJsonObject(raw);
    assert.equal(parsed.title, "Folyamatábra {v1}");
    assert.equal(Array.isArray(parsed.masks), true);
  });

  it("converts 0..1000 and 0..1 box_2d, swaps inverted bounds, filters tiny/huge boxes, deduplicates IoU >= 0.80, and sorts deterministically", () => {
    const masks1000 = normalizeDetectedMasks([
      // Inverted bounds (ymax < ymin, xmax < xmin)
      { box_2d: [400, 700, 300, 500], label: "Jobb középső" },
      // Primary top-left box
      { box_2d: [100, 100, 200, 300], label: "Bal felső", note: "Első elem" },
      // Near-duplicate of top-left (IoU > 0.80) -> must be dropped
      { box_2d: [102, 102, 198, 298], label: "Duplikátum" },
      // Tiny box (< 0.005) -> dropped
      { box_2d: [500, 500, 502, 502], label: "Túl kicsi" },
      // Huge whole-image box (> 0.85 area) -> dropped
      { box_2d: [10, 10, 990, 990], label: "Egész kép" },
    ]);

    assert.equal(masks1000.length, 2);
    // Deterministic top-to-bottom, left-to-right order
    assert.equal(masks1000[0]!.label, "Bal felső");
    assert.equal(masks1000[0]!.x, 0.1);
    assert.equal(masks1000[0]!.y, 0.1);
    assert.equal(masks1000[0]!.w, 0.2);
    assert.equal(masks1000[0]!.h, 0.1);

    assert.equal(masks1000[1]!.label, "Jobb középső");
    assert.equal(masks1000[1]!.x, 0.5);
    assert.equal(masks1000[1]!.y, 0.3);
    assert.equal(masks1000[1]!.w, 0.2);
    assert.equal(masks1000[1]!.h, 0.1);

    // 0..1 auto-scale detection
    const masksUnit = normalizeDetectedMasks([
      { box_2d: [0.1, 0.2, 0.25, 0.45], label: "Egységskála" },
    ]);
    assert.equal(masksUnit.length, 1);
    assert.ok(Math.abs(masksUnit[0]!.x - 0.2) < 1e-6);
    assert.ok(Math.abs(masksUnit[0]!.y - 0.1) < 1e-6);
    assert.ok(Math.abs(masksUnit[0]!.w - 0.25) < 1e-6);
    assert.ok(Math.abs(masksUnit[0]!.h - 0.15) < 1e-6);
  });

  it("uses a single image task on each managed Antigravity request and preserves ordinary retries", async () => {
    for (const [provider, available] of [["antigravity", true], ["antigravity", false], ["openai-codex", true]] as const) {
      const managed = available && provider === "antigravity";
      const requests: PluginInferenceRequest[] = [];
      const respond: PluginInference["complete"] = async (request) => {
        requests.push(request);
        return makeAssistantMessage(requests.length === 1
          ? "malformed output"
          : '{"title":"Figure","masks":[{"box_2d":[100,200,300,500],"label":"A"}]}'
        ) as Awaited<ReturnType<PluginInference["complete"]>>;
      };
      const inference = {
        catalog: async () => makeCatalog(),
        stream: async function* () { throw new Error("unexpected stream"); },
        complete: managed ? async () => assert.fail("unexpected raw Antigravity call") : respond,
        ...(available && { managedComplete: managed ? respond : async () => assert.fail("wrong managed provider") }),
      };
      const result = await detectOcclusionMasks({
        inference,
        aiSettings: { visionModel: provider === "antigravity" ? null : { provider, id: "gpt-5-mini" }, autoDetectOnPaste: true },
        imageBase64: PNG_BASE64, imageMime: "image/png", imageWidth: 800, imageHeight: 600,
        focus: "labels only",
      });
      assert.equal(result.title, "Figure");
      assert.deepEqual(requests.map(request => request.context.messages.length), [1, managed ? 1 : 3]);
      const retry = requests[1]!;
      assert.equal(retry.signal, requests[0]!.signal);
      assert.equal(retry.purpose, "user");
      if (managed) {
        const [message] = retry.context.messages;
        assert.ok(message?.role === "user" && Array.isArray(message.content));
        assert.deepEqual(message.content.filter((part: { type: string }) => part.type === "image"), [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }]);
        assert.match(JSON.stringify(message), /labels only/);
        assert.match(JSON.stringify(message.content.at(-1)), /KIZ\u00c1R\u00d3LAG.*JSON/);
        assert.doesNotMatch(JSON.stringify(message), /malformed output/);
      } else {
        assert.deepEqual(retry.context.messages.map((message: { role: string }) => message.role), ["user", "assistant", "user"]);
      }
    }
  });

  it("retries exactly once on malformed JSON from a successful stopReason='stop' response and succeeds on retry", async () => {
    const catalog = makeCatalog();
    let callCount = 0;

    const retryInference: PluginInference = {
      catalog: async () => catalog,
      stream: async function* () {
        throw new Error("not used");
      },
      complete: async () => {
        callCount += 1;
        if (callCount === 1) {
          return makeAssistantMessage("Sajnos nem JSON-t írtam ide.", "stop") as unknown as Awaited<
            ReturnType<PluginInference["complete"]>
          >;
        }
        return makeAssistantMessage(
          '```json\n{"title":"Műszaki rajz","mode":"hide-all-guess-one","masks":[{"box_2d":[120,150,220,380],"label":"Tengely"},{"box_2d":[500,600,620,850],"label":"Csapágy"}]}\n```',
          "stop",
        ) as unknown as Awaited<ReturnType<PluginInference["complete"]>>;
      },
    };

    const result = await detectOcclusionMasks({
      inference: retryInference,
      aiSettings: { visionModel: null, autoDetectOnPaste: true },
      imageBase64: PNG_BASE64,
      imageMime: "image/png",
      imageWidth: 1000,
      imageHeight: 800,
      focus: "Csak a fő alkatrészek feliratai",
    });

    assert.equal(callCount, 2);
    assert.equal(result.title, "Műszaki rajz");
    assert.equal(result.mode, "hide-all-guess-one");
    assert.equal(result.masks.length, 2);
    assert.equal(result.modelUsed, "antigravity/gemini-3-flash");
  });

  it("B2: assigns non-positional unique m-ai-<hex> IDs across runs and re-exports computeBoxIoU", () => {
    assert.equal(computeBoxIoU({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), 1);
    const input = [
      { box_2d: [100, 100, 200, 300], label: "Item A" },
      { box_2d: [400, 400, 500, 600], label: "Item B" },
    ];
    const run1 = normalizeDetectedMasks(input);
    const run2 = normalizeDetectedMasks(input);

    for (const m of [...run1, ...run2]) {
      assert.match(m.id, /^m-ai-[0-9a-f]{8}$/, `Expected non-positional m-ai-<hex8>, got ${m.id}`);
    }
    const allIds = new Set([...run1.map((m) => m.id), ...run2.map((m) => m.id)]);
    assert.equal(allIds.size, 4, "Two runs must generate distinct non-positional IDs with 0 collisions");
  });
});
