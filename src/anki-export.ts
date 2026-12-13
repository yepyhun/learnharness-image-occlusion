import { getMaskTargetKey, getMaskVisibility } from "./geometry.ts";
import { readOwnedImage, UUID_RE } from "./image-store.ts";
import type {
  ImageExt,
  OcclusionCard,
  OcclusionDeck,
  OcclusionMask,
  OcclusionNote,
  StoreState,
} from "./types.ts";
import {
  buildZipStore,
  computeZipEntrySize,
  MAX_EXPORT_ZIP_BYTES,
  MAX_ZIP32_BYTES,
  ZIP_EOCD_BYTES,
  type ZipStoreEntry,
} from "./zip-writer.ts";

const VALID_EXTS = new Set<ImageExt>(["png", "jpg", "webp", "gif"]);
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const textEncoder = new TextEncoder();

const ANKI_TSV_HEADERS = [
  "#separator:tab",
  "#html:true",
  "#guid column:1",
  "#deck column:4",
  "#tags column:5",
].join("\n");

const README_ANKI_CONTENT = [
  "Képkitakarás (Image Occlusion) — Anki import útmutató",
  "=====================================================",
  "",
  "1. Csomagold ki ezt a ZIP fájlt.",
  "2. Másold át a media/ mappában található összes képfájlt (io_<uuid>.<ext>) az Anki profilod",
  "   collection.media mappájába:",
  "   - Windows: %APPDATA%\\Anki2\\<Profilnév>\\collection.media",
  "   - macOS:   ~/Library/Application Support/Anki2/<Profilnév>/collection.media",
  "   - Linux:   ~/.local/share/Anki2/<Profilnév>/collection.media",
  "3. Az Anki asztali alkalmazásban válaszd a Fájl -> Importálás menüpontot, majd nyisd meg az",
  "   anki-import.tsv fájlt (tabulátorral elválasztott, HTML engedélyezve, Basic/Alap kártyatípus).",
  "",
  "Újraexportálásnál a stabil GUID (io_<cardId>) megőrzi a meglévő Anki kártyák ütemezését.",
  "",
].join("\n");

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isSpaceOrNewline(ch: string | undefined): boolean {
  return ch === " " || ch === "\n" || ch === "\t";
}

/**
 * Single-pass Anki text renderer:
 * 1. Normalizes CRLF/CR to LF and tabs to spaces.
 * 2. Escapes HTML FIRST (so `pH < 7.35` -> `pH &lt; 7.35` and `<script>` is neutralized).
 * 3. Scans in a SINGLE pass:
 *    - `\$` -> literal `$` (never re-scanned as math delimiter).
 *    - `$$...$$` -> `\[...\]` with internal newlines converted to spaces (never `<br>`).
 *    - `$...$` -> `\(...\)` respecting currency rules (`$5 és $10` preserved) and space for internal newlines.
 *    - Outside newlines -> `<br>`.
 */
export function renderAnkiText(raw: string): string {
  if (!raw) return "";
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/\t/g, " ");
  const escaped = escapeHtml(normalized);
  const len = escaped.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const ch = escaped[i]!;

    // Escaped literal dollar sign outside math: \$ -> $
    if (ch === "\\" && escaped[i + 1] === "$") {
      out += "$";
      i += 2;
      continue;
    }

    // Display math: $$...$$ -> \[...\]
    if (ch === "$" && escaped[i + 1] === "$") {
      let j = i + 2;
      let closeIdx = -1;
      while (j < len) {
        if (escaped[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (escaped[j] === "$" && escaped[j + 1] === "$") {
          closeIdx = j;
          break;
        }
        j += 1;
      }
      if (closeIdx !== -1) {
        const inner = escaped.slice(i + 2, closeIdx);
        if (inner.trim().length > 0) {
          out += `\\[${inner.replace(/\n/g, " ")}\\]`;
          i = closeIdx + 2;
          continue;
        }
      }
      out += "$$";
      i += 2;
      continue;
    }

    // Inline math: $...$ -> \(...\)
    if (ch === "$") {
      const next = escaped[i + 1];
      if (next !== undefined && !isSpaceOrNewline(next)) {
        let j = i + 1;
        let closeIdx = -1;
        while (j < len) {
          if (escaped[j] === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          // Disallow paragraph break inside inline math
          if (escaped[j] === "\n" && escaped[j + 1] === "\n") {
            break;
          }
          if (escaped[j] === "$") {
            // Valid closing $: not followed by '$', not preceded by space/newline, not followed by ASCII digit
            if (
              escaped[j + 1] !== "$" &&
              !isSpaceOrNewline(escaped[j - 1]) &&
              !isAsciiDigit(escaped[j + 1])
            ) {
              closeIdx = j;
            }
            // Any unescaped '$' terminates search so `$5 and $x$` never spans across currency
            break;
          }
          j += 1;
        }
        if (closeIdx !== -1) {
          const inner = escaped.slice(i + 1, closeIdx);
          if (inner.length > 0) {
            out += `\\(${inner.replace(/\n/g, " ")}\\)`;
            i = closeIdx + 1;
            continue;
          }
        }
      }
      out += "$";
      i += 1;
      continue;
    }

    if (ch === "\n") {
      out += "<br>";
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function escapeTsvField(raw: string): string {
  const singleLine = raw.replace(/\r\n?/g, " ").replace(/[\n\t]/g, " ");
  if (
    singleLine.includes('"') ||
    singleLine.startsWith("#") ||
    /^\s|\s$/.test(singleLine)
  ) {
    return `"${singleLine.replace(/"/g, '""')}"`;
  }
  return singleLine;
}

function sanitizeDeckName(name: string): string {
  const cleaned = name
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "Általános";
}

function fmtNum(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function sortMasks(masks: readonly OcclusionMask[]): OcclusionMask[] {
  return [...masks].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function renderSvgShapes(note: OcclusionNote, targetKey: string, revealed: boolean): string {
  const w = note.imageWidth;
  const h = note.imageHeight;
  const parts: string[] = [];

  for (const mask of sortMasks(note.masks)) {
    const state = getMaskVisibility(mask, targetKey, note.mode, revealed, false);
    if (state === "hidden") continue;

    let fill: string;
    let stroke: string;
    if (state === "target") {
      fill = "#f97316";
      stroke = "#ea580c";
    } else if (state === "revealed-target") {
      fill = "rgba(34,197,94,0.16)";
      stroke = "#22c55e";
    } else {
      fill = "#facc15";
      stroke = "#ca8a04";
    }

    if (mask.kind === "rect") {
      const rx = mask.x * w;
      const ry = mask.y * h;
      const rw = mask.w * w;
      const rh = mask.h * h;
      const corner = Math.min(4, Math.min(rw, rh) * 0.12);
      parts.push(
        `<rect x="${fmtNum(rx)}" y="${fmtNum(ry)}" width="${fmtNum(rw)}" height="${fmtNum(rh)}" rx="${fmtNum(corner)}" fill="${fill}" stroke="${stroke}" stroke-width="2" vector-effect="non-scaling-stroke"/>`,
      );
    } else {
      const pts = mask.points.map((p) => `${fmtNum(p.x * w)},${fmtNum(p.y * h)}`).join(" ");
      parts.push(
        `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="2" vector-effect="non-scaling-stroke"/>`,
      );
    }
  }

  return parts.join("");
}

function renderCardHtml(note: OcclusionNote, card: OcclusionCard, revealed: boolean): string {
  const mediaFile = `io_${note.imageId}.${note.imageExt}`;
  const titleHtml = note.title
    ? `<div style="font-weight:600;margin-bottom:8px">${renderAnkiText(note.title)}</div>`
    : "";

  if (note.cardMode === "recognition") {
    const cleanImgHtml = `<div style="position:relative;display:inline-block;max-width:100%"><img src="${mediaFile}" style="display:block;max-width:100%;height:auto"></div>`;
    const filledFields = (note.recognitionFields ?? []).filter((f) => f.value.trim().length > 0);
    if (!revealed) {
      const cues = filledFields
        .map((f) => f.label.trim())
        .filter((label) => label.length > 0)
        .map((label) => renderAnkiText(label));
      const promptHtml = cues.length > 0
        ? `<div style="margin-top:8px;opacity:0.85">Azonosítsd: ${cues.join(" · ")}</div>`
        : `<div style="margin-top:8px;opacity:0.85">Azonosítsd a képen látható struktúrákat és főbb jellemzőket.</div>`;
      return `${cleanImgHtml}${promptHtml}`;
    }

    const answerRows: string[] = [];
    for (const field of filledFields) {
      const label = field.label.trim();
      const val = field.value.trim();
      if (label) {
        answerRows.push(
          `<div style="margin-top:6px"><strong>${renderAnkiText(label)}:</strong> ${renderAnkiText(val)}</div>`,
        );
      } else {
        answerRows.push(`<div style="margin-top:6px">${renderAnkiText(val)}</div>`);
      }
    }
    const noteText = note.note?.trim();
    if (noteText) {
      answerRows.push(`<div style="margin-top:8px">${renderAnkiText(noteText)}</div>`);
    }
    const extraHtml = answerRows.length > 0 ? `<div style="margin-top:8px">${answerRows.join("")}</div>` : "";
    return `${titleHtml}${cleanImgHtml}${extraHtml}`;
  }

  const shapes = renderSvgShapes(note, card.targetKey, revealed);
  const stageHtml = `<div style="position:relative;display:inline-block;max-width:100%"><img src="${mediaFile}" style="display:block;max-width:100%;height:auto"><svg viewBox="0 0 ${fmtNum(note.imageWidth)} ${fmtNum(note.imageHeight)}" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none">${shapes}</svg></div>`;

  if (!revealed) {
    return `${titleHtml}${stageHtml}`;
  }

  const targetAnnotations: string[] = [];
  for (const mask of sortMasks(note.masks)) {
    if (getMaskTargetKey(mask) !== card.targetKey) continue;
    const label = mask.label?.trim();
    const maskNote = mask.note?.trim();
    if (!label && !maskNote) continue;
    const chunks: string[] = [];
    if (label) chunks.push(`<strong>${renderAnkiText(label)}</strong>`);
    if (maskNote) chunks.push(`<div>${renderAnkiText(maskNote)}</div>`);
    targetAnnotations.push(`<div style="margin-top:6px">${chunks.join("")}</div>`);
  }

  const sharedNote = note.note?.trim();
  if (sharedNote) {
    targetAnnotations.push(`<div style="margin-top:8px">${renderAnkiText(sharedNote)}</div>`);
  }

  const extraHtml = targetAnnotations.length > 0
    ? `<div style="margin-top:8px">${targetAnnotations.join("")}</div>`
    : "";
  return `${titleHtml}${stageHtml}${extraHtml}`;
}

export function buildExportFilename(deckName?: string): string {
  if (!deckName || !deckName.trim()) {
    return "image-occlusion-osszes-pakli-anki.zip";
  }
  const slug = deckName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");

  const safeSlug = !slug || WINDOWS_RESERVED_RE.test(slug) ? "pakli" : slug;
  return `image-occlusion-${safeSlug}-anki.zip`;
}

export interface BuildAnkiExportOptions {
  deckId?: string;
  maxZipBytes?: number;
  now?: Date;
  readImage?: (imageId: string, ext: ImageExt) => Buffer;
}

export interface BuildAnkiExportOutput {
  filename: string;
  zipBytes: Uint8Array;
  cardCount: number;
  noteCount: number;
  mediaCount: number;
}

export function buildAnkiExportZip(
  state: StoreState,
  dataDir: string,
  options: BuildAnkiExportOptions = {},
): BuildAnkiExportOutput {
  const rawMax = options.maxZipBytes ?? MAX_EXPORT_ZIP_BYTES;
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax <= 0) {
    throw new Error("Érvénytelen export méretkorlát.");
  }
  const effectiveMaxBytes = Math.min(Math.floor(rawMax), MAX_ZIP32_BYTES);
  const readImage = options.readImage ?? ((imageId: string, ext: ImageExt) => readOwnedImage(dataDir, imageId, ext));

  const deckById = new Map<string, OcclusionDeck>(state.decks.map((d) => [d.id, d]));
  const noteById = new Map<string, OcclusionNote>(state.notes.map((n) => [n.id, n]));

  let selectedDeck: OcclusionDeck | undefined;
  if (options.deckId !== undefined) {
    selectedDeck = deckById.get(options.deckId);
    if (!selectedDeck) {
      throw new Error("A kiválasztott pakli nem található.");
    }
  }

  // Filter orphan cards BEFORE checking cardCount === 0 (mirrors src/backend.ts:637-642)
  const validItems: Array<{ card: OcclusionCard; note: OcclusionNote; deck: OcclusionDeck }> = [];
  for (const card of state.cards) {
    if (options.deckId && card.deckId !== options.deckId) continue;
    const note = noteById.get(card.noteId);
    if (!note) continue;
    const deck = deckById.get(card.deckId);
    if (!deck) continue;
    validItems.push({ card, note, deck });
  }

  if (validItems.length === 0) {
    throw new Error(
      selectedDeck
        ? "Nincs exportálható kártya ebben a pakliban."
        : "Nincs exportálható kártya.",
    );
  }

  validItems.sort((a, b) => {
    if (a.deck.createdAt !== b.deck.createdAt) return a.deck.createdAt - b.deck.createdAt;
    if (a.note.createdAt !== b.note.createdAt) return a.note.createdAt - b.note.createdAt;
    if (a.card.createdAt !== b.card.createdAt) return a.card.createdAt - b.card.createdAt;
    return a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0;
  });

  const rows: string[] = [ANKI_TSV_HEADERS];
  const noteIds = new Set<string>();
  const uniqueImages: Array<{ imageId: string; imageExt: ImageExt }> = [];
  const seenImageIds = new Set<string>();

  for (const { card, note, deck } of validItems) {
    if (!UUID_RE.test(note.imageId) || !VALID_EXTS.has(note.imageExt)) {
      throw new Error("Érvénytelen kép-azonosító vagy kiterjesztés az exportálás során.");
    }
    noteIds.add(note.id);
    if (!seenImageIds.has(note.imageId)) {
      seenImageIds.add(note.imageId);
      uniqueImages.push({ imageId: note.imageId, imageExt: note.imageExt });
    }

    const guid = `io_${card.id.replace(/[\x00-\x1f\x7f\t\r\n]/g, "")}`;
    const front = renderCardHtml(note, card, false);
    const back = renderCardHtml(note, card, true);
    const deckCol = sanitizeDeckName(deck.name);
    const tags =
      note.cardMode === "recognition"
        ? "image-occlusion recognition"
        : `image-occlusion ${note.mode === "hide-all-guess-one" ? "io-hide-all" : "io-hide-one"}`;

    rows.push(
      [
        escapeTsvField(guid),
        escapeTsvField(front),
        escapeTsvField(back),
        escapeTsvField(deckCol),
        escapeTsvField(tags),
      ].join("\t"),
    );
  }

  const tsvBytes = textEncoder.encode(`${rows.join("\n")}\n`);
  const readmeBytes = textEncoder.encode(README_ANKI_CONTENT);

  const entries: ZipStoreEntry[] = [
    { name: "anki-import.tsv", data: tsvBytes },
    { name: "README-ANKI.txt", data: readmeBytes },
  ];

  // Incremental byte-budget check BEFORE and AFTER every readOwnedImage to prevent OOM
  const limitMiB = (effectiveMaxBytes / (1024 * 1024)).toFixed(1);
  let runningZipBytes =
    ZIP_EOCD_BYTES +
    computeZipEntrySize(textEncoder.encode("anki-import.tsv").byteLength, tsvBytes.byteLength) +
    computeZipEntrySize(textEncoder.encode("README-ANKI.txt").byteLength, readmeBytes.byteLength);

  if (runningZipBytes > effectiveMaxBytes) {
    throw new Error(
      `Az Anki export mérete meghaladja a ${limitMiB} MiB korlátot. Exportálj paklinként!`,
    );
  }

  for (const img of uniqueImages) {
    const imgBuf = readImage(img.imageId, img.imageExt);
    const entryName = `media/io_${img.imageId}.${img.imageExt}`;
    const entryBytes = computeZipEntrySize(textEncoder.encode(entryName).byteLength, imgBuf.byteLength);
    runningZipBytes += entryBytes;
    if (runningZipBytes > effectiveMaxBytes) {
      throw new Error(
        `Az Anki export mérete meghaladja a ${limitMiB} MiB korlátot. Exportálj paklinként!`,
      );
    }
    entries.push({ name: entryName, data: imgBuf });
  }

  const zipBytes = buildZipStore(entries, {
    maxBytes: effectiveMaxBytes,
    mtime: options.now,
  });

  return {
    filename: buildExportFilename(selectedDeck?.name),
    zipBytes,
    cardCount: validItems.length,
    noteCount: noteIds.size,
    mediaCount: uniqueImages.length,
  };
}
