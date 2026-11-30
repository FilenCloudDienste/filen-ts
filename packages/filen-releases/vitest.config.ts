import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		environment: "node",
		include: ["src/**/*.test.ts"],
		// The Worker loads arktype jitless; the tests check the schemas the same way.
		setupFiles: ["src/arkJitless.ts"],
		restoreMocks: true,
		unstubGlobals: true
	}
})
