import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const HOST_ROOT = process.env.LEARNHARNESS_HOST_ROOT?.trim() || "";

describe("EARS-07: Manifest v0.7.0, dist/ artifacts, 0 forbidden APIs & installPluginLocal smoke", () => {
  it("validates dist/manifest.json with host parsePluginManifest(v0.7.0) and checks required files", async (t) => {
    if (!HOST_ROOT) {
      t.skip("Set LEARNHARNESS_HOST_ROOT to run host parsePluginManifest validation");
      return;
    }
    const { parsePluginManifest } = await import(
      pathToFileURL(path.join(HOST_ROOT, "src", "core", "plugins.ts")).href
    );
    const distDir = path.join(PLUGIN_ROOT, "dist");
    const manifestPath = path.join(distDir, "manifest.json");
    assert.equal(fs.existsSync(manifestPath), true, "dist/manifest.json must exist (run build)");

    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const parsed = parsePluginManifest(raw, "image-occlusion", "0.7.0");
    assert.equal(parsed.id, "image-occlusion");
    assert.equal(parsed.apiVersion, 1);
    assert.equal(parsed.minAppVersion, "0.7.0");
    assert.equal(parsed.main, "main.js");
    assert.equal(parsed.backend, "backend.cjs");
    assert.equal(parsed.styles, "styles.css");

    for (const reqFile of ["main.js", "backend.cjs", "styles.css", "LICENSE", "FSRS-LICENSE.txt", "README.md"]) {
      assert.equal(fs.existsSync(path.join(distDir, reqFile)), true, `dist/${reqFile} missing`);
    }
    assert.equal(fs.existsSync(path.join(distDir, "data")), false, "dist/data must not exist");

    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    assert.deepEqual(pkg.dependencies ?? {}, {});
  });

  it("has 0 innerHTML/outerHTML/insertAdjacentHTML/eval/child_process/fetch in src/ and dist/ bundles", () => {
    const forbidden = [
      /\binnerHTML\b/,
      /\bouterHTML\b/,
      /\binsertAdjacentHTML\b/,
      /\beval\s*\(/,
      /\bchild_process\b/,
      /\bfetch\s*\(/,
    ];

    const srcDir = path.join(PLUGIN_ROOT, "src");
    const filesToCheck: string[] = [];
    for (const name of fs.readdirSync(srcDir)) {
      if (name.endsWith(".ts") || name.endsWith(".js")) {
        filesToCheck.push(path.join(srcDir, name));
      }
    }
    filesToCheck.push(path.join(PLUGIN_ROOT, "dist", "main.js"));
    filesToCheck.push(path.join(PLUGIN_ROOT, "dist", "backend.cjs"));

    for (const filePath of filesToCheck) {
      assert.equal(fs.existsSync(filePath), true, `Missing file to scan: ${filePath}`);
      const text = fs.readFileSync(filePath, "utf8");
      for (const re of forbidden) {
        assert.equal(re.test(text), false, `Forbidden pattern ${re} found in ${filePath}`);
      }
    }
  });

  it("installs cleanly into a temporary plugins directory via host installPluginLocal", async (t) => {
    if (!HOST_ROOT) {
      t.skip("Set LEARNHARNESS_HOST_ROOT to run host installPluginLocal smoke test");
      return;
    }
    const { installPluginLocal } = await import(
      pathToFileURL(path.join(HOST_ROOT, "scripts", "install-plugin-local.mjs")).href
    );
    const tmpPluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-install-smoke-"));
    try {
      const result = installPluginLocal({
        project: PLUGIN_ROOT,
        pluginsDirectory: tmpPluginsDir,
      });
      assert.equal(result.id, "image-occlusion");
      assert.equal(result.copied, true);
      assert.equal(fs.existsSync(path.join(result.directory, "manifest.json")), true);
      assert.equal(fs.existsSync(path.join(result.directory, "main.js")), true);
      assert.equal(fs.existsSync(path.join(result.directory, "backend.cjs")), true);
      assert.equal(fs.existsSync(path.join(result.directory, "FSRS-LICENSE.txt")), true);

      // Verify built CJS backend bundle loads cleanly and exposes activate()
      const req = createRequire(import.meta.url);
      const backendMod = req(path.join(result.directory, "backend.cjs")) as { activate?: unknown };
      assert.equal(typeof backendMod.activate, "function");
    } finally {
      fs.rmSync(tmpPluginsDir, { recursive: true, force: true });
    }
  });
});
