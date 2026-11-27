import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImageExt, ImageMime } from "./types.ts";

export const MAX_BASE64_LENGTH = 14_000_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_EXTS = new Set<ImageExt>(["png", "jpg", "webp", "gif"]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [10, 20, 40, 80, 120] as const;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function withRetrySync<T>(fn: () => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const delay = RETRY_DELAYS_MS[attempt];
      if (!code || !RETRYABLE_CODES.has(code) || delay === undefined) {
        throw error;
      }
      sleepSync(delay);
    }
  }
  throw lastError;
}

export function detectImageFormat(buf: Buffer): { ext: ImageExt; mime: ImageMime } | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: "webp", mime: "image/webp" };
  }

  // GIF87a / GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { ext: "gif", mime: "image/gif" };
  }

  return null;
}

export function decodeAndValidateBase64Image(rawBase64: unknown): {
  buffer: Buffer;
  ext: ImageExt;
  mime: ImageMime;
} {
  if (typeof rawBase64 !== "string" || rawBase64.length === 0) {
    throw new Error("A kép base64 adata üres vagy érvénytelen.");
  }
  // OOM guard strictly BEFORE Buffer.from
  if (rawBase64.length > MAX_BASE64_LENGTH) {
    throw new Error(`A kép túl nagy (base64 limit: ${MAX_BASE64_LENGTH} karakter).`);
  }
  if (!BASE64_RE.test(rawBase64)) {
    throw new Error("A kép base64 kódolása érvénytelen.");
  }

  const buffer = Buffer.from(rawBase64, "base64");
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error("A kép mérete meghaladja a 10 MiB korlátot.");
  }

  const detected = detectImageFormat(buffer);
  if (!detected) {
    throw new Error("Nem támogatott képformátum (csak PNG, JPEG, WebP vagy GIF engedélyezett).");
  }

  return { buffer, ext: detected.ext, mime: detected.mime };
}

export function ensureImagesDir(dataDir: string): string {
  const rootStat = fs.lstatSync(dataDir, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) {
    throw new Error("Refusing symlink dataDirectory");
  }
  if (!rootStat) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const imagesDir = path.join(dataDir, "images");
  const imgStat = fs.lstatSync(imagesDir, { throwIfNoEntry: false });
  if (imgStat) {
    if (imgStat.isSymbolicLink() || !imgStat.isDirectory()) {
      throw new Error("Refusing symlink or non-directory images folder");
    }
  } else {
    fs.mkdirSync(imagesDir, { recursive: true });
  }
  return fs.realpathSync(imagesDir);
}

export function writeImageAtomic(
  dataDir: string,
  rawBase64: unknown,
  imageId: string = crypto.randomUUID(),
): { imageId: string; ext: ImageExt; mime: ImageMime; bytes: number } {
  if (!UUID_RE.test(imageId)) {
    throw new Error("Invalid image UUID");
  }
  const { buffer, ext, mime } = decodeAndValidateBase64Image(rawBase64);
  const realImagesDir = ensureImagesDir(dataDir);
  const finalPath = path.join(realImagesDir, `${imageId}.${ext}`);
  const tempPath = path.join(realImagesDir, `.tmp-${imageId}-${process.pid}-${crypto.randomUUID()}`);

  const existing = fs.lstatSync(finalPath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error("Refusing symlink target image path");
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    withRetrySync(() => fs.renameSync(tempPath, finalPath));
    return { imageId, ext, mime, bytes: buffer.length };
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure on error path
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
    throw error;
  }
}

export function readOwnedImage(dataDir: string, imageId: string, expectedExt: ImageExt): Buffer {
  if (!UUID_RE.test(imageId)) {
    throw new Error("Invalid image UUID");
  }
  if (!VALID_EXTS.has(expectedExt)) {
    throw new Error("Invalid image extension");
  }
  const imagesDir = path.join(dataDir, "images");
  const dirStat = fs.lstatSync(imagesDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Images directory missing or invalid");
  }
  const realImagesDir = fs.realpathSync(imagesDir);
  const candidate = path.join(realImagesDir, `${imageId}.${expectedExt}`);
  const fileStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error("Image file missing or invalid");
  }
  const realTarget = fs.realpathSync(candidate);
  if (!realTarget.startsWith(realImagesDir + path.sep)) {
    throw new Error("Refusing image path outside images directory");
  }
  const buf = fs.readFileSync(realTarget);
  if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
    throw new Error("Stored image exceeds size limit");
  }
  const detected = detectImageFormat(buf);
  if (!detected || detected.ext !== expectedExt) {
    throw new Error("Stored image magic bytes mismatch");
  }
  return buf;
}

export function deleteImageFile(dataDir: string, imageId: string, ext: ImageExt): boolean {
  if (!UUID_RE.test(imageId) || !VALID_EXTS.has(ext)) {
    return true;
  }
  const imagesDir = path.join(dataDir, "images");
  const dirStat = fs.lstatSync(imagesDir, { throwIfNoEntry: false });
  if (!dirStat) return true;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;

  const realImagesDir = fs.realpathSync(imagesDir);
  const candidate = path.join(realImagesDir, `${imageId}.${ext}`);
  const fileStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!fileStat) return true;
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;

  const realTarget = fs.realpathSync(candidate);
  if (!realTarget.startsWith(realImagesDir + path.sep)) return false;

  try {
    withRetrySync(() => fs.unlinkSync(realTarget));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return true;
    return false;
  }
}
