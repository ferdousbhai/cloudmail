import { defineConfig } from "cf/config";

// Standalone interactive Web PWA demo (`cloudmail-demo`), completely separate from production Cloudmail.
// Zero D1, R2, Email Sending, Durable Object, or Secret bindings.
const host = process.env.DEMO_HOST?.trim() || "cloudmail-demo.ferdousbhai.com";

export default defineConfig({
	worker: {
		name: "cloudmail-demo",
		compatibilityDate: "2026-09-01",
		entrypoint: "../src/demo.ts",
		workersDev: true,
		previewUrls: false,
		domains: [host],
		observability: { enabled: true, redactQueryString: true, logs: { enabled: true, invocationLogs: true }, traces: { enabled: false } },
	},
});
