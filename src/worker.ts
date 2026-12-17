import {
	EmDashWorker as BaseEmDashWorker,
} from "@emdash-cms/cloudflare/worker";

export {
	EmDashRoom,
	EmDashRoomSite,
	PluginBridge,
} from "@emdash-cms/cloudflare/worker";

declare const __UPDATER_PREVIEW_BUILD__: boolean;

export class EmDashWorker extends BaseEmDashWorker {
	override async fetch(request: Request): Promise<Response> {
		const response = await super.fetch(request);
		if (!__UPDATER_PREVIEW_BUILD__) return response;
		const marked = new Response(response.body, response);
		marked.headers.set("X-Robots-Tag", "noindex, nofollow");
		return marked;
	}

	override scheduled(controller: ScheduledController): void | Promise<void> {
		// Scheduled publishing on the copy must not run twice next to the live site.
		if (__UPDATER_PREVIEW_BUILD__) return;
		return super.scheduled(controller);
	}
}

export default EmDashWorker;
