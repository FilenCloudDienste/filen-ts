import { describe, expect, it } from "vitest"
import { conflictCopyName, conflictCopyStamp, decideRevision, isRevisionOf, PushEchoes, settleHeldRevisions } from "@filen/shared"

describe("isRevisionOf", () => {
	const v1 = { uuid: "v1", stableUuid: "lineage" }

	it("follows the file by its stable id, not its uuid", () => {
		expect(isRevisionOf(v1, { uuid: "v2", stableUuid: "lineage" })).toBe(true)
		expect(isRevisionOf(v1, { uuid: "v2", stableUuid: "other" })).toBe(false)
	})

	it("is not a revision when the version is the one already shown (its own save, or a repeat)", () => {
		expect(isRevisionOf(v1, { uuid: "v1", stableUuid: "lineage" })).toBe(false)
	})

	it("falls back to the replaced uuid for a file listed without a stable id", () => {
		expect(isRevisionOf({ uuid: "v1", stableUuid: undefined }, { uuid: "v2", stableUuid: undefined, previousUuid: "v1" })).toBe(true)
		expect(isRevisionOf({ uuid: "v1", stableUuid: undefined }, { uuid: "v2", stableUuid: undefined })).toBe(false)
	})
})

describe("decideRevision", () => {
	const base = { current: true, dirty: false, saving: false, keptOver: undefined, revisionUuid: "v2" }

	it("shows a revision of something off screen without a word", () => {
		expect(decideRevision({ ...base, current: false, dirty: true, saving: true })).toEqual({ type: "show", announce: false })
	})

	it("shows and announces a revision of a clean file on screen", () => {
		expect(decideRevision(base)).toEqual({ type: "show", announce: true })
	})

	it("asks over unsaved edits", () => {
		expect(decideRevision({ ...base, dirty: true })).toEqual({ type: "ask" })
	})

	it("holds a revision while the editor's own save is in flight, as it may be that save's echo", () => {
		expect(decideRevision({ ...base, dirty: true, saving: true })).toEqual({ type: "hold" })
	})

	it("does not ask twice about the revision the user kept their edits over", () => {
		expect(decideRevision({ ...base, dirty: true, keptOver: "v2" })).toEqual({ type: "ignore" })
		expect(decideRevision({ ...base, dirty: true, keptOver: "v1" })).toEqual({ type: "ask" })
	})
})

describe("settleHeldRevisions", () => {
	const uuidOf = (revision: string) => revision

	it("drops the save's own echo", () => {
		expect(settleHeldRevisions(["mine"], "mine", uuidOf)).toEqual({ replaced: false, newer: [] })
	})

	it("reports the versions the save went over, and keeps the ones after it", () => {
		expect(settleHeldRevisions(["theirs", "mine", "later"], "mine", uuidOf)).toEqual({ replaced: true, newer: ["later"] })
	})

	it("counts every held version as replaced while the echo has not arrived", () => {
		expect(settleHeldRevisions(["theirs"], "mine", uuidOf)).toEqual({ replaced: true, newer: [] })
		expect(settleHeldRevisions([], "mine", uuidOf)).toEqual({ replaced: false, newer: [] })
	})

	it("keeps every held version after a failed save, which made nothing", () => {
		expect(settleHeldRevisions(["theirs", "later"], null, uuidOf)).toEqual({ replaced: false, newer: ["theirs", "later"] })
	})
})

describe("conflictCopyName", () => {
	const label = ({ base, date, ext }: { base: string; date: string; ext: string }) => `${base} (conflicted copy ${date})${ext}`
	const at = new Date(2026, 8, 27, 9, 5)

	it("stamps the time without colons", () => {
		expect(conflictCopyStamp(at)).toBe("2026-09-27 09-05")
	})

	it("names the copy after the file and the time, keeping the extension as written", async () => {
		expect(await conflictCopyName("Notes.MD", at, label, () => Promise.resolve(false))).toBe(
			"Notes (conflicted copy 2026-09-27 09-05).MD"
		)
		expect(await conflictCopyName("Makefile", at, label, () => Promise.resolve(false))).toBe(
			"Makefile (conflicted copy 2026-09-27 09-05)"
		)
		expect(await conflictCopyName(".env", at, label, () => Promise.resolve(false))).toBe(".env (conflicted copy 2026-09-27 09-05)")
	})

	it("counts up while the name is taken", async () => {
		const taken = new Set(["a (conflicted copy 2026-09-27 09-05).txt", "a (conflicted copy 2026-09-27 09-05 2).txt"])

		expect(await conflictCopyName("a.txt", at, label, name => Promise.resolve(taken.has(name)))).toBe(
			"a (conflicted copy 2026-09-27 09-05 3).txt"
		)
	})

	const free = () => Promise.resolve(false)
	const utf8Bytes = (value: string) => new TextEncoder().encode(value).length

	it("cuts the base of a long name to stay within 255 bytes, keeping the time and the extension", async () => {
		const suffix = " (conflicted copy 2026-09-27 09-05).txt"

		// One byte over the longest name that fits whole.
		expect(await conflictCopyName(`${"a".repeat(216)}.txt`, at, label, free)).toBe(`${"a".repeat(216)}${suffix}`)
		expect(await conflictCopyName(`${"a".repeat(217)}.txt`, at, label, free)).toBe(`${"a".repeat(216)}${suffix}`)
		expect(await conflictCopyName(`${"a".repeat(251)}.txt`, at, label, free)).toBe(`${"a".repeat(216)}${suffix}`)
		expect(await conflictCopyName(`${"文".repeat(83)}.txt`, at, label, free)).toBe(`${"文".repeat(72)}${suffix}`)
	})

	it("measures the label as it is worded", async () => {
		const wide = ({ base, date, ext }: { base: string; date: string; ext: string }) => `${base}（競合コピー ${date}）${ext}`
		const named = await conflictCopyName(`${"文".repeat(83)}.txt`, at, wide, free)

		expect(utf8Bytes(named)).toBeLessThanOrEqual(255)
		expect(utf8Bytes(named)).toBeGreaterThan(252)
		expect(named.endsWith("文（競合コピー 2026-09-27 09-05）.txt")).toBe(true)
	})

	it("never splits a surrogate pair", async () => {
		const named = await conflictCopyName(`a${"\u{1F600}".repeat(62)}.txt`, at, label, free)

		expect(named).toBe(`a${"\u{1F600}".repeat(53)} (conflicted copy 2026-09-27 09-05).txt`)
	})

	it("folds an extension that leaves no room for the base into it", async () => {
		const named = await conflictCopyName(`a.${"b".repeat(250)}`, at, label, free)

		expect(named).toBe(`a.${"b".repeat(218)} (conflicted copy 2026-09-27 09-05)`)
	})

	it("cuts from the whole base again for each counter", async () => {
		const seen: string[] = []
		const named = await conflictCopyName(`${"a".repeat(251)}.txt`, at, label, candidate => {
			seen.push(candidate)

			return Promise.resolve(seen.length < 12)
		})

		expect(named).toBe(`${"a".repeat(213)} (conflicted copy 2026-09-27 09-05 12).txt`)
		expect(new Set(seen).size).toBe(12)
		expect(seen.every(candidate => utf8Bytes(candidate) === 255)).toBe(true)
	})

	it("measures the composed form, which is the one stored", async () => {
		// 3 bytes each decomposed, 2 composed.
		expect(await conflictCopyName(`${"e\u0301".repeat(108)}.txt`, at, label, free)).toBe(
			`${"\u00e9".repeat(108)} (conflicted copy 2026-09-27 09-05).txt`
		)
	})
})

describe("PushEchoes", () => {
	it("forgets a push whose write failed, and only that one", () => {
		const echoes = new PushEchoes()

		echoes.remember("a", "h1")
		echoes.remember("a", "h2")
		echoes.forget("a", "h2")
		echoes.forget("b", "h1")

		expect(echoes.isOwn("a", "h2")).toBe(false)
		expect(echoes.isOwn("a", "h1")).toBe(true)
	})

	it("recognises what was pushed, per item, and forgets the oldest past the cap", () => {
		const echoes = new PushEchoes(2)

		echoes.remember("a", "h1")
		echoes.remember("a", "h2")
		echoes.remember("a", "h3")

		expect(echoes.isOwn("a", "h1")).toBe(false)
		expect(echoes.isOwn("b", "h3")).toBe(false)
		expect(echoes.isOwn("a", "h3")).toBe(true)

		echoes.remember("a", "h4")
		echoes.clear()

		expect(echoes.isOwn("a", "h4")).toBe(false)
	})

	it("takes each push's echo once, so a revert saved on another device to content pushed here is not an echo", () => {
		const echoes = new PushEchoes()

		echoes.remember("a", "c1")
		echoes.remember("a", "c0")

		expect(echoes.isOwn("a", "c1")).toBe(true)
		expect(echoes.isOwn("a", "c0")).toBe(true)
		// Another device of the account saves c1 again.
		expect(echoes.isOwn("a", "c1")).toBe(false)
	})

	it("consumes the pushes older than the echo that matched, whose own echoes never came", () => {
		const echoes = new PushEchoes()

		echoes.remember("a", "c0")
		echoes.remember("a", "c1")
		echoes.remember("a", "c2")

		expect(echoes.isOwn("a", "c1")).toBe(true)
		expect(echoes.isOwn("a", "c0")).toBe(false)
		expect(echoes.isOwn("a", "c2")).toBe(true)
	})

	it("matches the oldest of two identical pushes first, leaving the newer one for its own echo", () => {
		const echoes = new PushEchoes()

		echoes.remember("a", "c1")
		echoes.remember("a", "c1")

		expect(echoes.isOwn("a", "c1")).toBe(true)
		expect(echoes.isOwn("a", "c1")).toBe(true)
		expect(echoes.isOwn("a", "c1")).toBe(false)
	})

	it("reports a push pending until its echo is heard, its write is forgotten, or the registry is cleared", () => {
		const echoes = new PushEchoes()

		expect(echoes.hasPending("a")).toBe(false)

		echoes.remember("a", "c0")
		echoes.remember("a", "c1")

		expect(echoes.hasPending("a")).toBe(true)
		expect(echoes.hasPending("b")).toBe(false)
		// Peeking consumes nothing.
		expect(echoes.hasPending("a")).toBe(true)

		expect(echoes.isOwn("a", "c0")).toBe(true)
		expect(echoes.hasPending("a")).toBe(true)
		expect(echoes.isOwn("a", "c1")).toBe(true)
		expect(echoes.hasPending("a")).toBe(false)

		echoes.remember("a", "c2")
		echoes.forget("a", "c2")

		expect(echoes.hasPending("a")).toBe(false)

		echoes.remember("a", "c3")
		echoes.clear()

		expect(echoes.hasPending("a")).toBe(false)
	})

	it("tells whether some content was pushed and not heard back, without taking its echo", () => {
		const echoes = new PushEchoes()

		echoes.remember("a", "c0")
		echoes.remember("a", "c1")

		expect(echoes.hasPushed("a", "c1")).toBe(true)
		expect(echoes.hasPushed("a", "c2")).toBe(false)
		expect(echoes.hasPushed("b", "c0")).toBe(false)
		expect(echoes.isOwn("a", "c0")).toBe(true)
		expect(echoes.hasPushed("a", "c0")).toBe(false)
		expect(echoes.isOwn("a", "c1")).toBe(true)
	})
})
