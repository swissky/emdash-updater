# Changelog

## 1.3.0 (2026-12-17)

Compatible with EmDash 1.8, Astro 7.5, and `@astrojs/cloudflare` 15.

### Added

- Support for `cloudflare.config.ts` projects (alongside `wrangler.jsonc`) in Cloudflare Workers Builds preview deployments, preview cleanup, and D1 Time Travel rollbacks.
- Automatic D1 database UUID lookup by `database_name` when `cloudflare.config.ts` omits a static `database_id`.
- `EmDashWorker` (`WorkerEntrypoint`), `EmDashRoom`, and `EmDashRoomSite` exports from `emdash-updater/worker`, keeping co-editing (`EMDASH_ROOMS`) and scheduled Workers Cache purges (`emdashInvalidateCache`) working.
- `displayName` ("Updates") and `description` in the plugin definition for the EmDash admin Plugins list.

### Fixed

- Declare `admin.entry` in `definePlugin()` so EmDash reports `adminMode: "react"` in the admin manifest.
- Patch `.cloudflare/output/vN/workers/default/worker.config.json` and `config.json` (`buildContext.isPreview: true`, stripping `triggers`) for `npx cf previews deploy --prebuilt`.
- Load `@cloudflare/config` via native `import()` in Astro build hooks so preview builds do not hit Vite's closed module runner.

### Notes for upgrading

- On Cloudflare Workers, update `src/worker.ts` to re-export `EmDashWorker as default`, `EmDashRoom`, `EmDashRoomSite`, and `PluginBridge` from `emdash-updater/worker`.
- For `cloudflare.config.ts` sites in Workers Builds, set the deploy command to `npx cf deploy --prebuilt` and the Preview command to `npx cf previews deploy --prebuilt`.
- Peer dependency `@emdash-cms/cloudflare` is now `>=1.7.0` (when using `emdash-updater/worker`).

## 1.2.0 (2026-11-02)

- Add `allowedUsers` option on `updaterPlugin()` to restrict who can run updates while keeping version visibility for other Admins.

## 1.1.1 (2026-11-02)

- Add demo video and screenshots to the README.

## 1.1.0 (2026-11-02)

- Redirect back to the Updates page after sign-out during redeploys.
- Allow undo on top of later commits as long as `package.json` and the lockfile stayed unchanged.
- Add Docker self-hosting deploy guide.

## 1.0.0 (2026-11-02)

- Initial release.
