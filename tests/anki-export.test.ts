import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { buildZipStore, crc32, MAX_EXPORT_ZIP_BYTES, validateZipEntryName } from "../src/zip-writer.ts";
import {
  buildAnkiExportZip,
  buildExportFilename,
  escapeTsvField,
  renderAnkiText,
} from "../src/anki-export.ts";
import { createBackendService } from "../src/backend.ts";
import type { OcclusionMask, StoreState } from "../src/types.ts";

// Independent IEEE 802.3 CRC-32 for test verification (do not trust implementation under test)
function independentCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let b = 0; b < 8; b++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  crc: number;
  method: number;
  flags: number;
  versionMadeBy: number;
  externalAttr: number;
  dosTime: number;
  dosDate: number;
}

// Real binary PKWARE ZIP parser: parses EOCD -> Central Directory -> Local File Headers
function parseZipBinary(zip: Uint8Array): ParsedZipEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });

  // Locate EOCD at end (no comment in our archives, scan backwards defensively)
  let eocdOffset = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, "EOCD signature 0x06054b50 not found");

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  assert.equal(cdOffset + cdSize, eocdOffset, "CD must end exactly at EOCD");

  const results: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, `CDH[${i}] signature mismatch`);
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const dosTime = view.getUint16(cursor + 12, true);
    const dosDate = view.getUint16(cursor + 14, true);
    const crc = view.getUint32(cursor + 16, true);
    const compSize = view.getUint32(cursor + 20, true);
    const uncompSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttr = view.getUint32(cursor + 38, true);
    const lfhOffset = view.getUint32(cursor + 42, true);

    const cdName = decoder.decode(zip.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    // Cross-verify Local File Header
    assert.equal(view.getUint32(lfhOffset, true), 0x04034b50, `LFH[${i}] signature mismatch`);
    const lfhFlags = view.getUint16(lfhOffset + 6, true);
    const lfhMethod = view.getUint16(lfhOffset + 8, true);
    const lfhCrc = view.getUint32(lfhOffset + 14, true);
    const lfhCompSize = view.getUint32(lfhOffset + 18, true);
    const lfhUncompSize = view.getUint32(lfhOffset + 22, true);
    const lfhNameLen = view.getUint16(lfhOffset + 26, true);
    const lfhExtraLen = view.getUint16(lfhOffset + 28, true);
    const lfhName = decoder.decode(zip.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen));

    assert.equal(lfhName, cdName);
    assert.equal(lfhFlags, flags);
    assert.equal(lfhMethod, method);
    assert.equal(lfhCrc, crc);
    assert.equal(lfhCompSize, compSize);
    assert.equal(lfhUncompSize, uncompSize);
    assert.equal(compSize, uncompSize, "STORE method requires compSize === uncompSize");

    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = zip.subarray(dataStart, dataStart + uncompSize);
    assert.equal(crc, independentCrc32(data), `CRC-32 mismatch for ${cdName}`);

    results.push({
      name: cdName,
      data,
      crc,
      method,
      flags,
      versionMadeBy,
      externalAttr,
      dosTime,
      dosDate,
    });
  }

  assert.equal(cursor, cdOffset + cdSize);
  return results;
}

// RFC-4180 TSV row parser (expects single physical line per row)
function parseTsvLine(line: string): string[] {
  const fields: string[] = [];
  let i = 0;
  while (i <= line.length) {
    if (line[i] === '"') {
      i += 1;
      let val = "";
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            val += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          val += line[i]!;
          i += 1;
        }
      }
      fields.push(val);
      if (i === line.length) break;
      assert.equal(line[i], "\t", `Expected tab separator after quoted field at ${i}`);
      i += 1;
    } else {
      const nextTab = line.indexOf("\t", i);
      if (nextTab === -1) {
        fields.push(line.slice(i));
        break;
      }
      fields.push(line.slice(i, nextTab));
      i = nextTab + 1;
    }
  }
  return fields;
}

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "io-anki-test-"));
}

describe("EARS-03: 0-dep ZIP STORE binary format, IEEE CRC-32 & security guards", () => {
  it("computes standard IEEE 802.3 CRC-32 and builds binary-valid UTF-8 STORE ZIP", () => {
    assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);

    const enc = new TextEncoder();
    const zip = buildZipStore(
      [
        { name: "anki-import.tsv", data: enc.encode("árvíztűrő tükörfúrógép\n") },
        { name: "media/kép-1.png", data: PNG_BYTES },
      ],
      { mtime: new Date(Date.UTC(2026, 4, 15, 14, 30, 20)) },
    );

    const parsed = parseZipBinary(zip);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.name, "anki-import.tsv");
    assert.equal(new TextDecoder().decode(parsed[0]!.data), "árvíztűrő tükörfúrógép\n");
    assert.equal(parsed[0]!.method, 0);
    assert.equal(parsed[0]!.flags & 0x0800, 0x0800);
    assert.equal(parsed[0]!.versionMadeBy, 20);
    assert.equal(parsed[0]!.externalAttr, 0);

    assert.equal(parsed[1]!.name, "media/kép-1.png");
    assert.deepEqual(Buffer.from(parsed[1]!.data), PNG_BYTES);
    assert.equal(parsed[1]!.versionMadeBy, 20);
    assert.equal(parsed[1]!.externalAttr, 0);

    // DOS year clamping: < 1980 clamps to 1980 (offset 0), > 2107 clamps to 2107 (offset 127)
    const oldZip = buildZipStore([{ name: "a.txt", data: enc.encode("x") }], {
      mtime: new Date(Date.UTC(1970, 0, 1, 0, 0, 0)),
    });
    const oldYear = ((parseZipBinary(oldZip)[0]!.dosDate >>> 9) & 0x7f) + 1980;
    assert.equal(oldYear, 1980);

    const farZip = buildZipStore([{ name: "a.txt", data: enc.encode("x") }], {
      mtime: new Date(Date.UTC(2200, 11, 31, 23, 59, 58)),
    });
    const farYear = ((parseZipBinary(farZip)[0]!.dosDate >>> 9) & 0x7f) + 1980;
    assert.equal(farYear, 2107);
  });

  it("rejects path traversal, drive prefixes, control chars, case-insensitive duplicates, and maxBytes overflow", () => {
    const badNames = [
      "",
      "/abs.txt",
      "../escape.txt",
      "media/../escape.txt",
      "./dot.txt",
      "media/./dot.txt",
      "media//empty.txt",
      "media\\win.txt",
      "C:/windows/file.txt",
      "C:relative.txt",
      "bad\x00nul.txt",
      "bad\nline.txt",
      "bad\x7fdel.txt",
      "a".repeat(256),
    ];
    for (const bad of badNames) {
      assert.throws(() => validateZipEntryName(bad), `Expected rejection for: ${JSON.stringify(bad)}`);
    }

    assert.throws(
      () =>
        buildZipStore([
          { name: "Media/a.png", data: PNG_BYTES },
          { name: "media/a.png", data: PNG_BYTES },
        ]),
      /duplik/i,
    );

    // Pre-allocation maxBytes cap
    assert.throws(
      () => buildZipStore([{ name: "big.bin", data: new Uint8Array(1024) }], { maxBytes: 500 }),
      /méret|korlát|limit/i,
    );

    // maxBytes > 0xFFFFFFFF is clamped safely (does not throw for small valid ZIP)
    const clampedZip = buildZipStore([{ name: "ok.txt", data: new Uint8Array([1, 2, 3]) }], {
      maxBytes: 0x1_0000_0000 + 100,
    });
    assert.equal(parseZipBinary(clampedZip).length, 1);
    assert.equal(MAX_EXPORT_ZIP_BYTES, 50 * 1024 * 1024);
  });
});

describe("EARS-04: Anki TSV headers, stable GUID, HTML-escape, single-pass MathJax & SVG overlay", () => {
  it("escapes HTML before MathJax, handles single-pass \\$, preserves currency, and avoids <br> inside multiline math", () => {
    assert.equal(renderAnkiText("pH < 7.35 & CO2 > 45"), "pH &lt; 7.35 &amp; CO2 &gt; 45");
    assert.equal(
      renderAnkiText('<script>alert("xss")</script>'),
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );
    // Currency preserved
    assert.equal(renderAnkiText("Ár: $5 és $10"), "Ár: $5 és $10");
    // Single-pass escaped dollar sign: \$x\$ MUST NOT become \(x\)
    assert.equal(renderAnkiText("\\$x\\$"), "$x$");
    assert.equal(renderAnkiText("\\$100 és $a + b$"), "$100 és \\(a + b\\)");
    // Inline math with < escaped before MathJax
    assert.equal(renderAnkiText("Feltétel: $x < 5$"), "Feltétel: \\(x &lt; 5\\)");
    // Multiline display math keeps spaces inside \[...\] while outside newlines become <br>
    const multi = renderAnkiText("Cím\n$$\n\\frac{a}{b}\n+ c\n$$\nMegjegyzés");
    assert.equal(multi, "Cím<br>\\[ \\frac{a}{b} + c \\]<br>Megjegyzés");
    assert.equal(multi.includes("<br>\\["), true);
    const mathBlock = multi.slice(multi.indexOf("\\["), multi.indexOf("\\]") + 2);
    assert.equal(mathBlock.includes("<br>"), false, "Multiline math must NOT contain <br>");
    // Tabs stripped/replaced
    assert.equal(renderAnkiText("a\tb\r\nc").includes("\t"), false);
    assert.equal(escapeTsvField('a"b\tc\nd'), '"a""b c d"');
  });

  it("exports rect, polygon, and grouped masks in both modes with 5 TSV headers, stable GUIDs, and preserveAspectRatio=none", () => {
    const imageId = crypto.randomUUID();
    const deckId = "deck-1";
    const note1Id = "note-hide-all";
    const note2Id = "note-hide-one";
    const masks1: OcclusionMask[] = [
      {
        id: "m1",
        kind: "rect",
        x: 0.1,
        y: 0.2,
        w: 0.3,
        h: 0.15,
        groupId: "g1",
        order: 0,
        label: "Első <régió> $x < 1$",
        note: "Megjegyzés\n$$\na + b\n$$",
      },
      {
        id: "m2",
        kind: "rect",
        x: 0.5,
        y: 0.2,
        w: 0.2,
        h: 0.15,
        groupId: "g1",
        order: 1,
        label: "Második csoporttag",
      },
      {
        id: "m3",
        kind: "polygon",
        points: [
          { x: 0.1, y: 0.6 },
          { x: 0.4, y: 0.6 },
          { x: 0.25, y: 0.9 },
        ],
        groupId: null,
        order: 2,
        label: "Poligon \\$50",
      },
    ];
    const masks2: OcclusionMask[] = [
      { id: "n1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0, label: "A" },
      { id: "n2", kind: "rect", x: 0.6, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 1, label: "B" },
    ];

    const state: StoreState = {
      version: 1,
      revision: 1,
      settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 },
      aiSettings: { visionModel: null, autoDetectOnPaste: false },
      decks: [{ id: deckId, name: "Földrajz::Európa", newLimit: 20, createdAt: 100, updatedAt: 100 }],
      notes: [
        {
          id: note1Id,
          deckId,
          title: "Ábra <1> $E=mc^2$",
          imageId,
          imageExt: "png",
          imageMime: "image/png",
          imageWidth: 800,
          imageHeight: 600,
          mode: "hide-all-guess-one",
          masks: masks1,
          createdAt: 100,
          updatedAt: 100,
        },
        {
          id: note2Id,
          deckId,
          title: "Ábra 2",
          imageId,
          imageExt: "png",
          imageMime: "image/png",
          imageWidth: 800,
          imageHeight: 600,
          mode: "hide-one-guess-one",
          masks: masks2,
          createdAt: 200,
          updatedAt: 200,
        },
      ],
      cards: [
        {
          id: "card-group-1",
          noteId: note1Id,
          deckId,
          targetKey: "group:g1",
          schedule: {
            due: 0,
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
          createdAt: 100,
        },
        {
          id: "card-poly-1",
          noteId: note1Id,
          deckId,
          targetKey: "mask:m3",
          schedule: {
            due: 0,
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
          createdAt: 101,
        },
        {
          id: "card-hide-one-a",
          noteId: note2Id,
          deckId,
          targetKey: "mask:n1",
          schedule: {
            due: 0,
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
          createdAt: 200,
        },
      ],
      logs: [],
      proposals: [],
      pendingImageRemovals: [],
      recentRateRequests: [],
    };

    const result = buildAnkiExportZip(state, "/virtual", {
      readImage: () => PNG_BYTES,
      now: new Date(Date.UTC(2026, 4, 15, 12, 0, 0)),
    });

    assert.equal(result.cardCount, 3);
    assert.equal(result.noteCount, 2);
    assert.equal(result.mediaCount, 1);

    const entries = parseZipBinary(result.zipBytes);
    const byName = new Map(entries.map((e) => [e.name, e]));
    assert.equal(byName.has("anki-import.tsv"), true);
    assert.equal(byName.has("README-ANKI.txt"), true);
    assert.equal(byName.has(`media/io_${imageId}.png`), true);
    // 1x media deduplication across 2 notes & 3 cards sharing the same imageId
    assert.equal(entries.filter((e) => e.name.startsWith("media/")).length, 1);

    const tsv = new TextDecoder().decode(byName.get("anki-import.tsv")!.data);
    assert.equal(tsv.startsWith("\uFEFF"), false, "Must not include UTF-8 BOM");
    const lines = tsv.trimEnd().split("\n");
    assert.deepEqual(lines.slice(0, 5), [
      "#separator:tab",
      "#html:true",
      "#guid column:1",
      "#deck column:4",
      "#tags column:5",
    ]);
    assert.equal(tsv.includes("#notetype:"), false, "Must omit #notetype: for localized Anki");
    assert.equal(lines.length, 5 + 3, "Exactly 5 header lines + 1 physical line per card");

    // Row 1: grouped target in hide-all-guess-one
    const row1 = parseTsvLine(lines[5]!);
    assert.equal(row1.length, 5);
    assert.equal(row1[0], "io_card-group-1");
    assert.equal(row1[3], "Földrajz::Európa");
    assert.equal(row1[4], "image-occlusion io-hide-all");
    assert.equal(row1[1]!.includes('preserveAspectRatio="none"'), true);
    assert.equal(row1[1]!.includes('viewBox="0 0 800 600"'), true);
    assert.equal(row1[1]!.includes(`src="io_${imageId}.png"`), true);
    assert.equal(row1[1]!.includes("Ábra &lt;1&gt; \\(E=mc^2\\)"), true);
    // Both grouped rects are orange target; polygon is yellow occluded
    assert.equal((row1[1]!.match(/#ea580c/g) ?? []).length, 2);
    assert.equal((row1[1]!.match(/#ca8a04/g) ?? []).length, 1);
    assert.equal(row1[1]!.includes("<polygon "), true);
    // Back reveals group targets in green, keeps yellow occluded polygon, shows escaped labels & multiline math
    assert.equal((row1[2]!.match(/#22c55e/g) ?? []).length, 2);
    assert.equal((row1[2]!.match(/#ca8a04/g) ?? []).length, 1);
    assert.equal(row1[2]!.includes("Első &lt;régió&gt; \\(x &lt; 1\\)"), true);
    assert.equal(row1[2]!.includes("Második csoporttag"), true);
    assert.equal(row1[2]!.includes("\\[ a + b \\]"), true);

    // Row 3: hide-one-guess-one skips non-target mask (0 yellow occluded masks)
    const row3 = parseTsvLine(lines[7]!);
    assert.equal(row3[0], "io_card-hide-one-a");
    assert.equal(row3[4], "image-occlusion io-hide-one");
    assert.equal((row3[1]!.match(/#ea580c/g) ?? []).length, 1);
    assert.equal((row3[1]!.match(/#ca8a04/g) ?? []).length, 0);
    assert.equal((row3[2]!.match(/#22c55e/g) ?? []).length, 1);
    assert.equal((row3[2]!.match(/#ca8a04/g) ?? []).length, 0);

    // W1: Active review SVG fills are 100% opaque (#f97316 / #facc15); revealed target stays translucent
    assert.equal(row1[1]!.includes('fill="#f97316"'), true, "Target fill must be opaque #f97316");
    assert.equal(row1[1]!.includes('fill="#facc15"'), true, "Occluded fill must be opaque #facc15");
    assert.equal(row1[1]!.includes("rgba(249,115,22"), false, "Target fill must NOT be translucent rgba");
    assert.equal(row1[1]!.includes("rgba(250,204,21"), false, "Occluded fill must NOT be translucent rgba");
    assert.equal(row1[2]!.includes('fill="rgba(34,197,94,0.16)"'), true, "Revealed target must stay translucent");
  });

  it("W2: exports shared occlusion note.note on Anki back even when masks have 0 per-mask label/note annotations", () => {
    const imageId = crypto.randomUUID();
    const state: StoreState = {
      version: 1,
      revision: 1,
      settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 },
      aiSettings: { visionModel: null, autoDetectOnPaste: false },
      decks: [{ id: "d1", name: "Deck A", newLimit: 20, createdAt: 1, updatedAt: 1 }],
      notes: [
        {
          id: "n1",
          deckId: "d1",
          title: "Diagram Shared Note",
          imageId,
          imageExt: "png",
          imageMime: "image/png",
          imageWidth: 400,
          imageHeight: 300,
          mode: "hide-all-guess-one",
          masks: [{ id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
          note: "Shared card explanation pH < 7.4",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      cards: [
        {
          id: "c1",
          noteId: "n1",
          deckId: "d1",
          targetKey: "mask:m1",
          schedule: {
            due: 0,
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
        },
      ],
      logs: [],
      proposals: [],
      pendingImageRemovals: [],
      recentRateRequests: [],
    };
    const res = buildAnkiExportZip(state, "/virtual", { readImage: () => PNG_BYTES });
    const entries = parseZipBinary(res.zipBytes);
    const tsv = new TextDecoder().decode(entries.find((e) => e.name === "anki-import.tsv")!.data);
    const row = parseTsvLine(tsv.trimEnd().split("\n")[5]!);
    assert.equal(row[1]!.includes("Shared card explanation"), false, "Front must not reveal shared note");
    assert.equal(row[2]!.includes("Shared card explanation pH &lt; 7.4"), true, "Back must display shared note even with 0 mask annotations");
  });

  it("filters orphan cards BEFORE empty check and enforces incremental byte budget after EVERY readOwnedImage", () => {
    const img1 = crypto.randomUUID();
    const img2 = crypto.randomUUID();
    const img3 = crypto.randomUUID();
    const baseSchedule = {
      due: 0,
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

    // Orphan-only deck must reject with empty error
    const orphanOnlyState: StoreState = {
      version: 1,
      revision: 1,
      settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, defaultNewLimit: 20 },
      aiSettings: { visionModel: null, autoDetectOnPaste: false },
      decks: [{ id: "d1", name: "Árva pakli", newLimit: 20, createdAt: 1, updatedAt: 1 }],
      notes: [],
      cards: [{ id: "orphan-card", noteId: "missing-note", deckId: "d1", targetKey: "mask:m1", schedule: baseSchedule, createdAt: 1 }],
      logs: [],
      proposals: [],
      pendingImageRemovals: [],
      recentRateRequests: [],
    };
    assert.throws(
      () => buildAnkiExportZip(orphanOnlyState, "/virtual", { deckId: "d1", readImage: () => PNG_BYTES }),
      /nincs exportálható|üres/i,
    );

    // Incremental byte-budget guard: 3 notes with 3 distinct 5000 B images, budget 10000 B allows TSV+README+1st image (~9 KB),
    // Image #2 pushes total over budget (~14 KB) -> MUST throw immediately and NEVER read image #3!
    const multiImageState: StoreState = {
      ...orphanOnlyState,
      notes: [img1, img2, img3].map((imageId, idx) => ({
        id: `n-${idx}`,
        deckId: "d1",
        title: `Ábra ${idx}`,
        imageId,
        imageExt: "png" as const,
        imageMime: "image/png" as const,
        imageWidth: 100,
        imageHeight: 100,
        mode: "hide-all-guess-one" as const,
        masks: [{ id: `m-${idx}`, kind: "rect" as const, x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0 }],
        createdAt: idx + 1,
        updatedAt: idx + 1,
      })),
      cards: [
        { id: "c-0", noteId: "n-0", deckId: "d1", targetKey: "mask:m-0", schedule: baseSchedule, createdAt: 1 },
        { id: "c-1", noteId: "n-1", deckId: "d1", targetKey: "mask:m-1", schedule: baseSchedule, createdAt: 2 },
        { id: "c-2", noteId: "n-2", deckId: "d1", targetKey: "mask:m-2", schedule: baseSchedule, createdAt: 3 },
        // Plus an orphan card that must be ignored
        { id: "c-orphan", noteId: "missing", deckId: "d1", targetKey: "mask:x", schedule: baseSchedule, createdAt: 4 },
      ],
    };

    const readOrder: string[] = [];
    assert.throws(
      () =>
        buildAnkiExportZip(multiImageState, "/virtual", {
          maxZipBytes: 10_000,
          readImage: (id) => {
            readOrder.push(id);
            return Buffer.alloc(5000, 0x42);
          },
        }),
      /korlát|méret|paklinként/i,
    );
    assert.equal(readOrder.length, 2, "Incremental budget guard must stop before reading image #3");
    assert.deepEqual(readOrder, [img1, img2]);
  });
});

describe("EARS-05: export-anki RPC integration, filename sanitization & error handling", () => {
  it("exports selected deck and all decks via createBackendService.exportAnki with 1x media dedup", async () => {
    const dir = mkTmpDir();
    try {
      const now = Date.UTC(2026, 4, 15, 10, 0, 0);
      const svc = createBackendService(dir, { clock: () => now });

      const s1 = await svc.createDeck({ name: "Fizika::Optika (Árvíztűrő)" });
      const deck1Id = s1.decks[0]!.id;
      const s2 = await svc.createDeck({ name: "CON" });
      const deck2Id = s2.decks[1]!.id;

      await svc.saveNote({
        deckId: deck1Id,
        title: "Fénytörés",
        mode: "hide-all-guess-one",
        masks: [
          { id: "m1", kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.2, groupId: null, order: 0, label: "Beesési szög" },
          { id: "m2", kind: "rect", x: 0.5, y: 0.5, w: 0.2, h: 0.2, groupId: null, order: 1, label: "Törési szög" },
        ],
        image: { base64: PNG_BASE64, width: 640, height: 480 },
      });

      await svc.saveNote({
        deckId: deck2Id,
        title: "Másik ábra",
        mode: "hide-one-guess-one",
        masks: [{ id: "m3", kind: "rect", x: 0.2, y: 0.2, w: 0.3, h: 0.3, groupId: null, order: 0 }],
        image: { base64: PNG_BASE64, width: 320, height: 240 },
      });

      // Selected deck export
      const resDeck = await svc.exportAnki({ deckId: deck1Id });
      assert.equal(resDeck.mime, "application/zip");
      assert.equal(resDeck.filename, "image-occlusion-fizika-optika-arvizturo-anki.zip");
      assert.equal(resDeck.cardCount, 2);
      assert.equal(resDeck.noteCount, 1);
      assert.equal(resDeck.mediaCount, 1);
      const deckZipBytes = Buffer.from(resDeck.base64, "base64");
      assert.equal(resDeck.bytes, deckZipBytes.byteLength);
      const deckEntries = parseZipBinary(deckZipBytes);
      assert.equal(deckEntries.filter((e) => e.name.startsWith("media/")).length, 1);
      assert.equal(deckEntries.some((e) => e.name === "README-ANKI.txt"), true);

      // Reserved Windows device name deck -> safe slug
      const resReserved = await svc.exportAnki({ deckId: deck2Id });
      assert.equal(resReserved.filename, "image-occlusion-pakli-anki.zip");

      // All decks export
      const resAll = await svc.exportAnki({});
      assert.equal(resAll.filename, "image-occlusion-osszes-pakli-anki.zip");
      assert.equal(resAll.cardCount, 3);
      assert.equal(resAll.noteCount, 2);
      assert.equal(resAll.mediaCount, 2);

      // Non-existent deck and empty deck throw clean errors
      await assert.rejects(() => svc.exportAnki({ deckId: "non-existent" }), /pakli nem található/i);
      const s3 = await svc.createDeck({ name: "Üres pakli" });
      const emptyDeckId = s3.decks[2]!.id;
      await assert.rejects(() => svc.exportAnki({ deckId: emptyDeckId }), /nincs exportálható|üres/i);

      // Pure filename sanitization check
      assert.equal(buildExportFilename(), "image-occlusion-osszes-pakli-anki.zip");
      assert.equal(buildExportFilename("AUX"), "image-occlusion-pakli-anki.zip");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
