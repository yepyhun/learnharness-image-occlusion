export const MAX_EXPORT_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_ZIP32_BYTES = 0xffffffff;
export const ZIP_EOCD_BYTES = 22;
export const ZIP_ENTRY_FIXED_OVERHEAD = 30 + 46;

const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const VERSION_MADE_BY_DOS = 20;
const VERSION_NEEDED = 20;
const EXTERNAL_ATTR_DOS = 0;
const MAX_ZIP32_ENTRIES = 0xffff;
const MAX_ENTRY_NAME_BYTES = 255;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

const textEncoder = new TextEncoder();
let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function validateZipEntryName(name: string): Uint8Array {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Érvénytelen ZIP bejegyzésnév: üres név.");
  }
  if (DRIVE_PREFIX_RE.test(name)) {
    throw new Error(`Érvénytelen ZIP bejegyzésnév (meghajtó-előtag tiltott): ${name}`);
  }
  if (name.includes("\\")) {
    throw new Error(`Érvénytelen ZIP bejegyzésnév (backslash tiltott): ${name}`);
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error("Érvénytelen ZIP bejegyzésnév (vezérlőkarakter tiltott).");
    }
  }
  const segments = name.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`Érvénytelen ZIP útvonal-szegmens: ${name}`);
    }
  }
  const encoded = textEncoder.encode(name);
  if (encoded.byteLength === 0 || encoded.byteLength > MAX_ENTRY_NAME_BYTES) {
    throw new Error(`A ZIP bejegyzésnév túl hosszú (max ${MAX_ENTRY_NAME_BYTES} bájt): ${name}`);
  }
  return encoded;
}

export function computeZipEntrySize(nameByteLength: number, dataByteLength: number): number {
  return ZIP_ENTRY_FIXED_OVERHEAD + 2 * nameByteLength + dataByteLength;
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const rawYear = date.getUTCFullYear();
  const year = Math.min(2107, Math.max(1980, Number.isFinite(rawYear) ? rawYear : 1980));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export interface ZipStoreEntry {
  name: string;
  data: Uint8Array;
}

export interface BuildZipStoreOptions {
  maxBytes?: number;
  mtime?: Date;
}

export function buildZipStore(
  entries: readonly ZipStoreEntry[],
  options: BuildZipStoreOptions = {},
): Uint8Array {
  const rawMax = options.maxBytes ?? MAX_EXPORT_ZIP_BYTES;
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax <= 0) {
    throw new Error("Érvénytelen maxBytes korlát.");
  }
  const effectiveMaxBytes = Math.min(Math.floor(rawMax), MAX_ZIP32_BYTES);

  if (entries.length > MAX_ZIP32_ENTRIES) {
    throw new Error(`Túl sok ZIP bejegyzés (max ${MAX_ZIP32_ENTRIES}).`);
  }

  const seenLower = new Set<string>();
  const prepared: Array<{ nameBytes: Uint8Array; data: Uint8Array; crc: number; localOffset: number }> = [];
  let localSectionBytes = 0;
  let centralDirBytes = 0;

  for (const entry of entries) {
    const nameBytes = validateZipEntryName(entry.name);
    const lowerKey = entry.name.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Duplikált ZIP bejegyzésnév: ${entry.name}`);
    }
    seenLower.add(lowerKey);

    const data = entry.data;
    const localOffset = localSectionBytes;
    localSectionBytes += 30 + nameBytes.byteLength + data.byteLength;
    centralDirBytes += 46 + nameBytes.byteLength;

    if (localSectionBytes + centralDirBytes + ZIP_EOCD_BYTES > effectiveMaxBytes) {
      const limitMiB = (effectiveMaxBytes / (1024 * 1024)).toFixed(1);
      throw new Error(
        `A ZIP csomag mérete meghaladja a megengedett korlátot (${limitMiB} MiB). Exportálj kisebb paklikban!`,
      );
    }

    prepared.push({ nameBytes, data, crc: crc32(data), localOffset });
  }

  const totalBytes = localSectionBytes + centralDirBytes + ZIP_EOCD_BYTES;
  if (totalBytes > effectiveMaxBytes) {
    const limitMiB = (effectiveMaxBytes / (1024 * 1024)).toFixed(1);
    throw new Error(
      `A ZIP csomag mérete meghaladja a megengedett korlátot (${limitMiB} MiB). Exportálj kisebb paklikban!`,
    );
  }

  const { dosTime, dosDate } = encodeDosDateTime(options.mtime ?? new Date());
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let cursor = 0;

  // Local File Headers + stored payloads
  for (const item of prepared) {
    const nameLen = item.nameBytes.byteLength;
    const dataLen = item.data.byteLength;

    view.setUint32(cursor, 0x04034b50, true);
    view.setUint16(cursor + 4, VERSION_NEEDED, true);
    view.setUint16(cursor + 6, UTF8_FLAG, true);
    view.setUint16(cursor + 8, STORE_METHOD, true);
    view.setUint16(cursor + 10, dosTime, true);
    view.setUint16(cursor + 12, dosDate, true);
    view.setUint32(cursor + 14, item.crc, true);
    view.setUint32(cursor + 18, dataLen, true);
    view.setUint32(cursor + 22, dataLen, true);
    view.setUint16(cursor + 26, nameLen, true);
    view.setUint16(cursor + 28, 0, true);
    cursor += 30;

    out.set(item.nameBytes, cursor);
    cursor += nameLen;

    out.set(item.data, cursor);
    cursor += dataLen;
  }

  // Central Directory Headers
  const centralDirOffset = cursor;
  for (const item of prepared) {
    const nameLen = item.nameBytes.byteLength;
    const dataLen = item.data.byteLength;

    view.setUint32(cursor, 0x02014b50, true);
    view.setUint16(cursor + 4, VERSION_MADE_BY_DOS, true);
    view.setUint16(cursor + 6, VERSION_NEEDED, true);
    view.setUint16(cursor + 8, UTF8_FLAG, true);
    view.setUint16(cursor + 10, STORE_METHOD, true);
    view.setUint16(cursor + 12, dosTime, true);
    view.setUint16(cursor + 14, dosDate, true);
    view.setUint32(cursor + 16, item.crc, true);
    view.setUint32(cursor + 20, dataLen, true);
    view.setUint32(cursor + 24, dataLen, true);
    view.setUint16(cursor + 28, nameLen, true);
    view.setUint16(cursor + 30, 0, true);
    view.setUint16(cursor + 32, 0, true);
    view.setUint16(cursor + 34, 0, true);
    view.setUint16(cursor + 36, 0, true);
    view.setUint32(cursor + 38, EXTERNAL_ATTR_DOS, true);
    view.setUint32(cursor + 42, item.localOffset, true);
    cursor += 46;

    out.set(item.nameBytes, cursor);
    cursor += nameLen;
  }

  // End of Central Directory Record (22 bytes)
  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 4, 0, true);
  view.setUint16(cursor + 6, 0, true);
  view.setUint16(cursor + 8, prepared.length, true);
  view.setUint16(cursor + 10, prepared.length, true);
  view.setUint32(cursor + 12, centralDirBytes, true);
  view.setUint32(cursor + 16, centralDirOffset, true);
  view.setUint16(cursor + 20, 0, true);

  return out;
}
