import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deleteImageFile, withRetrySync } from "./image-store.ts";
import type { AiSettings, FsrsSettings, OcclusionProposal, StoreState } from "./types.ts";

export const DEFAULT_SETTINGS: FsrsSettings = Object.freeze({
  retention: 0.87,
  learningSteps: [1, 10],
  relearningSteps: [10],
  dayStart: 4,
  defaultNewLimit: 20,
});

export const DEFAULT_AI_SETTINGS: AiSettings = Object.freeze({
  visionModel: null,
  autoDetectOnPaste: true,
});

export const MAX_PROPOSALS = 50;
export const PENDING_PROPOSAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_RECENT_RATE_REQUESTS = 500;

class UnsupportedStoreVersionError extends Error {
  constructor(version: unknown) {
    super(`Unsupported store version: ${String(version)} (expected 1)`);
    this.name = "UnsupportedStoreVersionError";
  }
}

export function createEmptyStore(): StoreState {
  return {
    version: 1,
    revision: 0,
    settings: {
      retention: DEFAULT_SETTINGS.retention,
      learningSteps: [...DEFAULT_SETTINGS.learningSteps],
      relearningSteps: [...DEFAULT_SETTINGS.relearningSteps],
      dayStart: DEFAULT_SETTINGS.dayStart,
      defaultNewLimit: DEFAULT_SETTINGS.defaultNewLimit,
    },
    aiSettings: {
      visionModel: null,
      autoDetectOnPaste: DEFAULT_AI_SETTINGS.autoDetectOnPaste,
    },
    decks: [],
    notes: [],
    cards: [],
    logs: [],
    proposals: [],
    pendingImageRemovals: [],
    recentRateRequests: [],
  };
}

export function isImageReferenced(
  state: Pick<StoreState, "notes" | "proposals">,
  imageId: string,
): boolean {
  return (
    state.notes.some((n) => n.imageId === imageId) ||
    state.proposals.some((p) => p.imageId === imageId)
  );
}

function queueImageRemovalIfUnreferenced(draft: StoreState, imageId: string, imageExt: OcclusionProposal["imageExt"]): void {
  if (isImageReferenced(draft, imageId)) return;
  const exists = draft.pendingImageRemovals.some(
    (item) => item.imageId === imageId && item.imageExt === imageExt,
  );
  if (!exists) {
    draft.pendingImageRemovals.push({ imageId, imageExt });
  }
}

function compareProposalsOldestFirst(a: OcclusionProposal, b: OcclusionProposal): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function pruneProposals(draft: StoreState, now: number): void {
  if (draft.proposals.length <= MAX_PROPOSALS) return;

  const evictionTiers: Array<(p: OcclusionProposal) => boolean> = [
    (p) => p.status === "dismissed",
    (p) => p.status === "pending" && now - p.updatedAt > PENDING_PROPOSAL_TTL_MS,
    (p) => p.status === "saved",
    (p) => p.status === "pending",
  ];

  const removedList: OcclusionProposal[] = [];

  for (const matchesTier of evictionTiers) {
    if (draft.proposals.length <= MAX_PROPOSALS) break;
    const candidates = draft.proposals.filter(matchesTier).sort(compareProposalsOldestFirst);
    const excess = draft.proposals.length - MAX_PROPOSALS;
    const toEvict = new Set(candidates.slice(0, excess).map((p) => p.id));
    if (toEvict.size === 0) continue;

    const kept: OcclusionProposal[] = [];
    for (const proposal of draft.proposals) {
      if (toEvict.has(proposal.id)) {
        removedList.push(proposal);
      } else {
        kept.push(proposal);
      }
    }
    draft.proposals = kept;
  }

  for (const removed of removedList) {
    queueImageRemovalIfUnreferenced(draft, removed.imageId, removed.imageExt);
  }
}

function parseAiSettings(raw: unknown): AiSettings {
  if (raw === undefined) {
    return {
      visionModel: null,
      autoDetectOnPaste: DEFAULT_AI_SETTINGS.autoDetectOnPaste,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid store aiSettings");
  }
  const obj = raw as Record<string, unknown>;
  let visionModel: AiSettings["visionModel"] = null;
  if (obj.visionModel !== null && obj.visionModel !== undefined) {
    if (typeof obj.visionModel !== "object" || Array.isArray(obj.visionModel)) {
      throw new Error("Invalid store aiSettings.visionModel");
    }
    const vm = obj.visionModel as Record<string, unknown>;
    if (
      typeof vm.provider !== "string" ||
      !vm.provider.trim() ||
      typeof vm.id !== "string" ||
      !vm.id.trim()
    ) {
      throw new Error("Invalid store aiSettings.visionModel fields");
    }
    visionModel = { provider: vm.provider.trim(), id: vm.id.trim() };
  }
  const autoDetectOnPaste =
    obj.autoDetectOnPaste === undefined
      ? DEFAULT_AI_SETTINGS.autoDetectOnPaste
      : obj.autoDetectOnPaste;
  if (typeof autoDetectOnPaste !== "boolean") {
    throw new Error("Invalid store aiSettings.autoDetectOnPaste");
  }
  return { visionModel, autoDetectOnPaste };
}

function parseAndValidateStoreJson(raw: string): StoreState {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Store root must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new UnsupportedStoreVersionError(obj.version);
  }
  if (typeof obj.revision !== "number" || !Number.isInteger(obj.revision) || obj.revision < 0) {
    throw new Error("Invalid store revision");
  }
  if (!obj.settings || typeof obj.settings !== "object" || Array.isArray(obj.settings)) {
    throw new Error("Invalid store settings");
  }
  const st = obj.settings as Record<string, unknown>;
  if (
    typeof st.retention !== "number" ||
    !Number.isFinite(st.retention) ||
    !Array.isArray(st.learningSteps) ||
    !Array.isArray(st.relearningSteps) ||
    typeof st.dayStart !== "number" ||
    !Number.isInteger(st.dayStart) ||
    typeof st.defaultNewLimit !== "number" ||
    !Number.isInteger(st.defaultNewLimit)
  ) {
    throw new Error("Malformed store settings fields");
  }
  for (const key of ["decks", "notes", "cards", "logs", "pendingImageRemovals", "recentRateRequests"] as const) {
    if (!Array.isArray(obj[key])) {
      throw new Error(`Invalid store field: ${key}`);
    }
  }
  const aiSettings = parseAiSettings(obj.aiSettings);
  if (obj.proposals !== undefined && !Array.isArray(obj.proposals)) {
    throw new Error("Invalid store field: proposals");
  }
  const cloned = structuredClone(obj) as unknown as StoreState;
  cloned.aiSettings = aiSettings;
  cloned.proposals = Array.isArray(cloned.proposals) ? cloned.proposals : [];
  for (const note of cloned.notes) {
    if (
      note &&
      typeof note === "object" &&
      note.cardMode !== undefined &&
      note.cardMode !== "occlusion" &&
      note.cardMode !== "recognition"
    ) {
      throw new Error(`Invalid note cardMode: ${String(note.cardMode)}`);
    }
  }
  return cloned;
}

function assertNotSymlink(filePath: string): fs.Stats | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlink store path: ${filePath}`);
  }
  return stat;
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const existing = assertNotSymlink(targetPath);
  if (existing && !existing.isFile()) {
    throw new Error(`Refusing non-file store path: ${targetPath}`);
  }
  const tempPath = `${targetPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    withRetrySync(() => fs.renameSync(tempPath, targetPath));
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

export class JsonStore {
  readonly dataDir: string;
  private readonly storePath: string;
  private readonly bakPath: string;
  private state: StoreState;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    const dirStat = fs.lstatSync(this.dataDir, { throwIfNoEntry: false });
    if (dirStat?.isSymbolicLink()) {
      throw new Error(`Refusing symlink dataDirectory: ${this.dataDir}`);
    }
    if (!dirStat) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    this.storePath = path.join(this.dataDir, "store.json");
    this.bakPath = path.join(this.dataDir, "store.json.bak");
    this.state = this.loadInitial();
  }

  private loadInitial(): StoreState {
    const primaryStat = assertNotSymlink(this.storePath);
    const bakStat = assertNotSymlink(this.bakPath);

    if (!primaryStat && !bakStat) {
      return createEmptyStore();
    }

    if (primaryStat) {
      if (!primaryStat.isFile()) {
        throw new Error("store.json is not a regular file");
      }
      const primaryRaw = fs.readFileSync(this.storePath, "utf8");
      try {
        return parseAndValidateStoreJson(primaryRaw);
      } catch (primaryErr) {
        if (primaryErr instanceof UnsupportedStoreVersionError) {
          // Unknown store version -> fail closed immediately, 0 overwrite
          throw primaryErr;
        }
        // Primary is corrupt; try .bak recovery
        if (bakStat && bakStat.isFile()) {
          const bakRaw = fs.readFileSync(this.bakPath, "utf8");
          try {
            const recovered = parseAndValidateStoreJson(bakRaw);
            const corruptPath = path.join(this.dataDir, `store.json.corrupt.${Date.now()}`);
            withRetrySync(() => fs.renameSync(this.storePath, corruptPath));
            writeFileAtomicSync(this.storePath, bakRaw);
            return recovered;
          } catch (bakErr) {
            if (bakErr instanceof UnsupportedStoreVersionError) throw bakErr;
            throw new Error(
              "Fail-closed: store.json és store.json.bak is sérült; adatvesztés elkerülése érdekében nincs felülírás.",
              { cause: primaryErr },
            );
          }
        }
        throw new Error(
          "Fail-closed: store.json sérült és nincs érvényes .bak mentés; nincs felülírás.",
          { cause: primaryErr },
        );
      }
    }

    // store.json ENOENT, .bak exists
    if (!bakStat!.isFile()) {
      throw new Error("store.json.bak is not a regular file");
    }
    const bakRaw = fs.readFileSync(this.bakPath, "utf8");
    try {
      const recovered = parseAndValidateStoreJson(bakRaw);
      writeFileAtomicSync(this.storePath, bakRaw);
      return recovered;
    } catch (bakErr) {
      if (bakErr instanceof UnsupportedStoreVersionError) throw bakErr;
      throw new Error("Fail-closed: store.json hiányzik és a store.json.bak sérült.", { cause: bakErr });
    }
  }

  getState(): StoreState {
    return structuredClone(this.state);
  }

  change<T>(mutator: (draft: StoreState) => T): Promise<T> {
    const run = this.queue.then(() => {
      const draft = structuredClone(this.state);
      const result = mutator(draft);
      if (draft.recentRateRequests.length > MAX_RECENT_RATE_REQUESTS) {
        draft.recentRateRequests = draft.recentRateRequests.slice(-MAX_RECENT_RATE_REQUESTS);
      }
      draft.revision += 1;

      const nextRaw = JSON.stringify(draft, null, 2) + "\n";

      // Atomically snapshot previous valid store.json to store.json.bak BEFORE replacing store.json
      const prevStat = assertNotSymlink(this.storePath);
      if (prevStat && prevStat.isFile()) {
        const prevRaw = fs.readFileSync(this.storePath, "utf8");
        try {
          parseAndValidateStoreJson(prevRaw);
          writeFileAtomicSync(this.bakPath, prevRaw);
        } catch {
          // Do not overwrite .bak with invalid primary data
        }
      }

      writeFileAtomicSync(this.storePath, nextRaw);
      this.state = draft;
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async flushPendingImageRemovals(): Promise<void> {
    const pending = this.state.pendingImageRemovals;
    if (pending.length === 0) return;

    const removedKeys = new Set<string>();
    for (const item of pending) {
      // Re-check reference ownership BEFORE touching disk to prevent premature deletion
      if (isImageReferenced(this.state, item.imageId)) {
        removedKeys.add(`${item.imageId}.${item.imageExt}`);
        continue;
      }
      const ok = deleteImageFile(this.dataDir, item.imageId, item.imageExt);
      if (ok) {
        removedKeys.add(`${item.imageId}.${item.imageExt}`);
      }
    }

    if (removedKeys.size > 0) {
      await this.change((draft) => {
        draft.pendingImageRemovals = draft.pendingImageRemovals.filter(
          (item) => !removedKeys.has(`${item.imageId}.${item.imageExt}`),
        );
      });
    }
  }
}
