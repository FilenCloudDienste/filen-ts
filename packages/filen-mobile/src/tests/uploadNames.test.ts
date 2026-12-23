import { vi, describe, it, expect } from "vitest"

vi.mock("@filen/sdk-rs", async () => {
	const { parseName, encodeName } = await import("@/tests/mocks/sdkName")

	return { parseName, encodeName }
})

import { canonicalRemoteName, uploadName, uploadNameOrOwn, uploadNameSettler } from "@/lib/uploadNames"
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

describe("uploadNameSettler", () => {
	it("keeps free names, and numbers repeated ones past the names the batch and the directory hold", () => {
		const names = ["a.txt", "A.TXT", "a (1).txt"]
		const settle = uploadNameSettler({ names, held: new Set(["a (2).txt"]), replace: new Set() })

		expect(names.map(settle)).toEqual(["a.txt", "A (3).TXT", "a (1).txt"])
	})

	it("collides across NFC and NFD", () => {
		const names = ["Caf\u00e9.txt", "Cafe\u0301.txt"]
		const settle = uploadNameSettler({ names, held: new Set(), replace: new Set() })

		expect(names.map(settle)).toEqual(["Caf\u00e9.txt", "Caf\u00e9 (1).txt"])
	})

	it("numbers a held name unless it is to be replaced, which one file does", () => {
		const names = ["a.txt", "b.txt", "b.txt"]
		const settle = uploadNameSettler({ names, held: new Set(["a.txt", "b.txt"]), replace: new Set(["b.txt"]) })

		expect(names.map(settle)).toEqual(["a (1).txt", "b.txt", "b (1).txt"])
	})

	it("sees names taken since it was made", () => {
		const held = new Set<string>()
		const settle = uploadNameSettler({ names: ["a.txt", "a.txt"], held, replace: new Set() })

		expect(settle("a.txt")).toBe("a.txt")

		held.add("a (1).txt")

		expect(settle("a.txt")).toBe("a (2).txt")
	})

	it("numbers a name that was not expected, a conversion that failed onto a held one", () => {
		const settle = uploadNameSettler({ names: ["IMG.jpg"], held: new Set(["img.heic"]), replace: new Set() })

		expect(settle("IMG.heic")).toBe("IMG (1).heic")
	})
})
