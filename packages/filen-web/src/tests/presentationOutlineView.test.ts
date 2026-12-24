import { describe, expect, it } from "vitest"
import { outlineEditBody, outlineLines, type TextBody } from "@filen/office/core/presentation"
import type { CommandResult } from "@filen/office/dom/presentation"
import { createTextDrafts } from "@/features/presentation/lib/textDrafts"
import { OUTLINE_ESCAPE, OUTLINE_MARK, outlineFieldLines, outlineFieldText, outlineIndent } from "@/features/presentation/lib/outlineView"

// The Outline view's fields: a placeholder's lines as text (a tab per level, a line break as its mark) and back, and Tab
// and Shift+Tab on the lines selected.

describe("the outline fields", () => {
	it("writes a body's levels as tabs and its line breaks as marks, and reads them back", () => {
		const lines = [
			{ text: "Point", level: 0 },
			{ text: "Two\vlines", level: 2 }
		]
		const text = outlineFieldText(lines, true)

		expect(text).toBe(`Point\n\t\tTwo${OUTLINE_MARK}lines`)
		expect(outlineFieldLines(text, true)).toEqual(lines)
	})

	it("shows no level in a title, and keeps its tabs as text", () => {
		expect(outlineFieldText([{ text: "Title", level: 1 }], false)).toBe("Title")
		expect(outlineFieldLines("\tTitle", false)).toEqual([{ text: "\tTitle", level: 0 }])
	})

	it("reads back text that looks like its markup as it is", () => {
		const lines = [
			{ text: "\tLeading tab", level: 0 },
			{ text: "\t\tTwo tabs", level: 1 },
			{ text: `A ${OUTLINE_MARK} arrow\vthen a break`, level: 0 },
			{ text: "Line\nfeed and\rreturn", level: 2 },
			{ text: `Joiner${OUTLINE_ESCAPE}`, level: 0 },
			{ text: "Middle\ttab", level: 0 }
		]

		for (const levels of [true, false]) {
			const field = outlineFieldText(lines, levels)

			expect(field.split("\n")).toHaveLength(lines.length)
			expect(outlineFieldLines(field, levels)).toEqual(levels ? lines : lines.map(line => ({ ...line, level: 0 })))
		}

		// A Tab on the line keeps its own leading tab as text.
		const indented = outlineIndent(outlineFieldText([lines[0] ?? { text: "", level: 0 }], true), 0, 0, 1)

		expect(outlineFieldLines(indented?.value ?? "", true)).toEqual([{ text: "\tLeading tab", level: 1 }])
	})

	it("leaves a paragraph starting with a tab alone when another line changes", () => {
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: {}, runs: [{ kind: "r", text: "\tIndented by a tab", rPr: {} }] },
				{ pPr: {}, runs: [{ kind: "r", text: `Arrow ${OUTLINE_MARK} kept`, rPr: {} }] },
				{ pPr: {}, runs: [{ kind: "r", text: "Edited", rPr: {} }] }
			]
		}
		const field = outlineFieldText(outlineLines(body), true)
		const edited = outlineEditBody(body, outlineFieldLines(field.replace("Edited", "Edited again"), true), { levels: true })

		expect(edited?.paragraphs.slice(0, 2)).toEqual(body.paragraphs.slice(0, 2))
		expect(outlineLines(edited).map(line => line.text)).toEqual(["\tIndented by a tab", `Arrow ${OUTLINE_MARK} kept`, "Edited again"])
		expect(outlineEditBody(body, outlineFieldLines(field, true), { levels: true })).toBeUndefined()
	})

	it("reads at most the deepest level from tabs", () => {
		expect(outlineFieldLines("\t".repeat(10) + "x", true)).toEqual([{ text: "\t\tx", level: 8 }])
	})
})

describe("the outline fields' text on its way", () => {
	it("is waited for by a send with nothing more to send, which answers as it did", async () => {
		for (const ok of [true, false]) {
			const drafts = createTextDrafts()
			const answer = Promise.withResolvers<CommandResult>()
			const unsent = [answer.promise]
			const order: string[] = []

			drafts.hold(() => unsent.pop())
			drafts.hold(() => undefined)

			const first = drafts.send()?.then(taken => order.push(`first ${String(taken)}`))
			const second = drafts.send()?.then(taken => order.push(`second ${String(taken)}`))

			expect(second).toBeDefined()
			answer.resolve(ok ? { ok, revision: 2, dirty: true } : { ok, refusal: "locked" })
			await Promise.all([first, second])
			expect(order).toEqual([`first ${String(ok)}`, `second ${String(ok)}`])
			expect(drafts.send()).toBeUndefined()
		}
	})
})

describe("Tab in an outline field", () => {
	it("demotes the line the caret is in, the caret following its text", () => {
		expect(outlineIndent("One\nTwo", 5, 5, 1)).toEqual({ value: "One\n\tTwo", start: 6, end: 6 })
		expect(outlineIndent("One", 0, 0, 1)).toEqual({ value: "\tOne", start: 1, end: 1 })
	})

	it("demotes and promotes every line the selection touches, not the one after a selected break", () => {
		expect(outlineIndent("One\nTwo\nThree", 1, 6, 1)).toEqual({ value: "\tOne\n\tTwo\nThree", start: 2, end: 8 })
		expect(outlineIndent("One\nTwo\nThree", 0, 4, 1)).toEqual({ value: "\tOne\nTwo\nThree", start: 1, end: 5 })
		expect(outlineIndent("\tOne\n\tTwo\nThree", 0, 14, -1)).toEqual({ value: "One\nTwo\nThree", start: 0, end: 12 })
	})

	it("changes nothing past the limits, so Tab leaves the field", () => {
		expect(outlineIndent("One", 1, 1, -1)).toBeUndefined()
		expect(outlineIndent(`${"\t".repeat(8)}Deep`, 9, 9, 1)).toBeUndefined()
		expect(outlineIndent("\nTwo", 0, 0, -1)).toBeUndefined()
	})
})
