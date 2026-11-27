import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deleteImageFile, withRetrySync } from "./image-store.ts";
import type { FsrsSettings, StoreState } from "./types.ts";

export const DEFAULT_SETTINGS: FsrsSettings = Object.freeze({
  retention: 0.9,
  learningSteps: [1, 10],
  relearningSteps: [10],
  dayStart: 4,
  defaultNewLimit: 20,
});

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
    decks: [],
    notes: [],
    cards: [],
    logs: [],
    pendingImageRemovals: [],
    recentRateRequests: [],
  };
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
  return structuredClone(parsed) as StoreState;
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
