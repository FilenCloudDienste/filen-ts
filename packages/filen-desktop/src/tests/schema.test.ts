import { type } from "arktype"
import { describe, expect, it } from "vitest"
import { bundleOptions } from "../../scripts/bundles.ts"
import { tagged } from "../shared/schema.ts"

type Message = { t: "ping"; n: number } | { t: "pong" }

const messageSchema = tagged<Message>()({
	ping: type({ t: "'ping'", n: "number", "+": "reject" }),
	pong: type({ t: "'pong'", "+": "reject" })
})

describe("tagged", () => {
	it("checks a message against the schema its t names", () => {
		expect(messageSchema({ t: "ping", n: 1 })).toEqual({ t: "ping", n: 1 })
		expect(messageSchema({ t: "pong" })).toEqual({ t: "pong" })
		expect(messageSchema({ t: "ping" })).toBeInstanceOf(type.errors)
		expect(messageSchema({ t: "pong", n: 1 })).toBeInstanceOf(type.errors)
	})

	it("rejects a value without a known t", () => {
		for (const value of [{ t: "pang" }, { t: "toString" }, { t: "__proto__" }, { n: 1 }, [], null, "ping", undefined]) {
			expect(messageSchema(value)).toBeInstanceOf(type.errors)
		}
	})
})

describe("arktype jitless", () => {
	it("runs first in every Node bundle that loads arktype", () => {
		const bundles = bundleOptions().filter(options => options.format === "esm")

		expect(bundles.map(options => options.outfile)).toEqual(["dist/main.js", "dist/native.js", "build/assistant-engine/engine.js"])

		for (const options of bundles) {
			expect(options.inject, options.outfile).toEqual(["src/shared/arkJitless.ts"])
		}
	})
})
