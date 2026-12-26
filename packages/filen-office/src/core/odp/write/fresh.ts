import { OdfNs, OdfStyleSheet, newOdfPlan, writeManifest } from "../../odf/index"
import { emitFamilyOf } from "../../pptx/write/emit"
import { memorySink, type ByteSink, type PartChange, writeZip, chunksSource } from "../../opc/index"
import { DeckTally, DEFAULT_PRESENTATION_BUDGETS } from "../../presentation/budget"
import { resolveBackground } from "../../presentation/background"
import {
	inheritedShapes,
	resolveParagraph,
	resolveRun,
	resolveShape,
	styleFont,
	type GroupSource,
	type ResolvedShape,
	type SourceDocuments
} from "../../presentation/inherit"
import {
	refused,
	type ColorModel,
	type Action,
	type Deck,
	type EffectList,
	type FillProps,
	type Geometry,
	type LineProps,
	type Paragraph,
	type Refused,
	type Run,
	type RunProps,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type SourceRef,
	type TableCell,
	type TableCellProps,
	type TableModel,
	type TextBody
} from "../../presentation/model"
import type { PictureFill } from "../../presentation/edit/apply/picture"
import { notesBody } from "../../presentation/notes"
import { shapeById } from "../../presentation/shapes"
import { builtinTableStyle, builtinTableStyleFamily } from "../../presentation/render/tableStyles"
import { D } from "../../drawingml/reader"
import { resolveColor, themeTypeface, type ColorContext, type PresentationTheme } from "../../presentation/theme"
import { decodeUtf8, encodeUtf8, escapeAttribute } from "../../xml/index"
import { odpParagraphId, odpParagraphKey, odpParagraphTargets, odpTargetId, odpTargetIds, odpTimingMarkup } from "../../anim/odf"
import { bookmarkTriggers, mediaTimingLosses } from "../../anim/media"
import { withoutShapes } from "../../anim/prune"
import { OdpContext } from "../read/context"
import { openOdp } from "../read/document"
import { FORMULA_MEDIA_TYPE, formulaContent } from "../../convert/text/odtMath"
import { MAX_SIZED_PICTURE_BYTES, pictureSize, type PictureSize } from "../../opc/pictureSize"
import { objectXml } from "./emit/chart"
import { formulaEquation, formulaMathml, loneEquation } from "./emit/formula"
import { NEAR_NUMBERINGS, NUMBERING_ALIASES, ODF_NUMBERINGS } from "../read/text"
import {
	IDENTITY,
	OdpShapeWriter,
	boxMarkup,
	canonicalBox,
	markupOf,
	groupMapping,
	newElementCommon,
	odpWritesAction,
	pictureMirror,
	placed,
	setDecorative,
	type Affine
} from "./emit/shape"
import { odfWritesPreset } from "../../odf/presetShapes"
import { presetProgram } from "../../drawingml/geometry/evaluate"
import { odpNamedShapes, withoutDanglingGlue } from "./emit/connector"
import { pictureAdjustChanges, pictureCropChanges } from "./emit/picture"
import { pageNames } from "./integrity"
import {
	OdpStyles,
	cm,
	effectChanges,
	fillChanges,
	lineChanges,
	setProperty,
	styleChanges,
	type OdpWriteEnv,
	type StyleChanges
} from "./styles"
import { emitOdp, type OdpEmitContext } from "./emit"
import { odpTransitionPar, odpTransitionStyle, timingRootWith, withTransitionPar } from "./emit/transition"
import { DrawResources, resourceFillChanges, resourceLineChanges } from "./resources"
import { newSettingsAttributes, odfShow, settingsAttributes } from "./emit/presentation"
import { isRefused } from "../../presentation/refusal"

// The fresh writer: a whole ODP package from the model, for conversions (a pptx deck to ODP), templates and
// Save as. Everything a shape inherits is resolved and written on the shape (ODF's presentation styles are not the
// model's chain): its box from its layout or master, its fill, line and shadow, its text with every paragraph and run
// property resolved, theme colours and fonts as the values they stand for. A layout's and its master's shapes that
// paint on slides become the master page of the slides on that layout (one style:master-page per layout used, as
// LibreOffice converts one), its background the master page's. Pictures are copied into Pictures/ from the source.
// What ODF cannot hold as the model has it is written as the nearest form and named in the report (a gradient fill
// as its first colour, an outline ODF has no preset for as a rectangle); what this writer cannot write (charts,
// diagrams, media: their families') is left out and named, never silently. A table is written by the table family
// with its cells' properties and text resolved; PowerPoint's built-in Medium Style 2 (its default, written into a
// cell's properties: ODF table templates are not the model's) as PowerPoint draws it, any other table style named as
// approximated.

const MEDIA_TYPE = "application/vnd.oasis.opendocument.presentation"
const TEMPLATE_MEDIA_TYPE = "application/vnd.oasis.opendocument.presentation-template"

const NAMESPACES = Object.entries({
	office: OdfNs.office,
	style: OdfNs.style,
	text: OdfNs.text,
	table: OdfNs.table,
	draw: OdfNs.draw,
	fo: OdfNs.fo,
	xlink: OdfNs.xlink,
	svg: OdfNs.svg,
	presentation: OdfNs.presentation,
	smil: OdfNs.smil,
	anim: OdfNs.anim,
	script: OdfNs.script,
	dom: "http://www.w3.org/2001/xml-events",
	loext: OdfNs.loext
})
	.map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
	.join(" ")

// What the model leaves in its source, resolved by the reader of that source (a pptx deck: its theme parts and its
// shapes' DrawingML groups).
export interface FreshOdpServices {
	// The source documents levels read their groups from (resolveShape's).
	readonly documents?: SourceDocuments
	// The theme a node's colours and fonts resolve through.
	theme(node: SlideNode): PresentationTheme | undefined
	// A level's property group kept as source markup, read as the model's type; undefined when it cannot be.
	// A custom outline (a:custGeom) reads for the shape's box (`box`, EMU): its guides may use the box's size.
	group?(
		kind: "geometry" | "fill" | "ln" | "effects",
		src: SourceRef,
		box?: { readonly cx: number; readonly cy: number }
	): Geometry | FillProps | LineProps | "none" | EffectList | undefined
	// The fill, line and effects a shape's p:style references give (theme matrix), resolved.
	styleProps?(
		shape: ShapeNode,
		node: SlideNode
	): { readonly fill?: FillProps | "none"; readonly ln?: LineProps | "none"; readonly effects?: EffectList } | undefined
	// A chart frame's object (its content.xml), when its source has the chart's part.
	chart?(frame: ShapeNode, node: SlideNode): { readonly content: Uint8Array; readonly lost: boolean } | undefined
	// A background a theme's style matrix gives (p:bgRef idx and colour), read as the model's type.
	backgroundFill?(idx: number, color: ColorModel | undefined, node: SlideNode): FillProps | "none" | undefined
	// A picture's own fill (p:pic's p:blipFill) with its adjustments, read as the model's type.
	pictureFill?(shape: ShapeNode): FillProps | undefined
	// A picture part's bytes and media type, copied into the package.
	picture(part: string): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string } | undefined>
	// A SmartArt frame's shapes as its source draws them (its drawing, in the frame's own space), when the frame holds
	// none of its own; undefined when the source has none.
	diagram?(frame: ShapeNode, node: SlideNode): readonly ShapeNode[] | undefined
	// A slide's comments as the annotations of its page (markup declaring the namespaces it names beyond svg and text).
	annotations?(slide: SlideNode): string
	// The document's properties as meta.xml (ODF 1.3 Part 3 §4.3).
	readonly meta?: string
}

export interface FreshReport {
	// What was written in a nearer form, by what (counts).
	readonly approximated: Record<string, number>
	// What was left out, by what (counts).
	readonly omitted: Record<string, number>
}

export interface FreshOdp {
	readonly parts: readonly PartChange[]
	readonly mediaType: string
	readonly report: FreshReport
}

function count(table: Record<string, number>, what: string): void {
	table[what] = (table[what] ?? 0) + 1
}

// A flattened text box kept whole for a formula object that is not written as one: its equations as their characters.
function equationCharacters(flat: ShapeNode, report: FreshReport): ShapeNode {
	const text = flat.text

	if (text === undefined || !text.paragraphs.some(paragraph => paragraph.runs.some(run => run.kind === "math"))) return flat

	const paragraphs = text.paragraphs.map(paragraph => ({
		...paragraph,
		runs: paragraph.runs.map(run => {
			if (run.kind !== "math") return run

			count(report.approximated, "run kept as its characters: an equation")

			return { kind: "r", text: run.text, rPr: run.rPr } as const
		})
	}))

	return { ...flat, text: { ...text, paragraphs } }
}

// A shape's actions as ODF holds them: a click action ODF has no listener for (a custom show, a medium of its own, one
// refused as unsafe: a macro, a program) and a hover action (ODF has none) are left off, each counted; the shape stays.
function writableActions(shape: ShapeNode, report: FreshReport): Pick<ShapeNode, "actions"> {
	const click = shape.actions?.click

	if (click !== undefined && !odpWritesAction(click)) count(report.omitted, `action ${click.kind}`)
	if (shape.actions?.hover !== undefined) count(report.omitted, "action hover")

	return click === undefined || !odpWritesAction(click) ? {} : { actions: { click } }
}

// A colour as ODF holds it (sRGB, its alpha a modifier): theme slots, presets, system colours and modifiers applied.
function srgb(color: ColorModel, context: ColorContext): ColorModel | undefined {
	const resolved = resolveColor(color, context)

	if (resolved === undefined) return undefined

	const alpha = Math.round(resolved.alpha * 100_000)

	return alpha >= 100_000
		? { kind: "srgb", rgb: resolved.hex }
		: { kind: "srgb", rgb: resolved.hex, mods: [{ name: "alpha", value: alpha }] }
}

// A table cell's fill as ODF holds it (fo:background-color, §20.175, has no alpha): a semi-transparent colour written
// opaque, and counted.
function opaqueCellFill(fill: FillProps | "none" | undefined, report: FreshReport): FillProps | "none" | undefined {
	if (fill === undefined || fill === "none" || fill.kind !== "solid" || fill.color.mods?.some(mod => mod.name === "alpha") !== true)
		return fill

	count(report.approximated, "transparent cell fill")

	const { mods: all, ...color } = fill.color
	const mods = all?.filter(mod => mod.name !== "alpha") ?? []

	return { kind: "solid", color: mods.length === 0 ? color : { ...color, mods } } as FillProps
}

// How far nested groups turn what they hold on the page (60000ths of a degree), and whether they mirror it: its own turn
// then runs the other way. A mirror by itself is no turn, as a shape's own flip is none.
interface Turn {
	readonly rot: number
	readonly mirrored: boolean
}

const UNTURNED: Turn = { rot: 0, mirrored: false }

// The turn on the page of a shape or group in `groups`.
function turned(groups: Turn, xfrm: ShapeNode["xfrm"]): Turn {
	if (xfrm === undefined) return groups

	return {
		rot: groups.rot + (groups.mirrored ? -xfrm.rot : xfrm.rot),
		mirrored: groups.mirrored !== (xfrm.flipH !== xfrm.flipV)
	}
}

class Flattener {
	readonly deck: Deck
	readonly services: FreshOdpServices
	readonly report: FreshReport
	readonly pictures = new Map<string, string>()

	constructor(deck: Deck, services: FreshOdpServices, report: FreshReport) {
		this.deck = deck
		this.services = services
		this.report = report
	}

	colorContext(node: SlideNode): ColorContext {
		const background = resolveBackground(this.deck, node)

		return { theme: this.services.theme(node), clrMap: background?.clrMap ?? clrMapOf(this.deck, node) }
	}

	private group<K extends "geometry" | "fill" | "ln" | "effects">(
		kind: K,
		source: GroupSource<K> | undefined,
		box?: { readonly cx: number; readonly cy: number }
	): unknown {
		if (source === undefined) return undefined
		if (source.kind === "props") return source.value

		return this.services.group?.(kind, source.src, box)
	}

	// A shape's outline as its source and its own props give it (a glued connector end's sites are its).
	outline(shape: ShapeNode, node: SlideNode): Geometry | undefined {
		const resolved = resolveShape(this.deck, node.ref, shape, this.services.documents)

		return this.group("geometry", resolved.geometry, resolved.xfrm) as Geometry | undefined
	}

	// The fills of the groups being written, innermost last: what a member's a:grpFill (§20.1.8.35) takes.
	readonly groupFills: (FillProps | "none" | undefined)[] = []

	// A fill as ODF holds it, colours as sRGB. `rich`: gradients, patterns and pictures kept (a shape's or a page's
	// fill, written through drawing resources); else their nearest one colour (text, lines and table cells).
	fill(value: FillProps | "none" | undefined, colors: ColorContext, rich = false): FillProps | "none" | undefined {
		if (value === undefined || value === "none") return value

		switch (value.kind) {
			case "solid": {
				const color = srgb(value.color, colors)

				return color === undefined ? undefined : { kind: "solid", color }
			}
			case "gradient": {
				if (rich) {
					const stops = value.stops.flatMap(stop => {
						const color = srgb(stop.color, colors)

						return color === undefined ? [] : [{ pos: stop.pos, color }]
					})

					return stops.length === 0 ? undefined : { ...value, stops }
				}

				const first = value.stops[0]
				const color = first === undefined ? undefined : srgb(first.color, colors)

				count(this.report.approximated, "gradient fill")

				return color === undefined ? undefined : { kind: "solid", color }
			}
			case "pattern": {
				const fg = srgb(value.fg, colors)
				const bg = srgb(value.bg, colors)

				if (rich && fg !== undefined && bg !== undefined) return { ...value, fg, bg }

				count(this.report.approximated, "pattern fill")

				return fg === undefined ? undefined : { kind: "solid", color: fg }
			}
			case "group": {
				const inherited = this.groupFills[this.groupFills.length - 1]

				if (inherited !== undefined) return rich || inherited === "none" ? inherited : this.fill(inherited, colors)

				count(this.report.omitted, "group fill")

				return undefined
			}
			case "picture":
				if (rich && value.part !== undefined) return value

				count(this.report.omitted, "picture fill")

				return undefined
		}
	}

	// A line as ODF holds it: one colour, its compound as one line. `rich`: its dash and ends kept (a shape's, written
	// through drawing resources); else solid and without ends (a table cell's border, §21.1.3.5).
	line(value: LineProps | "none" | undefined, colors: ColorContext, rich = false): LineProps | "none" | undefined {
		if (value === undefined || value === "none") return value

		const fill = value.fill === undefined ? undefined : this.fill(value.fill, colors)

		// A shape's line without a fill is not drawn. Neither its dash nor its ends are written: they would draw it.
		if (fill === "none" || (rich && fill === undefined)) return "none"

		if (value.compound !== undefined && value.compound !== "sng") count(this.report.approximated, `compound line ${value.compound}`)

		if (!rich) {
			if ((value.dash !== undefined && value.dash !== "solid") || value.custDash !== undefined)
				count(this.report.approximated, "dashed line")

			return {
				...(value.w === undefined ? {} : { w: value.w }),
				...(fill === undefined ? {} : { fill }),
				...(value.cap === undefined ? {} : { cap: value.cap }),
				...(value.join === undefined ? {} : { join: value.join })
			}
		}

		return {
			...(value.w === undefined ? {} : { w: value.w }),
			...(fill === undefined ? {} : { fill }),
			...(value.cap === undefined ? {} : { cap: value.cap }),
			...(value.dash === undefined ? {} : { dash: value.dash }),
			...(value.custDash === undefined ? {} : { custDash: value.custDash }),
			...(value.head === undefined || value.head.type === "none" ? {} : { head: value.head }),
			...(value.tail === undefined || value.tail.type === "none" ? {} : { tail: value.tail }),
			...(value.join === undefined ? {} : { join: value.join })
		}
	}

	// A shape's effects as ODF holds them (§20.299 draw:shadow): the first outer shadow, its colour as sRGB, at the shape's
	// size, unskewed, its direction the page's; undefined for none. What is left out or changed is counted.
	effects(value: EffectList | undefined, colors: ColorContext, rotation: number): EffectList | undefined {
		let shadow: EffectList["effects"][number] | undefined

		for (const effect of value?.effects ?? []) {
			const color = effect.kind === "outerShdw" && shadow === undefined ? srgb(effect.color, colors) : undefined

			if (effect.kind !== "outerShdw" || color === undefined) {
				count(this.report.omitted, `effect ${effect.kind}`)

				continue
			}

			const { sx = 100_000, sy = 100_000, kx = 0, ky = 0, ...plain } = effect

			if (sx !== 100_000 || sy !== 100_000 || kx !== 0 || ky !== 0)
				count(this.report.approximated, "effect of a scaled or skewed shadow")

			shadow = {
				...plain,
				color,
				dir: effect.rotWithShape === false ? effect.dir : effect.dir + rotation,
				algn: "tl",
				rotWithShape: false
			}
		}

		return shadow === undefined ? undefined : { effects: [shadow] }
	}

	// The shapes a group or a laid-out diagram holds: its own, else (a diagram) its source's drawing.
	members(shape: ShapeNode, node: SlideNode): readonly ShapeNode[] | undefined {
		if ((shape.children?.length ?? 0) > 0) return shape.children
		if (shape.kind !== "frame" || shape.frame?.kind !== "smartart") return shape.children

		const drawn = this.services.diagram?.(shape, node)

		return drawn === undefined || drawn.length === 0 ? undefined : drawn
	}

	// A shape with everything it inherits on it, colours and fonts as values. `groups`: its groups' turn on the page.
	shape(shape: ShapeNode, node: SlideNode, groups: Turn): ShapeNode | undefined {
		if (shape.frame?.kind === "table" && shape.kind === "frame") return this.table(shape, shape.frame.table, node)

		// A diagram laid out (its shapes as children, in the frame's own space) is the group of them.
		const members = this.members(shape, node)

		if (shape.kind === "frame" && shape.frame?.kind === "smartart" && shape.xfrm !== undefined && members !== undefined) {
			const { frame: _frame, ...own } = shape

			return this.shape(
				{
					...own,
					kind: "grpSp",
					xfrm: { ...shape.xfrm, chX: 0, chY: 0, chCx: shape.xfrm.cx, chCy: shape.xfrm.cy },
					children: [...members]
				},
				node,
				groups
			)
		}

		// An OLE object or a medium as its preview picture (ODF has no object of their kinds a converter can fill).
		const preview =
			shape.kind === "frame" && shape.frame?.kind === "ole"
				? shape.frame.preview
				: shape.kind === "frame" && shape.frame?.kind === "media"
					? shape.frame.media.poster
					: undefined

		if (preview !== undefined && shape.xfrm !== undefined) {
			count(this.report.approximated, `${shape.frame?.kind ?? "ole"} frame`)

			const { frame: _frame, ...own } = shape

			return this.shape({ ...own, kind: "pic", props: { ...own.props, fill: { kind: "picture", part: preview } } }, node, groups)
		}

		if (shape.frame !== undefined && shape.kind === "frame") {
			count(this.report.omitted, `${shape.frame.kind} frame`)

			return undefined
		}

		if (shape.kind === "ink" || shape.kind === "opaque") {
			count(this.report.omitted, shape.kind)

			return undefined
		}

		const resolved = resolveShape(this.deck, node.ref, shape, this.services.documents)
		const colors = this.colorContext(node)
		const style = this.services.styleProps?.(
			resolved.style === undefined || resolved.style === shape.style ? shape : { ...shape, style: resolved.style },
			node
		)
		const fill = this.fill((this.group("fill", resolved.fill) as FillProps | "none" | undefined) ?? style?.fill, colors, true)
		const ownLine = this.group("ln", resolved.ln) as LineProps | "none" | undefined
		// An a:ln takes what it leaves unset from the style's line.
		const ln = this.line(
			ownLine === undefined || ownLine === "none" || style?.ln === undefined || style.ln === "none"
				? (ownLine ?? style?.ln)
				: { ...style.ln, ...ownLine },
			colors,
			true
		)
		const ownEffects = this.group("effects", resolved.effects) as EffectList | undefined

		if (ownEffects === undefined && resolved.effects !== undefined) count(this.report.omitted, "effect list unread")

		const listed = resolved.effects === undefined ? style?.effects : ownEffects
		// A group has no style to hold effects around its members.
		const effects = shape.kind === "grpSp" ? undefined : this.effects(listed, colors, turned(groups, resolved.xfrm).rot)

		if (shape.kind === "grpSp") for (const effect of listed?.effects ?? []) count(this.report.omitted, `effect ${effect.kind}`)

		const read = this.group("geometry", resolved.geometry, resolved.xfrm) as Geometry | undefined

		// An outline the source has that does not read is a loss, named (written as a rectangle).
		if (read === undefined && resolved.geometry !== undefined) count(this.report.approximated, "outline unread")

		const geometry = this.geometry(read, shape)
		const text =
			shape.text === undefined ? undefined : this.text(resolved, shape.text, colors, node, formulaEquation(shape) !== undefined)
		// A shape outlined as a line is a line (draw:line).
		const line = geometry?.kind === "preset" && geometry.preset === "line"
		// A placeholder is written as a plain shape: one fitting its text only through its layout or master (a:spAutoFit
		// inherited) keeps the box PowerPoint stored for it, as LibreOffice's own conversion keeps the presentation
		// object's, rather than growing to LibreOffice's own measure of its text.
		const ownFit = shape.props?.bodyPr?.autofit ?? shape.text?.bodyPr.autofit
		const body =
			shape.ph !== undefined && resolved.bodyPr.autofit === "shape" && ownFit !== "shape"
				? { ...resolved.bodyPr, autofit: "none" as const }
				: resolved.bodyPr
		const vertical = body.vertical === "horz" || body.vertical === "vert" || body.vertical === "vert270" ? body.vertical : "vert"

		if (vertical !== body.vertical) count(this.report.approximated, `vertical ${body.vertical}`)

		// ODF names no text overflow clip or ellipsis: the text runs past its box.
		if (body.verticalOverflow === "clip" || body.verticalOverflow === "ellipsis")
			count(this.report.omitted, `text overflow ${body.verticalOverflow}`)
		if (body.horizontalOverflow === "clip") count(this.report.omitted, "text overflow clip at the sides")

		// A shape no level places (a placeholder its layout lacks) stands at the slide's corner with no size, as
		// LibreOffice and PowerPoint place it: kept with its text, never dropped.
		const xfrm =
			resolved.xfrm ?? (shape.kind === "grpSp" ? undefined : { x: 0, y: 0, cx: 0, cy: 0, rot: 0, flipH: false, flipV: false })

		if (resolved.xfrm === undefined && xfrm !== undefined) count(this.report.approximated, "shape without a box")

		const out: ShapeNode = {
			id: shape.id,
			name: shape.name,
			hidden: shape.hidden,
			kind: line && shape.kind === "sp" ? "cxnSp" : shape.kind,
			...(shape.alt === undefined ? {} : { alt: shape.alt }),
			...(xfrm === undefined ? {} : { xfrm }),
			props: {
				...(geometry === undefined ? {} : { geometry }),
				fill: fill ?? "none",
				ln: ln ?? "none",
				...(effects === undefined ? {} : { effects }),
				bodyPr: { ...body, vertical }
			},
			...(text === undefined ? {} : { text }),
			...(shape.kind === "cxnSp" && shape.connection !== undefined ? { connection: shape.connection } : {}),
			...writableActions(shape, this.report)
		}

		if (shape.kind === "pic") {
			// A medium is shown as its poster (the picture PowerPoint shows before it plays).
			if (shape.media !== undefined) {
				count(this.report.approximated, "media frame")

				// ODF has no trim, fade or bookmarks of a medium.
				for (const what of mediaTimingLosses(shape.media.timing)) count(this.report.omitted, what)
			}

			const picture =
				shape.props?.fill ??
				this.services.pictureFill?.(shape) ??
				(this.group("fill", resolved.fill) as FillProps | "none" | undefined)

			out.props = { ...out.props, fill: picture !== undefined && picture !== "none" && picture.kind === "picture" ? picture : "none" }
		}

		return out
	}

	// A table with its cells resolved: the style's look and each cell's own properties as sRGB, its text with every
	// property its chain gives.
	private table(shape: ShapeNode, table: TableModel, node: SlideNode): ShapeNode | undefined {
		const resolved = resolveShape(this.deck, node.ref, shape, this.services.documents)
		const colors = this.colorContext(node)
		const xfrm = resolved.xfrm

		if (xfrm === undefined) {
			count(this.report.omitted, "table frame without a box")

			return undefined
		}

		const look = mediumStyle2(table.styleId)

		if (table.styleId !== undefined && look === undefined) count(this.report.approximated, "table style")

		const solid = (slot: string, mods?: { name: string; value: number }[]): FillProps | undefined => {
			const color = srgb({ kind: "scheme", slot: slot as "accent1", ...(mods === undefined ? {} : { mods }) }, colors)

			return color === undefined ? undefined : { kind: "solid", color }
		}
		const firstBand = table.flags.firstRow ? 1 : 0
		const lastBand = table.flags.lastRow ? table.rows.length - 2 : table.rows.length - 1
		const rows = table.rows.map((row, r) => ({
			h: row.h,
			cells: row.cells.map((cell, c): TableCell => {
				const header = (table.flags.firstRow && r === 0) || (table.flags.lastRow && r === table.rows.length - 1)
				const strong = header || (table.flags.firstCol && c === 0) || (table.flags.lastCol && c === row.cells.length - 1)
				let props: TableCellProps = {}
				let text = this.text(resolved, cell.text, colors, node)

				if (look !== undefined) {
					const banded = table.flags.bandRow && !header && r >= firstBand && r <= lastBand && (r - firstBand) % 2 === 0
					const fill = strong ? solid(look) : solid(look, [{ name: "tint", value: banded ? 40_000 : 20_000 }])
					const white = solid("lt1")
					const edge: LineProps | undefined = white === undefined ? undefined : { w: 12_700, fill: white }

					props = {
						...(fill === undefined ? {} : { fill }),
						...(edge === undefined ? {} : { borders: { l: edge, r: edge, t: edge, b: edge } })
					}

					if (strong) text = strongText(text, white, cell.text)
				}

				const own = cell.props
				const ownFill = own?.fill === undefined ? undefined : opaqueCellFill(this.fill(own.fill, colors), this.report)
				const borders: Record<string, LineProps | "none"> = { ...props.borders }

				for (const [side, line] of Object.entries(own?.borders ?? {})) {
					// A cell border has no line ends (§21.1.3.5 a:lnL… take them, nothing draws them).
					const { head: _head, tail: _tail, ...edge } = line === "none" ? { head: undefined, tail: undefined } : line
					const flat = this.line(line === "none" ? "none" : edge, colors)

					if (flat !== undefined) borders[side] = flat
				}

				const { fill: _ownFill, borders: _ownBorders, ...rest } = own ?? {}

				props = {
					...props,
					...rest,
					...(ownFill === undefined ? {} : { fill: ownFill }),
					...(Object.keys(borders).length === 0 ? {} : { borders })
				}

				return {
					text,
					...(cell.gridSpan === undefined ? {} : { gridSpan: cell.gridSpan }),
					...(cell.rowSpan === undefined ? {} : { rowSpan: cell.rowSpan }),
					...(cell.hMerge === undefined ? {} : { hMerge: cell.hMerge }),
					...(cell.vMerge === undefined ? {} : { vMerge: cell.vMerge }),
					...(Object.keys(props).length === 0 ? {} : { props })
				}
			})
		}))

		return {
			id: shape.id,
			name: shape.name,
			hidden: shape.hidden,
			kind: "frame",
			xfrm,
			...(shape.alt === undefined ? {} : { alt: shape.alt }),
			frame: { kind: "table", table: { grid: [...table.grid], rows, flags: { ...table.flags } } }
		}
	}

	private geometry(geometry: Geometry | undefined, shape: ShapeNode): Geometry | undefined {
		if (geometry === undefined) return shape.kind === "sp" ? { kind: "preset", preset: "rect", guides: [] } : undefined
		if (geometry.kind === "preset" && (geometry.preset === "rect" || geometry.preset === "line")) return { ...geometry, guides: [] }

		// A picture's frame is a rectangle whatever outline cuts it.
		const outlined = shape.kind !== "cxnSp" && shape.kind !== "pic"

		if (outlined && geometry.kind === "preset" && odfWritesPreset(geometry.preset, geometry.guides)) return geometry
		if (outlined && geometry.kind === "custom" && geometry.paths.length > 0) return geometry
		// A connector's outline is its route (draw:connector's svg:d).
		if (
			shape.kind === "cxnSp" &&
			(geometry.kind === "preset" ? presetProgram(geometry.preset) !== undefined : geometry.paths.length > 0)
		)
			return geometry

		count(this.report.approximated, `outline ${geometry.kind === "preset" ? geometry.preset : "custom"}`)

		return shape.kind === "cxnSp" ? { kind: "preset", preset: "line", guides: [] } : { kind: "preset", preset: "rect", guides: [] }
	}

	// A body with every paragraph and run property its chain gives written on it. `formula`: the body is a formula
	// object's (its equation kept).
	private text(resolved: ResolvedShape, body: TextBody, colors: ColorContext, node: SlideNode, formula = false): TextBody {
		const theme = this.services.theme(node)
		const font = styleFont(resolved)
		const paragraphs: Paragraph[] = body.paragraphs.map(paragraph => {
			const level = resolveParagraph(resolved, paragraph)
			// Line-breaking rules and the baseline alignment of mixed sizes have no ODF property: ODF's own apply.
			const { defRPr: _defRPr, fontAlgn, eaLnBrk, latinLnBrk, hangingPunct, ...pPr } = level.pPr

			if (fontAlgn !== undefined || eaLnBrk !== undefined || latinLnBrk !== undefined || hangingPunct !== undefined)
				count(this.report.approximated, "line-breaking rules")
			const run = (rPr: RunProps | undefined): RunProps => this.run(resolveRun(level, rPr), colors, theme, font)
			const bullet = pPr.bullet ?? { kind: "none" as const }
			const runs: Run[] = paragraph.runs.flatMap(item => {
				if (item.kind === "opaque") {
					count(this.report.approximated, "run kept as its source")

					return [{ kind: "r", text: item.text, rPr: run(undefined) } as const]
				}

				// Impress holds formulas as objects of their own, not in a paragraph's text.
				if (item.kind === "math" && !formula) {
					count(this.report.approximated, "run kept as its characters: an equation")

					return [{ kind: "r", text: item.text, rPr: run(item.rPr) } as const]
				}

				return [{ ...item, rPr: run(item.rPr) }]
			})
			// Spacing in percent of a line (§21.1.2.2.11: of the line's largest size, a line being 1.2 × the size) has no ODF
			// form: written in points at this paragraph's largest size.
			const largest = Math.max(
				0,
				...runs.map(item => (item.kind === "opaque" ? 0 : (item.rPr.sz ?? 0))),
				resolveRun(level, paragraph.endRPr).sz ?? 0
			)
			const size = largest > 0 ? largest : 1800
			const points = (spacing: typeof pPr.spcBef): typeof pPr.spcBef => {
				if (spacing === undefined || !("pct" in spacing)) return spacing

				count(this.report.approximated, "spacing in percent of a line")

				return { pts: Math.round((spacing.pct / 100_000) * size * 1.2) }
			}
			const spcBef = points(pPr.spcBef)
			const spcAft = points(pPr.spcAft)
			const buClr = pPr.buClr === undefined || pPr.buClr === "text" ? pPr.buClr : srgb(pPr.buClr, colors)
			// A number takes the text's font in ODF; a size in points is written as the share of the paragraph's size.
			const buFont =
				bullet.kind !== "char" || pPr.buFont === undefined || pPr.buFont === "text"
					? undefined
					: { typeface: themeTypeface(theme, pPr.buFont.typeface) ?? pPr.buFont.typeface }
			const buSz =
				pPr.buSz !== undefined && pPr.buSz !== "text" && "pts" in pPr.buSz
					? { pct: Math.round((pPr.buSz.pts / size) * 100_000) }
					: pPr.buSz

			if (buSz !== pPr.buSz) count(this.report.approximated, "bullet size in points")

			const { buFont: _buFont, buSz: _buSz, ...rest } = pPr
			// A paragraph without a bullet inside a list is a list header, to whose margin LibreOffice adds its level's: one
			// with an indent of its own stands outside the list, its margins on it, as LibreOffice 7.5 writes it (measured: a
			// buNone level-2 paragraph is a text:p with fo:text-indent).
			const headed = bullet.kind === "none" && level.level > 0 && (rest.indent ?? 0) !== 0

			if (headed) count(this.report.approximated, "outline level of a paragraph without a bullet")

			return {
				pPr: {
					...rest,
					// A DrawingML line is a share of the font size (§21.1.2.2.5), never of the face's own ascent and descent;
					// ODF's default is the face's (§20.338 style:font-independent-line-spacing).
					fontIndependentLineSpacing: rest.fontIndependentLineSpacing ?? true,
					...(buSz === undefined ? {} : { buSz }),
					...(spcBef === undefined ? {} : { spcBef }),
					...(spcAft === undefined ? {} : { spcAft }),
					lvl: headed ? 0 : level.level,
					bullet: this.bullet(bullet),
					...(buClr === undefined ? {} : { buClr }),
					...(buFont === undefined ? {} : { buFont })
				},
				runs,
				endRPr: run(paragraph.endRPr)
			}
		})

		const bodyPr = resolved.bodyPr

		return {
			bodyPr: {
				...bodyPr,
				vertical:
					bodyPr.vertical === "horz" || bodyPr.vertical === "vert" || bodyPr.vertical === "vert270" ? bodyPr.vertical : "vert"
			},
			paragraphs
		}
	}

	// The picture bullets a shape's paragraphs show (their chain gives them), to copy into Pictures/ before it is
	// written.
	bulletPictures(shape: ShapeNode, node: SlideNode): string[] {
		const out: string[] = []
		const walk = (each: ShapeNode): void => {
			if (each.text !== undefined) {
				const resolved = resolveShape(this.deck, node.ref, each, this.services.documents)

				for (const paragraph of each.text.paragraphs) {
					const bullet = resolveParagraph(resolved, paragraph).pPr.bullet

					if (bullet?.kind === "blip" && !this.pictures.has(bullet.part)) out.push(bullet.part)
				}
			}

			for (const child of each.children ?? []) walk(child)
		}

		walk(shape)

		return out
	}

	// A bullet ODF can label: a picture bullet as its picture in Pictures/ (§16.33 text:list-level-style-image), a
	// numbering ODF has no format for as Arabic numbers.
	private bullet(bullet: NonNullable<Paragraph["pPr"]["bullet"]>): NonNullable<Paragraph["pPr"]["bullet"]> {
		if (bullet.kind === "blip") {
			const path = this.pictures.get(bullet.part)

			if (path !== undefined) return { kind: "blip", part: `/${path}` }

			count(this.report.approximated, "picture bullet")

			return { kind: "none" }
		}

		// ODF's bullet is one character (§19.778 text:bullet-char): a longer a:buChar (SmartArt drawings write "••") is
		// written as its first.
		const first = bullet.kind === "char" ? [...bullet.char][0] : undefined

		if (bullet.kind === "char" && first !== undefined && first !== bullet.char) {
			count(this.report.approximated, "bullet of more than one character")

			return { ...bullet, char: first }
		}

		if (bullet.kind === "autoNum") {
			const alias = NUMBERING_ALIASES.get(bullet.scheme)
			const near = NEAR_NUMBERINGS.get(bullet.scheme)

			if (alias !== undefined) return { ...bullet, scheme: alias }

			if (near !== undefined) {
				count(this.report.approximated, `numbering ${bullet.scheme}`)

				return { ...bullet, scheme: near }
			}

			// A numbering ODF has no format for (LibreOffice 7.5 reads none for it) is written as Arabic numbers.
			if (!ODF_NUMBERINGS.has(bullet.scheme)) {
				count(this.report.approximated, `numbering ${bullet.scheme}`)

				return { ...bullet, scheme: "arabicPeriod" }
			}
		}

		return bullet
	}

	private run(
		rPr: RunProps,
		colors: ColorContext,
		theme: PresentationTheme | undefined,
		font: { typeface: string } | undefined
	): RunProps {
		const out: Record<string, unknown> = {}
		const latin = rPr.latin ?? font

		for (const key of ["sz", "b", "i", "u", "strike", "baseline", "cap", "spc"] as const)
			if (rPr[key] !== undefined) out[key] = rPr[key]

		// A language tag as ODF holds one: its language and region (a script or variant is left out).
		const lang = rPr.lang === undefined ? undefined : /^([A-Za-z]{1,8})(?:-(?:[A-Za-z]{4}-)?([A-Za-z]{2}|\d{3}))?/u.exec(rPr.lang)

		if (lang?.[1] !== undefined) out["lang"] = lang[2] === undefined ? lang[1] : `${lang[1]}-${lang[2]}`

		if (latin !== undefined) out["latin"] = { typeface: themeTypeface(theme, latin.typeface) ?? "Arial" }
		if (rPr.ea !== undefined) out["ea"] = { typeface: themeTypeface(theme, rPr.ea.typeface) ?? "Arial" }
		if (rPr.cs !== undefined) out["cs"] = { typeface: themeTypeface(theme, rPr.cs.typeface) ?? "Arial" }

		const fill = rPr.fill === undefined || rPr.fill === "none" ? undefined : this.fill(rPr.fill, colors)

		if (fill !== undefined && fill !== "none" && fill.kind === "solid") {
			const color = fill.color.kind === "srgb" ? { kind: "srgb" as const, rgb: fill.color.rgb } : fill.color

			out["fill"] = { kind: "solid", color }
		}

		if (rPr.highlight !== undefined) {
			const color = srgb(rPr.highlight, colors)

			if (color !== undefined) out["highlight"] = color
		}

		// A text link: kept as its link, a refused one as its raw link (inert, as the ODP writer keeps one); one ODF has no
		// link for (the last slide viewed, the end of the show, a custom show, a medium) is left off and counted.
		const link = rPr.hlinkClick

		if (link !== undefined) {
			if (odpTextLink(link)) out["hlinkClick"] = link
			else count(this.report.omitted, `action ${link.kind}`)
		}

		// ODF has no mouse-over action on text.
		if (rPr.hlinkMouseOver !== undefined) count(this.report.omitted, "action hover")

		return out as RunProps
	}
}

// Whether ODF holds a text link (emit/text.ts hrefOf): a link, a page, a relative jump, a refused link's raw text.
function odpTextLink(action: Action): boolean {
	return (
		action.kind === "url" ||
		action.kind === "slide" ||
		action.kind === "refused" ||
		(action.kind === "internal" && action.jump !== "end" && action.jump !== "lastViewed")
	)
}

// The accent slot of a table style of PowerPoint's built-in Medium Style 2 family (render/tableStyles.ts), from its
// whole-table fill; undefined for any other style.
function mediumStyle2(id: string | undefined): string | undefined {
	const style = id === undefined || builtinTableStyleFamily(id) !== "Medium Style 2" ? undefined : builtinTableStyle(id)

	if (style === undefined) return undefined

	const r = style.reader
	const fill = r.child(r.child(r.child(r.child(style.node, D.A, "wholeTbl"), D.A, "tcStyle"), D.A, "fill"), D.A, "solidFill")

	return r.attr(r.child(fill, D.A, "schemeClr"), "val")
}

// A strong cell's text (a header row, a first column): bold in the style's text colour where the source's runs say
// neither (the style's text properties come before the master's, which the resolved runs carry).
function strongText(body: TextBody, color: FillProps | undefined, source: TextBody): TextBody {
	const strong = (rPr: RunProps, own: RunProps | undefined): RunProps => ({
		...rPr,
		...(own?.b === undefined ? { b: true } : {}),
		...(own?.fill === undefined && color !== undefined ? { fill: color } : {})
	})

	return {
		...body,
		paragraphs: body.paragraphs.map((paragraph, p) => {
			const from = source.paragraphs[p]

			return {
				...paragraph,
				runs: paragraph.runs.map((run, k) => {
					const own = from?.runs[k]

					return run.kind === "opaque"
						? run
						: { ...run, rPr: strong(run.rPr, own === undefined || own.kind === "opaque" ? undefined : own.rPr) }
				}),
				endRPr: strong(paragraph.endRPr ?? {}, from?.endRPr)
			}
		})
	}
}

function clrMapOf(deck: Deck, node: SlideNode): ColorContext["clrMap"] {
	let at: SlideNode | undefined = node

	for (let guard = 0; at !== undefined && guard < 4; guard++) {
		if (at.clrMap !== undefined) return at.clrMap

		at = at.parent === undefined ? undefined : deck.nodes.get(at.parent)
	}

	return DEFAULT_CLR_MAP
}

const DEFAULT_CLR_MAP: ColorContext["clrMap"] = {
	bg1: "lt1",
	tx1: "dk1",
	bg2: "lt2",
	tx2: "dk2",
	accent1: "accent1",
	accent2: "accent2",
	accent3: "accent3",
	accent4: "accent4",
	accent5: "accent5",
	accent6: "accent6",
	hlink: "hlink",
	folHlink: "folHlink"
} as ColorContext["clrMap"]

const MEDIA_TYPES: Readonly<Record<string, string>> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	emf: "image/x-emf",
	wmf: "image/x-wmf",
	tif: "image/tiff",
	tiff: "image/tiff"
}

// The whole package from the model: every slide, layout, master and notes node must be parsed first.
export async function freshOdp(deck: Deck, services: FreshOdpServices): Promise<FreshOdp | Refused> {
	const report: FreshReport = { approximated: {}, omitted: {} }
	const flattener = new Flattener(deck, services, report)
	const sheet = new OdfStyleSheet(undefined, undefined)
	const context = new OdpContext(sheet, DEFAULT_PRESENTATION_BUDGETS, new DeckTally(DEFAULT_PRESENTATION_BUDGETS), new Map(), {
		mediaType: () => undefined,
		has: () => false,
		templates: new Map()
	})
	const names = pageNames(deck, ref => deck.nodes.get(ref)?.name)
	const env = (): OdpWriteEnv => ({
		context,
		stylesFragment: undefined,
		fragmentOf: () => undefined,
		sourceFragment: () => undefined,
		textScale: () => 1,
		pageName: ref => names.get(ref),
		inFile: () => false,
		dispatch: emitOdp,
		familyOf: emitFamilyOf
	})
	const contentStyles = new OdpStyles(env(), "content", new Set())
	const stylesStyles = new OdpStyles(env(), "styles", new Set(["PM1"]))
	const pictures = new Map<string, string>()
	const extra: PartChange[] = []
	// Chart objects written, by directory.
	const objects: string[] = []
	// Formula objects written, by directory (named after the charts' in one sequence).
	const formulas: string[] = []
	const objectPath = (): string => `Object ${String(objects.length + formulas.length + 1)}`
	const masterPages = new Map<string, string>()
	const masterMarkup: string[] = []

	// A picture's part copied once into Pictures/.
	const picture = async (part: string): Promise<string | undefined> => {
		const held = pictures.get(part)

		if (held !== undefined) return held

		const read = await services.picture(part)

		if (read === undefined) return undefined

		const extension = /\.([A-Za-z0-9]+)$/u.exec(part)?.[1]?.toLowerCase() ?? "bin"
		const path = `Pictures/${String(pictures.size + 1)}.${extension}`

		pictures.set(part, path)
		extra.push({ name: path, bytes: read.bytes, compress: !/^(png|jpe?g|gif)$/u.test(extension) })

		return path
	}

	// The own size of a picture written, read once from its header.
	const pictureSizes = new Map<string, PictureSize | undefined>()
	const sizeOf = (path: string): PictureSize | undefined => {
		if (!pictureSizes.has(path)) {
			const bytes = extra.find(part => part.name === path)?.bytes
			const size = bytes instanceof Uint8Array && bytes.length <= MAX_SIZED_PICTURE_BYTES ? pictureSize(bytes) : undefined

			pictureSizes.set(path, size !== undefined && size.width > 0 && size.height > 0 ? size : undefined)
		}

		return pictureSizes.get(path)
	}

	// Gradients, patterns, picture fills, dashes and line ends: drawing resources of styles.xml's office:styles.
	const resources = new DrawResources(
		part => pictures.get(part),
		(path, bytes) => extra.push({ name: path, bytes, compress: false }),
		what => count(report.approximated, what)
	)

	contentStyles.resources = resources
	stylesStyles.resources = resources

	// A page's background as ODF holds it: its own fill, or the theme's style matrix entry its p:bgRef names.
	const backgroundFill = (
		background: NonNullable<ReturnType<typeof resolveBackground>>,
		slide: SlideNode
	): FillProps | "none" | undefined => {
		const colors = { theme: services.theme(slide), clrMap: background.clrMap }
		const own = background.background
		const fill = own.kind === "fill" ? own.fill : services.backgroundFill?.(own.idx, own.color, background.node)
		const flat = fill === undefined ? undefined : flattener.fill(fill, colors, true)

		if (flat === undefined) count(report.approximated, "background")

		return flat
	}

	// A fill's picture copied before the fill is written (the writer is synchronous).
	const fillPicture = async (fill: FillProps | "none" | undefined): Promise<void> => {
		if (
			fill !== undefined &&
			fill !== "none" &&
			fill.kind === "picture" &&
			fill.part !== undefined &&
			(await picture(fill.part)) === undefined
		)
			count(report.omitted, "picture fill")
	}

	// The shapes each page's timing animates and its connectors are glued to (walked once a page).
	const targets = new Map<SlideNode, ReadonlySet<number>>()
	const targetsOf = (owner: SlideNode): ReadonlySet<number> => {
		let held = targets.get(owner)

		if (held === undefined) {
			held = odpNamedShapes(owner)
			targets.set(owner, held)
		}

		return held
	}

	// The ids the paragraphs a page's by-paragraph effects target are given (the timing names them alike).
	const paragraphIdsOf = (owner: SlideNode): ReadonlyMap<string, string> => {
		const out = new Map<string, string>()

		for (const { shape: id, paragraph } of odpParagraphTargets(owner.timing)) {
			const shape = shapeById(owner.shapes, id)

			if (shape !== undefined) out.set(odpParagraphKey(id, paragraph), odpParagraphId(shape, paragraph, undefined, idPrefix(owner)))
		}

		return out
	}

	// Each page's new ids start apart (xml:id is unique in the document; model ids only on their slide).
	const prefixes = new Map<SlideNode, string>()
	const idPrefix = (owner: SlideNode): string => {
		let prefix = prefixes.get(owner)

		if (prefix === undefined) {
			prefix = `p${String(prefixes.size + 1)}-`
			prefixes.set(owner, prefix)
		}

		return prefix
	}

	// What a new element shares (newElementCommon), named by its target id when the page's timing animates it, as the
	// shape writer names shapes. A click action that cannot be written (a jump to a page not written) is left off and
	// counted.
	const commonOf = (
		shape: ShapeNode,
		styles: OdpStyles,
		owner: SlideNode
	): { readonly attributes: string; readonly alt: string; readonly listeners: string } => {
		const common = newElementCommon(
			shape,
			styles,
			targetsOf(owner).has(shape.id) ? odpTargetId(shape, undefined, idPrefix(owner)) : undefined
		)

		if (!isRefused(common.listeners)) return { ...common, listeners: common.listeners }

		count(report.omitted, `action (${common.listeners.detail ?? common.listeners.reason})`)

		return { ...common, listeners: "" }
	}

	// A chart frame as draw:frame holding draw:object (ODF 1.3 Part 3 §10.4.6), its object a chart document of its own
	// ("Object N/", Part 2 §4.3 manifest type application/vnd.oasis.opendocument.chart); undefined when the source
	// has no object for it (the frame then left out and named).
	const chartMarkup = (shape: ShapeNode, node: SlideNode, owner: SlideNode, styles: OdpStyles, m: Affine): string | undefined => {
		const xfrm = resolveShape(deck, node.ref, shape, services.documents).xfrm
		const object = xfrm === undefined ? undefined : services.chart?.({ ...shape, xfrm }, node)

		if (object === undefined || xfrm === undefined) return undefined
		if (object.lost) count(report.approximated, "chart")

		const path = objectPath()

		objects.push(path)
		extra.push({ name: `${path}/content.xml`, bytes: object.content })

		const { actions: _actions, ...rest } = shape
		const common = commonOf({ ...rest, ...writableActions(shape, report) }, styles, owner)

		return `<draw:frame${common.attributes}${boxMarkup(placed(xfrm, m))}><draw:object xlink:href="./${escapeAttribute(path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>${common.listeners}${common.alt}</draw:frame>`
	}

	// A text box of one equation alone as a draw:frame showing a formula object of its own (ODF 1.3 Part 3 §16,
	// "Object N/" of type application/vnd.oasis.opendocument.formula); undefined when the equation has no math.
	const formulaMarkup = (shape: ShapeNode, flat: ShapeNode, owner: SlideNode, styles: OdpStyles, m: Affine): string | undefined => {
		if (formulaEquation(shape) === undefined || flat.xfrm === undefined) return undefined

		const box = placed(flat.xfrm, m)

		// A formula frame holds no flip: a flipped equation is written in its text box.
		if (box.flipH || box.flipV) return undefined

		// The equation as flattened: its run properties resolved.
		const equation = loneEquation(flat.text)
		const mathml = equation === undefined ? undefined : formulaMathml(equation)

		if (mathml === undefined) return undefined

		const path = objectPath()

		formulas.push(path)
		extra.push({ name: `${path}/content.xml`, bytes: encodeUtf8(formulaContent(mathml)) })

		const common = commonOf(flat, styles, owner)
		let style = ""

		if (flat.alt?.decorative === true) {
			const changes = styleChanges()

			setDecorative(changes, flat)
			style = ` draw:style-name="${escapeAttribute(styles.derived("graphic", undefined, changes))}"`
		}

		return `<draw:frame${common.attributes}${style}${boxMarkup(box)}>${objectXml(path)}${common.listeners}${common.alt}</draw:frame>`
	}

	// A picture frame's look: its crop and adjustments, its border and its shadow (both as the flattener leaves them, all
	// of which the style holds). What ODF cannot hold of the picture is counted and the rest kept.
	const pictureLook = (changes: StyleChanges, fill: PictureFill, path: string, props: ShapeNode["props"]): void => {
		const { crop, stretch, adjust } = fill
		const ln = props?.ln

		fillChanges(changes, "none")

		if (ln === undefined || ln === "none") lineChanges(changes, "none", undefined)
		else {
			const { dash: _dash, custDash: _custDash, head: _head, tail: _tail, ...plain } = ln

			lineChanges(changes, plain, undefined)
			resourceLineChanges(changes, ln, resources)
		}

		if (props?.effects !== undefined) effectChanges(changes, props.effects)

		// A picture inset in its frame has no form: it fills the frame.
		let unheld = stretch !== undefined && (stretch.l !== 0 || stretch.t !== 0 || stretch.r !== 0 || stretch.b !== 0)

		if (crop !== undefined && (crop.l !== 0 || crop.t !== 0 || crop.r !== 0 || crop.b !== 0)) {
			const size = sizeOf(path)
			// fo:clip has no form for a side past the picture's edge (the picture shrunk inside its frame).
			const inside = { l: Math.max(0, crop.l), t: Math.max(0, crop.t), r: Math.max(0, crop.r), b: Math.max(0, crop.b) }

			if (size !== undefined) pictureCropChanges(changes, inside, size)
			if (size === undefined || crop.l < 0 || crop.t < 0 || crop.r < 0 || crop.b < 0) unheld = true
		}

		if (unheld) count(report.approximated, "cropped picture fill")

		if (adjust !== undefined) {
			const failed = pictureAdjustChanges(changes, adjust)

			// ODF has no duotone, and one threshold of a bi-level picture.
			if (failed !== undefined || (adjust.biLevel !== undefined && adjust.biLevel !== 50_000))
				count(report.approximated, "recoloured picture fill")
		}
	}

	// Shapes as markup, flattened; pictures written here (their family is not built for new elements).
	// `placeholder`: the shape is written as its presentation object (the notes page's notes), not as a plain shape.
	const shapesMarkup = async (
		shapes: readonly { readonly shape: ShapeNode; readonly node: SlideNode; readonly placeholder?: boolean }[],
		styles: OdpStyles,
		owner: SlideNode,
		m: Affine = IDENTITY,
		groups: Turn = UNTURNED
	): Promise<string | Refused> => {
		const emit: OdpEmitContext = {
			deck,
			document: undefined,
			editor: undefined,
			styles,
			paragraphIds: paragraphIdsOf(owner),
			approximated: what => count(report.approximated, what),
			outline: shape => flattener.outline(shape, owner)
		}
		const writer = new OdpShapeWriter(emit, undefined, owner, () => undefined, idPrefix(owner))
		let out = ""

		for (const { shape, node, placeholder } of shapes) {
			// Picture bullets are copied before the text that shows them is written.
			for (const part of flattener.bulletPictures(shape, node)) {
				const path = await picture(part)

				if (path !== undefined) flattener.pictures.set(part, path)
			}

			if (shape.kind === "frame" && shape.frame?.kind === "chart" && services.chart !== undefined) {
				const chart = chartMarkup(shape, node, owner, styles, m)

				if (chart !== undefined) {
					out += chart

					continue
				}
			}

			const flattened = flattener.shape(shape, node, groups)

			if (flattened === undefined) continue

			const formula = formulaMarkup(shape, flattened, owner, styles, m)

			if (formula !== undefined) {
				out += formula

				continue
			}

			const flat = formulaEquation(shape) === undefined ? flattened : equationCharacters(flattened, report)

			if (flat.kind !== "pic") await fillPicture(flat.props?.fill)

			if (flat.kind === "pic") {
				const fill = flat.props?.fill
				const shown = fill !== undefined && fill !== "none" && fill.kind === "picture" ? fill : undefined
				const path = shown?.part === undefined ? undefined : await picture(shown.part)

				if (shown === undefined || path === undefined || flat.xfrm === undefined) {
					count(report.omitted, "picture")

					continue
				}

				const box = canonicalBox(flat, placed(flat.xfrm, m))
				const changes = styleChanges()

				pictureLook(changes, shown, path, flat.props)

				const mirror = pictureMirror(box)

				if (mirror !== undefined) setProperty(changes, "graphic", "style:mirror", mirror)

				setDecorative(changes, flat)

				const style = styles.derived("graphic", undefined, changes)
				const common = commonOf(flat, styles, owner)

				out += `<draw:frame${common.attributes} draw:style-name="${escapeAttribute(style)}"${boxMarkup(box)}><draw:image xlink:href="${escapeAttribute(path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>${common.listeners}${common.alt}</draw:frame>`

				continue
			}

			if (flat.kind === "grpSp") {
				const mapping = groupMapping(m, flat.xfrm)

				if (isRefused(mapping)) {
					count(report.omitted, "mirrored group")

					continue
				}

				flattener.groupFills.push(flat.props?.fill)

				const inner = await shapesMarkup(
					(flattener.members(shape, node) ?? []).map(child => ({ shape: child, node })),
					styles,
					owner,
					mapping,
					turned(groups, flat.xfrm)
				)

				flattener.groupFills.pop()

				if (isRefused(inner)) return inner

				const common = commonOf(flat, styles, owner)

				out += `<draw:g${common.attributes}>${common.alt}${common.listeners}${inner}</draw:g>`

				continue
			}

			// A presentation object its class cannot hold (an outline other than a rectangle) is written as a plain shape.
			const object =
				placeholder === true && flat.kind === "sp" && shape.ph !== undefined
					? writer.element({ ...flat, ph: shape.ph }, m)
					: undefined

			if (object !== undefined && isRefused(object)) count(report.approximated, "placeholder written as a shape")

			const pieces = object !== undefined && !isRefused(object) ? object : writer.element(flat, m)

			if (isRefused(pieces)) {
				count(report.omitted, `shape (${pieces.detail ?? pieces.reason})`)

				continue
			}

			const markup = markupOf({ kind: "markup", pieces })

			if (isRefused(markup)) return markup

			out += markup
		}

		return out
	}

	// The master page of the slides on a layout: the layout's and master's painted shapes, its background.
	const masterPage = async (slide: SlideNode): Promise<string | Refused> => {
		const layout = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)
		const key = `${String(layout?.ref ?? 0)}\u0000${String(slide.showMasterShapes)}`
		const held = masterPages.get(key)

		if (held !== undefined) return held

		const name = `M${String(masterPages.size + 1)}`
		const levels = inheritedShapes(deck, { ...slide, showMasterShapes: true })
		const shapes = await shapesMarkup(
			levels.map(level => ({ shape: level.shape, node: level.node })),
			stylesStyles,
			layout ?? slide
		)

		if (isRefused(shapes)) return shapes

		const background = resolveBackground(deck, layout ?? slide)
		const changes = styleChanges()

		if (background !== undefined) {
			const fill = backgroundFill(background, slide)

			await fillPicture(fill)
			drawingPageFill(changes, fill, resources)
		}

		const style = changes.attributes.size === 0 ? undefined : stylesStyles.derived("drawing-page", undefined, changes)

		masterPages.set(key, name)
		masterMarkup.push(
			`<style:master-page style:name="${name}" style:page-layout-name="PM1"${style === undefined ? "" : ` draw:style-name="${style}"`}>${shapes}</style:master-page>`
		)

		return name
	}

	let pages = ""
	let pageNumber = 0

	for (const ref of deck.slides) {
		pageNumber++

		const slide = deck.nodes.get(ref)

		if (slide === undefined) return refused("notFound", `slide ${String(ref)} is not parsed`)

		const master = await masterPage(slide)

		if (isRefused(master)) return master

		const written = await shapesMarkup(
			slide.shapes.map(shape => ({ shape, node: slide })),
			contentStyles,
			slide
		)

		if (isRefused(written)) return written

		// A connector glued to a shape the page could not hold is written unglued.
		const { markup: shapes, dropped } = withoutDanglingGlue(written)

		for (let k = dropped; k > 0; k--) count(report.approximated, "connector glued to a shape not written")

		const changes = styleChanges()
		const own = slide.background === undefined ? undefined : resolveBackground(deck, slide)

		if (own !== undefined) {
			const fill = backgroundFill(own, slide)

			await fillPicture(fill)
			drawingPageFill(changes, fill, resources)
		}

		// The slide's transition: its page style's properties, and the par LibreOffice reads its exact duration from.
		odpTransitionStyle(changes, slide.transition)

		const pageId = `${idPrefix(slide)}page`
		const transitionPar = odpTransitionPar(slide.transition, pageId)

		if (slide.transition !== undefined && transitionPar === undefined) count(report.omitted, "transition")
		if (slide.hidden) setProperty(changes, "drawing-page", "presentation:visibility", "hidden")
		if (!slide.showMasterShapes) setProperty(changes, "drawing-page", "presentation:background-objects-visible", "false")

		const style = changes.attributes.size === 0 ? undefined : contentStyles.derived("drawing-page", undefined, changes)
		let notes = ""
		const notesNode = slide.notes === undefined ? undefined : deck.nodes.get(slide.notes)

		// The notes page as ODF holds it (§16.9, as emit/notes.ts writes one): a thumbnail of the slide (class "page") and
		// the notes body as the notes object (class "notes"); a further body placeholder as a plain shape.
		if (notesNode !== undefined) {
			const notesShape = notesBody(notesNode)
			const body = notesNode.shapes.filter(shape => shape.ph?.type === "body")
			const markup = await shapesMarkup(
				body.map(shape => ({ shape, node: notesNode, placeholder: shape === notesShape })),
				contentStyles,
				notesNode
			)

			if (isRefused(markup)) return markup
			if (body.length > 1) count(report.approximated, "notes body placeholder written as a shape")

			const image = notesNode.shapes.find(shape => shape.ph?.type === "sldImg")
			const imageBox = image === undefined ? undefined : resolveShape(deck, notesNode.ref, image, services.documents).xfrm
			const imageAttributes =
				(image === undefined || image.name === "" ? "" : ` draw:name="${escapeAttribute(image.name)}"`) +
				(imageBox === undefined ? "" : boxMarkup(imageBox))
			const thumbnail =
				image === undefined
					? ""
					: `<draw:page-thumbnail${imageAttributes} draw:page-number="${String(pageNumber)}" presentation:class="page"/>`

			if (markup !== "" || thumbnail !== "") notes = `<presentation:notes>${thumbnail}${markup}</presentation:notes>`
		}

		// The slide's timing (after the shapes, before the notes), on the shapes written with the ids it names them by: an
		// effect on a shape the page could not hold goes with it.
		let timing = ""

		if (slide.timing !== undefined) {
			const gone = new Set<number>()

			for (const id of odpTargetIds(slide.timing)) {
				const shape = shapeById(slide.shapes, id)

				if (shape === undefined || !shapes.includes(` xml:id="${escapeAttribute(odpTargetId(shape, undefined, idPrefix(slide)))}"`))
					gone.add(id)
			}

			const kept = withoutShapes(slide.timing, gone)

			if (kept !== slide.timing) count(report.omitted, "animation of a shape not written")

			// ODF has no media bookmarks: each such effect starts on a click of its clip instead (anim/odf.ts).
			for (let k = bookmarkTriggers(kept).length; k > 0; k--)
				count(report.approximated, "animation triggered by a bookmark, started on click instead")
			if (kept !== undefined) {
				const colors = flattener.colorContext(slide)

				timing = odpTimingMarkup(
					{
						fragment: undefined,
						shapes: slide.shapes,
						idPrefix: idPrefix(slide),
						colorHex: color => {
							const resolved = srgb(color, colors)

							if (resolved?.kind === "srgb") return resolved.rgb

							count(report.omitted, "animation colour")

							return undefined
						}
					},
					kept,
					undefined
				)
					.map(piece => (typeof piece === "string" ? piece : piece instanceof Uint8Array ? decodeUtf8(piece) : ""))
					.join("")
			}
		}

		if (transitionPar !== undefined)
			timing = (withTransitionPar(timing === "" ? [] : [timing], undefined, -1, transitionPar) ?? [timingRootWith(transitionPar)])
				.map(piece => (typeof piece === "string" ? piece : piece instanceof Uint8Array ? decodeUtf8(piece) : ""))
				.join("")

		const pageIds = transitionPar === undefined ? "" : ` xml:id="${pageId}" draw:id="${pageId}"`

		const annotations = services.annotations?.(slide) ?? ""

		pages += `<draw:page draw:name="${escapeAttribute(names.get(ref) ?? "")}"${style === undefined ? "" : ` draw:style-name="${style}"`} draw:master-page-name="${master}"${pageIds}>${shapes}${annotations}${timing}${notes}</draw:page>`
	}

	if (deck.slides.length === 0) {
		const master = await masterPage({
			ref: 0 as SlideRef,
			kind: "slide",
			part: "",
			showMasterShapes: true,
			hidden: false,
			shapes: [],
			comments: [],
			revision: 0
		})

		if (isRefused(master)) return master
	}

	const shows = deck.customShows
		.map(
			show =>
				`<presentation:show presentation:name="${escapeAttribute(show.name)}" presentation:pages="${escapeAttribute(
					show.slides
						.map(ref => names.get(ref))
						.filter(name => name !== undefined)
						.join(",")
				)}"/>`
		)
		.join("")
	const nearest = odfShow(deck, deck.show)

	for (const what of nearest.approximated) count(report.approximated, what)
	for (const what of nearest.omitted) count(report.omitted, what)

	const showAttributes = settingsAttributes(deck, nearest.show, names)

	if (isRefused(showAttributes)) return showAttributes

	const attributes = newSettingsAttributes(showAttributes, "presentation")
	const settings = shows === "" && attributes === "" ? "" : `<presentation:settings${attributes}>${shows}</presentation:settings>`
	const content = `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NAMESPACES} office:version="1.3"><office:automatic-styles>${contentStyles.markup([pages])}</office:automatic-styles><office:body><office:presentation>${pages}${settings}</office:presentation></office:body></office:document-content>`
	const pageLayout = `<style:page-layout style:name="PM1"><style:page-layout-properties fo:margin-top="0cm" fo:margin-bottom="0cm" fo:margin-left="0cm" fo:margin-right="0cm" fo:page-width="${cm(deck.size.cx)}" fo:page-height="${cm(deck.size.cy)}" style:print-orientation="${deck.size.cx >= deck.size.cy ? "landscape" : "portrait"}"/></style:page-layout>`
	const styles = `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${NAMESPACES} office:version="1.3"><office:styles>${resources.styles()}<style:default-style style:family="graphic"><style:graphic-properties draw:fill="none" draw:stroke="none" draw:shadow="hidden"/></style:default-style></office:styles><office:automatic-styles>${pageLayout}${stylesStyles.markup(masterMarkup)}</office:automatic-styles><office:master-styles>${masterMarkup.join("")}</office:master-styles></office:document-styles>`
	// PowerPoint adds a paragraph's space after to the next one's space before (ECMA-376 §21.1.2.2.10, .2.19 name no
	// collapsing); LibreOffice's default for a package that does not say so is the larger of the two.
	const settingsPart = `<?xml version="1.0" encoding="UTF-8"?><office:document-settings xmlns:office="${OdfNs.office}" xmlns:config="${OdfNs.config}" xmlns:ooo="${OdfNs.ooo}" office:version="1.3"><office:settings><config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="ParagraphSummation" config:type="boolean">true</config:config-item></config:config-item-set></office:settings></office:document-settings>`
	const mediaType = deck.variant === "otp" || deck.variant === "potx" || deck.variant === "potm" ? TEMPLATE_MEDIA_TYPE : MEDIA_TYPE
	const manifest = writeManifest("1.3", [
		{ fullPath: "/", mediaType, version: "1.3" },
		{ fullPath: "content.xml", mediaType: "text/xml" },
		{ fullPath: "styles.xml", mediaType: "text/xml" },
		{ fullPath: "settings.xml", mediaType: "text/xml" },
		...(services.meta === undefined ? [] : [{ fullPath: "meta.xml", mediaType: "text/xml" }]),
		...objects.map(path => ({ fullPath: `${path}/`, mediaType: "application/vnd.oasis.opendocument.chart" })),
		...formulas.map(path => ({ fullPath: `${path}/`, mediaType: FORMULA_MEDIA_TYPE })),
		...extra.map(part => ({
			fullPath: part.name,
			mediaType: part.name.endsWith(".xml")
				? "text/xml"
				: (MEDIA_TYPES[/\.([a-z0-9]+)$/u.exec(part.name)?.[1] ?? ""] ?? "application/octet-stream")
		}))
	])

	return {
		mediaType,
		report,
		parts: [
			{ name: "content.xml", bytes: encodeUtf8(content) },
			{ name: "styles.xml", bytes: encodeUtf8(styles) },
			{ name: "settings.xml", bytes: encodeUtf8(settingsPart) },
			...(services.meta === undefined ? [] : [{ name: "meta.xml", bytes: encodeUtf8(services.meta) }]),
			...extra,
			{ name: "META-INF/manifest.xml", bytes: manifest }
		]
	}
}

// A drawing page's fill (§20.137 on style:drawing-page-properties), as the shape style writes a fill.
function drawingPageFill(changes: StyleChanges, fill: FillProps | "none" | undefined, resources: DrawResources): void {
	if (fill === undefined) return
	if (fill !== "none" && resourceFillChanges(changes, fill, resources, "drawing-page")) return

	const own = styleChanges()

	if (fillChanges(own, fill) !== undefined) return

	for (const [attribute, value] of own.attributes.get("graphic") ?? []) setProperty(changes, "drawing-page", attribute, value)
}

// The fresh package written to a sink (mimetype first and stored, Part 2 §3.3) once its XML parts are read back: a
// package whose XML parts do not open, or open with another slide count, is refused before anything reaches the sink.
// The read-back needs no picture (it opens the package and counts its pages), so the pictures are never held a
// second time as a zip in memory: the package streams to the sink from the parts.
export async function writeFreshOdp(
	deck: Deck,
	services: FreshOdpServices,
	sink: ByteSink
): Promise<{ readonly report: FreshReport } | Refused> {
	const fresh = await freshOdp(deck, services)

	if (isRefused(fresh)) return fresh

	const memory = memorySink()

	await writeZip(newOdfPlan({ mediaType: fresh.mediaType, parts: fresh.parts.filter(part => part.name.endsWith(".xml")) }), null, memory)

	const back = await openOdp(chunksSource(memory.chunks()))

	if (back.kind === "refused") return refused("proofFailed", `the written package does not open: ${back.detail ?? back.reason}`)
	if (back.deck.slides.length !== deck.slides.length) return refused("proofFailed", "the written package has another slide count")

	await writeZip(newOdfPlan({ mediaType: fresh.mediaType, parts: fresh.parts }), null, sink)

	return { report: fresh.report }
}
