import { describe, expect, it } from "vitest"
import type { Plugin } from "vite"

// A header of the deployment, read from the dist/_headers the build emits.
async function deployedHeader(header: string): Promise<string> {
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

	const line = source.split("\n").find(entry => entry.trim().startsWith(`${header}:`)) ?? ""

	return line.slice(line.indexOf(":") + 1).trim()
}

async function deployedCsp(): Promise<Map<string, string[]>> {
	const policy = await deployedHeader("Content-Security-Policy")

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

describe("deployed Permissions-Policy", () => {
	it("leaves the microphone to the app alone, and the camera and location to nothing", async () => {
		const policy = (await deployedHeader("Permissions-Policy")).split(",").map(directive => directive.trim())

		expect(policy).toContain("microphone=(self)")
		expect(policy).toContain("camera=()")
		expect(policy).toContain("geolocation=()")
	})
})
