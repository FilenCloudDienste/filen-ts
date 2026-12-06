import { describe, expect, it } from "vitest"
import type { Plugin } from "vite"

// The deployment's Content-Security-Policy, read from the dist/_headers the build emits.
async function deployedCsp(): Promise<Map<string, string[]>> {
	const factory = (await import("../../vite.config")).default
	const config = factory({ mode: "production", command: "build", isPreview: false })
	const plugin = (config.plugins ?? [])
		.flat()
		.find(
			(entry): entry is Plugin =>
				typeof entry === "object" && entry !== null && "name" in entry && entry.name === "filen:deploy-headers"
		)
	let source = ""
	const hook = plugin?.generateBundle

	if (typeof hook !== "function") {
		throw new Error("filen:deploy-headers is not in the Vite config")
	}

	await Reflect.apply(hook, { emitFile: (file: { source: string }) => (source = file.source) }, [])

	const line = source.split("\n").find(entry => entry.trim().startsWith("Content-Security-Policy:")) ?? ""
	const policy = line.slice(line.indexOf(":") + 1)

	return new Map(
		policy
			.split(";")
			.map(directive => directive.trim().split(/\s+/))
			.filter(parts => parts.length > 0)
			.map(([name = "", ...sources]) => [name, sources])
	)
}

describe("deployed CSP", () => {
	it("lets the analytics script load and report", async () => {
		const csp = await deployedCsp()

		expect(csp.get("script-src")).toContain("https://analytics.filen.io")
		// Its events go to https://analytics.filen.io/api/event.
		expect(csp.get("connect-src")).toContain("https://*.filen.io")
		expect(csp.get("script-src")).not.toContain("'unsafe-inline'")
	})
})
