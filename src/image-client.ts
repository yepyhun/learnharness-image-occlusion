import type { PluginFrontendContext } from "learnharness-plugin-api";
import type { HostPdfDocumentsApi, ImageMime, ImagePayload } from "./types.ts";

export const MAX_CLIENT_DIMENSION = 2400;
export const MAX_RAW_GIF_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOAD_BASE64 = 14_000_000;
export const MAX_BATCH_DROP_FILES = 30;
export const MAX_PDF_IMPORT_PAGES = 20;
export const MAX_PDF_BYTES = 25 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 60;

export const ALLOWED_INPUT_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const PDF_MIME = "application/pdf";
const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

export interface BatchDropValidationError {
  fileName: string;
  reason: string;
}

export interface BatchDropClassification {
  images: File[];
  pdfs: File[];
  errors: BatchDropValidationError[];
  truncatedCount: number;
}

export interface PreparedImage {
  base64: string;
  width: number;
  height: number;
  mime: ImageMime;
  previewUrl: string;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function loadImageElement(blob: Blob): Promise<{ img: HTMLImageElement; url: string }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("A képfájl nem dekódolható."));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

export function extractImageFileFromClipboard(event: ClipboardEvent): File | null {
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

export function isPdfFile(file: Pick<File, "type" | "name">): boolean {
  if (file.type === PDF_MIME) return true;
  return !file.type && /\.pdf$/i.test(file.name);
}

export function isAllowedImageFile(file: Pick<File, "type" | "name">): boolean {
  if (file.type) {
    return ALLOWED_INPUT_MIMES.has(file.type);
  }
  return ALLOWED_IMAGE_EXT_RE.test(file.name);
}

export function classifyDroppedFiles(
  rawFiles: ArrayLike<File> | readonly File[] | null | undefined,
  maxFiles = MAX_BATCH_DROP_FILES,
): BatchDropClassification {
  const images: File[] = [];
  const pdfs: File[] = [];
  const errors: BatchDropValidationError[] = [];
  if (!rawFiles || rawFiles.length === 0) {
    return { images, pdfs, errors, truncatedCount: 0 };
  }

  const total = rawFiles.length;
  const limit = Math.max(1, Math.trunc(maxFiles));
  const truncatedCount = Math.max(0, total - limit);
  if (truncatedCount > 0) {
    errors.push({
      fileName: "(túllépés)",
      reason: `Egyszerre legfeljebb ${limit} fájl dobható be — ${truncatedCount} fájl kihagyva.`,
    });
  }

  const count = Math.min(total, limit);
  for (let i = 0; i < count; i++) {
    const file = rawFiles[i];
    if (!file) continue;
    const name = file.name || `fájl #${i + 1}`;
    if (typeof file.size !== "number" || file.size <= 0) {
      errors.push({ fileName: name, reason: "Üres fájl (0 bájt)." });
      continue;
    }
    if (isPdfFile(file)) {
      if (file.size > MAX_PDF_BYTES) {
        errors.push({ fileName: name, reason: "A PDF fájl mérete meghaladja a 25 MiB korlátot." });
      } else {
        pdfs.push(file);
      }
      continue;
    }
    if (isAllowedImageFile(file)) {
      if (file.size > MAX_UPLOAD_BYTES) {
        errors.push({ fileName: name, reason: "A képfájl mérete meghaladja a 10 MiB korlátot." });
      } else {
        images.push(file);
      }
      continue;
    }
    errors.push({
      fileName: name,
      reason: `Nem támogatott fájltípus (${file.type || "ismeretlen"}). Csak PNG, JPEG, WebP, GIF vagy PDF engedélyezett.`,
    });
  }

  return { images, pdfs, errors, truncatedCount };
}

export function extractImageFilesFromDrop(event: Pick<DragEvent, "dataTransfer">): File[] {
  return classifyDroppedFiles(event.dataTransfer?.files, MAX_BATCH_DROP_FILES).images;
}

export function extractImageFileFromDrop(event: Pick<DragEvent, "dataTransfer">): File | null {
  return extractImageFilesFromDrop(event)[0] ?? null;
}

export function getPdfDocumentsApi(documents: unknown): {
  pdfInfo: NonNullable<HostPdfDocumentsApi["pdfInfo"]>;
  renderPdfPage: NonNullable<HostPdfDocumentsApi["renderPdfPage"]>;
} | null {
  if (!documents || typeof documents !== "object") return null;
  const rec = documents as HostPdfDocumentsApi;
  if (typeof rec.pdfInfo !== "function" || typeof rec.renderPdfPage !== "function") {
    return null;
  }
  return {
    pdfInfo: rec.pdfInfo.bind(rec),
    renderPdfPage: rec.renderPdfPage.bind(rec),
  };
}

export function parsePdfPageRange(
  spec: string,
  pageCount: number,
  maxPages = MAX_PDF_IMPORT_PAGES,
): number[] {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new Error("A PDF oldalszáma érvénytelen.");
  }
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Adj meg legalább egy oldalszámot vagy tartományt (pl. 1, 3-5).");
  }

  const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("Adj meg legalább egy oldalszámot vagy tartományt (pl. 1, 3-5).");
  }

  const seen = new Set<number>();
  const pages: number[] = [];

  const addPage = (page: number) => {
    if (page < 1 || page > pageCount) {
      throw new Error(`A(z) ${page}. oldal kívül esik a dokumentum tartományán (1–${pageCount}).`);
    }
    if (!seen.has(page)) {
      seen.add(page);
      pages.push(page);
      if (pages.length > maxPages) {
        throw new Error(`Egyszerre legfeljebb ${maxPages} PDF oldal importálható.`);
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
        throw new Error(`Érvénytelen oldaltartomány: „${token}” (helyes sorrend: pl. 3-5).`);
      }
      if (end > pageCount) {
        throw new Error(`A(z) „${token}” tartomány meghaladja a dokumentum oldalszámát (1–${pageCount}).`);
      }
      for (let p = start; p <= end; p++) {
        addPage(p);
      }
      continue;
    }
    throw new Error(`Érvénytelen oldalformátum: „${token}” (használj számokat és kötőjelet, pl. 1, 3-5).`);
  }

  if (pages.length === 0) {
    throw new Error("Adj meg legalább egy érvényes oldalt.");
  }
  return pages;
}

export function pngBase64ToBlob(dataBase64: string): Blob {
  const bytes = base64ToBytes(dataBase64);
  return new Blob([bytes], { type: "image/png" });
}

export function partitionBatchItems<T extends { decodedBytes: number }>(
  items: readonly T[],
  maxItems = 10,
  maxBytes = 12 * 1024 * 1024,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const itemBytes = Math.max(0, item.decodedBytes);
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentBytes + itemBytes > maxBytes)
    ) {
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

export async function prepareImageForUpload(file: Blob): Promise<PreparedImage> {
  if (file.type && !ALLOWED_INPUT_MIMES.has(file.type)) {
    throw new Error("Csak PNG, JPEG, WebP és GIF képek támogatottak (SVG nem engedélyezett).");
  }

  const { img, url } = await loadImageElement(file);
  try {
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH) {
      throw new Error("Érvénytelen képméret.");
    }

    // Keep raw GIF if <= 4 MiB and <= 2400px
    if (
      file.type === "image/gif" &&
      file.size <= MAX_RAW_GIF_BYTES &&
      natW <= MAX_CLIENT_DIMENSION &&
      natH <= MAX_CLIENT_DIMENSION
    ) {
      const arr = new Uint8Array(await file.arrayBuffer());
      const base64 = bytesToBase64(arr);
      if (base64.length > MAX_UPLOAD_BASE64 || arr.byteLength > MAX_UPLOAD_BYTES) {
        throw new Error("A GIF fájl mérete meghaladja a megengedett korlátot.");
      }
      const previewUrl = URL.createObjectURL(file);
      return { base64, width: natW, height: natH, mime: "image/gif", previewUrl };
    }

    const scale = Math.min(1, MAX_CLIENT_DIMENSION / Math.max(natW, natH));
    const targetW = Math.max(1, Math.round(natW * scale));
    const targetH = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) throw new Error("A böngésző nem támogatja a 2D canvas rajzolást.");
    ctx2d.imageSmoothingEnabled = true;
    ctx2d.imageSmoothingQuality = "high";
    ctx2d.drawImage(img, 0, 0, targetW, targetH);

    // Prefer WebP, fall back to JPEG
    let outBlob = await canvasToBlob(canvas, "image/webp", 0.88);
    let outMime: ImageMime = "image/webp";
    if (!outBlob || outBlob.type !== "image/webp") {
      outBlob = await canvasToBlob(canvas, "image/jpeg", 0.88);
      outMime = "image/jpeg";
    }
    if (!outBlob) {
      throw new Error("A kép tömörítése sikertelen.");
    }

    const arr = new Uint8Array(await outBlob.arrayBuffer());
    if (arr.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error("A feldolgozott kép mérete meghaladja a 10 MiB korlátot.");
    }
    const base64 = bytesToBase64(arr);
    if (base64.length > MAX_UPLOAD_BASE64) {
      throw new Error("A kép mérete meghaladja a feltöltési korlátot.");
    }

    const previewUrl = URL.createObjectURL(outBlob);
    return { base64, width: targetW, height: targetH, mime: outMime, previewUrl };
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface CacheEntry {
  url: string;
  refCount: number;
}

export interface AcquiredImageUrl {
  url: string;
  release: () => void;
}

export class ImageUrlCache {
  private readonly ctx: PluginFrontendContext;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly inflightWaiters = new Map<string, number>();
  private disposed = false;

  constructor(ctx: PluginFrontendContext, maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
    this.ctx = ctx;
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  get pinnedCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.refCount > 0) count += 1;
    }
    return count;
  }

  private touch(imageId: string, entry: CacheEntry): void {
    this.entries.delete(imageId);
    this.entries.set(imageId, entry);
  }

  private evictUnpinned(): void {
    if (this.entries.size <= this.maxEntries) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (entry.refCount <= 0 && (this.inflightWaiters.get(id) ?? 0) === 0) {
        this.entries.delete(id);
        URL.revokeObjectURL(entry.url);
      }
    }
  }

  async acquireImageUrl(imageId: string): Promise<AcquiredImageUrl> {
    if (this.disposed) {
      throw new Error("ImageUrlCache has been disposed");
    }

    const existing = this.entries.get(imageId);
    if (existing) {
      existing.refCount += 1;
      this.touch(imageId, existing);
      let released = false;
      return {
        url: existing.url,
        release: () => {
          if (released) return;
          released = true;
          existing.refCount = Math.max(0, existing.refCount - 1);
          this.evictUnpinned();
        },
      };
    }

    let pending = this.inflight.get(imageId);
    if (!pending) {
      pending = (async () => {
        const payload = await this.ctx.call<ImagePayload>("get-image", { imageId });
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

    this.inflightWaiters.set(imageId, (this.inflightWaiters.get(imageId) ?? 0) + 1);
    let entry: CacheEntry;
    try {
      let url: string;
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

      const cached = this.entries.get(imageId);
      if (!cached) {
        entry = { url, refCount: 0 };
        this.entries.set(imageId, entry);
      } else {
        entry = cached;
        if (entry.url !== url) {
          URL.revokeObjectURL(url);
        }
      }

      entry.refCount += 1;
      this.touch(imageId, entry);
    } finally {
      const next = (this.inflightWaiters.get(imageId) ?? 1) - 1;
      if (next <= 0) this.inflightWaiters.delete(imageId);
      else this.inflightWaiters.set(imageId, next);
    }

    this.evictUnpinned();

    let released = false;
    return {
      url: entry.url,
      release: () => {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        this.evictUnpinned();
      },
    };
  }

  invalidate(imageId: string): void {
    const entry = this.entries.get(imageId);
    if (entry && entry.refCount <= 0 && (this.inflightWaiters.get(imageId) ?? 0) === 0) {
      this.entries.delete(imageId);
      URL.revokeObjectURL(entry.url);
    }
  }

  disposeAll(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      URL.revokeObjectURL(entry.url);
    }
    this.entries.clear();
    this.inflight.clear();
    this.inflightWaiters.clear();
  }
}
