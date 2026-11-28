import type { ChatRecord, PluginLearningData } from "learnharness-plugin-api";
import { decodeAndValidateBase64Image, readImageDimensions } from "./image-store.ts";
import type { ImageExt, ImageMime, ProposalSourceKind } from "./types.ts";

export const SNAPSHOT_ID_RE = /^[a-f0-9]{64}$/;

export interface ResolveImageSourceInput {
  source?: unknown;
  snapshotId?: unknown;
  filePath?: unknown;
  file?: unknown;
  path?: unknown;
}

export interface ResolvedChatImage {
  buffer: Buffer;
  base64: string;
  ext: ImageExt;
  mime: ImageMime;
  width: number;
  height: number;
  sourceKind: ProposalSourceKind;
}

function asObj(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function extractSnapshotIdFromDetails(details: unknown): string | null {
  const obj = asObj(details);
  if (!obj) return null;
  if (typeof obj.snapshotId === "string" && SNAPSHOT_ID_RE.test(obj.snapshotId)) {
    return obj.snapshotId;
  }
  const nestedImage = asObj(obj.image);
  if (nestedImage && typeof nestedImage.snapshotId === "string" && SNAPSHOT_ID_RE.test(nestedImage.snapshotId)) {
    return nestedImage.snapshotId;
  }
  return null;
}

export function extractSnapshotIdFromMessage(
  rawMsg: unknown,
  opts: { skipSelfTool: boolean },
): string | null {
  const msg = asObj(rawMsg);
  if (!msg) return null;

  if (msg.role === "toolResult") {
    if (opts.skipSelfTool && msg.toolName === "propose_image_occlusion") {
      return null;
    }
    return extractSnapshotIdFromDetails(msg.details);
  }

  if (msg.role === "custom" && msg.customType === "subagent-steer") {
    const details = asObj(msg.details);
    const result = asObj(details?.result);
    const image = asObj(result?.image);
    if (image && typeof image.snapshotId === "string" && SNAPSHOT_ID_RE.test(image.snapshotId)) {
      return image.snapshotId;
    }
    return null;
  }

  return null;
}

function extractLastInlineImageFromBlocks(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = asObj(blocks[i]);
    if (block && block.type === "image" && typeof block.data === "string" && block.data.length > 0) {
      return block.data;
    }
  }
  return null;
}

function validateAndPackImage(base64: string, sourceKind: ProposalSourceKind): ResolvedChatImage {
  const decoded = decodeAndValidateBase64Image(base64);
  const dims = readImageDimensions(decoded.buffer, decoded.ext);
  return {
    buffer: decoded.buffer,
    base64,
    ext: decoded.ext,
    mime: decoded.mime,
    width: dims.width,
    height: dims.height,
    sourceKind,
  };
}

function collectReferencedSnapshotIds(session: ChatRecord): Set<string> {
  const referenced = new Set<string>();
  for (const rawMsg of session.messages) {
    const snapId = extractSnapshotIdFromMessage(rawMsg, { skipSelfTool: false });
    if (snapId) referenced.add(snapId);
  }
  return referenced;
}

export function resolveImageSource(
  learning: PluginLearningData,
  chatId: string,
  rawInput: ResolveImageSourceInput = {},
): ResolvedChatImage {
  if (
    rawInput.filePath !== undefined ||
    rawInput.file !== undefined ||
    rawInput.path !== undefined
  ) {
    throw new Error(
      "Közvetlen lokális fájlolvasás nem engedélyezett. Lokális képnél előbb hívd a host show_image eszközét (vagy kérd a kép beillesztését a chatbe), majd használd a source='latest_chat_image' vagy 'snapshot' forrást.",
    );
  }

  const source = rawInput.source === undefined ? "latest_chat_image" : rawInput.source;
  if (source !== "latest_chat_image" && source !== "snapshot") {
    throw new Error(
      `Nem támogatott képforrás: ${String(source)}. Csak 'latest_chat_image' vagy 'snapshot' engedélyezett (lokális fájlhoz használd a show_image eszközt).`,
    );
  }

  const session = learning.getSession(chatId);
  if (!session) {
    throw new Error("Az aktuális chat-munkamenet nem található.");
  }
  const snapshots = session.imageSnapshots ?? {};

  if (source === "snapshot") {
    const snapshotId = rawInput.snapshotId;
    if (typeof snapshotId !== "string" || !SNAPSHOT_ID_RE.test(snapshotId)) {
      throw new Error("Érvénytelen snapshotId (64 karakteres kisbetűs hex SHA-256 szükséges).");
    }
    const snap = snapshots[snapshotId];
    if (!snap || typeof snap.data !== "string" || snap.data.length === 0) {
      throw new Error("A megadott snapshotId nem található ebben a beszélgetésben.");
    }
    return validateAndPackImage(snap.data, "chat-snapshot");
  }

  // source === "latest_chat_image"
  // 1. Collect snapshotIds already referenced in persisted session.messages
  const referencedSnapshots = collectReferencedSnapshotIds(session);

  // 2. Prioritize unreferenced in-turn snapshots (e.g., show_image / visual just ran in this turn)
  const snapshotEntries = Object.entries(snapshots);
  for (let i = snapshotEntries.length - 1; i >= 0; i--) {
    const [key, snap] = snapshotEntries[i]!;
    if (!referencedSnapshots.has(key) && snap && typeof snap.data === "string" && snap.data.length > 0) {
      return validateAndPackImage(snap.data, "chat-snapshot");
    }
  }

  // 3. Reverse walk through session.messages for newest inline image or referenced snapshot
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = asObj(session.messages[i]);
    if (!msg) continue;

    if (msg.role === "user") {
      const inline = extractLastInlineImageFromBlocks(msg.content);
      if (inline) return validateAndPackImage(inline, "chat-inline");
      continue;
    }

    if (msg.role === "custom" && msg.customType === "practice-thinking") {
      const details = asObj(msg.details);
      const inline = extractLastInlineImageFromBlocks(details?.images);
      if (inline) return validateAndPackImage(inline, "chat-inline");
      continue;
    }

    if (msg.role === "toolResult" && msg.toolName === "propose_image_occlusion") {
      continue;
    }

    const snapId = extractSnapshotIdFromMessage(msg, { skipSelfTool: true });
    if (snapId && snapshots[snapId]?.data) {
      return validateAndPackImage(snapshots[snapId]!.data, "chat-snapshot");
    }

    if (msg.role === "toolResult") {
      const inline = extractLastInlineImageFromBlocks(msg.content);
      if (inline) return validateAndPackImage(inline, "chat-inline");
    }
  }

  // 4. Final fallback: last entry in session.imageSnapshots
  for (let i = snapshotEntries.length - 1; i >= 0; i--) {
    const [, snap] = snapshotEntries[i]!;
    if (snap && typeof snap.data === "string" && snap.data.length > 0) {
      return validateAndPackImage(snap.data, "chat-snapshot");
    }
  }

  throw new Error(
    "Nem található kép ebben a beszélgetésben. Illessz be egy képet a chatbe, vagy tanár módban jelenítsd meg előbb a show_image eszközzel.",
  );
}
