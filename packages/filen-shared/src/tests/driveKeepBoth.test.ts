import { describe, it, expect } from "vitest"
import {
	driveKeepBothName,
	editedCopyName,
	ellipsizedUtf8,
	findNameConflicts,
	nameCollisionKey,
	nestedPolicyOf,
	resolveNames,
	type HeldName
} from "@filen/shared"

function keys(...names: string[]): Set<string> {
	return new Set(names.map(nameCollisionKey))
}

function utf8Bytes(value: string): number {
	return new TextEncoder().encode(value).length
}

// Cases mirror sdk-rs fs/name/keep_both/tests.rs.
describe("driveKeepBothName", () => {
	it("keeps a free name", () => {
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys("other.txt") })).toBe("a.txt")
		expect(driveKeepBothName({ name: "dir", isDirectory: true, taken: keys() })).toBe("dir")
	})

	it("numbers a clashing name from (1), as the SDK does", () => {
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys("a.txt") })).toBe("a (1).txt")
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys("a.txt", "a (1).txt", "a (2).txt") })).toBe("a (3).txt")
		expect(driveKeepBothName({ name: "docs", isDirectory: true, taken: keys("docs") })).toBe("docs (1)")
	})

	it("collides case-insensitively and across NFC/NFD", () => {
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys("A.TXT") })).toBe("a (1).txt")
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys("A.TXT", "A (1).txt") })).toBe("a (2).txt")
		expect(driveKeepBothName({ name: "Café.txt", isDirectory: false, taken: keys("café.txt") })).toBe("Café (1).txt")
	})

	it("continues an existing counter", () => {
		expect(driveKeepBothName({ name: "a (1).txt", isDirectory: false, taken: keys("a (1).txt") })).toBe("a (2).txt")
		expect(driveKeepBothName({ name: "photos (9)", isDirectory: true, taken: keys("photos (9)") })).toBe("photos (10)")
		expect(driveKeepBothName({ name: "a (x).txt", isDirectory: false, taken: keys("a (x).txt") })).toBe("a (x) (1).txt")
		expect(driveKeepBothName({ name: "(1).txt", isDirectory: false, taken: keys("(1).txt") })).toBe("(1) (1).txt")
		expect(driveKeepBothName({ name: "a(1).txt", isDirectory: false, taken: keys("a(1).txt") })).toBe("a(1) (1).txt")
	})

	it("treats a counter that cannot grow as part of the stem", () => {
		const max = "a (18446744073709551615).txt"

		expect(driveKeepBothName({ name: max, isDirectory: false, taken: keys(max) })).toBe("a (18446744073709551615) (1).txt")
	})

	it("keeps only a file's last extension apart, a dotfile and a directory whole", () => {
		expect(driveKeepBothName({ name: "a.tar.gz", isDirectory: false, taken: keys("a.tar.gz") })).toBe("a.tar (1).gz")
		expect(driveKeepBothName({ name: "Makefile", isDirectory: false, taken: keys("Makefile") })).toBe("Makefile (1)")
		expect(driveKeepBothName({ name: ".bashrc", isDirectory: false, taken: keys(".bashrc") })).toBe(".bashrc (1)")
		expect(driveKeepBothName({ name: "my.folder", isDirectory: true, taken: keys("my.folder") })).toBe("my.folder (1)")
	})

	it("cuts a long base at a character boundary to stay within 255 bytes", () => {
		const long = `${"é".repeat(125)}.txt`
		const renamed = driveKeepBothName({ name: long, isDirectory: false, taken: keys(long) })

		expect(utf8Bytes(renamed)).toBeLessThanOrEqual(255)
		expect(renamed.endsWith(" (1).txt")).toBe(true)
	})

	it("folds an extension that leaves no room for the base into it", () => {
		const huge = `a.${"x".repeat(253)}`
		const renamed = driveKeepBothName({ name: huge, isDirectory: false, taken: keys(huge) })

		expect(utf8Bytes(renamed)).toBeLessThanOrEqual(255)
		expect(renamed.startsWith("a.")).toBe(true)
		expect(renamed.endsWith(" (1)")).toBe(true)

		const emoji = `\u{1F600}.${"a".repeat(247)}`

		expect(driveKeepBothName({ name: emoji, isDirectory: false, taken: keys(emoji) })).toBe(`\u{1F600}.${"a".repeat(246)} (1)`)
	})
})

describe("editedCopyName", () => {
	it("skips taken names and keeps the extension", () => {
		expect(editedCopyName("a.txt", new Set())).toBe("a (edited copy).txt")
		expect(editedCopyName("a.txt", new Set(["a (edited copy).txt"]))).toBe("a (edited copy 2).txt")
		expect(editedCopyName("a.txt", keys("a (edited copy).txt", "a (edited copy 2).txt"))).toBe("a (edited copy 3).txt")
		expect(editedCopyName("a.tar.gz", new Set())).toBe("a.tar (edited copy).gz")
		expect(editedCopyName("Makefile", new Set())).toBe("Makefile (edited copy)")
		expect(editedCopyName(".env", new Set())).toBe(".env (edited copy)")
	})

	it("collides case-insensitively and across NFC/NFD", () => {
		expect(editedCopyName("A.TXT", keys("a (edited copy).txt"))).toBe("A (edited copy 2).TXT")
		expect(editedCopyName("Cafe\u0301.txt", keys("café (edited copy).txt"))).toBe("Café (edited copy 2).txt")
	})

	it("stays within 255 bytes by cutting the base", () => {
		const named = editedCopyName(`${"a".repeat(250)}.txt`, new Set())

		expect(utf8Bytes(named)).toBeLessThanOrEqual(255)
		expect(named.endsWith(" (edited copy).txt")).toBe(true)

		const wide = editedCopyName(`${"é".repeat(125)}.txt`, keys(`${"é".repeat(118)} (edited copy).txt`))

		expect(utf8Bytes(wide)).toBeLessThanOrEqual(255)
		expect(wide.endsWith(" (edited copy 2).txt")).toBe(true)
	})

	it("uses the random suffix when the names are unknowable, still skipping known ones", () => {
		expect(editedCopyName("a.txt", new Set(), "k3x9q")).toBe("a (edited copy k3x9q).txt")
		expect(editedCopyName("Makefile", new Set(), "k3x9q")).toBe("Makefile (edited copy k3x9q)")
		expect(editedCopyName("a.txt", keys("a (edited copy k3x9q).txt"), "k3x9q")).toBe("a (edited copy k3x9q 2).txt")
		expect(utf8Bytes(editedCopyName(`${"a".repeat(260)}.txt`, new Set(), "k3x9q"))).toBeLessThanOrEqual(255)
		expect(utf8Bytes(editedCopyName("a.txt", new Set(), "r".repeat(300)))).toBeLessThanOrEqual(255)
	})

	it("continues an edited copy's suffix instead of adding a second one", () => {
		expect(editedCopyName("a (edited copy).txt", new Set())).toBe("a (edited copy 2).txt")
		expect(editedCopyName("a (edited copy 3).txt", new Set())).toBe("a (edited copy 4).txt")
		expect(editedCopyName("a (edited copy 3).txt", keys("a (edited copy 4).txt"))).toBe("a (edited copy 5).txt")
		expect(editedCopyName("a (edited copy k3x9q).txt", new Set())).toBe("a (edited copy).txt")
		expect(editedCopyName("Makefile (Edited Copy)", new Set())).toBe("Makefile (edited copy 2)")
		expect(editedCopyName("a (edited copy) notes.txt", new Set())).toBe("a (edited copy) notes (edited copy).txt")
	})
})

describe("driveKeepBothName with a random suffix", () => {
	it("never takes the bare name and skips known names", () => {
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys(), random: "k3x9q" })).toBe("a (k3x9q).txt")
		expect(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys("a (k3x9q).txt"), random: "k3x9q" })).toBe(
			"a (k3x9q 2).txt"
		)
		expect(driveKeepBothName({ name: "my.docs", isDirectory: true, taken: keys(), random: "k3x9q" })).toBe("my.docs (k3x9q)")
	})

	it("stays within 255 bytes", () => {
		const long = `${"é".repeat(125)}.txt`

		expect(utf8Bytes(driveKeepBothName({ name: long, isDirectory: false, taken: keys(), random: "k3x9q" }))).toBeLessThanOrEqual(255)
		expect(
			utf8Bytes(driveKeepBothName({ name: "a.txt", isDirectory: false, taken: keys(), random: "r".repeat(300) }))
		).toBeLessThanOrEqual(255)
	})
})

describe("ellipsizedUtf8", () => {
	it("keeps a text that fits and marks a cut one, within the limit", () => {
		expect(ellipsizedUtf8("abcdef", 6)).toBe("abcdef")
		expect(ellipsizedUtf8("abcdefg", 6)).toBe("abc…")
		expect(ellipsizedUtf8("a\u{1F600}\u{1F600}", 8)).toBe("a\u{1F600}…")
	})
})

describe("name conflicts", () => {
	const held = new Map<string, HeldName>([
		["a.txt", { kind: "file", item: { data: { uuid: "own" } } }],
		["docs", { kind: "directory" }]
	])

	it("finds clashes with held names and within the batch, not an item with itself", () => {
		const candidates = [
			{ name: "A.txt", isDirectory: false, uuid: "own" },
			{ name: "a.txt", isDirectory: false, uuid: "other" },
			{ name: "Docs", isDirectory: true },
			{ name: "b.txt", isDirectory: false },
			{ name: "B.txt", isDirectory: false }
		]

		expect(findNameConflicts(candidates, held).map(({ index, existing }) => [index, existing])).toEqual([
			[1, "file"],
			[2, "directory"],
			[4, "file"]
		])
	})

	it("reads a merge's policy, one for every conflict or one per conflict", () => {
		expect(nestedPolicyOf({ choices: ["merge", "merge"], nested: "skip" }, 1)).toBe("skip")
		expect(nestedPolicyOf({ choices: ["merge", "merge"], nested: ["skip", "keepBoth"] }, 1)).toBe("keepBoth")
	})

	it("names Keep both clear of held names and of the batch's own", () => {
		const candidates = [
			{ name: "a.txt", isDirectory: false },
			{ name: "a (1).txt", isDirectory: false },
			{ name: "docs", isDirectory: true }
		]
		const conflicts = findNameConflicts(candidates, held)

		expect(resolveNames({ candidates, held, conflicts, answer: { choices: ["keepBoth", "skip"], nested: "keepBoth" } })).toEqual([
			{ action: "rename", name: "a (2).txt" },
			{ action: "keep", name: "a (1).txt" },
			{ action: "skip" }
		])
	})
})
