import { maxOf, minOf } from "../arrays"
import { parseLength, parsePercent, type OdfProperties } from "../odf/index"
import {
	customGeometry,
	drawingPath,
	enhancedOutline,
	GeometryError,
	HMM_PER_PT,
	numbersOf,
	pointsPath,
	viewBoxOf,
	type SubPath,
	type ViewBox
} from "./geometry"
import type { Translator } from "./translator"
import { cornerRadiusGuides, presetOfOdfType, type PresetGuide } from "../odf/presetShapes"
import { color } from "./props"
import { decompose, transformMatrix } from "../odf/transform"
import { MAX_IMAGE_BYTES, sniffImage } from "../docx/objects/images"
import { emu, esc, escText } from "./wml"
import { basicTriggerTarget } from "../macros/basic/odf"
import { canonicalEventName } from "../odf/tree"
import { fillOf as odfFill } from "../odp/read/fills"
import { fillXml } from "../presentation/render/markup"
import { NodeKind, type XmlDocument } from "../xml/index"

// Frames and shapes (Part 3 §10) as DrawingML in w:drawing: images as pictures, text boxes and shapes as
// WordprocessingML shapes (wps:wsp) with their text in w:txbxContent, custom geometry evaluated to custGeom.
// A formula object anchored as a character is its equation (Office Math); charts, other formulas and other
// embedded objects show their replacement image, or a placeholder box.

// With optimal wrapping (style:wrap="dynamic"), LibreOffice flows text beside a frame only into a gap at least
// this wide (2 cm; measured over UNO: 1.99 cm stays empty, 2.01 cm takes text). Parallel wrapping fills any gap.
export const MIN_WRAP_WIDTH = (2 / 2.54) * 72

// What a drawing's wp:anchor relativeHeight is above its draw:z-index.
export const Z_ORDER_OFFSET = 2

const DRAWINGML_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
const RELATIONSHIPS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
// The a:ext a form control's binding carries (the ODF form namespace): its drawing stands for a draw:control.
export const CONTROL_BINDING = "urn:oasis:names:tc:opendocument:xmlns:form:1.0"
// The a:ext a binding an enclosing draw:g gave a member carries (the ODF drawing namespace): the group's, not the
// member's own.
export const GROUP_BINDING = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"

export interface MediaReference {
	// Path inside the ODF package, and the part it is linked as.
	readonly source: string
	readonly part: string
}

interface Placement {
	readonly anchorType: string
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
	readonly autoHeight: boolean
	readonly styleName: string | undefined
	readonly graphic: OdfProperties
	// The graphic properties that anchor it and wrap text around it: its own, or its floating group's.
	readonly placing: ReadonlyMap<string, string>
	readonly name: string
	readonly description: string
	readonly zIndex: number
	// Clockwise degrees about the centre, in [0, 360); flipV: mirrored by draw:transform (flipped before the turn).
	readonly rotation: number
	readonly flipV: boolean
	// How far the drawn outline reaches past the extent (half a stroke), for wrapping.
	readonly reach?: number
	// A click binding to a Basic procedure of this document (a shape's dom:click, a push button's form:performaction),
	// its target as written: carried as the drawing's a:hlinkClick action for the view to offer as a trigger, never run
	// here.
	readonly macro?: string
	// Drawn for a form control (draw:control): its binding marked as the control's, for the writer to refuse a change
	// (no drawing writes a control back).
	readonly control?: boolean
	// The binding is an enclosing group's (GROUP_BINDING), the member having none of its own.
	readonly grouped?: boolean
}

// A click binding as the a:hlinkClick a drawing's wp:docPr or a group member's cNvPr holds.
function bindingLink(placement: Placement): string {
	if (placement.macro === undefined) return ""

	const marker = placement.control === true ? CONTROL_BINDING : placement.grouped === true ? GROUP_BINDING : undefined

	return `<a:hlinkClick xmlns:a="${DRAWINGML_NS}" xmlns:r="${RELATIONSHIPS_NS}" r:id="" action="${esc(placement.macro)}">${marker === undefined ? "" : `<a:extLst><a:ext uri="${marker}"/></a:extLst>`}</a:hlinkClick>`
}

// A form push button (form:button) a draw:control draws: its label, and its action's binding to a Basic procedure of
// this document ("" for none).
interface FormButton {
	readonly label: string
	readonly macro: string
}

// The pictures a translation carries: each one's media part extension and content type.
export const IMAGE_KINDS = {
	png: { extension: "png", contentType: "image/png" },
	jpeg: { extension: "jpeg", contentType: "image/jpeg" },
	gif: { extension: "gif", contentType: "image/gif" },
	bmp: { extension: "bmp", contentType: "image/bmp" },
	webp: { extension: "webp", contentType: "image/webp" },
	svg: { extension: "svg", contentType: "image/svg+xml" },
	wmf: { extension: "wmf", contentType: "image/x-wmf" },
	emf: { extension: "emf", contentType: "image/x-emf" },
	tiff: { extension: "tiff", contentType: "image/tiff" },
	// StarView metafiles: LibreOffice's object replacement images (charts, formulas, OLE) and some pictures.
	svm: { extension: "svm", contentType: "image/x-svm" }
} as const satisfies Readonly<Record<string, { readonly extension: string; readonly contentType: string }>>

export type ImageKind = keyof typeof IMAGE_KINDS | "unknown"

// A raster picture's own size in points (its pixels at the resolution it names, 96 dpi where none), which fo:clip
// measures its sides against; undefined where the bytes given do not say (a JPEG's frame header can follow EXIF and
// other segments well past SNIFF_LENGTH: jpegHeaderEnd says how far to read).
export interface PictureSize {
	readonly width: number
	readonly height: number
}

const RASTER: ReadonlySet<string> = new Set(["png", "jpeg", "gif", "bmp"])

export function pictureSize(bytes: Uint8Array): PictureSize | undefined {
	// Only the header is read: no size or pixel budget applies to a picture already in the file.
	const found = sniffImage(bytes.subarray(0, Math.min(bytes.length, MAX_IMAGE_BYTES)), Number.POSITIVE_INFINITY)

	if (typeof found === "string" || !RASTER.has(found.format)) return undefined

	return { width: (found.width / found.dpiX) * 72, height: (found.height / found.dpiY) * 72 }
}

// How many of a JPEG's first bytes hold its segments up to the fixed part of its frame header (SOFn), as far as `head`
// shows them: `{ need }` with a longer prefix to read when the header lies past it, else the length to stop at (the
// header read, or a scan, the image's end or a malformed segment came first). Segments are skipped by their lengths
// (ITU-T T.81 B.1.1), stray bytes before a marker one by one, as the size sniffer reads them.
export function jpegHeaderEnd(head: Uint8Array): number | { readonly need: number } {
	let at = 2

	while (at + 4 <= head.length) {
		const marker = head[at + 1] ?? 0

		if (head[at] !== 0xff || marker === 0xff) {
			at++

			continue
		}

		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			at += 2

			continue
		}

		if (marker === 0xda || marker === 0xd9 || marker === 0x00 || (marker >= 0x02 && marker <= 0xbf)) return at

		const length = ((head[at + 2] ?? 0) << 8) | (head[at + 3] ?? 0)

		if (length < 2) return at
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
			return at + 9 <= head.length ? at + 9 : { need: at + 9 }

		at += 2 + length
	}

	return { need: at + 4 }
}

// How many of a stream's first bytes imageKind reads: room for an SVG's prolog (XML declaration, comments, DOCTYPE)
// before its root.
export const SNIFF_LENGTH = 4096

// Where an SVG's prolog ends in `text`: a byte order mark, then white space, an XML declaration or processing
// instruction, comments and a DOCTYPE (with one internal subset), in any order. Linear: each step is one indexOf from
// the current position. An unterminated construct ends the prolog where it starts.
function prologEnd(text: string): number {
	let at = text.startsWith("\xef\xbb\xbf") ? 3 : 0

	for (;;) {
		while (at < text.length && /\s/u.test(text.charAt(at))) at++

		let end = -1

		if (text.startsWith("<?", at)) {
			const close = text.indexOf("?>", at + 2)

			end = close === -1 ? -1 : close + 2
		} else if (text.startsWith("<!--", at)) {
			const close = text.indexOf("-->", at + 4)

			end = close === -1 ? -1 : close + 3
		} else if (text.slice(at, at + 9).toUpperCase() === "<!DOCTYPE") {
			const gt = text.indexOf(">", at + 9)
			const bracket = text.indexOf("[", at + 9)
			const subsetEnd = bracket !== -1 && (gt === -1 || bracket < gt) ? text.indexOf("]", bracket + 1) : -2
			const close = subsetEnd === -2 ? gt : subsetEnd === -1 ? -1 : text.indexOf(">", subsetEnd + 1)

			end = close === -1 ? -1 : close + 1
		}

		if (end === -1) return at

		at = end
	}
}

// The first bytes of a stream (SNIFF_LENGTH) say what it is: what the viewer draws, or why not.
export function imageKind(head: Uint8Array): ImageKind {
	const b = (k: number): number => head[k] ?? -1

	if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) return "png"
	if (b(0) === 0xff && b(1) === 0xd8) return "jpeg"
	if (b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46) return "gif"
	if (b(0) === 0x42 && b(1) === 0x4d) return "bmp"
	if (b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 && b(8) === 0x57 && b(9) === 0x45) return "webp"
	if ((b(0) === 0x49 && b(1) === 0x49 && b(2) === 0x2a) || (b(0) === 0x4d && b(1) === 0x4d && b(3) === 0x2a)) return "tiff"
	if (b(0) === 0xd7 && b(1) === 0xcd && b(2) === 0xc6 && b(3) === 0x9a) return "wmf"
	if ((b(0) === 1 || b(0) === 2) && b(1) === 0 && b(2) === 9 && b(3) === 0) return "wmf"
	if (b(0) === 1 && b(1) === 0 && b(2) === 0 && b(3) === 0 && b(40) === 0x20 && b(41) === 0x45 && b(42) === 0x4d && b(43) === 0x46)
		return "emf"
	if (b(0) === 0x56 && b(1) === 0x43 && b(2) === 0x4c && b(3) === 0x4d && b(4) === 0x54 && b(5) === 0x46) return "svm"

	// Text: the root after the prolog, within as many bytes as were tested before any prolog was skipped.
	const text = String.fromCharCode(...head.subarray(0, Math.min(head.length, SNIFF_LENGTH)))
	const prolog = prologEnd(text)

	if (/<svg[\s>]/iu.test(text.slice(prolog, prolog + 256))) return "svg"

	return "unknown"
}

export class Frames {
	private readonly translator: Translator
	// Package streams' kinds, sniffed before translating (see translate.ts).
	readonly kinds = new Map<string, ImageKind>()
	// Raster pictures' own sizes (pictureSize), by stream.
	readonly sizes = new Map<string, PictureSize>()
	// Formula objects' equations (an m:oMath), by object directory, read before the blocks naming them (see translate.ts).
	readonly formulas = new Map<string, string>()
	readonly media: MediaReference[] = []
	private readonly mediaParts = new Map<string, string>()
	// While a group is translated as its members (not as-char): the binding of the nearest enclosing one that has one.
	private groupBinding: string | undefined
	// While a floating group is translated as its members: the attributes and graphic properties of the outermost
	// anchored one, which place its members and wrap text around them (a member states none of that for itself).
	private placing: { readonly attributes: ReadonlyMap<string, string>; readonly properties: ReadonlyMap<string, string> } | undefined
	// While a group is translated as one drawing: its members' placements and graphics, for one group drawing.
	private members: { readonly placement: Placement; readonly graphic: string }[] | undefined
	// The push buttons of the office:forms translated so far, by id: content.xml comes in batches, and its forms (at
	// the start of office:text) are only in the first, while the controls drawing them may be in any later one.
	private readonly forms = new Map<string, FormButton>()
	// The push buttons anywhere in the document being translated, by id (formButton), for one not in `forms`.
	private buttons: { readonly document: XmlDocument; readonly buttons: ReadonlyMap<string, FormButton> } | undefined

	constructor(translator: Translator) {
		this.translator = translator
	}

	// A frame or shape as runs. `context`: where it was found ("page": a direct child of office:text).
	translate(node: number, context: "paragraph" | "page"): string {
		const translator = this.translator
		const name = translator.name(node)

		try {
			switch (name) {
				case "draw:frame":
					return this.frame(node, context)
				case "draw:control":
					return this.control(node, context)
				case "draw:g":
				case "draw:a": {
					const placing = this.placing

					if (name === "draw:g" && this.members === undefined) {
						const attributes = translator.attributes(node)
						const placed = placedBy(placing?.attributes, attributes)

						if (drawsAsOne(translator, node, own => this.graphicOf(own).attributes, context === "paragraph" && !placed))
							return this.apart(() => this.group(node))

						if (!placed) {
							let properties = this.graphicOf(attributes).attributes

							// An aligned group that is not one drawing: its members are at the positions they state.
							if (isAligned(properties))
								properties = new Map([
									...properties,
									["style:horizontal-pos", "from-left"],
									["style:vertical-pos", "from-top"]
								])

							// The side optimal wrapping takes follows the page's width, and where that changes the writer states the
							// side shown for a source element of one drawing only: members leave both sides to the text.
							if (OPTIMAL_WRAP.has(properties.get("style:wrap") ?? ""))
								properties = new Map([...properties, ["style:wrap", "parallel"]])

							this.placing = { attributes, properties }
						}

						translator.lossy("shapeApproximated")
					}

					let out = ""
					const outer = this.groupBinding

					// A member's click without a binding of its own is its group's.
					if (name === "draw:g") {
						const own = this.binding(node, "dom:click")

						if (own !== "") this.groupBinding = own
					}

					translator.enter()

					for (
						let child = translator.document.firstChildElement(node);
						child >= 0;
						child = translator.document.nextSiblingElement(child)
					) {
						out += this.translate(child, context)
					}

					translator.leave()
					this.groupBinding = outer
					this.placing = placing

					return out
				}
				default:
					if (name.startsWith("draw:") || name.startsWith("dr3d:")) return this.shape(node, name, context)

					return ""
			}
		} catch (error) {
			if (!(error instanceof GeometryError)) throw error

			translator.lossy("shapeApproximated")

			return ""
		}
	}

	// `work` as drawings of their own: what an enclosing group's members take from it does not reach them.
	private apart(work: () => string): string {
		const { members, placing } = this

		this.members = undefined
		this.placing = undefined

		try {
			return work()
		} finally {
			this.members = members
			this.placing = placing
		}
	}

	private graphicOf(attributes: ReadonlyMap<string, string>): OdfProperties {
		const translator = this.translator

		return translator.resolver.resolve("graphic", attributes.get("draw:style-name"), translator.scope).properties("graphic")
	}

	// `contentMinHeight`: a text box's fo:min-height, which an auto-height frame grows to.
	private placement(node: number, attributes: Map<string, string>, context: "paragraph" | "page", contentMinHeight?: number): Placement {
		const translator = this.translator
		const graphic = this.graphicOf(attributes)
		const anchor = this.placing?.attributes ?? attributes
		const placing = this.placing?.properties ?? graphic.attributes
		const anchorType = anchor.get("text:anchor-type") ?? (context === "page" ? "page" : "paragraph")
		const height = parseLength(attributes.get("svg:height"))
		const minHeight = parseLength(attributes.get("fo:min-height"))
		const transform = attributes.get("draw:transform")
		let x = parseLength(attributes.get("svg:x")) ?? 0
		let y = parseLength(attributes.get("svg:y")) ?? 0
		let width = Math.max(0, parseLength(attributes.get("svg:width")) ?? parseLength(attributes.get("fo:min-width")) ?? 0)
		let boxHeight = height === undefined ? Math.max(0, minHeight ?? 0, contentMinHeight ?? 0) : Math.max(0, height)
		let rotation = 0
		let flipV = false
		const matrix = transform === undefined ? undefined : transformMatrix(transform)

		// The box under draw:transform as DrawingML's unrotated box turned about its centre (posOffset places the
		// unrotated extent).
		if (matrix !== undefined) {
			const parts = decompose({ x, y, w: width, h: boxHeight }, matrix)

			if (
				Number.isFinite(parts.x) &&
				Number.isFinite(parts.y) &&
				Number.isFinite(parts.w) &&
				Number.isFinite(parts.h) &&
				Number.isFinite(parts.degrees)
			) {
				if (!parts.exact) translator.lossy("shapeApproximated")

				x = parts.x
				y = parts.y
				width = parts.w
				boxHeight = parts.h
				rotation = parts.degrees
				flipV = parts.mirrored
			} else {
				translator.lossy("shapeApproximated")
			}
		}

		if (anchorType === "frame") translator.lossy("frameAnchor")
		// Kept on its anchor's page (the translation's flow-with-text setting), not inside the page's text area.
		if (anchorType !== "as-char" && anchorType !== "page" && placing.get("style:flow-with-text") === "true")
			translator.lossy("frameAnchor")
		if (anchorType === "page" && Number(anchor.get("text:anchor-page-number") ?? "1") > 1) translator.lossy("frameAnchor")

		let description = ""

		for (let child = translator.document.firstChildElement(node); child >= 0; child = translator.document.nextSiblingElement(child)) {
			const childName = translator.name(child)

			if (childName === "svg:title" || childName === "svg:desc")
				description = description === "" ? translator.document.textContent(child) : description
		}

		const control = translator.name(node) === "draw:control"
		// A control's binding is its form's (a push button's action), never a click on its frame.
		const own = control ? "" : this.binding(node, "dom:click")
		const grouped = !control && own === "" && this.groupBinding !== undefined
		const macro = grouped ? (this.groupBinding ?? "") : own

		return {
			anchorType,
			x,
			y,
			width,
			height: boxHeight,
			autoHeight: height === undefined,
			styleName: attributes.get("draw:style-name"),
			graphic,
			placing,
			name: attributes.get("draw:name") ?? "",
			description,
			zIndex: Number(anchor.get("draw:z-index") ?? "0") || 0,
			rotation,
			flipV,
			...(macro === "" ? {} : { macro }),
			...(control ? { control } : {}),
			...(grouped ? { grouped } : {})
		}
	}

	// The target of `node`'s binding for `event` (an office:event-listeners script:event-listener, its event name's
	// prefix resolved) when it names a Basic procedure of this document; "" for none.
	private binding(node: number, event: "dom:click" | "form:performaction"): string {
		const translator = this.translator
		const document = translator.document

		for (let list = document.firstChildElement(node); list >= 0; list = document.nextSiblingElement(list)) {
			if (translator.name(list) !== "office:event-listeners") continue

			for (let listener = document.firstChildElement(list); listener >= 0; listener = document.nextSiblingElement(listener)) {
				if (translator.name(listener) !== "script:event-listener") continue

				const attributes = translator.attributes(listener)

				if (canonicalEventName(translator.namespaces, listener, attributes.get("script:event-name") ?? "") !== event) continue

				const target = attributes.get("xlink:href") ?? attributes.get("script:macro-name") ?? ""

				return basicTriggerTarget(target) === undefined ? "" : target
			}
		}

		return ""
	}

	// The push buttons in the current document from node `from` on, up to the node starting at byte `until`, added to
	// `buttons` by id (nodes are in document order: an element's descendants follow it, before its end).
	private collectButtons(from: number, until: number, buttons: Map<string, FormButton>): void {
		const translator = this.translator
		const document = translator.document

		for (let node = from; node < document.count && document.start(node) < until; node++) {
			if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "button") continue
			if (translator.name(node) !== "form:button") continue

			const attributes = translator.attributes(node)
			const button = { label: attributes.get("form:label") ?? "", macro: this.binding(node, "form:performaction") }

			for (const key of [attributes.get("xml:id"), attributes.get("form:id")])
				if (key !== undefined && !buttons.has(key)) buttons.set(key, button)
		}
	}

	// An office:forms block (`node`) of the current document: its push buttons kept for controls in any later batch.
	readForms(node: number): void {
		this.collectButtons(node + 1, this.translator.document.end(node), this.forms)
	}

	// The push button a draw:control draws (by its draw:control id: the button's xml:id or form:id): one of the forms
	// read so far, or else one in the current document, read once a control asks.
	private formButton(id: string): FormButton | undefined {
		if (id === "") return undefined

		const kept = this.forms.get(id)

		if (kept !== undefined) return kept

		const document = this.translator.document

		if (this.buttons === undefined || this.buttons.document !== document) {
			const buttons = new Map<string, FormButton>()

			this.collectButtons(1, Infinity, buttons)
			this.buttons = { document, buttons }
		}

		return this.buttons.buttons.get(id)
	}

	// Whether a draw:control is drawn: a push button bound to a Basic procedure of this document.
	drawsControl(node: number): boolean {
		return (this.formButton(this.translator.attributes(node).get("draw:control") ?? "")?.macro ?? "") !== ""
	}

	// A push button bound to a Basic procedure (drawsControl) as a button face showing its label, carrying the binding.
	private control(node: number, context: "paragraph" | "page"): string {
		const translator = this.translator
		const attributes = translator.attributes(node)
		const button = this.formButton(attributes.get("draw:control") ?? "")

		if (button === undefined || button.macro === "") return ""

		translator.lossy("shapeApproximated")

		const placement = { ...this.placement(node, attributes, context), macro: button.macro, control: true }

		return this.drawing(
			placement,
			this.shapeGraphic(
				placement,
				'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>',
				-1,
				false,
				"placeholder",
				undefined,
				button.label
			)
		)
	}

	// A group (Part 3 §10.3.15 draw:g) as one drawing: a WordprocessingML group (wpg:wgp) of its members, as large as
	// their bounds, inline (as-char) or floating; a nested group's members join it.
	private group(node: number): string {
		const translator = this.translator
		const members: { readonly placement: Placement; readonly graphic: string }[] = []

		this.members = members
		translator.enter()

		try {
			for (
				let child = translator.document.firstChildElement(node);
				child >= 0;
				child = translator.document.nextSiblingElement(child)
			) {
				this.translate(child, "paragraph")
			}
		} finally {
			translator.leave()
			this.members = undefined
		}

		if (members.length === 0) return ""

		const left = minOf(members.map(member => member.placement.x))
		const top = minOf(members.map(member => member.placement.y))
		const right = maxOf(members.map(member => member.placement.x + member.placement.width))
		const bottom = maxOf(members.map(member => member.placement.y + member.placement.height))
		const x = emu(left)
		const y = emu(top)
		const cx = Math.max(0, emu(right - left))
		const cy = Math.max(0, emu(bottom - top))
		const children = members
			.map(member => groupMember(member.graphic, emu(member.placement.x), emu(member.placement.y), bindingLink(member.placement)))
			.join("")
		const attributes = translator.attributes(node)
		const placement = {
			...this.placement(node, attributes, "paragraph"),
			x: left,
			y: top,
			width: right - left,
			height: bottom - top
		}

		return this.drawing(
			placement,
			`<a:graphic><a:graphicData uri="${WPG}"><wpg:wgp xmlns:wpg="${WPG}"><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/><a:chOff x="${x}" y="${y}"/><a:chExt cx="${cx}" cy="${cy}"/></a:xfrm></wpg:grpSpPr>${children}</wpg:wgp></a:graphicData></a:graphic>`
		)
	}

	// The w:drawing for a graphic in its placement, as a run (in a group, a member of it).
	private drawing(placement: Placement, graphic: string): string {
		if (this.members !== undefined) {
			this.members.push({ placement, graphic })

			return ""
		}

		const translator = this.translator
		const id = translator.id()
		const cx = emu(placement.width)
		const cy = emu(placement.height)
		const docPrAttributes = `id="${id}" name="${esc(placement.name || `Frame ${id}`)}"${placement.description === "" ? "" : ` descr="${esc(placement.description)}"`}`
		const link = bindingLink(placement)
		const docPr = link === "" ? `<wp:docPr ${docPrAttributes}/>` : `<wp:docPr ${docPrAttributes}>${link}</wp:docPr>`
		const properties = placement.placing
		const margin = (side: string): number =>
			Math.max(0, emu((parseLength(properties.get(`fo:margin-${side}`)) ?? 0) + (placement.reach ?? 0)))

		if (placement.anchorType === "as-char") {
			return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>${docPr}${graphic}</wp:inline></w:drawing></w:r>`
		}

		const wrapMode = properties.get("style:wrap") ?? "none"
		const background = properties.get("style:run-through") === "background"
		const horizontal = this.horizontal(placement)
		const vertical = this.vertical(placement)
		const wrap = this.wrap(placement, wrapMode)

		return `<w:r><w:drawing><wp:anchor distT="${margin("top")}" distB="${margin("bottom")}" distL="${margin("left")}" distR="${margin("right")}" simplePos="0" relativeHeight="${Math.max(0, placement.zIndex) + Z_ORDER_OFFSET}" behindDoc="${wrapMode === "run-through" && background ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>${horizontal}${vertical}<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>${wrap}${docPr}${graphic}</wp:anchor></w:drawing></w:r>`
	}

	private horizontal(placement: Placement): string {
		const properties = placement.placing
		const relation = properties.get("style:horizontal-rel") ?? (placement.anchorType === "page" ? "page" : "paragraph")
		const position = properties.get("style:horizontal-pos") ?? "from-left"
		const from =
			relation === "page"
				? "page"
				: relation === "page-content" || relation === "page-start-margin"
					? relation === "page-start-margin"
						? "leftMargin"
						: "margin"
					: relation === "page-end-margin"
						? "rightMargin"
						: relation === "char"
							? "character"
							: "column"
		const align =
			position === "left" || position === "right" || position === "center"
				? position
				: position === "inside" || position === "outside"
					? position
					: undefined

		return `<wp:positionH relativeFrom="${from}">${align === undefined ? `<wp:posOffset>${emu(placement.x)}</wp:posOffset>` : `<wp:align>${align}</wp:align>`}</wp:positionH>`
	}

	private vertical(placement: Placement): string {
		const properties = placement.placing
		const relation = properties.get("style:vertical-rel") ?? (placement.anchorType === "page" ? "page" : "paragraph")
		const position = properties.get("style:vertical-pos") ?? "from-top"
		const from =
			relation === "page"
				? "page"
				: relation === "page-content"
					? "margin"
					: relation === "char" || relation === "line" || relation === "baseline" || relation === "text"
						? "line"
						: "paragraph"
		const align = position === "top" ? "top" : position === "middle" ? "center" : position === "bottom" ? "bottom" : undefined

		return `<wp:positionV relativeFrom="${from}">${align === undefined ? `<wp:posOffset>${emu(placement.y)}</wp:posOffset>` : `<wp:align>${align}</wp:align>`}</wp:positionV>`
	}

	// The wrap element. Optimal wrapping ("dynamic", and "biggest") uses only the wider side, and only when it
	// is at least MIN_WRAP_WIDTH wide.
	private wrap(placement: Placement, mode: string): string {
		if (mode === "none") return "<wp:wrapTopAndBottom/>"
		if (mode === "run-through") return "<wp:wrapNone/>"

		const optimal = OPTIMAL_WRAP.has(mode)
		let left = mode === "parallel" || optimal || mode === "left"
		let right = mode === "parallel" || optimal || mode === "right"
		const gaps = optimal ? this.gaps(placement) : undefined

		if (gaps !== undefined) {
			if (gaps.left >= gaps.right) right = false
			else left = false

			if (Math.max(gaps.left, gaps.right) < MIN_WRAP_WIDTH - 1e-6) left = right = false
		}

		if (!left && !right) return "<wp:wrapTopAndBottom/>"

		const side = left && right ? "bothSides" : left ? "left" : "right"
		const tag = placement.placing.get("style:wrap-contour") === "true" ? "wrapTight" : "wrapSquare"

		return tag === "wrapTight"
			? `<wp:wrapTight wrapText="${side}"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="0" y="21600"/><wp:lineTo x="21600" y="21600"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>`
			: `<wp:wrapSquare wrapText="${side}"/>`
	}

	// Room left and right of the frame in the column, when its horizontal position is known statically.
	private gaps(placement: Placement): { readonly left: number; readonly right: number } | undefined {
		const properties = placement.placing
		const relation = properties.get("style:horizontal-rel") ?? (placement.anchorType === "page" ? "page" : "paragraph")
		const position = properties.get("style:horizontal-pos") ?? "from-left"
		const width = this.translator.width
		const margins = (parseLength(properties.get("fo:margin-left")) ?? 0) + (parseLength(properties.get("fo:margin-right")) ?? 0)
		let left: number

		if (relation !== "paragraph" && relation !== "paragraph-content" && relation !== "page-content" && relation !== "page")
			return undefined

		switch (position) {
			case "left":
				left = 0
				break
			case "right":
				left = width - placement.width
				break
			case "center":
				left = (width - placement.width) / 2
				break
			case "from-left":
				left = relation === "page" ? placement.x - this.translator.pages.marginLeft : placement.x
				break
			default:
				return undefined
		}

		return {
			left: left - (parseLength(properties.get("fo:margin-left")) ?? 0),
			right: width - left - placement.width - (margins - (parseLength(properties.get("fo:margin-left")) ?? 0))
		}
	}

	private frame(node: number, context: "paragraph" | "page"): string {
		const translator = this.translator
		const document = translator.document
		const attributes = translator.attributes(node)
		let textBox = -1
		let image: string | undefined
		let object: string | undefined
		let formula: string | undefined
		let unsupported = false

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const name = translator.name(child)
			const href = translator.attributes(child).get("xlink:href")

			if (name === "draw:text-box" && textBox < 0) {
				textBox = child
			} else if (name === "draw:image" && image === undefined) {
				const path = href === undefined ? undefined : packagePath(href)
				const kind = path === undefined ? undefined : this.kinds.get(path)

				if (path !== undefined && kind !== undefined && kind !== "unknown") image = path
				else unsupported = true
			} else if (
				(name === "draw:object" || name === "draw:object-ole" || name === "draw:plugin" || name === "draw:applet") &&
				object === undefined
			) {
				object = href === undefined ? name : objectKind(translator, href, name)

				const path = name === "draw:object" && href !== undefined ? packagePath(href) : undefined

				if (path !== undefined) formula = this.formulas.get(path.endsWith("/") ? path.slice(0, -1) : path)
			}
		}

		// An equation in the line, as LibreOffice sets a formula anchored as a character; in a group, a text box or
		// anchored elsewhere a formula keeps its frame.
		if (
			formula !== undefined &&
			textBox < 0 &&
			context === "paragraph" &&
			this.members === undefined &&
			attributes.get("text:anchor-type") === "as-char"
		)
			return formula

		if (object !== undefined) {
			// An object whose replacement picture is drawn keeps its look; only an undrawn one is lost.
			if (image === undefined || textBox >= 0) translator.lossy("embeddedObject")
			translator.objectKinds.set(object, (translator.objectKinds.get(object) ?? 0) + 1)
		}

		const boxAttributes = textBox >= 0 ? translator.attributes(textBox) : undefined
		// Before the transform places it: a taller box turns about another centre.
		const placement = this.placement(node, attributes, context, parseLength(boxAttributes?.get("fo:min-height")))

		if (boxAttributes !== undefined) {
			if (boxAttributes.has("draw:chain-next-name")) translator.lossy("chainedTextBox")

			return this.drawing(placement, this.shapeGraphic(placement, '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', textBox, true))
		}

		if (image !== undefined) return this.drawing(placement, this.picture(placement, image, object !== undefined))

		if (unsupported && object === undefined) translator.lossy("unsupportedImage")

		// A placeholder: a box the size of the frame.
		return this.drawing(
			placement,
			this.shapeGraphic(placement, '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', -1, false, "placeholder")
		)
	}

	// The word/-relative media part a package picture is linked as, one per source; undefined when it is not a
	// picture the translation carries (unknown, or not in the package).
	mediaPart(href: string): string | undefined {
		return this.knownPart(packagePath(href))
	}

	// The media part of a decoded package path, when it is a picture the translation carries.
	private knownPart(source: string | undefined): string | undefined {
		const kind = source === undefined ? undefined : this.kinds.get(source)

		return source === undefined || kind === undefined || kind === "unknown" ? undefined : this.partOf(source)
	}

	private partOf(source: string): string {
		let part = this.mediaParts.get(source)

		if (part === undefined) {
			const kind = this.kinds.get(source) ?? "png"

			part = `media/image${this.mediaParts.size + 1}.${kind === "unknown" ? "png" : IMAGE_KINDS[kind].extension}`
			this.mediaParts.set(source, part)
			this.media.push({ source, part: `word/${part}` })
		}

		return part
	}

	// `object`: the picture shows an embedded object, which ODF can neither turn nor crop (locked so, a:picLocks).
	private picture(placement: Placement, source: string, object: boolean): string {
		const translator = this.translator
		const properties = placement.graphic.attributes
		const part = this.partOf(source)
		const rId = translator.relationship("image", part, false)
		const mirror = properties.get("style:mirror") ?? "none"
		const flipH = mirror.includes("horizontal") ? ' flipH="1"' : ""
		const flipV = mirror.includes("vertical") !== placement.flipV ? ' flipV="1"' : ""
		const rot = rotationOf(placement)
		const clip = properties.get("fo:clip")
		const crop = cropped(clip) ? srcRect(clip, this.sizes.get(source)) : ""

		if (
			crop === undefined ||
			ADJUSTMENTS.some(name => (parsePercent(properties.get(name)) ?? 0) !== 0) ||
			(parsePercent(properties.get("draw:gamma")) ?? 100) !== 100 ||
			(properties.get("draw:color-mode") ?? "standard") !== "standard"
		) {
			translator.lossy("imageAdjustment")
		}

		// draw:image-opacity (ODF 1.3 Part 3) is DrawingML's alpha modulation (a:alphaModFix, ECMA-376 Part 1
		// §20.1.8.6), in thousandths of a percent.
		const opacity = parsePercent(properties.get("draw:image-opacity"))
		const alpha = opacity !== undefined && opacity >= 0 && opacity < 100 ? `<a:alphaModFix amt="${Math.round(opacity * 1000)}"/>` : ""

		const id = translator.id()

		return `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(placement.name || `Image ${id}`)}"/>${object ? '<pic:cNvPicPr><a:picLocks noRot="1" noCrop="1"/></pic:cNvPicPr>' : "<pic:cNvPicPr/>"}</pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"${alpha === "" ? "/>" : `>${alpha}</a:blip>`}${crop ?? ""}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm${rot}${flipH}${flipV}><a:off x="0" y="0"/><a:ext cx="${emu(placement.width)}" cy="${emu(placement.height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${this.pictureLine(placement)}</pic:spPr></pic:pic></a:graphicData></a:graphic>`
	}

	// A wps:wsp: geometry, fill and line from the graphic style, text from `textNode`'s blocks.
	// `look`: "placeholder" draws a grey box (an object not shown), "text" no outline or fill (Fontwork's text).
	private shapeGraphic(
		placement: Placement,
		geometry: string,
		textNode: number,
		frame: boolean,
		look: "placeholder" | "text" | "own" = "own",
		flips?: { readonly h: boolean; readonly v: boolean },
		label?: string
	): string {
		const translator = this.translator
		const properties = placement.graphic.attributes
		const id = translator.id()
		const transform =
			rotationOf(placement) + (flips?.h === true ? ' flipH="1"' : "") + ((flips?.v === true) !== placement.flipV ? ' flipV="1"' : "")
		const fill =
			look === "placeholder"
				? '<a:solidFill><a:srgbClr val="F2F2F2"/></a:solidFill>'
				: look === "text"
					? "<a:noFill/>"
					: this.fill(placement.graphic, frame)
		const line =
			look === "placeholder"
				? '<a:ln w="6350"><a:solidFill><a:srgbClr val="A6A6A6"/></a:solidFill></a:ln>'
				: look === "text"
					? "<a:ln><a:noFill/></a:ln>"
					: frame
						? this.frameLine(placement.graphic)
						: this.line(placement.graphic, "solid")
		const padding = (side: string): number => emu(parseLength(properties.get(`fo:padding-${side}`)) ?? 0)
		// A button's label, centred.
		let text =
			label === undefined
				? ""
				: `<wps:txbx><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr>${label === "" ? "" : `<w:r><w:t xml:space="preserve">${escText(label)}</w:t></w:r>`}</w:p></w:txbxContent></wps:txbx>`
		const anchor = label === undefined ? this.textAnchor(properties) : "ctr"
		const body = `<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="${padding("left")}" tIns="${padding("top")}" rIns="${padding("right")}" bIns="${padding("bottom")}" anchor="${anchor}" anchorCtr="0">${placement.autoHeight && frame ? "<a:spAutoFit/>" : "<a:noAutofit/>"}</wps:bodyPr>`

		if (textNode >= 0) {
			const inner = Math.max(
				1,
				placement.width -
					(parseLength(properties.get("fo:padding-left")) ?? 0) -
					(parseLength(properties.get("fo:padding-right")) ?? 0)
			)
			// Drawings in a group member's text are that text's, not the group's.
			// Its text is no changed text where a change holds it: the drawing is what was deleted, inserted or formatted.
			// A deletion's content is charged, though: it is written again wherever another names it (Translator.spendDeletion).
			const { deleting, insertion, formatChange } = translator

			translator.deleting = false
			translator.insertion = undefined
			translator.formatChange = undefined

			const markup = this.apart(() => translator.story(textNode, inner, properties.get("style:writing-mode")))

			translator.deleting = deleting
			translator.insertion = insertion
			translator.formatChange = formatChange

			if (deleting) translator.spendCharacters(markup.length)

			text = `<wps:txbx><w:txbxContent>${markup}</w:txbxContent></wps:txbx>`
		}

		return `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvPr id="${id}" name="${esc(placement.name || `Shape ${id}`)}"/><wps:cNvSpPr${textNode >= 0 && frame ? ' txBox="1"' : ""}/><wps:spPr><a:xfrm${transform}><a:off x="0" y="0"/><a:ext cx="${emu(placement.width)}" cy="${emu(placement.height)}"/></a:xfrm>${geometry}${fill}${line}</wps:spPr>${text}${body}</wps:wsp></a:graphicData></a:graphic>`
	}

	private textAnchor(properties: ReadonlyMap<string, string>): string {
		const vertical = properties.get("draw:textarea-vertical-align") ?? properties.get("style:vertical-pos-text")

		return vertical === "middle" ? "ctr" : vertical === "bottom" ? "b" : "t"
	}

	// A frame's fill: its background colour (fo:background-color), or draw:fill: a colour, or a gradient, hatch or
	// bitmap (Part 3 §16.40–§16.42) as a:gradFill, a:pattFill or a:blipFill.
	private fill(graphic: OdfProperties, frame: boolean): string {
		const properties = graphic.attributes
		const fillKind = properties.get("draw:fill")
		const background = color(properties.get("fo:background-color"))
		const fillColor = color(properties.get("draw:fill-color"))
		// draw:opacity (§20.164) as a:alpha (1/1,000 %); a malformed value is opaque.
		const opacity = parsePercent(properties.get("draw:opacity"))
		const alpha =
			opacity === undefined || !Number.isFinite(opacity) || opacity >= 100
				? ""
				: `<a:alpha val="${Math.round(Math.max(0, opacity) * 1000)}"/>`
		const solid = `<a:solidFill><a:srgbClr val="${fillColor ?? background ?? "729FCF"}"${alpha === "" ? "/>" : `>${alpha}</a:srgbClr>`}</a:solidFill>`

		if (fillKind === "none") return "<a:noFill/>"
		if (fillKind === "solid" || (fillKind === undefined && !frame)) return solid
		if (fillKind === "gradient" || fillKind === "hatch" || fillKind === "bitmap") {
			const drawn = this.resourceFill(graphic)

			if (drawn !== undefined) return drawn

			this.translator.lossy("shapeApproximated")

			return solid
		}

		return background === undefined ? "<a:noFill/>" : `<a:solidFill><a:srgbClr val="${background}"/></a:solidFill>`
	}

	// A gradient, hatch or bitmap fill from the drawing resource it names; undefined when the resource is missing or
	// its picture is not one the translation carries. Forms DrawingML draws only nearly (hatches, ellipsoid and square
	// gradients, transparency gradients, an untiled bitmap) are flagged.
	private resourceFill(graphic: OdfProperties): string | undefined {
		const properties = graphic.attributes
		const fill = odfFill(graphic, this.translator.sheet.drawResources, part => this.sizes.get(part.slice(1)))

		if (fill === undefined || fill === "none") return undefined

		let picture: string | undefined

		if (fill.kind === "picture") {
			const part = this.knownPart(fill.part?.slice(1))

			if (part === undefined) return undefined

			picture = this.translator.relationship("image", part, false)
		}

		const kind = properties.get("draw:fill")
		const gradients = this.translator.sheet.drawResources.get("draw:gradient")
		const style =
			kind === "gradient" ? gradients?.get(properties.get("draw:fill-gradient-name") ?? "")?.attributes.get("draw:style") : undefined

		if (
			kind === "hatch" ||
			(kind === "bitmap" && (properties.get("style:repeat") ?? "repeat") === "no-repeat") ||
			style === "ellipsoid" ||
			style === "square" ||
			(properties.get("draw:opacity-name") ?? "") !== ""
		)
			this.translator.lossy("shapeApproximated")

		return fillXml(fill, () => picture)
	}

	// A picture's outline: its border, which LibreOffice draws round it, unless a style nearer than the border's draws a
	// stroke instead (a picture written with a stroke alone).
	private pictureLine(placement: Placement): string {
		this.checkBorder(placement.graphic)

		const chain = this.translator.resolver.resolve("graphic", placement.styleName, this.translator.scope).chain

		for (let k = chain.length - 1; k >= 0; k--) {
			const own = chain[k]?.properties.get("graphic")?.attributes

			if (own?.has("fo:border-top") === true) return this.borderLine(placement.graphic)
			if ((own?.get("draw:stroke") ?? "none") !== "none") break
		}

		// Line ends are a shape's: a picture's outline has none.
		return this.line(placement.graphic, undefined, false)
	}

	// A drawing's outline (draw:stroke, svg:stroke-*). `unset`: what an absent draw:stroke means: LibreOffice draws a
	// shape's then and leaves it unwritten, a picture has none.
	private line(graphic: OdfProperties, unset?: "solid", ends = true): string {
		const properties = graphic.attributes
		const stroke = properties.get("draw:stroke") ?? unset

		if (stroke === "none" || stroke === undefined) return stroke === "none" ? "<a:ln><a:noFill/></a:ln>" : ""

		const width = parseLength(properties.get("svg:stroke-width")) ?? 0
		const hex = color(properties.get("svg:stroke-color")) ?? "3465A4"
		const dash = stroke === "dash" ? '<a:prstDash val="dash"/>' : ""
		const end = (tag: "headEnd" | "tailEnd", name: string | undefined): string =>
			name === undefined || name === "" ? "" : `<a:${tag} type="${markerType(name)}"/>`

		return `<a:ln w="${Math.max(3175, emu(width))}"><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>${dash}${ends ? end("headEnd", properties.get("draw:marker-start")) + end("tailEnd", properties.get("draw:marker-end")) : ""}</a:ln>`
	}

	// A frame's border as the shape's outline.
	private frameLine(graphic: OdfProperties): string {
		this.checkBorder(graphic)

		return this.borderLine(graphic)
	}

	// Flags a border one solid outline does not show as it is: sides that differ, or another style.
	private checkBorder(graphic: OdfProperties): void {
		const sides = ["top", "right", "bottom", "left"].map(side => borderSide(graphic.attributes.get(`fo:border-${side}`)))
		const [first] = sides

		if (sides.some(side => side?.width !== first?.width || side?.hex !== first?.hex || side?.solid === false))
			this.translator.lossy("shapeApproximated")
	}

	// fo:border, by its top side.
	private borderLine(graphic: OdfProperties): string {
		const side = borderSide(graphic.attributes.get("fo:border-top"))

		return side === undefined
			? "<a:ln><a:noFill/></a:ln>"
			: `<a:ln w="${emu(side.width)}"><a:solidFill><a:srgbClr val="${side.hex}"/></a:solidFill></a:ln>`
	}

	private shape(node: number, name: string, context: "paragraph" | "page"): string {
		const translator = this.translator
		const attributes = translator.attributes(node)
		let placement = this.placement(node, attributes, context)
		let geometry = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
		let textPath = false
		let flips: { readonly h: boolean; readonly v: boolean } | undefined
		let own: OwnOutline | undefined
		let unread = false

		try {
			own = ownOutline(translator, node, placement)
		} catch (error) {
			if (!(error instanceof GeometryError)) throw error

			// The shape shows its box, with its text.
			translator.lossy("shapeApproximated")
			unread = true
		}

		switch (name) {
			case "draw:custom-shape": {
				const enhanced = enhancedOf(translator, node)

				if (enhanced < 0) break

				const geometryAttributes = translator.attributes(enhanced)

				// Fontwork: the path is what the text follows, not a drawn outline. The text shows plainly.
				if (geometryAttributes.get("draw:text-path") === "true") {
					translator.lossy("textEffect")
					textPath = true

					break
				}

				if (own !== undefined) break

				const mirrorX = geometryAttributes.get("draw:mirror-horizontal") === "true"
				const mirrorY = geometryAttributes.get("draw:mirror-vertical") === "true"

				if (unread) {
					flips = { h: mirrorX, v: mirrorY }

					break
				}

				// The outline the type draws (§19.145), as the DrawingML preset it is, mirrored as the shape says.
				const preset = presetOfOdfType(
					geometryAttributes.get("draw:type") ?? "",
					modifiersOf(geometryAttributes),
					placement.width,
					placement.height
				)

				if (preset === undefined) translator.lossy("shapeApproximated")

				geometry = presetGeometry(preset?.preset ?? "rect", preset?.guides ?? [])
				flips = { h: mirrorX, v: preset?.invertsV === true ? !mirrorY : mirrorY }

				break
			}
			case "draw:rect": {
				const radius = parseLength(attributes.get("draw:corner-radius")) ?? 0

				if (radius > 0) geometry = presetGeometry("roundRect", cornerRadiusGuides(radius, placement.width, placement.height))

				break
			}
			case "draw:ellipse":
			case "draw:circle":
				geometry = '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>'

				if ((attributes.get("draw:kind") ?? "full") !== "full") translator.lossy("shapeApproximated")

				break
			case "draw:line":
			case "draw:connector":
			case "draw:measure": {
				if (name !== "draw:line") translator.lossy("shapeApproximated")

				const { x1, y1, x2, y2 } = lineEnds(attributes)

				placement = { ...placement, x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) }
				break
			}
			case "draw:polyline":
			case "draw:polygon":
			case "draw:path":
				break
			default:
				translator.lossy("shapeApproximated")
		}

		// LibreOffice mirrors a custom shape (draw:mirror-*) after its draw:transform turns it, DrawingML before:
		// under one mirror the turn reads the other way.
		if (placement.rotation !== 0 && turnsBackwards(translator, node)) placement = { ...placement, rotation: 360 - placement.rotation }

		const text = textIn(translator, node)
		// What is typed in a shape of a group read as one drawing cannot be saved (savesText): an empty one offers no text.
		const textNode = text.length > 0 && (this.members === undefined || text.some(child => !blank(translator, child))) ? node : -1

		if (own !== undefined) {
			const { paths, mirrorX, mirrorY } = own
			let { viewBox } = own

			// LibreOffice wraps text around what a shape draws, its path and stroke, not its frame (measured): an
			// anchored shape without text or rotation is placed as its path's bounds.
			const drawn =
				text.length > 0 || placement.rotation !== 0 || placement.anchorType === "as-char"
					? undefined
					: drawnBounds(paths, viewBox, placement, mirrorX, mirrorY !== placement.flipV)

			if (drawn !== undefined) {
				placement = { ...placement, ...drawn.placement }
				viewBox = drawn.viewBox
			}

			if (placement.anchorType !== "as-char") placement = { ...placement, reach: strokeReach(placement.graphic.attributes) }

			geometry = customGeometry({ ...viewBox, paths }, mirrorX, mirrorY)
		}

		return this.drawing(placement, this.shapeGraphic(placement, geometry, textNode, false, textPath ? "text" : "own", flips))
	}
}

const OPTIMAL_WRAP: ReadonlySet<string> = new Set(["dynamic", "biggest"])

const ALIGNED: ReadonlySet<string> = new Set(["left", "right", "center", "inside", "outside", "top", "middle", "bottom"])

// A border side "width style color" (fo:border, Part 3 §20.183) as a line; undefined for one that draws nothing.
function borderSide(value = "none"): { readonly width: number; readonly hex: string; readonly solid: boolean } | undefined {
	const parts = value.trim().split(/\s+/)
	const width = parts.map(part => parseLength(part)).find(item => item !== undefined) ?? 0.75

	// Word writes a width beside a style of "none".
	if (width <= 0 || parts.some(part => part === "none" || part === "hidden")) return undefined

	return { width, hex: color(parts.find(part => part.startsWith("#"))) ?? "000000", solid: parts.includes("solid") }
}

// Whether the group a drawing is in places it: `outer`, the attributes of the outermost anchored group around it.
export function placedBy(outer: ReadonlyMap<string, string> | undefined, attributes: ReadonlyMap<string, string>): boolean {
	return outer !== undefined && (outer.has("text:anchor-type") || !attributes.has("text:anchor-type"))
}

// Whether style:horizontal-pos or style:vertical-pos aligns to the reference area (not at svg:x, svg:y).
export function isAligned(properties: ReadonlyMap<string, string>): boolean {
	return ALIGNED.has(properties.get("style:horizontal-pos") ?? "") || ALIGNED.has(properties.get("style:vertical-pos") ?? "")
}

// A shape's element and those in it: the translator's, or a source element the writer changes.
export interface ShapeReader {
	readonly document: XmlDocument
	name(node: number): string
	attributes(node: number): ReadonlyMap<string, string>
}

interface Size {
	readonly width: number
	readonly height: number
}

export interface Placed extends Size {
	readonly x: number
	readonly y: number
}

interface OwnOutline {
	readonly paths: readonly SubPath[]
	readonly viewBox: ViewBox
	readonly mirrorX: boolean
	readonly mirrorY: boolean
}

// The draw:enhanced-geometry of a custom shape, or -1.
function enhancedOf(reader: ShapeReader, node: number): number {
	const document = reader.document
	let enhanced = -1

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (reader.name(child) === "draw:enhanced-geometry") enhanced = child

	return enhanced
}

function modifiersOf(geometry: ReadonlyMap<string, string>): number[] {
	return (geometry.get("draw:modifiers") ?? "")
		.trim()
		.split(/\s+/u)
		.filter(item => item !== "")
		.map(item => Number(item) || 0)
}

// The text of a shape: its text:p, text:h and text:list children.
function textIn(reader: ShapeReader, node: number): number[] {
	const { document } = reader
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const name = reader.name(child)

		if (name === "text:p" || name === "text:h" || name === "text:list") out.push(child)
	}

	return out
}

export function holdsText(reader: ShapeReader, node: number): boolean {
	return textIn(reader, node).length > 0
}

// Whether element `node` of a shape's text holds neither text nor a drawing.
function blank(reader: ShapeReader, node: number): boolean {
	const { document } = reader

	if (document.textContent(node).trim() !== "") return false

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (reader.name(child).startsWith("draw:") || !blank(reader, child)) return false

	return true
}

// Whether text typed in group `node`, read as one drawing, can be saved: the writer writes only the text of a text box
// that no other member's text is beside. A group whose members are shapes with empty text counts as one without text:
// those then have none to type in (Frames.shape).
function savesText(reader: ShapeReader, node: number): boolean {
	const { document } = reader
	const stack = [node]
	let boxes = 0
	let shapes = 0
	let filled = false

	for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
		const text = textIn(reader, at)

		shapes += text.length
		filled ||= text.some(child => !blank(reader, child))

		for (let child = document.firstChildElement(at); child >= 0; child = document.nextSiblingElement(child)) {
			const name = reader.name(child)

			if (name === "draw:text-box") boxes++
			else if (name.startsWith("draw:")) stack.push(child)
		}
	}

	return boxes === 0 ? !filled : boxes === 1 && shapes === 0
}

// Whether group `node` is read as one drawing, not as its members: anchored as a character, or aligned, which places it
// by its bounds. An aligned one among the page's blocks, in a group that places it (both not `inText`) or whose text could
// not be saved stays its members. `graphicOf`: the graphic properties of an element of these attributes.
export function drawsAsOne(
	reader: ShapeReader,
	node: number,
	graphicOf: (attributes: ReadonlyMap<string, string>) => ReadonlyMap<string, string>,
	inText: boolean
): boolean {
	const attributes = reader.attributes(node)

	return attributes.get("text:anchor-type") === "as-char" || (inText && isAligned(graphicOf(attributes)) && savesText(reader, node))
}

// The ends of a draw:line, draw:connector or draw:measure, in points.
export function lineEnds(attributes: ReadonlyMap<string, string>): Record<"x1" | "y1" | "x2" | "y2", number> {
	const at = (name: string): number => parseLength(attributes.get(name)) ?? 0

	return { x1: at("svg:x1"), y1: at("svg:y1"), x2: at("svg:x2"), y2: at("svg:y2") }
}

// The outline of its own a shape of this size draws; undefined for one drawn as a preset (its named type, a rectangle,
// an ellipse) or not at all. Throws a GeometryError for one that does not evaluate.
function ownOutline(reader: ShapeReader, node: number, size: Size): OwnOutline | undefined {
	const { document } = reader
	const attributes = reader.attributes(node)
	const drawn = (paths: readonly SubPath[]): OwnOutline => ({
		paths,
		viewBox: viewBoxOf(attributes.get("svg:viewBox"), size.width * HMM_PER_PT, size.height * HMM_PER_PT, true),
		mirrorX: false,
		mirrorY: false
	})

	switch (reader.name(node)) {
		case "draw:custom-shape": {
			const enhanced = enhancedOf(reader, node)

			if (enhanced < 0) return undefined

			const geometry = reader.attributes(enhanced)
			const path = geometry.get("draw:enhanced-path") ?? geometry.get("drawooo:enhanced-path")
			const type = geometry.get("draw:type") ?? ""

			if (path === undefined || geometry.get("draw:text-path") === "true") return undefined
			// A DrawingML preset by its own name (LibreOffice's "ooxml-" types): the preset it is, its outline the
			// preset's (the path it carries is that outline evaluated).
			if (type.startsWith("ooxml-") && presetOfOdfType(type, modifiersOf(geometry), size.width, size.height) !== undefined)
				return undefined

			const equations = new Map<string, string>()

			for (let child = document.firstChildElement(enhanced); child >= 0; child = document.nextSiblingElement(child)) {
				if (reader.name(child) !== "draw:equation") continue

				const equation = reader.attributes(child)
				const name = equation.get("draw:name")
				const formula = equation.get("draw:formula")

				if (name !== undefined && formula !== undefined) equations.set(name, formula)
			}

			const { paths, viewBox } = enhancedOutline(geometry, equations, size.width, size.height)

			return {
				paths,
				viewBox,
				mirrorX: geometry.get("draw:mirror-horizontal") === "true",
				mirrorY: geometry.get("draw:mirror-vertical") === "true"
			}
		}
		case "draw:line":
		case "draw:connector":
		case "draw:measure": {
			const { x1, y1, x2, y2 } = lineEnds(attributes)

			return {
				paths: [
					{
						segments: [
							{ kind: "M", x: x1, y: y1 },
							{ kind: "L", x: x2, y: y2 }
						],
						fill: false,
						stroke: true
					}
				],
				viewBox: {
					left: Math.min(x1, x2),
					top: Math.min(y1, y2),
					width: Math.max(Math.abs(x2 - x1), 1e-6),
					height: Math.max(Math.abs(y2 - y1), 1e-6)
				},
				mirrorX: false,
				mirrorY: false
			}
		}
		case "draw:polyline":
		case "draw:polygon":
			return drawn(pointsPath(attributes.get("draw:points") ?? "", reader.name(node) === "draw:polygon"))
		case "draw:path":
			return drawn(drawingPath(attributes.get("svg:d") ?? ""))
		default:
			return undefined
	}
}

// The share of its frame what a shape of an outline of its own draws takes at a size: such a shape, floating, unturned and
// without text, is placed as that. The whole frame for any other.
export function drawnShare(reader: ShapeReader, node: number, size: Size, flipV: boolean): Placed {
	const whole = { x: 0, y: 0, width: 1, height: 1 }

	try {
		const own = ownOutline(reader, node, size)

		return own === undefined
			? whole
			: (drawnBounds(own.paths, own.viewBox, whole, own.mirrorX, own.mirrorY !== flipV)?.placement ?? whole)
	} catch (error) {
		if (!(error instanceof GeometryError)) throw error

		return whole
	}
}

// The svg:viewBox that holds only what a shape of an outline of its own draws, for a frame of the size it draws, and the
// element that has it. Undefined where there is none (a flat outline, sub-paths of several sizes).
export function drawnViewBox(
	reader: ShapeReader,
	node: number,
	size: Size
): { readonly node: number; readonly viewBox: string } | undefined {
	const own = ownOutline(reader, node, size)
	const drawn = own === undefined ? undefined : drawnBounds(own.paths, own.viewBox, { x: 0, y: 0, width: 1, height: 1 }, false, false)

	if (own === undefined || drawn === undefined) return undefined

	const enhanced = reader.name(node) === "draw:custom-shape" ? enhancedOf(reader, node) : -1
	// In an empty view box the path's numbers count in the size of each sub-path, where it has one (enhancedOutline).
	const sizes = enhanced < 0 ? [] : numbersOf(reader.attributes(enhanced).get("drawooo:sub-view-size"))
	const [width = own.viewBox.width, height = own.viewBox.height] = sizes

	if (sizes.some((value, k) => value !== (k % 2 === 0 ? width : height))) return undefined

	const across = width / own.viewBox.width
	const down = height / own.viewBox.height
	const box = [
		(drawn.viewBox.left - own.viewBox.left) * across + own.viewBox.left,
		(drawn.viewBox.top - own.viewBox.top) * down + own.viewBox.top,
		drawn.viewBox.width * across,
		drawn.viewBox.height * down
	].map(Math.round)

	return (box[2] ?? 0) > 0 && (box[3] ?? 0) > 0 ? { node: enhanced < 0 ? node : enhanced, viewBox: box.join(" ") } : undefined
}

// How far the stroke of an outline of its own reaches past it: what text wrapping around it keeps off too. One not
// stated is drawn (Frames.line).
export function strokeReach(graphic: ReadonlyMap<string, string>): number {
	return graphic.get("draw:stroke") === "none" ? 0 : (parseLength(graphic.get("svg:stroke-width")) ?? 0) / 2
}

// Whether a custom shape is mirrored on one axis alone (draw:mirror-*), where its turn reads the other way.
export function turnsBackwards(reader: ShapeReader, node: number): boolean {
	const enhanced = reader.name(node) === "draw:custom-shape" ? enhancedOf(reader, node) : -1
	const geometry = enhanced < 0 ? undefined : reader.attributes(enhanced)

	return (
		geometry?.get("draw:text-path") !== "true" &&
		(geometry?.get("draw:mirror-horizontal") === "true") !== (geometry?.get("draw:mirror-vertical") === "true")
	)
}

// A line end (draw:marker-start/-end, Part 3 §20.164) as the DrawingML arrowhead (§20.1.10.33 ST_LineEndType) its
// marker's name says, as LibreOffice names them.
function markerType(name: string): string {
	const label = name.replace(/_20_/gu, " ").toLowerCase()

	return /circle|oval|dot/u.test(label)
		? "oval"
		: /square|diamond/u.test(label)
			? "diamond"
			: /line|open/u.test(label)
				? "arrow"
				: /stealth|concave/u.test(label)
					? "stealth"
					: "triangle"
}

const ADJUSTMENTS = ["draw:luminance", "draw:contrast", "draw:red", "draw:green", "draw:blue"]

// An a:xfrm's rot attribute (60000ths of a degree, clockwise), empty when unturned.
function rotationOf(placement: Placement): string {
	const rot = Math.round(placement.rotation * 60_000) % 21_600_000

	return rot === 0 ? "" : ` rot="${rot}"`
}

// Whether fo:clip crops: rect(top, right, bottom, left) with any side not zero (LibreOffice writes a zero
// rectangle on every picture). A value that does not parse counts as a crop.
export function cropped(clip: string | undefined): boolean {
	if (clip === undefined || clip === "auto") return false

	const sides = /^rect\((.*)\)$/u
		.exec(clip.trim())?.[1]
		?.trim()
		.split(/\s*,\s*|\s+/u)

	if (sides?.length !== 4) return true

	return sides.some(side => side !== "auto" && parseLength(side) !== 0)
}

// fo:clip (rect(top, right, bottom, left): lengths cut off the picture's own size) as a:srcRect (ECMA-376 Part 1
// §20.1.8.55, thousandths of a percent of each side); undefined when the picture's size is unknown, or the clip does
// not parse or leaves nothing.
function srcRect(clip: string | undefined, size: PictureSize | undefined): string | undefined {
	const sides = /^rect\((.*)\)$/u
		.exec((clip ?? "").trim())?.[1]
		?.trim()
		.split(/\s*,\s*|\s+/u)

	if (size === undefined || sides?.length !== 4 || !(size.width > 0 && size.height > 0)) return undefined

	const values = sides.map(side => (side === "auto" ? 0 : parseLength(side)))

	if (values.some(value => value === undefined || !Number.isFinite(value))) return undefined

	const [top = 0, right = 0, bottom = 0, left = 0] = values as number[]

	// One that leaves nothing of the picture is not drawn as a crop.
	if (left + right >= size.width || top + bottom >= size.height) return undefined
	const out = [
		["l", left / size.width],
		["t", top / size.height],
		["r", right / size.width],
		["b", bottom / size.height]
	] as const
	const attributes = out
		.map(([name, fraction]) => [name, Math.round(fraction * 100_000)] as const)
		.filter(([, value]) => value !== 0)
		.map(([name, value]) => ` ${name}="${value}"`)
		.join("")

	return attributes === "" ? "" : `<a:srcRect${attributes}/>`
}

// The bounds of what `paths` draw, as a placement within `placement` and the view box they fill; undefined when
// they draw nothing.
function drawnBounds(
	paths: readonly SubPath[],
	viewBox: ViewBox,
	placement: Placed,
	mirrorX: boolean,
	mirrorY: boolean
):
	| {
			readonly placement: Placed
			readonly viewBox: ViewBox
	  }
	| undefined {
	let left = Infinity
	let top = Infinity
	let right = -Infinity
	let bottom = -Infinity
	const add = (x: number, y: number): void => {
		left = Math.min(left, x)
		top = Math.min(top, y)
		right = Math.max(right, x)
		bottom = Math.max(bottom, y)
	}

	for (const path of paths) {
		if (!path.fill && !path.stroke) continue

		for (const segment of path.segments) {
			if (segment.kind === "Z") continue

			// A curve stays inside its control points.
			if (segment.kind === "C") {
				add(segment.x1, segment.y1)
				add(segment.x2, segment.y2)
			}

			add(segment.x, segment.y)
		}
	}

	if (!Number.isFinite(left) || !Number.isFinite(top)) return undefined

	const clamp = (value: number): number => Math.min(1, Math.max(0, value))
	let x0 = clamp((left - viewBox.left) / viewBox.width)
	let x1 = clamp((right - viewBox.left) / viewBox.width)
	let y0 = clamp((top - viewBox.top) / viewBox.height)
	let y1 = clamp((bottom - viewBox.top) / viewBox.height)

	if (mirrorX) [x0, x1] = [1 - x1, 1 - x0]
	if (mirrorY) [y0, y1] = [1 - y1, 1 - y0]

	return {
		placement: {
			x: placement.x + x0 * placement.width,
			y: placement.y + y0 * placement.height,
			width: (x1 - x0) * placement.width,
			height: (y1 - y0) * placement.height
		},
		viewBox: {
			left: Math.max(left, viewBox.left),
			top: Math.max(top, viewBox.top),
			width: Math.max(Math.min(right, viewBox.left + viewBox.width) - Math.max(left, viewBox.left), 1e-6),
			height: Math.max(Math.min(bottom, viewBox.top + viewBox.height) - Math.max(top, viewBox.top), 1e-6)
		}
	}
}

const WPG = "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"

// A member's own cNvPr (wps:cNvPr, pic:cNvPr) as its graphic writes it: self-closing, its attribute values quoted.
const MEMBER_NAME = /<(?:wps|pic):cNvPr(?: [a-z]+="[^"]*")*\/>/u

// A member's graphic (a:graphic around one pic:pic or wps:wsp at offset 0) as a child of a group at (x, y) EMU, its
// cNvPr (the first: its own) holding `link` (bindingLink).
function groupMember(graphic: string, x: number, y: number, link: string): string {
	const inner = graphic.replace(/^<a:graphic><a:graphicData uri="[^"]*">/u, "").replace(/<\/a:graphicData><\/a:graphic>$/u, "")
	const placed = inner.replace('<a:off x="0" y="0"/>', `<a:off x="${x}" y="${y}"/>`)

	return link === ""
		? placed
		: placed.replace(MEMBER_NAME, (tag: string) => `${tag.slice(0, -2)}>${link}</${tag.slice(1, tag.indexOf(" "))}>`)
}

function presetGeometry(preset: string, guides: readonly PresetGuide[]): string {
	const avLst = guides.map(guide => `<a:gd name="${esc(guide.name)}" fmla="${esc(guide.formula)}"/>`).join("")

	return `<a:prstGeom prst="${esc(preset)}"><a:avLst>${avLst}</a:avLst></a:prstGeom>`
}

// A package-internal href ("./Pictures/a.png", "Pictures/a.png") as a stream path; undefined for external links.
export function packagePath(href: string): string | undefined {
	if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/") || href.startsWith("../")) return undefined

	let path = href.startsWith("./") ? href.slice(2) : href

	try {
		path = decodeURIComponent(path)
	} catch {
		// Kept as written.
	}

	return path
}

// What an embedded object is, by its media type in the manifest ("chart", "formula", ...).
function objectKind(translator: Translator, href: string, element: string): string {
	if (element !== "draw:object") return element.slice("draw:".length)

	const path = packagePath(href)
	const mediaType = path === undefined ? undefined : (translator.odf.mediaTypeOf(`${path}/`) ?? translator.odf.mediaTypeOf(path))

	if (mediaType === undefined) return "object"

	const match = /opendocument\.([a-z-]+)$/.exec(mediaType)

	return match?.[1] ?? "object"
}
