import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	// The Worker shares ../src/polite-feed.js and friends with the Node code.
	server: { fs: { allow: [".."] } },
});
