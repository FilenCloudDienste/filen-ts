import { drawingTheme, type DrawingTheme } from "../../drawingml/color"
import { DEFAULT_THEME_STYLES } from "../../drawingml/defaultTheme"
import { DrawingList, type ElementBounds } from "../../drawingml/displayList"
import { carriesShadow, elementEffects } from "../../drawingml/elementEffects"
import type { ShapeEffect } from "../../drawingml/fill"
import type { ImageResolver } from "../../drawingml/picture"
import { D, drawingReader } from "../../drawingml/reader"
import { convertGraphic, type ShapeContext } from "../../drawingml/shape"
import { MAX_METAFILE_BYTES, convertMetafile, expandMetafiles, type MetafileConversion } from "../../metafile/index"
import { DEFAULT_THEME_COLORS } from "../../sheet/style/color"
import { encodeUtf8, parseXml, type XmlDocument } from "../../xml/index"
import { relationshipKind } from "../comments/parts"
import type { XlsxWorkbookModel } from "../model/types"
import { EMU_PER_PX, type DrawingAnchor } from "./anchor"
import type { AnchorBox } from "./geometry"
import type { DrawingObjectRecord } from "./read"
import type { DrawingStore } from "./store"
import { extentTurned, rotationOf, turnedInAnchor, withExtentTurned, xfrmOf } from "./turned"

// One drawing object as a display list (core/drawingml), drawn into the frame of its own size: pictures, shapes,
// connectors and groups through the shared shape walker with their effects (shadows on the items, a grouped element's
// others around its items, the object's own around the whole drawing), EMF and WMF pictures converted into the list.
// Media are named by part, never read here (the renderer asks for them); charts and other graphic frames are not drawn here.

// What a renderer gets: a compact display list (every typed array owns its buffer).
export interface SheetDrawingData {
	readonly width: number
	readonly height: number
	readonly commands: Uint8Array
	readonly coords: Float32Array
	readonly itemCount: number
	readonly itemFloats: Float32Array
	readonly itemInts: Int32Array
	readonly paints: DrawingList["paints"]
	readonly strokes: DrawingList["strokes"]
	readonly images: DrawingList["images"]
	readonly texts: DrawingList["texts"]
	readonly shadows: DrawingList["shadows"]
	readonly clips?: DrawingList["clips"]
	readonly itemClips?: Int32Array
	readonly elementEffects?: DrawingList["elementEffects"]
	readonly itemEffects?: Int32Array
	// The bounds of a turned object, which its effects are drawn around; absent for the frame.
	readonly elementBounds?: ElementBounds
	// What is drawn around the whole drawing (glow, soft edge, reflection, further shadows), absent for none.
	readonly effects?: readonly ShapeEffect[]
}

// The 12 scheme colours of SpreadsheetML's theme, in clrScheme order (the workbook's theme reads them so).
const SCHEME = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
// SpreadsheetML has no colour map: the default one (ECMA-376 Part 1 §19.3.1.6 defaults, as Excel maps them).
const MAPPED: Readonly<Record<string, string>> = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" }

function hex(value: number): string {
	return (value & 0xffffff).toString(16).padStart(6, "0").toUpperCase()
}

function schemeOf(colors: readonly number[]): (name: string) => string | undefined {
	return name => {
		const index = SCHEME.indexOf(MAPPED[name] ?? name)
		const color = index < 0 ? undefined : colors[index]

		return color === undefined ? undefined : hex(color)
	}
}

let builtIn: DrawingTheme | undefined

// What the shapes of a workbook without a theme part draw from: the colours its cells take, plain fills and lines.
function builtInTheme(): DrawingTheme {
	builtIn ??= drawingTheme(
		parseXml(
			encodeUtf8(
				`<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>${DEFAULT_THEME_STYLES}</a:themeElements></a:theme>`
			)
		),
		schemeOf(DEFAULT_THEME_COLORS)
	)

	return builtIn
}

interface WorkbookThemes {
	// The workbook's own: scheme colours, fonts and the format scheme its style references use. Empty without a theme
	// part, where a chart takes its own automatic colours.
	readonly own: DrawingTheme
	// What its shapes draw from: builtInTheme without a theme part.
	readonly shapes: DrawingTheme
}

const themes = new WeakMap<XlsxWorkbookModel, Promise<WorkbookThemes>>()

// The workbook's themes for drawings: one for its charts (`own`), one for its shapes.
export function workbookDrawingThemes(workbook: XlsxWorkbookModel): Promise<WorkbookThemes> {
	let theme = themes.get(workbook)

	if (theme === undefined) {
		theme = (async () => {
			let document: XmlDocument | undefined
			// An OpenDocument sheet's shapes name their colours and widths themselves.
			let themeless = false

			try {
				const part = (await workbook.parts.relationships(workbook.workbookPart)).all.find(
					relationship => !relationship.external && relationshipKind(relationship.type) === "theme"
				)?.partName

				themeless = part === undefined && workbook.format !== "ods"

				if (part !== undefined && workbook.parts.get(part)?.source !== null) document = parseXml(await workbook.parts.read(part))
			} catch {
				document = undefined
			}

			const own = drawingTheme(document, schemeOf(workbook.theme?.colors ?? []))

			return { own, shapes: themeless ? builtInTheme() : own }
		})()
		themes.set(workbook, theme)
	}

	return theme
}

// The size an object is drawn at, EMU: its own xfrm's (what the file laid it out for), else its anchor's extent. A
// straight line's is a pixel thick, as the box it is drawn into (the client's drawnBox).
function frameSize(document: XmlDocument, object: DrawingObjectRecord): { cx: number; cy: number } {
	const reader = drawingReader(document)
	const content = object.content

	if (content >= 0) {
		const xfrm = xfrmOf(document, content)
		const ext = xfrm < 0 ? -1 : reader.child(xfrm, D.A, "ext")
		const cx = Number(document.attribute(ext, "cx") ?? Number.NaN)
		const cy = Number(document.attribute(ext, "cy") ?? Number.NaN)

		if (ext >= 0 && cx >= 0 && cy >= 0 && cx + cy > 0 && Number.isFinite(cx + cy))
			return { cx: Math.max(EMU_PER_PX, cx), cy: Math.max(EMU_PER_PX, cy) }
	}

	return extentOf(object.anchor)
}

// An anchor's own extent (one-cell, absolute); a two-cell anchor's size depends on the cells: an inch square stands in.
function extentOf(anchor: DrawingAnchor | null): { cx: number; cy: number } {
	if (anchor !== null && anchor.mode !== "twoCell" && anchor.cx > 0 && anchor.cy > 0) return { cx: anchor.cx, cy: anchor.cy }

	return { cx: 96 * EMU_PER_PX, cy: 96 * EMU_PER_PX }
}

export function compact(list: DrawingList, effects?: readonly ShapeEffect[]): SheetDrawingData {
	const out = list.compact()

	return {
		width: out.width,
		height: out.height,
		commands: out.commands,
		coords: out.coords,
		itemCount: out.itemCount,
		itemFloats: out.itemFloats,
		itemInts: out.itemInts,
		paints: out.paints,
		strokes: out.strokes,
		// Bitmaps a metafile carries are copied: the answer is transferred, and nothing here keeps them.
		images: out.images.map(image => (image.bytes === undefined ? image : { ...image, bytes: image.bytes.slice() })),
		texts: out.texts,
		shadows: out.shadows,
		...(out.itemClips === null ? {} : { clips: out.clips, itemClips: out.itemClips }),
		...(out.itemEffects === null ? {} : { elementEffects: out.elementEffects, itemEffects: out.itemEffects }),
		...(out.elementBounds === undefined ? {} : { elementBounds: out.elementBounds }),
		...(effects === undefined || effects.length === 0 ? {} : { effects })
	}
}

export type DrawingRender =
	// live: it holds charts (in a group), whose data follows the cells: what it shows, asked again with this stamp as
	// `since` when the session's version moves. approximated: what it draws only approximately (prstTxWarp:<preset>: a
	// WordArt warp fitted by one affine map or drawn straight), once per occurrence; absent for none.
	| { readonly kind: "drawing"; readonly drawing: SheetDrawingData; readonly live?: string; readonly approximated?: readonly string[] }
	// A drawing holding charts still shows what the request's `since` names.
	| { readonly kind: "same"; readonly stamp: string }
	// chart: a chart frame (its own renderer draws it); graphic: a frame of another kind; empty: nothing to draw.
	| { readonly kind: "placeholder"; readonly reason: "chart" | "graphic" | "empty" | "failed" }

// Whether the extent of an object is the one its turned anchor has (extentTurned), by its stamp: told once, from the
// sheet as the object is first drawn, so what a client keeps by that stamp is what every later answer holds.
const turnedExtents = new WeakMap<XlsxWorkbookModel, Map<string, boolean>>()

function extentIsTurned(
	workbook: XlsxWorkbookModel,
	document: XmlDocument,
	object: DrawingObjectRecord,
	key: string,
	box: () => AnchorBox
): boolean {
	let told = turnedExtents.get(workbook)

	if (told === undefined) turnedExtents.set(workbook, (told = new Map()))

	let turned = told.get(key)

	if (turned === undefined) told.set(key, (turned = extentTurned(document, object.content, box())))

	return turned
}

// Draws one object of a drawing part. Never throws: anything unexpected is a "failed" placeholder.
// `key`: the object as it is now (its sheet and stamp); `box`: its anchor's box on the sheet.
// `frame`: what draws the charts a group holds (the charts feature's nestedChartFrames).
export async function renderObject(
	store: DrawingStore,
	part: string,
	source: XmlDocument,
	object: DrawingObjectRecord,
	key: string,
	box: () => AnchorBox,
	frame?: ShapeContext["frame"]
): Promise<DrawingRender> {
	if (object.kind === "chart" || object.kind === "chartex") return { kind: "placeholder", reason: "chart" }
	if (object.content < 0) return { kind: "placeholder", reason: "empty" }

	try {
		const relationships = store.relationships(part)
		const images: ImageResolver = id => {
			const relationship = relationships.find(candidate => candidate.id === id)
			const partName = relationship === undefined || relationship.external ? undefined : relationship.partName

			if (partName === undefined || store.bytes(partName) === null) return undefined
			if (store.bytes(partName) === undefined && store.workbook.parts.get(partName) === undefined) return undefined

			return { partName, contentType: store.workbook.parts.get(partName)?.contentType }
		}
		const theme = (await workbookDrawingThemes(store.workbook)).shapes
		const turned = turnedInAnchor(store.workbook, object.anchor, rotationOf(source, object.content))
		const document =
			turned && extentIsTurned(store.workbook, source, object, key, box) ? withExtentTurned(source, object.content) : source
		const size = frameSize(document, object)
		const parent = document.parent(object.content)
		const context: ShapeContext = { list: new DrawingList(), theme, images, effects: true, ...(frame === undefined ? {} : { frame }) }
		const result = convertGraphic(
			context,
			document,
			// The walker draws the children of the node it is given: the content alone, through its parent.
			parent,
			turned ? size.cy : size.cx,
			turned ? size.cx : size.cy,
			turned
		)

		if (object.kind === "graphic" && result.list.itemCount === 0) return { kind: "placeholder", reason: "graphic" }

		const list = await expandMetafiles(result.list, image => metafile(store, image.partName))
		// What the element draws around itself beyond its items' shadows (§20.1.8).
		const outer = elementEffects(context, drawingReader(document), object.content, carriesShadow(result.list))

		return {
			kind: "drawing",
			drawing: compact(list, outer.effects),
			...(result.approximateWarps.length === 0 ? {} : { approximated: result.approximateWarps.map(preset => `prstTxWarp:${preset}`) })
		}
	} catch {
		return { kind: "placeholder", reason: "failed" }
	}
}

async function metafile(store: DrawingStore, partName: string | undefined): Promise<MetafileConversion | undefined> {
	if (partName === undefined) return undefined

	try {
		const part = store.workbook.parts.get(partName)

		if (part?.source !== null && part?.source !== undefined && part.source.uncompressedSize > MAX_METAFILE_BYTES) return undefined

		const bytes = await store.media(partName)

		return bytes === null || bytes.length > MAX_METAFILE_BYTES ? undefined : convertMetafile(bytes)
	} catch {
		return undefined
	}
}
