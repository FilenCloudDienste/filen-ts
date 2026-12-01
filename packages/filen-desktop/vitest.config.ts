import { defineConfig } from "vitest/config"

export default defineConfig({
	resolve: {
		// Replaces Vite's server defaults, so they are listed again after the sdk-rs napi condition.
		conditions: ["filen-desktop", "module", "node", "development|production"]
	},
	test: {
		environment: "node",
		include: ["src/**/*.test.ts"],
		// The apps' bundles load arktype jitless (scripts/bundles.ts); the tests check the schemas the same way.
		setupFiles: ["src/shared/arkJitless.ts"],
		// Downloads Electron's binary once before the workers start, which would otherwise race to fetch it.
		globalSetup: ["scripts/electronBinary.ts"],
		isolate: true,
		clearMocks: true,
		restoreMocks: true,
		unstubEnvs: true,
		unstubGlobals: true
	}
})
