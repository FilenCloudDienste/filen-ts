import { afterEach, describe, expect, it, vi } from "vitest"
import type { DocxComments, EditAnnotationRevision, PagedEditor } from "@filen/office/core/docx/paged"
import {
	ReviewView,
	asideRoom,
	changeLabel,
	changeTitle,
	formatDescription,
	markupReviewers,
	pageBalloons,
	placeColumn,
	reviewColorName,
	threadAt,
	toggledMarkupKind,
	toggledReviewer,
	type ReviewPage,
	type ReviewTranslate
} from "@/features/preview/components/docxReview.logic"
import { DOCX_MARKUP_FILTER_ALL, type DocxMarkupFilter } from "@filen/office/dom/docx"
import { languageName } from "@/lib/i18n/languageNames"
import { preview } from "@/locales/en/preview"
import { fakeInstance } from "@/tests/support/fakeInstance"

const reviewers = vi.hoisted(() => ({ names: [] as string[], unnamed: false, joining: [] as string[] }))

// The view's annotation and comment stores, without a document: no comments, no tracked changes.
vi.mock("@filen/office/core/docx/paged", async () => {
	const actual = await vi.importActual<typeof import("@filen/office/core/docx/paged")>("@filen/office/core/docx/paged")

	return {
		...actual,
		EditAnnotations: class {
			readonly authors = reviewers

			readAuthors(): void {
				for (const name of reviewers.joining.splice(0)) reviewers.names.push(name)
			}

			subscribe(): () => void {
				return () => undefined
			}

			pageVersion(): number {
				return 0
			}

			read(): unknown {
				return {
					authors: [],
					unnamed: false,
					comments: [],
					revisions: [],
					rectPages: new Int32Array(0),
					rectFloats: new Float32Array(0)
				}
			}
		},
		docxComments: () => ({ version: 0, threads: () => [] })
	}
})

const CHANGE: EditAnnotationRevision = {
	kind: "formatting",
	target: "text",
	author: 1,
	date: "",
	text: "",
	properties: [],
	format: [],
	firstRect: 3,
	rectCount: 1,
	id: "9",
	story: 0
}
const FRAME = { index: 0, top: 16, left: 100, width: 816, height: 1056 }
// Two threads and a formatting change on page 0.
const PAGE: ReviewPage = {
	frame: FRAME,
	threads: [
		{ id: "1", x: 10, y: 100, height: 20, author: 0 },
		{ id: "3", x: 50, y: 300, height: 20, author: 1 }
	],
	changes: [{ revision: CHANGE, x: 60, y: 200, height: 20, author: 1 }],
	revisions: [CHANGE],
	boxes: new Float32Array(0),
	boxThreads: [],
	boxAuthors: new Int32Array(0),
	bars: new Float32Array(0),
	barX: 0
}
const SIZES = { estimate: 64, connector: 14, gap: 8, more: 28 }

describe("review layer logic", () => {
	it("lists a page's threads and formatting changes in anchor order, as the markup shows them", () => {
		const all = pageBalloons(PAGE, { comments: true, formatting: true }, null)

		expect(all.map(balloon => balloon.key)).toEqual(["c:1", "f:9", "c:3"])
		expect(all[1]?.revision).toBe(CHANGE)
		expect(pageBalloons(PAGE, { comments: true, formatting: false }, null).map(balloon => balloon.key)).toEqual(["c:1", "c:3"])
		expect(pageBalloons(PAGE, { comments: false, formatting: false }, null)).toEqual([])

		// The comment being composed takes its place among them.
		const composing = pageBalloons(PAGE, { comments: true, formatting: true }, { x: 5, y: 250, height: 20 })

		expect(composing.map(balloon => balloon.key)).toEqual(["c:1", "f:9", "new", "c:3"])
	})

	it("places balloons beside their anchors without overlapping, the active one at its anchor", () => {
		const balloons = pageBalloons(PAGE, { comments: true, formatting: true }, null)
		const heights = new Map([["c:1", 150]])
		const placed = placeColumn(balloons, FRAME, 1, heights, null, SIZES)

		expect(placed.shown).toBe(3)
		expect(placed.tops[0]).toBe(16 + 110 - 14)
		// The second starts below the first (150 high) whatever its anchor.
		expect(placed.tops[1]).toBeGreaterThanOrEqual((placed.tops[0] ?? 0) + 150 + 8)

		const active = placeColumn(balloons, FRAME, 1, heights, "f:9", SIZES)

		expect(active.tops[1]).toBe(16 + 210 - 14)
		expect(active.tops[0]).toBeLessThanOrEqual(16 + 210 - 14 - 8 - 150)
	})

	it("finds the room beside the narrowest gap of the pages in view", () => {
		expect(asideRoom([FRAME], 1600, 16)).toBe(1600 - 916 - 32)
		expect(asideRoom([FRAME, { ...FRAME, index: 1, left: 300 }], 1600, 16)).toBe(1600 - 1116 - 32)
		expect(asideRoom([], 1600, 16)).toBe(0)
		expect(asideRoom([FRAME], 900, 16)).toBe(0)
	})

	it("names changes as Word's balloons do", () => {
		expect(changeLabel({ kind: "insertion", target: "text" })).toBe("previewDocxChangeInserted")
		expect(changeLabel({ kind: "deletion", target: "text" })).toBe("previewDocxChangeDeleted")
		expect(changeLabel({ kind: "moveFrom", target: "text" })).toBe("previewDocxChangeMovedFrom")
		expect(changeLabel({ kind: "moveTo", target: "text" })).toBe("previewDocxChangeMovedTo")
		expect(changeLabel({ kind: "formatting", target: "paragraph" })).toBe("previewDocxFormatted")
		expect(changeLabel({ kind: "insertion", target: "paragraph" })).toBe("previewDocxChangeParagraphInserted")
		expect(changeLabel({ kind: "deletion", target: "paragraph" })).toBe("previewDocxChangeParagraphDeleted")
		expect(changeLabel({ kind: "deletion", target: "table" })).toBe("previewDocxChangeTableDeleted")
	})
})

// The English catalog, interpolated.
const t: ReviewTranslate = (key, values) => preview[key].replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ""))

describe("formatting changes in Word's words", () => {
	it("groups the font's changes and the indents, as Word's balloons do", () => {
		expect(
			formatDescription(
				[
					{ kind: "toggle", property: "bold", on: true },
					{ kind: "toggle", property: "italic", on: true }
				],
				t,
				"cm",
				"en-GB"
			)
		).toBe("Font: Bold, Italic")
		expect(formatDescription([{ kind: "indent", side: "left", twips: 567 }], t, "cm", "en-GB")).toBe("Indent: Left: 1 cm")
		expect(formatDescription([{ kind: "bidi", on: true }], t, "cm", "en-GB")).toBe("Right-to-left")
		expect(formatDescription([{ kind: "bidi", on: false }], t, "cm", "en-GB")).toBe("Left-to-right")
		expect(formatDescription([{ kind: "language", language: "en-GB" }], t, "cm", "en-US", "en")).toBe(languageName("en-GB", "en"))
		expect(formatDescription([{ kind: "language", language: null }], t, "cm", "en-US", "en")).toBe("No language")
		expect(formatDescription([{ kind: "noProof", on: true }], t, "cm", "en-GB")).toBe("Do not check spelling or grammar")
		expect(
			formatDescription(
				[
					{ kind: "language", language: "de-DE" },
					{ kind: "noProof", on: false }
				],
				t,
				"cm",
				"en-US",
				"en"
			)
		).toBe(`${languageName("de-DE", "en")}, Check spelling and grammar`)
		expect(
			formatDescription(
				[
					{
						kind: "tabs",
						stops: [
							{ position: 1440, alignment: "clear" },
							{ position: 2880, alignment: "decimal" }
						]
					}
				],
				t,
				"in",
				"en-US"
			)
		).toBe('Tab stops: Not at 1" + 2", Decimal')
		expect(formatDescription([{ kind: "tabs", stops: [] }], t, "in", "en-US")).toBe("Tab stops: as the style")
		expect(formatDescription([{ kind: "color", color: { kind: "rgb", rgb: "FF0000" } }], t, "cm", "en-GB")).toBe("Font color: Red")
		expect(
			formatDescription(
				[
					{ kind: "font", script: "default", name: "Arial", theme: null },
					{ kind: "size", script: "default", points: 12 },
					{ kind: "toggle", property: "bold", on: false },
					{ kind: "color", color: { kind: "theme", theme: "accent1", tint: 102 } },
					{ kind: "align", value: "center" },
					{ kind: "indent", side: "left", twips: 720 },
					{ kind: "indent", side: "hanging", twips: 360 },
					{ kind: "lineSpacing", rule: "auto", value: 276 },
					{ kind: "space", side: "before", points: 12 },
					{ kind: "space", side: "after", points: 3 },
					{ kind: "keepNext", on: true },
					{ kind: "outlineLevel", level: 2 }
				],
				t,
				"in",
				"en-US"
			)
		).toBe(
			'Font: (Default) Arial, 12 pt, Not Bold, Font color: Accent 1, lighter 60%, Centered, Indent: Left: 0.5", Hanging: 0.25", Line spacing: Multiple 1.15 li, Space Before: 12 pt, After: 3 pt, Keep with next, Level 2'
		)
		expect(
			formatDescription(
				[
					{ kind: "style", paragraph: true, name: "Heading 1" },
					{ kind: "list", list: "bullet", level: 1 },
					{ kind: "space", side: "after", points: "auto" },
					{ kind: "position", value: "baseline" }
				],
				t,
				"cm",
				"de-DE"
			)
		).toBe("Heading 1, Bulleted + Level: 1, Space After: Auto, Font: Not Superscript/ Subscript")
		expect(formatDescription([{ kind: "lineSpacing", rule: "exact", value: 250 }], t, "cm", "de-DE")).toBe(
			"Line spacing: Exactly 12,5 pt"
		)
	})

	it("names fonts by the characters they are for, theme fonts with their typeface", () => {
		expect(formatDescription([{ kind: "font", script: "default", name: "Calibri", theme: "body" }], t, "cm", "en-GB")).toBe(
			"Font: (Default) +Body (Calibri)"
		)
		expect(
			formatDescription(
				[
					{ kind: "font", script: "asian", name: "MS Mincho", theme: null },
					{ kind: "size", script: "complex", points: 20 },
					{ kind: "toggle", property: "hidden", on: true },
					{ kind: "underlineColor", color: { kind: "rgb", rgb: "FF0000" } }
				],
				t,
				"cm",
				"en-GB"
			)
		).toBe("Font: (Asian) MS Mincho, (Complex) 20 pt, Hidden, Underline color: Red")
	})

	it("words effects, scale, kerning and raised or lowered text in the font group", () => {
		expect(
			formatDescription(
				[
					{ kind: "toggle", property: "imprint", on: true },
					{ kind: "toggle", property: "shadow", on: false },
					{ kind: "scale", percent: 150 },
					{ kind: "kerning", points: 14 },
					{ kind: "raise", points: -3 }
				],
				t,
				"cm",
				"en-GB"
			)
		).toBe("Font: Engrave, Not Shadow, Character scale: 150%, Kern at 14 pt, Lowered by 3 pt")
		expect(
			formatDescription(
				[
					{ kind: "kerning", points: 0 },
					{ kind: "raise", points: 0 }
				],
				t,
				"cm",
				"en-GB"
			)
		).toBe("Font: Not Kern, Not Raised by / Lowered by")
	})

	it("names theme fonts by their slot, as Word does", () => {
		expect(
			formatDescription(
				[
					{ kind: "font", script: "asian", name: "DengXian", theme: "body" },
					{ kind: "font", script: "default", name: "Calibri", theme: "body" },
					{ kind: "font", script: "complex", name: null, theme: "headings" }
				],
				t,
				"cm",
				"en-GB"
			)
		).toBe("Font: (Asian) +Body Asian (DengXian), (Default) +Body (Calibri), (Complex) +Headings CS")
	})

	it("names colours as Word does", () => {
		expect(reviewColorName({ kind: "auto" }, t)).toBe("Auto")
		expect(reviewColorName({ kind: "rgb", rgb: "C00000" }, t)).toBe("Dark red")
		expect(reviewColorName({ kind: "rgb", rgb: "123456" }, t)).toBe("Custom Color(RGB(18,52,86))")
		expect(reviewColorName({ kind: "theme", theme: "text1", shade: 191 }, t)).toBe("Text 1, darker 25%")
	})

	it("titles a formatting change with what changed, a table's as Word does", () => {
		const base = { kind: "formatting", target: "text" } as const

		expect(changeTitle({ ...base, format: [{ kind: "toggle", property: "bold", on: true }] }, t)).toBe("Formatted: Font: Bold")
		expect(changeTitle({ ...base, format: [] }, t)).toBe("Formatted")
		expect(changeTitle({ kind: "formatting", target: "table", format: [] }, t)).toBe("Formatted Table")
		expect(changeTitle({ kind: "insertion", target: "text", format: [] }, t)).toBe("Inserted")
	})
})

describe("review view", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("knows the reviewers without a page, listing them anew only when one joins", () => {
		const frames: (() => void)[] = []

		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback))
		vi.stubGlobal("cancelAnimationFrame", vi.fn())
		reviewers.names = ["Alice", "Bob"]

		const view = new ReviewView(fakeInstance<PagedEditor>({}))
		const seeded = view.authors()
		const heard = vi.fn()
		const update = (): void => {
			view.subscribe(vi.fn())
			for (const callback of frames.splice(0)) callback()
		}

		expect(seeded).toEqual(["Alice", "Bob"])
		view.subscribe(heard)
		update()
		heard.mockClear()
		update()
		expect(view.authors()).toBe(seeded)
		expect(heard).not.toHaveBeenCalled()

		reviewers.joining.push("Cy")
		update()
		expect(view.authors()).toEqual(["Alice", "Bob", "Cy"])
		expect(seeded).toEqual(["Alice", "Bob"])
		expect(heard).toHaveBeenCalledOnce()
		reviewers.names = []
	})

	it("lets the scroller's observer go with the last listener and observes it again on the next", () => {
		const frames: (() => void)[] = []
		const observers: { readonly observe: ReturnType<typeof vi.fn>; readonly disconnect: ReturnType<typeof vi.fn> }[] = []

		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback))
		vi.stubGlobal("cancelAnimationFrame", vi.fn())
		vi.stubGlobal(
			"ResizeObserver",
			class {
				readonly observe = vi.fn()
				readonly disconnect = vi.fn()

				constructor() {
					observers.push(this)
				}
			}
		)

		const flush = (): void => {
			for (const callback of frames.splice(0)) callback()
		}
		const scroller = { clientWidth: 900, clientHeight: 700 }
		const page = { style: { top: "0px", left: "0px", width: "816px", height: "1056px" }, closest: () => scroller }
		const view = new ReviewView(fakeInstance<PagedEditor>())

		view.mount(0, page as unknown as HTMLElement)

		const unsubscribe = view.subscribe(() => undefined)

		flush()
		expect(observers).toHaveLength(1)
		expect(observers[0]?.observe).toHaveBeenCalledWith(scroller)

		unsubscribe()
		expect(observers[0]?.disconnect).toHaveBeenCalledTimes(1)

		view.subscribe(() => undefined)
		flush()
		expect(observers).toHaveLength(2)
		expect(observers[1]?.observe).toHaveBeenCalledWith(scroller)
	})
})

describe("Show Markup filter", () => {
	it("switches one kind of markup", () => {
		const off = toggledMarkupKind(DOCX_MARKUP_FILTER_ALL, "insertionsDeletions")

		expect(off).toEqual({ ...DOCX_MARKUP_FILTER_ALL, insertionsDeletions: false })
		expect(toggledMarkupKind(off, "insertionsDeletions")).toEqual(DOCX_MARKUP_FILTER_ALL)
	})

	it("lists each reviewer once by trimmed name, then comments and changes without an author", () => {
		expect(markupReviewers(["Ada", " Ada ", "Grace"], false)).toEqual(["Ada", "Grace"])
		expect(markupReviewers(["Ada", "Grace"], true)).toEqual(["Ada", "Grace", ""])
		expect(markupReviewers([], true)).toEqual([""])
	})

	it("finds only threads the filter shows at a position", () => {
		const threads = [
			{ id: "1", comment: { story: 0, author: "Ada" }, replies: [], done: false },
			{ id: "2", comment: { story: 0, author: "Grace" }, replies: [], done: false }
		]
		const anchors: Readonly<Record<string, { story: number; from: number; to: number; reference: number }>> = {
			"1": { story: 0, from: 0, to: 20, reference: 20 },
			"2": { story: 0, from: 5, to: 10, reference: 10 }
		}
		const comments = fakeInstance<DocxComments>({ threads: () => threads as never, anchor: (id: string) => anchors[id] })
		const noGrace: DocxMarkupFilter = { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Grace"]) }

		expect(threadAt(comments, 0, 7)).toBe("2")
		expect(threadAt(comments, 0, 7, noGrace)).toBe("1")
		expect(threadAt(comments, 0, 7, { ...DOCX_MARKUP_FILTER_ALL, comments: false })).toBeUndefined()
	})

	it("hides and shows one reviewer, and All Reviewers shows everyone or hides everyone", () => {
		const reviewers = ["Ada", "Grace"]
		const noGrace = toggledReviewer(DOCX_MARKUP_FILTER_ALL, reviewers, "Grace")

		expect([...noGrace.hiddenAuthors]).toEqual(["Grace"])
		expect(toggledReviewer(noGrace, reviewers, "Grace").hiddenAuthors.size).toBe(0)
		expect(toggledReviewer(noGrace, reviewers).hiddenAuthors.size).toBe(0)
		expect([...toggledReviewer(DOCX_MARKUP_FILTER_ALL, reviewers).hiddenAuthors]).toEqual(reviewers)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("hands the editor the filter's marks and tells listeners once per change", () => {
		vi.stubGlobal("requestAnimationFrame", () => 1)
		vi.stubGlobal("cancelAnimationFrame", vi.fn())

		const setRevisionMarks = vi.fn(() => true)
		const view = new ReviewView(fakeInstance<PagedEditor>({ setRevisionMarks }))
		const listener = vi.fn()
		const filter: DocxMarkupFilter = { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Ada"]) }

		view.subscribe(listener)
		view.setFilter(filter)
		view.setFilter(filter)

		expect(view.filter()).toBe(filter)
		expect(setRevisionMarks).toHaveBeenCalledTimes(1)
		expect(setRevisionMarks).toHaveBeenCalledWith(filter)
		expect(listener).toHaveBeenCalledTimes(1)
	})
})
