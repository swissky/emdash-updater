import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

const directory = await mkdtemp(resolve("node_modules/.updater-worker-test-"));
try {
	const stub = resolve(directory, "cf-worker-stub.mjs");
	await writeFile(
		stub,
		`export class PluginBridge {}
		export class EmDashRoom {}
		export class EmDashRoomSite {}
		export class EmDashWorker {
			constructor() { this.scheduledCalls = 0; }
			async fetch() { return new Response("ok", { headers: { "Content-Type": "text/plain" } }); }
			scheduled() { this.scheduledCalls++; return "ran"; }
			async emdashInvalidateCache(tags) { return tags; }
		}\n`,
	);

	async function loadWorker(previewBuild) {
		const outfile = resolve(directory, `worker-${previewBuild ? "preview" : "live"}.mjs`);
		await build({
			entryPoints: ["src/worker.ts"],
			outfile,
			bundle: true,
			platform: "node",
			format: "esm",
			define: { __UPDATER_PREVIEW_BUILD__: JSON.stringify(previewBuild) },
			plugins: [
				{
					name: "stub-cf-worker",
					setup(b) {
						b.onResolve({ filter: /^@emdash-cms\/cloudflare\/worker$/ }, () => ({ path: stub }));
					},
				},
			],
		});
		return import(pathToFileURL(outfile).href);
	}

	const liveMod = await loadWorker(false);
	assert.equal(liveMod.default, liveMod.EmDashWorker, "Default export is EmDashWorker");
	assert.ok(liveMod.PluginBridge);
	assert.ok(liveMod.EmDashRoom);
	assert.ok(liveMod.EmDashRoomSite);
	const live = new liveMod.EmDashWorker();
	const liveRes = await live.fetch(new Request("https://site.example.com/"));
	assert.equal(liveRes.headers.get("X-Robots-Tag"), null, "Live responses keep robots header untouched");
	assert.equal(live.scheduled({}), "ran", "Live scheduled tasks run normally");
	assert.deepEqual(await live.emdashInvalidateCache(["posts"]), ["posts"]);

	const previewMod = await loadWorker(true);
	const preview = new previewMod.EmDashWorker();
	const previewRes = await preview.fetch(new Request("https://preview.workers.dev/"));
	assert.equal(previewRes.headers.get("X-Robots-Tag"), "noindex, nofollow");
	assert.equal(preview.scheduled({}), undefined, "Preview skips scheduled tasks");
	assert.equal(preview.scheduledCalls, 0);

	console.log("worker: ok");
} finally {
	await rm(directory, { recursive: true, force: true });
}
