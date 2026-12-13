import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  resolveCardMode,
  syncNoteCards,
  validateMasks,
  validateRecognitionContent,
  RECOGNITION_TARGET_KEY,
} from "../src/geometry.ts";
import {
  classifyDroppedFiles,
  extractImageFileFromDrop,
  extractImageFilesFromDrop,
  getPdfDocumentsApi,
  MAX_BATCH_DROP_FILES,
  MAX_PDF_IMPORT_PAGES,
  parsePdfPageRange,
  partitionBatchItems,
} from "../src/image-client.ts";
import { activate, createBackendService } from "../src/backend.ts";
import { buildAnkiExportZip } from "../src/anki-export.ts";
import { JsonStore } from "../src/store.ts";
import { createSchedule, rate } from "../src/scheduler.ts";
import type { OcclusionCard, StoreState } from "../src/types.ts";

// Valid 1x1 PNG
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

// Valid 1x1 GIF89a
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
const GIF_BASE64 = GIF_BYTES.toString("base64");

// Valid minimal JPEG with SOF0 1x1
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9,
]);
const JPEG_BASE64 = JPEG_BYTES.toString("base64");

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "io-p2b-test-"));
}

function makeMockFile(name: string, type: string, sizeBytes: number): File {
  return {
    name,
    type,
    size: sizeBytes,
    lastModified: Date.now(),
  } as unknown as File;
}

function parseZipEntryText(zip: Uint8Array, targetName: string): string | null {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let eocdOffset = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, "EOCD not found");
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  let cursor = view.getUint32(eocdOffset + 16, true);
  for (let i = 0; i < totalEntries; i++) {
    const compSize = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const lfhOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(zip.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name === targetName) {
      const lfhNameLen = view.getUint16(lfhOffset + 26, true);
      const lfhExtraLen = view.getUint16(lfhOffset + 28, true);
      const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
      return decoder.decode(zip.subarray(dataStart, dataStart + compSize));
    }
  }
  return null;
}

function listZipMediaNames(zip: Uint8Array): string[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let eocdOffset = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  let cursor = view.getUint32(eocdOffset + 16, true);
  const names: string[] = [];
  for (let i = 0; i < totalEntries; i++) {
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const name = decoder.decode(zip.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name.startsWith("media/")) names.push(name);
  }
  return names;
}

describe("Phase 2B-1: Multi-file batch drop validation & PDF page-range / host guard", () => {
  it("extracts image arrays up to 30 files, preserves single-file wrapper, and reports mixed drop errors", () => {
    assert.equal(MAX_BATCH_DROP_FILES, 30);

    const png1 = makeMockFile("slide1.png", "image/png", 1024);
    const jpg2 = makeMockFile("slide2.jpg", "image/jpeg", 2048);
    const badSvg = makeMockFile("vector.svg", "image/svg+xml", 500);
    const tooBig = makeMockFile("huge.png", "image/png", 11 * 1024 * 1024);
    const pdf1 = makeMockFile("atlas.pdf", "application/pdf", 500_000);
    const emptyFile = makeMockFile("empty.png", "image/png", 0);

    const mixedEvent = {
      dataTransfer: {
        files: [badSvg, png1, tooBig, jpg2, pdf1, emptyFile],
      },
    } as unknown as DragEvent;

    const extracted = extractImageFilesFromDrop(mixedEvent);
    assert.deepEqual(extracted.map((f) => f.name), ["slide1.png", "slide2.jpg"]);
    assert.equal(extractImageFileFromDrop(mixedEvent)?.name, "slide1.png");

    const classified = classifyDroppedFiles(mixedEvent.dataTransfer!.files);
    assert.deepEqual(classified.images.map((f) => f.name), ["slide1.png", "slide2.jpg"]);
    assert.deepEqual(classified.pdfs.map((f) => f.name), ["atlas.pdf"]);
    assert.equal(classified.errors.length, 3);
    assert.equal(classified.truncatedCount, 0);

    // > 30 files capped cleanly with truncation notice
    const many = Array.from({ length: 35 }, (_, i) => makeMockFile(`img-${i}.png`, "image/png", 100));
    const capped = classifyDroppedFiles(many);
    assert.equal(capped.images.length, 30);
    assert.equal(capped.truncatedCount, 5);
    assert.equal(capped.errors.length, 1);
    assert.match(capped.errors[0]!.reason, /30/);
  });

  it("parses PDF page ranges safely (max 20 pages) and guards missing host PDF API without crashing", async () => {
    assert.equal(MAX_PDF_IMPORT_PAGES, 20);
    assert.deepEqual(parsePdfPageRange("1", 10), [1]);
    assert.deepEqual(parsePdfPageRange("1, 3-5, 8", 10), [1, 3, 4, 5, 8]);
    assert.deepEqual(parsePdfPageRange("2, 2-4, 3", 10), [2, 3, 4]);

    assert.throws(() => parsePdfPageRange("", 10), /oldal/i);
    assert.throws(() => parsePdfPageRange("0", 10), /tartomány|érvénytelen|1/i);
    assert.throws(() => parsePdfPageRange("11", 10), /10|oldal/i);
    assert.throws(() => parsePdfPageRange("5-3", 10), /tartomány|sorrend|érvénytelen/i);
    assert.throws(() => parsePdfPageRange("1-21", 30), /20/);
    assert.throws(() => parsePdfPageRange("abc", 10), /érvénytelen|formátum/i);

    // Older host without pdfInfo/renderPdfPage -> returns null, 0 crash
    assert.equal(getPdfDocumentsApi(undefined), null);
    assert.equal(getPdfDocumentsApi({ toMarkdown: async () => ({ name: "a", markdown: "", notices: [] }) }), null);

    // Newer host with pdfInfo/renderPdfPage -> invokes bound methods cleanly
    let infoCalled = false;
    let renderCalledPage = 0;
    const fakeHostDocs = {
      tag: "host-ok",
      async pdfInfo(this: { tag: string }, _file: File | Blob) {
        assert.equal(this.tag, "host-ok");
        infoCalled = true;
        return { pageCount: 4, title: "Sample Atlas", maxRenderPixels: 16_000_000, maxBytes: 25 * 1024 * 1024 };
      },
      async renderPdfPage(this: { tag: string }, _file: File | Blob, opts: { page: number; scale?: number }) {
        assert.equal(this.tag, "host-ok");
        renderCalledPage = opts.page;
        return {
          page: opts.page,
          pageCount: 4,
          width: 1,
          height: 1,
          mimeType: "image/png" as const,
          dataBase64: PNG_BASE64,
        };
      },
    };
    const api = getPdfDocumentsApi(fakeHostDocs);
    assert.ok(api);
    const info = await api.pdfInfo(new Blob(["%PDF"]));
    assert.equal(infoCalled, true);
    assert.equal(info.pageCount, 4);
    const rendered = await api.renderPdfPage(new Blob(["%PDF"]), { page: 2, scale: 1.5 });
    assert.equal(renderCalledPage, 2);
    assert.equal(rendered.mimeType, "image/png");
    assert.equal(rendered.dataBase64, PNG_BASE64);

    // Batch chunk partitioning respects <= 10 items and <= 12 MiB
    const chunks = partitionBatchItems(
      Array.from({ length: 12 }, (_, i) => ({ id: i, decodedBytes: 5 * 1024 * 1024 })),
      10,
      12 * 1024 * 1024,
    );
    assert.equal(chunks.length, 6);
    for (const c of chunks) {
      assert.ok(c.length <= 10);
      assert.ok(c.reduce((s, x) => s + x.decodedBytes, 0) <= 12 * 1024 * 1024);
    }
  });
});

describe("Phase 2B-2: Recognition 0-mask mode validation, FSRS-6 lifecycle & v2.1 backward compatibility", () => {
  it("allows 0 masks in recognition mode, keeps >=1 mask rule in occlusion mode, and preserves schedule on edit", () => {
    assert.equal(resolveCardMode(undefined), "occlusion");
    assert.equal(resolveCardMode("occlusion"), "occlusion");
    assert.equal(resolveCardMode("recognition"), "recognition");
    assert.throws(() => resolveCardMode("unknown"), /kártyamód/i);

    assert.throws(() => validateMasks([], "occlusion"), /legalább 1 maszk/i);
    assert.deepEqual(validateMasks([], "recognition"), []);

    assert.throws(() => validateRecognitionContent([], ""), /legalább egy|jegyzet/i);
    assert.throws(
      () => validateRecognitionContent([{ label: "Módszer / kontextus", value: "   " }], "   "),
      /legalább egy|jegyzet/i,
    );
    const validByField = validateRecognitionContent(
      [
        { label: "Módszer / kontextus", value: "Optikai modell" },
        { label: "Látható elemek", value: "   " },
      ],
      "",
    );
    assert.deepEqual(validByField.recognitionFields, [{ label: "Módszer / kontextus", value: "Optikai modell" }]);
    assert.equal(validByField.note, undefined);

    const validByNoteOnly = validateRecognitionContent([], "Fontos kulcspont");
    assert.deepEqual(validByNoteOnly.recognitionFields, []);
    assert.equal(validByNoteOnly.note, "Fontos kulcspont");

    // syncNoteCards preserves recognition card id & FSRS schedule 1:1
    const t0 = Date.UTC(2026, 4, 15, 10, 0, 0);
    const trained = rate(createSchedule(t0), 3, t0);
    const existing: OcclusionCard[] = [
      {
        id: "rec-card-1",
        noteId: "note-rec-1",
        deckId: "deck-1",
        targetKey: RECOGNITION_TARGET_KEY,
        schedule: trained,
        createdAt: t0,
      },
    ];
    const synced = syncNoteCards(null, [], existing, "deck-1", t0 + 10_000, "note-rec-1", undefined, "recognition");
    assert.equal(synced.normalizedMasks.length, 0);
    assert.equal(synced.nextCards.length, 1);
    assert.equal(synced.nextCards[0]!.id, "rec-card-1");
    assert.equal(synced.nextCards[0]!.targetKey, RECOGNITION_TARGET_KEY);
    assert.deepEqual(synced.nextCards[0]!.schedule, trained);
  });

  it("runs full FSRS-6 review lifecycle for recognition cards and loads legacy v2.1 store.json seamlessly", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 4, 15, 10, 0, 0);
      const svc = createBackendService(dir, { clock: () => now });
      const d = await svc.createDeck({ name: "Ábragyűjtemény" });
      const deckId = d.decks[0]!.id;

      // Reject recognition save with 0 filled fields and no note
      await assert.rejects(
        () =>
          svc.saveNote({
            deckId,
            title: "Üres felismerés",
            mode: "hide-all-guess-one",
            cardMode: "recognition",
            masks: [],
            recognitionFields: [{ label: "Módszer / kontextus", value: "" }],
            image: { base64: PNG_BASE64, width: 400, height: 300 },
          }),
        /legalább egy|jegyzet/i,
      );

      // Save valid 0-mask recognition card
      const saved = await svc.saveNote({
        deckId,
        title: "Minta diagram 1",
        mode: "hide-all-guess-one",
        cardMode: "recognition",
        masks: [],
        recognitionFields: [
          { label: "Módszer / kontextus", value: "Optikai nagyítás" },
          { label: "Látható elemek", value: "Központi tengely, oldalsó rétegek" },
        ],
        note: "Jellegzetes csomópontok a sarkokban.",
        image: { base64: PNG_BASE64, width: 800, height: 600 },
      });

      assert.equal(saved.state.notes.length, 1);
      assert.equal(saved.state.cards.length, 1);
      assert.equal(saved.state.notes[0]!.cardMode, "recognition");
      assert.equal(saved.state.notes[0]!.masks.length, 0);
      const cardId = saved.state.cards[0]!.id;

      // Review & rate with FSRS-6
      const next = await svc.nextReview({ deckId });
      assert.ok(next.item);
      assert.equal(next.item.card.id, cardId);
      assert.equal(next.item.note.cardMode, "recognition");

      const rated = await svc.rateCard({
        cardId,
        rating: 3,
        requestId: "req-rec-1",
        ticketId: next.item.ticketId,
      });
      assert.equal(rated.deduplicated, false);
      const updatedCard = rated.state.cards.find((c) => c.id === cardId)!;
      assert.equal(updatedCard.schedule.reps, 1);
      assert.notEqual(updatedCard.schedule.state, 0);

      // Edit recognition Q&A -> FSRS schedule preserved!
      now += 60_000;
      const edited = await svc.saveNote({
        id: saved.noteId,
        deckId,
        title: "Minta diagram 1 (frissítve)",
        mode: "hide-all-guess-one",
        cardMode: "recognition",
        masks: [],
        recognitionFields: [{ label: "Módszer / kontextus", value: "Optikai + vektoros nézet" }],
        note: "Frissített jegyzet",
      });
      const afterEditCard = edited.state.cards.find((c) => c.id === cardId)!;
      assert.equal(afterEditCard.schedule.reps, 1);
      assert.deepEqual(afterEditCard.schedule, updatedCard.schedule);

      // Legacy v2.1 store.json compatibility (note without cardMode loads cleanly)
      const legacyDir = mkTmpDir();
      try {
        const legacyState: StoreState = {
          version: 1,
          revision: 3,
          settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 },
          aiSettings: { visionModel: null, autoDetectOnPaste: true },
          decks: [{ id: "d-legacy", name: "Régi pakli", newLimit: 20, createdAt: 100, updatedAt: 100 }],
          notes: [
            {
              id: "n-legacy",
              deckId: "d-legacy",
              title: "Régi v2.1 ábra",
              imageId: crypto.randomUUID(),
              imageExt: "png",
              imageMime: "image/png",
              imageWidth: 400,
              imageHeight: 300,
              mode: "hide-all-guess-one",
              masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
              createdAt: 100,
              updatedAt: 100,
            },
          ],
          cards: [
            {
              id: "c-legacy",
              noteId: "n-legacy",
              deckId: "d-legacy",
              targetKey: "mask:m1",
              schedule: createSchedule(100),
              createdAt: 100,
            },
          ],
          logs: [],
          proposals: [],
          pendingImageRemovals: [],
          recentRateRequests: [],
        };
        fs.writeFileSync(path.join(legacyDir, "store.json"), JSON.stringify(legacyState), "utf8");
        const loadedStore = new JsonStore(legacyDir);
        const st = loadedStore.getState();
        assert.equal(st.notes.length, 1);
        assert.equal(resolveCardMode(st.notes[0]!.cardMode), "occlusion");
      } finally {
        fs.rmSync(legacyDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Phase 2B-3: Anki ZIP export for recognition cards (stable GUID, 1x media dedup, XSS escape, MathJax)", () => {
  it("exports recognition cards with io_<cardId> GUID, image-occlusion recognition tag, escaped Q&A, and MathJax preserved", () => {
    const sharedImageId = crypto.randomUUID();
    const state: StoreState = {
      version: 1,
      revision: 2,
      settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 },
      aiSettings: { visionModel: null, autoDetectOnPaste: false },
      decks: [{ id: "d1", name: "Ábragyűjtemény", newLimit: 20, createdAt: 10, updatedAt: 10 }],
      notes: [
        {
          id: "n-rec",
          deckId: "d1",
          title: "Minta diagram <A>",
          imageId: sharedImageId,
          imageExt: "png",
          imageMime: "image/png",
          imageWidth: 640,
          imageHeight: 480,
          mode: "hide-all-guess-one",
          cardMode: "recognition",
          masks: [],
          recognitionFields: [
            { label: "Módszer <kontextus>", value: "Optikai &lt;safe&gt; <script>alert(1)</script>" },
            { label: "Működés / összefüggés", value: "Reakció: \\(\\Delta G < 0\\) és $$\\text{ADP} + P_i \\to \\text{ATP}$$" },
          ],
          note: "Megjegyzés: pH < 7.35",
          createdAt: 10,
          updatedAt: 10,
        },
        {
          id: "n-occ",
          deckId: "d1",
          title: "Ugyanaz a kép maszkkal",
          imageId: sharedImageId,
          imageExt: "png",
          imageMime: "image/png",
          imageWidth: 640,
          imageHeight: 480,
          mode: "hide-all-guess-one",
          masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
          createdAt: 20,
          updatedAt: 20,
        },
      ],
      cards: [
        {
          id: "card-rec-42",
          noteId: "n-rec",
          deckId: "d1",
          targetKey: RECOGNITION_TARGET_KEY,
          schedule: createSchedule(10),
          createdAt: 10,
        },
        {
          id: "card-occ-43",
          noteId: "n-occ",
          deckId: "d1",
          targetKey: "mask:m1",
          schedule: createSchedule(20),
          createdAt: 20,
        },
      ],
      logs: [],
      proposals: [],
      pendingImageRemovals: [],
      recentRateRequests: [],
    };

    const built = buildAnkiExportZip(state, "/virtual", {
      readImage: () => PNG_BYTES,
      now: new Date(Date.UTC(2026, 4, 15, 12, 0, 0)),
    });

    assert.equal(built.cardCount, 2);
    assert.equal(built.mediaCount, 1);
    assert.deepEqual(listZipMediaNames(built.zipBytes), [`media/io_${sharedImageId}.png`]);

    const tsv = parseZipEntryText(built.zipBytes, "anki-import.tsv");
    assert.ok(tsv);
    const dataLines = tsv.trimEnd().split("\n").slice(5);
    assert.equal(dataLines.length, 2);

    const recRow = dataLines[0]!;
    assert.equal(recRow.includes("io_card-rec-42"), true);
    assert.equal(recRow.includes("image-occlusion recognition"), true);
    // Front & back must NOT contain raw unescaped <script>
    assert.equal(recRow.includes("<script>"), false);
    assert.equal(recRow.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
    // Label escaped
    assert.equal(recRow.includes("Módszer &lt;kontextus&gt;"), true);
    // MathJax preserved
    assert.equal(recRow.includes("\\(\\Delta G &lt; 0\\)"), true);
    assert.equal(recRow.includes("\\[\\text{ADP} + P_i \\to \\text{ATP}\\]"), true);
    // Note escaped
    assert.equal(recRow.includes("pH &lt; 7.35"), true);
    // Recognition card should have clean img without SVG occlusion overlay
    assert.equal(recRow.includes("<svg "), false);
    // W3: Recognition Anki front MUST omit note.title, back MUST include note.title
    const recCols = recRow.split("\t");
    assert.equal(recCols[1]!.includes("Minta diagram &lt;A&gt;"), false, "Recognition Anki front must NOT leak note.title");
    assert.equal(recCols[2]!.includes("Minta diagram &lt;A&gt;"), true, "Recognition Anki back must include note.title");
    // Occlusion card still shows title on front
    const occCols = dataLines[1]!.split("\t");
    assert.equal(occCols[1]!.includes("Ugyanaz a kép maszkkal"), true, "Occlusion Anki front keeps note.title");
  });
});

describe("Phase 2B-4: cards.importBatch limits, magic-byte/MIME validation, rollback & externalKey dedup", () => {
  it("validates 1..10 count, 12 MiB total decoded cap, MIME whitelist & magic-byte match, and deduplicates by externalKey", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 4, 15, 12, 0, 0);
      const svc = createBackendService(dir, { clock: () => now });

      // 0 items rejected
      await assert.rejects(() => svc.importBatch({ deckName: "Általános", items: [] }), /1.*10|legalább 1/i);

      // 11 items rejected
      const eleven = Array.from({ length: 11 }, (_, i) => ({
        title: `Ábra ${i}`,
        mimeType: "image/png",
        dataBase64: PNG_BASE64,
      }));
      await assert.rejects(() => svc.importBatch({ deckName: "Általános", items: eleven }), /10/);

      // Disallowed MIME rejected (SVG)
      await assert.rejects(
        () =>
          svc.importBatch({
            deckName: "Általános",
            items: [
              {
                title: "SVG",
                mimeType: "image/svg+xml",
                dataBase64: Buffer.from("<svg></svg>").toString("base64"),
              },
            ],
          }),
        /MIME|formátum|támogatott/i,
      );

      // MIME vs magic-byte mismatch rejected (declares image/png, sends JPEG bytes)
      await assert.rejects(
        () =>
          svc.importBatch({
            deckName: "Általános",
            items: [
              {
                title: "Spoofed",
                mimeType: "image/png",
                dataBase64: JPEG_BASE64,
              },
            ],
          }),
        /MIME|magic|formátum/i,
      );

      // Total decoded size > 12 MiB rejected (3 x ~4.5 MiB valid GIFs = 13.5 MiB > 12 MiB)
      const bigGifBuf = Buffer.concat([GIF_BYTES, Buffer.alloc(4.5 * 1024 * 1024, 0x00)]);
      const bigGifB64 = bigGifBuf.toString("base64");
      await assert.rejects(
        () =>
          svc.importBatch({
            deckName: "Általános",
            items: [
              { title: "Big 1", mimeType: "image/gif", dataBase64: bigGifB64 },
              { title: "Big 2", mimeType: "image/gif", dataBase64: bigGifB64 },
              { title: "Big 3", mimeType: "image/gif", dataBase64: bigGifB64 },
            ],
          }),
        /12 MiB|méret|korlát/i,
      );

      // Verify zero orphan images on disk after rejected batches
      const imagesDir = path.join(dir, "images");
      if (fs.existsSync(imagesDir)) {
        assert.equal(fs.readdirSync(imagesDir).length, 0);
      }

      // Valid batch import with externalKey + intra-batch duplicate dedup
      const res1 = await svc.importBatch({
        deckName: "Ábra Atlasz",
        cardMode: "recognition",
        items: [
          {
            externalKey: "atlas:fig-1",
            title: "Első ábra",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
            recognitionFields: [{ label: "Módszer / kontextus", value: "Minta" }],
            note: "Jelölések a felszínen",
          },
          {
            externalKey: "atlas:fig-1", // duplicate within same batch -> skipped
            title: "Első ábra (dup)",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
          },
          {
            externalKey: "atlas:fig-2",
            title: "Második ábra",
            mimeType: "image/jpeg",
            dataBase64: JPEG_BASE64,
            note: "Bal és jobb oldal",
          },
        ],
      });

      assert.ok(res1.deckId);
      assert.equal(res1.createdCount, 2);
      assert.equal(res1.skippedCount, 1);
      assert.equal(res1.cardIds.length, 2);

      // Re-importing same externalKeys into same deck -> idempotent skip!
      const res2 = await svc.importBatch({
        deckId: res1.deckId,
        cardMode: "recognition",
        items: [
          { externalKey: "atlas:fig-1", title: "Dup 1", mimeType: "image/png", dataBase64: PNG_BASE64 },
          { externalKey: "atlas:fig-2", title: "Dup 2", mimeType: "image/jpeg", dataBase64: JPEG_BASE64 },
          { externalKey: "atlas:fig-3", title: "Harmadik ábra", mimeType: "image/gif", dataBase64: GIF_BASE64 },
        ],
      });
      assert.equal(res2.deckId, res1.deckId);
      assert.equal(res2.createdCount, 1);
      assert.equal(res2.skippedCount, 2);
      assert.equal(res2.cardIds.length, 1);

      // Occlusion mode batch import creates valid editable draft cards
      const resOcc = await svc.importBatch({
        deckId: res1.deckId,
        cardMode: "occlusion",
        items: [
          {
            externalKey: "atlas:occ-1",
            title: "Negyedik ábra",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
          },
        ],
      });
      assert.equal(resOcc.createdCount, 1);
      assert.equal(resOcc.skippedCount, 0);
      assert.equal(resOcc.cardIds.length, 1);

      const snap = await svc.getState();
      assert.equal(snap.notes.length, 4);
      assert.equal(snap.cards.length, 4);
      const occNote = snap.notes.find((n) => n.externalKey === "atlas:occ-1")!;
      assert.equal(resolveCardMode(occNote.cardMode), "occlusion");
      assert.equal(occNote.masks.length, 1);

      // Explicit masks: [] in occlusion mode must still fail MIN_MASKS
      await assert.rejects(
        () =>
          svc.importBatch({
            deckId: res1.deckId,
            cardMode: "occlusion",
            items: [{ title: "Bad occ", mimeType: "image/png", dataBase64: PNG_BASE64, masks: [] }],
          }),
        /legalább 1 maszk/i,
      );

      // Same externalKey in a DIFFERENT deck is allowed
      const resOtherDeck = await svc.importBatch({
        deckName: "Másik Pakli",
        cardMode: "recognition",
        items: [{ externalKey: "atlas:fig-1", title: "Másik pakliban", mimeType: "image/png", dataBase64: PNG_BASE64 }],
      });
      assert.notEqual(resOtherDeck.deckId, res1.deckId);
      assert.equal(resOtherDeck.createdCount, 1);
      assert.equal(resOtherDeck.skippedCount, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers cards.importBatch handler in activate() and rolls back written images on store commit failure", async () => {
    const dir = mkTmpDir();
    try {
      const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
      const ac = new AbortController();
      const mockCtx = {
        dataDirectory: dir,
        signal: ac.signal,
        events: { emit: () => undefined },
        handle: (op: string, fn: (input: unknown) => Promise<unknown>) => {
          handlers.set(op, fn);
          return () => handlers.delete(op);
        },
        registerTools: () => () => undefined,
        registerInstructions: () => () => undefined,
        cleanup: () => undefined,
      } as unknown as Parameters<typeof activate>[0];

      const dispose = activate(mockCtx);
      try {
        const importHandler = handlers.get("cards.importBatch");
        assert.equal(typeof importHandler, "function", "cards.importBatch must be registered in activate()");
        const res = (await importHandler!({
          deckName: "RPC Teszt",
          cardMode: "recognition",
          items: [
            {
              externalKey: "rpc:1",
              title: "RPC Kártya",
              mimeType: "image/png",
              dataBase64: PNG_BASE64,
              recognitionFields: [{ label: "Módszer / kontextus", value: "Áttekintés" }],
            },
          ],
        })) as { deckId: string; createdCount: number; skippedCount: number; cardIds: string[] };
        assert.ok(res.deckId);
        assert.equal(res.createdCount, 1);
        assert.equal(res.skippedCount, 0);
        assert.equal(res.cardIds.length, 1);
      } finally {
        dispose();
      }

      // Rollback test when store.change fails mid-commit
      const rbDir = mkTmpDir();
      try {
        const store = new JsonStore(rbDir);
        const failingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
          change: async () => {
            throw new Error("Simulated disk full");
          },
        }) as JsonStore;
        const svc = createBackendService(rbDir, { store: failingStore });
        await assert.rejects(
          () =>
            svc.importBatch({
              deckName: "Rollback",
              cardMode: "recognition",
              items: [
                { title: "A", mimeType: "image/png", dataBase64: PNG_BASE64 },
                { title: "B", mimeType: "image/jpeg", dataBase64: JPEG_BASE64 },
              ],
            }),
          /Simulated disk full/,
        );
        const imagesDir = path.join(rbDir, "images");
        if (fs.existsSync(imagesDir)) {
          assert.equal(fs.readdirSync(imagesDir).length, 0, "All written images must be rolled back on commit error");
        }
      } finally {
        fs.rmSync(rbDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports updateExisting: true in-place metadata refresh with 100% FSRS-6 schedule preservation, 0 new images, and no-op skip", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 4, 15, 12, 0, 0);
      let changeCount = 0;
      let notifyCount = 0;
      const realStore = new JsonStore(dir);
      const origChange = realStore.change.bind(realStore);
      realStore.change = async <T>(mutator: (draft: StoreState) => T): Promise<T> => {
        changeCount += 1;
        return origChange(mutator);
      };

      const svc = createBackendService(dir, {
        clock: () => now,
        store: realStore,
        onChanged: () => {
          notifyCount += 1;
        },
      });

      // Initial import of FIG01 with truncated/fallback back content
      const initRes = await svc.importBatch({
        deckName: "Ábra Teszt Pakli",
        cardMode: "recognition",
        items: [
          {
            externalKey: "FIG01",
            title: "Ábra 1",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
          },
        ],
      });
      assert.equal(initRes.createdCount, 1);
      assert.equal(initRes.updatedCount, 0);
      assert.equal(initRes.skippedCount, 0);
      assert.equal(initRes.cardIds.length, 1);

      const deckId = initRes.deckId;
      const fig01CardId = initRes.cardIds[0]!;
      const imagesDir = path.join(dir, "images");
      const initialImageFiles = fs.readdirSync(imagesDir).sort();
      assert.equal(initialImageFiles.length, 1);

      // Train FIG01 via FSRS-6 review lifecycle so schedule has non-zero stability, difficulty, reps, state
      const ticket1 = await svc.nextReview({ deckId });
      assert.ok(ticket1.item);
      await svc.rateCard({
        cardId: fig01CardId,
        rating: 3,
        requestId: "req-upd-1",
        ticketId: ticket1.item.ticketId,
      });
      now += 15 * 60 * 1000;
      const ticket2 = await svc.nextReview({ deckId });
      assert.ok(ticket2.item);
      await svc.rateCard({
        cardId: fig01CardId,
        rating: 4,
        requestId: "req-upd-2",
        ticketId: ticket2.item.ticketId,
      });

      const beforeSnap = await svc.getState();
      const beforeNote = beforeSnap.notes.find((n) => n.externalKey === "FIG01")!;
      const beforeCard = beforeSnap.cards.find((c) => c.id === fig01CardId)!;
      assert.equal(beforeCard.schedule.reps, 2);
      assert.equal(beforeCard.schedule.state, 2);
      assert.ok(beforeCard.schedule.stability > 0);
      assert.ok(beforeCard.schedule.difficulty > 0);
      assert.ok(beforeCard.schedule.last_review !== null);
      const savedSchedule = structuredClone(beforeCard.schedule);

      // 1) Default (omitted updateExisting) and explicit updateExisting: false must keep skip behavior unchanged
      const skipDefault = await svc.importBatch({
        deckId,
        cardMode: "recognition",
        items: [
          {
            externalKey: "FIG01",
            title: "Ábra 1 — NEM szabad felülírni",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
            recognitionFields: [{ label: "Módszer / kontextus", value: "Nem menthető default módban" }],
            note: "Ne változzon",
          },
        ],
      });
      assert.equal(skipDefault.createdCount, 0);
      assert.equal(skipDefault.updatedCount, 0);
      assert.equal(skipDefault.skippedCount, 1);
      assert.deepEqual(skipDefault.cardIds, []);

      const skipExplicitFalse = await svc.importBatch({
        deckId,
        cardMode: "recognition",
        updateExisting: false,
        items: [
          {
            externalKey: "FIG01",
            title: "Ábra 1 — false mód",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
            note: "Ne változzon false módban",
          },
        ],
      });
      assert.equal(skipExplicitFalse.createdCount, 0);
      assert.equal(skipExplicitFalse.updatedCount, 0);
      assert.equal(skipExplicitFalse.skippedCount, 1);
      assert.deepEqual(skipExplicitFalse.cardIds, []);

      const afterSkipSnap = await svc.getState();
      assert.equal(afterSkipSnap.notes.find((n) => n.id === beforeNote.id)!.title, "Ábra 1");

      // 2) updateExisting: true updates FIG01 in-place (0 new image for FIG01) AND creates new FIG02 in same batch
      now += 60_000;
      const longValue = "Részletes leírás ".repeat(45).trim(); // > 700 chars
      const richFields = [
        { label: "Módszer / kontextus", value: "Optikai mintaelemzés (40x)" },
        { label: "Fő komponensek", value: longValue },
        { label: "Rétegződés", value: "Külső és belső sáv elkülönül" },
        { label: "Jellegzetes mintázat", value: "Szabályos rácsos elrendezés" },
        { label: "Összehasonlítás", value: "Kontrasztos határvonal" },
        { label: "Összefoglaló pont", value: "Ábra 1 kulcsazonosítói" },
      ];
      const notifyBeforeUpdate = notifyCount;
      const updateRes = await svc.importBatch({
        deckId,
        cardMode: "recognition",
        updateExisting: true,
        items: [
          {
            externalKey: "FIG01",
            title: "Ábra 1 — teljes leírás",
            mimeType: "image/jpeg",
            dataBase64: JPEG_BASE64,
            recognitionFields: richFields,
            note: "Kibővített háttérjegyzet az 1. ábrához.",
          },
          {
            externalKey: "FIG02",
            title: "Ábra 2 — új elem",
            mimeType: "image/gif",
            dataBase64: GIF_BASE64,
            recognitionFields: [{ label: "Módszer / kontextus", value: "Szkennelés" }],
          },
        ],
      });

      assert.equal(updateRes.deckId, deckId);
      assert.equal(updateRes.updatedCount, 1);
      assert.equal(updateRes.createdCount, 1);
      assert.equal(updateRes.skippedCount, 0);
      assert.equal(updateRes.cardIds.length, 2);
      assert.equal(updateRes.cardIds[0], fig01CardId);
      assert.ok(notifyCount > notifyBeforeUpdate);

      const afterUpdateSnap = await svc.getState();
      assert.equal(afterUpdateSnap.notes.length, 2);
      assert.equal(afterUpdateSnap.cards.length, 2);

      const updatedNote = afterUpdateSnap.notes.find((n) => n.externalKey === "FIG01")!;
      assert.equal(updatedNote.id, beforeNote.id);
      assert.equal(updatedNote.imageId, beforeNote.imageId);
      assert.equal(updatedNote.imageExt, beforeNote.imageExt);
      assert.equal(updatedNote.imageMime, beforeNote.imageMime);
      assert.deepEqual(updatedNote.masks, beforeNote.masks);
      assert.equal(updatedNote.createdAt, beforeNote.createdAt);
      assert.ok(updatedNote.updatedAt > beforeNote.updatedAt);
      assert.equal(updatedNote.title, "Ábra 1 — teljes leírás");
      assert.equal(updatedNote.note, "Kibővített háttérjegyzet az 1. ábrához.");
      assert.deepEqual(updatedNote.recognitionFields, richFields);

      // 100% FSRS-6 schedule preservation
      const updatedCard = afterUpdateSnap.cards.find((c) => c.id === fig01CardId)!;
      assert.deepEqual(updatedCard.schedule, savedSchedule);

      // Only 1 new image file written (for FIG02), 0 new image files for FIG01
      const afterUpdateImageFiles = fs.readdirSync(imagesDir).sort();
      assert.equal(afterUpdateImageFiles.length, 2);
      assert.ok(afterUpdateImageFiles.includes(initialImageFiles[0]!));

      // 3) Identical re-import with updateExisting: true -> skippedCount: 1, updatedCount: 0, 0 store writes & 0 image writes
      now += 60_000;
      const changesBeforeNoop = changeCount;
      const notifyBeforeNoop = notifyCount;
      const revisionBeforeNoop = afterUpdateSnap.revision;
      const updatedAtBeforeNoop = updatedNote.updatedAt;

      const noopRes = await svc.importBatch({
        deckId,
        cardMode: "recognition",
        updateExisting: true,
        items: [
          {
            externalKey: "FIG01",
            title: "Ábra 1 — teljes leírás",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
            recognitionFields: richFields,
            note: "Kibővített háttérjegyzet az 1. ábrához.",
          },
        ],
      });
      assert.equal(noopRes.createdCount, 0);
      assert.equal(noopRes.updatedCount, 0);
      assert.equal(noopRes.skippedCount, 1);
      assert.deepEqual(noopRes.cardIds, []);
      assert.equal(changeCount, changesBeforeNoop, "No-op updateExisting must perform 0 store writes");
      assert.equal(notifyCount, notifyBeforeNoop, "No-op updateExisting must not emit changed event");
      assert.equal(fs.readdirSync(imagesDir).length, 2, "No-op updateExisting must write 0 image files");
      const afterNoopSnap = await svc.getState();
      assert.equal(afterNoopSnap.revision, revisionBeforeNoop);
      assert.equal(afterNoopSnap.notes.find((n) => n.id === beforeNote.id)!.updatedAt, updatedAtBeforeNoop);

      // 4) Validation errors on updateExisting: true reject cleanly with 0 mutations
      await assert.rejects(
        () =>
          svc.importBatch({
            deckId,
            cardMode: "recognition",
            updateExisting: "yes" as unknown as boolean,
            items: [{ externalKey: "FIG01", title: "Ábra 1", mimeType: "image/png", dataBase64: PNG_BASE64 }],
          }),
        /updateExisting|logikai|boolean/i,
      );
      await assert.rejects(
        () =>
          svc.importBatch({
            deckId,
            cardMode: "recognition",
            updateExisting: true,
            items: [
              {
                externalKey: "FIG01",
                title: "A".repeat(201),
                mimeType: "image/png",
                dataBase64: PNG_BASE64,
                note: "Túl hosszú cím",
              },
            ],
          }),
        /címe|200/i,
      );
      await assert.rejects(
        () =>
          svc.importBatch({
            deckId,
            cardMode: "recognition",
            updateExisting: true,
            items: [
              {
                externalKey: "FIG01",
                title: "Ábra 1",
                mimeType: "image/png",
                dataBase64: PNG_BASE64,
                recognitionFields: Array.from({ length: 21 }, (_, idx) => ({
                  label: `Mező ${idx + 1}`,
                  value: "Érték",
                })),
              },
            ],
          }),
        /20|szempontmező/i,
      );

      // 5) Occlusion note with 2 masks: updateExisting: true updates title/note, keeps masks & both cards' FSRS schedules
      const occInit = await svc.importBatch({
        deckId,
        cardMode: "occlusion",
        items: [
          {
            externalKey: "FIG-OCC-01",
            title: "Kitakarásos ábra 1",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
            masks: [
              { id: "m-a", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0, label: "Elem A" },
              { id: "m-b", kind: "rect", x: 0.5, y: 0.5, w: 0.2, h: 0.2, groupId: null, order: 1, label: "Elem B" },
            ],
            note: "Régi jegyzet",
          },
        ],
      });
      assert.equal(occInit.createdCount, 1);
      assert.equal(occInit.cardIds.length, 2);
      const imageCountBeforeOccUpdate = fs.readdirSync(imagesDir).length;
      const occBeforeNote = (await svc.getState()).notes.find((n) => n.externalKey === "FIG-OCC-01")!;
      const occBeforeCards = (await svc.getState()).cards.filter((c) => c.noteId === occBeforeNote.id);

      now += 60_000;
      const occUpd = await svc.importBatch({
        deckId,
        cardMode: "occlusion",
        updateExisting: true,
        items: [
          {
            externalKey: "FIG-OCC-01",
            title: "Kitakarásos ábra 1 — frissítve",
            mimeType: "image/png",
            dataBase64: PNG_BASE64,
            note: "Új jegyzet",
          },
        ],
      });
      assert.equal(occUpd.createdCount, 0);
      assert.equal(occUpd.updatedCount, 1);
      assert.equal(occUpd.skippedCount, 0);
      assert.deepEqual(
        [...occUpd.cardIds].sort(),
        occBeforeCards.map((c) => c.id).sort(),
      );
      assert.equal(fs.readdirSync(imagesDir).length, imageCountBeforeOccUpdate);
      const occAfterSnap = await svc.getState();
      const occAfterNote = occAfterSnap.notes.find((n) => n.id === occBeforeNote.id)!;
      assert.equal(occAfterNote.title, "Kitakarásos ábra 1 — frissítve");
      assert.equal(occAfterNote.note, "Új jegyzet");
      assert.equal(occAfterNote.imageId, occBeforeNote.imageId);
      assert.deepEqual(occAfterNote.masks, occBeforeNote.masks);
      for (const oldC of occBeforeCards) {
        const curC = occAfterSnap.cards.find((c) => c.id === oldC.id)!;
        assert.deepEqual(curC.schedule, oldC.schedule);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
