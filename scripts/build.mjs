import fs from "node:fs";
import path from "node:path";
import esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");

function assertNoSymlinks(dir) {
  if (!fs.existsSync(dir)) return;
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) throw new Error(`Refusing symlink: ${dir}`);
  if (!stat.isDirectory()) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const entryStat = fs.lstatSync(full);
    if (entryStat.isSymbolicLink()) throw new Error(`Refusing symlink: ${full}`);
    if (entryStat.isDirectory()) assertNoSymlinks(full);
  }
}

function assertZeroRuntimeDeps() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.length > 0) {
    throw new Error(`Expected 0 runtime dependencies, found: ${deps.join(", ")}`);
  }
}

function assertMetafileZeroExternalDeps(metafile, label) {
  for (const inputPath of Object.keys(metafile.inputs ?? {})) {
    const normalized = inputPath.replace(/\\/g, "/");
    if (normalized.includes("node_modules/")) {
      throw new Error(`[${label}] Unexpected bundled node_modules dependency: ${inputPath}`);
    }
  }
}

async function main() {
  assertZeroRuntimeDeps();
  assertNoSymlinks(SRC);

  if (fs.lstatSync(path.join(DIST, "data"), { throwIfNoEntry: false })) {
    throw new Error(`Refusing to touch dist/data: ${path.join(DIST, "data")}`);
  }
  assertNoSymlinks(DIST);

  if (fs.existsSync(DIST)) {
    for (const name of fs.readdirSync(DIST)) {
      if (name === "data") throw new Error("Refusing dist/data");
      fs.rmSync(path.join(DIST, name), { recursive: true, force: true });
    }
  } else {
    fs.mkdirSync(DIST, { recursive: true });
  }

  const frontendResult = await esbuild.build({
    entryPoints: [path.join(SRC, "main.ts")],
    outfile: path.join(DIST, "main.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    metafile: true,
    minify: false,
    logLevel: "silent",
  });
  assertMetafileZeroExternalDeps(frontendResult.metafile, "main.js");

  const backendResult = await esbuild.build({
    entryPoints: [path.join(SRC, "backend.ts")],
    outfile: path.join(DIST, "backend.cjs"),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    metafile: true,
    minify: false,
    logLevel: "silent",
  });
  assertMetafileZeroExternalDeps(backendResult.metafile, "backend.cjs");

  const staticFiles = [
    [path.join(ROOT, "manifest.json"), path.join(DIST, "manifest.json")],
    [path.join(ROOT, "LICENSE"), path.join(DIST, "LICENSE")],
    [path.join(ROOT, "FSRS-LICENSE.txt"), path.join(DIST, "FSRS-LICENSE.txt")],
    [path.join(ROOT, "README.md"), path.join(DIST, "README.md")],
    [path.join(SRC, "styles.css"), path.join(DIST, "styles.css")],
  ];

  for (const [srcFile, dstFile] of staticFiles) {
    const stat = fs.lstatSync(srcFile);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Invalid static build input: ${srcFile}`);
    }
    fs.copyFileSync(srcFile, dstFile);
  }

  assertNoSymlinks(DIST);
  if (fs.lstatSync(path.join(DIST, "data"), { throwIfNoEntry: false })) {
    throw new Error("Unexpected dist/data after build");
  }

  console.log("[image-occlusion] build complete:", DIST);
}

main().catch((err) => {
  console.error("[image-occlusion] build failed:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
