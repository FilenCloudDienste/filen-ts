import { describe, expect, it } from "vitest"
import { isSingleRangeSyntax } from "@filen/shared/byteRange"

describe("isSingleRangeSyntax", () => {
	it.each(["bytes=-5", " bytes=5- ", "bytes=0-0", "bytes=-0", "Bytes=0-1", "BYTES=-5"])("accepts %j", header => {
		expect(isSingleRangeSyntax(header)).toBe(true)
	})

	it.each(["bytes=0-1,5-6", "items=0-1", "bytes=-", "bytes=5-3"])("rejects %j", header => {
		expect(isSingleRangeSyntax(header)).toBe(false)
	})
})
