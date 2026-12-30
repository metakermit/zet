import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

// `cf dev` evaluates this in "development" mode: a local stand-in for the bucket, and
// a fake feed (npm run fake-feed, in the repository root) instead of ZET.
export default defineConfig(({ mode }) => {
	const dev = mode === "development";
	return {
		worker: {
			name: "zet-collector",
			compatibilityDate: "2026-12-17",
			entrypoint,
			observability: { enabled: true, logs: { enabled: true } },
			exports: {
				FeedCollector: exports.durableObject({ storage: "sqlite" }),
			},
			triggers: [
				// Restarts the polling loop if it ever stops. The loop itself runs on the Durable Object's alarm.
				triggers.scheduled({ schedule: "*/5 * * * *" }),
				// Static GTFS: one conditional request, twice a day, before the nightly job (05:30 UTC).
				triggers.scheduled({ schedule: "40 3,15 * * *" }),
			],
			env: {
				// The bucket the Render services read. Snapshots go to raw/, the newest also to live/.
				ARCHIVE: bindings.r2({ name: "zet" }),
				ARCHIVE_PREFIX: bindings.text("raw"),
				FEED_URL: bindings.text(dev ? "http://127.0.0.1:8790/gtfs-rt-protobuf" : "https://www.zet.hr/gtfs-rt-protobuf"),
				STATIC_URL: bindings.text(dev ? "http://127.0.0.1:8790/gtfs-scheduled/latest" : "https://www.zet.hr/gtfs-scheduled/latest"),
				// Seconds between requests for the feed. ZET publishes about every 10 s; lower values are raised to 10.
				POLL_INTERVAL_S: bindings.text("15"),
				// Who ZET sees. Keep the link pointing at a page that says what this is and how to reach you.
				USER_AGENT: bindings.text("zet-map-collector/1.0 (+https://github.com/metakermit/zet#data-source)"),
				// "false" stops all requests to ZET after the next deploy.
				COLLECTOR_ENABLED: bindings.text("true"),
			},
		},
	};
});
