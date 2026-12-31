import assert from "node:assert/strict";
import { link, lstat, mkdir, readdir, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import { cacheRoot, markCacheUsed, prunePdfCache } from "../src/cache";
import { cacheOutline, loadCachedOutline, outlineCachePath, readCachedPages } from "../src/core";
import { pdfFixture } from "./fixture";

const id = "0123456789abcdef";
const fingerprint = "c".repeat(64);
const old = new Date(Date.now() - 61 * 86_400_000);
const render = "page-3-dpi-180.png";
const image = "pages-1-2-000.png";

async function artifact(path: string, content = "old") {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
	await utimes(path, old, old);
}

async function missing(path: string) {
	await assert.rejects(lstat(path), { code: "ENOENT" });
}

test("only idle, recognized artifacts expire; preview doesn't delete or claim a sweep", async (t) => {
	const library = await pdfFixture(t);
	const root = cacheRoot();
	const renders = join(root, "renders", id, fingerprint);
	const images = join(root, "images", id, id);
	const expired = [
		join(renders, render), join(root, "ocr", id, fingerprint, "page-4-dpi-300-lang-eng+deu.txt"),
		join(root, "outlines", `${id}.json`), join(images, image), join(images, "pages-1-2-001.png"),
		join(root, "renders", id, "page-1-dpi-180-01.png"), join(root, "ocr", id, "page-2-dpi-300-lang-eng.txt"),
	];
	const keep = [
		join(library, "book.pdf"), join(root, "catalog.json"), join(root, "search-index.sqlite3"),
		join(root, "search-index.sqlite3-wal"), join(root, "search-index.sqlite3-shm"), join(root, "custom", render),
		join(root, "renders", "other", fingerprint, render), join(root, "renders", id, "other", render),
		join(renders, "figure.png"), join(renders, ".render-abcdef", render), join(root, "outlines", "my-notes.json"),
		join(root, "images", id, `.tmp-${id}-test`, image), join(renders, "page-1-dpi-180.png"), join(renders, "page-2-dpi-180.png"),
	];
	for (const path of [...expired, ...keep]) await artifact(path);
	await utimes(images, old, old);
	await utimes(keep.at(-2)!, new Date(), old);
	await utimes(keep.at(-1)!, old, new Date());
	const preview = await prunePdfCache({ dryRun: true });
	assert.deepEqual(preview, { root, days: 60, files: expired.length, bytes: 3 * expired.length });
	for (const path of expired) assert.ok((await lstat(path)).isFile());
	assert.deepEqual(await prunePdfCache({ automatic: true }), preview);
	for (const path of expired) await missing(path);
	for (const path of keep) assert.ok((await lstat(path)).isFile());
	await missing(images);
	await missing(join(root, "ocr", id));
	assert.deepEqual((await readdir(join(root, "images", id))).filter(n => n.startsWith(".expired-")), []);
});

test("keep published pages and ambiguous manifests, never follow their contents", async (t) => {
	const library = await pdfFixture(t);
	const pages = join(cacheRoot(), "pages");
	const current = `${id}.${fingerprint}.1700000000001.jsonl`;
	const previous = join(pages, `${id}.${fingerprint}.1700000000000.jsonl`);
	const orphan = join(pages, `${"d".repeat(16)}.${fingerprint}.1700000000000.jsonl`);
	const malformed = "b".repeat(16);
	const outside = join(library, "keep.jsonl");
	const keep = [join(pages, current), join(pages, `${id}.notes.jsonl`), join(pages, `${current}.tmp-123`),
		join(pages, `${malformed}.${fingerprint}.1700000000000.jsonl`), outside];
	for (const path of [...keep, previous, orphan]) await artifact(path);
	const manifest = join(pages, `${id}.meta.json`);
	await artifact(join(pages, `${malformed}.meta.json`), JSON.stringify({ dataFile: "../../../library/keep.jsonl" }));
	const reused = `${id}.${fingerprint}.1600000000000.jsonl`;
	keep.push(join(pages, reused));
	await artifact(join(pages, reused), '{"page":1,"text":"retained"}\n');
	await artifact(manifest, JSON.stringify({ version: 2, dataFile: reused }));
	assert.equal((await readCachedPages(id))?.[0]?.text, "retained");
	await artifact(manifest, JSON.stringify({ version: 2, dataFile: current }));
	assert.equal((await prunePdfCache()).files, 2);
	await missing(previous);
	await missing(orphan);
	for (const path of [...keep, manifest]) assert.ok((await lstat(path)).isFile());
});

test("a later sweep finishes interrupted image expiry and removes old empty directories", async (t) => {
	await pdfFixture(t);
	const retired = join(cacheRoot(), "images", id, ".expired-5a425161-4a9b-47da-96c2-dff93099d331");
	const empty = join(cacheRoot(), "renders", id);
	await mkdir(empty, { recursive: true });
	await artifact(join(retired, image));
	for (const dir of [empty, retired]) await utimes(dir, old, old);
	assert.equal((await prunePdfCache({ dryRun: true })).files, 1);
	assert.ok((await lstat(empty)).isDirectory());
	assert.equal((await prunePdfCache()).files, 1);
	await missing(empty);
	await missing(retired);
});

test("image sets stay intact when a member is recent or unrecognized", async (t) => {
	await pdfFixture(t);
	for (const [identity, extra] of [[id, "notes.png"], ["d".repeat(16), "pages-1-2-001.png"]]) {
		const dir = join(cacheRoot(), "images", id, identity);
		await artifact(join(dir, image));
		await artifact(join(dir, extra));
		if (identity !== id) await utimes(join(dir, extra), new Date(), old);
		await utimes(dir, old, old);
	}
	assert.equal((await prunePdfCache()).files, 0);
});

test("skip symlinked roots, subtrees, leaves and multiply linked files", async (t) => {
	const library = await pdfFixture(t);
	const root = cacheRoot();
	const outside = join(library, "renders", id, fingerprint, render);
	await artifact(outside);
	await mkdir(dirname(root));
	await symlink(library, root);
	assert.equal((await prunePdfCache({ automatic: true })).files, 0);
	assert.deepEqual(await readdir(library), ["renders"]);
	process.env.XDG_CACHE_HOME = join(dirname(root), "other");
	const doc = join(cacheRoot(), "renders", id);
	await mkdir(doc, { recursive: true });
	await symlink(dirname(outside), join(doc, fingerprint));
	const dir = join(doc, "e".repeat(64));
	await mkdir(dir);
	await symlink(outside, join(dir, render));
	const hardLink = join(library, "linked.png");
	await artifact(hardLink);
	await link(hardLink, join(dir, "page-4-dpi-180.png"));
	await markCacheUsed(join(doc, fingerprint, render));
	assert.equal((await prunePdfCache()).files, 0);
	assert.ok((await lstat(join(dir, render))).isSymbolicLink());
	assert.ok((await lstat(outside)).mtimeMs <= old.getTime());
	assert.equal((await lstat(hardLink)).nlink, 2);
});

test("zero disables, malformed values fall back to 60, and automatic runs share a daily claim", async (t) => {
	await pdfFixture(t);
	const path = outlineCachePath(id);
	await artifact(path);
	const weekAgo = new Date(Date.now() - 7 * 86_400_000);
	await utimes(path, weekAgo, weekAgo);
	process.env.PI_PDF_CACHE_DAYS = "0";
	assert.equal((await prunePdfCache({ automatic: true })).days, 0);
	for (const invalid of ["-1", "2.5", "2days", ""]) {
		process.env.PI_PDF_CACHE_DAYS = invalid;
		assert.equal((await prunePdfCache()).days, 60);
	}
	process.env.PI_PDF_CACHE_DAYS = "3";
	assert.equal((await prunePdfCache({ automatic: true })).files, 1);
	await artifact(path);
	assert.equal((await prunePdfCache({ automatic: true })).files, 0);
	await utimes(join(cacheRoot(), ".artifact-sweep"), old, old);
	assert.equal((await prunePdfCache({ automatic: true })).files, 1);
	await artifact(path);
	assert.equal((await prunePdfCache()).files, 1);
});

test("successful outline reuse refreshes idle time without relying on filesystem atime", async (t) => {
	await pdfFixture(t);
	await cacheOutline(id, fingerprint, []);
	await utimes(outlineCachePath(id), old, old);
	assert.deepEqual(await loadCachedOutline(id, fingerprint), []);
	assert.ok((await lstat(outlineCachePath(id))).mtimeMs > old.getTime());
	assert.equal((await prunePdfCache()).files, 0);
});
