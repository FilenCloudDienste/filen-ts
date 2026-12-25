// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { FragmentKind } from "../core/text/index"
import type { DocxPageData } from "../dom/docx/protocol"
import { DOCX_MARK_LABELS, paintMarks } from "../react/docx/paint/marks"
import { paintPage, patchPage } from "../react/docx/paint/page"
import type { DocxTables } from "../react/docx/store"
import { FIXTURE_TABLES, fixturePage, objectFragment, paragraph, text, type FixtureLine } from "./docxPageFixture"

// A link split over tabs, formats and lines is one link to keyboards and screen readers: its first painted piece on
// the page, named by the whole text. The other pieces stay clickable.

const TABLES: DocxTables = {
	...FIXTURE_TABLES,
	links: [{ kind: "external", href: "https://a.example", tooltip: "Tip" }]
}

// linkInts: source, text start, text end, link.
function page(sources: readonly string[], lines: readonly FixtureLine[], links: readonly number[]): DocxPageData {
	return { ...fixturePage({ sources, lines }), linkCount: links.length / 4, linkInts: Int32Array.from(links) }
}

const tab = (at: number): ReturnType<typeof text> => text(at, at + 1, 96, FragmentKind.TAB)
const paint = (data: DocxPageData): HTMLElement => paintPage(data, { document, tables: TABLES }).root
const stops = (root: HTMLElement): (readonly [string, string | null])[] =>
	[...root.querySelectorAll<HTMLElement>("[tabindex]")].map(element => {
		expect(element.getAttribute("role")).toBe("link")
		expect(element.tabIndex).toBe(0)

		return [element.textContent, element.getAttribute("aria-label")]
	})

describe("links on a painted page", () => {
	it("makes one stop of a table of contents entry, its other pieces clickable", () => {
		const entry = "1\tIntroduction\t5"
		const root = paint(page([entry], [paragraph(100, 0, 16, [text(0, 1), tab(1), text(2, 14), tab(14), text(15, 16)])], [0, 0, 16, 0]))
		const pieces = [...root.querySelectorAll<HTMLElement>("[data-fo-link]")]

		expect(stops(root)).toEqual([["1", "1 Introduction 5"]])
		expect(pieces.map(piece => piece.textContent)).toEqual(["1", "Introduction", "5"])
		expect(pieces.map(piece => piece.title)).toEqual(["Tip", "Tip", "Tip"])
		expect(root.querySelectorAll("[role]")).toHaveLength(1)
	})

	it("makes one stop of a link wrapped over lines, and leaves a link of one piece unnamed", () => {
		const content = "see the full report here"
		const root = paint(
			page(
				[content, "short"],
				[
					{ top: 100, source: 0, start: 0, end: 13, fragments: [text(0, 12)] },
					{ top: 120, source: 0, start: 13, end: 24, fragments: [text(13, 24)] },
					paragraph(140, 1, 5)
				],
				[0, 4, 19, 0, 1, 0, 5, 0]
			)
		)

		expect(stops(root)).toEqual([
			["the full", "the full report"],
			["short", null]
		])
	})

	it("finds the first painted piece of a link starting with a tab, a swallowed space or an object", () => {
		const root = paint(
			page(
				["\tafter", "a  b", "\ufffcpicture"],
				[
					paragraph(100, 0, 6, [tab(0), text(1, 6)]),
					{ top: 120, source: 1, start: 0, end: 3, fragments: [text(0, 1)] },
					{ top: 140, source: 1, start: 3, end: 4, fragments: [text(3, 4)] },
					paragraph(160, 2, 8, [objectFragment(0, 7), text(1, 8)])
				],
				[0, 0, 6, 0, 1, 1, 4, 0, 2, 0, 8, 0]
			)
		)

		expect(stops(root)).toEqual([
			["after", null],
			["b", null],
			["picture", null]
		])
	})

	it("takes the first piece of the text, not of the line, in right-to-left lines", () => {
		const root = paint(page(["abcd"], [paragraph(100, 0, 4, [text(2, 4, 96), text(0, 2, 112)])], [0, 0, 4, 0]))

		expect(stops(root)).toEqual([["ab", "abcd"]])
	})

	it("keeps separate links to one target apart", () => {
		const root = paint(page(["ab"], [paragraph(100, 0, 2)], [0, 0, 1, 0, 0, 1, 2, 0]))

		expect(stops(root)).toEqual([
			["a", null],
			["b", null]
		])
	})

	it("gives a link continued from the page before a stop with its whole name", () => {
		const root = paint(page(["one two"], [{ top: 100, source: 0, start: 4, end: 7, fragments: [text(4, 7)] }], [0, 0, 7, 0]))

		expect(stops(root)).toEqual([["two", "one two"]])
	})

	it("patches lines whose text stays while the link's stop or name changes", () => {
		const context = { document, tables: TABLES }
		const wrapped = (first: string, start: number): DocxPageData =>
			page(
				[`${first} second`],
				[
					{ top: 100, source: 0, start: 0, end: 6, fragments: [text(0, 5)] },
					{ top: 120, source: 0, start: 6, end: 12, fragments: [text(6, 12)] }
				],
				[0, start, 12, 0]
			)
		// The link's start moves from the second line to the first: the second line's piece is no stop any more.
		const extended = patchPage(paintPage(wrapped("first", 6), context), wrapped("first", 0), context).painted

		expect(extended.root.innerHTML).toBe(paint(wrapped("first", 0)).innerHTML)
		expect(stops(extended.root)).toEqual([["first", "first second"]])

		// Its second line's text changes: the first line keeps its text but not its name.
		const renamed = page(
			["first thirds"],
			[
				{ top: 100, source: 0, start: 0, end: 6, fragments: [text(0, 5)] },
				{ top: 120, source: 0, start: 6, end: 12, fragments: [text(6, 12)] }
			],
			[0, 0, 12, 0]
		)

		expect(stops(patchPage(extended, renamed, context).painted.root)).toEqual([["first", "first thirds"]])
	})

	it("leaves nothing of a link on the copies formatting marks are drawn on", () => {
		const painted = paintPage(page(["a b\tc"], [paragraph(100, 0, 5, [text(0, 3), tab(3), text(4, 5)])], [0, 0, 5, 0]), {
			document,
			tables: TABLES
		})
		const layer = paintMarks(painted, { document, tables: TABLES, labels: DOCX_MARK_LABELS })

		expect(stops(painted.root)).toEqual([["a b", "a b c"]])
		expect(layer.querySelector(".fo-docx-mark-copy")).not.toBeNull()
		expect(layer.querySelector("[aria-label], [tabindex], [role], [data-fo-link]")).toBeNull()
	})
})
