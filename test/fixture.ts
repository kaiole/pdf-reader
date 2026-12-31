import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

// node:test runs each file in its own process; keep tests changing env serial.
export async function pdfFixture(t: TestContext): Promise<string> {
	const root = await mkdtemp(join(await realpath(tmpdir()), "pi-pdf-test-"));
	const { XDG_CACHE_HOME, PI_PDF_CACHE_DAYS } = process.env;
	t.after(async () => {
		if (XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = XDG_CACHE_HOME;
		if (PI_PDF_CACHE_DAYS === undefined) delete process.env.PI_PDF_CACHE_DAYS;
		else process.env.PI_PDF_CACHE_DAYS = PI_PDF_CACHE_DAYS;
		await rm(root, { recursive: true, force: true });
	});
	process.env.XDG_CACHE_HOME = join(root, "cache");
	delete process.env.PI_PDF_CACHE_DAYS;
	const library = join(root, "library");
	await mkdir(library);
	return library;
}
