import type { PluginFrontendContext } from "learnharness-plugin-api";
import type { ImageMime, ImagePayload } from "./types.ts";

export const MAX_CLIENT_DIMENSION = 2400;
export const MAX_RAW_GIF_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOAD_BASE64 = 14_000_000;
const DEFAULT_CACHE_MAX_ENTRIES = 60;

const ALLOWED_INPUT_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp", "image/gif"]);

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

export function extractImageFileFromDrop(event: DragEvent): File | null {
  const files = event.dataTransfer?.files;
  if (!files || files.length === 0) return null;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file && file.type.startsWith("image/")) return file;
  }
  return files[0] ?? null;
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
  private disposed = false;

  constructor(ctx: PluginFrontendContext, maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
    this.ctx = ctx;
    this.maxEntries = maxEntries;
  }

  private touch(imageId: string, entry: CacheEntry): void {
    this.entries.delete(imageId);
    this.entries.set(imageId, entry);
  }

  private evictUnpinned(): void {
    if (this.entries.size <= this.maxEntries) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (entry.refCount <= 0) {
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
      },
    };
  }

  invalidate(imageId: string): void {
    const entry = this.entries.get(imageId);
    if (entry && entry.refCount <= 0) {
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
  }
}
