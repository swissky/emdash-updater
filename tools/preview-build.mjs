import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readCloudflareConfig, resolveD1Id } from "./cloudflare-config.mjs";
import { CLEANUP_MARKER, isUpdatePreviewBuild, UPDATE_BRANCH_PREFIX } from "./markers.mjs";
import { deletePreviewCopies } from "./preview-cleanup.mjs";
import { copyBucket, copyDatabase } from "./preview-copy.mjs";
import { cloudflare, ensureD1, ensureKV, ensureR2 } from "./preview-resources.mjs";

/** Loaded when first needed: only Cloudflare sites install wrangler. */
const wrangler = () => createRequire(import.meta.url)("wrangler");

export { isUpdatePreviewBuild, UPDATE_BRANCH_PREFIX };

const SESSION_BINDING = "SESSION";
const CF_BUILD_OUTPUT_DIR = ".cloudflare/output";
const CF_DEFAULT_WORKER_CONFIG = "workers/default/worker.config.json";

/** Names of the preview copies, one per live binding. Every update preview reuses them. */
export function previewNames(config) {
	const base = `${config.name}-preview`;
	const name = (binding) => `${base}-${binding.toLowerCase().replaceAll("_", "-")}`.slice(0, 63);
	const kv = config.kv_namespaces ?? [];
	return {
		d1: (config.d1_databases ?? []).map((db) => ({ ...db, preview: name(db.binding) })),
		r2: (config.r2_buckets ?? []).map((bucket) => ({ ...bucket, preview: name(bucket.binding) })),
		kv: [
			...kv,
			...(kv.some((n) => n.binding === SESSION_BINDING) ? [] : [{ binding: SESSION_BINDING }]),
		].map((n) => ({ ...n, preview: name(n.binding) })),
	};
}

/**
 * Rewrites the generated `.cloudflare/output/vN/workers/default/worker.config.json`
 * (produced by `@cloudflare/vite-plugin` for `cloudflare.config.ts` sites) so the
 * preview deployment binds to the copied D1, R2 and KV resources instead of live.
 * Also marks `.cloudflare/output/vN/config.json` with `buildContext.isPreview = true`
 * so `cf previews deploy --prebuilt` accepts builds triggered without
 * `CLOUDFLARE_PREVIEW_BUILD=true` in the build command.
 */
export function patchCloudflareBuildOutput(root, resources) {
	const rootDir = typeof root === "string" ? root : fileURLToPath(root);
	const outputRoot = resolve(rootDir, CF_BUILD_OUTPUT_DIR);
	const versions = existsSync(outputRoot)
		? readdirSync(outputRoot)
				.filter((entry) => /^v\d+$/.test(entry))
				.sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
		: [];
	const version = versions.find((v) =>
		existsSync(resolve(outputRoot, v, CF_DEFAULT_WORKER_CONFIG)),
	);
	if (!version) {
		throw new Error(
			`[emdash-updater] Expected ${CF_BUILD_OUTPUT_DIR}/v*/${CF_DEFAULT_WORKER_CONFIG} after build, but none was found.`,
		);
	}
	const outputPath = resolve(outputRoot, version, CF_DEFAULT_WORKER_CONFIG);
	const config = JSON.parse(readFileSync(outputPath, "utf8"));
	const env = config.env && typeof config.env === "object" ? { ...config.env } : {};
	for (const db of resources.d1) {
		env[db.binding] = {
			...(env[db.binding] ?? {}),
			type: "d1",
			name: db.database_name,
			id: db.database_id,
		};
	}
	for (const bucket of resources.r2) {
		env[bucket.binding] = {
			...(env[bucket.binding] ?? {}),
			type: "r2",
			name: bucket.bucket_name,
		};
	}
	for (const namespace of resources.kv) {
		env[namespace.binding] = {
			...(env[namespace.binding] ?? {}),
			type: "kv",
			id: namespace.id,
		};
	}
	config.env = env;
	// Worker Previews cannot own Cron/route triggers, and `cf previews deploy --prebuilt`
	// rejects Build Output whose worker.config.json includes a `triggers` array.
	delete config.triggers;
	writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`);

	const rootConfigPath = resolve(outputRoot, version, "config.json");
	if (existsSync(rootConfigPath)) {
		const rootConfig = JSON.parse(readFileSync(rootConfigPath, "utf8"));
		if (rootConfig && typeof rootConfig === "object") {
			rootConfig.buildContext = {
				...(rootConfig.buildContext && typeof rootConfig.buildContext === "object"
					? rootConfig.buildContext
					: {}),
				isPreview: true,
			};
			writeFileSync(rootConfigPath, `${JSON.stringify(rootConfig, null, 2)}\n`);
		}
	}
	return outputPath;
}

/**
 * Runs inside the Workers Builds build of an update branch: copies the live
 * database and media into separate preview resources and points the preview
 * deployment at them, so the update is tested on real content without
 * touching the live site.
 *
 * Returns `{ kind, resources }` so `cloudflare.config.ts` builds can patch
 * `.cloudflare/output/v0/workers/default/worker.config.json` in `astro:build:done`.
 */
export async function prepareUpdatePreview({
	root,
	env = process.env,
	log = console.log,
	fetchImpl = fetch,
}) {
	const { kind, path: configPath, rawConfig } = await readCloudflareConfig(root, {
		isPreview: true,
	});
	const names = previewNames(rawConfig);
	const call = cloudflare(env, fetchImpl);

	if (existsSync(fileURLToPath(new URL(CLEANUP_MARKER, root)))) {
		await deletePreviewCopies(call, names, log);
		throw new Error(
			"[emdash-updater] The update was applied or discarded and the test copies are deleted. This build stops on purpose; nothing is deployed.",
		);
	}

	const d1 = [];
	for (const db of names.d1) {
		const sourceId = await resolveD1Id(call, db);
		const id = await ensureD1(call, db.preview);
		log(`[emdash-updater] Copying live database ${db.database_name ?? sourceId} into ${db.preview}...`);
		await copyDatabase(call, sourceId, id, log);
		d1.push({ binding: db.binding, database_name: db.preview, database_id: id });
	}
	const r2 = [];
	for (const bucket of names.r2) {
		await ensureR2(call, bucket.preview);
		log(`[emdash-updater] Copying media from ${bucket.bucket_name} into ${bucket.preview}...`);
		await copyBucket(call, bucket.bucket_name, bucket.preview, log);
		r2.push({ binding: bucket.binding, bucket_name: bucket.preview });
	}
	const kv = [];
	for (const namespace of names.kv)
		kv.push({ binding: namespace.binding, id: await ensureKV(call, namespace.preview) });

	const resources = { d1, r2, kv };
	if (kind === "wrangler") {
		wrangler().experimental_patchConfig(
			configPath,
			{ previews: { d1_databases: d1, r2_buckets: r2, kv_namespaces: kv } },
			false,
		);
		log("[emdash-updater] Preview uses copies of the live content. The live site is unchanged.");
	}
	return { kind, resources };
}
