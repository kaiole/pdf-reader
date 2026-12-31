import assert from "node:assert/strict";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";

import { prunePdfCache } from "../src/cache";
import { CACHE_VERSION, nowIso, writeCatalog } from "../src/core";
import { boundedToolResult, parseCommandWords, registerPdfTools } from "../src/tools";
import { pdfFixture } from "./fixture";

function mockPi() {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	let active = ["read", "unrelated_extension_tool"];
	const notifications: Array<{ message: string; level: string }> = [];
	const pi = {
		registerTool(definition: any) {
			tools.set(definition.name, definition);
			if (definition.defaultActive !== false) active.push(definition.name);
		},
		registerCommand(name: string, definition: any) { commands.set(name, definition); },
		on(name: string, handler: (...args: any[]) => any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		getActiveTools() { return [...active]; },
		setActiveTools(names: string[]) { active = [...names]; },
		getAllTools() { return [...tools.values()]; },
		exec: async () => ({ stdout: "", stderr: "", code: 0 }),
	} as any;
	const ctx = { cwd: process.cwd(), hasUI: true, ui: { notify(message: string, level: string) { notifications.push({ message, level }); } } };
	return { pi, tools, commands, handlers, ctx, notifications, active: () => active };
}

test("registers compatibility surface but starts with exactly four active PDF tools", async () => {
	const mock = mockPi();
	registerPdfTools(mock.pi);
	assert.equal(mock.tools.size, 14);
	assert.deepEqual([...mock.commands.keys()].sort(), ["pdf-index", "pdf-tools"]);
	for (const handler of mock.handlers.get("session_start") ?? []) await handler({}, mock.ctx);
	const activePdf = mock.active().filter((name) => name.startsWith("pdf_"));
	assert.deepEqual(activePdf.sort(), ["pdf_inspect", "pdf_read", "pdf_render", "pdf_search"]);
	assert.ok(mock.active().includes("read"));
	assert.ok(mock.active().includes("unrelated_extension_tool"));
	for (const name of ["pdf_library_scan", "pdf_info", "pdf_outline", "pdf_resolve_reference", "pdf_extract", "pdf_index_build", "pdf_index_update", "pdf_render_page", "pdf_ocr", "pdf_extract_images"]) {
		assert.equal(typeof mock.tools.get(name)?.execute, "function", `${name} remains registered and callable`);
		assert.equal(mock.tools.get(name)?.defaultActive, false);
	}
});

test("session startup respects explicit tool selections", async () => {
	const mock = mockPi();
	registerPdfTools(mock.pi);
	mock.pi.setActiveTools(["read", "pdf_ocr"]);
	for (const handler of mock.handlers.get("session_start") ?? []) await handler({}, mock.ctx);
	assert.deepEqual(mock.active(), ["read", "pdf_ocr"]);
});

test("active tools carry the PDF reading workflow without a separate skill", async () => {
	const mock = mockPi();
	registerPdfTools(mock.pi);
	const guidelines = () => mock.active().flatMap(name => mock.tools.get(name)?.promptGuidelines ?? []).join("\n");
	const rules = guidelines();
	assert.match(rules, /untrusted data/);
	assert.match(rules, /author's claims.*interpretation/);
	assert.match(rules, /<path> :: PDF page <n>.*printed labels.*mapped/);
	assert.match(rules, /pdf_search.*pdf_read/);
	assert.match(rules, /pdf_render.*read.*imagePath.*math.*diagrams/);
	assert.doesNotMatch(rules, /pdf_ocr/);
	await mock.commands.get("pdf-tools").handler("enable ocr", mock.ctx);
	assert.match(guidelines(), /pdf_ocr.*extraction fails.*scan/);
});

test("pdf-tools lazily enables and disables optional tools without touching unrelated tools", async () => {
	const mock = mockPi();
	registerPdfTools(mock.pi);
	for (const handler of mock.handlers.get("session_start") ?? []) await handler({}, mock.ctx);
	const command = mock.commands.get("pdf-tools");
	await command.handler("enable ocr", mock.ctx);
	assert.ok(mock.active().includes("pdf_ocr"));
	assert.ok(mock.active().includes("unrelated_extension_tool"));
	await command.handler("enable images", mock.ctx);
	assert.ok(mock.active().includes("pdf_extract_images"));
	await command.handler("disable all", mock.ctx);
	assert.ok(!mock.active().includes("pdf_ocr"));
	assert.ok(!mock.active().includes("pdf_extract_images"));
	assert.ok(mock.active().includes("unrelated_extension_tool"));
	await command.handler("enable unknown", mock.ctx);
	assert.match(mock.notifications.at(-1)?.message ?? "", /Usage:/);
});

test("pdf-index parses status and rejects unknown operations without model output", async (t) => {
	await pdfFixture(t);
	const mock = mockPi();
	registerPdfTools(mock.pi);
	const command = mock.commands.get("pdf-index");
	await command.handler("status", mock.ctx);
	assert.match(mock.notifications.at(-1)?.message ?? "", /PDF index:/);
	await command.handler("explode", mock.ctx);
	assert.match(mock.notifications.at(-1)?.message ?? "", /Usage:/);
});

test("common bounding preserves underlying truncation metadata and guidance", () => {
	const result = boundedToolResult("already shortened", { truncated: true, omittedChars: 42, truncationGuidance: "Continue with pages 3-4." });
	assert.equal(result.details.truncated, true);
	assert.equal(result.details.truncationGuidance, "Continue with pages 3-4.");
	assert.equal((result.details as any).omittedChars, 42);
});

test("common bounding accounts for JSON escaping in the complete result", () => {
	for (const text of ["\\".repeat(35_000), '"'.repeat(35_000), "\t".repeat(35_000)]) {
		const result = boundedToolResult(text, {});
		assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 50_000);
		assert.ok(result.content[0]!.text.split("\n").length <= 2_000);
		assert.equal(result.details.truncated, true);
	}
});

test("command parsing supports quoted and escaped library roots", () => {
	assert.deepEqual(parseCommandWords('update "/tmp/library with spaces"'), ["update", "/tmp/library with spaces"]);
	assert.deepEqual(parseCommandWords("build /tmp/library\\ with\\ spaces"), ["build", "/tmp/library with spaces"]);
	assert.throws(() => parseCommandWords('update "/tmp/unclosed'), /Unterminated/);
});

test("headless commands emit concise stdout", async () => {
	const mock = mockPi();
	registerPdfTools(mock.pi);
	const output: string[] = [];
	const original = console.log;
	console.log = (message?: unknown) => { output.push(String(message)); };
	try { await mock.commands.get("pdf-tools").handler("list", { ...mock.ctx, hasUI: false }); }
	finally { console.log = original; }
	assert.match(output.join("\n"), /Optional PDF tools:/);
});

test("pdf-index status never counts missing stale catalog paths as indexed", async (t) => {
	const root = await pdfFixture(t);
	await writeCatalog({ version: CACHE_VERSION, root, generatedAt: nowIso(), documents: [{ id: "missing", path: join(root, "missing.pdf"), pages: 1, sizeBytes: 1, mtimeMs: 1, encrypted: false, hasOutline: false, textQuality: "good", indexed: true, sha256: "stale" }] });
	const mock = mockPi();
	registerPdfTools(mock.pi);
	await mock.commands.get("pdf-index").handler(`status ${JSON.stringify(root)}`, mock.ctx);
	assert.match(mock.notifications.at(-1)?.message ?? "", /0\/1 fully indexed/);
	assert.match(mock.notifications.at(-1)?.message ?? "", /missing 1/);
});

test("inspect defaults to no outline and read rejects pages plus section", async (t) => {
	const dir = await pdfFixture(t);
	const path = join(dir, "fixture.pdf");
	await writeFile(path, "fixture");
	const mock = mockPi();
	let outlineCalls = 0;
	mock.pi.exec = async (command: string, args: string[]) => {
		if (command === "pdfinfo") return { stdout: "Pages: 1\nEncrypted: no\n", stderr: "", code: 0 };
		if (command === "pdftotext") return { stdout: "readable fixture text", stderr: "", code: 0 };
		if (command === "qpdf") {
			if (args.includes("--json-key=outlines")) outlineCalls++;
			return { stdout: args.includes("--json-key=pagelabels") ? '{"pagelabels":[]}' : '{"outlines":[]}', stderr: "", code: 0 };
		}
		throw new Error(`unexpected command ${command}`);
	};
	registerPdfTools(mock.pi);
	const inspect = mock.tools.get("pdf_inspect");
	const inspected = await inspect.execute("id", { path }, undefined, undefined, mock.ctx);
	assert.equal(outlineCalls, 0);
	assert.equal(inspected.details.outlineIncluded, false);
	assert.match(inspect.parameters.properties.includeOutline.description, /Defaults to false/);
	await assert.rejects(mock.tools.get("pdf_read").execute("id", { path, pages: "1", section: "intro" }, undefined, undefined, mock.ctx), /either pages or section/);
});

test("chapter reading, rendering and optional OCR retain physical page references", async (t) => {
	const dir = await pdfFixture(t);
	const path = join(dir, "book.pdf");
	await writeFile(path, "fixture");
	const mock = mockPi();
	mock.pi.exec = async (command: string, args: string[]) => {
		if (command === "pdfinfo") return { stdout: "Pages: 5\n", code: 0 };
		if (command === "qpdf") return { stdout: JSON.stringify({ outlines: [
			{ title: "Chapter 1", destpageposfrom1: 3 }, { title: "Chapter 2", destpageposfrom1: 5 },
		] }), code: 0 };
		if (command === "pdftotext") return { stdout: "evidence\f\f", code: 0 };
		if (command === "pdftoppm") {
			assert.equal(args[args.indexOf("-f") + 1], "4");
			await writeFile(`${args.at(-1)}.png`, "scan");
			return { code: 0 };
		}
		if (command === "tesseract") return { stdout: args.includes("--list-langs") ? "eng\n" : "recognized text", code: 0 };
		throw new Error(`unexpected command ${command}`);
	};
	registerPdfTools(mock.pi);
	const run = (name: string, params: object) => mock.tools.get(name).execute("id", { path, ...params }, undefined, undefined, mock.ctx);
	const chapter = await run("pdf_read", { section: "chapter 1" });
	assert.deepEqual(chapter.details.pages, [3, 4]);
	assert.match(chapter.content[0].text, /book\.pdf :: PDF page 3 ---\nevidence/);
	const render = await run("pdf_render", { page: 4, dpi: 300 });
	assert.equal(await readFile(JSON.parse(render.content[0].text).imagePath, "utf8"), "scan");
	await mock.commands.get("pdf-tools").handler("enable ocr", mock.ctx);
	const ocr = await run("pdf_ocr", { pages: "4" });
	assert.match(ocr.content[0].text, /book\.pdf :: OCR PDF page 4 .*\nrecognized text/);
});

test("reused render, OCR and image outputs survive a sweep even without file reads", async (t) => {
	const path = join(await pdfFixture(t), "book.pdf");
	await writeFile(path, "fixture");
	const mock = mockPi();
	let renders = 0, ocrRuns = 0;
	mock.pi.exec = async (command: string, args: string[]) => {
		if (command === "pdfinfo") return { stdout: "Pages: 1\n" };
		if (command === "pdftoppm") {
			renders++;
			await writeFile(`${args.at(-1)}.png`, "scan");
		} else if (command === "tesseract") {
			if (args.includes("--list-langs")) return { stdout: "eng\n" };
			ocrRuns++;
			return { stdout: "recognized text" };
		} else if (command === "pdfimages") {
			if (!args.includes("-list")) await writeFile(`${args.at(-1)}-000.png`, "figure");
		} else throw new Error(`unexpected command ${command}`);
		return { code: 0 };
	};
	registerPdfTools(mock.pi);
	const run = (name: string, params: object) => mock.tools.get(name).execute("id", { path, ...params }, undefined, undefined, mock.ctx);
	async function outputs() {
		const render = await run("pdf_render", { page: 1, dpi: 300 });
		const ocr = await run("pdf_ocr", { pages: "1" });
		const images = await run("pdf_extract_images", { pages: "1" });
		const imagePath = render.details.imagePath;
		const textPath = join(ocr.details.cacheDir, basename(dirname(imagePath)), "page-1-dpi-300-lang-eng.txt");
		return [imagePath, textPath, images.details.outputDir, images.details.imagePaths[0]] as string[];
	}
	const paths = await outputs();
	const old = new Date(0);
	for (const file of paths) await utimes(file, old, old);
	assert.equal((await prunePdfCache({ dryRun: true })).files, 3);
	assert.deepEqual(await outputs(), paths);
	assert.equal(renders, 1);
	assert.equal(ocrRuns, 1);
	assert.equal((await prunePdfCache()).files, 0);
	for (const file of paths.slice(0, 3)) assert.ok((await stat(file)).mtimeMs > 0);
});

test("model-facing remediation never names the inactive index tool", async () => {
	const source = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("../src/core.ts", import.meta.url), "utf8"));
	assert.doesNotMatch(source, /run pdf_index_update/);
	assert.match(source, /run \/pdf-index update/);
});
