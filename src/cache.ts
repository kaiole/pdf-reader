import { randomUUID } from "node:crypto";
import { lstat, lutimes, mkdir, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const DAY = 86_400_000;
const ID = /^[a-f0-9]{16}$/;
const GENERATION = /^([a-f0-9]{16})\.[a-f0-9]{64}\.\d+\.jsonl$/;
const IMAGE = /^pages-[1-9]\d*-[1-9]\d*-\d+\.(?:png|jpg|jpeg|jp2|ppm|pbm|pgm)$/;
const RENDER = /^page-[1-9]\d*-dpi-\d+\.png$/;
const OCR = /^page-[1-9]\d*-dpi-\d+-lang-[a-zA-Z0-9_+-]+\.txt$/;
const LEGACY = { images: IMAGE, ocr: OCR, renders: /^page-[1-9]\d*-dpi-\d+-\d+\.png$/ };

export function pageArtifactId(name: string): string | undefined {
	return (GENERATION.exec(name) ?? /^([a-f0-9]{16})\.jsonl$/.exec(name))?.[1];
}

export function cacheRoot(): string {
	const cache = process.env.XDG_CACHE_HOME || join(process.env.HOME || homedir(), ".cache");
	return join(cache, "pi-pdf");
}

function retentionDays(): number {
	const value = process.env.PI_PDF_CACHE_DAYS?.trim() ?? "";
	return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 60;
}

async function owned(path: string) {
	const info = await lstat(path).catch(() => undefined);
	if (!info || (process.getuid && info.uid !== process.getuid())) return;
	if (info.isDirectory() || (info.isFile() && info.nlink === 1)) return info;
}

// Validate parents top-down. In particular, don't traverse a symlinked XDG or pi-pdf.
async function realDirectory(path: string): Promise<boolean> {
	if (!isAbsolute(path)) return false;
	if (dirname(path) === path) return true;
	return await realDirectory(dirname(path)) && await lstat(path).then((s) => s.isDirectory(), () => false);
}

// Cache hits must count even on noatime mounts, and returning a path isn't a file read.
export async function markCacheUsed(path: string): Promise<void> {
	if (!retentionDays() || path !== resolve(path) || !path.startsWith(`${cacheRoot()}/`)) return;
	if (!(await realDirectory(dirname(path))) || !(await owned(path))) return;
	const now = new Date();
	await lutimes(path, now, now).catch(() => undefined);
}

async function claimDailySweep(root: string): Promise<boolean> {
	const stamp = join(root, ".artifact-sweep");
	const previous = await owned(stamp);
	try {
		if (previous) {
			if (!previous.isDirectory() || previous.mtimeMs > Date.now() - DAY) return false;
			await rmdir(stamp);
		}
		await mkdir(stamp, { mode: 0o700 });
		return true;
	} catch {
		return false; // Another process won, or the cache isn't writable.
	}
}

// Preserve the existing two-generation cap independently of the daily sweep.
// Only remove known page files; a common prefix isn't proof of ownership.
export async function trimPageGenerations(id: string, current: string, previous?: string): Promise<void> {
	const pages = join(cacheRoot(), "pages");
	if (!(await realDirectory(pages))) return;
	for (const name of await readdir(pages).catch(() => [])) {
		if (name === current || name === previous || pageArtifactId(name) !== id) continue;
		const file = join(pages, name);
		if ((await owned(file))?.isFile()) await unlink(file).catch(() => undefined);
	}
}

// The published page generation and manifest participate in /pdf-index freshness.
// Compare names only: never use a manifest-supplied path to select a deletion.
async function superseded(dir: string, names: Set<string>, id: string, name: string): Promise<boolean> {
	// Without a manifest the legacy <id>.jsonl may still be in use.
	if (!names.has(`${id}.meta.json`)) return GENERATION.test(name);
	const manifest = join(dir, `${id}.meta.json`);
	const info = await owned(manifest);
	if (!info?.isFile() || info.size > 64_000) return false;
	try {
		const { dataFile } = JSON.parse(await readFile(manifest, "utf8"));
		return typeof dataFile === "string" && GENERATION.exec(dataFile)?.[1] === id && dataFile !== name && names.has(dataFile);
	} catch {
		return false;
	}
}

/** Manual calls bypass the shared daily throttle, not the retention policy. */
export async function prunePdfCache({ automatic = false, dryRun = false } = {}) {
	const root = cacheRoot();
	const days = retentionDays();
	const result = { root, days, files: 0, bytes: 0 };
	if (!days || !(await realDirectory(dirname(root))) || !(await owned(root))?.isDirectory()) return result;
	if (automatic && !dryRun && !(await claimDailySweep(root))) return result;
	const cutoff = Date.now() - days * DAY;

	async function entries(dir: string, trimEmpty = false): Promise<string[]> {
		const info = await owned(dir);
		if (!info?.isDirectory()) return [];
		const names = await readdir(dir).catch(() => []);
		if (trimEmpty && !dryRun && !names.length && info.mtimeMs < cutoff) await rmdir(dir).catch(() => undefined);
		return names;
	}
	async function idle(path: string) {
		const info = await owned(path);
		if (info?.isFile() && Math.max(info.atimeMs, info.mtimeMs) < cutoff) return info;
	}
	async function expire(path: string) {
		const info = await idle(path);
		if (!info) return;
		if (!dryRun) {
			try { await unlink(path); } catch { return; }
		}
		result.files++;
		result.bytes += info.size;
	}

	const pages = join(root, "pages");
	const names = new Set(await entries(pages));
	for (const name of names) {
		const id = pageArtifactId(name);
		const path = join(pages, name);
		if (id && await idle(path) && await superseded(pages, names, id, name)) await expire(path);
	}
	const outlines = join(root, "outlines");
	for (const name of await entries(outlines)) {
		if (/^[a-f0-9]{16}\.json$/.test(name)) await expire(join(outlines, name));
	}

	// pdfimages publishes/reuses a whole directory. Never leave a partial cache hit.
	async function expireImages(dir: string) {
		const info = await owned(dir);
		if (!info?.isDirectory() || info.mtimeMs >= cutoff) return;
		const files = await entries(dir, true);
		if (!files.length) return;
		for (const file of files) {
			if (!IMAGE.test(file) || !(await idle(join(dir, file)))) return;
		}
		if ((await owned(dir))?.mtimeMs !== info.mtimeMs) return;
		// Unpublish the set atomically before deleting individual images. A
		// concurrent extractor can then publish its complete replacement.
		const retired = dryRun ? dir : join(dirname(dir), `.expired-${randomUUID()}`);
		if (!dryRun) {
			try { await rename(dir, retired); } catch { return; }
			if ((await owned(retired))?.mtimeMs !== info.mtimeMs) {
				await rename(retired, dir).catch(() => undefined);
				return;
			}
		}
		for (const file of files) await expire(join(retired, file));
		if (!dryRun) await rmdir(retired).catch(() => undefined);
	}
	for (const kind of ["renders", "ocr", "images"] as const) {
		const base = join(root, kind);
		for (const id of await entries(base)) {
			if (!ID.test(id)) continue;
			const doc = join(base, id);
			const docCount = result.files;
			for (const name of await entries(doc, true)) {
				const path = join(doc, name);
				if (kind === "images" && (ID.test(name) || /^\.expired-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name))) {
					await expireImages(path);
				} else if (kind !== "images" && /^[a-f0-9]{64}$/.test(name)) {
					const count = result.files;
					for (const file of await entries(path, true)) {
						if ((kind === "renders" ? RENDER : OCR).test(file)) await expire(join(path, file));
					}
					if (!dryRun && result.files > count) await rmdir(path).catch(() => undefined);
				} else if (LEGACY[kind].test(name)) {
					// Pre-fingerprint artifacts lived directly under the document ID.
					await expire(path);
				}
			}
			if (!dryRun && result.files > docCount) await rmdir(doc).catch(() => undefined);
		}
	}
	return result;
}
