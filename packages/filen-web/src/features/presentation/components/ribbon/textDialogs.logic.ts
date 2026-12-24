import type { TextBodyProps } from "@filen/office/core/drawingml"
import type { ParaPatch, ParaProps, TabStopEdit } from "@filen/office/core/presentation"
import { fromTwips, toTwips, type DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

// The presentation editor's Paragraph dialog (indents, spacing, line spacing, tab stops: a:pPr) and Text Box dialog
// (autofit, wrapping, internal margins: a:bodyPr), apart from their controls (textDialogs.tsx). Fields show what the
// selection holds (empty where it is mixed); only the fields the user changed are applied.

// a:pPr lengths are EMU, twips are what the shared length fields convert.
const EMU_PER_TWIP = 635
// Insets are slide px (EMU / 9525) in the model: 15 twips each.
const TWIPS_PER_PX = 15
// ST_TextMargin / ST_TextIndent: ±51206400 EMU (4032 pt).
const MAX_MARGIN = 51_206_400
// ST_TextSpacingPoint: 0 to 158400 hundredths of a point.
const MAX_POINTS = 158_400
// ST_TextSpacingPercent: up to 13200000 (132 lines).
const MAX_PERCENT = 13_200_000
// a:defTabSz and a:tab pos: ST_Coordinate32, kept within the slide-size limit.
const MAX_TAB = 51_206_400
// a:tabLst holds at most 32 stops (CT_TextTabStopList).
export const MAX_TAB_STOPS = 32

export type SpecialIndent = "none" | "firstLine" | "hanging"

export type LineRule = "single" | "onePointFive" | "double" | "multiple" | "exactly"

export type TabAlign = "l" | "ctr" | "r" | "dec"

export interface TabStop {
	// EMU.
	readonly pos: number
	readonly algn: TabAlign
}

export interface ParagraphForm {
	readonly before: string
	// "" where the paragraphs' first-line or hanging indents differ.
	readonly special: SpecialIndent | ""
	readonly by: string
	readonly spaceBefore: string
	readonly spaceAfter: string
	// "" where the selection's line spacing is mixed.
	readonly rule: LineRule | ""
	readonly at: string
	readonly defaultTab: string
	// The stops every paragraph holds; where their lists differ, only the stops set here.
	readonly tabs: readonly TabStop[]
	readonly tabsMixed: boolean
}

// The paragraph change: a:pPr values, and tab stops set and cleared per paragraph.
export interface ParagraphChange {
	readonly props: ParaPatch
	readonly tabs?: TabStopEdit
}

function lengthText(emu: number | undefined, unit: DocxLengthUnit): string {
	return emu === undefined || !Number.isFinite(emu) ? "" : String(fromTwips(emu / EMU_PER_TWIP, unit))
}

// EMU of typed `unit` text; NaN for text that is no number.
export function emuOfText(text: string, unit: DocxLengthUnit): number {
	return toTwips(text, unit) * EMU_PER_TWIP
}

function decimal(text: string): number {
	const trimmed = text.trim()

	return trimmed === "" ? Number.NaN : Number(trimmed.replace(",", "."))
}

// Points; "" for a share of the text's height. Nothing set draws none.
function pointsText(spacing: ParaProps["spcBef"]): string {
	if (spacing === undefined) return "0"
	if ("pts" in spacing) return String(spacing.pts / 100)

	return spacing.pct === 0 ? "0" : ""
}

// Nothing set draws single spacing.
const SINGLE: NonNullable<ParaProps["lnSpc"]> = { pct: 100_000 }

function ruleOf(spacing: NonNullable<ParaProps["lnSpc"]>): { readonly rule: LineRule; readonly at: string } {
	if ("pts" in spacing) return { rule: "exactly", at: String(spacing.pts / 100) }
	if (spacing.pct === 100_000) return { rule: "single", at: "" }
	if (spacing.pct === 150_000) return { rule: "onePointFive", at: "" }
	if (spacing.pct === 200_000) return { rule: "double", at: "" }

	return { rule: "multiple", at: String(Math.round(spacing.pct / 1000) / 100) }
}

// The one value every paragraph shows, or undefined (wrapped: `{ value }`) where they differ or there are none.
function agreed<T>(
	list: readonly ParaProps[],
	read: (paragraph: ParaProps) => T,
	same: (a: T, b: T) => boolean
): { readonly value: T } | undefined {
	const first = list[0]

	if (first === undefined) return undefined

	const value = read(first)

	return list.every(paragraph => same(read(paragraph), value)) ? { value } : undefined
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

function specialOf(indent: number | undefined): SpecialIndent {
	return indent === undefined || indent === 0 ? "none" : indent > 0 ? "firstLine" : "hanging"
}

// What the paragraphs show (each its own a:pPr over its level's), each field empty where they differ.
export function paragraphForm(paragraphs: readonly ParaProps[], unit: DocxLengthUnit): ParagraphForm {
	const marL = agreed(paragraphs, paragraph => paragraph.marL, Object.is)
	const special = agreed(paragraphs, paragraph => specialOf(paragraph.indent), Object.is)
	const by = agreed(paragraphs, paragraph => Math.abs(paragraph.indent ?? 0), Object.is)
	const spcBef = agreed(paragraphs, paragraph => pointsText(paragraph.spcBef), Object.is)
	const spcAft = agreed(paragraphs, paragraph => pointsText(paragraph.spcAft), Object.is)
	const lnSpc = agreed(paragraphs, paragraph => paragraph.lnSpc ?? SINGLE, sameJson)
	const defTabSz = agreed(paragraphs, paragraph => paragraph.defTabSz, Object.is)
	const tabs = agreed(paragraphs, paragraph => paragraph.tabs ?? [], sameTabs)
	const line = lnSpc === undefined ? { rule: "" as const, at: "" } : ruleOf(lnSpc.value)

	return {
		before: lengthText(marL?.value, unit),
		special: special?.value ?? "",
		by: special === undefined || special.value === "none" || by === undefined ? "" : lengthText(by.value, unit),
		spaceBefore: spcBef?.value ?? "",
		spaceAfter: spcAft?.value ?? "",
		rule: line.rule,
		at: line.at,
		defaultTab: lengthText(defTabSz?.value, unit),
		tabs: tabs?.value ?? [],
		tabsMixed: tabs === undefined
	}
}

function within(value: number, low: number, high: number): boolean {
	return Number.isFinite(value) && value >= low && value <= high
}

export function isEmptyParagraphChange(change: ParagraphChange): boolean {
	return Object.keys(change.props).length === 0 && change.tabs === undefined
}

// What the changed fields set, or null when a changed field holds no valid value. Tab stops are set and cleared on
// each paragraph's own list, never replacing the stops the dialog did not show.
export function paragraphPatch(initial: ParagraphForm, form: ParagraphForm, unit: DocxLengthUnit): ParagraphChange | null {
	const patch: { -readonly [K in keyof ParaPatch]: ParaPatch[K] } = {}

	if (form.before !== initial.before) {
		const marL = Math.round(emuOfText(form.before, unit))

		if (!within(marL, 0, MAX_MARGIN)) return null

		patch.marL = marL
	}

	if (form.special !== "" && (form.special !== initial.special || form.by !== initial.by)) {
		if (form.special === "none") {
			patch.indent = 0
		} else {
			const by = Math.round(emuOfText(form.by, unit))

			if (!within(by, 0, MAX_MARGIN)) return null

			patch.indent = form.special === "firstLine" ? by : -by
		}
	}

	for (const [field, key] of [
		["spaceBefore", "spcBef"],
		["spaceAfter", "spcAft"]
	] as const) {
		if (form[field] === initial[field]) continue

		const pts = Math.round(decimal(form[field]) * 100)

		if (!within(pts, 0, MAX_POINTS)) return null

		patch[key] = { pts }
	}

	if (form.rule !== "" && (form.rule !== initial.rule || form.at !== initial.at)) {
		if (form.rule === "single") patch.lnSpc = { pct: 100_000 }
		else if (form.rule === "onePointFive") patch.lnSpc = { pct: 150_000 }
		else if (form.rule === "double") patch.lnSpc = { pct: 200_000 }
		else if (form.rule === "multiple") {
			const pct = Math.round(decimal(form.at) * 100_000)

			if (!within(pct, 1, MAX_PERCENT)) return null

			patch.lnSpc = { pct }
		} else {
			const pts = Math.round(decimal(form.at) * 100)

			if (!within(pts, 1, MAX_POINTS)) return null

			patch.lnSpc = { pts }
		}
	}

	if (form.defaultTab !== initial.defaultTab) {
		const size = Math.round(emuOfText(form.defaultTab, unit))

		if (!within(size, 1, MAX_TAB)) return null

		patch.defTabSz = size
	}

	const tabs = tabEdit(initial.tabs, form.tabs)

	return tabs === undefined ? { props: patch } : { props: patch, tabs }
}

// The stops `next` sets and the positions it clears against `shown`; undefined for none.
function tabEdit(shown: readonly TabStop[], next: readonly TabStop[]): TabStopEdit | undefined {
	const set = next.filter(tab => !shown.some(other => other.pos === tab.pos && other.algn === tab.algn))
	const clear = shown.filter(tab => !next.some(other => other.pos === tab.pos)).map(tab => tab.pos)

	return set.length === 0 && clear.length === 0 ? undefined : { set, clear }
}

function sameTabs(a: readonly TabStop[], b: readonly TabStop[]): boolean {
	return (
		a.length === b.length &&
		a.every((tab, k) => {
			const other = b.at(k)

			return other !== undefined && tab.pos === other.pos && tab.algn === other.algn
		})
	)
}

// The stops with one set at `text` (`unit`), replacing a stop there, in position order; null for no valid position or
// a full list.
export function setTabStop(tabs: readonly TabStop[], text: string, algn: TabAlign, unit: DocxLengthUnit): readonly TabStop[] | null {
	const pos = Math.round(emuOfText(text, unit))

	if (!within(pos, 0, MAX_TAB)) return null

	const rest = tabs.filter(tab => tab.pos !== pos)

	if (rest.length >= MAX_TAB_STOPS) return null

	return [...rest, { pos, algn }].sort((a, b) => a.pos - b.pos)
}

// The form with a tab position typed but not set yet, which Apply sets as Set does; null when it cannot be set.
export function withTypedTabStop(form: ParagraphForm, text: string, algn: TabAlign, unit: DocxLengthUnit): ParagraphForm | null {
	if (text.trim() === "") return form

	const tabs = setTabStop(form.tabs, text, algn, unit)

	return tabs === null ? null : { ...form, tabs }
}

export function tabPositionText(tab: TabStop, unit: DocxLengthUnit): string {
	return lengthText(tab.pos, unit)
}

export type AutofitChoice = TextBodyProps["autofit"]

export type WrapChoice = "on" | "off"

export interface TextBoxForm {
	// "" where the selection is mixed or the box inherits it.
	readonly autofit: AutofitChoice | ""
	readonly wrap: WrapChoice | ""
	readonly left: string
	readonly top: string
	readonly right: string
	readonly bottom: string
}

const SIDES = ["left", "top", "right", "bottom"] as const

type Side = (typeof SIDES)[number]

const INHERITED_INSETS: TextBodyProps["insets"] = { left: Number.NaN, top: Number.NaN, right: Number.NaN, bottom: Number.NaN }

function insetText(px: number | undefined, unit: DocxLengthUnit): string {
	return px === undefined || !Number.isFinite(px) ? "" : String(fromTwips(px * TWIPS_PER_PX, unit))
}

export function textBoxForm(bodyPr: Partial<TextBodyProps>, unit: DocxLengthUnit): TextBoxForm {
	const insets = bodyPr.insets

	return {
		autofit: bodyPr.autofit ?? "",
		wrap: bodyPr.wrap === undefined ? "" : bodyPr.wrap ? "on" : "off",
		left: insetText(insets?.left, unit),
		top: insetText(insets?.top, unit),
		right: insetText(insets?.right, unit),
		bottom: insetText(insets?.bottom, unit)
	}
}

// What several boxes' a:bodyPr hold alike, as the Text box dialog reads it: autofit, wrap and each inset side, unset
// (an inset NaN) where they differ.
export function commonBodyPr(list: readonly Partial<TextBodyProps>[]): Partial<TextBodyProps> {
	const first = list[0]

	if (first === undefined) return {}

	const insets = { ...(first.insets ?? INHERITED_INSETS) }
	let autofit = first.autofit
	let wrap = first.wrap

	for (const bodyPr of list.slice(1)) {
		if (bodyPr.autofit !== autofit) autofit = undefined
		if (bodyPr.wrap !== wrap) wrap = undefined

		for (const side of SIDES) {
			if (!Object.is(bodyPr.insets?.[side] ?? Number.NaN, insets[side])) insets[side] = Number.NaN
		}
	}

	return {
		...(autofit === undefined ? {} : { autofit }),
		...(wrap === undefined ? {} : { wrap }),
		insets
	}
}

export interface TextBoxPatch {
	readonly props: Partial<Omit<TextBodyProps, "insets">>
	// The sides set (NaN: back to inherited); a side not named keeps each box's own value.
	readonly insets: Partial<Record<Side, number>>
}

export function isEmptyTextBoxPatch(patch: TextBoxPatch): boolean {
	return Object.keys(patch.props).length === 0 && Object.keys(patch.insets).length === 0
}

// What the changed fields set, or null when a changed margin holds no valid length. A margin cleared goes back to
// inherited.
export function textBoxPatch(initial: TextBoxForm, form: TextBoxForm, unit: DocxLengthUnit): TextBoxPatch | null {
	const props: { -readonly [K in keyof TextBoxPatch["props"]]: TextBoxPatch["props"][K] } = {}
	const insets: Partial<Record<Side, number>> = {}

	if (form.autofit !== "" && form.autofit !== initial.autofit) {
		props.autofit = form.autofit

		// A scale the worker fitted applies only while the text shrinks on overflow.
		if (form.autofit !== "normal") {
			props.fontScale = 1
			props.lineSpacingReduction = 0
		}
	}

	if (form.wrap !== "" && form.wrap !== initial.wrap) props.wrap = form.wrap === "on"

	for (const side of SIDES) {
		if (form[side] === initial[side]) continue

		if (form[side].trim() === "") {
			insets[side] = Number.NaN

			continue
		}

		const px = toTwips(form[side], unit) / TWIPS_PER_PX

		if (!within(px, 0, MAX_MARGIN / 9525)) return null

		insets[side] = px
	}

	return { props, insets }
}

// The a:bodyPr change for one box holding `bodyPr`: only the sides the patch names replace the box's own insets.
export function applyTextBoxPatch(bodyPr: Partial<TextBodyProps>, patch: TextBoxPatch): Partial<TextBodyProps> {
	return Object.keys(patch.insets).length === 0
		? { ...patch.props }
		: { ...patch.props, insets: { ...(bodyPr.insets ?? INHERITED_INSETS), ...patch.insets } }
}
