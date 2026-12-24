import { describe, expect, it } from "vitest"
import { editedTabStops } from "@filen/office/core/presentation"
import {
	MAX_TAB_STOPS,
	applyTextBoxPatch,
	commonBodyPr,
	isEmptyParagraphChange,
	isEmptyTextBoxPatch,
	paragraphForm,
	paragraphPatch,
	setTabStop,
	textBoxForm,
	textBoxPatch,
	withTypedTabStop,
	type TabStop
} from "@/features/presentation/components/ribbon/textDialogs.logic"

// The presentation editor's Paragraph dialog (a:pPr indents, spacing, line spacing, tab stops) and Text box dialog
// (a:bodyPr autofit, wrap, insets): what the fields show of the selection, and the patch only the changed fields make.

const INCH = 914_400

describe("the Paragraph dialog", () => {
	it("shows indents, spacing and tabs in the user's unit, a hanging indent as such", () => {
		const form = paragraphForm(
			[
				{
					marL: INCH / 2,
					indent: -INCH / 4,
					spcBef: { pts: 600 },
					spcAft: { pct: 20_000 },
					lnSpc: { pct: 150_000 },
					defTabSz: INCH,
					tabs: [{ pos: INCH, algn: "ctr" }]
				}
			],
			"in"
		)

		expect(form).toEqual({
			before: "0.5",
			special: "hanging",
			by: "0.25",
			spaceBefore: "6",
			spaceAfter: "",
			rule: "onePointFive",
			at: "",
			defaultTab: "1",
			tabs: [{ pos: INCH, algn: "ctr" }],
			tabsMixed: false
		})
		expect(paragraphForm([{ lnSpc: { pts: 1800 } }], "cm")).toMatchObject({ rule: "exactly", at: "18" })
		expect(paragraphForm([{ lnSpc: { pct: 90_000 } }], "cm")).toMatchObject({ rule: "multiple", at: "0.9" })
		expect(paragraphForm([{}], "cm")).toMatchObject({
			before: "",
			special: "none",
			spaceBefore: "0",
			spaceAfter: "0",
			rule: "single",
			tabs: [],
			tabsMixed: false
		})
	})

	it("shows spacing nothing sets as drawn, single and 0 pt, and empty only where the paragraphs draw it differently", () => {
		const drawn = { spaceBefore: "0", spaceAfter: "0", rule: "single", at: "" }

		expect(paragraphForm([{}, { spcBef: { pct: 0 }, spcAft: { pts: 0 }, lnSpc: { pct: 100_000 } }], "in")).toMatchObject(drawn)
		expect(paragraphForm([{}, { spcBef: { pts: 600 }, spcAft: { pct: 20_000 }, lnSpc: { pct: 200_000 } }], "in")).toMatchObject({
			spaceBefore: "",
			spaceAfter: "",
			rule: "",
			at: ""
		})
		expect(paragraphForm([], "in")).toMatchObject({ spaceBefore: "", spaceAfter: "", rule: "", at: "" })
	})

	it("leaves a field empty where the paragraphs differ", () => {
		const form = paragraphForm(
			[
				{ marL: 0, indent: -INCH / 4, lnSpc: { pct: 100_000 }, tabs: [{ pos: INCH, algn: "l" }] },
				{ marL: 0, indent: INCH / 4, lnSpc: { pct: 100_000 } }
			],
			"in"
		)

		expect(form).toMatchObject({ before: "0", special: "", by: "", rule: "single", tabs: [], tabsMixed: true })
		expect(paragraphForm([{ indent: -INCH }, { indent: -INCH / 2 }], "in")).toMatchObject({ special: "hanging", by: "" })
		expect(paragraphForm([], "in")).toMatchObject({ special: "", tabsMixed: true })
	})

	it("sets only what changed, as a:pPr values", () => {
		const initial = paragraphForm([{ marL: 0, spcBef: { pts: 0 } }], "in")
		const props = (form: typeof initial) => paragraphPatch(initial, form, "in")?.props

		expect(paragraphPatch(initial, initial, "in")).toEqual({ props: {} })
		expect(isEmptyParagraphChange({ props: {} })).toBe(true)
		expect(props({ ...initial, before: "1", special: "firstLine", by: "0.5" })).toEqual({ marL: INCH, indent: INCH / 2 })
		expect(props({ ...initial, special: "hanging", by: "0.5" })).toEqual({ indent: -INCH / 2 })
		expect(props({ ...initial, spaceBefore: "12", spaceAfter: "6,5" })).toEqual({ spcBef: { pts: 1200 }, spcAft: { pts: 650 } })
		expect(props({ ...initial, rule: "double" })).toEqual({ lnSpc: { pct: 200_000 } })
		expect(props({ ...initial, rule: "multiple", at: "1.2" })).toEqual({ lnSpc: { pct: 120_000 } })
		expect(props({ ...initial, rule: "exactly", at: "20" })).toEqual({ lnSpc: { pts: 2000 } })
		expect(props({ ...initial, defaultTab: "0.5" })).toEqual({ defTabSz: INCH / 2 })
		expect(props({ ...initial, special: "none" })).toEqual({})
	})

	it("clears an inherited or mixed first-line or hanging indent with None", () => {
		const inherited = paragraphForm([{ indent: -INCH / 4 }], "in")

		expect(paragraphPatch(inherited, { ...inherited, special: "none" }, "in")?.props).toEqual({ indent: 0 })

		const mixed = paragraphForm([{ indent: -INCH / 4 }, { indent: INCH / 4 }], "in")

		expect(paragraphPatch(mixed, mixed, "in")?.props).toEqual({})
		expect(paragraphPatch(mixed, { ...mixed, special: "none" }, "in")?.props).toEqual({ indent: 0 })
	})

	it("refuses values a:pPr cannot hold", () => {
		const initial = paragraphForm([{}], "in")

		expect(paragraphPatch(initial, { ...initial, before: "x" }, "in")).toBeNull()
		expect(paragraphPatch(initial, { ...initial, before: "-1" }, "in")).toBeNull()
		expect(paragraphPatch(initial, { ...initial, spaceBefore: "2000" }, "in")).toBeNull()
		expect(paragraphPatch(initial, { ...initial, rule: "multiple", at: "0" }, "in")).toBeNull()
		expect(paragraphPatch(initial, { ...initial, special: "firstLine", by: "" }, "in")).toBeNull()
	})

	it("sets, replaces and orders tab stops, within a:tabLst's 32", () => {
		const one = setTabStop([], "2", "r", "in")

		expect(one).toEqual([{ pos: 2 * INCH, algn: "r" }])
		expect(setTabStop(one ?? [], "1", "l", "in")).toEqual([
			{ pos: INCH, algn: "l" },
			{ pos: 2 * INCH, algn: "r" }
		])
		expect(setTabStop(one ?? [], "2", "dec", "in")).toEqual([{ pos: 2 * INCH, algn: "dec" }])
		expect(setTabStop([], "abc", "l", "in")).toBeNull()

		const full = Array.from({ length: MAX_TAB_STOPS }, (_, k) => ({ pos: (k + 1) * 1000, algn: "l" as const }))

		expect(setTabStop(full, "5", "l", "in")).toBeNull()
	})

	it("counts a tab position typed but not set yet as a stop, null for one it cannot set", () => {
		const form = paragraphForm([{ tabs: [{ pos: INCH, algn: "l" }] }], "in")
		const typed = withTypedTabStop(form, "2", "r", "in")

		expect(typed === null ? null : paragraphPatch(form, typed, "in")).toEqual({
			props: {},
			tabs: { set: [{ pos: 2 * INCH, algn: "r" }], clear: [] }
		})
		expect(withTypedTabStop(form, " ", "r", "in")).toBe(form)
		expect(withTypedTabStop(form, "x", "l", "in")).toBeNull()

		// The stop there already: nothing changes.
		const same = withTypedTabStop(form, "1", "l", "in")

		expect(same === null ? null : paragraphPatch(form, same, "in")).toEqual({ props: {} })
	})

	it("edits tab stops per paragraph, never replacing stops the dialog did not show", () => {
		const shown = paragraphForm([{ tabs: [{ pos: INCH, algn: "l" }] }, { tabs: [{ pos: INCH, algn: "l" }] }], "in")
		const added = setTabStop(shown.tabs, "2", "r", "in") ?? []

		expect(paragraphPatch(shown, { ...shown, tabs: added }, "in")).toEqual({
			props: {},
			tabs: { set: [{ pos: 2 * INCH, algn: "r" }], clear: [] }
		})
		expect(paragraphPatch(shown, { ...shown, tabs: [] }, "in")).toEqual({ props: {}, tabs: { set: [], clear: [INCH] } })
		expect(paragraphPatch(shown, { ...shown, tabs: [{ pos: INCH, algn: "dec" }] }, "in")?.tabs).toEqual({
			set: [{ pos: INCH, algn: "dec" }],
			clear: []
		})

		const mixed = paragraphForm([{ tabs: [{ pos: INCH, algn: "l" }] }, { tabs: [{ pos: 3 * INCH, algn: "ctr" }] }], "in")

		expect(mixed.tabsMixed).toBe(true)
		expect(paragraphPatch(mixed, { ...mixed, tabs: [{ pos: 2 * INCH, algn: "r" }] }, "in")?.tabs).toEqual({
			set: [{ pos: 2 * INCH, algn: "r" }],
			clear: []
		})

		const paragraphs: readonly (readonly TabStop[])[] = [[{ pos: INCH, algn: "l" }], [{ pos: 3 * INCH, algn: "ctr" }]]

		expect(paragraphs.map(tabs => editedTabStops(tabs, { set: [{ pos: 2 * INCH, algn: "r" }], clear: [] }))).toEqual([
			[
				{ pos: INCH, algn: "l" },
				{ pos: 2 * INCH, algn: "r" }
			],
			[
				{ pos: 2 * INCH, algn: "r" },
				{ pos: 3 * INCH, algn: "ctr" }
			]
		])
	})
})

describe("the Text box dialog", () => {
	it("shows the autofit, wrapping and margins; empty where inherited or mixed", () => {
		expect(textBoxForm({ autofit: "normal", wrap: false, insets: { left: 0, top: 0, right: 0, bottom: 0 } }, "in")).toEqual({
			autofit: "normal",
			wrap: "off",
			left: "0",
			top: "0",
			right: "0",
			bottom: "0"
		})
		expect(textBoxForm({}, "in")).toEqual({ autofit: "", wrap: "", left: "", top: "", right: "", bottom: "" })
		expect(textBoxForm({ wrap: true, insets: { left: Number.NaN, top: 4.8, right: 9.6, bottom: Number.NaN } }, "in")).toEqual({
			autofit: "",
			wrap: "on",
			left: "",
			top: "0.05",
			right: "0.1",
			bottom: ""
		})
	})

	it("reads what several boxes hold alike, unset where they differ", () => {
		const common = commonBodyPr([
			{ autofit: "none", wrap: false, insets: { left: 0, top: 0, right: Number.NaN, bottom: 4.8 } },
			{ autofit: "shape", wrap: false, insets: { left: 0, top: 1, right: Number.NaN, bottom: 4.8 } },
			{ autofit: "none", wrap: false, insets: { left: 0, top: 0, right: Number.NaN, bottom: 4.8 } }
		])

		expect(common.autofit).toBeUndefined()
		expect(common.wrap).toBe(false)
		expect(common.insets?.left).toBe(0)
		expect(Number.isNaN(common.insets?.top)).toBe(true)
		expect(Number.isNaN(common.insets?.right)).toBe(true)
		expect(common.insets?.bottom).toBe(4.8)
		expect(textBoxForm(commonBodyPr([{ wrap: true }, {}]), "in").wrap).toBe("")
		expect(commonBodyPr([])).toEqual({})
	})

	it("sets only what changed; a margin left alone keeps each box's own value, inherited ones stay inherited", () => {
		const bodyPr = {
			autofit: "normal" as const,
			fontScale: 0.8,
			insets: { left: Number.NaN, top: 4.8, right: Number.NaN, bottom: 4.8 }
		}
		const initial = textBoxForm(bodyPr, "in")

		expect(textBoxPatch(initial, initial, "in")).toEqual({ props: {}, insets: {} })
		expect(textBoxPatch(initial, { ...initial, autofit: "shape" }, "in")?.props).toEqual({
			autofit: "shape",
			fontScale: 1,
			lineSpacingReduction: 0
		})
		expect(textBoxPatch(initial, { ...initial, wrap: "off" }, "in")?.props).toEqual({ wrap: false })
		expect(textBoxPatch(initial, { ...initial, wrap: "on" }, "in")?.props).toEqual({ wrap: true })

		const margins = textBoxPatch(initial, { ...initial, left: "0.5" }, "in")

		expect(margins).not.toBeNull()

		if (margins === null) return

		expect(isEmptyTextBoxPatch(margins)).toBe(false)
		expect(Object.keys(margins.insets)).toEqual(["left"])

		const applied = applyTextBoxPatch(bodyPr, margins)

		expect(applied.insets?.left).toBeCloseTo(48)
		expect(applied.insets?.top).toBe(4.8)
		expect(Number.isNaN(applied.insets?.right)).toBe(true)
		expect(applied.autofit).toBeUndefined()

		// Another box keeps its own sides.
		const other = applyTextBoxPatch({ insets: { left: 0, top: 0, right: 0, bottom: 0 } }, margins)

		expect(other.insets).toMatchObject({ top: 0, right: 0, bottom: 0 })
		expect(applyTextBoxPatch({ wrap: true }, { props: { wrap: false }, insets: {} })).toEqual({ wrap: false })

		// A cleared margin goes back to inherited.
		const cleared = textBoxPatch(initial, { ...initial, top: "" }, "in")

		expect(Number.isNaN(cleared?.insets.top)).toBe(true)
		expect(textBoxPatch(initial, { ...initial, top: "-1" }, "in")).toBeNull()
		expect(textBoxPatch(initial, { ...initial, top: "x" }, "in")).toBeNull()
	})
})
