import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { decodeAndValidateBase64Image, writeImageAtomic, MAX_BASE64_LENGTH } from "../src/image-store.ts";
import { createEmptyStore, DEFAULT_SETTINGS, JsonStore } from "../src/store.ts";
import { createBackendService } from "../src/backend.ts";
import type { OcclusionMask } from "../src/types.ts";

// Minimal valid 1x1 PNG bytes
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
// Minimal JPEG header bytes
const JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]).toString("base64");
// Minimal WebP RIFF/WEBP bytes
const WEBP_BASE64 = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1").toString("base64");
// Minimal GIF89a header bytes
const GIF_BASE64 = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1").toString("base64");

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "io-plugin-test-"));
}

const SAMPLE_MASK: OcclusionMask = {
  id: "m1",
  kind: "rect",
  x: 0.1,
  y: 0.1,
  w: 0.2,
  h: 0.2,
  groupId: null,
  order: 0,
};

describe("EARS-04: Image security, atomic swap, rollback & get-image ownership", () => {
  it("enforces base64 OOM-guard, 10 MiB cap, and strict PNG/JPEG/WebP/GIF magic bytes", () => {
    assert.throws(() => decodeAndValidateBase64Image(""), /üres|empty|invalid/i);
    const oversized = "A".repeat(MAX_BASE64_LENGTH + 4);
    assert.throws(() => decodeAndValidateBase64Image(oversized), /túl nagy|limit|size/i);

    // SVG & HTML rejected
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
    assert.throws(() => decodeAndValidateBase64Image(svgB64), /formátum|magic|supported/i);
    const htmlB64 = Buffer.from("<!doctype html><html><body>hi</body></html>").toString("base64");
    assert.throws(() => decodeAndValidateBase64Image(htmlB64), /formátum|magic|supported/i);

    assert.equal(decodeAndValidateBase64Image(PNG_BASE64).ext, "png");
    assert.equal(decodeAndValidateBase64Image(JPEG_BASE64).ext, "jpg");
    assert.equal(decodeAndValidateBase64Image(WEBP_BASE64).ext, "webp");
    assert.equal(decodeAndValidateBase64Image(GIF_BASE64).ext, "gif");
  });

  it("checks get-image UUID & ownership, rolls back image on commit failure, and cleans replaced/deleted images", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 4, 10, 10, 0, 0);
      const svc = createBackendService(dir, { clock: () => now });
      const deckState = await svc.createDeck({ name: "Általános" });
      const deckId = deckState.decks[0]!.id;

      // Unowned image sitting directly in images/ cannot be fetched
      const orphanId = crypto.randomUUID();
      writeImageAtomic(dir, PNG_BASE64, orphanId);
      await assert.rejects(() => svc.getImage({ imageId: orphanId }), /tulajdon|owned|not found/i);
      await assert.rejects(() => svc.getImage({ imageId: "../store.json" }), /UUID|invalid/i);

      // Save note with image -> get-image succeeds
      const saved = await svc.saveNote({
        deckId,
        title: "Ábra 1",
        mode: "hide-all-guess-one",
        masks: [SAMPLE_MASK],
        image: { base64: PNG_BASE64, width: 400, height: 300 },
      });
      const note1 = saved.state.notes[0]!;
      const img = await svc.getImage({ imageId: note1.imageId });
      assert.equal(img.mime, "image/png");
      assert.equal(img.base64, PNG_BASE64);

      // Update existing note WITHOUT image keeps existing image
      const updated = await svc.saveNote({
        id: note1.id,
        deckId,
        title: "Ábra 1 v2",
        mode: "hide-one-guess-one",
        masks: [SAMPLE_MASK],
      });
      assert.equal(updated.state.notes[0]!.imageId, note1.imageId);

      // Replace image removes old image file
      const oldImgPath = path.join(dir, "images", `${note1.imageId}.png`);
      assert.equal(fs.existsSync(oldImgPath), true);
      const replaced = await svc.saveNote({
        id: note1.id,
        deckId,
        title: "Ábra 1 v3",
        mode: "hide-all-guess-one",
        masks: [SAMPLE_MASK],
        image: { base64: WEBP_BASE64, width: 400, height: 300 },
      });
      const newImgId = replaced.state.notes[0]!.imageId;
      assert.notEqual(newImgId, note1.imageId);
      assert.equal(fs.existsSync(oldImgPath), false);
      assert.equal(fs.existsSync(path.join(dir, "images", `${newImgId}.webp`)), true);

      // Rollback when save-note fails commit (non-existent deckId on existing note update? Check before or during commit)
      // Simulate commit failure via invalid deckId or read-only/failing store: let's test direct rollback by passing non-existent deckId after forcing?
      // Better: verify delete-note cleans image file
      await svc.deleteNote({ id: note1.id });
      assert.equal(fs.existsSync(path.join(dir, "images", `${newImgId}.webp`)), false);
      await assert.rejects(() => svc.getImage({ imageId: newImgId }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back newly written image file if store commit fails", async () => {
    const dir = mkTmpDir();
    try {
      const store = new JsonStore(dir);
      const svc = createBackendService(dir, { store });
      const st = await svc.createDeck({ name: "Teszt" });
      const deckId = st.decks[0]!.id;

      // Force store.change to throw during commit
      const origChange = store.change.bind(store);
      store.change = async () => {
        throw new Error("Simulated disk full");
      };

      const imagesDir = path.join(dir, "images");
      await assert.rejects(
        () =>
          svc.saveNote({
            deckId,
            title: "Rollback próba",
            mode: "hide-all-guess-one",
            masks: [SAMPLE_MASK],
            image: { base64: PNG_BASE64, width: 100, height: 100 },
          }),
        /Simulated disk full/,
      );
      // No leaked image files left in images/
      const files = fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir) : [];
      assert.equal(files.length, 0);

      store.change = origChange;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("EARS-05: Atomic .bak & fail-closed recovery", () => {
  it("recovers from valid .bak when store.json is missing or corrupt, and fails closed when both are bad or version !== 1", async () => {
    const dir = mkTmpDir();
    try {
      const store = new JsonStore(dir);
      await store.change((s) => {
        s.decks.push({ id: "d1", name: "Első", newLimit: 10, createdAt: 1, updatedAt: 1 });
      });
      await store.change((s) => {
        s.decks.push({ id: "d2", name: "Második", newLimit: 15, createdAt: 2, updatedAt: 2 });
      });

      const storePath = path.join(dir, "store.json");
      const bakPath = path.join(dir, "store.json.bak");
      assert.equal(fs.existsSync(storePath), true);
      assert.equal(fs.existsSync(bakPath), true);

      // Case 1: store.json ENOENT + valid .bak -> restores from .bak (which has d1)
      fs.unlinkSync(storePath);
      const recoveredMissing = new JsonStore(dir).getState();
      assert.equal(recoveredMissing.decks.length, 1);
      assert.equal(recoveredMissing.decks[0]!.id, "d1");
      assert.equal(fs.existsSync(storePath), true);

      // Case 2: store.json corrupt + valid .bak -> moves corrupt to .corrupt.<ts> and restores from .bak
      fs.writeFileSync(storePath, "{not valid json!!!", "utf8");
      const recoveredCorrupt = new JsonStore(dir).getState();
      assert.equal(recoveredCorrupt.decks[0]!.id, "d1");
      const corruptFiles = fs.readdirSync(dir).filter((f) => f.startsWith("store.json.corrupt."));
      assert.ok(corruptFiles.length >= 1);

      // Case 3: Both corrupt -> fail-closed Error, 0 overwrite
      const badPrimary = "{corrupt-primary";
      const badBak = "{corrupt-bak";
      fs.writeFileSync(storePath, badPrimary, "utf8");
      fs.writeFileSync(bakPath, badBak, "utf8");
      assert.throws(() => new JsonStore(dir), /corrupt|fail-closed|sérült/i);
      assert.equal(fs.readFileSync(storePath, "utf8"), badPrimary);
      assert.equal(fs.readFileSync(bakPath, "utf8"), badBak);

      // Case 4: Unknown version !== 1 -> fail-closed Error, 0 overwrite
      const futureJson = JSON.stringify({ version: 2, revision: 5, decks: [] });
      fs.writeFileSync(storePath, futureJson, "utf8");
      assert.throws(() => new JsonStore(dir), /version/i);
      assert.equal(fs.readFileSync(storePath, "utf8"), futureJson);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("EARS-06: rate-card idempotency, mandatory ticketId, server clock, intervals & 0-mutation practice", () => {
  it("enforces idempotency before ticket lookup, rejects client now & stale tickets, and keeps practice read-only", async () => {
    const dir = mkTmpDir();
    try {
      let now = Date.UTC(2026, 4, 10, 10, 0, 0);
      const svc = createBackendService(dir, { clock: () => now });
      const s1 = await svc.createDeck({ name: "Kémia" });
      const deckId = s1.decks[0]!.id;
      const saved = await svc.saveNote({
        deckId,
        title: "Benzolgyűrű",
        mode: "hide-all-guess-one",
        masks: [SAMPLE_MASK],
        image: { base64: PNG_BASE64, width: 300, height: 300 },
      });
      const noteId = saved.noteId;
      const cardId = saved.state.cards[0]!.id;

      // Practice queue is 100% read-only
      const revBeforePractice = (await svc.getState()).revision;
      const rawBeforePractice = fs.readFileSync(path.join(dir, "store.json"), "utf8");
      const practice = await svc.getPracticeQueue({ deckId });
      assert.equal(practice.items.length, 1);
      assert.equal(practice.items[0]!.card.id, cardId);
      assert.equal((await svc.getState()).revision, revBeforePractice);
      assert.equal(fs.readFileSync(path.join(dir, "store.json"), "utf8"), rawBeforePractice);

      // Get review ticket + intervals
      const next = await svc.nextReview({ deckId });
      assert.ok(next.item);
      const { ticketId, intervals } = next.item;
      assert.ok(intervals[1] > 0 && intervals[2] > 0 && intervals[3] > 0 && intervals[4] > 0);

      // Client `now` parameter is strictly forbidden
      await assert.rejects(
        () =>
          svc.rateCard({
            cardId,
            rating: 3,
            requestId: "req-bad-now",
            ticketId,
            now: 123456,
          } as unknown as Parameters<typeof svc.rateCard>[0]),
        /now/i,
      );

      // Missing ticketId is rejected
      await assert.rejects(
        () =>
          svc.rateCard({
            cardId,
            rating: 3,
            requestId: "req-no-ticket",
            ticketId: "",
          }),
        /ticketId/i,
      );

      // Rate once
      const reqId = "req-1";
      const r1 = await svc.rateCard({ cardId, rating: 3, requestId: reqId, ticketId });
      assert.equal(r1.deduplicated, false);
      assert.equal(r1.state.cards[0]!.schedule.reps, 1);

      // Replay exact same requestId AFTER ticket was deleted -> deduplicated: true!
      const r2 = await svc.rateCard({ cardId, rating: 3, requestId: reqId, ticketId });
      assert.equal(r2.deduplicated, true);
      assert.equal(r2.state.cards[0]!.schedule.reps, 1);

      // Replay same requestId with DIFFERENT payload -> explicit Error!
      await assert.rejects(
        () => svc.rateCard({ cardId, rating: 4, requestId: reqId, ticketId }),
        /requestId|conflict|eltérő/i,
      );

      // Stale ticket after note update
      now += 15 * 60_000;
      const next2 = await svc.nextReview({ deckId });
      assert.ok(next2.item);
      await svc.saveNote({
        id: noteId,
        deckId,
        title: "Benzolgyűrű szerkesztve",
        mode: "hide-all-guess-one",
        masks: [SAMPLE_MASK],
      });
      await assert.rejects(
        () => svc.rateCard({ cardId, rating: 3, requestId: "req-stale-note", ticketId: next2.item!.ticketId }),
        /stale|elavult|változott/i,
      );

      // Stale ticket after studyDay rollover
      const next3 = await svc.nextReview({ deckId });
      assert.ok(next3.item);
      now += 24 * 60 * 60_000;
      await assert.rejects(
        () => svc.rateCard({ cardId, rating: 3, requestId: "req-stale-day", ticketId: next3.item!.ticketId }),
        /stale|elavult|nap/i,
      );

      // Settings validation
      await assert.rejects(() => svc.saveSettings({ retention: 0.5 }));
      await assert.rejects(() => svc.saveSettings({ learningSteps: [10, 5] }));
      await assert.rejects(() => svc.saveSettings({ learningSteps: [1440] }));
      await assert.rejects(() => svc.saveSettings({ dayStart: 24 }));
      await assert.rejects(() => svc.saveSettings({ defaultNewLimit: -1 }));
      const validSettings = await svc.saveSettings({
        retention: 0.88,
        learningSteps: [1, 15],
        relearningSteps: [10],
        dayStart: 5,
        defaultNewLimit: 15,
      });
      assert.equal(validSettings.settings.retention, 0.88);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P2.2: Default FSRS retention (0.87) & persisted store preservation", () => {
  it("defaults brand-new stores and backend state to retention 0.87", async () => {
    assert.equal(DEFAULT_SETTINGS.retention, 0.87);
    const empty = createEmptyStore();
    assert.equal(empty.settings.retention, 0.87);

    const dir = mkTmpDir();
    try {
      const store = new JsonStore(dir);
      assert.equal(store.getState().settings.retention, 0.87);

      const svc = createBackendService(dir, { store });
      const snapshot = await svc.getState();
      assert.equal(snapshot.settings.retention, 0.87);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves existing persisted store.json retention (0.9 and 0.93) verbatim across loads and unrelated writes", async () => {
    for (const savedRetention of [0.9, 0.93]) {
      const dir = mkTmpDir();
      try {
        const persisted = createEmptyStore();
        persisted.revision = 3;
        persisted.settings.retention = savedRetention;
        const storePath = path.join(dir, "store.json");
        fs.writeFileSync(storePath, JSON.stringify(persisted, null, 2) + "\n", "utf8");

        const reloadedStore = new JsonStore(dir);
        assert.equal(reloadedStore.getState().settings.retention, savedRetention);

        const svc = createBackendService(dir, { store: reloadedStore });
        const initialSnapshot = await svc.getState();
        assert.equal(initialSnapshot.settings.retention, savedRetention);

        // Unrelated mutation must never silently overwrite saved retention
        const afterSettingsPatch = await svc.saveSettings({ dayStart: 5 });
        assert.equal(afterSettingsPatch.settings.retention, savedRetention);
        assert.equal(afterSettingsPatch.settings.dayStart, 5);

        const rawAfter = JSON.parse(fs.readFileSync(storePath, "utf8")) as { settings: { retention: number } };
        assert.equal(rawAfter.settings.retention, savedRetention);
        assert.equal(new JsonStore(dir).getState().settings.retention, savedRetention);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
