import { describe, expect, it } from "vitest"
import { RevisionView, TrackedLook } from "@filen/office/core/docx"
import { ALL_REVISION_MARKS } from "../core/docx/layout/styles"
import { buildDocx } from "./docxSynthetic"
import { layOut, pageLines } from "./layoutFixtures"

// Tracked changes in the Markup view are drawn in their author's colour: text styles carry the author.

describe("revision authors in text styles", () => {
	it("gives each author's insertions and deletions their own colour slot", async () => {
		const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
		const deleted = (text: string): string => `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`
		const body =
			`<w:p>${run("Kept ")}<w:ins w:id="1" w:author="Ada" w:date="2026-01-01T00:00:00Z">${run("added by Ada ")}</w:ins>` +
			`<w:del w:id="2" w:author="Grace" w:date="2026-01-01T00:00:00Z">${deleted("removed by Grace ")}</w:del>` +
			`<w:ins w:id="3" w:author="Ada" w:date="2026-01-01T00:00:00Z">${run("Ada again")}</w:ins><w:ins w:id="4">${run(" anonymous")}</w:ins></w:p>`
		const layout = await layOut(buildDocx({ body }), { view: RevisionView.Markup })
		const slots = new Map<number, Set<number>>()

		layout.styleInfo.forEach(info => {
			if (info.revision === TrackedLook.NONE) return

			const set = slots.get(info.revision) ?? new Set<number>()

			set.add(info.author)
			slots.set(info.revision, set)
		})

		// Ada first (slot 1), Grace next (2), a change without an author in the last slot (8).
		expect([...(slots.get(TrackedLook.INSERTED) ?? [])].sort()).toEqual([1, 8])
		expect([...(slots.get(TrackedLook.DELETED) ?? [])]).toEqual([2])
	})
})

describe("revision marks (Show Markup)", () => {
	const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
	const deleted = (text: string): string => `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`
	const body =
		`<w:p>${run("Kept ")}<w:ins w:id="1" w:author="Ada" w:date="2026-01-01T00:00:00Z">${run("added by Ada ")}</w:ins>` +
		`<w:del w:id="2" w:author=" Grace " w:date="2026-01-01T00:00:00Z">${deleted("removed by Grace")}</w:del></w:p>`
	const looks = (layout: { readonly styleInfo: readonly { readonly revision: number }[] }): Set<number> =>
		new Set(layout.styleInfo.map(info => info.revision).filter(look => look !== TrackedLook.NONE))
	const text = (layout: Awaited<ReturnType<typeof layOut>>): string =>
		pageLines(layout, 0)
			.map(line => line.text)
			.join("")

	it("lays out a hidden reviewer's changes unmarked, the deleted text kept", async () => {
		const layout = await layOut(buildDocx({ body }), {
			view: RevisionView.Markup,
			marks: { insertionsDeletions: true, hiddenAuthors: new Set(["Grace"]) }
		})

		expect(looks(layout)).toEqual(new Set([TrackedLook.INSERTED]))
		expect(text(layout)).toContain("removed by Grace")
	})

	it("marks nothing with insertions and deletions off, and marks again once switched back", async () => {
		const layout = await layOut(buildDocx({ body }), {
			view: RevisionView.Markup,
			marks: { insertionsDeletions: false, hiddenAuthors: new Set() }
		})

		expect(looks(layout).size).toBe(0)
		expect(layout.setRevisionMarks(ALL_REVISION_MARKS)).toBe(0)

		await layout.continue()

		expect(looks(layout)).toEqual(new Set([TrackedLook.INSERTED, TrackedLook.DELETED]))
	})

	it("keeps marks for a later Markup view without laying out another view again", async () => {
		const layout = await layOut(buildDocx({ body }), { view: RevisionView.Final })

		expect(layout.setRevisionMarks({ insertionsDeletions: false, hiddenAuthors: new Set() })).toBe(-1)
	})
})
