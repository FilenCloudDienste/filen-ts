import { vi, describe, it, expect } from "vitest"

vi.mock("@filen/sdk-rs", async () => {
	const { parseName, encodeName } = await import("@/tests/mocks/sdkName")

	return { parseName, encodeName }
})

import { canonicalRemoteName, uploadName, uploadNameOrOwn } from "@/lib/uploadNames"
import { mockParseName } from "@/tests/mocks/sdkName"

describe("uploadName", () => {
	it("keeps a valid name", () => {
		expect(uploadName("report.pdf")).toEqual({ kind: "name", name: "report.pdf" })
	})

	it("encodes a name the SDK refuses", () => {
		expect(uploadName("a:b.txt")).toEqual({ kind: "name", name: "a：b.txt" })
		expect(uploadName("notes.")).toEqual({ kind: "name", name: "notes．" })
	})

	it("skips Icon\\r without asking the SDK", () => {
		mockParseName.mockClear()

		expect(uploadName("Icon\r")).toEqual({ kind: "skip" })
		expect(mockParseName).not.toHaveBeenCalled()
	})

	it("is invalid when no encoding fits", () => {
		expect(uploadName("x".repeat(300))).toEqual({ kind: "invalid" })
	})
})

describe("uploadNameOrOwn", () => {
	it("gives the encoded name, the own name when none fits, and null for junk", () => {
		expect(uploadNameOrOwn("a:b.txt")).toBe("a：b.txt")
		expect(uploadNameOrOwn("y".repeat(300))).toBe("y".repeat(300))
		expect(uploadNameOrOwn("Icon\r")).toBeNull()
	})

	it("shares camera upload's memo", () => {
		const name = "shared-memo-probe:1.jpg"

		expect(canonicalRemoteName(name)).toBe("shared-memo-probe：1.jpg")

		mockParseName.mockClear()

		expect(uploadNameOrOwn(name)).toBe("shared-memo-probe：1.jpg")
		expect(mockParseName).not.toHaveBeenCalled()
	})
})
