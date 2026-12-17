import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { deletePreviewCopies } from "../tools/preview-cleanup.mjs";
import { patchCloudflareBuildOutput, previewNames } from "../tools/preview-build.mjs";
import { restoreBeforeUpdate, ROLLBACK_MARKER } from "../tools/rollback-build.mjs";

const config = {
	name: "site",
	d1_databases: [{ binding: "DB", database_name: "site", database_id: "live-db" }],
	r2_buckets: [{ binding: "MEDIA", bucket_name: "site-media" }],
};

test("deletes every preview copy, emptying the bucket first", async () => {
	const calls = [];
	const objects = ["a.jpg", "dir/b c.png"];
	const call = async (path, { method = "GET" } = {}) => {
		calls.push(`${method} ${path}`);
		if (path.startsWith("/d1/database?name=")) return [{ name: "site-preview-db", uuid: "p-db" }];
		if (path === "/r2/buckets/site-preview-media" && method === "GET") return {};
		if (path.startsWith("/r2/buckets/site-preview-media/objects?"))
			return { result: objects.map((key) => ({ key })), cursor: undefined };
		if (path.startsWith("/storage/kv/namespaces?"))
			return [{ title: "site-preview-session", id: "p-kv" }];
		return {};
	};
	await deletePreviewCopies(call, previewNames(config), () => {});
	assert.ok(calls.includes("DELETE /d1/database/p-db"));
	assert.ok(calls.includes("DELETE /r2/buckets/site-preview-media/objects/dir/b%20c.png"));
	assert.ok(
		calls.indexOf("DELETE /r2/buckets/site-preview-media") >
			calls.indexOf("DELETE /r2/buckets/site-preview-media/objects/a.jpg"),
		"The bucket is deleted only after its objects",
	);
	assert.ok(calls.includes("DELETE /storage/kv/namespaces/p-kv"));
	assert.ok(!calls.some((c) => c.includes("live-db") || c.includes("/site-media")), "Live resources are never touched");
});

function site(t, marker) {
	const dir = mkdtempSync(join(tmpdir(), "updater-rollback-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(config));
	if (marker) writeFileSync(join(dir, ROLLBACK_MARKER), JSON.stringify(marker));
	return pathToFileURL(`${dir}/`);
}

function fakeCloudflare(done = null) {
	const requests = [];
	const fetchImpl = async (url, init = {}) => {
		requests.push({ url, method: init.method, body: init.body });
		const sql = init.body ? JSON.parse(init.body).sql : "";
		const results = sql.startsWith("SELECT") && done ? [{ value: JSON.stringify(done) }] : [];
		return Response.json({ success: true, result: [{ results }] });
	};
	return { requests, fetchImpl };
}
const env = { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "t" };
const id = "11111111-1111-4111-8111-111111111111";
const before = "2026-11-01T19:00:00.000Z";

test("restores the live database to the moment before the update, once", async (t) => {
	const root = site(t, { id, before, bumps: [], finishedAt: before });
	const cf = fakeCloudflare();
	const restored = await restoreBeforeUpdate({
		root,
		env: { ...env },
		log: () => {},
		fetchImpl: cf.fetchImpl,
	});
	assert.equal(restored, true);
	const restore = cf.requests.find((r) => r.url.includes("/time_travel/restore"));
	assert.ok(restore.url.includes("/d1/database/live-db/"));
	assert.equal(new URL(restore.url).searchParams.get("timestamp"), before);
	const record = cf.requests.at(-1).body;
	assert.match(record, /rollbackDone/);
	const saved = JSON.parse(record).sql.match(/'plugin:emdash-updater:lastUpdate', '(.*?)'\)/)[1];
	assert.equal(JSON.parse(saved).id, id);
	assert.equal(JSON.parse(saved).undone.withDatabase, true, "The restored database records the undo");
	assert.match(record, /DELETE FROM options WHERE name = 'plugin:emdash-updater:update'/);

	const again = fakeCloudflare(id);
	assert.equal(
		await restoreBeforeUpdate({ root, env, log: () => {}, fetchImpl: again.fetchImpl }),
		false,
	);
	assert.ok(!again.requests.some((r) => r.url.includes("time_travel")), "A rebuild never restores twice");
});

test("does nothing without an undo marker", async (t) => {
	const cf = fakeCloudflare();
	assert.equal(await restoreBeforeUpdate({ root: site(t), env, fetchImpl: cf.fetchImpl }), false);
	assert.equal(cf.requests.length, 0);
});

test("refuses a malformed marker", async (t) => {
	const cf = fakeCloudflare();
	await assert.rejects(
		restoreBeforeUpdate({ root: site(t, { id: "x';--", before }), env, fetchImpl: cf.fetchImpl }),
		/invalid/,
	);
	assert.equal(cf.requests.length, 0);
});

test("restores from cloudflare.config.ts and resolves database_id by name", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "updater-cfconfig-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const pkgDir = join(dir, "node_modules", "@cloudflare", "config");
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: "@cloudflare/config", type: "module", exports: { ".": { import: "./index.mjs" } } }),
	);
	writeFileSync(
		join(pkgDir, "index.mjs"),
		`export async function loadAndParseConfig() {
			return { result: { success: true, data: { worker: { name: "cf-site" } } } };
		}
		export function convertToWranglerConfig() {
			return { name: "cf-site", d1_databases: [{ binding: "DB", database_name: "cf-site-db" }] };
		}\n`,
	);
	writeFileSync(join(dir, "cloudflare.config.ts"), "export default {};\n");
	writeFileSync(join(dir, ROLLBACK_MARKER), JSON.stringify({ id, before, bumps: [], finishedAt: before }));
	const requests = [];
	const fetchImpl = async (url, init = {}) => {
		requests.push({ url, method: init.method ?? "GET", body: init.body });
		if (url.includes("/d1/database?name=cf-site-db"))
			return Response.json({ success: true, result: [{ name: "cf-site-db", uuid: "resolved-db" }] });
		return Response.json({ success: true, result: [{ results: [] }] });
	};
	const restored = await restoreBeforeUpdate({
		root: pathToFileURL(`${dir}/`),
		env,
		log: () => {},
		fetchImpl,
	});
	assert.equal(restored, true);
	assert.ok(requests.some((r) => r.url.includes("/d1/database/resolved-db/time_travel/restore")));
});

test("patches .cloudflare/output worker.config.json bindings for previews", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "updater-cfout-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const versionDir = join(dir, ".cloudflare", "output", "v1");
	const outputDir = join(versionDir, "workers", "default");
	mkdirSync(outputDir, { recursive: true });
	const rootConfigPath = join(versionDir, "config.json");
	writeFileSync(rootConfigPath, JSON.stringify({ buildContext: { isPreview: false, mode: "production" } }));
	const outputPath = join(outputDir, "worker.config.json");
	writeFileSync(
		outputPath,
		JSON.stringify({
			name: "site",
			triggers: [{ type: "scheduled", schedule: "* * * * *" }],
			env: {
				DB: { type: "d1", name: "site", id: "live-db" },
				MEDIA: { type: "r2", name: "site-media" },
				EMAIL: { type: "send-email" },
			},
		}),
	);
	patchCloudflareBuildOutput(pathToFileURL(`${dir}/`), {
		d1: [{ binding: "DB", database_name: "site-preview-db", database_id: "preview-db" }],
		r2: [{ binding: "MEDIA", bucket_name: "site-preview-media" }],
		kv: [{ binding: "SESSION", id: "preview-kv" }],
	});
	const patched = JSON.parse(readFileSync(outputPath, "utf8"));
	assert.deepEqual(patched.env.DB, { type: "d1", name: "site-preview-db", id: "preview-db" });
	assert.deepEqual(patched.env.MEDIA, { type: "r2", name: "site-preview-media" });
	assert.deepEqual(patched.env.SESSION, { type: "kv", id: "preview-kv" });
	assert.deepEqual(patched.env.EMAIL, { type: "send-email" }, "Unrelated bindings stay untouched");
	assert.equal(patched.triggers, undefined, "Strips triggers so cf previews deploy accepts the output");
	assert.equal(
		JSON.parse(readFileSync(rootConfigPath, "utf8")).buildContext.isPreview,
		true,
		"Marks build output as preview for cf previews deploy --prebuilt",
	);
});
