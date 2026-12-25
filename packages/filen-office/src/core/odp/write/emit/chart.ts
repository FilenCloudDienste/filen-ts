import type { EmitPiece, EmitResult } from "../../../pptx/write/types"
import {
	chartHeldBy,
	chartOwner,
	heldChart,
	isHeldChart,
	noteChartWrite,
	ownsHome,
	type HeldChart
} from "../../../presentation/edit/apply/chart"
import type { ByteChunks } from "../../../opc/index"
import { formerName, isIssuedName, noteFormerName } from "../../../presentation/issuedNames"
import type { OdpParts } from "../../read/document"
import { packagePart } from "../../read/fills"
import { refused, type FrameRef, type Refused, type ShapeNode } from "../../../presentation/model"
import { decodeUtf8, escapeAttribute } from "../../../xml/index"
import type { OdpEmitContext, OdpEmitFamily, OdpStylesApi } from "../emit"
import { OdpStyles, declared } from "../styles"
import { IDENTITY, OdpShapeWriter, emitOdpShape, familyFragment, frameBox, newElementCommon } from "./shape"
import { isRefused } from "../../../presentation/refusal"

// A chart's draw:frame holding draw:object (ODF 1.3 Part 3 §10.4.6), the object a chart document of its own
// (Part 3 §11; its manifest entry "Object N/" of type application/vnd.oasis.opendocument.chart, Part 2 §4.3). A frame
// naming the package's object is the shape family's. A frame naming a version the session holds (apply/chart.ts)
// names the object that holds it: its home, its content.xml written again when the home holds another version (an
// edit, or an undo or redo past a save), else, for an inserted chart, a new object (its manifest entry, its
// content.xml). The frame's replacement picture (draw:image, Part 3 §10.4.6.3) is kept as the file has it: a consumer
// draws the object, the picture only stands in where the object cannot be drawn.

type ChartFrame = Extract<FrameRef, { kind: "chart" }>

const CHART_OBJECT_TYPE = "application/vnd.oasis.opendocument.chart"
const OBJECT_HREF = ' xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"'
const MAX_OBJECTS = 100_000

// Objects this save already wrote, by frame and version.
const written = new WeakMap<OdpStylesApi, Map<string, string>>()

function hasEntry(styles: OdpStylesApi, path: string): boolean {
	return styles.hasEntry?.(path) ?? false
}

// The entries that make the name "Object N" taken: an object's directory, or the OLE object that is a stream by it.
function objectEntries(path: string): readonly string[] {
	return [path, `${path}/`, `${path}/content.xml`]
}

// Whether "Object N" is taken: the package has it, or a package of the session had it (never handed to another chart).
function objectTaken(styles: OdpStylesApi, context: OdpEmitContext, path: string): boolean {
	return objectEntries(path).some(name => hasEntry(styles, name) || isIssuedName(context.deck, name))
}

// A new "Object N": the first name the package has not and no package of the session had; undefined past MAX_OBJECTS.
export function freeObjectPath(styles: OdpStylesApi, context: OdpEmitContext): string | undefined {
	for (let n = 1; n <= MAX_OBJECTS; n++) if (!objectTaken(styles, context, `Object ${String(n)}`)) return `Object ${String(n)}`

	return undefined
}

// Whether the package's object `path` is a chart (its directory's manifest entry, ODF 1.3 Part 2 §4.3): the objects a
// session edits, so the ones a duplicated page must not share.
export function isChartObject(parts: OdpParts, path: string): boolean {
	return parts.context.mediaType(path) === CHART_OBJECT_TYPE && parts.opc.has(`${path}/content.xml`)
}

// The package's chart object `from` copied whole under an object name of its own, its manifest entries with it: the
// object of a duplicated page's frame, so an edit of either chart leaves the other. The copy's name is the one a save
// of the session gave it before (`key`: the copy's page and the object it copies): taken again while the package has
// no object by it, or kept as it is when the package's object by it holds the same entries (a state saved again
// writes the same bytes). Its entries are read when the zip is written; one a save let go of (an undo put its frame
// back) is copied from what the session holds of it.
export function copyObject(context: OdpEmitContext, parts: OdpParts, from: string, key: string): string | Refused {
	const styles = context.styles
	const archive = parts.odf.archive
	const inner = archive.entries.filter(entry => entry.name.startsWith(`${from}/`) && !entry.name.endsWith("/"))
	const own = formerName(context.deck, `object ${key}`)

	if (own !== undefined && inner.length > 0 && hasEntry(styles, `${own}/content.xml`)) {
		const held = new Map(archive.entries.map(entry => [entry.name, entry]))
		const same = inner.every(entry => {
			const copy = held.get(`${own}/${entry.name.slice(from.length + 1)}`)

			return copy !== undefined && copy.crc32 === entry.crc32 && copy.uncompressedSize === entry.uncompressedSize
		})

		if (same) return own
	}

	const path = own !== undefined && !objectEntries(own).some(name => hasEntry(styles, name)) ? own : freeObjectPath(styles, context)

	if (path === undefined) return refused("tooLarge", "no free object name")

	noteFormerName(context.deck, `object ${key}`, path)
	styles.addEntry(`${path}/`, new Uint8Array(0), CHART_OBJECT_TYPE)

	for (const entry of inner) {
		const content: ByteChunks = {
			length: entry.uncompressedSize,
			chunks: async function* () {
				yield await archive.read(entry)
			}
		}

		styles.addEntry(`${path}/${entry.name.slice(from.length + 1)}`, content, parts.context.mediaType(entry.name) ?? "text/xml", {
			crc32: entry.crc32
		})
	}

	if (inner.length === 0)
		for (const { name, bytes, mediaType } of parts.heldEntries(from))
			styles.addEntry(`${path}/${name.slice(from.length + 1)}`, bytes, mediaType === "" ? "text/xml" : mediaType)

	return path
}

// The object path a version is written to in this save: its home (its content.xml written again when the home holds
// another version), else a new "Object N" (an inserted chart, or a home the package no longer has).
function objectOf(styles: OdpStylesApi, context: OdpEmitContext, version: HeldChart, owner: string): string | Refused {
	const home = version.lineage.home

	if (home !== undefined && ownsHome(version.lineage, owner) && hasEntry(styles, `${home}/content.xml`)) {
		if (chartHeldBy(context.deck, home) === version.name) return home
		if (version.object === undefined) return refused("failed", `the chart version ${version.name} has no object`)

		const object = version.object.subarray(0)

		if (styles.replaceEntry?.(`${home}/content.xml`, object) === true) {
			noteChartWrite(context.deck, object, version.name, "object", owner)

			return home
		}
	}

	let held = written.get(styles)

	if (held === undefined) {
		held = new Map()
		written.set(styles, held)
	}

	const known = held.get(`${owner}\u0000${version.name}`)

	if (known !== undefined) return known
	if (version.object === undefined) return refused("failed", `the chart version ${version.name} has no object`)

	const path = freeObjectPath(styles, context)

	if (path === undefined) return refused("tooLarge", "no free object name")

	// The directory's own manifest entry says the object is a chart.
	styles.addEntry(`${path}/`, new Uint8Array(0), CHART_OBJECT_TYPE)
	const object = version.object.subarray(0)

	styles.addEntry(`${path}/content.xml`, object, "text/xml")
	noteChartWrite(context.deck, object, version.name, "object", owner)

	for (const [stream, { bytes, mediaType }] of version.lineage.streams)
		styles.addEntry(`${path}/${stream}`, bytes, mediaType === "" ? "text/xml" : mediaType)

	held.set(`${owner}\u0000${version.name}`, path)

	return path
}

// The draw:object naming the package's object `path` (ODF 1.3 Part 3 §10.4.6.2).
export function objectXml(path: string): string {
	return `<draw:object xlink:href="./${escapeAttribute(path)}"${OBJECT_HREF}/>`
}

function emitFrame(context: OdpEmitContext, shape: ShapeNode, request: Parameters<OdpEmitFamily["emit"]>[0]): EmitResult {
	const frame = shape.frame as ChartFrame

	if (!(context.styles instanceof OdpStyles)) return refused("failed", "the save's styles")

	const styles = context.styles
	const fragment = familyFragment(styles, context, shape)
	const writer = new OdpShapeWriter(context, fragment, request.slide, () => undefined)
	const node = writer.sourceNode(shape)
	const held = isHeldChart(frame.part)
	// A package's chart, on markup naming the object it was a copy of (a copied page an undo put back on what it held) or on
	// none.
	const own = held ? undefined : /^\/(.+)\/chart\.xml$/u.exec(frame.part)?.[1]

	// The shape family patches a frame's source and hands a frame without one back here.
	if (!held && node !== undefined && (own === undefined || context.aspects?.frame !== true)) return emitOdpShape.emit(request, context)

	const version = held ? heldChart(context.deck, frame.part) : undefined

	if (own === undefined && version === undefined) return refused("stale", `the chart ${frame.part} is not held`)

	const path = version === undefined ? own : objectOf(styles, context, version, chartOwner(request.slide.ref, shape.id))

	if (typeof path !== "string") return path ?? refused("failed", "a chart without an object")

	if (node === undefined || fragment === undefined) {
		if (shape.xfrm === undefined) return refused("unsupported", "a new chart without a box")

		const common = newElementCommon(shape, styles)

		if (isRefused(common.listeners)) return common.listeners

		return {
			kind: "markup",
			pieces: [
				`<draw:frame${common.attributes}${frameBox(shape, shape.xfrm, context)}>${objectXml(path)}${common.listeners}${common.alt}</draw:frame>`
			]
		}
	}

	const document = fragment.document
	let object = -1

	for (let child = document.firstChildElement(node); child >= 0 && object < 0; child = document.nextSiblingElement(child))
		if (fragment.name(child) === "draw:object") object = child

	if (object < 0) return refused("malformed", "a chart frame without its draw:object")

	const aspects = { xfrm: true, alt: true, name: true, hidden: true, actions: context.aspects?.actions === true }
	const pieces = writer.element(shape, context.mapping ?? IDENTITY, aspects, true)

	if (isRefused(pieces)) return pieces

	const href = fragment.attributes(object).get("xlink:href") ?? ""
	const same = href.replace(/^\.\//u, "").replace(/\/$/u, "") === path
	const out: EmitPiece[] = []
	let replaced = false
	// The replacement picture of an object a save let go of went with it.
	const lost = (node: number): boolean => {
		const picture =
			!same && node >= 0 && fragment.name(node) === "draw:image"
				? packagePart(fragment.attributes(node).get("xlink:href"))
				: undefined

		return picture !== undefined && !styles.env.inFile(picture)
	}

	// The frame is handed to the shape writer as markup: its kept children are their source bytes.
	const text = (piece: EmitPiece): string =>
		typeof piece === "string"
			? piece
			: piece instanceof Uint8Array
				? decodeUtf8(piece, 0, piece.length)
				: decodeUtf8(document.raw(piece.hole), 0, document.raw(piece.hole).length)

	for (const piece of pieces) {
		const hole = typeof piece === "object" && !(piece instanceof Uint8Array) ? piece.hole : -1

		if (hole === object) {
			out.push(same ? text(piece) : declared(objectXml(path), fragment.namespaces.inScope(object)))
			replaced = true
		} else if (!lost(hole)) {
			out.push(text(piece))
		}
	}

	if (!replaced) return refused("malformed", "a chart frame whose draw:object was not written as its source")

	return { kind: "markup", pieces: out }
}

export const emitOdpChart: OdpEmitFamily = {
	emit: (request, context) => {
		const shape = request.shape

		if (shape?.frame?.kind !== "chart") return refused("failed", "a chart emit without a chart frame")

		return emitFrame(context, shape, request)
	}
}
