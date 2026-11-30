import { describe, expect, it } from "vitest"
import { parsePointer } from "../pointer.ts"

describe("parsePointer", () => {
	it("reads both pointer forms", () => {
		expect(parsePointer('{"version":"4.0.1"}\n')).toEqual({ version: "4.0.1" })
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":10}\n')).toEqual({ version: "4.0.1", stagingPercentage: 10 })
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":0}')).toEqual({ version: "4.0.1", stagingPercentage: 0 })
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":100}')).toEqual({ version: "4.0.1", stagingPercentage: 100 })
	})

	it("returns null for anything else", () => {
		expect(parsePointer("")).toBeNull()
		expect(parsePointer("{")).toBeNull()
		expect(parsePointer("null")).toBeNull()
		expect(parsePointer('"4.0.1"')).toBeNull()
		expect(parsePointer('{"version":"4.0"}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1-beta.1"}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":101}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":-1}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":1.5}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":"10"}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","extra":true}')).toBeNull()
	})
})
