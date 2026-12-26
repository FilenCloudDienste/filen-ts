import { canonicalName, OdfStyleSheet, type OdfListStyle, type OdfProperties, type OdfStyle } from "../../../odf/index"
import { parseLength } from "../../../odf/units"
import {
	boxesMovedSinceBase,
	galleryDesigns,
	heldStyles,
	odpGalleryMasterName,
	pageMappingSinceBase,
	textScaleOf,
	type GalleryDesign,
	type PageMapping
} from "../../../presentation/edit/apply/design"
import {
	refused,
	type Background,
	type Deck,
	type FillProps,
	type LineProps,
	type Refused,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type Xfrm
} from "../../../presentation/model"
import { formerName, isIssuedName, noteFormerName } from "../../../presentation/issuedNames"
import { filenTheme } from "../../../templates/themes/catalog"
import { themeName } from "../../../templates/themes/model"
import { cm as themeCm, odpGalleryMaster } from "../../../templates/themes/odp"
import { Namespaces, NodeKind, XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, parseXml } from "../../../xml/index"
import { Fragment } from "../../read/context"
import type { OdpEmitContext, OdpEmitFamily, OdpStylesApi } from "../emit"
import { resourceFillChanges, resourceLineChanges, type DrawResourceSink } from "../resources"
import {
	FILL_PROPERTIES,
	OdpStyles,
	attributeMarkup,
	elementMarkup,
	WRITTEN_NAMESPACES,
	cm,
	declared,
	hexColor,
	pt,
	setChild,
	setProperty,
	styleChanges,
	type StyleChanges
} from "../styles"
import { EMU_PER_PT } from "../../read/fills"
import { masterStyleOf } from "../../read/shapes"
import { BOXED, LINES, cornerRadiusOn } from "./box"
import { pictureFillEntry } from "./picture"
import { IDENTITY, groupMapping, lineEnds, placed, type Affine } from "./shape"
import { isRefused } from "../../../presentation/refusal"

// The design family's ODF: a page's background as its drawing-page style's fill (ODF 1.3 Part 3 §20.137 draw:fill,
// §20.146 draw:fill-color on style:drawing-page-properties §17.25), joined to the page style the slide family derives.
// A gradient, pattern or picture is a drawing resource of styles.xml's office:styles (§16.40 draw:gradient, §16.42
// draw:fill-image, §16.44 draw:opacity), written as the shape fills are (resources.ts): a pattern as LibreOffice's own
// pattern fill, its 8 × 8 tile repeated; a picture once per distinct image however many pages show it. What ODF holds
// only nearly (more than two gradient stops, a cropped picture) is refused, never written changed. A theme is a
// master page: the slide family writes the master references, odpDesignStyles the gallery's master pages.

type ResourceElement = Parameters<DrawResourceSink["named"]>[0]

// The drawing resources the saves of a deck's session wrote, by name: a name keeps its meaning for the session, so markup
// of any of its files (a copied page, one an undo put back) reads the same with any styles.xml that has them, and one
// that lacks a resource the content names is given it (resourcesFor).
const SESSION_RESOURCES = new WeakMap<Deck, Map<string, { readonly element: ResourceElement; readonly markup: string }>>()

// The session's resources `content` names that `styles` (the styles.xml it goes with) has not.
function resourcesFor(deck: Deck, content: Uint8Array, styles: Uint8Array | undefined): string {
	const made = SESSION_RESOURCES.get(deck)

	if (made === undefined) return ""

	const has = styles === undefined ? "" : decodeUtf8(styles)
	const missing = [...made].filter(([name]) => !has.includes(` draw:name="${name}"`))

	if (missing.length === 0) return ""

	const text = decodeUtf8(content)

	return missing.map(([name, { markup }]) => (text.includes(`"${name}"`) ? markup : "")).join("")
}

function missingResources(deck: Deck, sheet: OdfStyleSheet) {
	return [...(SESSION_RESOURCES.get(deck) ?? [])].filter(([name, { element }]) => sheet.drawResources.get(element)?.has(name) !== true)
}

// How many of the session's resources a sheet lacks (none is ever taken back).
export function missingSessionResources(deck: Deck, sheet: OdfStyleSheet): number {
	return missingResources(deck, sheet).length
}

// The session's resources given to a sheet of a styles.xml without them: what markup of any of its files means.
export function addSessionResources(deck: Deck, sheet: OdfStyleSheet): void {
	const made = missingResources(deck, sheet)

	if (made.length === 0) return

	const markup = `<office:document-styles><office:styles>${made.map(([, each]) => each.markup).join("")}</office:styles></office:document-styles>`
	const read = new OdfStyleSheet(parseXml(encodeUtf8(declared(markup, new Map()))), undefined)

	for (const [element, resources] of read.drawResources) {
		const own = sheet.drawResources.get(element)

		if (own === undefined) sheet.drawResources.set(element, resources)
		else for (const [name, resource] of resources) own.set(name, resource)
	}
}

// The drawing resources a source save's pages name: named past every name the file and the session have, each distinct
// one once; a pattern's tile stored once per distinct bytes, under a name no package of the session had. What was
// written only nearly is kept in `approximations` (the caller refuses it).
class SourceDrawResources implements DrawResourceSink {
	approximations: string[] = []
	private readonly tiles = new Map<string, string>()
	private readonly styles: OdpStylesApi
	private readonly deck: Deck
	private readonly taken: (element: ResourceElement, name: string) => boolean

	constructor(styles: OdpStylesApi, deck: Deck, taken: (element: ResourceElement, name: string) => boolean) {
		this.styles = styles
		this.deck = deck
		this.taken = taken
	}

	named(element: ResourceElement, attributes: string): string {
		const key = `resource ${element} ${attributes}`
		const held = formerName(this.deck, key)

		if (held !== undefined) return held

		const made = SESSION_RESOURCES.get(this.deck) ?? new Map<string, { element: ResourceElement; markup: string }>()
		const stem = `Filen${element.slice(5).replace(/(^|-)./gu, part => (part.at(-1) ?? "").toUpperCase())}`
		let name = ""

		for (let n = made.size + 1; name === "" || made.has(name) || this.taken(element, name); n++) name = `${stem}${String(n)}`

		SESSION_RESOURCES.set(this.deck, made)
		made.set(name, { element, markup: `<${element} draw:name="${name}"${attributes}/>` })
		noteFormerName(this.deck, key, name)

		return name
	}

	picture(bytes: Uint8Array, extension: string): string {
		let key = extension

		for (const byte of bytes) key += `,${String(byte)}`

		const held = this.tiles.get(key)

		if (held !== undefined) return held

		// The name a save of the session gave these bytes: the package's entry still (its own bytes), or taken back.
		const own = formerName(this.deck, `tile ${key}`)
		let path = own ?? ""

		for (
			let n = this.tiles.size + 1;
			path === "" || (path !== own && (this.styles.hasEntry?.(path) === true || isIssuedName(this.deck, path)));
			n++
		)
			path = `Pictures/filen-tile${String(n)}.${extension}`

		if (path !== own || this.styles.hasEntry?.(path) !== true)
			this.styles.addEntry(path, bytes, extension === "png" ? "image/png" : `image/${extension}`)

		this.tiles.set(key, path)
		noteFormerName(this.deck, `tile ${key}`, path)

		return path
	}

	part(part: string): string | undefined {
		const path = part.startsWith("/") ? part.slice(1) : part

		return this.styles.hasEntry === undefined || this.styles.hasEntry(path) ? path : undefined
	}

	approximated(what: string): void {
		this.approximations.push(what)
	}
}

// One sink per save (its OdpStyles).
const RESOURCES = new WeakMap<OdpStylesApi, SourceDrawResources>()

// The save's sink for drawing resources a source's styles.xml takes (odpDesignStyles writes those the content names).
export function sourceDrawResources(styles: OdpStylesApi, deck: Deck): DrawResourceSink {
	return resourcesOf(styles, deck)
}

function resourcesOf(styles: OdpStylesApi, deck: Deck): SourceDrawResources {
	let sink = RESOURCES.get(styles)

	if (sink === undefined) {
		const sheet = styles instanceof OdpStyles ? styles.sheet : undefined

		sink = new SourceDrawResources(styles, deck, (element, name) => sheet?.drawResources.get(element)?.has(name) === true)
		RESOURCES.set(styles, sink)
	}

	return sink
}

// The page style changes for a slide's background (undefined: the page inherits its master page's).
export function odpBackgroundStyle(
	changes: StyleChanges,
	background: Background | undefined,
	context: OdpEmitContext
): Refused | undefined {
	for (const name of FILL_PROPERTIES) setProperty(changes, "drawing-page", name, null)

	if (background === undefined) return undefined
	if (background.kind === "ref") return refused("unsupported", "a theme background style in an ODP deck")

	const fill = background.fill

	if (fill.kind === "solid") {
		const color = hexColor(fill.color)

		if (isRefused(color)) return color

		setProperty(changes, "drawing-page", "draw:fill", "solid")
		setProperty(changes, "drawing-page", "draw:fill-color", color)
		setProperty(changes, "drawing-page", "draw:background-size", "full")

		return undefined
	}

	if (fill.kind === "group") return refused("unsupported", "a group fill as a page background")

	const failed = odpResourceFill(changes, fill, context, "drawing-page")

	if (failed !== undefined) return failed

	setProperty(changes, "drawing-page", "draw:background-size", "full")

	return undefined
}

// A gradient, pattern or picture fill (of a page's background, or of a shape's or a table cell's graphic properties in
// a source's save) as a drawing resource of styles.xml; what ODF holds only nearly is refused, never written changed.
export function odpResourceFill(
	changes: StyleChanges,
	fill: Exclude<FillProps, { kind: "solid" | "group" }>,
	context: OdpEmitContext,
	family: "graphic" | "loext:graphic" | "drawing-page"
): Refused | undefined {
	const what = family === "drawing-page" ? "a page background" : family === "graphic" ? "a shape's fill" : "a cell's fill"

	// A gradient needs its two ends (draw:start-color, draw:end-color): one without stops has nothing to write.
	if (fill.kind === "gradient" && fill.stops.length === 0) return refused("unsupported", `${what} gradient without stops`)

	let written: FillProps = fill

	if (fill.kind === "picture" && fill.inserted !== undefined) {
		const entry = pictureFillEntry(context, fill)

		if (isRefused(entry)) return entry

		const { inserted: _inserted, ...rest } = fill

		written = { ...rest, part: `/${entry}` }
	}

	const sink = resourcesOf(context.styles, context.deck)
	const before = sink.approximations.length

	if (!resourceFillChanges(changes, written, sink, family)) return refused("notFound", `the picture of ${what}`)

	const approximated = sink.approximations.slice(before)

	if (approximated.length > 0) {
		sink.approximations = sink.approximations.slice(0, before)

		return refused("unsupported", `${what} ODF holds only nearly: ${approximated.join(", ")}`)
	}

	return undefined
}

// A line's dash and ends (drawing resources) written into a source's styles.xml; a dash ODF holds only nearly is
// refused, never written changed.
export function odpResourceLine(changes: StyleChanges, line: LineProps, context: OdpEmitContext): Refused | undefined {
	const sink = resourcesOf(context.styles, context.deck)
	const before = sink.approximations.length

	resourceLineChanges(changes, line, sink)

	const approximated = sink.approximations.slice(before)

	if (approximated.length === 0) return undefined

	sink.approximations = sink.approximations.slice(0, before)

	return refused("unsupported", `a shape's line ODF holds only nearly: ${approximated.join(", ")}`)
}

// Asked by the slide family for a page's background: a refusal when the background cannot be written, else
// "unchanged" (the slide family writes the properties into the page style, odpBackgroundStyle).
export const emitOdpDesign: OdpEmitFamily = {
	emit(request, context) {
		if (request.shape !== undefined) return refused("unsupported", "odp emit design: a shape's element")

		const refusal = odpBackgroundStyle(styleChanges(), request.slide.background, context)

		return refusal ?? { kind: "unchanged" }
	}
}

// --- styles.xml: the slide size ---

function sizeEdits(deck: Deck, fragment: Fragment, editor: XmlEditor): Refused | undefined {
	const document = fragment.document
	const layouts = new Set<string>()
	// An attribute under the name the element writes it with (its own prefix), else the canonical one.
	const set = (node: number, canonical: string, value: string): void => {
		const raw = document.attributes(node).find(attribute => {
			const colon = attribute.name.indexOf(":")

			return (
				colon > 0 &&
				canonicalName(fragment.namespaces.uri(node, attribute.name.slice(0, colon)), attribute.name.slice(colon + 1)) === canonical
			)
		})

		editor.setAttribute(node, raw?.name ?? canonical, value)
	}

	for (const ref of deck.masters) {
		const master = deck.nodes.get(ref)
		const src = master?.src

		if (master === undefined || src?.format !== "odp" || src.part !== fragment.part) continue

		const layout = fragment.attributes(src.node).get("style:page-layout-name")

		if (layout !== undefined) layouts.add(layout)

		// Nothing moved since the file was read: every master shape stands where the file has it.
		const refusal = boxesMovedSinceBase(deck) ? moveShapes(master.shapes, fragment, set, pageMappingSinceBase(deck)) : undefined

		if (refusal !== undefined) return refusal
	}

	for (let node = 1; node < document.count; node++) {
		if (fragment.name(node) !== "style:page-layout" || !layouts.has(fragment.attributes(node).get("style:name") ?? "")) continue

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (fragment.name(child) !== "style:page-layout-properties") continue

			set(child, "fo:page-width", cm(deck.size.cx))
			set(child, "fo:page-height", cm(deck.size.cy))
		}
	}

	scaleFontSizes(deck, fragment, set)

	return undefined
}

const FONT_SIZES = ["fo:font-size", "style:font-size-asian", "style:font-size-complex"] as const

// The text sizes a scaled change scales with the content, as the model's ContentScaler does: font sizes (§20.190
// fo:font-size and its Asian and complex twins) and point paragraph spacing (§20.209 fo:margin-top, §20.206
// fo:margin-bottom, §20.204 fo:line-height, §20.317 style:line-height-at-least), each by properties kind with the
// model's range (hundredths of a point). A percentage scales with what it is relative to. A frame's fo:padding-* keeps
// its size, as LibreOffice 7.5 keeps it when it scales a presentation to a new page size (measured over UNO,
// .uno:PageSize with ScaleObjects), and as the model's ContentScaler keeps a text body's insets.
const SCALED_SIZES = [
	{ kind: "text", element: "style:text-properties", names: FONT_SIZES, range: [100, 400_000] },
	{
		kind: "paragraph",
		element: "style:paragraph-properties",
		names: ["fo:margin-top", "fo:margin-bottom", "fo:line-height", "style:line-height-at-least"],
		range: [0, 158_400]
	}
] as const

// Indents a scaled change scales with the text, as the model's ContentScaler scales a level's marL, marR, indent and
// defTabSz: §20.199 fo:margin-left, §20.200 fo:margin-right, §20.215 fo:text-indent and style:tab-stop-distance, in
// EMU (ST_TextIndent's range); and the positions of its tab stops (style:tab-stop).
const SCALED_INDENTS = {
	kind: "paragraph",
	element: "style:paragraph-properties",
	names: ["fo:margin-left", "fo:margin-right", "fo:text-indent", "style:tab-stop-distance"],
	range: [-51_206_400, 51_206_400]
} as const

const TAB_STOPS = "style:tab-stops"
const TAB_STOP = "style:tab-stop"
const TAB_POSITION = "style:position"

const EMU_PER_UNIT: Readonly<Record<string, number>> = { cm: 360_000, mm: 36_000, in: 914_400, pt: 12_700, pc: 152_400 }

// An indent at `scale`, rounded to the EMU as the reader reads it and written in the unit it was written in (points for
// one LibreOffice reads in another unit); undefined for what is not an absolute length.
function scaledIndent(value: string | undefined, scale: number, [min, max]: readonly [number, number]): string | undefined {
	const points = parseLength(value)

	if (points === undefined || value === undefined) return undefined

	const emu = Math.min(max, Math.max(min, Math.round(Math.round(points * EMU_PER_PT) * scale)))
	const unit = /[a-z]+$/u.exec(value.trim())?.[0] ?? "pt"
	const per = EMU_PER_UNIT[unit] ?? EMU_PER_PT
	const fixed = (emu / (unit in EMU_PER_UNIT ? per : EMU_PER_PT)).toFixed(6)
	const trimmed = fixed.includes(".") ? fixed.replace(/0+$/u, "").replace(/\.$/u, "") : fixed

	return `${trimmed === "-0" ? "0" : trimmed}${unit in EMU_PER_UNIT ? unit : "pt"}`
}

// A length at `scale`, rounded as the reader and the model round it (hundredths of a point), so that what is written
// reads back as the model holds it; undefined for what is not an absolute length.
function scaledLength(value: string | undefined, scale: number, [min, max]: readonly [number, number]): string | undefined {
	const points = parseLength(value)

	return points === undefined ? undefined : pt(Math.min(max, Math.max(min, Math.round(Math.round(points * 100) * scale))) / 100)
}

// The style names a gallery design brought (its master page name and a separator, as galleryEdits takes them out).
function galleryOwned(deck: Deck): (name: string) => boolean {
	const masters = [...galleryDesigns(deck).values()].map(design => design.names.master)

	return name => masters.some(master => name === master || name.startsWith(`${master}_`) || name.startsWith(`${master}-`))
}

// The styles only notes pages use: named by something inside a master page's presentation:notes (§16.19) and by
// nothing outside one.
function notesOnly(fragment: Fragment): Set<string> {
	const document = fragment.document
	const inNotes = new Uint8Array(document.count)
	const inside = new Set<string>()
	const outside = new Set<string>()

	for (let node = 1; node < document.count; node++) {
		if (document.kind(node) !== NodeKind.Element) continue

		const parent = document.parent(node)

		inNotes[node] = fragment.name(node) === "presentation:notes" || (parent > 0 && inNotes[parent] === 1) ? 1 : 0

		for (const attribute of document.attributes(node))
			if (attribute.name.endsWith("style-name")) (inNotes[node] === 1 ? inside : outside).add(attribute.value)
	}

	for (const name of outside) inside.delete(name)

	return inside
}

// The text sizes of styles.xml (the master pages' presentation styles, the default style) at the text scale the content
// took, as LibreOffice scales a master's presentation styles with its objects. Left as they are: the notes styles (a
// "-notes" presentation style, a style only notes pages use: a notes page keeps its size, and the change does not
// scale its text), and a gallery design's styles (made again at the new size from the theme, its sizes the theme's).
function scaleFontSizes(deck: Deck, fragment: Fragment, set: (node: number, canonical: string, value: string) => void): void {
	const scale = textScaleOf(deck)

	if (scale === 1) return

	const document = fragment.document
	const root = document.documentElement()
	const owned = galleryOwned(deck)
	const notes = notesOnly(fragment)
	const kept = new Map<number, boolean>()

	for (let node = 1; node < document.count; node++) {
		const sizes = SCALED_SIZES.find(each => each.element === fragment.name(node))

		if (sizes === undefined) continue

		// The style holding the properties: the child of a container of the root.
		let top = node

		while (top > 0 && document.parent(top) > 0 && document.parent(document.parent(top)) !== root) top = document.parent(top)

		let keep = kept.get(top)

		if (keep === undefined) {
			const style = fragment.attributes(top)
			const name = style.get("style:name") ?? ""

			keep = owned(name) || notes.has(name) || (style.get("style:family") === "presentation" && name.endsWith("-notes"))
			kept.set(top, keep)
		}

		if (keep) continue

		const attributes = fragment.attributes(node)

		for (const each of sizes.names) {
			const value = scaledLength(attributes.get(each), scale, sizes.range)

			if (value !== undefined) set(node, each, value)
		}

		if (sizes.element !== SCALED_INDENTS.element) continue

		for (const each of SCALED_INDENTS.names) {
			const value = scaledIndent(attributes.get(each), scale, SCALED_INDENTS.range)

			if (value !== undefined) set(node, each, value)
		}

		for (let stops = document.firstChildElement(node); stops >= 0; stops = document.nextSiblingElement(stops)) {
			if (fragment.name(stops) !== TAB_STOPS) continue

			for (let stop = document.firstChildElement(stops); stop >= 0; stop = document.nextSiblingElement(stop)) {
				if (fragment.name(stop) !== TAB_STOP) continue

				const value = scaledIndent(fragment.attributes(stop).get(TAB_POSITION), scale, SCALED_INDENTS.range)

				if (value !== undefined) set(stop, TAB_POSITION, value)
			}
		}
	}
}

// --- Text kept as written (a locked frame or group) at a text scale ---

// The style family an element's text style reference names: a paragraph's (and a drawing object's text style, §19.226
// draw:text-style-name), or a span's or link's text style.
const KEPT_REFERENCES = /<(text:p|text:h|text:span|text:a|text:list|text:list-item|draw:[\w-]+)\b[^>]*>/gu
const KEPT_NAMES = /(\s)(text:style-name|text:cond-style-name|text:style-override|draw:text-style-name)="([^"]*)"/gu

type KeptFamily = "paragraph" | "text" | "list"

function keptFamily(element: string, attribute: string): KeptFamily | undefined {
	if (element.startsWith("draw:")) return attribute === "draw:text-style-name" ? "paragraph" : undefined
	if (element === "text:list") return attribute === "text:style-name" ? "list" : undefined
	if (element === "text:list-item") return attribute === "text:style-override" ? "list" : undefined
	if (element === "text:p" || element === "text:h") return attribute === "draw:text-style-name" ? undefined : "paragraph"

	return attribute === "text:style-name" ? "text" : undefined
}

// What a kept shape's names map to: family, source name and text scale → the scaled copy's name (the
// source name when the style states nothing the scale changes); the copies' own names, which are never renamed again.
export interface KeptTextNames {
	readonly renamed: Map<string, string>
	readonly copies: Set<string>
}

export function keptTextNames(): KeptTextNames {
	return { renamed: new Map(), copies: new Set() }
}

// Set before the style names of text written from the model inside a kept shape (a member's of a kept group), whose
// sizes are the session's already, while the rest of the shape is scaled: a name XML cannot hold.
const WRITTEN_NAME = "\u0001"

export function markWrittenText(markup: string): string {
	return markup.replace(KEPT_NAMES, `$1$2="${WRITTEN_NAME}$3"`)
}

export function unmarkWrittenText(markup: string): string {
	return markup.replaceAll(WRITTEN_NAME, "")
}

// A list level's lengths a scaled change scales (§19.856 text:space-before, §19.835 text:min-label-width, §19.834
// text:min-label-distance, an image bullet's fo:width and fo:height; in label alignment fo:margin-left, fo:text-indent
// and text:list-tab-stop-position), and its absolute bullet size.
const LIST_LENGTHS = ["text:space-before", "text:min-label-width", "text:min-label-distance", "fo:width", "fo:height"] as const
const LABEL_LENGTHS = ["fo:margin-left", "fo:text-indent", "text:list-tab-stop-position"] as const
const LEVEL_ELEMENTS: Readonly<Record<string, string>> = {
	bullet: "text:list-level-style-bullet",
	number: "text:list-level-style-number",
	image: "text:list-level-style-image"
}

function scaledAttributes(
	attributes: ReadonlyMap<string, string>,
	names: readonly string[],
	scaled: (value: string | undefined) => string | undefined
): { readonly attributes: Map<string, string>; readonly changed: boolean } {
	const out = new Map(attributes)
	let changed = false

	for (const name of names) {
		const value = scaled(attributes.get(name))

		if (value !== undefined && value !== attributes.get(name)) {
			out.set(name, value)
			changed = true
		}
	}

	return { attributes: out, changed }
}

// An automatic list style's levels at `scale`, as level markup for a new list style; undefined when no level states a
// length or bullet size the scale changes.
function scaledListLevels(list: OdfListStyle, scale: number): string | undefined {
	const indent = (value: string | undefined): string | undefined => scaledIndent(value, scale, SCALED_INDENTS.range)
	const size = (value: string | undefined): string | undefined => scaledLength(value, scale, [100, 400_000])
	let changed = false
	let out = ""

	for (const level of [...list.levels.values()].sort((a, b) => a.level - b.level)) {
		const element = LEVEL_ELEMENTS[level.kind] ?? "text:list-level-style-bullet"
		const properties = scaledAttributes(level.properties.attributes, LIST_LENGTHS, indent)
		const children = level.properties.children.map(child => {
			if (child.name !== "style:list-level-label-alignment") return elementMarkup(child)

			const label = scaledAttributes(child.attributes, LABEL_LENGTHS, indent)

			changed ||= label.changed

			return elementMarkup({ ...child, attributes: label.attributes })
		})
		const text = level.textProperties === undefined ? undefined : scaledAttributes(level.textProperties.attributes, FONT_SIZES, size)

		changed ||= properties.changed || text?.changed === true

		const levelProperties =
			properties.attributes.size === 0 && children.length === 0
				? ""
				: children.length === 0
					? `<style:list-level-properties${attributeMarkup(properties.attributes)}/>`
					: `<style:list-level-properties${attributeMarkup(properties.attributes)}>${children.join("")}</style:list-level-properties>`
		const textProperties =
			text === undefined || level.textProperties === undefined
				? ""
				: elementMarkup({
						name: "style:text-properties",
						attributes: text.attributes,
						children: level.textProperties.children,
						text: ""
					})
		const inner = levelProperties + textProperties

		out +=
			inner === ""
				? `<${element}${attributeMarkup(level.attributes)}/>`
				: `<${element}${attributeMarkup(level.attributes)}>${inner}</${element}>`
	}

	return changed ? out : undefined
}

// The markup of a shape kept as written (its text is never written from the model) at the text scale the content took
// since it was written (OdpWriteEnv.textScale): each automatic paragraph or text style its text names that states a font size,
// spacing or indent is written again scaled under a new name, and the reference renamed; the rest is the markup as it
// was. At scale 1 (no change, or an undo back to that state) the markup is returned unchanged.
export function odpKeptTextMarkup(
	markup: string,
	scale: number,
	styles: Pick<OdpStyles, "style" | "derived" | "list" | "sheet" | "scope">,
	names: KeptTextNames
): string {
	if (scale === 1) return markup

	const rename = (family: KeptFamily, name: string): string => {
		if (names.copies.has(name) || name.startsWith(WRITTEN_NAME)) return name

		const key = `${family}\u0000${name}\u0000${String(scale)}`
		const known = names.renamed.get(key)

		if (known !== undefined) return known

		if (family === "list") {
			const list = styles.sheet.listStyle(name, styles.scope)
			const levels = list?.automatic === true ? scaledListLevels(list, scale) : undefined
			const copy = levels === undefined ? name : styles.list(levels)

			names.renamed.set(key, copy)
			names.copies.add(copy)

			return copy
		}

		const style = styles.style(family, name)
		const changes = styleChanges()
		const named = new Map<string, string>()

		if (style?.automatic === true) {
			// A paragraph style naming a list style (§19.509 style:list-style-name): its copy names the list's copy.
			const list = style.attributes.get("style:list-style-name")

			if (family === "paragraph" && list !== undefined && list !== "") {
				const copy = rename("list", list)

				if (copy !== list) named.set("style:list-style-name", copy)
			}

			scaledStyleChanges(changes, style, scale)
		}

		const next =
			changes.attributes.size === 0 && changes.children.size === 0 && named.size === 0
				? name
				: styles.derived(family, name, changes, "", named)

		names.renamed.set(key, next)
		names.copies.add(next)

		return next
	}

	return renamedReferences(markup, rename)
}

function renamedReferences(markup: string, rename: (family: KeptFamily, name: string) => string): string {
	return markup.replace(KEPT_REFERENCES, (tag: string, element: string) =>
		tag.replace(KEPT_NAMES, (whole: string, space: string, attribute: string, value: string) => {
			const family = keptFamily(element, attribute)

			return family === undefined ? whole : `${space}${attribute}="${rename(family, value)}"`
		})
	)
}

// The sizes, indents and tab stops of `whole` as the source has them, for a style of its own to state while styles.xml
// scales them; but for those `kept` says stay as they are.
function unscaledChanges(whole: (kind: string) => OdfProperties, kept: (kind: string, name: string) => boolean): StyleChanges {
	const changes = styleChanges()

	for (const { kind, names } of [...SCALED_SIZES, SCALED_INDENTS]) {
		const { attributes, children } = whole(kind)

		for (const each of names) {
			const value = attributes.get(each)

			if (value !== undefined && !kept(kind, each) && (parseLength(value) ?? 0) !== 0) setProperty(changes, kind, each, value)
		}

		const stops = kind === SCALED_INDENTS.kind ? children.find(child => child.name === TAB_STOPS) : undefined

		if (stops !== undefined && !kept(kind, TAB_STOPS)) setChild(changes, kind, TAB_STOPS, elementMarkup(stops))
	}

	return changes
}

function states(properties: OdfProperties | undefined, name: string): boolean {
	return properties !== undefined && (properties.attributes.has(name) || properties.children.some(child => child.name === name))
}

// What an automatic style states itself: content.xml's, never scaled.
function ownStates(style: OdfStyle | undefined, kind: string, name: string): boolean {
	return style?.automatic === true && states(style.properties.get(kind), name)
}

const isEmpty = (changes: StyleChanges): boolean => changes.attributes.size === 0 && changes.children.size === 0

// The markup of a page's notes at a text scale: a scaled change leaves notes as they are, but scales the styles of
// styles.xml their text may take a size, indent or tab stop from (scaleFontSizes). Each paragraph or text style that
// takes one from a common style, and the style of each notes shape that does (or takes one from the default style), is
// written again under a new name stating it as the source has it. `names`: what this save renamed so far; `master`: the
// page's master page.
export function odpNotesTextMarkup(markup: string, styles: OdpStyles, names: Map<string, string>, master: string | undefined): string {
	const context = styles.env.context
	const text = renamedReferences(markup, (family, name) => {
		const key = `${family}\u0000${name}`
		const known = names.get(key)

		if (known !== undefined) return known

		const style = family === "list" ? undefined : styles.style(family, name)
		const changes =
			style === undefined
				? styleChanges()
				: unscaledChanges(
						kind => context.ownProperties(family, name, styles.scope, kind),
						(kind, each) => ownStates(style, kind, each)
					)
		const next = isEmpty(changes) ? name : styles.derived(family, name, changes)

		names.set(key, next)

		return next
	})

	return text.replace(NOTES_SHAPES, tag => {
		const attribute = (name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag)?.[1]
		const presentation = attribute("presentation:style-name")
		const graphic = attribute("draw:style-name")
		// The notes' own style (a "-notes" one, never scaled): the one named goes over the graphic style, its class's
		// (without one named) under it.
		const base = presentation === undefined ? masterStyleOf(context, master, attribute("presentation:class")) : undefined
		const chainStates = (family: string, name: string | undefined, kind: string, each: string): boolean =>
			name !== undefined && states(context.ownProperties(family, name, styles.scope, kind), each)
		const [family, name] = presentation === undefined ? (["graphic", graphic] as const) : (["presentation", presentation] as const)
		const key = ["shape", presentation ?? "", graphic ?? "", base ?? ""].join("\u0000")
		let next = names.get(key)

		if (next === undefined) {
			const style = graphic === undefined ? undefined : styles.style("graphic", graphic)

			// A style this save made holds what the shape needs.
			if (graphic !== undefined && style === undefined) return tag

			const changes = unscaledChanges(
				kind => context.shapeProperties(graphic, undefined, styles.scope, kind),
				(kind, each) =>
					chainStates("presentation", presentation, kind, each) ||
					ownStates(style, kind, each) ||
					(chainStates("presentation", base, kind, each) && !chainStates("graphic", graphic, kind, each))
			)

			next = isEmpty(changes) ? (name ?? "") : styles.derived(family, name, changes)
			names.set(key, next)
		}

		if (next === (name ?? "")) return tag

		const written = presentation === undefined ? "draw:style-name" : "presentation:style-name"

		return name === undefined
			? tag.replace(/^<[\w:-]+/u, start => `${start} ${written}="${escapeAttribute(next)}"`)
			: tag.replace(`${written}="${name}"`, () => `${written}="${escapeAttribute(next)}"`)
	})
}

// The notes shapes that hold text.
const NOTES_SHAPES = /<draw:(?:frame|custom-shape)\b[^>]*>/gu

// A source shape's own style as a written shape takes it while the content is at a text scale since the shape's markup
// was written (OdpWriteEnv.textScale, a scaled slide size change): its own text sizes scaled, as the reader lays them over every level of the
// shape's text (the shape's lstStyle, which the change scaled in the model). Each value comes from the
// style that markup names, so a style is scaled once however often a save asks, and the derived copy
// the shape writer makes of the changes belongs to that shape alone (a notes frame sharing the source style keeps
// it). A common style is styles.xml's, scaled there (scaleFontSizes); sizes `changes` already sets are the model's.
export function odpScaledTextChanges(changes: StyleChanges, scale: number, style: OdfStyle | undefined): void {
	if (scale !== 1 && style?.automatic === true) scaledStyleChanges(changes, style, scale)
}

// What a scale changes in a style's own text and paragraph properties (its sizes, spacing, indents and tab stops), but
// for what `changes` already sets.
function scaledStyleChanges(changes: StyleChanges, style: OdfStyle, scale: number): void {
	for (const sizes of [...SCALED_SIZES, SCALED_INDENTS]) {
		const attributes = style.properties.get(sizes.kind)?.attributes

		if (attributes === undefined) continue

		for (const name of sizes.names) {
			if (changes.attributes.get(sizes.kind)?.has(name) === true) continue

			const value =
				sizes === SCALED_INDENTS
					? scaledIndent(attributes.get(name), scale, sizes.range)
					: scaledLength(attributes.get(name), scale, sizes.range)

			if (value !== undefined) setProperty(changes, sizes.kind, name, value)
		}
	}

	const stops = style.properties.get(SCALED_INDENTS.kind)?.children.find(child => child.name === TAB_STOPS)

	if (stops === undefined || changes.children.get(SCALED_INDENTS.kind)?.has(TAB_STOPS) === true) return

	const children = stops.children.map(stop => ({
		...stop,
		attributes: scaledAttributes(stop.attributes, [TAB_POSITION], value => scaledIndent(value, scale, SCALED_INDENTS.range)).attributes
	}))

	setChild(changes, SCALED_INDENTS.kind, TAB_STOPS, elementMarkup({ ...stops, children }))
}

function emuOf(value: string | undefined): number | undefined {
	const points = parseLength(value)

	return points === undefined ? undefined : points * EMU_PER_PT
}

// The master page shapes the change moved, each written at its new box. A group (draw:g, §10.3.15) takes no box of
// its own: the reader makes its box its members' bounds, so its members are written through the group's mapping of
// its child space. A boxed shape takes svg:x/y/width/height (§19.540–19.574), a line its ends (§19.570–19.573). A
// shape placed by draw:transform (§19.229, its steps applied in the order written) keeps its own steps: a turn and a
// translation as LibreOffice writes them take the moved translation; any other list takes the size changes' page
// mapping after its own. What would not be written whole (a routed connector, an element without a box, a mirrored
// group) is refused when the change is sent (masterMoveRefusal), so a shape is never written half-moved.
function moveShapes(
	shapes: readonly ShapeNode[],
	fragment: Fragment,
	set: (node: number, canonical: string, value: string) => void,
	page: PageMapping,
	mapping: Affine = IDENTITY
): Refused | undefined {
	for (const shape of shapes) {
		const src = shape.src
		const xfrm = shape.xfrm

		if (xfrm === undefined || src?.format !== "odp" || src.part !== fragment.part) continue

		const unmovable = unmovableMasterShape(shape, fragment)

		if (unmovable !== undefined) return unmovable

		const name = fragment.name(src.node)
		const attributes = fragment.attributes(src.node)
		const transform = attributes.get("draw:transform")
		const keepCorners = (box: Xfrm): void => {
			const radius =
				name === "draw:rect" ? cornerRadiusOn(shape, attributes.get("draw:corner-radius"), cm(box.cx), cm(box.cy)) : undefined

			if (radius !== undefined) set(src.node, "draw:corner-radius", radius)
		}

		if (name === "draw:g") {
			const group = groupMapping(mapping, xfrm)

			if (isRefused(group)) return group

			const refusal = moveShapes(shape.children ?? [], fragment, set, page, group)

			if (refusal !== undefined) return refusal

			continue
		}

		if (transform !== undefined) {
			const turned = TURNED.exec(transform)
			const tx = emuOf(turned?.[2])
			const ty = emuOf(turned?.[3])

			if (turned !== null && tx !== undefined && ty !== undefined && !attributes.has("svg:x") && !attributes.has("svg:y")) {
				const box = placed(xfrm, mapping)

				set(src.node, "svg:width", cm(box.cx))
				set(src.node, "svg:height", cm(box.cy))
				keepCorners(box)
				set(
					src.node,
					"draw:transform",
					`rotate (${turned[1] ?? "0"}) translate (${cm(tx * page.scale + page.dx)} ${cm(ty * page.scale + page.dy)})`
				)
			} else if (page.scale !== 1 || page.dx !== 0 || page.dy !== 0) {
				const scale = String(Number(page.scale.toFixed(12)))

				set(src.node, "draw:transform", `${transform.trim()} scale (${scale} ${scale}) translate (${cm(page.dx)} ${cm(page.dy)})`)
			}

			continue
		}

		if (LINES.has(name)) {
			const ends = lineEnds(xfrm, mapping).map(cm)
			const names = ["svg:x1", "svg:y1", "svg:x2", "svg:y2"] as const

			if (names.every((each, index) => sameLength(attributes.get(each), ends[index]))) continue

			for (const [index, each] of names.entries()) set(src.node, each, ends[index] as string)

			continue
		}

		const box = placed(xfrm, mapping)
		const wanted = [box.x, box.y, box.cx, box.cy].map(cm)
		const names = ["svg:x", "svg:y", "svg:width", "svg:height"] as const

		if (names.every((each, index) => sameLength(attributes.get(each), wanted[index]))) continue
		// A turn comes only from draw:transform (above): a box turned here has no way to be written.
		if (box.rot !== 0) return refused("unsupported", "a master page shape turned by its group, resized with the slide")

		for (const [index, each] of names.entries()) set(src.node, each, wanted[index] as string)

		keepCorners(box)
	}

	return undefined
}

// draw:transform as LibreOffice writes a turned box: "rotate (angle) translate (x y)".
const TURNED = /^\s*rotate\s*\(\s*([-+0-9.eE]+)\s*\)\s*translate\s*\(\s*([^\s,)]+)[\s,]+([^\s,)]+)\s*\)\s*$/u

// What keeps a master page shape from being written moved: a routed connector (its svg:d route stays where it was), an
// element that takes no box, a mirrored group.
function unmovableMasterShape(shape: ShapeNode, fragment: Fragment): Refused | undefined {
	const src = shape.src

	if (shape.xfrm === undefined || src?.format !== "odp" || src.part !== fragment.part) return undefined

	const name = fragment.name(src.node)

	if (name === "draw:g") {
		if (shape.xfrm.flipH || shape.xfrm.flipV) return refused("unsupported", "a mirrored group on a master page, resized with the slide")

		for (const child of shape.children ?? []) {
			const refusal = unmovableMasterShape(child, fragment)

			if (refusal !== undefined) return refusal
		}

		return undefined
	}

	if (LINES.has(name))
		return fragment.attributes(src.node).has("svg:d")
			? refused("unsupported", `a routed ${name} on a master page, resized with the slide`)
			: undefined

	return BOXED.has(name) ? undefined : refused("unsupported", `the box of a master page ${name}, resized with the slide`)
}

// A scaled size change that moves the content, refused when it is sent over a master page shape of styles.xml the save
// could not write moved.
export function masterMoveRefusal(deck: Deck, fragment: Fragment): Refused | undefined {
	for (const ref of deck.masters) {
		const master = deck.nodes.get(ref)

		if (master?.src?.format !== "odp" || master.src.part !== fragment.part) continue

		for (const shape of master.shapes) {
			const refusal = unmovableMasterShape(shape, fragment)

			if (refusal !== undefined) return refusal
		}
	}

	return undefined
}

// Whether a written length is `wanted` (cm, as cm() writes it) within an EMU.
function sameLength(written: string | undefined, wanted: string | undefined): boolean {
	const a = emuOf(written)
	const b = emuOf(wanted)

	return a !== undefined && b !== undefined && Math.abs(a - b) <= 1
}

// --- styles.xml: drawing resources and gallery master pages ---

// The containers of office:document-styles, in the order the schema has them (§3.15.3).
const CONTAINERS = ["office:font-face-decls", "office:styles", "office:automatic-styles", "office:master-styles"] as const

type Container = (typeof CONTAINERS)[number]

// styles.xml as a source save writes it (undefined when it stays as it was): the slide size (sizeEdits), the drawing
// resources the save's `content` names (gradients, pictures and tiles of backgrounds), and the gallery master
// pages this session made: each one the deck has, written in the deck's master order with its font faces,
// presentation styles, automatic styles and page layout at the deck's size (written again when the size differs);
// each one it no longer has, taken out with the styles it brought. The file's own master pages are never removed.
export function odpDesignStyles(
	deck: Deck,
	fragment: Fragment | undefined,
	sized: boolean,
	content: Uint8Array
): Uint8Array | Refused | undefined {
	const held = heldStyles(deck)
	const resources = resourcesFor(deck, content, held ?? fragment?.document.bytes)

	// An undo put styles.xml back in a state the file had before a save since: written as that file had it.
	if (held !== undefined) {
		if (resources === "") return held

		const document = parseXml(held)
		const editor = new XmlEditor(document)
		const back = new Fragment(document, new Namespaces(document, { lenient: true }), "styles.xml", -1, "styles", 0)

		addToContainers(back, editor, containersOf(back), new Map([["office:styles", resources]]))

		return editor.serialize()
	}

	const gallery = [...galleryDesigns(deck).entries()]

	if (!sized && resources === "" && gallery.length === 0) return undefined
	if (fragment === undefined)
		return resources === "" && !sized && gallery.every(([ref]) => !deck.masters.includes(ref))
			? undefined
			: refused("unsupported", "a package without styles.xml")

	const document = fragment.document
	const editor = new XmlEditor(document)
	const containers = containersOf(fragment)
	const pending = new Map<Container, string>()
	const add = (container: Container, markup: string): void => {
		pending.set(container, (pending.get(container) ?? "") + markup)
	}

	if (sized) {
		const refusal = sizeEdits(deck, fragment, editor)

		if (refusal !== undefined) return refusal
	}

	if (resources !== "") add("office:styles", resources)

	const galleryRefusal = galleryEdits(deck, fragment, editor, containers, add, gallery)

	if (galleryRefusal !== undefined) return galleryRefusal

	addToContainers(fragment, editor, containers, pending)

	return editor.changed ? editor.serialize() : undefined
}

function containersOf(fragment: Fragment): Map<Container, number> {
	const document = fragment.document
	const out = new Map<Container, number>()

	for (let child = document.firstChildElement(document.documentElement()); child >= 0; child = document.nextSiblingElement(child)) {
		const name = fragment.name(child) as Container

		if (CONTAINERS.includes(name) && !out.has(name)) out.set(name, child)
	}

	return out
}

// New children of each container, last in it (a container the file lacks is made, in its place among the others).
function addToContainers(
	fragment: Fragment,
	editor: XmlEditor,
	containers: ReadonlyMap<Container, number>,
	pending: ReadonlyMap<Container, string>
): void {
	const root = fragment.document.documentElement()
	const scope = fragment.namespaces.inScope(root)

	for (const [index, container] of CONTAINERS.entries()) {
		const markup = pending.get(container)

		if (markup === undefined || markup === "") continue

		const node = containers.get(container)

		if (node !== undefined) {
			editor.append(node, declaredEach(markup, scope))

			continue
		}

		const made = declared(`<${container}>${markup}</${container}>`, scope)
		const after = CONTAINERS.slice(index + 1)
			.map(name => containers.get(name))
			.find(found => found !== undefined)

		if (after === undefined) editor.append(root, made)
		else editor.insertBefore(after, made)
	}
}

// Each top-level element of `markup` with the declarations it needs where it goes.
function declaredEach(markup: string, scope: ReadonlyMap<string, string>): string {
	if ([...Object.entries(WRITTEN_NAMESPACES)].every(([prefix, uri]) => !markup.includes(`${prefix}:`) || scope.get(prefix) === uri))
		return markup

	let out = ""
	let depth = 0
	let start = 0

	for (const match of markup.matchAll(/<(\/?)[^>]*?(\/?)>/gu)) {
		const closing = match[1] === "/"
		const empty = match[2] === "/"

		if (!closing && depth === 0) start = match.index
		if (!closing && !empty) depth++
		if (closing) depth--
		if (depth === 0) {
			out += declared(markup.slice(start, match.index + match[0].length), scope)
		}
	}

	return out
}

function galleryEdits(
	deck: Deck,
	fragment: Fragment,
	editor: XmlEditor,
	containers: ReadonlyMap<Container, number>,
	add: (container: Container, markup: string) => void,
	gallery: readonly (readonly [SlideRef, GalleryDesign])[]
): Refused | undefined {
	const document = fragment.document
	const named = (container: Container, element: string): Map<string, number> => {
		const out = new Map<string, number>()
		const node = containers.get(container)

		if (node === undefined) return out

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (fragment.name(child) !== element) continue

			const name = fragment.attributes(child).get(element === "draw:gradient" ? "draw:name" : "style:name")

			if (name !== undefined) out.set(name, child)
		}

		return out
	}
	const masters = named("office:master-styles", "style:master-page")
	const faces = named("office:font-face-decls", "style:font-face")
	const designs = new Map(gallery)
	const written = new Set<string>()
	let before = ""

	// What a gallery design brought (its styles are named by its master page name and a separator), taken out.
	const removeOwned = (name: string): void => {
		for (const container of ["office:styles", "office:automatic-styles", "office:master-styles"] as const) {
			const node = containers.get(container)

			if (node === undefined) continue

			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
				const attributes = fragment.attributes(child)
				const own = attributes.get("style:name") ?? attributes.get("draw:name") ?? ""

				if (own === name || own.startsWith(`${name}_`) || own.startsWith(`${name}-`)) editor.remove(child)
			}
		}
	}

	for (const ref of deck.masters) {
		const design = designs.get(ref)
		const name = odpMasterName(deck, ref, fragment)
		const present = name === undefined ? undefined : masters.get(name)

		if (design === undefined) {
			// The file's own master page: gallery ones missing before it go in before it.
			if (present !== undefined && before !== "") {
				editor.insertBefore(present, declaredEach(before, fragment.namespaces.inScope(document.documentElement())))
				before = ""
			}

			continue
		}

		const theme = filenTheme(design.themeId)

		if (theme === undefined) return refused("unsupported", `theme ${design.themeId}`)

		const made = odpGalleryMaster(theme, design.variant, deck.size, design.names.master, themeName(theme, design.variant))

		written.add(design.names.master)

		if (present !== undefined) {
			// Written by an earlier save: again when the deck's size changed since (its page layout and master page).
			const layoutName = fragment.attributes(present).get("style:page-layout-name")
			const layout = layoutName === undefined ? undefined : named("office:automatic-styles", "style:page-layout").get(layoutName)
			const width = layout === undefined ? undefined : pageWidth(fragment, layout)

			if (width !== themeCm(deck.size.cx) || layout === undefined || pageHeight(fragment, layout) !== themeCm(deck.size.cy)) {
				editor.replace(present, declaredEach(made.master, fragment.namespaces.inScope(present)))

				if (layout !== undefined) editor.replace(layout, declaredEach(made.pageLayout, fragment.namespaces.inScope(layout)))
				else add("office:automatic-styles", made.pageLayout)
			}

			continue
		}

		for (const [face, markup] of made.fonts) {
			if (faces.has(face)) continue

			faces.set(face, -1)
			add("office:font-face-decls", markup)
		}

		add("office:styles", made.styles)
		add("office:automatic-styles", made.automatic)
		before += made.master
	}

	if (before !== "") add("office:master-styles", before)

	// Gallery master pages an earlier save wrote that the deck no longer has.
	for (const [, design] of gallery) {
		if (written.has(design.names.master) || !masters.has(design.names.master)) continue

		removeOwned(design.names.master)
	}

	return undefined
}

// The style:name of a master's master page: a gallery master's is the one it is written under, a master of the file has
// it in `fragment` (styles.xml). Undefined for a master with no master page.
export function odpMasterName(deck: Deck, ref: SlideRef, fragment: Fragment | undefined): string | undefined {
	const gallery = odpGalleryMasterName(deck, ref)
	const src = deck.nodes.get(ref)?.src

	if (gallery !== undefined || src?.format !== "odp" || fragment === undefined || src.part !== fragment.part) return gallery

	return fragment.attributes(src.node).get("style:name")
}

// The style:name of the master page a slide of the deck is on (odpMasterName), which its page names; its master's name
// is the display name, when the file has one.
export function odpSlideMasterName(deck: Deck, slide: SlideNode, fragment: Fragment | undefined): string | undefined {
	const layout = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)

	return layout?.parent === undefined ? undefined : odpMasterName(deck, layout.parent, fragment)
}

function pageProperty(fragment: Fragment, layout: number, name: string): string | undefined {
	const document = fragment.document

	for (let child = document.firstChildElement(layout); child >= 0; child = document.nextSiblingElement(child))
		if (fragment.name(child) === "style:page-layout-properties") return fragment.attributes(child).get(name)

	return undefined
}

function pageWidth(fragment: Fragment, layout: number): string | undefined {
	return pageProperty(fragment, layout, "fo:page-width")
}

function pageHeight(fragment: Fragment, layout: number): string | undefined {
	return pageProperty(fragment, layout, "fo:page-height")
}
