import { GUIDE_POS_EMU, MAX_SLIDE_GUIDES } from "../../../presentation/edit/apply/presentation"
import {
	DEFAULT_SLIDE_GRID,
	refused,
	type ColorModel,
	type Refused,
	type ShowSettings,
	type SlideGuide,
	type SlideViewAids
} from "../../../presentation/model"
import { colorXml } from "../../../presentation/render/markup"
import type { XmlDocument, XmlEditor } from "../../../xml/index"
import { colorIn } from "../../read/drawing"
import { DEFAULT_SHOW, LASER_COLOR_EXT, laserExt } from "../../read/props"
import { G, P_MAIN, partReader, type PartReader } from "../../read/xml"
import type { PptxEmitFamily } from "../types"
import { sameModel, URIS } from "./shape"

// The presentation family writes presentation-level parts, never a slide's element: its emit is never asked for one.
export const emitPptxPresentation: PptxEmitFamily = {
	emit: () => refused("unsupported", "pptx emit presentation: no slide element")
}

const A_MAIN = URIS["a"] ?? ""
const P14_MAIN = URIS["p14"] ?? ""
// p:kiosk@restart's default (ECMA-376 Part 1 §19.2.1.18).
const DEFAULT_RESTART = 300_000
const CHOICES: ReadonlySet<string> = new Set(["present", "browse", "kiosk"])
const RANGES: ReadonlySet<string> = new Set(["sldAll", "sldRg", "custShow"])
// showPr's attributes with their defaults (§19.2.1.30). showNarration has none: the model keeps it absent when the file
// does, and an explicit "0" is written as such.
const FLAGS: readonly (readonly [string, "loop" | "showNarration" | "showAnimation" | "useTimings", boolean | undefined])[] = [
	["loop", "loop", false],
	["showNarration", "showNarration", undefined],
	["showAnimation", "showAnimation", true],
	["useTimings", "useTimings", true]
]

function choiceMarkup(q: (local: string) => string, show: ShowSettings): string {
	return show.kind === "kiosk" && show.restartMs !== undefined
		? `<${q("kiosk")} restart="${String(show.restartMs)}"/>`
		: `<${q(show.kind)}/>`
}

function rangeMarkup(q: (local: string) => string, show: ShowSettings): string {
	const range = show.range

	switch (range.kind) {
		case "all":
			return `<${q("sldAll")}/>`
		case "range":
			return `<${q("sldRg")} st="${String(range.start)}" end="${String(range.end)}"/>`
		case "customShow":
			return `<${q("custShow")} id="${String(range.id)}"/>`
	}
}

function penMarkup(q: (local: string) => string, color: ColorModel, aBound: boolean): string {
	return `<${q("penClr")}${aBound ? "" : ` xmlns:a="${A_MAIN}"`}>${colorXml(color)}</${q("penClr")}>`
}

function laserClrMarkup(color: ColorModel, aBound: boolean): string {
	return `<p14:laserClr xmlns:p14="${P14_MAIN}"${aBound ? "" : ` xmlns:a="${A_MAIN}"`}>${colorXml(color)}</p14:laserClr>`
}

function laserExtMarkup(q: (local: string) => string, color: ColorModel, aBound: boolean): string {
	return `<${q("ext")} uri="${LASER_COLOR_EXT}">${laserClrMarkup(color, aBound)}</${q("ext")}>`
}

function qualifier(prefix: string): (local: string) => string {
	return local => (prefix === "" ? local : `${prefix}:${local}`)
}

// A whole p:showPr for the settings (a part without one).
export function showPrMarkup(show: ShowSettings, prefix = "p", declare = false, aBound = true): string {
	const q = qualifier(prefix)
	const flags = FLAGS.map(([name, key, fallback]) => {
		const value = show[key]

		return value === undefined || value === fallback ? "" : ` ${name}="${value ? "1" : "0"}"`
	}).join("")
	const pen = show.penColor === undefined ? "" : penMarkup(q, show.penColor, aBound)
	const laser = show.laserColor === undefined ? "" : `<${q("extLst")}>${laserExtMarkup(q, show.laserColor, aBound)}</${q("extLst")}>`

	return `<${q("showPr")}${declare ? ` xmlns:${prefix}="${P_MAIN}"` : ""}${flags}>${choiceMarkup(q, show)}${rangeMarkup(q, show)}${pen}${laser}</${q("showPr")}>`
}

function firstOf(r: PartReader, parent: number, locals: ReadonlySet<string>): number {
	for (let child = r.first(parent); child >= 0; child = r.next(child))
		if (r.group(child) === G.P && locals.has(r.local(child))) return child

	return -1
}

function setNumber(r: PartReader, editor: XmlEditor, node: number, name: string, value: number): void {
	if (r.int(node, name) !== value) editor.setAttribute(node, name, String(value))
}

// p:showPr of a p:presentationPr (ECMA-376 Part 1 §19.2.1.30) made to say `show`, the smallest edit: its attributes set
// in place (unknown ones kept), the mode and range elements edited or replaced, p:penClr and p14:laserClr kept when
// they hold the same colour, the rest of p:extLst and anything else untouched. A part whose showPr already says `show` is left unedited.
export function spliceShowPr(document: XmlDocument, editor: XmlEditor, show: ShowSettings): Refused | undefined {
	const r = partReader(document)
	const root = document.documentElement()

	if (show.restartMs !== undefined && show.kind !== "kiosk") return refused("unsupported", "a restart outside kiosk mode")
	if (r.namespaces.elementUri(root) !== P_MAIN || document.localName(root) !== "presentationPr")
		return refused("unsupported", "presProps.xml is not a Transitional p:presentationPr")

	const showPr = r.child(root, G.P, "showPr")

	if (showPr < 0) return insertShowPr(r, editor, root, show)

	const colon = document.name(showPr).indexOf(":")
	const q = qualifier(colon < 0 ? "" : document.name(showPr).slice(0, colon))

	for (const [name, key, fallback] of FLAGS) {
		const written = r.bool(showPr, name)
		const value = show[key]

		if ((written ?? fallback) === value) continue

		if (value === undefined) editor.removeAttribute(showPr, name)
		else editor.setAttribute(showPr, name, value ? "1" : "0")
	}

	// Elements to write where the source has none, in schema order, flushed before the next source element kept.
	let pending = ""
	const flush = (before: number): void => {
		if (pending === "") return

		editor.insertBefore(before, pending)
		pending = ""
	}

	const choice = firstOf(r, showPr, CHOICES)

	if (choice < 0) {
		if (show.kind !== "present") pending += choiceMarkup(q, show)
	} else if (r.local(choice) !== show.kind) {
		editor.replace(choice, choiceMarkup(q, show))
	} else if (show.kind === "kiosk" && (r.int(choice, "restart") ?? DEFAULT_RESTART) !== (show.restartMs ?? DEFAULT_RESTART)) {
		editor.setAttribute(choice, "restart", String(show.restartMs ?? DEFAULT_RESTART))
	}

	const range = firstOf(r, showPr, RANGES)
	const wanted = show.range
	const local = wanted.kind === "all" ? "sldAll" : wanted.kind === "range" ? "sldRg" : "custShow"

	if (range < 0) {
		if (wanted.kind !== "all") pending += rangeMarkup(q, show)
	} else {
		flush(range)

		if (r.local(range) !== local) editor.replace(range, rangeMarkup(q, show))
		else if (wanted.kind === "range") {
			setNumber(r, editor, range, "st", wanted.start)
			setNumber(r, editor, range, "end", wanted.end)
		} else if (wanted.kind === "customShow") setNumber(r, editor, range, "id", wanted.id)
	}

	const pen = r.child(showPr, G.P, "penClr")
	const aBound = r.namespaces.prefixFor(showPr, A_MAIN) === "a"

	if (pen < 0) {
		if (show.penColor !== undefined) pending += penMarkup(q, show.penColor, aBound)
	} else {
		flush(pen)

		if (show.penColor === undefined) editor.remove(pen)
		else if (!sameModel(colorIn(r, pen), show.penColor)) editor.replace(pen, penMarkup(q, show.penColor, aBound))
	}

	const extLst = r.child(showPr, G.P, "extLst")
	const laserAt = laserExt(r, showPr)
	const laser = r.child(laserAt, G.P14, "laserClr")

	if (laserAt < 0) {
		if (show.laserColor !== undefined) {
			if (extLst >= 0) editor.append(extLst, laserExtMarkup(q, show.laserColor, aBound))
			else pending += `<${q("extLst")}>${laserExtMarkup(q, show.laserColor, aBound)}</${q("extLst")}>`
		}
	} else if (show.laserColor === undefined) editor.remove(laserAt)
	else if (laser < 0) editor.replace(laserAt, laserExtMarkup(q, show.laserColor, aBound))
	else if (!sameModel(colorIn(r, laser), show.laserColor)) editor.replace(laser, laserClrMarkup(show.laserColor, aBound))

	if (pending !== "") {
		if (extLst >= 0) flush(extLst)
		else editor.append(showPr, pending)
	}

	return undefined
}

// A new p:showPr at its place in CT_PresentationProperties (htmlPubPr, webPr, prnPr, showPr, clrMru, extLst); none when
// the settings are the defaults a part without one already means.
function insertShowPr(r: PartReader, editor: XmlEditor, root: number, show: ShowSettings): undefined {
	if (sameModel(show, DEFAULT_SHOW)) return undefined

	const prefix = r.namespaces.prefixFor(root, P_MAIN)
	const markup = showPrMarkup(show, prefix ?? "p", prefix === undefined, r.namespaces.prefixFor(root, A_MAIN) === "a")
	const before = [r.child(root, G.P, "clrMru"), r.child(root, G.P, "extLst")].find(node => node >= 0)
	const after = [r.child(root, G.P, "prnPr"), r.child(root, G.P, "webPr"), r.child(root, G.P, "htmlPubPr")].find(node => node >= 0)

	if (after !== undefined) editor.insertAfter(after, markup)
	else if (before !== undefined) editor.insertBefore(before, markup)
	else editor.append(root, markup)

	return undefined
}

// The view settings a fresh package keeps from the source's p:viewPr (ECMA-376 Part 1 §19.2.2.18): the grid, guides,
// snapping, zoom and pane sizes, none of which names a relationship. p:outlineViewPr (its p:sldLst names slides by the
// source's relationship ids), p:extLst and anything unknown are dropped.
const KEPT_VIEWS: ReadonlySet<string> = new Set([
	"normalViewPr",
	"slideViewPr",
	"notesTextViewPr",
	"sorterViewPr",
	"notesViewPr",
	"gridSpacing"
])

// The source's viewProps cut to what a fresh package keeps, its own markup otherwise as written; undefined when it is
// not a readable Transitional p:viewPr.
export function freshViewPr(document: XmlDocument, editor: XmlEditor): Uint8Array | undefined {
	const r = partReader(document)
	const root = document.documentElement()

	if (r.malformed || root < 0 || r.namespaces.elementUri(root) !== P_MAIN || document.localName(root) !== "viewPr") return undefined

	for (let child = r.first(root); child >= 0; child = r.next(child))
		if (r.namespaces.elementUri(child) !== P_MAIN || !KEPT_VIEWS.has(r.local(child))) editor.remove(child)

	return editor.serialize()
}

// CT_ViewProperties' children after p:slideViewPr and after p:gridSpacing (§19.2.2.18), for placing a new one.
const AFTER_SLIDE_VIEW: ReadonlySet<string> = new Set([
	"outlineViewPr",
	"notesTextViewPr",
	"sorterViewPr",
	"notesViewPr",
	"gridSpacing",
	"extLst"
])
const AFTER_GRID: ReadonlySet<string> = new Set(["extLst"])

function guideItems(q: (local: string) => string, guides: readonly SlideGuide[]): string {
	return guides
		.map(guide => `<${q("guide")}${guide.axis === "y" ? ' orient="horz"' : ""} pos="${String(Math.round(guide.at / GUIDE_POS_EMU))}"/>`)
		.join("")
}

function guideListMarkup(q: (local: string) => string, guides: readonly SlideGuide[]): string {
	return guides.length === 0 ? "" : `<${q("guideLst")}>${guideItems(q, guides)}</${q("guideLst")}>`
}

function sameGuides(r: PartReader, written: readonly number[], guides: readonly SlideGuide[]): boolean {
	return (
		written.length === guides.length &&
		written.every((node, index) => {
			const guide = guides[index] as SlideGuide

			return (
				(r.attr(node, "orient") === "horz" ? "y" : "x") === guide.axis &&
				(r.int(node, "pos") ?? 0) === Math.round(guide.at / GUIDE_POS_EMU)
			)
		})
	)
}

// A whole p:slideViewPr for the aids (a part without one): p:cViewPr is required, at 100 % from the slide's corner.
function slideViewPrMarkup(q: (local: string) => string, aids: SlideViewAids, aBound: boolean): string {
	const a = aBound ? "" : ` xmlns:a="${A_MAIN}"`
	const snap = aids.grid.snap ? "" : ' snapToGrid="0"'
	const shown = aids.showGuides ? ' showGuides="1"' : ""

	return (
		`<${q("slideViewPr")}><${q("cSldViewPr")}${snap}${shown}><${q("cViewPr")} varScale="1"><${q("scale")}>` +
		`<a:sx${a} n="100" d="100"/><a:sy${a} n="100" d="100"/></${q("scale")}><${q("origin")} x="0" y="0"/></${q("cViewPr")}>` +
		`${guideListMarkup(q, aids.guides)}</${q("cSldViewPr")}></${q("slideViewPr")}>`
	)
}

function insertInOrder(r: PartReader, editor: XmlEditor, root: number, later: ReadonlySet<string>, markup: string): void {
	const before = firstOf(r, root, later)

	if (before >= 0) editor.insertBefore(before, markup)
	else editor.append(root, markup)
}

// p:viewPr (ECMA-376 Part 1 §19.2.2.18) made to hold `aids`, the smallest edit: p:gridSpacing's size,
// p:cSldViewPr@snapToGrid and @showGuides set in place, p:guideLst replaced when its guides differ; zoom, panes,
// p:extLst and anything else untouched. A part already saying `aids` is left unedited.
export function spliceViewPr(document: XmlDocument, editor: XmlEditor, aids: SlideViewAids): Refused | undefined {
	const r = partReader(document)
	const root = document.documentElement()

	if (r.malformed || root < 0 || r.namespaces.elementUri(root) !== P_MAIN || document.localName(root) !== "viewPr")
		return refused("unsupported", "viewProps.xml is not a Transitional p:viewPr")

	const colon = document.name(root).indexOf(":")
	const q = qualifier(colon < 0 ? "" : document.name(root).slice(0, colon))

	// p:slideViewPr before p:gridSpacing: a part with neither gets both appended in schema order.
	spliceSlideView(r, editor, root, q, aids)

	const spacing = r.child(root, G.P, "gridSpacing")
	const grid = aids.grid

	if (spacing >= 0) {
		setNumber(r, editor, spacing, "cx", grid.cx)
		setNumber(r, editor, spacing, "cy", grid.cy)
	} else if (grid.cx !== DEFAULT_SLIDE_GRID.cx || grid.cy !== DEFAULT_SLIDE_GRID.cy) {
		insertInOrder(r, editor, root, AFTER_GRID, `<${q("gridSpacing")} cx="${String(grid.cx)}" cy="${String(grid.cy)}"/>`)
	}

	return undefined
}

function spliceSlideView(r: PartReader, editor: XmlEditor, root: number, q: (local: string) => string, aids: SlideViewAids): void {
	const grid = aids.grid
	const slideView = r.child(root, G.P, "slideViewPr")
	const common = slideView < 0 ? -1 : r.child(slideView, G.P, "cSldViewPr")

	if (common < 0) {
		if (grid.snap && !aids.showGuides && aids.guides.length === 0) return

		const markup = slideViewPrMarkup(q, aids, r.namespaces.prefixFor(root, A_MAIN) === "a")

		if (slideView >= 0) editor.replace(slideView, markup)
		else insertInOrder(r, editor, root, AFTER_SLIDE_VIEW, markup)

		return
	}

	if ((r.bool(common, "snapToGrid") ?? true) !== grid.snap) editor.setAttribute(common, "snapToGrid", grid.snap ? "1" : "0")
	if ((r.bool(common, "showGuides") ?? false) !== aids.showGuides) editor.setAttribute(common, "showGuides", aids.showGuides ? "1" : "0")

	const list = r.child(common, G.P, "guideLst")
	const written = list < 0 ? [] : r.children(list, G.P, "guide")
	const read = written.slice(0, MAX_SLIDE_GUIDES)

	if (sameGuides(r, read, aids.guides)) return

	// Guides past MAX_SLIDE_GUIDES were never read into the deck: kept, after the deck's.
	const unread = written[MAX_SLIDE_GUIDES]

	if (unread !== undefined) {
		for (const node of read) editor.remove(node)

		editor.insertBefore(unread, guideItems(q, aids.guides))

		return
	}

	const markup = guideListMarkup(q, aids.guides)

	if (list >= 0) {
		if (markup === "") editor.remove(list)
		else editor.replace(list, markup)
	} else {
		// CT_CommonSlideViewProperties: p:cViewPr, then p:guideLst.
		const view = r.child(common, G.P, "cViewPr")

		if (view >= 0) editor.insertAfter(view, markup)
		else editor.prepend(common, markup)
	}
}

// A whole viewProps part for the aids (a package without one); undefined when they are what a part without them means.
export function viewPrPart(aids: SlideViewAids, declaration: string): string | undefined {
	const grid = aids.grid
	const defaultGrid = grid.cx === DEFAULT_SLIDE_GRID.cx && grid.cy === DEFAULT_SLIDE_GRID.cy

	if (defaultGrid && grid.snap && !aids.showGuides && aids.guides.length === 0) return undefined

	const q = qualifier("p")
	const spacing = defaultGrid ? "" : `<p:gridSpacing cx="${String(grid.cx)}" cy="${String(grid.cy)}"/>`
	const slideView = grid.snap && !aids.showGuides && aids.guides.length === 0 ? "" : slideViewPrMarkup(q, aids, true)

	return `${declaration}<p:viewPr xmlns:a="${A_MAIN}" xmlns:r="${URIS["r"] ?? ""}" xmlns:p="${P_MAIN}">${slideView}${spacing}</p:viewPr>`
}
