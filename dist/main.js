// src/scheduler.ts
var W = Object.freeze([
  0.212,
  1.2931,
  2.3065,
  8.2956,
  6.4133,
  0.8334,
  3.0194,
  1e-3,
  1.8722,
  0.1666,
  0.796,
  1.4835,
  0.0614,
  0.2629,
  1.6483,
  0.6014,
  1.8729,
  0.5425,
  0.0912,
  0.0658,
  0.1542
]);
var MINUTE = 6e4;
var DAY = 864e5;
var round8 = (v) => +v.toFixed(8);
var DECAY = -W[20];
var FACTOR = round8(Math.exp(Math.pow(DECAY, -1) * Math.log(0.9)) - 1);
function formatIntervalHu(ms) {
  if (!Number.isFinite(ms) || ms < MINUTE) return "< 1 perc";
  if (ms < 60 * MINUTE) return `${Math.round(ms / MINUTE)} perc`;
  if (ms < DAY) return `${Math.round(ms / (60 * MINUTE))} \xF3ra`;
  const days = ms / DAY;
  if (days < 30) return `${Math.max(1, Math.round(days))} nap`;
  if (days < 365) {
    const months = Math.round(days / 30 * 10) / 10;
    const text2 = Number.isInteger(months) ? String(months) : months.toFixed(1).replace(".", ",");
    return `${text2} h\xF3nap`;
  }
  const years = Math.round(days / 365 * 10) / 10;
  const text = Number.isInteger(years) ? String(years) : years.toFixed(1).replace(".", ",");
  return `${text} \xE9v`;
}

// src/geometry.ts
var MIN_MASKS = 1;
var MAX_MASKS = 200;
var MIN_RECT_DIM = 5e-3;
var MIN_POLYGON_POINTS = 3;
var MAX_POLYGON_POINTS = 256;
var MIN_POLYGON_AREA = 1e-5;
var MAX_MASK_NOTE_LEN = 2e3;
var MAX_MASK_LABEL_LEN = 200;
var MAX_TITLE_LEN = 200;
var MAX_IMAGE_DIM = 16384;
var MAX_RECOGNITION_FIELDS = 20;
var MAX_RECOGNITION_LABEL_LEN = 120;
var MAX_RECOGNITION_VALUE_LEN = 2e3;
var MAX_NOTE_TEXT_LEN = 4e3;
var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function resolveCardMode(cardMode) {
  if (cardMode === void 0 || cardMode === null || cardMode === "occlusion") {
    return "occlusion";
  }
  if (cardMode === "recognition") {
    return "recognition";
  }
  throw new Error("\xC9rv\xE9nytelen k\xE1rtyam\xF3d (csak occlusion vagy recognition enged\xE9lyezett).");
}
function validateRecognitionContent(rawFields, rawNote, options = {}) {
  let recognitionFields = [];
  if (rawFields !== void 0 && rawFields !== null) {
    if (!Array.isArray(rawFields)) {
      throw new Error("A felismer\xE9s szempontmez\u0151k list\xE1ja \xE9rv\xE9nytelen.");
    }
    if (rawFields.length > MAX_RECOGNITION_FIELDS) {
      throw new Error(`Legfeljebb ${MAX_RECOGNITION_FIELDS} szempontmez\u0151 enged\xE9lyezett.`);
    }
    const cleaned = [];
    for (let i = 0; i < rawFields.length; i++) {
      const item = rawFields[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`\xC9rv\xE9nytelen szempontmez\u0151 (#${i + 1}).`);
      }
      if (typeof item.label !== "string") {
        throw new Error(`A szempontmez\u0151 c\xEDme sz\xF6veg lehet (#${i + 1}).`);
      }
      if (typeof item.value !== "string") {
        throw new Error(`A szempontmez\u0151 \xE9rt\xE9ke sz\xF6veg lehet (#${i + 1}).`);
      }
      const label = item.label.trim();
      const value = item.value.trim();
      if (label.length > MAX_RECOGNITION_LABEL_LEN) {
        throw new Error(`A szempontmez\u0151 c\xEDme legfeljebb ${MAX_RECOGNITION_LABEL_LEN} karakter lehet.`);
      }
      if (value.length > MAX_RECOGNITION_VALUE_LEN) {
        throw new Error(`A szempontmez\u0151 \xE9rt\xE9ke legfeljebb ${MAX_RECOGNITION_VALUE_LEN} karakter lehet.`);
      }
      if (value.length > 0) {
        cleaned.push({ label, value });
      }
    }
    recognitionFields = cleaned;
  }
  let note;
  if (rawNote !== void 0 && rawNote !== null && rawNote !== "") {
    if (typeof rawNote !== "string") {
      throw new Error("A k\xE1rtya jegyzete sz\xF6veg lehet.");
    }
    const trimmed = rawNote.trim();
    if (trimmed.length > MAX_NOTE_TEXT_LEN) {
      throw new Error(`A k\xE1rtya jegyzete legfeljebb ${MAX_NOTE_TEXT_LEN} karakter lehet.`);
    }
    if (trimmed.length > 0) {
      note = trimmed;
    }
  }
  if (!options.allowEmpty && recognitionFields.length === 0 && !note) {
    throw new Error("Felismer\xE9s m\xF3dban legal\xE1bb egy kit\xF6lt\xF6tt szempontmez\u0151 vagy jegyzet k\xF6telez\u0151.");
  }
  return { recognitionFields, ...note !== void 0 ? { note } : {} };
}
function shoelaceArea(points) {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}
function pointInPolygon(pt, points) {
  if (points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const pi = points[i];
    const pj = points[j];
    const intersects = pi.y > pt.y !== pj.y > pt.y && pt.x < (pj.x - pi.x) * (pt.y - pi.y) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}
function pointInMask(pt, mask) {
  if (mask.kind === "rect") {
    return pt.x >= mask.x && pt.x <= mask.x + mask.w && pt.y >= mask.y && pt.y <= mask.y + mask.h;
  }
  return pointInPolygon(pt, mask.points);
}
function getMaskTargetKey(mask) {
  return mask.groupId ? `group:${mask.groupId}` : `mask:${mask.id}`;
}
function normalizeMaskGroups(masks) {
  const groupCounts = /* @__PURE__ */ new Map();
  for (const m of masks) {
    if (m.groupId) {
      groupCounts.set(m.groupId, (groupCounts.get(m.groupId) ?? 0) + 1);
    }
  }
  return masks.map((m) => {
    const normalizedGroup = m.groupId && (groupCounts.get(m.groupId) ?? 0) >= 2 ? m.groupId : null;
    return m.kind === "rect" ? { ...m, groupId: normalizedGroup } : { ...m, groupId: normalizedGroup, points: m.points.map((p) => ({ x: p.x, y: p.y })) };
  });
}
function isUnitFinite(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}
function validateNoteMetadata(title, imageWidth, imageHeight) {
  if (typeof title !== "string") throw new Error("A k\xE1rtya c\xEDme k\xF6telez\u0151.");
  const trimmed = title.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_TITLE_LEN) {
    throw new Error(`A k\xE1rtya c\xEDme 1\u2013${MAX_TITLE_LEN} karakter lehet.`);
  }
  if (typeof imageWidth !== "number" || !Number.isInteger(imageWidth) || imageWidth < 1 || imageWidth > MAX_IMAGE_DIM) {
    throw new Error(`A k\xE9p sz\xE9less\xE9ge 1\u2013${MAX_IMAGE_DIM} eg\xE9sz pixel lehet.`);
  }
  if (typeof imageHeight !== "number" || !Number.isInteger(imageHeight) || imageHeight < 1 || imageHeight > MAX_IMAGE_DIM) {
    throw new Error(`A k\xE9p magass\xE1ga 1\u2013${MAX_IMAGE_DIM} eg\xE9sz pixel lehet.`);
  }
  return { title: trimmed, imageWidth, imageHeight };
}
function validateMasks(rawMasks, cardMode = "occlusion") {
  if (!Array.isArray(rawMasks)) {
    throw new Error("A maszkok list\xE1ja \xE9rv\xE9nytelen.");
  }
  if (cardMode === "recognition" && rawMasks.length === 0) {
    return [];
  }
  if (cardMode !== "recognition" && rawMasks.length < MIN_MASKS) {
    throw new Error("Legal\xE1bb 1 maszk sz\xFCks\xE9ges a ment\xE9shez.");
  }
  if (rawMasks.length > MAX_MASKS) {
    throw new Error(`Legfeljebb ${MAX_MASKS} maszk enged\xE9lyezett k\xE1rty\xE1nk\xE9nt.`);
  }
  const seenIds = /* @__PURE__ */ new Set();
  const validated = [];
  for (let idx = 0; idx < rawMasks.length; idx++) {
    const item = rawMasks[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`\xC9rv\xE9nytelen maszk objektum (#${idx + 1}).`);
    }
    const id = item.id;
    if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new Error(`\xC9rv\xE9nytelen maszk azonos\xEDt\xF3 (#${idx + 1}).`);
    }
    if (seenIds.has(id)) {
      throw new Error(`A maszk azonos\xEDt\xF3k nem lehetnek ism\xE9tl\u0151d\u0151ek (egyedi id sz\xFCks\xE9ges): ${id}`);
    }
    seenIds.add(id);
    let groupId = null;
    if (item.groupId !== null && item.groupId !== void 0) {
      if (typeof item.groupId !== "string" || !ID_RE.test(item.groupId)) {
        throw new Error(`\xC9rv\xE9nytelen csoport-azonos\xEDt\xF3: ${id}`);
      }
      groupId = item.groupId;
    }
    const orderRaw = item.order ?? idx;
    if (typeof orderRaw !== "number" || !Number.isFinite(orderRaw) || orderRaw < 0) {
      throw new Error(`\xC9rv\xE9nytelen maszk sorrend: ${id}`);
    }
    const order = Math.trunc(orderRaw);
    let label;
    if (item.label !== void 0 && item.label !== "") {
      if (typeof item.label !== "string" || item.label.length > MAX_MASK_LABEL_LEN) {
        throw new Error(`A maszk c\xEDmk\xE9je legfeljebb ${MAX_MASK_LABEL_LEN} karakter lehet.`);
      }
      label = item.label;
    }
    let note;
    if (item.note !== void 0 && item.note !== "") {
      if (typeof item.note !== "string" || item.note.length > MAX_MASK_NOTE_LEN) {
        throw new Error(`A maszk megjegyz\xE9se legfeljebb ${MAX_MASK_NOTE_LEN} karakter lehet.`);
      }
      note = item.note;
    }
    if (item.kind === "rect") {
      const { x, y, w, h } = item;
      if (!isUnitFinite(x) || !isUnitFinite(y) || !isUnitFinite(w) || !isUnitFinite(h)) {
        throw new Error(`A t\xE9glalap koordin\xE1t\xE1i [0, 1] k\xF6z\xF6tti v\xE9ges sz\xE1mok lehetnek (${id}).`);
      }
      if (w < MIN_RECT_DIM || h < MIN_RECT_DIM) {
        throw new Error(`A t\xE9glalap minim\xE1lis m\xE9rete ${MIN_RECT_DIM} (${id}).`);
      }
      if (x + w > 1 || y + h > 1) {
        throw new Error(`A t\xE9glalap nem l\xF3ghat t\xFAl az [0, 1] hat\xE1ron (${id}).`);
      }
      const rect = {
        id,
        kind: "rect",
        x,
        y,
        w,
        h,
        groupId,
        order,
        ...label !== void 0 ? { label } : {},
        ...note !== void 0 ? { note } : {}
      };
      validated.push(rect);
    } else if (item.kind === "polygon") {
      if (!Array.isArray(item.points)) {
        throw new Error(`A soksz\xF6g pontjai hi\xE1nyoznak (${id}).`);
      }
      if (item.points.length < MIN_POLYGON_POINTS || item.points.length > MAX_POLYGON_POINTS) {
        throw new Error(`A soksz\xF6g ${MIN_POLYGON_POINTS}\u2013${MAX_POLYGON_POINTS} cs\xFAcsb\xF3l \xE1llhat (${id}).`);
      }
      const points = [];
      for (const rawPt of item.points) {
        const pt = rawPt;
        if (!pt || typeof pt !== "object" || !isUnitFinite(pt.x) || !isUnitFinite(pt.y)) {
          throw new Error(`A soksz\xF6g pontjai [0, 1] k\xF6z\xF6tti v\xE9ges sz\xE1mok lehetnek (${id}).`);
        }
        points.push({ x: pt.x, y: pt.y });
      }
      if (Math.abs(shoelaceArea(points)) < MIN_POLYGON_AREA) {
        throw new Error(`A soksz\xF6g ter\xFClete t\xFAl kicsi (min. ${MIN_POLYGON_AREA}) (${id}).`);
      }
      const poly = {
        id,
        kind: "polygon",
        points,
        groupId,
        order,
        ...label !== void 0 ? { label } : {},
        ...note !== void 0 ? { note } : {}
      };
      validated.push(poly);
    } else {
      throw new Error(`Ismeretlen maszk t\xEDpus (${id}).`);
    }
  }
  return normalizeMaskGroups(validated);
}
function getMaskVisibility(mask, activeTargetKey, mode, revealed, toggleAllHidden) {
  const isTarget = getMaskTargetKey(mask) === activeTargetKey;
  if (!revealed) {
    if (toggleAllHidden) return "revealed-outline";
    if (isTarget) return "target";
    return mode === "hide-all-guess-one" ? "occluded" : "hidden";
  }
  if (toggleAllHidden) {
    return isTarget ? "revealed-target" : "revealed-outline";
  }
  if (isTarget) return "revealed-target";
  return mode === "hide-all-guess-one" ? "occluded" : "hidden";
}

// src/image-client.ts
var MAX_CLIENT_DIMENSION = 2400;
var MAX_RAW_GIF_BYTES = 4 * 1024 * 1024;
var MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
var MAX_UPLOAD_BASE64 = 14e6;
var MAX_BATCH_DROP_FILES = 30;
var MAX_PDF_IMPORT_PAGES = 20;
var MAX_PDF_BYTES = 25 * 1024 * 1024;
var DEFAULT_CACHE_MAX_ENTRIES = 60;
var ALLOWED_INPUT_MIMES = /* @__PURE__ */ new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
var PDF_MIME = "application/pdf";
var ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
function bytesToBase64(bytes) {
  const chunkSize = 32768;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}
function base64ToBytes(base64) {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
function loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("A k\xE9pf\xE1jl nem dek\xF3dolhat\xF3."));
    };
    img.src = url;
  });
}
function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}
function extractImageFileFromClipboard(event) {
  const items = event.clipboardData?.items;
  if (!items) return null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  return null;
}
function isPdfFile(file) {
  if (file.type === PDF_MIME) return true;
  return !file.type && /\.pdf$/i.test(file.name);
}
function isAllowedImageFile(file) {
  if (file.type) {
    return ALLOWED_INPUT_MIMES.has(file.type);
  }
  return ALLOWED_IMAGE_EXT_RE.test(file.name);
}
function classifyDroppedFiles(rawFiles, maxFiles = MAX_BATCH_DROP_FILES) {
  const images = [];
  const pdfs = [];
  const errors = [];
  if (!rawFiles || rawFiles.length === 0) {
    return { images, pdfs, errors, truncatedCount: 0 };
  }
  const total = rawFiles.length;
  const limit = Math.max(1, Math.trunc(maxFiles));
  const truncatedCount = Math.max(0, total - limit);
  if (truncatedCount > 0) {
    errors.push({
      fileName: "(t\xFAll\xE9p\xE9s)",
      reason: `Egyszerre legfeljebb ${limit} f\xE1jl dobhat\xF3 be \u2014 ${truncatedCount} f\xE1jl kihagyva.`
    });
  }
  const count = Math.min(total, limit);
  for (let i = 0; i < count; i++) {
    const file = rawFiles[i];
    if (!file) continue;
    const name = file.name || `f\xE1jl #${i + 1}`;
    if (typeof file.size !== "number" || file.size <= 0) {
      errors.push({ fileName: name, reason: "\xDCres f\xE1jl (0 b\xE1jt)." });
      continue;
    }
    if (isPdfFile(file)) {
      if (file.size > MAX_PDF_BYTES) {
        errors.push({ fileName: name, reason: "A PDF f\xE1jl m\xE9rete meghaladja a 25 MiB korl\xE1tot." });
      } else {
        pdfs.push(file);
      }
      continue;
    }
    if (isAllowedImageFile(file)) {
      if (file.size > MAX_UPLOAD_BYTES) {
        errors.push({ fileName: name, reason: "A k\xE9pf\xE1jl m\xE9rete meghaladja a 10 MiB korl\xE1tot." });
      } else {
        images.push(file);
      }
      continue;
    }
    errors.push({
      fileName: name,
      reason: `Nem t\xE1mogatott f\xE1jlt\xEDpus (${file.type || "ismeretlen"}). Csak PNG, JPEG, WebP, GIF vagy PDF enged\xE9lyezett.`
    });
  }
  return { images, pdfs, errors, truncatedCount };
}
function getPdfDocumentsApi(documents) {
  if (!documents || typeof documents !== "object") return null;
  const rec = documents;
  if (typeof rec.pdfInfo !== "function" || typeof rec.renderPdfPage !== "function") {
    return null;
  }
  return {
    pdfInfo: rec.pdfInfo.bind(rec),
    renderPdfPage: rec.renderPdfPage.bind(rec)
  };
}
function parsePdfPageRange(spec, pageCount, maxPages = MAX_PDF_IMPORT_PAGES) {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new Error("A PDF oldalsz\xE1ma \xE9rv\xE9nytelen.");
  }
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Adj meg legal\xE1bb egy oldalsz\xE1mot vagy tartom\xE1nyt (pl. 1, 3-5).");
  }
  const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("Adj meg legal\xE1bb egy oldalsz\xE1mot vagy tartom\xE1nyt (pl. 1, 3-5).");
  }
  const seen = /* @__PURE__ */ new Set();
  const pages = [];
  const addPage = (page) => {
    if (page < 1 || page > pageCount) {
      throw new Error(`A(z) ${page}. oldal k\xEDv\xFCl esik a dokumentum tartom\xE1ny\xE1n (1\u2013${pageCount}).`);
    }
    if (!seen.has(page)) {
      seen.add(page);
      pages.push(page);
      if (pages.length > maxPages) {
        throw new Error(`Egyszerre legfeljebb ${maxPages} PDF oldal import\xE1lhat\xF3.`);
      }
    }
  };
  for (const token of tokens) {
    const singleMatch = /^(\d+)$/.exec(token);
    if (singleMatch) {
      addPage(Number(singleMatch[1]));
      continue;
    }
    const rangeMatch = /^(\d+)-(\d+)$/.exec(token);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end < 1 || start > end) {
        throw new Error(`\xC9rv\xE9nytelen oldaltartom\xE1ny: \u201E${token}\u201D (helyes sorrend: pl. 3-5).`);
      }
      if (end > pageCount) {
        throw new Error(`A(z) \u201E${token}\u201D tartom\xE1ny meghaladja a dokumentum oldalsz\xE1m\xE1t (1\u2013${pageCount}).`);
      }
      for (let p = start; p <= end; p++) {
        addPage(p);
      }
      continue;
    }
    throw new Error(`\xC9rv\xE9nytelen oldalform\xE1tum: \u201E${token}\u201D (haszn\xE1lj sz\xE1mokat \xE9s k\xF6t\u0151jelet, pl. 1, 3-5).`);
  }
  if (pages.length === 0) {
    throw new Error("Adj meg legal\xE1bb egy \xE9rv\xE9nyes oldalt.");
  }
  return pages;
}
function pngBase64ToBlob(dataBase64) {
  const bytes = base64ToBytes(dataBase64);
  return new Blob([bytes], { type: "image/png" });
}
function partitionBatchItems(items, maxItems = 10, maxBytes = 12 * 1024 * 1024) {
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  for (const item of items) {
    const itemBytes = Math.max(0, item.decodedBytes);
    if (current.length > 0 && (current.length >= maxItems || currentBytes + itemBytes > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}
async function prepareImageForUpload(file) {
  if (file.type && !ALLOWED_INPUT_MIMES.has(file.type)) {
    throw new Error("Csak PNG, JPEG, WebP \xE9s GIF k\xE9pek t\xE1mogatottak (SVG nem enged\xE9lyezett).");
  }
  const { img, url } = await loadImageElement(file);
  try {
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH) {
      throw new Error("\xC9rv\xE9nytelen k\xE9pm\xE9ret.");
    }
    if (file.type === "image/gif" && file.size <= MAX_RAW_GIF_BYTES && natW <= MAX_CLIENT_DIMENSION && natH <= MAX_CLIENT_DIMENSION) {
      const arr2 = new Uint8Array(await file.arrayBuffer());
      const base642 = bytesToBase64(arr2);
      if (base642.length > MAX_UPLOAD_BASE64 || arr2.byteLength > MAX_UPLOAD_BYTES) {
        throw new Error("A GIF f\xE1jl m\xE9rete meghaladja a megengedett korl\xE1tot.");
      }
      const previewUrl2 = URL.createObjectURL(file);
      return { base64: base642, width: natW, height: natH, mime: "image/gif", previewUrl: previewUrl2 };
    }
    const scale = Math.min(1, MAX_CLIENT_DIMENSION / Math.max(natW, natH));
    const targetW = Math.max(1, Math.round(natW * scale));
    const targetH = Math.max(1, Math.round(natH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) throw new Error("A b\xF6ng\xE9sz\u0151 nem t\xE1mogatja a 2D canvas rajzol\xE1st.");
    ctx2d.imageSmoothingEnabled = true;
    ctx2d.imageSmoothingQuality = "high";
    ctx2d.drawImage(img, 0, 0, targetW, targetH);
    let outBlob = await canvasToBlob(canvas, "image/webp", 0.88);
    let outMime = "image/webp";
    if (!outBlob || outBlob.type !== "image/webp") {
      outBlob = await canvasToBlob(canvas, "image/jpeg", 0.88);
      outMime = "image/jpeg";
    }
    if (!outBlob) {
      throw new Error("A k\xE9p t\xF6m\xF6r\xEDt\xE9se sikertelen.");
    }
    const arr = new Uint8Array(await outBlob.arrayBuffer());
    if (arr.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error("A feldolgozott k\xE9p m\xE9rete meghaladja a 10 MiB korl\xE1tot.");
    }
    const base64 = bytesToBase64(arr);
    if (base64.length > MAX_UPLOAD_BASE64) {
      throw new Error("A k\xE9p m\xE9rete meghaladja a felt\xF6lt\xE9si korl\xE1tot.");
    }
    const previewUrl = URL.createObjectURL(outBlob);
    return { base64, width: targetW, height: targetH, mime: outMime, previewUrl };
  } finally {
    URL.revokeObjectURL(url);
  }
}
var ImageUrlCache = class {
  ctx;
  maxEntries;
  entries = /* @__PURE__ */ new Map();
  inflight = /* @__PURE__ */ new Map();
  disposed = false;
  constructor(ctx, maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
    this.ctx = ctx;
    this.maxEntries = maxEntries;
  }
  touch(imageId, entry) {
    this.entries.delete(imageId);
    this.entries.set(imageId, entry);
  }
  evictUnpinned() {
    if (this.entries.size <= this.maxEntries) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (entry.refCount <= 0) {
        this.entries.delete(id);
        URL.revokeObjectURL(entry.url);
      }
    }
  }
  async acquireImageUrl(imageId) {
    if (this.disposed) {
      throw new Error("ImageUrlCache has been disposed");
    }
    const existing = this.entries.get(imageId);
    if (existing) {
      existing.refCount += 1;
      this.touch(imageId, existing);
      let released2 = false;
      return {
        url: existing.url,
        release: () => {
          if (released2) return;
          released2 = true;
          existing.refCount = Math.max(0, existing.refCount - 1);
          this.evictUnpinned();
        }
      };
    }
    let pending = this.inflight.get(imageId);
    if (!pending) {
      pending = (async () => {
        const payload = await this.ctx.call("get-image", { imageId });
        const bytes = base64ToBytes(payload.base64);
        const blob = new Blob([bytes], { type: payload.mime });
        const objectUrl = URL.createObjectURL(blob);
        if (this.disposed) {
          URL.revokeObjectURL(objectUrl);
          throw new Error("ImageUrlCache disposed during fetch");
        }
        return objectUrl;
      })();
      this.inflight.set(imageId, pending);
    }
    let url;
    try {
      url = await pending;
    } finally {
      if (this.inflight.get(imageId) === pending) {
        this.inflight.delete(imageId);
      }
    }
    if (this.disposed) {
      URL.revokeObjectURL(url);
      throw new Error("ImageUrlCache disposed");
    }
    let entry = this.entries.get(imageId);
    if (!entry) {
      entry = { url, refCount: 0 };
      this.entries.set(imageId, entry);
    } else if (entry.url !== url) {
      URL.revokeObjectURL(url);
    }
    entry.refCount += 1;
    this.touch(imageId, entry);
    this.evictUnpinned();
    let released = false;
    return {
      url: entry.url,
      release: () => {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        this.evictUnpinned();
      }
    };
  }
  invalidate(imageId) {
    const entry = this.entries.get(imageId);
    if (entry && entry.refCount <= 0) {
      this.entries.delete(imageId);
      URL.revokeObjectURL(entry.url);
    }
  }
  disposeAll() {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      URL.revokeObjectURL(entry.url);
    }
    this.entries.clear();
    this.inflight.clear();
  }
};

// src/icons.ts
var ICON_OCCLUSION = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="6" y="7" width="5" height="4" rx="0.8" fill="currentColor" opacity="0.35"/><rect x="13" y="13" width="5" height="4" rx="0.8" fill="currentColor" opacity="0.35"/><path d="M6 15l3-3 2 2 4-4 3 3"/></svg>';
var ICON_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
var ICON_PLAY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
var ICON_PRACTICE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 0 1 13.66-5.66L20 8.5"/><path d="M20 4v4.5h-4.5"/><path d="M20 12a8 8 0 0 1-13.66 5.66L4 15.5"/><path d="M4 20v-4.5h4.5"/></svg>';
var ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg>';
var ICON_SETTINGS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51.17.07.35.1.54.1H21a2 2 0 0 1 0 4h-.09c-.66 0-1.26.39-1.51 1Z"/></svg>';
var ICON_SPARKLES = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M19 3v3M20.5 4.5h-3M5 17v3M6.5 18.5h-3"/></svg>';
var ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

// src/svg-stage.ts
var SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}
var SvgStage = class {
  viewport;
  canvasWrap;
  imgEl;
  svg;
  maskLayer;
  overlayLayer;
  imageWidth = 1e3;
  imageHeight = 750;
  zoom = 1;
  panX = 0;
  panY = 0;
  panToolActive = false;
  panning = false;
  panStartClientX = 0;
  panStartClientY = 0;
  panOriginX = 0;
  panOriginY = 0;
  onTransformChange;
  constructor(options) {
    this.onTransformChange = options.onTransformChange;
    this.viewport = document.createElement("div");
    this.viewport.className = "io-stage-viewport";
    this.canvasWrap = document.createElement("div");
    this.canvasWrap.className = "io-stage-canvas";
    this.imgEl = document.createElement("img");
    this.imgEl.className = "io-stage-image";
    this.imgEl.draggable = false;
    this.imgEl.alt = "K\xE9pkitakar\xE1s k\xE9p";
    this.svg = svgEl("svg", {
      class: "io-stage-svg",
      viewBox: `0 0 ${this.imageWidth} ${this.imageHeight}`,
      preserveAspectRatio: "none"
    });
    this.maskLayer = svgEl("g", { class: "io-mask-layer" });
    this.overlayLayer = svgEl("g", { class: "io-overlay-layer" });
    this.svg.append(this.maskLayer, this.overlayLayer);
    this.canvasWrap.append(this.imgEl, this.svg);
    this.viewport.append(this.canvasWrap);
    options.container.append(this.viewport);
    this.bindViewportEvents(options.signal, options.interactivePan ?? true);
  }
  bindViewportEvents(signal, allowPan) {
    this.viewport.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
        const rect = this.viewport.getBoundingClientRect();
        const cx = event.clientX - rect.left - rect.width / 2;
        const cy = event.clientY - rect.top - rect.height / 2;
        this.zoomAround(this.zoom * factor, cx, cy);
      },
      { passive: false, signal }
    );
    if (!allowPan) return;
    this.viewport.addEventListener(
      "pointerdown",
      (event) => {
        const isMiddle = event.button === 1;
        const isLeftPan = event.button === 0 && this.panToolActive;
        if (!isMiddle && !isLeftPan) return;
        event.preventDefault();
        this.panning = true;
        this.panStartClientX = event.clientX;
        this.panStartClientY = event.clientY;
        this.panOriginX = this.panX;
        this.panOriginY = this.panY;
        this.viewport.setPointerCapture(event.pointerId);
        this.viewport.classList.add("is-panning");
      },
      { signal }
    );
    this.viewport.addEventListener(
      "pointermove",
      (event) => {
        if (!this.panning) return;
        this.panX = this.panOriginX + (event.clientX - this.panStartClientX);
        this.panY = this.panOriginY + (event.clientY - this.panStartClientY);
        this.applyTransform();
      },
      { signal }
    );
    const stopPan = (event) => {
      if (!this.panning) return;
      this.panning = false;
      this.viewport.classList.remove("is-panning");
      if (this.viewport.hasPointerCapture(event.pointerId)) {
        this.viewport.releasePointerCapture(event.pointerId);
      }
    };
    this.viewport.addEventListener("pointerup", stopPan, { signal });
    this.viewport.addEventListener("pointercancel", stopPan, { signal });
  }
  setPanToolActive(active) {
    this.panToolActive = active;
    this.viewport.classList.toggle("io-pan-cursor", active);
  }
  setImage(url, width, height) {
    this.imageWidth = Math.max(1, width);
    this.imageHeight = Math.max(1, height);
    this.imgEl.src = url;
    this.svg.setAttribute("viewBox", `0 0 ${this.imageWidth} ${this.imageHeight}`);
    this.canvasWrap.style.aspectRatio = `${this.imageWidth} / ${this.imageHeight}`;
    this.fitToView();
  }
  clearImage() {
    this.imgEl.removeAttribute("src");
    this.maskLayer.replaceChildren();
    this.overlayLayer.replaceChildren();
  }
  getDimensions() {
    return { width: this.imageWidth, height: this.imageHeight };
  }
  getTransform() {
    return { zoom: this.zoom, panX: this.panX, panY: this.panY };
  }
  zoomAround(nextZoom, pivotX = 0, pivotY = 0) {
    const clamped = Math.min(6, Math.max(0.5, nextZoom));
    const ratio = clamped / this.zoom;
    this.panX = pivotX - (pivotX - this.panX) * ratio;
    this.panY = pivotY - (pivotY - this.panY) * ratio;
    this.zoom = clamped;
    this.applyTransform();
  }
  zoomBy(factor) {
    this.zoomAround(this.zoom * factor, 0, 0);
  }
  fitToView() {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.applyTransform();
  }
  applyTransform() {
    this.canvasWrap.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
    this.onTransformChange?.(this.getTransform());
  }
  clientToNormalized(clientX, clientY, clamp = true) {
    const rect = this.svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    let x = (clientX - rect.left) / rect.width;
    let y = (clientY - rect.top) / rect.height;
    if (clamp) {
      x = Math.min(1, Math.max(0, x));
      y = Math.min(1, Math.max(0, y));
    }
    return { x, y };
  }
  renderMasks(masks, getStyle) {
    this.maskLayer.replaceChildren();
    const w = this.imageWidth;
    const h = this.imageHeight;
    for (const mask of masks) {
      const style = getStyle(mask);
      if (style.visualState === "hidden") continue;
      const g = svgEl("g", {
        class: [
          "io-mask-group",
          style.visualState ? `io-mask-${style.visualState}` : "io-mask-editor",
          style.selected ? "is-selected" : ""
        ].filter(Boolean).join(" "),
        "data-mask-id": mask.id
      });
      let labelX = 0;
      let labelY = 0;
      if (mask.kind === "rect") {
        const rx = mask.x * w;
        const ry = mask.y * h;
        const rw = mask.w * w;
        const rh = mask.h * h;
        const rect = svgEl("rect", {
          x: rx,
          y: ry,
          width: rw,
          height: rh,
          rx: Math.min(4, Math.min(rw, rh) * 0.12),
          class: "io-mask-shape"
        });
        g.append(rect);
        labelX = rx + rw / 2;
        labelY = ry + rh / 2;
      } else {
        const ptsAttr = mask.points.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(" ");
        const poly = svgEl("polygon", {
          points: ptsAttr,
          class: "io-mask-shape"
        });
        g.append(poly);
        let sx = 0;
        let sy = 0;
        for (const p of mask.points) {
          sx += p.x * w;
          sy += p.y * h;
        }
        labelX = sx / Math.max(1, mask.points.length);
        labelY = sy / Math.max(1, mask.points.length);
      }
      if (style.groupBadge) {
        const fontSize = Math.max(12, Math.min(w, h) * 0.024);
        const text = svgEl("text", {
          x: labelX,
          y: labelY,
          class: "io-mask-badge-text",
          "font-size": fontSize,
          "text-anchor": "middle",
          "dominant-baseline": "central"
        });
        text.textContent = style.groupBadge;
        g.append(text);
      }
      this.maskLayer.append(g);
    }
  }
};

// src/types.ts
var DEFAULT_RECOGNITION_LABELS = Object.freeze([
  "M\xF3dszer / kontextus",
  "L\xE1that\xF3 elemek",
  "M\u0171k\xF6d\xE9s / \xF6sszef\xFCgg\xE9s",
  "Kulcspont / megjegyz\xE9s"
]);

// src/editor.ts
var MAX_HISTORY = 100;
function lifetime(...parents) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const valid = parents.filter((p) => Boolean(p));
  for (const parent of valid) {
    if (parent.aborted) abort();
    else parent.addEventListener("abort", abort, { once: true });
  }
  controller.signal.addEventListener(
    "abort",
    () => {
      for (const parent of valid) parent.removeEventListener("abort", abort);
    },
    { once: true }
  );
  if (controller.signal.aborted) {
    for (const parent of valid) parent.removeEventListener("abort", abort);
  }
  return controller;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== void 0) node.textContent = text;
  return node;
}
function cloneMasks(masks) {
  return masks.map(
    (m) => m.kind === "rect" ? { ...m } : { ...m, points: m.points.map((p) => ({ x: p.x, y: p.y })) }
  );
}
function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}
function isEditableTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}
function groupBadgeMap(masks) {
  const map = /* @__PURE__ */ new Map();
  let idx = 1;
  for (const m of masks) {
    if (m.groupId && !map.has(m.groupId)) {
      map.set(m.groupId, `C${idx++}`);
    }
  }
  return map;
}
function buildDeckSelector(decks, defaultDeckId) {
  const field = el("label", "io-field");
  const select = el("select", "io-input");
  for (const d of decks) {
    const opt = el("option", void 0, d.name);
    opt.value = d.id;
    select.append(opt);
  }
  let newDeckInput = null;
  if (decks.length === 0) {
    const createOpt = el("option", void 0, "+ \xDAj pakli l\xE9trehoz\xE1sa");
    createOpt.value = "__create_new__";
    select.append(createOpt);
    select.value = "__create_new__";
    newDeckInput = el("input", "io-input");
    newDeckInput.type = "text";
    newDeckInput.maxLength = 120;
    newDeckInput.placeholder = "\xDAj pakli neve";
    newDeckInput.value = "\xC1ltal\xE1nos";
    field.append(el("span", "io-label", "C\xE9l pakli"), select, newDeckInput);
  } else {
    select.value = defaultDeckId && decks.some((d) => d.id === defaultDeckId) ? defaultDeckId : decks[0]?.id ?? "";
    field.append(el("span", "io-label", "C\xE9l pakli"), select);
  }
  return { field, select, newDeckInput };
}
function renderErrorList(container, errors) {
  container.replaceChildren();
  if (errors.length === 0) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.append(el("strong", "io-label", `Kihagyott / hib\xE1s f\xE1jlok (${errors.length}):`));
  const ul = el("ul", "io-batch-error-list");
  for (const err of errors) {
    ul.append(el("li", void 0, `${err.fileName}: ${err.reason}`));
  }
  container.append(ul);
}
function estimateBase64Bytes(b64) {
  return Math.floor(b64.length * 3 / 4);
}
function openBatchImageImportDialog(options) {
  const { ctx, parentSignal, decks, defaultDeckId, files, validationErrors = [], onImported } = options;
  let dialogHandle = null;
  dialogHandle = ctx.ui.openDialog(
    {
      title: `K\xF6tegelt k\xE9pimport (${files.length} k\xE9p)`,
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;
        const workCtrl = new AbortController();
        signal.addEventListener("abort", () => workCtrl.abort(), { once: true });
        const root = el("div", "io-root io-dialog io-batch-dialog");
        root.append(
          el("h2", "io-dialog-heading", `K\xF6tegelt k\xE9pimport (${files.length} \xE9rv\xE9nyes k\xE9p)`),
          el(
            "p",
            "io-muted",
            "Minden k\xE9pf\xE1jlb\xF3l k\xFCl\xF6n k\xE1rtya k\xE9sz\xFCl a kiv\xE1lasztott pakliban. Nagyobb k\xF6tegek automatikusan 10-es csomagokban ker\xFClnek ment\xE9sre."
          )
        );
        const deckSel = buildDeckSelector(decks, defaultDeckId);
        const modeField = el("label", "io-field");
        const cardModeSelect = el("select", "io-input");
        const optRec = el("option", void 0, "Felismer\xE9s (0 maszk, aj\xE1nlott felirat n\xE9lk\xFCli \xE1br\xE1kn\xE1l)");
        optRec.value = "recognition";
        const optOcc = el("option", void 0, "Kitakar\xE1s (szerkeszthet\u0151 piszkozat)");
        optOcc.value = "occlusion";
        cardModeSelect.append(optRec, optOcc);
        cardModeSelect.value = "recognition";
        modeField.append(el("span", "io-label", "K\xE1rtyam\xF3d"), cardModeSelect);
        const sharedNoteField = el("label", "io-field");
        const sharedNoteInput = el("textarea", "io-input io-textarea");
        sharedNoteInput.rows = 2;
        sharedNoteInput.maxLength = MAX_NOTE_TEXT_LEN;
        sharedNoteInput.placeholder = "Opcion\xE1lis k\xF6z\xF6s megjegyz\xE9s minden import\xE1lt k\xE1rty\xE1hoz\u2026";
        sharedNoteField.append(el("span", "io-label", "K\xF6z\xF6s jegyzet (opcion\xE1lis)"), sharedNoteInput);
        const errListBox = el("div", "io-batch-errors");
        renderErrorList(errListBox, validationErrors);
        const progressEl = el("p", "io-muted io-batch-progress");
        const errorEl = el("p", "io-error");
        errorEl.setAttribute("role", "alert");
        const actions = el("div", "io-actions");
        const btnImport = el("button", "io-btn io-btn-primary", `Import\xE1l\xE1s (${files.length} k\xE9p)`);
        btnImport.type = "button";
        btnImport.disabled = files.length === 0;
        const btnCancel = el("button", "io-btn", "M\xE9gse");
        btnCancel.type = "button";
        actions.append(btnImport, btnCancel);
        root.append(deckSel.field, modeField, sharedNoteField, errListBox, progressEl, errorEl, actions);
        container.append(root);
        let running = false;
        const runtimeErrors = [...validationErrors];
        btnCancel.addEventListener(
          "click",
          () => {
            workCtrl.abort();
            dialogHandle?.dispose();
          },
          { signal }
        );
        btnImport.addEventListener(
          "click",
          async () => {
            if (running || files.length === 0 || signal.aborted) return;
            running = true;
            btnImport.disabled = true;
            errorEl.textContent = "";
            try {
              const chosenCardMode = cardModeSelect.value;
              const sharedNote = sharedNoteInput.value.trim();
              const preparedItems = [];
              for (let i = 0; i < files.length; i++) {
                if (workCtrl.signal.aborted || signal.aborted) return;
                const file = files[i];
                progressEl.textContent = `K\xE9pek el\u0151k\xE9sz\xEDt\xE9se: ${i + 1} / ${files.length} (${file.name})\u2026`;
                try {
                  const prep = await prepareImageForUpload(file);
                  URL.revokeObjectURL(prep.previewUrl);
                  if (workCtrl.signal.aborted || signal.aborted) return;
                  const cleanTitle = file.name.replace(/\.[^.]+$/, "").trim().slice(0, 200) || `\xC1bra #${i + 1}`;
                  preparedItems.push({
                    decodedBytes: estimateBase64Bytes(prep.base64),
                    item: {
                      title: cleanTitle,
                      mimeType: prep.mime,
                      dataBase64: prep.base64,
                      ...sharedNote ? { note: sharedNote } : {}
                    }
                  });
                } catch (cause) {
                  runtimeErrors.push({
                    fileName: file.name,
                    reason: cause instanceof Error ? cause.message : String(cause)
                  });
                  renderErrorList(errListBox, runtimeErrors);
                }
              }
              if (preparedItems.length === 0) {
                throw new Error("Egyetlen \xE9rv\xE9nyes k\xE9p sem volt feldolgozhat\xF3.");
              }
              const chunks = partitionBatchItems(preparedItems, 10, 12 * 1024 * 1024);
              let resolvedDeckId = deckSel.select.value !== "__create_new__" ? deckSel.select.value : void 0;
              const deckName = deckSel.select.value === "__create_new__" ? deckSel.newDeckInput?.value.trim() || "\xC1ltal\xE1nos" : void 0;
              let totalCreated = 0;
              let totalSkipped = 0;
              for (let c = 0; c < chunks.length; c++) {
                if (workCtrl.signal.aborted || signal.aborted) return;
                const chunk = chunks[c];
                progressEl.textContent = `Ment\xE9s (${c + 1} / ${chunks.length}. csomag, ${chunk.length} k\xE9p)\u2026`;
                const res = await ctx.call("cards.importBatch", {
                  ...resolvedDeckId ? { deckId: resolvedDeckId } : { deckName },
                  cardMode: chosenCardMode,
                  items: chunk.map((entry) => entry.item)
                });
                resolvedDeckId = res.deckId;
                totalCreated += res.createdCount;
                totalSkipped += res.skippedCount;
              }
              if (workCtrl.signal.aborted || signal.aborted) return;
              const freshState = await ctx.call("get-state");
              if (signal.aborted) return;
              const summary = runtimeErrors.length > 0 ? `K\xF6tegelt import k\xE9sz: ${totalCreated} k\xE1rtya l\xE9trehozva, ${totalSkipped} kihagyva (${runtimeErrors.length} hib\xE1s f\xE1jl).` : `K\xF6tegelt import k\xE9sz: ${totalCreated} k\xE1rtya l\xE9trehozva.`;
              onImported(freshState, summary);
              dialogHandle?.dispose();
            } catch (cause) {
              if (!signal.aborted && !workCtrl.signal.aborted) {
                errorEl.textContent = cause instanceof Error ? cause.message : String(cause);
                progressEl.textContent = "";
              }
            } finally {
              running = false;
              if (!signal.aborted) btnImport.disabled = false;
            }
          },
          { signal }
        );
        return () => {
          workCtrl.abort();
          scope.abort();
          root.remove();
        };
      }
    },
    { signal: parentSignal }
  );
  return dialogHandle;
}
function openPdfImportDialog(options) {
  const {
    ctx,
    parentSignal,
    decks,
    defaultDeckId,
    file,
    initialErrors = [],
    onSinglePageRendered,
    onImported
  } = options;
  let dialogHandle = null;
  dialogHandle = ctx.ui.openDialog(
    {
      title: `PDF oldal import\xE1l\xE1sa \u2014 ${file.name}`,
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;
        const workCtrl = new AbortController();
        signal.addEventListener("abort", () => workCtrl.abort(), { once: true });
        const root = el("div", "io-root io-dialog io-pdf-dialog");
        const heading = el("h2", "io-dialog-heading", "PDF oldal import\xE1l\xE1sa");
        const infoEl = el("p", "io-muted", "PDF inform\xE1ci\xF3k beolvas\xE1sa\u2026");
        const formWrap = el("div", "io-pdf-form");
        formWrap.hidden = true;
        const rangeField = el("label", "io-field");
        const rangeInput = el("input", "io-input");
        rangeInput.type = "text";
        rangeInput.placeholder = `pl. 1, 3-5 (max. ${MAX_PDF_IMPORT_PAGES} oldal)`;
        rangeInput.value = "1";
        rangeField.append(el("span", "io-label", "Oldalak / tartom\xE1ny"), rangeInput);
        const scaleField = el("label", "io-field");
        const scaleSelect = el("select", "io-input");
        for (const [val, label] of [
          ["1", "1.0\xD7 (gyors)"],
          ["1.5", "1.5\xD7 (aj\xE1nlott)"],
          ["2", "2.0\xD7 (nagy felbont\xE1s)"]
        ]) {
          const opt = el("option", void 0, label);
          opt.value = val;
          scaleSelect.append(opt);
        }
        scaleSelect.value = "1.5";
        scaleField.append(el("span", "io-label", "Raszteriz\xE1l\xE1si felbont\xE1s (scale)"), scaleSelect);
        const deckSel = buildDeckSelector(decks, defaultDeckId);
        const modeField = el("label", "io-field");
        const cardModeSelect = el("select", "io-input");
        const optRec = el("option", void 0, "Felismer\xE9s (0 maszk, aj\xE1nlott)");
        optRec.value = "recognition";
        const optOcc = el("option", void 0, "Kitakar\xE1s (szerkeszthet\u0151 piszkozat)");
        optOcc.value = "occlusion";
        cardModeSelect.append(optRec, optOcc);
        cardModeSelect.value = "recognition";
        modeField.append(el("span", "io-label", "T\xF6bboldalas batch k\xE1rtyam\xF3d"), cardModeSelect);
        const batchMetaHint = el(
          "p",
          "io-muted",
          onSinglePageRendered ? "1 oldal kiv\xE1laszt\xE1sakor k\xF6zvetlen\xFCl a St\xFAdi\xF3 szerkeszt\u0151ben ny\xEDlik meg; t\xF6bb oldaln\xE1l k\xF6tegelt ment\xE9s t\xF6rt\xE9nik." : "A kiv\xE1lasztott oldalak PNG k\xE9pk\xE9nt ment\u0151dnek a v\xE1lasztott pakliba."
        );
        formWrap.append(rangeField, scaleField, deckSel.field, modeField, batchMetaHint);
        const errListBox = el("div", "io-batch-errors");
        renderErrorList(errListBox, initialErrors);
        const progressEl = el("p", "io-muted io-batch-progress");
        const errorEl = el("p", "io-error");
        errorEl.setAttribute("role", "alert");
        const actions = el("div", "io-actions");
        const btnImport = el("button", "io-btn io-btn-primary", "Oldalak import\xE1l\xE1sa");
        btnImport.type = "button";
        btnImport.disabled = true;
        const btnCancel = el("button", "io-btn", "M\xE9gse");
        btnCancel.type = "button";
        actions.append(btnImport, btnCancel);
        root.append(heading, infoEl, formWrap, errListBox, progressEl, errorEl, actions);
        container.append(root);
        btnCancel.addEventListener(
          "click",
          () => {
            workCtrl.abort();
            dialogHandle?.dispose();
          },
          { signal }
        );
        const pdfApi = getPdfDocumentsApi(ctx.documents);
        if (!pdfApi) {
          infoEl.textContent = "";
          errorEl.textContent = "A PDF-oldal import\xE1l\xE1s nem \xE9rhet\u0151 el ebben a LearnHarness verzi\xF3ban (a host nem biztos\xEDtja a documents.pdfInfo / renderPdfPage API-t).";
          return () => {
            workCtrl.abort();
            scope.abort();
            root.remove();
          };
        }
        let pdfPageCount = 0;
        let pdfTitle = file.name.replace(/\.pdf$/i, "").trim() || "PDF \xE1bra";
        let busy = false;
        void pdfApi.pdfInfo(file, { signal: workCtrl.signal }).then((info) => {
          if (signal.aborted || workCtrl.signal.aborted) return;
          pdfPageCount = info.pageCount;
          if (info.title?.trim()) {
            pdfTitle = info.title.trim().slice(0, 160);
          }
          infoEl.textContent = `${pdfTitle} \u2022 ${pdfPageCount} oldal (max. ${MAX_PDF_IMPORT_PAGES} oldal/k\xF6teg)`;
          rangeInput.value = pdfPageCount === 1 ? "1" : `1-${Math.min(pdfPageCount, 5)}`;
          formWrap.hidden = false;
          btnImport.disabled = false;
        }).catch((cause) => {
          if (signal.aborted || workCtrl.signal.aborted) return;
          infoEl.textContent = "";
          errorEl.textContent = cause instanceof Error ? cause.message : String(cause);
        });
        btnImport.addEventListener(
          "click",
          async () => {
            if (busy || pdfPageCount < 1 || signal.aborted) return;
            errorEl.textContent = "";
            try {
              const pages = parsePdfPageRange(rangeInput.value, pdfPageCount, MAX_PDF_IMPORT_PAGES);
              const scale = Number(scaleSelect.value) || 1.5;
              busy = true;
              btnImport.disabled = true;
              if (pages.length === 1 && onSinglePageRendered) {
                const targetPage = pages[0];
                progressEl.textContent = `${targetPage}. oldal raszteriz\xE1l\xE1sa\u2026`;
                const rendered = await pdfApi.renderPdfPage(file, {
                  page: targetPage,
                  scale,
                  signal: workCtrl.signal
                });
                if (signal.aborted || workCtrl.signal.aborted) return;
                const blob = pngBase64ToBlob(rendered.dataBase64);
                onSinglePageRendered(blob, `${pdfTitle} \u2014 ${rendered.page}. oldal`);
                dialogHandle?.dispose();
                return;
              }
              const chosenCardMode = cardModeSelect.value;
              const preparedItems = [];
              const runtimeErrors = [...initialErrors];
              for (let i = 0; i < pages.length; i++) {
                if (signal.aborted || workCtrl.signal.aborted) return;
                const pageNum = pages[i];
                progressEl.textContent = `PDF oldal renderel\xE9se: ${i + 1} / ${pages.length} (${pageNum}. oldal)\u2026`;
                try {
                  const rendered = await pdfApi.renderPdfPage(file, {
                    page: pageNum,
                    scale,
                    signal: workCtrl.signal
                  });
                  if (signal.aborted || workCtrl.signal.aborted) return;
                  const blob = pngBase64ToBlob(rendered.dataBase64);
                  const prep = await prepareImageForUpload(blob);
                  URL.revokeObjectURL(prep.previewUrl);
                  if (signal.aborted || workCtrl.signal.aborted) return;
                  preparedItems.push({
                    decodedBytes: estimateBase64Bytes(prep.base64),
                    item: {
                      title: `${pdfTitle} \u2014 ${rendered.page}. oldal`.slice(0, 200),
                      mimeType: prep.mime,
                      dataBase64: prep.base64
                    }
                  });
                } catch (cause) {
                  if (workCtrl.signal.aborted || signal.aborted) return;
                  runtimeErrors.push({
                    fileName: `${file.name} (${pageNum}. oldal)`,
                    reason: cause instanceof Error ? cause.message : String(cause)
                  });
                  renderErrorList(errListBox, runtimeErrors);
                }
              }
              if (preparedItems.length === 0) {
                throw new Error("Egyetlen PDF oldal sem volt renderelhet\u0151.");
              }
              const chunks = partitionBatchItems(preparedItems, 10, 12 * 1024 * 1024);
              let resolvedDeckId = deckSel.select.value !== "__create_new__" ? deckSel.select.value : void 0;
              const deckName = deckSel.select.value === "__create_new__" ? deckSel.newDeckInput?.value.trim() || "\xC1ltal\xE1nos" : void 0;
              let totalCreated = 0;
              for (let c = 0; c < chunks.length; c++) {
                if (signal.aborted || workCtrl.signal.aborted) return;
                const chunk = chunks[c];
                progressEl.textContent = `Ment\xE9s (${c + 1} / ${chunks.length}. csomag)\u2026`;
                const res = await ctx.call("cards.importBatch", {
                  ...resolvedDeckId ? { deckId: resolvedDeckId } : { deckName },
                  cardMode: chosenCardMode,
                  items: chunk.map((entry) => entry.item)
                });
                resolvedDeckId = res.deckId;
                totalCreated += res.createdCount;
              }
              if (signal.aborted || workCtrl.signal.aborted) return;
              const freshState = await ctx.call("get-state");
              if (signal.aborted) return;
              onImported(
                freshState,
                `PDF import k\xE9sz: ${totalCreated} oldal mentve (\u201E${pdfTitle}\u201D).`
              );
              dialogHandle?.dispose();
            } catch (cause) {
              if (!signal.aborted && !workCtrl.signal.aborted) {
                errorEl.textContent = cause instanceof Error ? cause.message : String(cause);
                progressEl.textContent = "";
              }
            } finally {
              busy = false;
              if (!signal.aborted) btnImport.disabled = false;
            }
          },
          { signal }
        );
        return () => {
          workCtrl.abort();
          scope.abort();
          root.remove();
        };
      }
    },
    { signal: parentSignal }
  );
  return dialogHandle;
}
function openEditorSurface(options) {
  const {
    ctx,
    parentSignal,
    imageCache,
    decks,
    defaultDeckId,
    existingNote,
    initialProposal,
    initialFile,
    aiSettings,
    onSaved
  } = options;
  const activeProposal = existingNote ? null : initialProposal ?? null;
  let handle = null;
  handle = ctx.ui.openSurface(
    {
      title: existingNote ? `Szerkeszt\xE9s: ${existingNote.title}` : activeProposal ? `Javaslat szerkeszt\xE9se: ${activeProposal.title}` : "\xDAj k\xE9pkitakar\xE1s k\xE1rtya",
      background: "opaque",
      content: (container, hostSignal) => {
        const scope = lifetime(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;
        const root = el("div", "io-root io-surface io-editor-surface");
        root.tabIndex = -1;
        root.setAttribute("data-plugin-initial-focus", "");
        let cardMode = resolveCardMode(existingNote?.cardMode);
        let recognitionFields = existingNote?.recognitionFields && existingNote.recognitionFields.length > 0 ? existingNote.recognitionFields.map((f) => ({ label: f.label, value: f.value })) : DEFAULT_RECOGNITION_LABELS.map((label) => ({ label, value: "" }));
        let cardNoteText = existingNote?.note ?? "";
        let tool = existingNote || activeProposal ? "select" : "rect";
        let masks = existingNote ? cloneMasks(existingNote.masks) : activeProposal ? cloneMasks(activeProposal.masks) : [];
        let selectedIds = /* @__PURE__ */ new Set();
        let draftPolygon = [];
        let draftRect = null;
        let pointerHover = null;
        let undoStack = [];
        let redoStack = [];
        let uploadedImage = null;
        let acquiredExisting = null;
        let imageWidth = existingNote?.imageWidth ?? activeProposal?.imageWidth ?? 0;
        let imageHeight = existingNote?.imageHeight ?? activeProposal?.imageHeight ?? 0;
        let hasImage = Boolean(existingNote || activeProposal);
        let saving = false;
        let aiBusy = false;
        let aiGeneration = 0;
        let activeAiRequestId = null;
        let dragOp = null;
        const header = el("header", "io-surface-header");
        const headerTitle = el(
          "h2",
          "io-surface-title",
          existingNote ? "K\xE1rtya szerkeszt\xE9se" : "\xDAj k\xE9pkitakar\xE1s k\xE1rtya"
        );
        const toolGroup = el("div", "io-toolbar-group");
        const zoomGroup = el("div", "io-toolbar-group");
        const headerRight = el("div", "io-toolbar-group io-header-actions");
        header.append(headerTitle, toolGroup, zoomGroup, headerRight);
        const toolButtons = /* @__PURE__ */ new Map();
        const toolDefs = [
          ["select", "Kijel\xF6l\xE9s (V)", "Kijel\xF6l\xE9s, mozgat\xE1s, \xE1tm\xE9retez\xE9s (V)"],
          ["rect", "T\xE9glalap (R)", "T\xE9glalap maszk rajzol\xE1sa (R)"],
          ["polygon", "Soksz\xF6g (P)", "Soksz\xF6g maszk rajzol\xE1sa (P) \u2014 duplakattint\xE1s vagy Enter lez\xE1rja"],
          ["pan", "P\xE1szt\xE1z\xE1s (H)", "K\xE9p mozgat\xE1sa / p\xE1szt\xE1z\xE1sa (H)"]
        ];
        for (const [id, label, tip] of toolDefs) {
          const btn = el("button", "io-btn io-btn-sm", label);
          btn.type = "button";
          btn.title = tip;
          btn.addEventListener("click", () => setTool(id), { signal });
          toolButtons.set(id, btn);
          toolGroup.append(btn);
        }
        const btnGroup = el("button", "io-btn io-btn-sm", "Csoport (G)");
        btnGroup.type = "button";
        btnGroup.title = "Kijel\xF6lt maszkok csoportos\xEDt\xE1sa (G)";
        btnGroup.addEventListener("click", () => groupSelected(), { signal });
        const btnUngroup = el("button", "io-btn io-btn-sm", "Sz\xE9tbont (U)");
        btnUngroup.type = "button";
        btnUngroup.title = "Csoport felbont\xE1sa (U)";
        btnUngroup.addEventListener("click", () => ungroupSelected(), { signal });
        const btnUndo = el("button", "io-btn io-btn-sm", "Vissza");
        btnUndo.type = "button";
        btnUndo.title = "Visszavon\xE1s (Ctrl+Z)";
        btnUndo.addEventListener("click", () => undo(), { signal });
        const btnRedo = el("button", "io-btn io-btn-sm", "\xDAjra");
        btnRedo.type = "button";
        btnRedo.title = "\xDAjra (Ctrl+Y)";
        btnRedo.addEventListener("click", () => redo(), { signal });
        const btnDelete = el("button", "io-btn io-btn-sm io-btn-danger", "T\xF6rl\xE9s");
        btnDelete.type = "button";
        btnDelete.title = "Kijel\xF6lt maszk t\xF6rl\xE9se (Del)";
        btnDelete.addEventListener("click", () => deleteSelected(), { signal });
        toolGroup.append(btnGroup, btnUngroup, btnUndo, btnRedo, btnDelete);
        const btnZoomOut = el("button", "io-btn io-btn-sm", "\u2212");
        btnZoomOut.type = "button";
        btnZoomOut.title = "Kicsiny\xEDt\xE9s";
        const zoomLabel = el("span", "io-zoom-label", "100%");
        const btnZoomIn = el("button", "io-btn io-btn-sm", "+");
        btnZoomIn.type = "button";
        btnZoomIn.title = "Nagy\xEDt\xE1s";
        const btnFit = el("button", "io-btn io-btn-sm", "Igaz\xEDt\xE1s");
        btnFit.type = "button";
        zoomGroup.append(btnZoomOut, zoomLabel, btnZoomIn, btnFit);
        const btnSave = el("button", "io-btn io-btn-primary", "Ment\xE9s");
        btnSave.type = "button";
        headerRight.append(btnSave);
        const body = el("div", "io-editor-body");
        const stageCol = el("div", "io-editor-stage-col");
        const dropHint = el("div", "io-drop-zone");
        const dropTitle = el(
          "p",
          "io-drop-title",
          "Illessz be k\xE9pet (Ctrl+V), h\xFAzz ide 1\u201330 k\xE9pet vagy PDF-et, vagy v\xE1lassz f\xE1jlt"
        );
        const dropSub = el(
          "p",
          "io-muted",
          "PNG, JPEG, WebP, GIF (max. 10 MiB/k\xE9p) vagy PDF (oldalv\xE1laszt\xF3, max. 20 oldal)"
        );
        const fileInput = el("input");
        fileInput.type = "file";
        fileInput.accept = "image/png,image/jpeg,image/webp,image/gif,application/pdf";
        fileInput.multiple = true;
        fileInput.hidden = true;
        const btnChooseImg = el("button", "io-btn io-btn-primary", "K\xE9p / PDF kiv\xE1laszt\xE1sa\u2026");
        btnChooseImg.type = "button";
        btnChooseImg.addEventListener("click", () => fileInput.click(), { signal });
        dropHint.append(dropTitle, dropSub, btnChooseImg);
        const stageHost = el("div", "io-editor-stage-host");
        stageHost.hidden = !hasImage;
        dropHint.hidden = hasImage;
        stageCol.append(fileInput, dropHint, stageHost);
        const stage = new SvgStage({
          container: stageHost,
          signal,
          onTransformChange: (t) => {
            zoomLabel.textContent = `${Math.round(t.zoom * 100)}%`;
          }
        });
        btnZoomOut.addEventListener("click", () => stage.zoomBy(1 / 1.25), { signal });
        btnZoomIn.addEventListener("click", () => stage.zoomBy(1.25), { signal });
        btnFit.addEventListener("click", () => stage.fitToView(), { signal });
        const sidebar = el("aside", "io-editor-sidebar");
        const titleField = el("label", "io-field");
        const titleInput = el("input", "io-input");
        titleInput.type = "text";
        titleInput.maxLength = 200;
        titleInput.placeholder = "Pl. Naprendszer bolyg\xF3i";
        titleInput.value = existingNote?.title ?? activeProposal?.title ?? "";
        titleField.append(el("span", "io-label", "K\xE1rtya c\xEDme"), titleInput);
        const deckField = el("label", "io-field");
        const deckSelect = el("select", "io-input");
        for (const d of decks) {
          const opt = el("option", void 0, d.name);
          opt.value = d.id;
          deckSelect.append(opt);
        }
        let newDeckNameInput = null;
        if (decks.length === 0) {
          const createOpt = el("option", void 0, "+ \xDAj pakli l\xE9trehoz\xE1sa");
          createOpt.value = "__create_new__";
          deckSelect.append(createOpt);
          deckSelect.value = "__create_new__";
          newDeckNameInput = el("input", "io-input");
          newDeckNameInput.type = "text";
          newDeckNameInput.maxLength = 120;
          newDeckNameInput.placeholder = "\xDAj pakli neve";
          newDeckNameInput.value = activeProposal?.suggestedDeckName ?? "\xC1ltal\xE1nos";
          deckField.append(el("span", "io-label", "Pakli"), deckSelect, newDeckNameInput);
        } else {
          deckSelect.value = existingNote?.deckId ?? defaultDeckId ?? decks[0]?.id ?? "";
          deckField.append(el("span", "io-label", "Pakli"), deckSelect);
        }
        const cardModeField = el("div", "io-field");
        cardModeField.append(el("span", "io-label", "K\xE1rtyat\xEDpus"));
        const cardModeSwitch = el("div", "io-mode-switch");
        const btnModeOcc = el("button", "io-btn io-btn-sm", "Kitakar\xE1s (maszkok)");
        btnModeOcc.type = "button";
        const btnModeRec = el("button", "io-btn io-btn-sm", "Felismer\xE9s (0 maszk, Q&A)");
        btnModeRec.type = "button";
        cardModeSwitch.append(btnModeOcc, btnModeRec);
        cardModeField.append(cardModeSwitch);
        const modeField = el("label", "io-field");
        const modeSelect = el("select", "io-input");
        const optAll = el("option", void 0, "Mindet takar, egyet k\xE9rdez");
        optAll.value = "hide-all-guess-one";
        const optOne = el("option", void 0, "Egyet takar, egyet k\xE9rdez");
        optOne.value = "hide-one-guess-one";
        modeSelect.append(optAll, optOne);
        modeSelect.value = existingNote?.mode ?? activeProposal?.mode ?? "hide-all-guess-one";
        modeField.append(el("span", "io-label", "Kitakar\xE1si m\xF3d"), modeSelect);
        const replaceRow = el("div", "io-field");
        const btnReplaceImg = el("button", "io-btn io-btn-sm", hasImage ? "K\xE9p cser\xE9je\u2026" : "K\xE9p bet\xF6lt\xE9se\u2026");
        btnReplaceImg.type = "button";
        btnReplaceImg.addEventListener("click", () => fileInput.click(), { signal });
        const imgInfo = el(
          "span",
          "io-muted io-img-dims",
          hasImage ? `${imageWidth} \xD7 ${imageHeight} px` : "Nincs k\xE9p bet\xF6ltve"
        );
        replaceRow.append(btnReplaceImg, imgInfo);
        const aiBox = el("section", "io-inspector-card io-ai-card");
        const aiHeading = el("h3", "io-inspector-heading", "AI automatikus kitakar\xE1s");
        const aiFocusField = el("label", "io-field");
        const aiFocusInput = el("input", "io-input");
        aiFocusInput.type = "text";
        aiFocusInput.maxLength = 500;
        aiFocusInput.placeholder = "Opcion\xE1lis f\xF3kusz (pl. csak a f\u0151 feliratok)";
        aiFocusInput.value = activeProposal?.focus ?? "";
        aiFocusField.append(el("span", "io-label", "F\xF3kusz"), aiFocusInput);
        const aiActions = el("div", "io-ai-actions");
        const aiBtnSlot = el("span", "io-btn-slot");
        const btnAiCancel = el("button", "io-btn io-btn-sm io-btn-danger", "M\xE9gse");
        btnAiCancel.type = "button";
        btnAiCancel.hidden = true;
        aiActions.append(aiBtnSlot, btnAiCancel);
        const aiStatusEl = el("p", "io-muted io-ai-status");
        aiBox.append(aiHeading, aiFocusField, aiActions, aiStatusEl);
        const aiDetectBtnHandle = ctx.ui.mountButton(
          aiBtnSlot,
          {
            label: "AI automatikus kitakar\xE1s",
            icon: ICON_SPARKLES,
            size: "sm",
            variant: "secondary",
            disabled: !hasImage,
            onClick: () => {
              void runAiDetect({ auto: false });
            }
          },
          { signal }
        );
        const maskBox = el("section", "io-inspector-card");
        const maskHeading = el("h3", "io-inspector-heading", "Kijel\xF6lt maszk");
        const maskEmpty = el("p", "io-muted", "Jel\xF6lj ki egy maszkot a r\xE9szletek szerkeszt\xE9s\xE9hez.");
        const maskFields = el("div", "io-mask-fields");
        maskFields.hidden = true;
        const maskLabelField = el("label", "io-field");
        const maskLabelInput = el("input", "io-input");
        maskLabelInput.type = "text";
        maskLabelInput.maxLength = 200;
        maskLabelInput.placeholder = "Opcion\xE1lis c\xEDmke (pl. 1. elem)";
        maskLabelField.append(el("span", "io-label", "Maszk c\xEDmk\xE9je"), maskLabelInput);
        const maskNoteField = el("label", "io-field");
        const maskNoteInput = el("textarea", "io-input io-textarea");
        maskNoteInput.maxLength = MAX_MASK_NOTE_LEN;
        maskNoteInput.rows = 4;
        maskNoteInput.placeholder = "Extra magyar\xE1zat / megjegyz\xE9s (v\xE1lasz felfed\xE9sekor jelenik meg)";
        const maskNoteCounter = el("span", "io-muted io-char-count", `0 / ${MAX_MASK_NOTE_LEN}`);
        maskNoteField.append(el("span", "io-label", "Megjegyz\xE9s"), maskNoteInput, maskNoteCounter);
        const maskGroupInfo = el("p", "io-muted");
        maskFields.append(maskLabelField, maskNoteField, maskGroupInfo);
        maskBox.append(maskHeading, maskEmpty, maskFields);
        const recognitionBox = el("section", "io-inspector-card io-recognition-card");
        const recHeadingRow = el("div", "io-rec-heading-row");
        recHeadingRow.append(el("h3", "io-inspector-heading", "Felismer\xE9s szempontok (Q&A)"));
        const btnAddRecField = el("button", "io-btn io-btn-sm", "+ Szempont");
        btnAddRecField.type = "button";
        recHeadingRow.append(btnAddRecField);
        const recFieldsList = el("div", "io-rec-fields-list");
        let recFieldsRenderScope = null;
        const recNoteField = el("label", "io-field");
        const recNoteInput = el("textarea", "io-input io-textarea");
        recNoteInput.rows = 3;
        recNoteInput.maxLength = MAX_NOTE_TEXT_LEN;
        recNoteInput.placeholder = "\xC1ltal\xE1nos jegyzet / vizsgatipp (opcion\xE1lis, ha legal\xE1bb 1 szempont kit\xF6lt\xF6tt)";
        recNoteInput.value = cardNoteText;
        recNoteInput.addEventListener(
          "input",
          () => {
            cardNoteText = recNoteInput.value.slice(0, MAX_NOTE_TEXT_LEN);
            updateControls();
          },
          { signal }
        );
        recNoteField.append(el("span", "io-label", "Jegyzet"), recNoteInput);
        recognitionBox.append(recHeadingRow, recFieldsList, recNoteField);
        function renderRecognitionFields() {
          recFieldsRenderScope?.abort();
          recFieldsRenderScope = lifetime(signal);
          const rowSignal = recFieldsRenderScope.signal;
          recFieldsList.replaceChildren();
          for (let idx = 0; idx < recognitionFields.length; idx++) {
            const field = recognitionFields[idx];
            const row = el("div", "io-rec-field-row");
            const top = el("div", "io-rec-row-top");
            const labelInput = el("input", "io-input io-rec-label-input");
            labelInput.type = "text";
            labelInput.maxLength = MAX_RECOGNITION_LABEL_LEN;
            labelInput.placeholder = "Szempont neve";
            labelInput.value = field.label;
            labelInput.addEventListener(
              "input",
              () => {
                recognitionFields[idx] = { ...recognitionFields[idx], label: labelInput.value };
              },
              { signal: rowSignal }
            );
            const removeBtn = el("button", "io-icon-btn", "\xD7");
            removeBtn.type = "button";
            removeBtn.title = "Szempont elt\xE1vol\xEDt\xE1sa";
            removeBtn.setAttribute("aria-label", "Szempont elt\xE1vol\xEDt\xE1sa");
            removeBtn.addEventListener(
              "click",
              () => {
                recognitionFields.splice(idx, 1);
                renderRecognitionFields();
                updateControls();
              },
              { signal: rowSignal }
            );
            top.append(labelInput, removeBtn);
            const valueInput = el("textarea", "io-input io-rec-value-input");
            valueInput.rows = 2;
            valueInput.maxLength = MAX_RECOGNITION_VALUE_LEN;
            valueInput.placeholder = "V\xE1lasz / jellemz\u0151k (\xFCresen hagyhat\xF3)\u2026";
            valueInput.value = field.value;
            valueInput.addEventListener(
              "input",
              () => {
                recognitionFields[idx] = { ...recognitionFields[idx], value: valueInput.value };
                updateControls();
              },
              { signal: rowSignal }
            );
            row.append(top, valueInput);
            recFieldsList.append(row);
          }
          btnAddRecField.disabled = recognitionFields.length >= MAX_RECOGNITION_FIELDS;
        }
        btnAddRecField.addEventListener(
          "click",
          () => {
            if (recognitionFields.length >= MAX_RECOGNITION_FIELDS) return;
            recognitionFields.push({ label: "", value: "" });
            renderRecognitionFields();
            updateControls();
          },
          { signal }
        );
        const statusBar = el("div", "io-editor-status");
        const maskSummary = el("p", "io-muted");
        const errorBox = el("p", "io-error");
        errorBox.setAttribute("role", "alert");
        statusBar.append(maskSummary, errorBox);
        sidebar.append(
          titleField,
          deckField,
          cardModeField,
          modeField,
          replaceRow,
          recognitionBox,
          aiBox,
          maskBox,
          statusBar
        );
        body.append(stageCol, sidebar);
        root.append(header, body);
        container.append(root);
        function setCardMode(nextMode) {
          if (cardMode === nextMode) return;
          cardMode = nextMode;
          if (cardMode === "recognition") {
            cancelActiveAiDetect();
            draftPolygon = [];
            draftRect = null;
            selectedIds.clear();
            if (recognitionFields.length === 0) {
              recognitionFields = DEFAULT_RECOGNITION_LABELS.map((label) => ({ label, value: "" }));
              renderRecognitionFields();
            }
            stage.setPanToolActive(true);
          } else {
            stage.setPanToolActive(tool === "pan");
          }
          showError("");
          renderAll();
        }
        btnModeOcc.addEventListener("click", () => setCardMode("occlusion"), { signal });
        btnModeRec.addEventListener("click", () => setCardMode("recognition"), { signal });
        renderRecognitionFields();
        function showError(msg) {
          if (!signal.aborted) errorBox.textContent = msg;
        }
        function pushHistory() {
          undoStack.push(cloneMasks(masks));
          if (undoStack.length > MAX_HISTORY) undoStack.shift();
          redoStack = [];
          updateControls();
        }
        function undo() {
          const prev = undoStack.pop();
          if (!prev) return;
          redoStack.push(cloneMasks(masks));
          masks = prev;
          selectedIds = new Set([...selectedIds].filter((id) => masks.some((m) => m.id === id)));
          draftPolygon = [];
          renderAll();
        }
        function redo() {
          const next = redoStack.pop();
          if (!next) return;
          undoStack.push(cloneMasks(masks));
          masks = next;
          selectedIds = new Set([...selectedIds].filter((id) => masks.some((m) => m.id === id)));
          draftPolygon = [];
          renderAll();
        }
        function setTool(nextTool) {
          tool = nextTool;
          if (tool !== "polygon") {
            draftPolygon = [];
          }
          stage.setPanToolActive(tool === "pan");
          renderAll();
        }
        function nextOrder() {
          return masks.reduce((max, m) => Math.max(max, m.order + 1), 0);
        }
        function groupSelected() {
          if (selectedIds.size < 2) {
            showError("Csoportos\xEDt\xE1shoz jel\xF6lj ki legal\xE1bb 2 maszkot (Shift+kattint\xE1s).");
            return;
          }
          pushHistory();
          const gid = `g-${crypto.randomUUID().slice(0, 8)}`;
          masks = normalizeMaskGroups(
            masks.map((m) => selectedIds.has(m.id) ? { ...m, groupId: gid } : m)
          );
          showError("");
          renderAll();
        }
        function ungroupSelected() {
          const hasGrouped = masks.some((m) => selectedIds.has(m.id) && m.groupId !== null);
          if (!hasGrouped) return;
          pushHistory();
          masks = normalizeMaskGroups(
            masks.map((m) => selectedIds.has(m.id) ? { ...m, groupId: null } : m)
          );
          showError("");
          renderAll();
        }
        function deleteSelected() {
          if (selectedIds.size === 0) return;
          pushHistory();
          masks = normalizeMaskGroups(masks.filter((m) => !selectedIds.has(m.id)));
          selectedIds.clear();
          showError("");
          renderAll();
        }
        function commitPolygon() {
          if (draftPolygon.length < 3) {
            showError("A soksz\xF6g lez\xE1r\xE1s\xE1hoz legal\xE1bb 3 cs\xFAcs sz\xFCks\xE9ges.");
            return;
          }
          if (Math.abs(shoelaceArea(draftPolygon)) < MIN_POLYGON_AREA) {
            showError("A soksz\xF6g ter\xFClete t\xFAl kicsi (nem lehet egy vonalban).");
            return;
          }
          pushHistory();
          const id = `m-${crypto.randomUUID().slice(0, 8)}`;
          const newPoly = {
            id,
            kind: "polygon",
            points: draftPolygon.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) })),
            groupId: null,
            order: nextOrder()
          };
          masks = [...masks, newPoly];
          selectedIds = /* @__PURE__ */ new Set([id]);
          draftPolygon = [];
          showError("");
          renderAll();
        }
        function updateInspector() {
          const singleId = selectedIds.size === 1 ? [...selectedIds][0] : void 0;
          const selected = singleId ? masks.find((m) => m.id === singleId) : void 0;
          if (!selected) {
            maskEmpty.hidden = false;
            maskEmpty.textContent = selectedIds.size > 1 ? `${selectedIds.size} maszk kijel\xF6lve \u2014 haszn\xE1ld a Csoport (G) vagy T\xF6rl\xE9s gombot.` : "Jel\xF6lj ki egy maszkot a r\xE9szletek szerkeszt\xE9s\xE9hez.";
            maskFields.hidden = true;
            return;
          }
          maskEmpty.hidden = true;
          maskFields.hidden = false;
          if (document.activeElement !== maskLabelInput) {
            maskLabelInput.value = selected.label ?? "";
          }
          if (document.activeElement !== maskNoteInput) {
            maskNoteInput.value = selected.note ?? "";
          }
          maskNoteCounter.textContent = `${(selected.note ?? "").length} / ${MAX_MASK_NOTE_LEN}`;
          const badges = groupBadgeMap(masks);
          maskGroupInfo.textContent = selected.groupId ? `Csoport: ${badges.get(selected.groupId) ?? selected.groupId}` : "Nincs csoportban (\xF6n\xE1ll\xF3 k\xE1rtya)";
        }
        function updateControls() {
          const isRec = cardMode === "recognition";
          btnModeOcc.classList.toggle("is-active", !isRec);
          btnModeRec.classList.toggle("is-active", isRec);
          toolGroup.hidden = isRec;
          modeField.hidden = isRec;
          aiBox.hidden = isRec;
          maskBox.hidden = isRec;
          recognitionBox.hidden = !isRec;
          for (const [id, btn] of toolButtons) {
            btn.classList.toggle("is-active", tool === id);
          }
          btnGroup.disabled = selectedIds.size < 2;
          btnUngroup.disabled = !masks.some((m) => selectedIds.has(m.id) && m.groupId !== null);
          btnDelete.disabled = selectedIds.size === 0;
          btnUndo.disabled = undoStack.length === 0;
          btnRedo.disabled = redoStack.length === 0;
          if (isRec) {
            const hasRecContent = recognitionFields.some((f) => f.value.trim().length > 0) || cardNoteText.trim().length > 0;
            maskSummary.textContent = hasRecContent ? "Felismer\xE9s m\xF3d (0 maszk) \u2192 1 tanul\xF3k\xE1rtya" : "T\xF6lts ki legal\xE1bb 1 szempontmez\u0151t vagy jegyzetet a ment\xE9shez.";
            btnSave.disabled = saving || !hasImage || !hasRecContent;
          } else {
            const cardCount = new Set(masks.map((m) => m.groupId ? `g:${m.groupId}` : `m:${m.id}`)).size;
            maskSummary.textContent = masks.length === 0 ? "Legal\xE1bb 1 maszk sz\xFCks\xE9ges a ment\xE9shez." : `${masks.length} maszk \u2192 ${cardCount} tanul\xF3k\xE1rtya`;
            btnSave.disabled = saving || !hasImage || masks.length === 0;
          }
          btnAiCancel.hidden = !aiBusy;
          aiDetectBtnHandle.update({
            label: aiBusy ? "AI elemz\xE9s\u2026" : "AI automatikus kitakar\xE1s",
            disabled: aiBusy || saving || !hasImage || isRec
          });
        }
        function cancelActiveAiDetect(statusMsg) {
          aiGeneration += 1;
          if (activeAiRequestId) {
            const reqId = activeAiRequestId;
            activeAiRequestId = null;
            void ctx.call("cancel-detect", { requestId: reqId }).catch(() => void 0);
          }
          if (aiBusy) {
            aiBusy = false;
            if (statusMsg !== void 0 && !signal.aborted) {
              aiStatusEl.textContent = statusMsg;
            }
            if (!signal.aborted) updateControls();
          }
        }
        btnAiCancel.addEventListener(
          "click",
          () => cancelActiveAiDetect("AI elemz\xE9s megszak\xEDtva."),
          { signal }
        );
        async function runAiDetect(opts) {
          if (!hasImage || signal.aborted) return;
          if (aiBusy) cancelActiveAiDetect();
          const gen = ++aiGeneration;
          const requestId = crypto.randomUUID();
          activeAiRequestId = requestId;
          aiBusy = true;
          showError("");
          aiStatusEl.textContent = opts.auto ? "Automatikus AI felirat-felismer\xE9s folyamatban\u2026" : "AI k\xE9pelemz\xE9s folyamatban\u2026";
          updateControls();
          try {
            const payload = {
              requestId,
              ...uploadedImage ? { imageBase64: uploadedImage.base64 } : { imageId: existingNote?.imageId ?? activeProposal?.imageId },
              ...aiFocusInput.value.trim() ? { focus: aiFocusInput.value.trim() } : {},
              ...titleInput.value.trim() ? { titleHint: titleInput.value.trim() } : {},
              modeHint: modeSelect.value
            };
            const res = await ctx.call("detect-masks", payload);
            if (signal.aborted || gen !== aiGeneration) return;
            if (opts.auto && masks.length > 0) {
              aiStatusEl.textContent = "A k\xE9zi maszkok megmaradtak \u2014 az AI javaslatot nem \xEDrtuk fel\xFCl.";
              return;
            }
            pushHistory();
            masks = cloneMasks(res.masks);
            selectedIds.clear();
            if (!titleInput.value.trim() && res.title) {
              titleInput.value = res.title;
            }
            aiStatusEl.textContent = `${res.masks.length} maszk felismerve (${res.modelUsed}) \xB7 Ctrl+Z visszavonja.`;
            tool = "select";
            stage.setPanToolActive(false);
            renderAll();
          } catch (cause) {
            if (signal.aborted || gen !== aiGeneration) return;
            const msg = cause instanceof Error ? cause.message : String(cause);
            aiStatusEl.textContent = "";
            if (!opts.auto) {
              showError(msg);
            } else {
              aiStatusEl.textContent = `Automatikus felismer\xE9s sikertelen: ${msg}`;
            }
          } finally {
            if (activeAiRequestId === requestId) {
              activeAiRequestId = null;
            }
            if (gen === aiGeneration) {
              aiBusy = false;
              if (!signal.aborted) updateControls();
            }
          }
        }
        function renderOverlay() {
          stage.overlayLayer.replaceChildren();
          const { width: w, height: h } = stage.getDimensions();
          const handleR = Math.max(5, Math.min(w, h) * 9e-3);
          if (draftRect) {
            const x = Math.min(draftRect.start.x, draftRect.current.x) * w;
            const y = Math.min(draftRect.start.y, draftRect.current.y) * h;
            const rw = Math.abs(draftRect.current.x - draftRect.start.x) * w;
            const rh = Math.abs(draftRect.current.y - draftRect.start.y) * h;
            stage.overlayLayer.append(
              svgEl("rect", {
                x,
                y,
                width: rw,
                height: rh,
                class: "io-draft-shape"
              })
            );
          }
          if (draftPolygon.length > 0) {
            const pts = pointerHover ? [...draftPolygon, pointerHover] : draftPolygon;
            stage.overlayLayer.append(
              svgEl("polyline", {
                points: pts.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(" "),
                class: "io-draft-shape"
              })
            );
            for (let i = 0; i < draftPolygon.length; i++) {
              const p = draftPolygon[i];
              stage.overlayLayer.append(
                svgEl("circle", {
                  cx: p.x * w,
                  cy: p.y * h,
                  r: i === 0 ? handleR * 1.25 : handleR,
                  class: i === 0 ? "io-handle-first" : "io-handle"
                })
              );
            }
          }
          if (tool === "select" && selectedIds.size === 1) {
            const id = [...selectedIds][0];
            const m = masks.find((item) => item.id === id);
            if (m?.kind === "rect") {
              const rx = m.x * w;
              const ry = m.y * h;
              const rw = m.w * w;
              const rh = m.h * h;
              const handles = [
                ["nw", rx, ry],
                ["n", rx + rw / 2, ry],
                ["ne", rx + rw, ry],
                ["e", rx + rw, ry + rh / 2],
                ["se", rx + rw, ry + rh],
                ["s", rx + rw / 2, ry + rh],
                ["sw", rx, ry + rh],
                ["w", rx, ry + rh / 2]
              ];
              for (const [hKey, hx, hy] of handles) {
                stage.overlayLayer.append(
                  svgEl("rect", {
                    x: hx - handleR,
                    y: hy - handleR,
                    width: handleR * 2,
                    height: handleR * 2,
                    class: "io-resize-handle",
                    "data-resize-handle": hKey,
                    "data-mask-id": m.id
                  })
                );
              }
            } else if (m?.kind === "polygon") {
              for (let i = 0; i < m.points.length; i++) {
                const pt = m.points[i];
                stage.overlayLayer.append(
                  svgEl("circle", {
                    cx: pt.x * w,
                    cy: pt.y * h,
                    r: handleR,
                    class: "io-vertex-handle",
                    "data-vertex-index": i,
                    "data-mask-id": m.id
                  })
                );
              }
            }
          }
        }
        function renderAll() {
          if (cardMode === "recognition") {
            stage.renderMasks([], () => ({}));
            stage.overlayLayer.replaceChildren();
            updateControls();
            return;
          }
          const badges = groupBadgeMap(masks);
          stage.renderMasks(masks, (m) => ({
            selected: selectedIds.has(m.id),
            groupBadge: m.groupId ? badges.get(m.groupId) : void 0
          }));
          renderOverlay();
          updateInspector();
          updateControls();
        }
        maskLabelInput.addEventListener(
          "input",
          () => {
            if (selectedIds.size !== 1) return;
            const id = [...selectedIds][0];
            const val = maskLabelInput.value;
            masks = masks.map((m) => m.id === id ? { ...m, label: val || void 0 } : m);
          },
          { signal }
        );
        maskNoteInput.addEventListener(
          "input",
          () => {
            if (selectedIds.size !== 1) return;
            const id = [...selectedIds][0];
            const val = maskNoteInput.value.slice(0, MAX_MASK_NOTE_LEN);
            masks = masks.map((m) => m.id === id ? { ...m, note: val || void 0 } : m);
            maskNoteCounter.textContent = `${val.length} / ${MAX_MASK_NOTE_LEN}`;
          },
          { signal }
        );
        async function loadFile(file, fallbackName) {
          try {
            showError("");
            cancelActiveAiDetect();
            const prepared = await prepareImageForUpload(file);
            if (signal.aborted) {
              URL.revokeObjectURL(prepared.previewUrl);
              return;
            }
            if (uploadedImage) {
              URL.revokeObjectURL(uploadedImage.previewUrl);
            }
            if (acquiredExisting) {
              acquiredExisting.release();
              acquiredExisting = null;
            }
            uploadedImage = prepared;
            imageWidth = prepared.width;
            imageHeight = prepared.height;
            hasImage = true;
            stageHost.hidden = false;
            dropHint.hidden = true;
            btnReplaceImg.textContent = "K\xE9p cser\xE9je\u2026";
            imgInfo.textContent = `${imageWidth} \xD7 ${imageHeight} px`;
            stage.setImage(prepared.previewUrl, imageWidth, imageHeight);
            if (!titleInput.value.trim() && fallbackName) {
              titleInput.value = fallbackName.replace(/\.[^.]+$/, "").slice(0, 200);
            }
            renderAll();
            const autoEnabled = aiSettings?.autoDetectOnPaste !== false;
            if (autoEnabled && cardMode === "occlusion" && !existingNote && !activeProposal && masks.length === 0) {
              void runAiDetect({ auto: true });
            }
          } catch (cause) {
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }
        function handleIncomingFiles(rawFiles) {
          const classified = classifyDroppedFiles(rawFiles);
          if (classified.images.length === 0 && classified.pdfs.length === 0) {
            if (classified.errors.length > 0) {
              showError(classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n"));
            }
            return;
          }
          if (classified.pdfs.length > 0 && classified.images.length === 0) {
            const pdfFile = classified.pdfs[0];
            const extraErrors = [...classified.errors];
            if (classified.pdfs.length > 1) {
              extraErrors.push({
                fileName: "(PDF)",
                reason: `Egyszerre 1 PDF nyithat\xF3 meg \u2014 ${classified.pdfs.length - 1} tov\xE1bbi PDF kihagyva.`
              });
            }
            openPdfImportDialog({
              ctx,
              parentSignal: signal,
              decks,
              defaultDeckId: deckSelect.value !== "__create_new__" ? deckSelect.value : defaultDeckId,
              file: pdfFile,
              initialErrors: extraErrors,
              onSinglePageRendered: (blob, suggestedTitle) => {
                void loadFile(blob, suggestedTitle);
              },
              onImported: (freshState) => {
                onSaved(freshState, "");
                handle?.dispose();
              }
            });
            return;
          }
          if (classified.images.length === 1 && classified.pdfs.length === 0) {
            const single = classified.images[0];
            void loadFile(single, single.name).then(() => {
              if (classified.errors.length > 0 && !signal.aborted) {
                showError(classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n"));
              }
            });
            return;
          }
          const allErrors = [...classified.errors];
          for (const skippedPdf of classified.pdfs) {
            allErrors.push({
              fileName: skippedPdf.name,
              reason: "Vegyes k\xE9p+PDF dropn\xE1l a PDF-et k\xFCl\xF6n h\xFAzd be az oldalv\xE1laszt\xF3hoz."
            });
          }
          openBatchImageImportDialog({
            ctx,
            parentSignal: signal,
            decks,
            defaultDeckId: deckSelect.value !== "__create_new__" ? deckSelect.value : defaultDeckId,
            files: classified.images,
            validationErrors: allErrors,
            onImported: (freshState) => {
              onSaved(freshState, "");
              handle?.dispose();
            }
          });
        }
        fileInput.addEventListener(
          "change",
          () => {
            const files = fileInput.files ? Array.from(fileInput.files) : [];
            fileInput.value = "";
            if (files.length > 0) handleIncomingFiles(files);
          },
          { signal }
        );
        root.addEventListener(
          "dragover",
          (event) => {
            event.preventDefault();
            root.classList.add("is-dragover");
          },
          { signal }
        );
        root.addEventListener(
          "dragleave",
          () => {
            root.classList.remove("is-dragover");
          },
          { signal }
        );
        root.addEventListener(
          "drop",
          (event) => {
            event.preventDefault();
            root.classList.remove("is-dragover");
            handleIncomingFiles(event.dataTransfer?.files);
          },
          { signal }
        );
        window.addEventListener(
          "paste",
          (event) => {
            if (signal.aborted) return;
            if (isEditableTarget(event.target)) return;
            const file = extractImageFileFromClipboard(event);
            if (file) {
              event.preventDefault();
              void loadFile(file, "V\xE1g\xF3lap k\xE9p");
            }
          },
          { signal }
        );
        stage.svg.addEventListener(
          "pointerdown",
          (event) => {
            if (!hasImage || event.button !== 0 || tool === "pan" || cardMode === "recognition") return;
            const target = event.target;
            const pt = stage.clientToNormalized(event.clientX, event.clientY);
            if (tool === "rect") {
              event.preventDefault();
              draftRect = { start: pt, current: pt };
              stage.svg.setPointerCapture(event.pointerId);
              renderOverlay();
              return;
            }
            if (tool === "polygon") {
              event.preventDefault();
              if (draftPolygon.length >= 3) {
                const first = draftPolygon[0];
                const dx = (pt.x - first.x) * imageWidth;
                const dy = (pt.y - first.y) * imageHeight;
                const thresh = Math.max(12, Math.min(imageWidth, imageHeight) * 0.02);
                if (Math.hypot(dx, dy) <= thresh) {
                  commitPolygon();
                  return;
                }
              }
              draftPolygon = [...draftPolygon, pt];
              renderOverlay();
              return;
            }
            if (tool === "select") {
              event.preventDefault();
              const resizeHandle = target?.getAttribute("data-resize-handle");
              const handleMaskId = target?.getAttribute("data-mask-id");
              if (resizeHandle && handleMaskId) {
                const m = masks.find((item) => item.id === handleMaskId);
                if (m?.kind === "rect") {
                  dragOp = { kind: "resize", maskId: m.id, handle: resizeHandle, origRect: { ...m }, moved: false };
                  stage.svg.setPointerCapture(event.pointerId);
                  return;
                }
              }
              const vIdxStr = target?.getAttribute("data-vertex-index");
              if (vIdxStr !== null && vIdxStr !== void 0 && handleMaskId) {
                const m = masks.find((item) => item.id === handleMaskId);
                const vIdx = Number(vIdxStr);
                if (m?.kind === "polygon" && Number.isInteger(vIdx)) {
                  dragOp = {
                    kind: "vertex",
                    maskId: m.id,
                    vertexIndex: vIdx,
                    origPoly: { ...m, points: m.points.map((p) => ({ ...p })) },
                    moved: false
                  };
                  stage.svg.setPointerCapture(event.pointerId);
                  return;
                }
              }
              let hit = null;
              for (let i = masks.length - 1; i >= 0; i--) {
                if (pointInMask(pt, masks[i])) {
                  hit = masks[i];
                  break;
                }
              }
              if (hit) {
                if (event.shiftKey) {
                  if (selectedIds.has(hit.id)) selectedIds.delete(hit.id);
                  else selectedIds.add(hit.id);
                } else if (!selectedIds.has(hit.id)) {
                  selectedIds = /* @__PURE__ */ new Set([hit.id]);
                }
                dragOp = { kind: "move", startPt: pt, originMasks: cloneMasks(masks), moved: false };
                stage.svg.setPointerCapture(event.pointerId);
              } else {
                selectedIds.clear();
              }
              renderAll();
            }
          },
          { signal }
        );
        stage.svg.addEventListener(
          "pointermove",
          (event) => {
            if (!hasImage) return;
            const pt = stage.clientToNormalized(event.clientX, event.clientY);
            if (tool === "polygon" && draftPolygon.length > 0) {
              pointerHover = pt;
              renderOverlay();
              return;
            }
            if (draftRect) {
              draftRect = { ...draftRect, current: pt };
              renderOverlay();
              return;
            }
            if (!dragOp) return;
            if (dragOp.kind === "move") {
              const dx = pt.x - dragOp.startPt.x;
              const dy = pt.y - dragOp.startPt.y;
              if (!dragOp.moved && Math.hypot(dx, dy) > 1e-3) {
                pushHistory();
                dragOp.moved = true;
              }
              if (!dragOp.moved) return;
              masks = dragOp.originMasks.map((orig) => {
                if (!selectedIds.has(orig.id)) return orig;
                if (orig.kind === "rect") {
                  const nx = Math.min(1 - orig.w, Math.max(0, orig.x + dx));
                  const ny = Math.min(1 - orig.h, Math.max(0, orig.y + dy));
                  return { ...orig, x: nx, y: ny };
                }
                let minX = 1;
                let maxX = 0;
                let minY = 1;
                let maxY = 0;
                for (const p of orig.points) {
                  if (p.x < minX) minX = p.x;
                  if (p.x > maxX) maxX = p.x;
                  if (p.y < minY) minY = p.y;
                  if (p.y > maxY) maxY = p.y;
                }
                const cdx = Math.min(1 - maxX, Math.max(-minX, dx));
                const cdy = Math.min(1 - maxY, Math.max(-minY, dy));
                return { ...orig, points: orig.points.map((p) => ({ x: p.x + cdx, y: p.y + cdy })) };
              });
              renderAll();
              return;
            }
            if (dragOp.kind === "resize") {
              if (!dragOp.moved) {
                pushHistory();
                dragOp.moved = true;
              }
              const r = dragOp.origRect;
              let x1 = r.x;
              let y1 = r.y;
              let x2 = r.x + r.w;
              let y2 = r.y + r.h;
              const h = dragOp.handle;
              if (h.includes("w")) x1 = Math.min(x2 - MIN_RECT_DIM, clamp01(pt.x));
              if (h.includes("e")) x2 = Math.max(x1 + MIN_RECT_DIM, clamp01(pt.x));
              if (h.includes("n")) y1 = Math.min(y2 - MIN_RECT_DIM, clamp01(pt.y));
              if (h.includes("s")) y2 = Math.max(y1 + MIN_RECT_DIM, clamp01(pt.y));
              const targetMaskId = dragOp.maskId;
              masks = masks.map(
                (m) => m.id === targetMaskId && m.kind === "rect" ? { ...m, x: x1, y: y1, w: x2 - x1, h: y2 - y1 } : m
              );
              renderAll();
              return;
            }
            if (dragOp.kind === "vertex") {
              if (!dragOp.moved) {
                pushHistory();
                dragOp.moved = true;
              }
              const targetMaskId = dragOp.maskId;
              const vIdx = dragOp.vertexIndex;
              masks = masks.map((m) => {
                if (m.id !== targetMaskId || m.kind !== "polygon") return m;
                const nextPts = m.points.map((p, i) => i === vIdx ? { x: clamp01(pt.x), y: clamp01(pt.y) } : p);
                return { ...m, points: nextPts };
              });
              renderAll();
            }
          },
          { signal }
        );
        const finishPointer = (event) => {
          if (draftRect) {
            const x = clamp01(Math.min(draftRect.start.x, draftRect.current.x));
            const y = clamp01(Math.min(draftRect.start.y, draftRect.current.y));
            const w = Math.min(1 - x, Math.abs(draftRect.current.x - draftRect.start.x));
            const h = Math.min(1 - y, Math.abs(draftRect.current.y - draftRect.start.y));
            draftRect = null;
            if (w >= MIN_RECT_DIM && h >= MIN_RECT_DIM) {
              pushHistory();
              const id = `m-${crypto.randomUUID().slice(0, 8)}`;
              const rect = { id, kind: "rect", x, y, w, h, groupId: null, order: nextOrder() };
              masks = [...masks, rect];
              selectedIds = /* @__PURE__ */ new Set([id]);
              showError("");
            }
            if (stage.svg.hasPointerCapture(event.pointerId)) {
              stage.svg.releasePointerCapture(event.pointerId);
            }
            renderAll();
            return;
          }
          if (dragOp) {
            dragOp = null;
            if (stage.svg.hasPointerCapture(event.pointerId)) {
              stage.svg.releasePointerCapture(event.pointerId);
            }
          }
        };
        stage.svg.addEventListener("pointerup", finishPointer, { signal });
        stage.svg.addEventListener("pointercancel", finishPointer, { signal });
        stage.svg.addEventListener(
          "dblclick",
          (event) => {
            if (tool === "polygon" && draftPolygon.length >= 3) {
              event.preventDefault();
              commitPolygon();
            }
          },
          { signal }
        );
        const handleKeyDownCapture = (event) => {
          if (signal.aborted) return;
          if (event.key === "Escape") {
            if (draftPolygon.length > 0) {
              event.preventDefault();
              event.stopPropagation();
              draftPolygon = [];
              pointerHover = null;
              renderAll();
              return;
            }
            if (draftRect) {
              event.preventDefault();
              event.stopPropagation();
              draftRect = null;
              renderOverlay();
              return;
            }
            if (selectedIds.size > 0 && !isEditableTarget(event.target)) {
              event.preventDefault();
              event.stopPropagation();
              selectedIds.clear();
              renderAll();
              return;
            }
            return;
          }
          if (isEditableTarget(event.target) || cardMode === "recognition") return;
          const mod = event.ctrlKey || event.metaKey;
          if (mod && event.key.toLowerCase() === "z") {
            event.preventDefault();
            if (event.shiftKey) redo();
            else undo();
            return;
          }
          if (mod && event.key.toLowerCase() === "y") {
            event.preventDefault();
            redo();
            return;
          }
          if (mod || event.altKey) return;
          const key = event.key.toLowerCase();
          if (key === "v") {
            event.preventDefault();
            setTool("select");
          } else if (key === "r") {
            event.preventDefault();
            setTool("rect");
          } else if (key === "p") {
            event.preventDefault();
            setTool("polygon");
          } else if (key === "h") {
            event.preventDefault();
            setTool("pan");
          } else if (key === "g") {
            event.preventDefault();
            groupSelected();
          } else if (key === "u") {
            event.preventDefault();
            ungroupSelected();
          } else if (key === "enter" && tool === "polygon" && draftPolygon.length >= 3) {
            event.preventDefault();
            commitPolygon();
          } else if (event.key === "Delete" || event.key === "Backspace") {
            if (selectedIds.size > 0) {
              event.preventDefault();
              deleteSelected();
            }
          }
        };
        container.addEventListener("keydown", handleKeyDownCapture, { capture: true, signal });
        btnSave.addEventListener(
          "click",
          async () => {
            if (saving || signal.aborted) return;
            try {
              showError("");
              if (!hasImage) throw new Error("El\u0151bb v\xE1lassz ki egy k\xE9pet.");
              let deckId = deckSelect.value;
              if (!deckId) throw new Error("V\xE1lassz egy paklit.");
              const meta = validateNoteMetadata(titleInput.value, imageWidth, imageHeight);
              const validMasks = cardMode === "recognition" ? [] : validateMasks(masks, "occlusion");
              const validRec = cardMode === "recognition" ? validateRecognitionContent(recognitionFields, cardNoteText) : null;
              saving = true;
              updateControls();
              if (deckId === "__create_new__") {
                const name = newDeckNameInput?.value.trim() || activeProposal?.suggestedDeckName || "\xC1ltal\xE1nos";
                const createdDeckState = await ctx.call("create-deck", { name });
                if (signal.aborted) return;
                const created = createdDeckState.decks[createdDeckState.decks.length - 1];
                if (!created) throw new Error("A pakli l\xE9trehoz\xE1sa sikertelen.");
                deckId = created.id;
              }
              const payload = {
                ...existingNote ? { id: existingNote.id } : {},
                ...activeProposal ? { proposalId: activeProposal.id } : {},
                deckId,
                title: meta.title,
                mode: modeSelect.value,
                cardMode,
                masks: validMasks,
                ...validRec ? {
                  recognitionFields: validRec.recognitionFields,
                  ...validRec.note !== void 0 ? { note: validRec.note } : {}
                } : {},
                ...uploadedImage ? {
                  image: {
                    base64: uploadedImage.base64,
                    width: uploadedImage.width,
                    height: uploadedImage.height
                  }
                } : {}
              };
              const result = await ctx.call("save-note", payload);
              if (signal.aborted) return;
              onSaved(result.state, result.noteId);
              handle?.dispose();
            } catch (cause) {
              showError(cause instanceof Error ? cause.message : String(cause));
            } finally {
              saving = false;
              if (!signal.aborted) updateControls();
            }
          },
          { signal }
        );
        const initialImageOwner = existingNote ?? activeProposal;
        if (initialImageOwner) {
          void imageCache.acquireImageUrl(initialImageOwner.imageId).then((acquired) => {
            if (signal.aborted) {
              acquired.release();
              return;
            }
            acquiredExisting = acquired;
            stage.setImage(acquired.url, initialImageOwner.imageWidth, initialImageOwner.imageHeight);
            renderAll();
          }).catch((cause) => {
            showError(cause instanceof Error ? cause.message : String(cause));
          });
        } else if (initialFile) {
          void loadFile(initialFile, initialFile.name);
        }
        if (cardMode === "recognition") {
          stage.setPanToolActive(true);
        }
        renderAll();
        return () => {
          recFieldsRenderScope?.abort();
          cancelActiveAiDetect();
          aiDetectBtnHandle.dispose();
          scope.abort();
          if (acquiredExisting) {
            acquiredExisting.release();
            acquiredExisting = null;
          }
          if (uploadedImage) {
            URL.revokeObjectURL(uploadedImage.previewUrl);
            uploadedImage = null;
          }
          stage.clearImage();
          root.remove();
        };
      }
    },
    { signal: parentSignal }
  );
  return handle;
}

// src/review.ts
function lifetime2(...parents) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const valid = parents.filter((p) => Boolean(p));
  for (const parent of valid) {
    if (parent.aborted) abort();
    else parent.addEventListener("abort", abort, { once: true });
  }
  controller.signal.addEventListener(
    "abort",
    () => {
      for (const parent of valid) parent.removeEventListener("abort", abort);
    },
    { once: true }
  );
  if (controller.signal.aborted) {
    for (const parent of valid) parent.removeEventListener("abort", abort);
  }
  return controller;
}
function el2(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== void 0) node.textContent = text;
  return node;
}
function isEditableTarget2(target) {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}
var RATINGS = [
  { value: 1, label: "\xDAjra", key: "1", cls: "io-rate-again" },
  { value: 2, label: "Neh\xE9z", key: "2", cls: "io-rate-hard" },
  { value: 3, label: "J\xF3", key: "3", cls: "io-rate-good" },
  { value: 4, label: "K\xF6nny\u0171", key: "4", cls: "io-rate-easy" }
];
function openReviewSurface(options) {
  const { ctx, parentSignal, imageCache, mode, deckId, noteId, title, onStateChanged } = options;
  const isPractice = mode === "practice";
  const handle = ctx.ui.openSurface(
    {
      title: title ?? (isPractice ? "K\xE9pkitakar\xE1s \u2014 Gyakorl\xF3 m\xF3d" : "K\xE9pkitakar\xE1s \u2014 Ism\xE9tl\xE9s"),
      background: "opaque",
      content: (container, hostSignal) => {
        const scope = lifetime2(parentSignal, hostSignal, ctx.signal);
        const signal = scope.signal;
        const root = el2("div", `io-root io-surface io-review-surface${isPractice ? " io-practice-mode" : ""}`);
        root.tabIndex = -1;
        root.setAttribute("data-plugin-initial-focus", "");
        const header = el2("header", "io-surface-header");
        const titleEl = el2("h2", "io-surface-title", isPractice ? "Gyakorl\xF3 m\xF3d" : "FSRS-6 Ism\xE9tl\xE9s");
        const counterEl = el2("span", "io-muted io-review-counter", "Bet\xF6lt\xE9s\u2026");
        const controls = el2("div", "io-toolbar-group");
        const btnToggleMasks = el2("button", "io-btn io-btn-sm", "Maszkok ki/be (T)");
        btnToggleMasks.type = "button";
        const btnZoomOut = el2("button", "io-btn io-btn-sm", "\u2212");
        btnZoomOut.type = "button";
        const zoomLabel = el2("span", "io-zoom-label", "100%");
        const btnZoomIn = el2("button", "io-btn io-btn-sm", "+");
        btnZoomIn.type = "button";
        const btnFit = el2("button", "io-btn io-btn-sm", "Igaz\xEDt\xE1s");
        btnFit.type = "button";
        controls.append(btnToggleMasks, btnZoomOut, zoomLabel, btnZoomIn, btnFit);
        header.append(titleEl, counterEl, controls);
        const practiceBanner = isPractice ? el2("p", "io-practice-banner", "Gyakorl\xF3 m\xF3d: az itt l\xE1tott k\xE1rty\xE1k nem m\xF3dos\xEDtj\xE1k az FSRS-6 \xFCtemez\xE9st.") : null;
        const stageWrap = el2("div", "io-review-stage-wrap");
        const emptyBox = el2("div", "io-review-empty");
        emptyBox.hidden = true;
        const stage = new SvgStage({
          container: stageWrap,
          signal,
          interactivePan: true,
          onTransformChange: (t) => {
            zoomLabel.textContent = `${Math.round(t.zoom * 100)}%`;
          }
        });
        stage.setPanToolActive(true);
        btnZoomOut.addEventListener("click", () => stage.zoomBy(1 / 1.25), { signal });
        btnZoomIn.addEventListener("click", () => stage.zoomBy(1.25), { signal });
        btnFit.addEventListener("click", () => stage.fitToView(), { signal });
        const noteCallout = el2("div", "io-review-note-callout");
        noteCallout.hidden = true;
        const footer = el2("footer", "io-review-footer");
        const actionRow = el2("div", "io-review-actions");
        const errorBox = el2("p", "io-error");
        errorBox.setAttribute("role", "alert");
        footer.append(noteCallout, actionRow, errorBox);
        root.append(header);
        if (practiceBanner) root.append(practiceBanner);
        root.append(stageWrap, emptyBox, footer);
        container.append(root);
        let currentTicket = null;
        let practiceItems = [];
        let practiceIndex = 0;
        let currentCard = null;
        let currentNote = null;
        let currentImage = null;
        let actionsRenderScope = null;
        let revealed = false;
        let toggleAllHidden = false;
        let busy = false;
        let pendingRequestIds = /* @__PURE__ */ new Map();
        function releaseCurrentImage() {
          if (currentImage) {
            currentImage.release();
            currentImage = null;
          }
        }
        function showError(msg) {
          if (!signal.aborted) errorBox.textContent = msg;
        }
        function renderNoteCallout() {
          noteCallout.replaceChildren();
          if (!currentNote || !currentCard) {
            noteCallout.hidden = true;
            return;
          }
          if (currentNote.cardMode === "recognition") {
            const filledFields = (currentNote.recognitionFields ?? []).filter(
              (f) => f.value.trim().length > 0
            );
            if (!revealed) {
              const promptWrap = el2("div", "io-rec-prompt-box");
              promptWrap.append(
                el2(
                  "p",
                  "io-rec-prompt-text",
                  "Azonos\xEDtsd a k\xE9pen l\xE1that\xF3 strukt\xFAr\xE1kat \xE9s f\u0151bb jellemz\u0151ket!"
                )
              );
              const cueLabels = filledFields.map((f) => f.label.trim()).filter((lbl) => lbl.length > 0);
              if (cueLabels.length > 0) {
                const cueRow = el2("div", "io-rec-cue-row");
                for (const lbl of cueLabels) {
                  cueRow.append(el2("span", "io-rec-cue", lbl));
                }
                promptWrap.append(cueRow);
              }
              noteCallout.append(promptWrap);
              noteCallout.hidden = false;
              return;
            }
            const list = el2("div", "io-rec-answer-list");
            for (const field of filledFields) {
              const row = el2("div", "io-rec-answer-row");
              if (field.label.trim()) {
                row.append(el2("strong", "io-callout-label", field.label.trim()));
              }
              row.append(el2("p", "io-callout-note", field.value.trim()));
              list.append(row);
            }
            const noteText = currentNote.note?.trim();
            if (noteText) {
              const noteRow = el2("div", "io-rec-answer-row");
              noteRow.append(
                el2("strong", "io-callout-label", "Jegyzet"),
                el2("p", "io-callout-note", noteText)
              );
              list.append(noteRow);
            }
            if (list.childElementCount === 0) {
              noteCallout.hidden = true;
              return;
            }
            noteCallout.append(list);
            noteCallout.hidden = false;
            return;
          }
          if (!revealed) {
            noteCallout.hidden = true;
            return;
          }
          const matching = currentNote.masks.filter(
            (m) => getMaskTargetKey(m) === currentCard.targetKey && (m.label || m.note)
          );
          if (matching.length === 0) {
            noteCallout.hidden = true;
            return;
          }
          for (const m of matching) {
            if (m.label) noteCallout.append(el2("strong", "io-callout-label", m.label));
            if (m.note) noteCallout.append(el2("p", "io-callout-note", m.note));
          }
          noteCallout.hidden = false;
        }
        function renderStageMasks() {
          if (!currentNote || !currentCard) return;
          if (currentNote.cardMode === "recognition") {
            btnToggleMasks.hidden = true;
            stage.renderMasks([], () => ({}));
            renderNoteCallout();
            return;
          }
          btnToggleMasks.hidden = false;
          stage.renderMasks(currentNote.masks, (m) => ({
            visualState: getMaskVisibility(
              m,
              currentCard.targetKey,
              currentNote.mode,
              revealed,
              toggleAllHidden
            )
          }));
          btnToggleMasks.classList.toggle("is-active", toggleAllHidden);
          renderNoteCallout();
        }
        function renderActions() {
          actionsRenderScope?.abort();
          actionsRenderScope = lifetime2(signal);
          const actionSignal = actionsRenderScope.signal;
          actionRow.replaceChildren();
          if (!currentCard || !currentNote) return;
          if (!revealed) {
            const btnReveal = el2("button", "io-btn io-btn-primary io-btn-lg", "V\xE1lasz felfed\xE9se (Space)");
            btnReveal.type = "button";
            btnReveal.disabled = busy;
            btnReveal.addEventListener("click", () => revealAnswer(), { signal: actionSignal });
            actionRow.append(btnReveal);
            return;
          }
          if (isPractice) {
            const isLast = practiceIndex >= practiceItems.length - 1;
            const btnNext = el2(
              "button",
              "io-btn io-btn-primary io-btn-lg",
              isLast ? "Gyakorl\xE1s befejez\xE9se (Space)" : "K\xF6vetkez\u0151 k\xE1rtya (Space)"
            );
            btnNext.type = "button";
            btnNext.addEventListener("click", () => advancePractice(), { signal: actionSignal });
            actionRow.append(btnNext);
            return;
          }
          if (!currentTicket) return;
          for (const r of RATINGS) {
            const wrap = el2("div", "io-rating-col");
            const btn = el2("button", `io-btn io-rate-btn ${r.cls}`);
            btn.type = "button";
            btn.disabled = busy;
            btn.append(
              el2("span", "io-rate-label", r.label),
              el2("span", "io-rate-interval", formatIntervalHu(currentTicket.intervals[r.value]))
            );
            btn.addEventListener("click", () => void submitRating(r.value), { signal: actionSignal });
            wrap.append(btn, el2("span", "io-shortcut-hint", r.key));
            actionRow.append(wrap);
          }
        }
        function revealAnswer() {
          if (!currentCard || revealed || busy) return;
          revealed = true;
          renderStageMasks();
          renderActions();
        }
        async function showItem(card, note, counterText) {
          currentCard = card;
          currentNote = note;
          revealed = false;
          toggleAllHidden = false;
          pendingRequestIds.clear();
          showError("");
          titleEl.textContent = note.title;
          counterEl.textContent = counterText;
          emptyBox.hidden = true;
          stageWrap.hidden = false;
          releaseCurrentImage();
          try {
            const acquired = await imageCache.acquireImageUrl(note.imageId);
            if (signal.aborted || currentCard?.id !== card.id) {
              acquired.release();
              return;
            }
            currentImage = acquired;
            stage.setImage(acquired.url, note.imageWidth, note.imageHeight);
            renderStageMasks();
            renderActions();
          } catch (cause) {
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }
        function showEmpty(heading, detail) {
          releaseCurrentImage();
          stage.clearImage();
          currentCard = null;
          currentNote = null;
          currentTicket = null;
          revealed = false;
          stageWrap.hidden = true;
          noteCallout.hidden = true;
          actionsRenderScope?.abort();
          actionsRenderScope = null;
          actionRow.replaceChildren();
          emptyBox.replaceChildren(
            el2("h3", "io-empty-title", heading),
            el2("p", "io-muted", detail)
          );
          emptyBox.hidden = false;
          counterEl.textContent = "";
        }
        async function loadNextFsrs() {
          if (signal.aborted) return;
          busy = true;
          try {
            const res = await ctx.call("next-review", { deckId, noteId });
            if (signal.aborted) return;
            busy = false;
            if (!res.item) {
              currentTicket = null;
              const detail = res.nextDueAt ? `K\xF6vetkez\u0151 esed\xE9kes k\xE1rtya: ${formatIntervalHu(Math.max(0, res.nextDueAt - Date.now()))} m\xFAlva.` : "Nincs t\xF6bb esed\xE9kes k\xE1rtya ebben a n\xE9zetben.";
              showEmpty("M\xE1ra minden esed\xE9kes k\xE1rty\xE1val v\xE9gezt\xE9l!", detail);
              return;
            }
            currentTicket = res.item;
            await showItem(res.item.card, res.item.note, `H\xE1tral\xE9v\u0151: ${res.remainingDue}`);
          } catch (cause) {
            busy = false;
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }
        async function submitRating(rating) {
          if (busy || !currentTicket || !currentCard || signal.aborted) return;
          busy = true;
          renderActions();
          showError("");
          let reqId = pendingRequestIds.get(rating);
          if (!reqId) {
            reqId = crypto.randomUUID();
            pendingRequestIds.set(rating, reqId);
          }
          try {
            const res = await ctx.call("rate-card", {
              cardId: currentCard.id,
              rating,
              requestId: reqId,
              ticketId: currentTicket.ticketId
            });
            if (signal.aborted) return;
            onStateChanged(res.state);
            busy = false;
            await loadNextFsrs();
          } catch (cause) {
            busy = false;
            showError(cause instanceof Error ? cause.message : String(cause));
            renderActions();
          }
        }
        async function loadPractice() {
          if (signal.aborted) return;
          try {
            const res = await ctx.call("get-practice-queue", { deckId, noteId });
            if (signal.aborted) return;
            practiceItems = res.items;
            practiceIndex = 0;
            if (practiceItems.length === 0) {
              showEmpty("Nincs gyakorolhat\xF3 k\xE1rtya", "Hozz l\xE9tre legal\xE1bb egy k\xE9pkitakar\xE1s k\xE1rty\xE1t a gyakorl\xE1shoz.");
              return;
            }
            const first = practiceItems[0];
            await showItem(first.card, first.note, `1 / ${practiceItems.length}`);
          } catch (cause) {
            showError(cause instanceof Error ? cause.message : String(cause));
          }
        }
        function advancePractice() {
          if (signal.aborted) return;
          practiceIndex += 1;
          const next = practiceItems[practiceIndex];
          if (!next) {
            showEmpty("Gyakorl\xE1s k\xE9sz!", `Mind a(z) ${practiceItems.length} k\xE1rty\xE1t \xE1tn\xE9zted.`);
            return;
          }
          void showItem(next.card, next.note, `${practiceIndex + 1} / ${practiceItems.length}`);
        }
        btnToggleMasks.addEventListener(
          "click",
          () => {
            if (!currentCard || currentNote?.cardMode === "recognition") return;
            toggleAllHidden = !toggleAllHidden;
            renderStageMasks();
          },
          { signal }
        );
        window.addEventListener(
          "keydown",
          (event) => {
            if (signal.aborted || isEditableTarget2(event.target)) return;
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            if (event.code === "Space") {
              if (!currentCard) return;
              event.preventDefault();
              if (!revealed) {
                revealAnswer();
              } else if (isPractice) {
                advancePractice();
              }
              return;
            }
            if (event.key.toLowerCase() === "t" && currentCard && currentNote?.cardMode !== "recognition") {
              event.preventDefault();
              toggleAllHidden = !toggleAllHidden;
              renderStageMasks();
              return;
            }
            if (!isPractice && revealed && !busy && currentTicket) {
              if (event.key === "1" || event.key === "2" || event.key === "3" || event.key === "4") {
                event.preventDefault();
                void submitRating(Number(event.key));
              }
            }
          },
          { signal }
        );
        if (isPractice) {
          void loadPractice();
        } else {
          void loadNextFsrs();
        }
        return () => {
          actionsRenderScope?.abort();
          scope.abort();
          releaseCurrentImage();
          stage.clearImage();
          root.remove();
        };
      }
    },
    { signal: parentSignal }
  );
  return handle;
}

// src/tool-card.ts
var NEW_DECK_OPTION = "__new_deck__";
function el3(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== void 0) node.textContent = text;
  return node;
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function extractProposalDetails(tool) {
  const candidates = [tool.output, tool.result?.details];
  for (const raw of candidates) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw;
    if (typeof obj.proposalId === "string" && obj.proposalId.trim()) {
      return {
        proposalId: obj.proposalId.trim(),
        title: typeof obj.title === "string" ? obj.title : "AI k\xE9pkitakar\xE1s",
        maskCount: typeof obj.maskCount === "number" ? obj.maskCount : 0,
        imageWidth: typeof obj.imageWidth === "number" ? obj.imageWidth : 0,
        imageHeight: typeof obj.imageHeight === "number" ? obj.imageHeight : 0,
        mode: obj.mode === "hide-one-guess-one" ? "hide-one-guess-one" : "hide-all-guess-one",
        suggestedDeckName: typeof obj.suggestedDeckName === "string" ? obj.suggestedDeckName : void 0,
        modelUsed: typeof obj.modelUsed === "string" ? obj.modelUsed : ""
      };
    }
  }
  return null;
}
function buildStaticOverlaySvg(width, height, masks) {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const svg = svgEl("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "io-proposal-svg",
    "aria-hidden": "true"
  });
  for (let i = 0; i < masks.length; i++) {
    const m = masks[i];
    if (m.kind === "rect") {
      svg.append(
        svgEl("rect", {
          x: (m.x * w).toFixed(2),
          y: (m.y * h).toFixed(2),
          width: (m.w * w).toFixed(2),
          height: (m.h * h).toFixed(2),
          rx: Math.max(2, Math.min(w, h) * 4e-3).toFixed(1),
          class: "io-proposal-mask-rect"
        })
      );
      const badgeSize = Math.max(11, Math.min(22, Math.min(w, h) * 0.028));
      const label = svgEl("text", {
        x: ((m.x + m.w / 2) * w).toFixed(2),
        y: ((m.y + m.h / 2) * h).toFixed(2),
        "font-size": badgeSize.toFixed(1),
        "text-anchor": "middle",
        "dominant-baseline": "central",
        class: "io-proposal-mask-num"
      });
      label.textContent = String(i + 1);
      svg.append(label);
    } else if (m.points.length >= 3) {
      svg.append(
        svgEl("polygon", {
          points: m.points.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(" "),
          class: "io-proposal-mask-rect"
        })
      );
    }
  }
  return svg;
}
function createProposalToolRenderer(deps) {
  const { ctx, imageCache, openStudioWithIntent, onStateUpdated } = deps;
  return {
    toolName: "propose_image_occlusion",
    mount(container, tool) {
      const scope = new AbortController();
      const abort = () => scope.abort();
      if (tool.signal.aborted || ctx.signal.aborted) {
        abort();
      } else {
        tool.signal.addEventListener("abort", abort, { once: true });
        ctx.signal.addEventListener("abort", abort, { once: true });
      }
      const signal = scope.signal;
      const root = el3("section", "io-root io-proposal-card");
      container.append(root);
      let acquiredImage = null;
      let acquiredImageId = null;
      let currentData = null;
      let busy = false;
      let cardError = "";
      let selectedDeckValue = "";
      let newDeckNameDraft = "";
      let renderScope = null;
      let loadGen = 0;
      function releaseImage() {
        if (acquiredImage) {
          acquiredImage.release();
          acquiredImage = null;
          acquiredImageId = null;
        }
      }
      if (tool.state === "input-streaming" || tool.state === "input-available") {
        const header = el3("div", "io-proposal-header");
        header.append(
          el3("span", "io-proposal-title", "K\xE9pkitakar\xE1s elemz\xE9se\u2026"),
          el3("span", "io-proposal-badge io-badge-pending", "Folyamatban")
        );
        const desc = el3(
          "p",
          "io-muted io-proposal-msg",
          "Az AI Vision modell \xE9ppen azonos\xEDtja a k\xE9pen tal\xE1lhat\xF3 feliratokat \xE9s maszkokat."
        );
        root.append(header, desc);
        return () => {
          tool.signal.removeEventListener("abort", abort);
          ctx.signal.removeEventListener("abort", abort);
          scope.abort();
          root.remove();
        };
      }
      if (tool.state === "output-error" || tool.result?.isError) {
        const header = el3("div", "io-proposal-header");
        header.append(
          el3("span", "io-proposal-title", "K\xE9pkitakar\xE1s sikertelen"),
          el3("span", "io-proposal-badge io-badge-error", "Hiba")
        );
        const errText = tool.errorText?.trim() || "Nem siker\xFClt elk\xE9sz\xEDteni a k\xE9pkitakar\xE1sos k\xE1rtyajavaslatot.";
        root.append(header, el3("p", "io-error io-proposal-msg", errText));
        return () => {
          tool.signal.removeEventListener("abort", abort);
          ctx.signal.removeEventListener("abort", abort);
          scope.abort();
          root.remove();
        };
      }
      const details = extractProposalDetails(tool);
      if (!details) {
        root.append(
          el3("p", "io-muted io-proposal-msg", "A k\xE9pkitakar\xE1sos javaslat r\xE9szletei nem olvashat\xF3k ki.")
        );
        return () => {
          tool.signal.removeEventListener("abort", abort);
          ctx.signal.removeEventListener("abort", abort);
          scope.abort();
          root.remove();
        };
      }
      const proposalId = details.proposalId;
      newDeckNameDraft = details.suggestedDeckName ?? "\xC1ltal\xE1nos";
      function renderCard() {
        if (signal.aborted) return;
        renderScope?.abort();
        renderScope = new AbortController();
        const rs = renderScope.signal;
        root.replaceChildren();
        if (!currentData) {
          const header2 = el3("div", "io-proposal-header");
          header2.append(el3("span", "io-proposal-title", details.title));
          if (cardError) {
            header2.append(el3("span", "io-proposal-badge io-badge-muted", "Nem el\xE9rhet\u0151"));
            root.append(header2, el3("p", "io-muted io-proposal-msg", cardError));
          } else {
            header2.append(el3("span", "io-proposal-badge io-badge-pending", "Bet\xF6lt\xE9s\u2026"));
            root.append(header2, el3("p", "io-muted io-proposal-msg", "Javaslat bet\xF6lt\xE9se\u2026"));
          }
          return;
        }
        const { proposal, decks } = currentData;
        if (proposal.status === "dismissed") {
          const bar = el3("div", "io-proposal-dismissed");
          const left = el3("div", "io-proposal-dismissed-info");
          left.append(
            el3("span", "io-proposal-title", proposal.title),
            el3("span", "io-proposal-badge io-badge-muted", "Elvetve")
          );
          const btnRegen2 = el3("button", "io-btn io-btn-sm", busy ? "\xDAjragener\xE1l\xE1s\u2026" : "\xDAjragener\xE1l\xE1s");
          btnRegen2.type = "button";
          btnRegen2.disabled = busy;
          btnRegen2.addEventListener("click", () => void handleRegenerate(), { signal: rs });
          bar.append(left, btnRegen2);
          root.append(bar);
          if (cardError) {
            const errP = el3("p", "io-error io-proposal-msg", cardError);
            errP.setAttribute("role", "alert");
            root.append(errP);
          }
          return;
        }
        const header = el3("div", "io-proposal-header");
        const titleWrap = el3("div", "io-proposal-title-wrap");
        titleWrap.append(
          el3("span", "io-proposal-title", proposal.title),
          el3(
            "span",
            "io-muted io-proposal-meta",
            `${proposal.masks.length} maszk \xB7 ${proposal.mode === "hide-all-guess-one" ? "Mindet takar" : "Egyet takar"} \xB7 ${proposal.modelUsed}`
          )
        );
        const badge = el3(
          "span",
          `io-proposal-badge ${proposal.status === "saved" ? "io-badge-saved" : "io-badge-pending"}`,
          proposal.status === "saved" ? "Mentve pakliba" : "El\u0151n\xE9zet"
        );
        header.append(titleWrap, badge);
        root.append(header);
        const preview = el3("div", "io-proposal-preview");
        preview.style.aspectRatio = `${Math.max(1, proposal.imageWidth)} / ${Math.max(1, proposal.imageHeight)}`;
        if (acquiredImage && acquiredImageId === proposal.imageId) {
          const img = el3("img", "io-proposal-img");
          img.src = acquiredImage.url;
          img.alt = proposal.title;
          preview.append(img);
        } else {
          preview.append(el3("span", "io-muted", "K\xE9p bet\xF6lt\xE9se\u2026"));
        }
        preview.append(buildStaticOverlaySvg(proposal.imageWidth, proposal.imageHeight, proposal.masks));
        root.append(preview);
        if (cardError) {
          const errP = el3("p", "io-error io-proposal-msg", cardError);
          errP.setAttribute("role", "alert");
          root.append(errP);
        }
        if (proposal.status === "saved") {
          const savedDeck = decks.find((d) => d.id === proposal.savedDeckId);
          if (savedDeck) {
            root.append(el3("p", "io-muted io-proposal-msg", `Mentve ide: ${savedDeck.name}`));
          }
          const actions2 = el3("div", "io-proposal-actions");
          if (proposal.savedNoteId) {
            const noteId = proposal.savedNoteId;
            const btnEdit = el3("button", "io-btn io-btn-sm", "Megnyit\xE1s szerkeszt\u0151ben");
            btnEdit.type = "button";
            btnEdit.addEventListener(
              "click",
              () => openStudioWithIntent({ kind: "edit-note", noteId }),
              { signal: rs }
            );
            const btnPractice = el3("button", "io-btn io-btn-sm io-btn-primary", "Gyakorl\xE1s");
            btnPractice.type = "button";
            btnPractice.addEventListener(
              "click",
              () => openStudioWithIntent({ kind: "review-note", noteId, mode: "practice" }),
              { signal: rs }
            );
            actions2.append(btnPractice, btnEdit);
          }
          root.append(actions2);
          return;
        }
        const deckControls = el3("div", "io-proposal-deck-row");
        const deckLabel = el3("label", "io-proposal-deck-label");
        deckLabel.append(el3("span", "io-label", "Pakli:"));
        const deckSelect = el3("select", "io-input io-proposal-select");
        deckSelect.disabled = busy;
        for (const d of decks) {
          const opt = el3("option", void 0, d.name);
          opt.value = d.id;
          deckSelect.append(opt);
        }
        const newOpt = el3("option", void 0, "+ \xDAj pakli l\xE9trehoz\xE1sa\u2026");
        newOpt.value = NEW_DECK_OPTION;
        deckSelect.append(newOpt);
        if (!selectedDeckValue) {
          selectedDeckValue = currentData.defaultDeckId ?? NEW_DECK_OPTION;
        } else if (selectedDeckValue !== NEW_DECK_OPTION && !decks.some((d) => d.id === selectedDeckValue)) {
          selectedDeckValue = currentData.defaultDeckId ?? NEW_DECK_OPTION;
        }
        deckSelect.value = selectedDeckValue;
        const newDeckInput = el3("input", "io-input io-proposal-new-deck");
        newDeckInput.type = "text";
        newDeckInput.maxLength = 120;
        newDeckInput.placeholder = "\xDAj pakli neve\u2026";
        newDeckInput.value = newDeckNameDraft;
        newDeckInput.hidden = selectedDeckValue !== NEW_DECK_OPTION;
        newDeckInput.disabled = busy;
        deckSelect.addEventListener(
          "change",
          () => {
            selectedDeckValue = deckSelect.value;
            newDeckInput.hidden = selectedDeckValue !== NEW_DECK_OPTION;
          },
          { signal: rs }
        );
        newDeckInput.addEventListener(
          "input",
          () => {
            newDeckNameDraft = newDeckInput.value;
          },
          { signal: rs }
        );
        deckLabel.append(deckSelect);
        deckControls.append(deckLabel, newDeckInput);
        root.append(deckControls);
        const actions = el3("div", "io-proposal-actions");
        const btnSave = el3(
          "button",
          "io-btn io-btn-sm io-btn-primary",
          busy ? "Feldolgoz\xE1s\u2026" : "Ment\xE9s pakliba"
        );
        btnSave.type = "button";
        btnSave.disabled = busy;
        btnSave.addEventListener("click", () => void handleCommit(), { signal: rs });
        const btnStudio = el3("button", "io-btn io-btn-sm", "Szerkeszt\xE9s st\xFAdi\xF3ban");
        btnStudio.type = "button";
        btnStudio.disabled = busy;
        btnStudio.addEventListener(
          "click",
          () => openStudioWithIntent({ kind: "edit-proposal", proposalId: proposal.id }),
          { signal: rs }
        );
        const btnRegen = el3("button", "io-btn io-btn-sm", "\xDAjragener\xE1l\xE1s");
        btnRegen.type = "button";
        btnRegen.disabled = busy;
        btnRegen.addEventListener("click", () => void handleRegenerate(), { signal: rs });
        const btnDismiss = el3("button", "io-btn io-btn-sm io-btn-danger", "Elvet\xE9s");
        btnDismiss.type = "button";
        btnDismiss.disabled = busy;
        btnDismiss.addEventListener("click", () => void handleDismiss(), { signal: rs });
        actions.append(btnSave, btnStudio, btnRegen, btnDismiss);
        root.append(actions);
      }
      async function ensureImage(proposal) {
        if (acquiredImage && acquiredImageId === proposal.imageId) return;
        const gen = loadGen;
        try {
          const nextImg = await imageCache.acquireImageUrl(proposal.imageId);
          if (signal.aborted || gen !== loadGen) {
            nextImg.release();
            return;
          }
          releaseImage();
          acquiredImage = nextImg;
          acquiredImageId = proposal.imageId;
          renderCard();
        } catch {
        }
      }
      async function loadProposal() {
        if (signal.aborted) return;
        const gen = ++loadGen;
        try {
          const data = await ctx.call("get-proposal", { proposalId });
          if (signal.aborted || gen !== loadGen) return;
          currentData = data;
          cardError = "";
          if (data.proposal.suggestedDeckName && !newDeckNameDraft) {
            newDeckNameDraft = data.proposal.suggestedDeckName;
          }
          renderCard();
          void ensureImage(data.proposal);
        } catch (cause) {
          if (signal.aborted || gen !== loadGen) return;
          currentData = null;
          cardError = errorMessage(cause);
          renderCard();
        }
      }
      async function handleCommit() {
        if (busy || signal.aborted || !currentData) return;
        busy = true;
        cardError = "";
        renderCard();
        try {
          const payload = { proposalId };
          if (selectedDeckValue === NEW_DECK_OPTION) {
            const trimmed = newDeckNameDraft.trim();
            if (!trimmed) throw new Error("Add meg az \xFAj pakli nev\xE9t.");
            payload.newDeckName = trimmed;
          } else if (selectedDeckValue) {
            payload.deckId = selectedDeckValue;
          }
          const res = await ctx.call("commit-proposal", payload);
          if (signal.aborted) return;
          onStateUpdated(res.state);
          currentData = {
            proposal: res.proposal,
            decks: res.state.decks,
            defaultDeckId: res.deckId
          };
        } catch (cause) {
          cardError = errorMessage(cause);
        } finally {
          busy = false;
          if (!signal.aborted) renderCard();
        }
      }
      async function handleRegenerate() {
        if (busy || signal.aborted) return;
        busy = true;
        cardError = "";
        renderCard();
        try {
          const res = await ctx.call("regenerate-proposal", { proposalId });
          if (signal.aborted) return;
          if (currentData) {
            currentData = { ...currentData, proposal: res.proposal };
          }
        } catch (cause) {
          cardError = errorMessage(cause);
        } finally {
          busy = false;
          if (!signal.aborted) renderCard();
        }
      }
      async function handleDismiss() {
        if (busy || signal.aborted) return;
        busy = true;
        cardError = "";
        renderCard();
        try {
          const res = await ctx.call("dismiss-proposal", { proposalId });
          if (signal.aborted) return;
          if (currentData) {
            currentData = { ...currentData, proposal: res.proposal };
          }
        } catch (cause) {
          cardError = errorMessage(cause);
        } finally {
          busy = false;
          if (!signal.aborted) renderCard();
        }
      }
      const unsubNotif = ctx.onNotification((event) => {
        if (!signal.aborted && (!event.pluginId || event.pluginId === ctx.manifest.id) && event.topic === "changed" && !busy) {
          void loadProposal();
        }
      });
      renderCard();
      void loadProposal();
      return () => {
        unsubNotif();
        renderScope?.abort();
        tool.signal.removeEventListener("abort", abort);
        ctx.signal.removeEventListener("abort", abort);
        scope.abort();
        releaseImage();
        root.remove();
      };
    }
  };
}

// src/main.ts
function el4(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== void 0) node.textContent = text;
  return node;
}
function errorMessage2(error) {
  return error instanceof Error ? error.message : String(error);
}
function lifetime3(...parents) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const valid = parents.filter((p) => Boolean(p));
  for (const parent of valid) {
    if (parent.aborted) abort();
    else parent.addEventListener("abort", abort, { once: true });
  }
  controller.signal.addEventListener(
    "abort",
    () => {
      for (const parent of valid) parent.removeEventListener("abort", abort);
    },
    { once: true }
  );
  if (controller.signal.aborted) {
    for (const parent of valid) parent.removeEventListener("abort", abort);
  }
  return controller;
}
function parseStepsInput(text) {
  const parts = text.trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Adj meg legal\xE1bb egy tanul\xE1si l\xE9p\xE9st (pl. 1m 10m).");
  }
  const values = parts.map((part) => {
    const match = /^(\d+)(m|h)?$/i.exec(part);
    if (!match) {
      throw new Error("Eg\xE9sz perceket adj meg sz\xF3k\xF6z\xF6kkel elv\xE1lasztva (pl. 1m 10m vagy 1 10).");
    }
    const num = Number(match[1]);
    return match[2]?.toLowerCase() === "h" ? num * 60 : num;
  });
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isSafeInteger(v) || v <= 0 || v >= 1440) {
      throw new Error("Minden l\xE9p\xE9s 1 \xE9s 1439 perc k\xF6z\xF6tti eg\xE9sz sz\xE1m lehet.");
    }
    if (i > 0 && v <= values[i - 1]) {
      throw new Error("A l\xE9p\xE9seknek szigor\xFAan n\xF6vekv\u0151 sorrendben kell \xE1llniuk.");
    }
  }
  return values;
}
function activate(ctx) {
  const imageCache = new ImageUrlCache(ctx, 60);
  let snapshot = null;
  let refreshing = null;
  let refreshAgain = false;
  const observers = /* @__PURE__ */ new Set();
  const registrations = [];
  let pendingStudioIntent = null;
  let studioIntentConsumer = null;
  const openStudioWithIntent = (intent) => {
    if (ctx.signal.aborted) return;
    pendingStudioIntent = intent;
    if (studioIntentConsumer && snapshot) {
      const nextIntent = pendingStudioIntent;
      pendingStudioIntent = null;
      studioIntentConsumer(nextIntent, snapshot);
      return;
    }
    ctx.app.openView("studio");
  };
  const publish = (next) => {
    if (!next || ctx.signal.aborted) return;
    if (snapshot && next.revision < snapshot.revision) return;
    snapshot = next;
    for (const fn of observers) fn(next);
  };
  const reportError = (err) => {
    const msg = errorMessage2(err);
    for (const fn of observers) fn(null, msg);
  };
  const refresh = () => {
    if (!observers.size || ctx.signal.aborted) return Promise.resolve();
    if (refreshing) {
      refreshAgain = true;
      return refreshing;
    }
    refreshing = (async () => {
      do {
        refreshAgain = false;
        try {
          const state = await ctx.call("get-state");
          if (observers.size && !ctx.signal.aborted) publish(state);
        } catch (err) {
          if (observers.size && !ctx.signal.aborted) reportError(err);
        }
      } while (refreshAgain && observers.size && !ctx.signal.aborted);
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };
  const observe = (fn, signal) => {
    observers.add(fn);
    signal.addEventListener("abort", () => observers.delete(fn), { once: true });
    if (snapshot) fn(snapshot);
    void refresh();
  };
  function widget(handle, signal) {
    if (signal.aborted) handle.dispose();
    else signal.addEventListener("abort", () => handle.dispose(), { once: true });
    return handle;
  }
  function mountHostButton(parent, label, action, signal, opts = {}) {
    const slot = el4("span", "io-btn-slot");
    parent.append(slot);
    let pending = false;
    let disabled = Boolean(opts.disabled);
    const handle = widget(
      ctx.ui.mountButton(
        slot,
        {
          label,
          size: "sm",
          variant: "outline",
          ...opts,
          onClick: async () => {
            if (pending || signal.aborted || disabled) return;
            pending = true;
            handle.update({ disabled: true });
            try {
              await action();
            } finally {
              pending = false;
              if (!signal.aborted) handle.update({ disabled });
            }
          }
        },
        { signal }
      ),
      signal
    );
    return {
      update(props) {
        if (Object.prototype.hasOwnProperty.call(props, "disabled")) {
          disabled = Boolean(props.disabled);
        }
        handle.update({ ...props, disabled: pending || disabled });
      },
      dispose: () => handle.dispose()
    };
  }
  function openFormDialog(title, parentSignal, build, closeLabel = "M\xE9gse") {
    let handle = null;
    handle = ctx.ui.openDialog(
      {
        title,
        content: (container, hostSignal) => {
          const scope = lifetime3(parentSignal, hostSignal, ctx.signal);
          const root = el4("div", "io-root io-dialog");
          const heading = el4("h2", "io-dialog-heading", title);
          const errEl = el4("p", "io-error");
          errEl.setAttribute("role", "alert");
          const actions = el4("div", "io-actions");
          root.append(heading);
          container.append(root);
          const run = (fn) => async () => {
            try {
              errEl.textContent = "";
              await fn();
            } catch (cause) {
              if (!scope.signal.aborted) errEl.textContent = errorMessage2(cause);
            }
          };
          build({
            root,
            actions,
            signal: scope.signal,
            run,
            close: () => handle?.dispose()
          });
          root.append(errEl, actions);
          mountHostButton(actions, closeLabel, () => handle?.dispose(), scope.signal, { variant: "ghost" });
          return () => {
            scope.abort();
            root.remove();
          };
        }
      },
      { signal: parentSignal }
    );
    return widget(handle, parentSignal);
  }
  function openDeckDialog(deck, signal, onCreated) {
    openFormDialog(deck ? "Pakli be\xE1ll\xEDt\xE1sai" : "\xDAj pakli l\xE9trehoz\xE1sa", signal, ({ root, actions, signal: ds, run, close }) => {
      const nameWrap = el4("label", "io-field");
      const nameInput = el4("input", "io-input");
      nameInput.type = "text";
      nameInput.maxLength = 120;
      nameInput.placeholder = "Pl. F\xF6ldrajz \u2014 Eur\xF3pa";
      nameInput.value = deck?.name ?? "";
      nameWrap.append(el4("span", "io-label", "Pakli neve"), nameInput);
      const limitWrap = el4("label", "io-field");
      const limitInput = el4("input", "io-input");
      limitInput.type = "number";
      limitInput.min = "0";
      limitInput.max = "10000";
      limitInput.step = "1";
      limitInput.value = String(deck?.newLimit ?? snapshot?.settings.defaultNewLimit ?? 20);
      limitWrap.append(el4("span", "io-label", "Napi \xFAj k\xE1rtya limit"), limitInput);
      root.append(nameWrap, limitWrap);
      mountHostButton(
        actions,
        deck ? "Ment\xE9s" : "L\xE9trehoz\xE1s",
        run(async () => {
          const trimmed = nameInput.value.trim();
          if (!trimmed) throw new Error("Add meg a pakli nev\xE9t.");
          const newLimit = Number(limitInput.value);
          if (!Number.isInteger(newLimit) || newLimit < 0) {
            throw new Error("A napi limit 0 vagy nagyobb eg\xE9sz sz\xE1m lehet.");
          }
          const nextState = deck ? await ctx.call("save-deck", { id: deck.id, name: trimmed, newLimit }) : await ctx.call("create-deck", { name: trimmed, newLimit });
          if (ds.aborted) return;
          publish(nextState);
          close();
          if (!deck && onCreated) {
            const newest = nextState.decks[nextState.decks.length - 1];
            if (newest) onCreated(newest.id);
          }
        }),
        ds,
        { variant: "default" }
      );
      if (deck) {
        mountHostButton(
          actions,
          "Pakli t\xF6rl\xE9se\u2026",
          () => {
            close();
            openDeleteDeckDialog(deck, signal);
          },
          ds,
          { variant: "destructive", icon: ICON_TRASH }
        );
      }
    });
  }
  function openDeleteDeckDialog(deck, signal) {
    openFormDialog("Pakli t\xF6rl\xE9se?", signal, ({ root, actions, signal: ds, run, close }) => {
      root.append(
        el4(
          "p",
          "io-muted",
          `Biztosan t\xF6rl\xF6d a(z) \u201E${deck.name}\u201D paklit, az \xF6sszes benne l\xE9v\u0151 k\xE9pet \xE9s k\xE1rty\xE1t? A kor\xE1bbi ism\xE9tl\xE9si napl\xF3 megmarad.`
        )
      );
      mountHostButton(
        actions,
        "V\xE9gleges t\xF6rl\xE9s",
        run(async () => {
          const nextState = await ctx.call("delete-deck", { id: deck.id });
          if (ds.aborted) return;
          publish(nextState);
          close();
        }),
        ds,
        { variant: "destructive", icon: ICON_TRASH }
      );
    });
  }
  function openDeleteNoteDialog(note, signal) {
    openFormDialog("K\xE1rtya t\xF6rl\xE9se?", signal, ({ root, actions, signal: ds, run, close }) => {
      root.append(
        el4(
          "p",
          "io-muted",
          `Biztosan t\xF6rl\xF6d a(z) \u201E${note.title}\u201D k\xE1rty\xE1t \xE9s a hozz\xE1tartoz\xF3 k\xE9pf\xE1jlt? Az ism\xE9tl\xE9si statisztika megmarad.`
        )
      );
      mountHostButton(
        actions,
        "T\xF6rl\xE9s",
        run(async () => {
          const nextState = await ctx.call("delete-note", { id: note.id });
          if (ds.aborted) return;
          publish(nextState);
          close();
        }),
        ds,
        { variant: "destructive", icon: ICON_TRASH }
      );
    });
  }
  function mountStudio(container, hostSignal) {
    const view = lifetime3(hostSignal, ctx.signal);
    const signal = view.signal;
    const root = el4("div", "io-root io-studio");
    const topBar = el4("div", "io-studio-topbar");
    const titleGroup = el4("div", "io-title-group");
    titleGroup.append(
      el4("h1", "io-studio-heading", "K\xE9pkitakar\xE1s"),
      el4("p", "io-muted", "SVG maszkszerkeszt\u0151 & FSRS-6 ism\xE9tl\xE9s")
    );
    const primaryActions = el4("div", "io-actions");
    const errorEl = el4("p", "io-error");
    errorEl.setAttribute("role", "alert");
    const statusEl = el4("p", "io-status");
    statusEl.setAttribute("role", "status");
    let selectedDeckId = null;
    let searchQuery = "";
    let activeSurface = null;
    let deckRenderScope = null;
    let galleryRenderScope = null;
    const pinnedThumbnails = [];
    let renderGeneration = 0;
    function releaseThumbnails() {
      for (const item of pinnedThumbnails.splice(0)) {
        item.release();
      }
    }
    const openNewNote = (initialFile) => {
      const state = snapshot;
      if (!state) return;
      if (state.decks.length === 0) {
        openDeckDialog(null, signal, (newDeckId) => {
          selectedDeckId = newDeckId;
          if (!signal.aborted && snapshot) {
            activeSurface?.dispose();
            activeSurface = openEditorSurface({
              ctx,
              parentSignal: signal,
              imageCache,
              decks: snapshot.decks,
              defaultDeckId: newDeckId,
              initialFile: initialFile ?? null,
              aiSettings: snapshot.aiSettings,
              onSaved: (nextState) => publish(nextState)
            });
          }
        });
        return;
      }
      activeSurface?.dispose();
      activeSurface = openEditorSurface({
        ctx,
        parentSignal: signal,
        imageCache,
        decks: state.decks,
        defaultDeckId: selectedDeckId ?? state.decks[0]?.id,
        initialFile: initialFile ?? null,
        aiSettings: state.aiSettings,
        onSaved: (nextState) => publish(nextState)
      });
    };
    const studioFileInput = el4("input");
    studioFileInput.type = "file";
    studioFileInput.accept = "image/png,image/jpeg,image/webp,image/gif,application/pdf";
    studioFileInput.multiple = true;
    studioFileInput.hidden = true;
    root.append(studioFileInput);
    const handleStudioFiles = (rawFiles) => {
      const state = snapshot;
      if (!state) return;
      errorEl.textContent = "";
      statusEl.textContent = "";
      const classified = classifyDroppedFiles(rawFiles);
      if (classified.images.length === 0 && classified.pdfs.length === 0) {
        if (classified.errors.length > 0) {
          errorEl.textContent = classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n");
        }
        return;
      }
      if (classified.pdfs.length > 0 && classified.images.length === 0) {
        const pdfFile = classified.pdfs[0];
        const extraErrors = [...classified.errors];
        if (classified.pdfs.length > 1) {
          extraErrors.push({
            fileName: "(PDF)",
            reason: `Egyszerre 1 PDF import\xE1lhat\xF3 \u2014 ${classified.pdfs.length - 1} tov\xE1bbi PDF kihagyva.`
          });
        }
        openPdfImportDialog({
          ctx,
          parentSignal: signal,
          decks: state.decks,
          defaultDeckId: selectedDeckId ?? state.decks[0]?.id,
          file: pdfFile,
          initialErrors: extraErrors,
          onImported: (nextState, summary) => {
            publish(nextState);
            if (!signal.aborted) statusEl.textContent = summary;
          }
        });
        return;
      }
      if (classified.images.length === 1 && classified.pdfs.length === 0) {
        if (classified.errors.length > 0) {
          errorEl.textContent = classified.errors.map((e) => `${e.fileName}: ${e.reason}`).join("\n");
        }
        openNewNote(classified.images[0]);
        return;
      }
      const allErrors = [...classified.errors];
      for (const skippedPdf of classified.pdfs) {
        allErrors.push({
          fileName: skippedPdf.name,
          reason: "Vegyes k\xE9p+PDF dropn\xE1l a PDF-et k\xFCl\xF6n h\xFAzd be az oldalv\xE1laszt\xF3hoz."
        });
      }
      openBatchImageImportDialog({
        ctx,
        parentSignal: signal,
        decks: state.decks,
        defaultDeckId: selectedDeckId ?? state.decks[0]?.id,
        files: classified.images,
        validationErrors: allErrors,
        onImported: (nextState, summary) => {
          publish(nextState);
          if (!signal.aborted) statusEl.textContent = summary;
        }
      });
    };
    studioFileInput.addEventListener(
      "change",
      () => {
        const files = studioFileInput.files ? Array.from(studioFileInput.files) : [];
        studioFileInput.value = "";
        if (files.length > 0) handleStudioFiles(files);
      },
      { signal }
    );
    root.addEventListener(
      "dragover",
      (event) => {
        event.preventDefault();
        root.classList.add("is-dragover");
      },
      { signal }
    );
    root.addEventListener(
      "dragleave",
      () => {
        root.classList.remove("is-dragover");
      },
      { signal }
    );
    root.addEventListener(
      "drop",
      (event) => {
        event.preventDefault();
        root.classList.remove("is-dragover");
        handleStudioFiles(event.dataTransfer?.files);
      },
      { signal }
    );
    const openEditNote = (note) => {
      if (!snapshot) return;
      activeSurface?.dispose();
      activeSurface = openEditorSurface({
        ctx,
        parentSignal: signal,
        imageCache,
        decks: snapshot.decks,
        existingNote: note,
        aiSettings: snapshot.aiSettings,
        onSaved: (nextState) => publish(nextState)
      });
    };
    const openEditProposal = async (proposalId, state) => {
      try {
        const res = await ctx.call("get-proposal", { proposalId });
        if (signal.aborted) return;
        const latestState = snapshot ?? state;
        if (res.proposal.status === "saved" && res.proposal.savedNoteId) {
          const existing = latestState.notes.find((n) => n.id === res.proposal.savedNoteId);
          if (existing) {
            openEditNote(existing);
            return;
          }
        }
        activeSurface?.dispose();
        activeSurface = openEditorSurface({
          ctx,
          parentSignal: signal,
          imageCache,
          decks: res.decks,
          defaultDeckId: res.defaultDeckId ?? void 0,
          initialProposal: res.proposal,
          aiSettings: latestState.aiSettings,
          onSaved: (nextState) => publish(nextState)
        });
      } catch (cause) {
        if (!signal.aborted) errorEl.textContent = errorMessage2(cause);
      }
    };
    const startReview = (mode, noteId) => {
      activeSurface?.dispose();
      activeSurface = openReviewSurface({
        ctx,
        parentSignal: signal,
        imageCache,
        mode,
        deckId: noteId ? void 0 : selectedDeckId ?? void 0,
        noteId,
        onStateChanged: (nextState) => publish(nextState)
      });
    };
    const consumeIntent = (intent, state) => {
      if (signal.aborted) return;
      if (intent.kind === "edit-proposal") {
        void openEditProposal(intent.proposalId, state);
      } else if (intent.kind === "edit-note") {
        const note = state.notes.find((n) => n.id === intent.noteId);
        if (note) openEditNote(note);
        else errorEl.textContent = "A k\xE9rt k\xE1rtya nem tal\xE1lhat\xF3.";
      } else if (intent.kind === "review-note") {
        startReview(intent.mode, intent.noteId);
      }
    };
    studioIntentConsumer = consumeIntent;
    const exportAnki = async () => {
      errorEl.textContent = "";
      statusEl.textContent = "";
      try {
        const res = await ctx.call(
          "export-anki",
          selectedDeckId ? { deckId: selectedDeckId } : {}
        );
        if (signal.aborted) return;
        const bytes = base64ToBytes(res.base64);
        const blob = new Blob([bytes], { type: res.mime });
        const url = URL.createObjectURL(blob);
        let revoked = false;
        const revoke = () => {
          if (revoked) return;
          revoked = true;
          URL.revokeObjectURL(url);
        };
        const onAbort = () => {
          window.clearTimeout(timer);
          revoke();
        };
        const timer = window.setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          revoke();
        }, 6e4);
        signal.addEventListener("abort", onAbort, { once: true });
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = res.filename;
        anchor.style.display = "none";
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        statusEl.textContent = `Anki export elk\xE9sz\xFClt: ${res.filename} (${res.cardCount} k\xE1rtya, ${res.mediaCount} k\xE9p). M\xE1sold a media/ mappa k\xE9peit az Anki collection.media mapp\xE1j\xE1ba, majd import\xE1ld az anki-import.tsv f\xE1jlt.`;
      } catch (cause) {
        if (!signal.aborted) errorEl.textContent = errorMessage2(cause);
      }
    };
    const btnNewNote = mountHostButton(primaryActions, "\xDAj k\xE1rtya", () => openNewNote(), signal, {
      variant: "default",
      icon: ICON_PLUS
    });
    mountHostButton(primaryActions, "PDF / K\xF6tegelt import", () => studioFileInput.click(), signal, {
      variant: "outline",
      icon: ICON_PLUS
    });
    const btnReview = mountHostButton(primaryActions, "Ism\xE9tl\xE9s", () => startReview("fsrs"), signal, {
      variant: "secondary",
      icon: ICON_PLAY,
      disabled: true
    });
    const btnPractice = mountHostButton(primaryActions, "Gyakorl\xE1s", () => startReview("practice"), signal, {
      variant: "outline",
      icon: ICON_PRACTICE,
      disabled: true
    });
    const btnExportAnki = mountHostButton(primaryActions, "Anki export (.zip)", exportAnki, signal, {
      variant: "outline",
      icon: ICON_DOWNLOAD,
      disabled: true
    });
    mountHostButton(primaryActions, "Be\xE1ll\xEDt\xE1sok", () => ctx.app.openSettings(), signal, {
      variant: "ghost",
      icon: ICON_SETTINGS,
      iconOnly: true,
      title: "FSRS-6 be\xE1ll\xEDt\xE1sok"
    });
    topBar.append(titleGroup, primaryActions);
    const statsStrip = el4("section", "io-stats-strip");
    statsStrip.setAttribute("aria-label", "Statisztika");
    const contentGrid = el4("div", "io-studio-grid");
    const deckRail = el4("aside", "io-deck-rail");
    const deckRailHeader = el4("div", "io-rail-header");
    deckRailHeader.append(el4("h2", "io-section-title", "Paklik"));
    mountHostButton(deckRailHeader, "\xDAj pakli", () => openDeckDialog(null, signal), signal, {
      variant: "ghost",
      icon: ICON_PLUS,
      size: "xs"
    });
    const deckList = el4("div", "io-deck-list");
    deckRail.append(deckRailHeader, deckList);
    const galleryPanel = el4("section", "io-gallery-panel");
    const galleryBar = el4("div", "io-gallery-bar");
    const searchInput = el4("input", "io-input io-search-input");
    searchInput.type = "search";
    searchInput.placeholder = "Keres\xE9s k\xE1rty\xE1k k\xF6z\xF6tt\u2026";
    searchInput.setAttribute("aria-label", "Keres\xE9s k\xE1rty\xE1k k\xF6z\xF6tt");
    searchInput.addEventListener(
      "input",
      () => {
        searchQuery = searchInput.value.trim().toLowerCase();
        if (snapshot) renderGallery(snapshot);
      },
      { signal }
    );
    galleryBar.append(searchInput);
    const galleryGrid = el4("div", "io-gallery-grid");
    galleryPanel.append(galleryBar, galleryGrid);
    contentGrid.append(deckRail, galleryPanel);
    root.append(topBar, errorEl, statusEl, statsStrip, contentGrid);
    container.append(root);
    function renderStats(state) {
      const { stats } = state;
      statsStrip.replaceChildren();
      const cardsData = [
        ["Esed\xE9kes ma", String(stats.totalDue)],
        ["Ma \xE1tn\xE9zve", String(stats.reviewedToday)],
        ["\xD6sszes k\xE1rtya", String(stats.totalCards)],
        ["Sorozat", `${stats.streakDays} nap`]
      ];
      const metricRow = el4("div", "io-metrics-row");
      for (const [label, value] of cardsData) {
        const box = el4("div", "io-metric-card");
        box.append(el4("span", "io-metric-value", value), el4("span", "io-muted", label));
        metricRow.append(box);
      }
      const total = Math.max(1, stats.totalCards);
      const bar = el4("div", "io-state-bar");
      const segments = [
        ["new", stats.stateCounts.new, "\xDAj"],
        ["learning", stats.stateCounts.learning, "Tanul\xE1s"],
        ["review", stats.stateCounts.review, "Ism\xE9tl\xE9s"],
        ["relearning", stats.stateCounts.relearning, "\xDAjratanul\xE1s"]
      ];
      const legend = el4("ul", "io-state-legend");
      for (const [key, count, label] of segments) {
        if (count > 0) {
          const seg = el4("span", "io-state-seg");
          seg.setAttribute("data-state", key);
          seg.style.width = `${count / total * 100}%`;
          bar.append(seg);
        }
        const li = el4("li", void 0, `${label}: ${count}`);
        li.setAttribute("data-state", key);
        legend.append(li);
      }
      statsStrip.append(metricRow, bar, legend);
    }
    function renderDecks(state) {
      if (selectedDeckId && !state.decks.some((d) => d.id === selectedDeckId)) {
        selectedDeckId = null;
      }
      deckRenderScope?.abort();
      deckRenderScope = lifetime3(signal);
      const deckSignal = deckRenderScope.signal;
      deckList.replaceChildren();
      const allRow = el4("button", `io-deck-item${selectedDeckId === null ? " is-active" : ""}`);
      allRow.type = "button";
      allRow.append(
        el4("span", "io-deck-name", "\xD6sszes pakli"),
        el4("span", "io-deck-pill", `${state.stats.totalDue} esed\xE9kes`)
      );
      allRow.addEventListener(
        "click",
        () => {
          selectedDeckId = null;
          renderStudio(state);
        },
        { signal: deckSignal }
      );
      deckList.append(allRow);
      for (const deck of state.decks) {
        const ds = state.stats.byDeck[deck.id];
        const row = el4("div", `io-deck-row${selectedDeckId === deck.id ? " is-active" : ""}`);
        const selectBtn = el4("button", "io-deck-item");
        selectBtn.type = "button";
        selectBtn.append(
          el4("span", "io-deck-name", deck.name),
          el4("span", "io-deck-pill", `${ds?.dueCount ?? 0} / ${ds?.totalCards ?? 0}`)
        );
        selectBtn.addEventListener(
          "click",
          () => {
            selectedDeckId = deck.id;
            renderStudio(state);
          },
          { signal: deckSignal }
        );
        const editBtn = el4("button", "io-icon-btn", "\u2699");
        editBtn.type = "button";
        editBtn.title = `Pakli szerkeszt\xE9se: ${deck.name}`;
        editBtn.setAttribute("aria-label", `Pakli szerkeszt\xE9se: ${deck.name}`);
        editBtn.addEventListener("click", () => openDeckDialog(deck, signal), { signal: deckSignal });
        row.append(selectBtn, editBtn);
        deckList.append(row);
      }
      const activeDue = selectedDeckId ? state.stats.byDeck[selectedDeckId]?.dueCount ?? 0 : state.stats.totalDue;
      const activeTotal = selectedDeckId ? state.stats.byDeck[selectedDeckId]?.totalCards ?? 0 : state.stats.totalCards;
      btnReview.update({
        label: activeDue > 0 ? `Ism\xE9tl\xE9s (${activeDue})` : "Ism\xE9tl\xE9s",
        disabled: activeDue === 0
      });
      btnPractice.update({
        disabled: activeTotal === 0
      });
      btnExportAnki.update({
        disabled: activeTotal === 0
      });
      btnNewNote.update({ disabled: false });
    }
    function renderGallery(state) {
      const gen = ++renderGeneration;
      galleryRenderScope?.abort();
      galleryRenderScope = lifetime3(signal);
      const gallerySignal = galleryRenderScope.signal;
      releaseThumbnails();
      galleryGrid.replaceChildren();
      const filtered = state.notes.filter((note) => {
        if (selectedDeckId && note.deckId !== selectedDeckId) return false;
        if (searchQuery && !note.title.toLowerCase().includes(searchQuery)) return false;
        return true;
      });
      if (filtered.length === 0) {
        const empty = el4("div", "io-gallery-empty");
        empty.append(
          el4("p", "io-empty-title", state.notes.length === 0 ? "M\xE9g nincs egyetlen k\xE9pkitakar\xE1s k\xE1rty\xE1d sem." : "Nincs tal\xE1lat a sz\u0171r\xE9sre."),
          el4("p", "io-muted", "Kattints az \u201E\xDAj k\xE1rtya\u201D gombra, \xE9s t\xF6lts fel vagy illessz be (Ctrl+V) egy k\xE9pet!")
        );
        galleryGrid.append(empty);
        return;
      }
      const deckNameById = new Map(state.decks.map((d) => [d.id, d.name]));
      const cardsByNote = /* @__PURE__ */ new Map();
      for (const c of state.cards) {
        cardsByNote.set(c.noteId, (cardsByNote.get(c.noteId) ?? 0) + 1);
      }
      for (const note of filtered) {
        const cardEl = el4("article", "io-note-card");
        const thumbWrap = el4("div", "io-note-thumb");
        const img = el4("img", "io-note-thumb-img");
        img.alt = note.title;
        img.loading = "lazy";
        thumbWrap.append(img);
        void imageCache.acquireImageUrl(note.imageId).then((acquired) => {
          if (signal.aborted || gen !== renderGeneration) {
            acquired.release();
            return;
          }
          pinnedThumbnails.push(acquired);
          img.src = acquired.url;
        }).catch(() => {
          if (!signal.aborted && gen === renderGeneration) {
            thumbWrap.replaceChildren(el4("span", "io-muted", "K\xE9p nem el\xE9rhet\u0151"));
          }
        });
        const body = el4("div", "io-note-body");
        const titleEl = el4("h3", "io-note-title", note.title);
        const cardCount = cardsByNote.get(note.id) ?? 0;
        const modeText = note.cardMode === "recognition" ? "Felismer\xE9s (0 maszk)" : note.mode === "hide-all-guess-one" ? "Mindet takar" : "Egyet takar";
        const deckLabel = deckNameById.get(note.deckId) ?? "";
        const meta = el4("p", "io-muted", `${deckLabel ? deckLabel + " \xB7 " : ""}${cardCount} k\xE1rtya \xB7 ${modeText}`);
        const actions = el4("div", "io-note-actions");
        const btnEdit = el4("button", "io-btn io-btn-sm", "Szerkeszt\xE9s");
        btnEdit.type = "button";
        btnEdit.addEventListener("click", () => openEditNote(note), { signal: gallerySignal });
        const btnPr = el4("button", "io-btn io-btn-sm", "Gyakorl\xE1s");
        btnPr.type = "button";
        btnPr.addEventListener("click", () => startReview("practice", note.id), { signal: gallerySignal });
        const btnDel = el4("button", "io-btn io-btn-sm io-btn-danger", "T\xF6rl\xE9s");
        btnDel.type = "button";
        btnDel.addEventListener("click", () => openDeleteNoteDialog(note, signal), { signal: gallerySignal });
        actions.append(btnEdit, btnPr, btnDel);
        body.append(titleEl, meta, actions);
        cardEl.append(thumbWrap, body);
        galleryGrid.append(cardEl);
      }
    }
    function renderStudio(state) {
      errorEl.textContent = "";
      renderStats(state);
      renderDecks(state);
      renderGallery(state);
    }
    observe((state, err) => {
      if (signal.aborted) return;
      if (err) {
        errorEl.textContent = err;
        return;
      }
      if (state) {
        renderStudio(state);
        if (pendingStudioIntent) {
          const nextIntent = pendingStudioIntent;
          pendingStudioIntent = null;
          consumeIntent(nextIntent, state);
        }
      }
    }, signal);
    return () => {
      if (studioIntentConsumer === consumeIntent) {
        studioIntentConsumer = null;
      }
      deckRenderScope?.abort();
      galleryRenderScope?.abort();
      view.abort();
      activeSurface?.dispose();
      releaseThumbnails();
      root.remove();
    };
  }
  function mountSettings(container, hostSignal) {
    const scope = lifetime3(hostSignal, ctx.signal);
    const signal = scope.signal;
    const root = el4("div", "io-root io-settings");
    const fields = el4("div", "io-settings-fields");
    const errorEl = el4("p", "io-error");
    errorEl.setAttribute("role", "alert");
    root.append(fields, errorEl);
    container.append(root);
    let rowsHandle = null;
    let visionInfo = null;
    let latestState = null;
    const showErr = (cause) => {
      if (!signal.aborted) errorEl.textContent = errorMessage2(cause);
    };
    const syncRows = (state) => {
      if (signal.aborted) return;
      const rows = buildRows(state);
      if (!rowsHandle) {
        rowsHandle = widget(
          ctx.ui.mountSettingsRows(fields, { rows }, { signal }),
          signal
        );
      } else {
        rowsHandle.update({ rows });
      }
    };
    const savePatch = async (patch) => {
      try {
        errorEl.textContent = "";
        const next = await ctx.call("save-settings", patch);
        if (signal.aborted) return;
        latestState = next;
        publish(next);
        syncRows(next);
      } catch (cause) {
        showErr(cause);
        throw cause;
      }
    };
    const buildVisionOptions = (state) => {
      const def = visionInfo?.activeDefault;
      const autoLabel = def ? `Automatikus \u2014 ${def.source === "vision-slot" ? "Vision slot" : "Alap\xE9rtelmezett"} (${def.label})` : "Automatikus \u2014 Vision slot";
      const opts = [{ value: "", label: autoLabel }];
      const seen = /* @__PURE__ */ new Set([""]);
      for (const m of visionInfo?.models ?? []) {
        const key = `${m.provider}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        opts.push({ value: key, label: `${m.name} (${m.provider})` });
      }
      const saved = state.aiSettings.visionModel;
      if (saved) {
        const savedKey = `${saved.provider}::${saved.id}`;
        if (!seen.has(savedKey)) {
          opts.push({
            value: savedKey,
            label: `Mentett (nem el\xE9rhet\u0151): ${saved.provider}/${saved.id}`
          });
        }
      }
      return opts;
    };
    const buildRows = (state) => {
      const { settings, aiSettings } = state;
      const visionVal = aiSettings.visionModel ? `${aiSettings.visionModel.provider}::${aiSettings.visionModel.id}` : "";
      return [
        {
          key: "visionModel",
          label: "AI Vision modell (automatikus kitakar\xE1s)",
          description: "Melyik k\xE9p\xE9rt\u0151 AI modell ismerje fel a feliratokat. Automatikus m\xF3dban a LearnHarness Vision slotj\xE1t haszn\xE1lja.",
          type: "dropdown",
          options: buildVisionOptions(state),
          value: visionVal,
          onChange: async (val) => {
            const raw = String(val);
            if (!raw) {
              await savePatch({ aiSettings: { visionModel: null } });
              return;
            }
            const sepIdx = raw.indexOf("::");
            if (sepIdx <= 0) return;
            const provider = raw.slice(0, sepIdx);
            const id = raw.slice(sepIdx + 2);
            await savePatch({ aiSettings: { visionModel: { provider, id } } });
          }
        },
        {
          key: "autoDetectOnPaste",
          label: "Automatikus AI felismer\xE9s k\xE9p beilleszt\xE9sekor",
          description: "\xDAj \xFCres k\xE1rtya k\xE9sz\xEDt\xE9sekor k\xE9p beilleszt\xE9se vagy felt\xF6lt\xE9se ut\xE1n azonnal elind\xEDtja az AI maszkfelismer\xE9st.",
          type: "toggle",
          value: aiSettings.autoDetectOnPaste,
          onChange: async (val) => savePatch({ aiSettings: { autoDetectOnPaste: Boolean(val) } })
        },
        {
          key: "retention",
          label: "C\xE9lzott meg\u0151rz\xE9s (%)",
          description: "FSRS-6 meg\u0151rz\xE9si c\xE9l (70\u201399%).",
          type: "number",
          min: 70,
          max: 99,
          step: 1,
          value: Math.round(settings.retention * 100),
          onChange: async (val) => savePatch({ retention: Number(val) / 100 })
        },
        {
          key: "learningSteps",
          label: "Tanul\xE1si l\xE9p\xE9sek (perc)",
          description: "Szigor\xFAan n\xF6vekv\u0151 eg\xE9sz percek, pl. 1m 10m.",
          type: "text",
          value: settings.learningSteps.map((m) => `${m}m`).join(" "),
          onChange: async (val) => savePatch({ learningSteps: parseStepsInput(String(val)) })
        },
        {
          key: "relearningSteps",
          label: "\xDAjratanul\xE1si l\xE9p\xE9sek (perc)",
          description: "Elfelejtett k\xE1rty\xE1k \xFAjratanul\xE1si l\xE9p\xE9sei, pl. 10m.",
          type: "text",
          value: settings.relearningSteps.map((m) => `${m}m`).join(" "),
          onChange: async (val) => savePatch({ relearningSteps: parseStepsInput(String(val)) })
        },
        {
          key: "dayStart",
          label: "Tanul\xE1si nap kezdete (\xF3ra)",
          description: "0\u201323 \xF3ra k\xF6z\xF6tt (alap\xE9rtelmezett: 4).",
          type: "number",
          min: 0,
          max: 23,
          step: 1,
          value: settings.dayStart,
          onChange: async (val) => savePatch({ dayStart: Math.trunc(Number(val)) })
        },
        {
          key: "defaultNewLimit",
          label: "Alap\xE9rtelmezett napi \xFAj k\xE1rtya limit",
          description: "\xDAj paklik alap\xE9rtelmezett napi \xFAj k\xE1rtya korl\xE1tja.",
          type: "number",
          min: 0,
          max: 1e4,
          step: 1,
          value: settings.defaultNewLimit,
          onChange: async (val) => savePatch({ defaultNewLimit: Math.trunc(Number(val)) })
        }
      ];
    };
    void ctx.call("list-vision-models").then((res) => {
      if (signal.aborted) return;
      visionInfo = res;
      if (latestState) syncRows(latestState);
    }).catch(() => void 0);
    observe((state, err) => {
      if (signal.aborted) return;
      if (err) {
        errorEl.textContent = err;
        return;
      }
      if (!state) return;
      latestState = state;
      syncRows(state);
    }, signal);
    return () => {
      scope.abort();
      root.remove();
    };
  }
  registrations.push(ctx.registerView({ id: "studio", name: "K\xE9pkitakar\xE1s", mount: mountStudio }));
  registrations.push(
    ctx.registerAction({
      id: "open",
      name: "K\xE9pkitakar\xE1s",
      icon: ICON_OCCLUSION,
      run: () => ctx.app.openView("studio")
    })
  );
  registrations.push(ctx.placeAction({ id: "open-sidebar", actionId: "open", location: "sidebar" }));
  registrations.push(ctx.registerSettings(mountSettings));
  registrations.push(
    ctx.registerToolRenderer(
      createProposalToolRenderer({
        ctx,
        imageCache,
        openStudioWithIntent,
        onStateUpdated: publish
      })
    )
  );
  registrations.push(
    ctx.onNotification((event) => {
      if ((!event.pluginId || event.pluginId === ctx.manifest.id) && event.topic === "changed") {
        void refresh();
      }
    })
  );
  registrations.push(
    ctx.onResync(() => {
      void refresh();
    })
  );
  const dispose = () => {
    for (const unregister of registrations.splice(0).reverse()) unregister();
    observers.clear();
    imageCache.disposeAll();
  };
  ctx.cleanup(dispose);
  return dispose;
}
export {
  activate
};
