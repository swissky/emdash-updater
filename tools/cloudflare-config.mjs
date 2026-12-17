import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CLOUDFLARE_CONFIG = "cloudflare.config.ts";
const WRANGLER_CONFIGS = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Loaded when first needed: only Cloudflare sites install wrangler. */
const wrangler = () => createRequire(import.meta.url)("wrangler");

/** Locates the Cloudflare config file in a project root, preferring `cloudflare.config.ts`. */
export function findCloudflareConfig(root) {
	const rootDir = typeof root === "string" ? root : fileURLToPath(root);
	const tsPath = resolve(rootDir, CLOUDFLARE_CONFIG);
	if (existsSync(tsPath)) return { kind: "cloudflare", path: tsPath };
	for (const name of WRANGLER_CONFIGS) {
		const candidate = resolve(rootDir, name);
		if (existsSync(candidate)) return { kind: "wrangler", path: candidate };
	}
	return null;
}

function resolveExportTarget(entry) {
	if (typeof entry === "string") return entry;
	if (Array.isArray(entry)) {
		for (const candidate of entry) {
			const resolved = resolveExportTarget(candidate);
			if (resolved) return resolved;
		}
		return null;
	}
	if (!isRecord(entry)) return null;
	for (const condition of ["import", "node", "default"]) {
		if (condition in entry) {
			const resolved = resolveExportTarget(entry[condition]);
			if (resolved) return resolved;
		}
	}
	return null;
}

function resolvePackageEntry(pkgDir) {
	const pkgJson = resolve(pkgDir, "package.json");
	if (!existsSync(pkgJson)) return null;
	const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
	if (!isRecord(pkg)) return null;
	const exportsField = pkg.exports;
	let rel = null;
	if (typeof exportsField === "string" || Array.isArray(exportsField)) {
		rel = resolveExportTarget(exportsField);
	} else if (isRecord(exportsField)) {
		rel =
			"." in exportsField
				? resolveExportTarget(exportsField["."])
				: resolveExportTarget(exportsField);
	} else if (typeof pkg.module === "string") {
		rel = pkg.module;
	} else if (typeof pkg.main === "string") {
		rel = pkg.main;
	}
	return rel ? resolve(pkgDir, rel) : null;
}

function resolveCloudflareConfigModule(projectRoot) {
	let current = resolve(projectRoot);
	for (;;) {
		const direct = resolvePackageEntry(resolve(current, "node_modules", "@cloudflare/config"));
		if (direct) return direct;
		for (const parent of ["@astrojs/cloudflare", "@cloudflare/vite-plugin", "cf"]) {
			const nested = resolvePackageEntry(
				resolve(current, "node_modules", parent, "node_modules", "@cloudflare/config"),
			);
			if (nested) return nested;
		}
		const up = dirname(current);
		if (up === current) return null;
		current = up;
	}
}

function extractParsedConfig(parsed) {
	if (!isRecord(parsed)) return undefined;
	if ("config" in parsed) return parsed.config;
	if (isRecord(parsed.result) && parsed.result.success === true && "data" in parsed.result)
		return parsed.result.data;
	return undefined;
}

/**
 * Reads either `cloudflare.config.ts` or `wrangler.{jsonc,json,toml}` into
 * Wrangler's `rawConfig` shape (name, d1_databases, r2_buckets, kv_namespaces).
 */
export async function readCloudflareConfig(root, { isPreview = false, mode = "production" } = {}) {
	const found = findCloudflareConfig(root);
	if (!found) {
		throw new Error(
			"[emdash-updater] Neither cloudflare.config.ts nor a wrangler config was found in the project.",
		);
	}
	if (found.kind === "wrangler") {
		const { rawConfig } = wrangler().experimental_readRawConfig({ config: found.path });
		return { ...found, rawConfig };
	}
	const rootDir = typeof root === "string" ? root : fileURLToPath(root);
	const entry = resolveCloudflareConfigModule(rootDir);
	if (!entry) {
		throw new Error(
			`[emdash-updater] Reading ${basename(found.path)} requires @cloudflare/config (from @astrojs/cloudflare 15+ or cf) in the project.`,
		);
	}
	// Astro runs `astro.config.mjs` inside a Vite module runner that closes before
	// `astro:config:setup` executes, so a plain `import()` would hit Vite's closed
	// runner. Use Node's native `import()` directly instead.
	const nativeImport = new Function("specifier", "return import(specifier)");
	const mod = await nativeImport(pathToFileURL(entry).href);
	if (typeof mod.loadAndParseConfig !== "function" || typeof mod.convertToWranglerConfig !== "function") {
		throw new Error("[emdash-updater] Installed @cloudflare/config does not expose its config loader.");
	}
	const parsed = await mod.loadAndParseConfig(found.path, { isPreview, mode });
	const config = extractParsedConfig(parsed);
	if (config === undefined) {
		throw new Error(`[emdash-updater] ${basename(found.path)} could not be parsed.`);
	}
	const rawConfig = mod.convertToWranglerConfig(config);
	if (!isRecord(rawConfig)) {
		throw new Error(`[emdash-updater] ${basename(found.path)} produced an invalid config.`);
	}
	return { ...found, rawConfig };
}

/**
 * Resolves a D1 binding's database UUID, looking it up by `database_name` via
 * the Cloudflare API when the config omits `database_id` (as `cloudflare.config.ts`
 * templates do).
 */
export async function resolveD1Id(call, db) {
	if (db.database_id) return db.database_id;
	if (!db.database_name) {
		throw new Error(
			`[emdash-updater] D1 binding ${db.binding} has neither database_id nor database_name.`,
		);
	}
	const found = (await call(`/d1/database?name=${encodeURIComponent(db.database_name)}`)).find(
		(candidate) => candidate.name === db.database_name,
	);
	if (!found?.uuid) {
		throw new Error(
			`[emdash-updater] Could not find D1 database "${db.database_name}" in this Cloudflare account.`,
		);
	}
	return found.uuid;
}
