import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The tests create and join far more often than one address may.
const unlimited = { limit: 100_000, period: 60 };

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				ratelimits: {
					CREATE_LIMIT: { namespace_id: "4701", simple: unlimited },
					JOIN_LIMIT: { namespace_id: "4702", simple: unlimited },
				},
			},
		}),
	],
});
