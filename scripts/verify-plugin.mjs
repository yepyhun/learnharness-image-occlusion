/**
 * Self-contained LearnHarness Plugin Contract & Hygiene Verifier.
 * Runs standalone locally and in GitHub Actions CI with zero LearnHarness repo dependency.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");
const FOLDER_ID = path.basename(ROOT);

const PLUGIN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ROOT_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const OP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const VALID_AGENTS = new Set(["prober", "teacher", "practice"]);
const DISALLOWED_ANTIGRAVITY_OPTS = ["reasoning", "temperature", "maxTokens", "thinkingBudgets"];

const failures = [];
function check(label, fn) {
	try {
		fn();
	} catch (err) {
		failures.push(`[${label}] ${err instanceof Error ? err.message : String(err)}`);
	}
}
async function checkAsync(label, fn) {
	try {
		await fn();
	} catch (err) {
		failures.push(`[${label}] ${err instanceof Error ? err.message : String(err)}`);
	}
}

function readJson(filePath) {
	assert.equal(fs.existsSync(filePath), true, `Missing required file: ${path.relative(ROOT, filePath)}`);
	return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function walkFiles(dir, opts = {}) {
	const results = [];
	if (!fs.existsSync(dir)) return results;
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		const stat = fs.lstatSync(current);
		if (stat.isSymbolicLink()) {
			if (opts.forbidSymlinks) {
				throw new Error(`Symlink forbidden: ${path.relative(ROOT, current)}`);
			}
			continue;
		}
		if (!stat.isDirectory()) continue;
		for (const name of fs.readdirSync(current)) {
			const full = path.join(current, name);
			const entryStat = fs.lstatSync(full);
			if (entryStat.isSymbolicLink()) {
				if (opts.forbidSymlinks) {
					throw new Error(`Symlink forbidden: ${path.relative(ROOT, full)}`);
				}
				continue;
			}
			if (entryStat.isDirectory()) {
				stack.push(full);
			} else if (entryStat.isFile()) {
				results.push(full);
			}
		}
	}
	return results.sort();
}

function stripJsComments(source) {
	let out = "";
	let i = 0;
	const n = source.length;
	while (i < n) {
		const ch = source[i];
		const next = source[i + 1];
		// Strings / templates — preserve contents so string literals stay intact
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			out += ch;
			i++;
			while (i < n) {
				const c = source[i];
				out += c;
				if (c === "\\" && i + 1 < n) {
					out += source[i + 1];
					i += 2;
					continue;
				}
				i++;
				if (c === quote) break;
			}
			continue;
		}
		// Line comment
		if (ch === "/" && next === "/") {
			while (i < n && source[i] !== "\n") i++;
			continue;
		}
		// Block comment
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
			i += 2;
			out += " ";
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

function extractBalancedCallArg(code, openParenIndex) {
	let depth = 0;
	let i = openParenIndex;
	const n = code.length;
	while (i < n) {
		const ch = code[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			i++;
			while (i < n) {
				if (code[i] === "\\") {
					i += 2;
					continue;
				}
				if (code[i] === quote) {
					i++;
					break;
				}
				i++;
			}
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return code.slice(openParenIndex + 1, i);
		}
		i++;
	}
	return code.slice(openParenIndex + 1);
}

function findDisallowedAntigravityOption(snippet) {
	for (const key of DISALLOWED_ANTIGRAVITY_OPTS) {
		const propRe = new RegExp(`(?:^|[{,\\s])${key}\\s*:`);
		if (propRe.test(snippet)) return key;
	}
	return null;
}

// 1. Manifest & package.json schema check
let pkg = null;
let manifest = null;
let distManifest = null;

check("manifest-schema", () => {
	pkg = readJson(path.join(ROOT, "package.json"));
	manifest = readJson(path.join(ROOT, "manifest.json"));
	distManifest = readJson(path.join(DIST, "manifest.json"));

	assert.equal(typeof pkg.version, "string", "package.json version must be a string");
	assert.deepEqual(pkg.dependencies ?? {}, {}, "package.json dependencies must be empty {}");
	for (const [depName, depSpec] of Object.entries(pkg.devDependencies ?? {})) {
		assert.equal(
			String(depSpec).includes("file:.sdk"),
			false,
			`devDependencies.${depName} must not reference untracked file:.sdk`,
		);
	}

	assert.deepEqual(distManifest, manifest, "dist/manifest.json must match root manifest.json");
	assert.equal(manifest.apiVersion, 1, `manifest.apiVersion must be 1, got ${manifest.apiVersion}`);
	assert.match(String(manifest.id ?? ""), PLUGIN_ID_RE, `Invalid manifest.id: ${manifest.id}`);
	assert.equal(manifest.id, FOLDER_ID, `manifest.id (${manifest.id}) must match folder name (${FOLDER_ID})`);
	assert.equal(typeof manifest.name === "string" && manifest.name.trim().length > 0, true, "manifest.name is required");
	assert.match(String(manifest.version ?? ""), SEMVER_RE, `Invalid manifest.version: ${manifest.version}`);
	assert.match(String(manifest.minAppVersion ?? ""), SEMVER_RE, `Invalid manifest.minAppVersion: ${manifest.minAppVersion}`);
	assert.equal(pkg.version, manifest.version, `package.json.version (${pkg.version}) !== manifest.json.version (${manifest.version})`);
	assert.equal(distManifest.version, manifest.version, `dist/manifest.json.version !== manifest.json.version`);

	if (manifest.description !== undefined) {
		assert.equal(typeof manifest.description, "string", "manifest.description must be a string");
	}
	if (manifest.author !== undefined) {
		assert.equal(typeof manifest.author, "string", "manifest.author must be a string");
	}
	if (manifest.icon !== undefined) {
		assert.equal(
			typeof manifest.icon === "string" && manifest.icon.length <= 64 && PLUGIN_ID_RE.test(manifest.icon),
			true,
			`Invalid manifest.icon: ${manifest.icon}`,
		);
	}

	for (const [field, ext] of [
		["main", ".js"],
		["backend", ".cjs"],
		["styles", ".css"],
	]) {
		if (manifest[field] !== undefined) {
			assert.equal(
				typeof manifest[field] === "string" && ROOT_FILE_RE.test(manifest[field]) && manifest[field].endsWith(ext),
				true,
				`manifest.${field} must be a root ${ext} filename`,
			);
		}
	}
	assert.equal(Boolean(manifest.main || manifest.backend), true, "Plugin must define main or backend");
	if (manifest.styles) {
		assert.equal(Boolean(manifest.main), true, "manifest.styles requires manifest.main");
	}
});

// 2. dist/ integrity check
check("dist-integrity", () => {
	assert.equal(fs.existsSync(DIST), true, "dist/ directory does not exist (run npm run build first)");
	assert.equal(fs.lstatSync(DIST).isSymbolicLink(), false, "dist/ must not be a symlink");
	assert.equal(fs.lstatSync(path.join(DIST, "data"), { throwIfNoEntry: false }), undefined, "dist/data must not exist");
	walkFiles(DIST, { forbidSymlinks: true });

	if (manifest) {
		for (const field of ["main", "backend", "styles"]) {
			const rel = manifest[field];
			if (!rel) continue;
			const full = path.join(DIST, rel);
			assert.equal(fs.existsSync(full), true, `Referenced dist/${rel} does not exist`);
			const st = fs.lstatSync(full);
			assert.equal(st.isSymbolicLink(), false, `dist/${rel} must not be a symlink`);
			assert.equal(st.isFile(), true, `dist/${rel} must be a regular file`);
			assert.ok(st.size > 0, `dist/${rel} must be non-empty`);
		}
	}
});

// 3. Backend smoke activation
const smokeSummary = { operations: 0, toolFactories: 0, toolsValidated: 0, instructions: 0 };

if (manifest?.backend) {
	await checkAsync("backend-smoke", async () => {
		const backendPath = path.join(DIST, manifest.backend);
		const req = createRequire(import.meta.url);
		delete req.cache[backendPath];
		const mod = req(backendPath);
		assert.equal(typeof mod?.activate, "function", `dist/${manifest.backend} must export activate()`);

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lh-verify-${FOLDER_ID}-`));
		const tmpData = path.join(tmpRoot, "data");
		const tmpLearning = path.join(tmpRoot, "learning");
		fs.mkdirSync(tmpData, { recursive: true });
		fs.mkdirSync(tmpLearning, { recursive: true });

		const asyncErrors = [];
		const onUncaught = (err) => asyncErrors.push(`uncaughtException: ${err instanceof Error ? err.stack || err.message : String(err)}`);
		const onUnhandled = (reason) => asyncErrors.push(`unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);

		const ac = new AbortController();
		const registeredOps = new Set();
		const registeredCleanups = [];
		const registeredToolContribs = [];
		const registeredInstructionContribs = [];

		const mockCtx = {
			manifest: structuredClone(manifest),
			directory: DIST,
			dataDirectory: tmpData,
			signal: ac.signal,
			cleanup(dispose) {
				assert.equal(typeof dispose, "function", "ctx.cleanup(dispose) expects a function");
				registeredCleanups.push(dispose);
			},
			handle(name, handler) {
				assert.equal(typeof name, "string", "ctx.handle operation name must be a string");
				assert.match(name, OP_ID_RE, `Invalid operation ID: ${name}`);
				assert.equal(registeredOps.has(name), false, `Duplicate operation ID: ${name}`);
				assert.equal(typeof handler, "function", `Handler for ${name} must be a function`);
				registeredOps.add(name);
				return () => {
					registeredOps.delete(name);
				};
			},
			registerTools(contrib) {
				assert.ok(contrib && typeof contrib === "object", "registerTools expects an object");
				assert.ok(Array.isArray(contrib.agents) && contrib.agents.length > 0, "registerTools.agents must be a non-empty array");
				for (const agent of contrib.agents) {
					assert.equal(VALID_AGENTS.has(agent), true, `Invalid agent kind in registerTools: ${agent}`);
				}
				assert.equal(typeof contrib.create, "function", "registerTools.create must be a function");
				registeredToolContribs.push(contrib);
				return () => {};
			},
			registerInstructions(contrib) {
				assert.ok(contrib && typeof contrib === "object", "registerInstructions expects an object");
				assert.ok(Array.isArray(contrib.agents) && contrib.agents.length > 0, "registerInstructions.agents must be a non-empty array");
				for (const agent of contrib.agents) {
					assert.equal(VALID_AGENTS.has(agent), true, `Invalid agent kind in registerInstructions: ${agent}`);
				}
				assert.equal(typeof contrib.text, "string", "registerInstructions.text must be a string");
				registeredInstructionContribs.push(contrib);
				return () => {};
			},
			registerQuestionType() {
				return () => {};
			},
			registerProblemType() {
				return () => {};
			},
			createBackgroundTool(_ctx, def) {
				return {
					name: def.name,
					label: def.label,
					description: def.description,
					parameters: def.parameters,
					execute: async () => ({ content: [], details: undefined }),
				};
			},
			learning: {
				directory: tmpLearning,
				listSessions: () => [],
				getSession: () => null,
				graph: () => ({
					nodes: [],
					propositions: [],
					edges: [],
					logicalEdges: [],
					impLinks: [],
					chains: [],
					sessions: {},
					fileSources: {},
					nodeSessions: {},
					clusters: [],
				}),
				readGraphFile: () => [],
			},
			inference: {
				catalog: async () => ({
					models: [],
					defaults: null,
					rolePins: {
						researcher: null,
						demoBuilder: null,
						visualMaker: null,
						extractor: null,
						auditor: null,
						sideQuestion: null,
					},
					slots: { strong: null, cheap: null, vision: null },
					providers: [],
				}),
				complete: async () => ({
					role: "assistant",
					content: [],
					api: "mock",
					provider: "mock",
					model: "mock",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				}),
				async *stream() {},
			},
			agents: {
				register: () => () => {},
				create: () => ({}),
				list: () => [],
				get: () => ({}),
				send: async () => ({}),
				answer: async () => ({}),
				run: async () => ({}),
				abort: () => {},
				subscribe: () => () => {},
				dispose: async () => {},
			},
			workers: {
				register: () => () => {},
				start: async () => ({}),
				list: () => [],
				get: () => ({}),
				cancel: () => {},
				subscribe: () => () => {},
				dispose: async () => {},
			},
			events: {
				on: () => () => {},
				emit(topic) {
					assert.equal(typeof topic === "string" && topic.trim().length > 0, true, `Invalid event topic: ${String(topic)}`);
				},
			},
		};

		try {
			const returnedCleanup = await mod.activate(mockCtx);
			smokeSummary.operations = registeredOps.size;
			smokeSummary.toolFactories = registeredToolContribs.length;
			smokeSummary.instructions = registeredInstructionContribs.length;

			for (const contrib of registeredToolContribs) {
				for (const agent of contrib.agents) {
					const tools = contrib.create({ chatId: "verify-smoke-chat", agent });
					assert.ok(Array.isArray(tools), `registerTools.create({ agent: ${agent} }) must return an array`);
					for (const tool of tools) {
						assert.ok(tool && typeof tool === "object", "Registered tool must be an object");
						assert.match(String(tool.name ?? ""), TOOL_NAME_RE, `Invalid tool name: ${tool.name}`);
						assert.equal(typeof tool.description === "string" && tool.description.trim().length > 0, true, `Tool ${tool.name} needs a description`);
						assert.ok(tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters), `Tool ${tool.name} parameters must be a JSON Schema object`);
						assert.equal(Object.getOwnPropertySymbols(tool.parameters).length, 0, `Tool ${tool.name} parameters must be plain JSON Schema (0 symbols)`);
						assert.equal(typeof tool.execute, "function", `Tool ${tool.name} must define execute()`);
						smokeSummary.toolsValidated++;
					}
				}
			}

			ac.abort();
			if (typeof returnedCleanup === "function") {
				await returnedCleanup();
			}
			for (const fn of registeredCleanups) {
				await fn();
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
			assert.deepEqual(asyncErrors, [], `Uncaught async errors during backend smoke: ${asyncErrors.join("; ")}`);
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
}

// 4. Frontend ESM check
if (manifest?.main) {
	check("frontend-esm", () => {
		const mainPath = path.join(DIST, manifest.main);
		const syntax = spawnSync(process.execPath, ["--check", mainPath], { encoding: "utf8" });
		assert.equal(syntax.status, 0, `dist/${manifest.main} failed ESM syntax check:\n${syntax.stderr || syntax.stdout}`);

		const code = fs.readFileSync(mainPath, "utf8");
		const stripped = stripJsComments(code);
		const hasActivateExport =
			/\bexport\s+(?:async\s+)?function\s+activate\b/.test(stripped) ||
			/\bexport\s+(?:const|let|var)\s+activate\b/.test(stripped) ||
			/\bexport\s*\{[^}]*\b(?:[A-Za-z_$][\w$]*\s+as\s+)?activate\b[^}]*\}/.test(stripped);
		assert.equal(hasActivateExport, true, `dist/${manifest.main} must export activate`);

		const nodeImportRe = /(?:from\s*["']node:|import\s*\(\s*["']node:|require\s*\(\s*["']node:)/;
		assert.equal(nodeImportRe.test(stripped), false, `dist/${manifest.main} must not import any node:* builtin`);
	});
}

// 5. Security & hygiene static scan on src/ and dist/
check("security-hygiene", () => {
	// Construct personal path patterns dynamically so this verifier never embeds literal personal paths.
	const homeUserPath = "/" + String.fromCharCode(104, 111, 109, 101) + "/" + String.fromCharCode(116, 111, 109, 105) + "/";
	const winUsersPrefix = String.fromCharCode(67, 58, 92, 85, 115, 101, 114, 115, 92);
	const winUsersEscaped = String.fromCharCode(67, 58, 92, 92, 85, 115, 101, 114, 115, 92, 92);

	const forbiddenPatterns = [
		{ label: "innerHTML", re: /\binnerHTML\b/ },
		{ label: "outerHTML", re: /\bouterHTML\b/ },
		{ label: "insertAdjacentHTML", re: /\binsertAdjacentHTML\b/ },
		{ label: "eval(", re: /\beval\s*\(/ },
		{ label: "new Function", re: /\bnew\s+Function\b/ },
		{ label: "child_process", re: /\bchild_process\b/ },
		{ label: "node:vm", re: /\bnode:vm\b/ },
	];

	const srcFiles = walkFiles(SRC).filter((f) => /\.(?:ts|js|mjs|cjs)$/.test(f) && !f.endsWith(".d.ts"));
	const distFiles = walkFiles(DIST).filter((f) => /\.(?:js|mjs|cjs|css|json)$/.test(f));

	for (const file of [...srcFiles, ...distFiles]) {
		const raw = fs.readFileSync(file, "utf8");
		const rel = path.relative(ROOT, file);
		if (raw.includes(homeUserPath) || raw.includes(winUsersPrefix) || raw.includes(winUsersEscaped)) {
			throw new Error(`Personal path leak detected in ${rel}`);
		}
		if (/\.(?:ts|js|mjs|cjs)$/.test(file)) {
			const stripped = stripJsComments(raw);
			for (const rule of forbiddenPatterns) {
				if (rule.re.test(stripped)) {
					throw new Error(`Forbidden security sink (${rule.label}) detected in ${rel}`);
				}
			}
		}
	}
});

// 6. Antigravity inference safety check
check("antigravity-inference-safety", () => {
	const srcFiles = walkFiles(SRC).filter((f) => /\.(?:ts|js|mjs)$/.test(f) && !f.endsWith(".d.ts"));
	for (const file of srcFiles) {
		const raw = fs.readFileSync(file, "utf8");
		const stripped = stripJsComments(raw);
		if (!/\bmanagedComplete\b/.test(stripped) && !/\.inference\b/.test(stripped)) continue;
		const rel = path.relative(ROOT, file);

		// Inspect every managedComplete(...) call site
		const callRe = /\bmanagedComplete\s*!?\s*\(/g;
		let match;
		while ((match = callRe.exec(stripped)) !== null) {
			const openIdx = stripped.indexOf("(", match.index);
			const argExpr = extractBalancedCallArg(stripped, openIdx);
			const badInline = findDisallowedAntigravityOption(argExpr);
			if (badInline) {
				throw new Error(`Disallowed Antigravity option "${badInline}" passed directly to managedComplete() in ${rel}`);
			}

			// If a local variable is passed (e.g., managedComplete(managedRequest) or managedComplete(request)),
			// inspect the preceding context where its options are constructed for Antigravity.
			const varName = argExpr.trim();
			if (/^[A-Za-z_$][\w$]*$/.test(varName)) {
				const lookbackStart = Math.max(0, match.index - 1800);
				const lookback = stripped.slice(lookbackStart, match.index);

				// Check direct variable assignment: const <varName> = { ... options: { ... } }
				const assignRe = new RegExp(`(?:const|let)\\s+${varName}\\b[^=]*=([\\s\\S]{0,900})`, "g");
				let assignMatch;
				let lastAssign = null;
				while ((assignMatch = assignRe.exec(lookback)) !== null) {
					lastAssign = assignMatch[1];
				}
				if (lastAssign) {
					// If options uses a ternary `isAntigravity ? <thenBranch> : <elseBranch>`, check ONLY the thenBranch.
					const ternaryMatch = /(?:isAntigravity|provider\s*===\s*(?:["']antigravity["']|ANTIGRAVITY_PROVIDER))\s*\?\s*(\{[^}]*\})\s*:/m.exec(lookback);
					if (ternaryMatch) {
						const badBranch = findDisallowedAntigravityOption(ternaryMatch[1]);
						if (badBranch) {
							throw new Error(`Disallowed Antigravity option "${badBranch}" in Antigravity branch before managedComplete(${varName}) in ${rel}`);
						}
					} else {
						const optionsMatch = /\boptions\s*:\s*(\{[^}]*\})/.exec(lastAssign);
						if (optionsMatch) {
							const badOpt = findDisallowedAntigravityOption(optionsMatch[1]);
							if (badOpt) {
								throw new Error(`Disallowed Antigravity option "${badOpt}" in ${varName}.options passed to managedComplete() in ${rel}`);
							}
						}
					}
				}
			}
		}
	}
});

if (failures.length > 0) {
	console.error(`[verify-plugin:${FOLDER_ID}] FAILED (${failures.length} issue${failures.length === 1 ? "" : "s"}):`);
	for (const msg of failures) {
		console.error(`  - ${msg}`);
	}
	process.exit(1);
}

console.log(
	`[verify-plugin:${FOLDER_ID}] PASS (v${manifest.version}; ops=${smokeSummary.operations}, toolFactories=${smokeSummary.toolFactories}, toolsValidated=${smokeSummary.toolsValidated}, instructions=${smokeSummary.instructions})`,
);
