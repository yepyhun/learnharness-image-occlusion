import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { ChatRecord, PluginLearningData } from "learnharness-plugin-api";
import { readImageDimensions } from "../src/image-store.ts";
import { resolveImageSource } from "../src/image-sources.ts";

function makePngBuffer(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeGifBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(14);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return buf;
}

function makeJpegBuffer(width: number, height: number): Buffer {
  // SOI + APP0 (length 16) + SOF0 (length 11: precision 8, height, width, 1 comp) + EOI
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    sof,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeWebpVp8xBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  // flags (4 bytes at 20..23)
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeWebpVp8lBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeLearning(session: ChatRecord | null): PluginLearningData {
  return {
    directory: "/virtual",
    listSessions: () => [],
    getSession: (id: string) => (session && session.id === id ? session : null),
    graph: () => {
      throw new Error("not used");
    },
    readGraphFile: () => {
      throw new Error("not used");
    },
  };
}

describe("EARS-03: Binary image dimensions, in-turn show_image priority & 0 FileAccessPolicy bypass", () => {
  it("parses PNG, JPEG, WebP (VP8X/VP8L), GIF dimensions and blocks decompression bombs", () => {
    assert.deepEqual(readImageDimensions(makePngBuffer(640, 480), "png"), { width: 640, height: 480 });
    assert.deepEqual(readImageDimensions(makeGifBuffer(320, 240), "gif"), { width: 320, height: 240 });
    assert.deepEqual(readImageDimensions(makeJpegBuffer(1280, 720), "jpg"), { width: 1280, height: 720 });
    assert.deepEqual(readImageDimensions(makeWebpVp8xBuffer(1024, 768), "webp"), { width: 1024, height: 768 });
    assert.deepEqual(readImageDimensions(makeWebpVp8lBuffer(512, 384), "webp"), { width: 512, height: 384 });

    // Decompression bomb: > 64M pixels (10000 x 10000 = 100M)
    assert.throws(() => readImageDimensions(makePngBuffer(10_000, 10_000), "png"), /pixel|méret|bomb|korlát/i);
    // Exceeds 16384 max dimension
    assert.throws(() => readImageDimensions(makePngBuffer(20_000, 100), "png"), /dimenzió|méret|16384|korlát/i);
  });

  it("prioritizes unreferenced in-turn show_image snapshot over older inline user images", () => {
    const oldInlinePng = makePngBuffer(400, 300).toString("base64");
    const oldSnapshotPng = makePngBuffer(500, 400).toString("base64");
    const freshInTurnPng = makePngBuffer(1200, 900).toString("base64");

    const oldSnapId = crypto.createHash("sha256").update("old").digest("hex");
    const freshSnapId = crypto.createHash("sha256").update("fresh").digest("hex");

    const session: ChatRecord = {
      id: "chat-1",
      title: "Teszt beszélgetés",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [
            { type: "text", text: "Korábbi kép" },
            { type: "image", data: oldInlinePng, mimeType: "image/png" },
          ],
          timestamp: 1000,
        },
        {
          id: "m2",
          role: "toolResult",
          toolCallId: "tc-old",
          toolName: "show_image",
          content: [{ type: "text", text: "Shown" }],
          details: { snapshotId: oldSnapId, mimeType: "image/png", width: 500, height: 400, path: "old.png" },
          isError: false,
          timestamp: 2000,
        },
      ] as ChatRecord["messages"],
      imageSnapshots: {
        [oldSnapId]: { mimeType: "image/png", data: oldSnapshotPng, width: 500, height: 400 },
        // Saved by show_image during the CURRENT turn (not yet flushed to messages)
        [freshSnapId]: { mimeType: "image/png", data: freshInTurnPng, width: 1200, height: 900 },
      },
    };

    const resolved = resolveImageSource(makeLearning(session), "chat-1", { source: "latest_chat_image" });
    assert.equal(resolved.sourceKind, "chat-snapshot");
    assert.equal(resolved.width, 1200);
    assert.equal(resolved.height, 900);
    assert.equal(resolved.base64, freshInTurnPng);
  });

  it("extracts latest inline image, practice-thinking details.images, and explicit snapshotId", () => {
    const inlinePng = makePngBuffer(600, 400).toString("base64");
    const practicePng = makePngBuffer(777, 555).toString("base64");
    const snapId = crypto.createHash("sha256").update("snap-x").digest("hex");
    const snapJpg = makeJpegBuffer(900, 600).toString("base64");

    const session: ChatRecord = {
      id: "chat-2",
      title: "Gyakorlás",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "image", data: inlinePng, mimeType: "image/png" }],
          timestamp: 1000,
        },
        {
          id: "m2",
          role: "toolResult",
          toolCallId: "tc-snap",
          toolName: "show_image",
          content: [{ type: "text", text: "Shown" }],
          details: { snapshotId: snapId, mimeType: "image/jpeg", width: 900, height: 600, path: "a.jpg" },
          isError: false,
          timestamp: 1500,
        },
        {
          id: "m3",
          role: "custom",
          customType: "practice-thinking",
          content: "Your thinking",
          display: true,
          details: {
            images: [{ type: "image", data: practicePng, mimeType: "image/png" }],
          },
          timestamp: 2000,
        },
      ] as ChatRecord["messages"],
      imageSnapshots: {
        [snapId]: { mimeType: "image/jpeg", data: snapJpg, width: 900, height: 600 },
      },
    };

    const learning = makeLearning(session);

    // Since snapId IS referenced in messages, reverse walk hits practice-thinking m3 first
    const latest = resolveImageSource(learning, "chat-2", {});
    assert.equal(latest.sourceKind, "chat-inline");
    assert.equal(latest.width, 777);
    assert.equal(latest.height, 555);

    // Explicit snapshotId lookup
    const explicit = resolveImageSource(learning, "chat-2", { source: "snapshot", snapshotId: snapId });
    assert.equal(explicit.sourceKind, "chat-snapshot");
    assert.equal(explicit.mime, "image/jpeg");
    assert.equal(explicit.width, 900);
    assert.equal(explicit.height, 600);
  });

  it("strictly rejects any file/filePath/path parameter and invalid snapshotId (0 FileAccessPolicy bypass)", () => {
    const session: ChatRecord = {
      id: "chat-3",
      title: "Biztonság",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
      messages: [],
      imageSnapshots: {},
    };
    const learning = makeLearning(session);

    assert.throws(
      () => resolveImageSource(learning, "chat-3", { source: "file", filePath: "/etc/passwd" }),
      /show_image|forrás|fájl|nem támogat/i,
    );
    assert.throws(
      () => resolveImageSource(learning, "chat-3", { filePath: "diagram.png" }),
      /show_image|fájl|engedélyezett/i,
    );
    assert.throws(
      () => resolveImageSource(learning, "chat-3", { source: "snapshot", snapshotId: "../secret" }),
      /snapshotId|érvénytelen/i,
    );
  });

  it("B2 direction 1: treats persisted visual subagent-steer snapshot as referenced so newer Ctrl+V inline image wins", () => {
    const oldVisualPng = makePngBuffer(640, 480).toString("base64");
    const newerCtrlVPng = makePngBuffer(1024, 768).toString("base64");
    const visualSnapId = crypto.createHash("sha256").update("old-visual-crop").digest("hex");

    const session: ChatRecord = {
      id: "chat-b2-dir1",
      title: "B2 1. irány",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:10:00.000Z",
      messages: [
        {
          id: "m1",
          role: "custom",
          customType: "subagent-steer",
          content: "Visual crop ready",
          display: true,
          details: {
            jobId: "job-1",
            agentType: "visual",
            result: {
              image: {
                snapshotId: visualSnapId,
                mimeType: "image/png",
                width: 640,
                height: 480,
              },
            },
          },
          timestamp: 1000,
        },
        {
          id: "m2",
          role: "user",
          content: [
            { type: "text", text: "Új beillesztett kép" },
            { type: "image", data: newerCtrlVPng, mimeType: "image/png" },
          ],
          timestamp: 2000,
        },
      ] as ChatRecord["messages"],
      imageSnapshots: {
        [visualSnapId]: { mimeType: "image/png", data: oldVisualPng, width: 640, height: 480 },
      },
    };

    const resolved = resolveImageSource(makeLearning(session), "chat-b2-dir1", {
      source: "latest_chat_image",
    });
    assert.equal(resolved.sourceKind, "chat-inline");
    assert.equal(resolved.width, 1024);
    assert.equal(resolved.height, 768);
    assert.equal(resolved.base64, newerCtrlVPng);
  });

  it("B2 direction 2: picks newer persisted visual subagent-steer snapshot over older Ctrl+V inline image", () => {
    const oldCtrlVPng = makePngBuffer(400, 300).toString("base64");
    const newerVisualPng = makePngBuffer(1100, 800).toString("base64");
    const visualSnapId = crypto.createHash("sha256").update("newer-visual-crop").digest("hex");

    const session: ChatRecord = {
      id: "chat-b2-dir2",
      title: "B2 2. irány",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:10:00.000Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "image", data: oldCtrlVPng, mimeType: "image/png" }],
          timestamp: 1000,
        },
        {
          id: "m2",
          role: "custom",
          customType: "subagent-steer",
          content: "Visual crop ready",
          display: true,
          details: {
            jobId: "job-2",
            agentType: "visual",
            result: {
              image: {
                snapshotId: visualSnapId,
                mimeType: "image/png",
                width: 1100,
                height: 800,
              },
            },
          },
          timestamp: 2000,
        },
      ] as ChatRecord["messages"],
      imageSnapshots: {
        [visualSnapId]: { mimeType: "image/png", data: newerVisualPng, width: 1100, height: 800 },
      },
    };

    const resolved = resolveImageSource(makeLearning(session), "chat-b2-dir2", {
      source: "latest_chat_image",
    });
    assert.equal(resolved.sourceKind, "chat-snapshot");
    assert.equal(resolved.width, 1100);
    assert.equal(resolved.height, 800);
    assert.equal(resolved.base64, newerVisualPng);
  });

  it("B2 edge cases: preserves unreferenced in-turn visual priority and safely skips subagent-abort / missing snapshot", () => {
    const olderCtrlVPng = makePngBuffer(320, 240).toString("base64");
    const inTurnVisualPng = makePngBuffer(1280, 960).toString("base64");
    const missingSnapId = crypto.createHash("sha256").update("deleted-snap").digest("hex");
    const inTurnSnapId = crypto.createHash("sha256").update("in-turn-visual").digest("hex");

    // Case A: subagent-steer with missing snapshot + subagent-abort -> safely falls back to older user image
    const fallbackSession: ChatRecord = {
      id: "chat-b2-fallback",
      title: "B2 fallback",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:10:00.000Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "image", data: olderCtrlVPng, mimeType: "image/png" }],
          timestamp: 1000,
        },
        {
          id: "m2",
          role: "custom",
          customType: "subagent-steer",
          content: "Missing snapshot",
          display: true,
          details: {
            jobId: "job-3",
            result: { image: { snapshotId: missingSnapId } },
          },
          timestamp: 2000,
        },
        {
          id: "m3",
          role: "custom",
          customType: "subagent-abort",
          content: "Aborted",
          display: true,
          details: { jobId: "job-4", reason: "cancelled" },
          timestamp: 3000,
        },
      ] as ChatRecord["messages"],
      imageSnapshots: {},
    };

    const fallbackResolved = resolveImageSource(makeLearning(fallbackSession), "chat-b2-fallback", {
      source: "latest_chat_image",
    });
    assert.equal(fallbackResolved.sourceKind, "chat-inline");
    assert.equal(fallbackResolved.width, 320);
    assert.equal(fallbackResolved.height, 240);
    assert.equal(fallbackResolved.base64, olderCtrlVPng);

    // Case B: unreferenced in-turn visual snapshot still wins via Step 2
    const inTurnSession: ChatRecord = {
      id: "chat-b2-inturn",
      title: "B2 in-turn",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:10:00.000Z",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "image", data: olderCtrlVPng, mimeType: "image/png" }],
          timestamp: 1000,
        },
      ] as ChatRecord["messages"],
      imageSnapshots: {
        [inTurnSnapId]: { mimeType: "image/png", data: inTurnVisualPng, width: 1280, height: 960 },
      },
    };

    const inTurnResolved = resolveImageSource(makeLearning(inTurnSession), "chat-b2-inturn", {
      source: "latest_chat_image",
    });
    assert.equal(inTurnResolved.sourceKind, "chat-snapshot");
    assert.equal(inTurnResolved.width, 1280);
    assert.equal(inTurnResolved.height, 960);
    assert.equal(inTurnResolved.base64, inTurnVisualPng);
  });
});
