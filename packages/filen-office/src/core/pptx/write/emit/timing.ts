import { isMediaBehavior, type MediaBehavior } from "../../../anim/attributes"
import { bookmarkTargetXml, bookmarkTriggersAsClicks, hasBookmarkTriggers } from "../../../anim/media"
import { heldMarkup, inScope, rootScope } from "../../../anim/prune"
import { DEFAULT_PRESENTATION_BUDGETS } from "../../../presentation/budget"
import { readTiming } from "../../read/timing"
import { CTN_MODELED, ctnAttributes, formatInteger, formatTime } from "../../../anim/pptx"
import type {
	AnimTarget,
	Behavior,
	BehaviorCommon,
	Build,
	CommonTimeNode,
	TimeAnimateValue,
	TimeCondition,
	TimeNode,
	TimingTree
} from "../../../anim/model"
import { colorXml } from "../../../presentation/render/markup"
import { refused, type ColorModel, type Refused, type ShapeNode, type SlideNode, type SlideRef } from "../../../presentation/model"
import { concatBytes } from "../../../xml/bytes"
import { decodeUtf8, encodeUtf8, escapeAttribute, escapeText, parseXml, type XmlDocument } from "../../../xml/index"
import { G, partReader, type PartReader } from "../../read/xml"
import type { EmitPiece, EmitResult, PptxEmitFamily } from "../types"
import {
	Pieces,
	URIS,
	attr,
	endTag,
	mergeChildren,
	readerOf,
	sameModel,
	sourceNode,
	splicing,
	startTag,
	unmodeledAttributes,
	type EmitContext,
	type Slot
} from "./shape"

// The timing family's PresentationML: a slide's p:timing (ECMA-376 Part 1 §19.5) out of its TimingTree. A node the
// model holds as it was read is its source span; an edited node is written again with the attributes and children the
// model does not hold (tmFilter, p:progress, extLst…) copied from its source element, so only what
// changed is rewritten. The result is the whole p:timing element, or no pieces when the slide has no timing any more;
// the splice writer puts it in place of the source element (or at its schema place, after p:transition).

const ELEMENT_MODELED: Readonly<Record<string, ReadonlySet<string>>> = {
	par: new Set(),
	excl: new Set(),
	seq: new Set(["concurrent", "prevAc", "nextAc"]),
	anim: new Set(["calcmode", "valueType", "by", "from", "to"]),
	animClr: new Set(["clrSpc", "dir"]),
	animEffect: new Set(["transition", "filter", "prLst"]),
	animMotion: new Set(["origin", "path", "pathEditMode", "rAng", "ptsTypes"]),
	animRot: new Set(["by", "from", "to"]),
	animScale: new Set(["zoomContents"]),
	cmd: new Set(["type", "cmd"]),
	set: new Set(),
	audio: new Set(["isNarration"]),
	video: new Set(["fullScrn"])
}

const NONE_MODELED: ReadonlySet<string> = new Set()
const BHVR_MODELED: ReadonlySet<string> = new Set(["additive", "accumulate", "xfrmType", "from", "to", "by", "rctx", "override"])
const MEDIA_MODELED: ReadonlySet<string> = new Set(["vol", "mute", "numSld", "showWhenStopped"])

function p(local: string): Slot["match"] {
	return (name, group) => group === G.P && name === local
}

function decimal(value: number): string {
	return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6)
}

function optionalDecimal(value: number | undefined): string | undefined {
	return value === undefined ? undefined : decimal(value)
}

function index(tree: TimingTree | undefined): Map<number, TimeNode> {
	const out = new Map<number, TimeNode>()
	const visit = (node: TimeNode): void => {
		if (node.ctn.src?.format === "pptx") out.set(node.ctn.src.node, node)

		for (const child of node.ctn.children) visit(child)
		for (const child of node.ctn.subTnLst ?? []) visit(child)
	}

	if (tree !== undefined) visit(tree.root)

	return out
}

class TimingWriter {
	private readonly context: EmitContext
	private readonly pristine: ReadonlyMap<number, TimeNode>
	// Without a pristine read (the fresh writer over its source part), a node that names a source element is that element.
	private readonly trusted: boolean

	private readonly shapes: readonly ShapeNode[]
	// Shapes whose frame is a chart (for graphic builds).
	private readonly charts: ReadonlySet<number>
	// How the part being written spells an empty element (read once, for lists written with no source of their own).
	private spacedPart: boolean | undefined | null = null

	constructor(context: EmitContext, pristine: TimingTree | undefined, shapes: readonly ShapeNode[]) {
		this.context = context
		this.shapes = shapes

		const charts = new Set<number>()
		const visit = (list: readonly ShapeNode[]): void => {
			for (const shape of list) {
				if (shape.frame?.kind === "chart") charts.add(shape.id)
				if (shape.children !== undefined) visit(shape.children)
			}
		}

		visit(shapes)
		this.charts = charts
		this.pristine = index(pristine)
		this.trusted = !splicing(context)
	}

	private same(a: unknown, b: unknown): boolean {
		return this.trusted || sameModel(a, b)
	}

	timing(tree: TimingTree, pristine: TimingTree | undefined): readonly EmitPiece[] {
		const context = this.context
		const source = sourceNode(context, tree.src)
		const out = new Pieces()

		if (source >= 0 && this.same(tree, pristine)) return out.hole(source).out

		// The lists keep the attributes of their source tags: a prefix the copied markup uses can be declared on any of them.
		out.text(`<p:timing${this.unmodeled(source, NONE_MODELED)}>`)
		mergeChildren(
			context,
			source,
			[
				{ match: p("tnLst"), write: child => this.tnLst(tree, child) },
				{
					match: p("bldLst"),
					write: child =>
						child >= 0 && this.same(tree.builds, pristine?.builds)
							? "keep"
							: tree.builds.length === 0
								? ""
								: new Pieces()
										.text(`<p:bldLst${this.unmodeled(child, NONE_MODELED)}>`)
										.append(this.builds(tree.builds, pristine?.builds ?? []))
										.text("</p:bldLst>").out
				}
			],
			out
		)

		return out.text("</p:timing>").out
	}

	// Each build entry on its own: one as it was read is its source span, one held by an inverse its held bytes, an
	// edited or new one written from the model with what the model does not hold (uiExpand, advAuto, p:tmplLst…)
	// copied from its source element.
	private builds(builds: readonly Build[], pristine: readonly Build[]): readonly EmitPiece[] {
		const context = this.context
		const before = new Map<number, Build>()
		const out = new Pieces()

		for (const build of pristine) {
			const node = sourceNode(context, build.src)

			if (node >= 0) before.set(node, build)
		}

		for (const build of builds) {
			const source = sourceNode(context, build.src)
			const prior = source >= 0 ? before.get(source) : undefined

			if (source >= 0 && (this.trusted || (prior !== undefined && sameModel(build, prior)))) {
				out.hole(source)

				continue
			}

			if (source < 0 && build.raw !== undefined && build.raw.length > 0) {
				out.append([context.document === undefined ? build.raw : inScope(build.raw, rootScope(context.document))])

				continue
			}

			const r = readerOf(context)
			const base = source >= 0 && r !== undefined && r.group(source) === G.P && r.local(source) === build.kind ? source : -1

			out.append(buildPieces(context, build, this.charts, base))
		}

		return out.out
	}

	private tnLst(tree: TimingTree, source: number): readonly EmitPiece[] {
		const out = new Pieces()
		const r = readerOf(this.context)
		let written = false

		out.text(`<p:tnLst${this.unmodeled(source, NONE_MODELED)}>`)

		// The one root time node; anything else the source list holds stays where it was.
		if (source >= 0 && r !== undefined) {
			for (let child = r.first(source); child >= 0; child = r.next(child)) {
				if (!written && r.group(child) === G.P && ELEMENT_MODELED[r.local(child)] !== undefined) {
					out.append(this.node(tree.root))
					written = true
				} else {
					out.hole(child)
				}
			}
		}

		if (!written) out.append(this.node(tree.root))

		return out.text("</p:tnLst>").out
	}

	private unmodeled(source: number, modeled: ReadonlySet<string>): string {
		return source < 0 ? "" : unmodeledAttributes(this.context, source, modeled)
	}

	node(node: TimeNode): readonly EmitPiece[] {
		const context = this.context
		const source = sourceNode(context, node.ctn.src)
		const before = source >= 0 ? this.pristine.get(source) : undefined
		const out = new Pieces()
		const held = source < 0 ? heldMarkup(node.ctn) : undefined

		if (held !== undefined) return [this.held(node, held)]

		if (source >= 0 && (this.trusted || (before !== undefined && sameModel(node, before)))) return out.hole(source).out

		const r = readerOf(context)
		const local = node.kind === "behavior" ? node.behavior.type : node.kind
		const base = source >= 0 && r !== undefined && r.group(source) === G.P && r.local(source) === local ? source : -1
		const slots: Slot[] = []

		out.text(`<p:${local}${elementAttributes(node)}${this.unmodeled(base, ELEMENT_MODELED[local] ?? NONE_MODELED)}>`)

		if (node.kind === "behavior") {
			const behavior = node.behavior
			const prior = before?.kind === "behavior" && before.behavior.type === behavior.type ? before.behavior : undefined

			if (isMediaBehavior(behavior)) {
				slots.push({ match: p("cMediaNode"), write: child => this.mediaNode(node.ctn, behavior, child, before?.ctn, prior) })
			} else {
				const priorCommon = prior === undefined || isMediaBehavior(prior) ? undefined : prior.common
				const common = behavior.common

				slots.push(
					{ match: p("cBhvr"), write: child => this.cBhvr(node.ctn, common, child, before?.ctn, priorCommon) },
					...this.behaviorSlots(behavior, prior)
				)
			}
		} else {
			slots.push({ match: p("cTn"), write: child => this.ctn(node.ctn, child, before?.ctn) })

			if (node.kind === "seq") {
				slots.push(
					{
						match: p("prevCondLst"),
						write: child => this.conditionList("prevCondLst", node.ctn.prevCondLst, child, before?.ctn.prevCondLst)
					},
					{
						match: p("nextCondLst"),
						write: child => this.conditionList("nextCondLst", node.ctn.nextCondLst, child, before?.ctn.nextCondLst)
					}
				)
			}
		}

		mergeChildren(context, base, slots, out)

		return out.text(`</p:${local}>`).out
	}

	// A node whose source a save took out, put back by an undo: as its source was while that reads as the node, else (one
	// with edits no save had written when the undo's step came) from the model over it, as an edited node is.
	private held(node: TimeNode, raw: Uint8Array): Uint8Array {
		const { context } = this
		const scope = context.document === undefined ? undefined : rootScope(context.document)
		const own = scope === undefined ? raw : inScope(raw, scope)
		const read =
			context.copier === undefined
				? readHeld(context, concatBytes([encodeUtf8("<p:timing><p:tnLst>"), raw, encodeUtf8("</p:tnLst></p:timing>")]))
				: undefined

		if (read === undefined || sameModel(content(node), content(read.timing.root))) return own

		const { document, timing } = read
		const slide: SlideNode = {
			ref: -1 as SlideRef,
			kind: "slide",
			part: HELD.part,
			showMasterShapes: true,
			hidden: false,
			shapes: [],
			timing,
			comments: [],
			revision: 0
		}
		const pristine = { ...HELD, slide, shapes: new Map(), paragraphs: new Map() }
		const writer = new TimingWriter({ ...context, document, mode: "splice", pristine }, timing, this.shapes)
		const pieces = writer.node(onHeld(node, timing.root))
		const bytes = concatBytes(
			pieces.map(piece =>
				typeof piece === "string" ? encodeUtf8(piece) : piece instanceof Uint8Array ? piece : document.raw(piece.hole)
			)
		)

		return scope === undefined ? bytes : inScope(bytes, scope)
	}

	private ctn(ctn: CommonTimeNode, source: number, before: CommonTimeNode | undefined): readonly EmitPiece[] {
		const out = new Pieces()
		const attributes = ctnAttributes(ctn)
			.map(([name, value]) => attr(name, value))
			.join("")

		const start = `<p:cTn${attributes}${this.unmodeled(source, CTN_MODELED)}`

		out.text(`${start}>`)
		mergeChildren(
			this.context,
			source,
			[
				{ match: p("stCondLst"), write: child => this.conditionList("stCondLst", ctn.stCondLst, child, before?.stCondLst) },
				{ match: p("endCondLst"), write: child => this.conditionList("endCondLst", ctn.endCondLst, child, before?.endCondLst) },
				{
					match: p("endSync"),
					write: child =>
						child >= 0 && this.same(ctn.endSync, before?.endSync)
							? "keep"
							: ctn.endSync === undefined
								? ""
								: conditionXml("endSync", ctn.endSync)
				},
				{ match: p("iterate"), write: child => (child >= 0 && this.same(ctn.iterate, before?.iterate) ? "keep" : iterateXml(ctn)) },
				{ match: p("childTnLst"), write: child => this.children(ctn.children, child) },
				{
					match: p("subTnLst"),
					write: child =>
						child >= 0 && this.same(ctn.subTnLst, before?.subTnLst)
							? "keep"
							: this.children(ctn.subTnLst ?? [], child, "subTnLst")
				}
			],
			out
		)

		// Without children the element closes itself, as PowerPoint writes it.
		if (out.out.length === 1 && out.out[0] === `${start}>`) return [`${start}/>`]

		return out.text("</p:cTn>").out
	}

	private children(children: readonly TimeNode[], source: number, local = "childTnLst"): readonly EmitPiece[] | string {
		const r = readerOf(this.context)
		const out = new Pieces()
		// Elements of the source list that are no time node (an mc:AlternateContent we did not read) stay, after ours.
		const kept: number[] = []

		if (source >= 0 && r !== undefined) {
			for (let child = r.first(source); child >= 0; child = r.next(child)) {
				if (r.group(child) !== G.P || ELEMENT_MODELED[r.local(child)] === undefined) kept.push(child)
			}
		}

		if (children.length === 0 && kept.length === 0) return ""

		out.text(`<p:${local}${this.unmodeled(source, NONE_MODELED)}>`)

		for (const child of children) out.append(this.node(child))
		for (const child of kept) out.hole(child)

		return out.text(`</p:${local}>`).out
	}

	private partSpaced(): boolean | undefined {
		if (this.spacedPart === null) {
			const document = this.context.document

			this.spacedPart = document === undefined ? undefined : timingSpaced(document.bytes)
		}

		return this.spacedPart
	}

	private conditionList(
		local: string,
		conditions: readonly TimeCondition[] | undefined,
		source: number,
		before: readonly TimeCondition[] | undefined
	): string {
		if (source >= 0 && this.same(conditions, before)) return "keep"
		if (conditions === undefined || conditions.length === 0) return ""

		const xml = `<p:${local}>${conditions.map(condition => conditionXml("cond", condition)).join("")}</p:${local}>`

		// Spelled as the list it replaces: a file that writes "<p:cond delay="0" />" keeps the space (so a state saved
		// again writes the bytes it was saved with). Conditions hold no attribute value with "/>" in it.
		const spaced = source >= 0 ? spacedEmptyElements(this.context, source) : this.partSpaced()

		return spaced === true ? xml.replace(/([^\s])\/>/gu, "$1 />") : xml
	}

	private cBhvr(
		ctn: CommonTimeNode,
		common: BehaviorCommon,
		source: number,
		before: CommonTimeNode | undefined,
		prior: BehaviorCommon | undefined
	): readonly EmitPiece[] {
		const out = new Pieces()

		out.text(
			`<p:cBhvr${attr("additive", common.additive)}${attr("accumulate", common.accumulate)}${attr("xfrmType", common.xfrmType)}${attr("from", common.from)}${attr("to", common.to)}${attr("by", common.by)}${attr("rctx", common.rctx)}${attr("override", common.override)}${this.unmodeled(source, BHVR_MODELED)}>`
		)
		mergeChildren(
			this.context,
			source,
			[
				{ match: p("cTn"), write: child => this.ctn(ctn, child, before) },
				{
					match: p("tgtEl"),
					write: child => (child >= 0 && this.same(common.target, prior?.target) ? "keep" : targetXml(common.target))
				},
				{
					match: p("attrNameLst"),
					write: child =>
						child >= 0 && this.same(common.attrNames, prior?.attrNames)
							? "keep"
							: common.attrNames.length === 0
								? ""
								: `<p:attrNameLst>${common.attrNames.map(name => `<p:attrName>${escapeText(name)}</p:attrName>`).join("")}</p:attrNameLst>`
				}
			],
			out
		)

		return out.text("</p:cBhvr>").out
	}

	private mediaNode(
		ctn: CommonTimeNode,
		media: MediaBehavior,
		source: number,
		before: CommonTimeNode | undefined,
		prior: Behavior | undefined
	): readonly EmitPiece[] {
		const out = new Pieces()
		const priorTarget = prior !== undefined && isMediaBehavior(prior) ? prior.target : undefined

		out.text(
			`<p:cMediaNode${attr("vol", media.vol)}${attr("mute", media.mute)}${attr("numSld", media.numSld)}${attr("showWhenStopped", media.showWhenStopped)}${this.unmodeled(source, MEDIA_MODELED)}>`
		)
		mergeChildren(
			this.context,
			source,
			[
				{ match: p("cTn"), write: child => this.ctn(ctn, child, before) },
				{
					match: p("tgtEl"),
					write: child => (child >= 0 && this.same(media.target, priorTarget) ? "keep" : targetXml(media.target))
				}
			],
			out
		)

		return out.text("</p:cMediaNode>").out
	}

	private behaviorSlots(behavior: Behavior, prior: Behavior | undefined): Slot[] {
		const own = <T>(local: string, value: T, priorValue: T | undefined, write: () => string): Slot => ({
			match: p(local),
			write: child => (child >= 0 && (this.trusted || (prior !== undefined && sameModel(value, priorValue))) ? "keep" : write())
		})

		switch (behavior.type) {
			case "anim": {
				const before = prior?.type === "anim" ? prior.tavLst : undefined

				return [
					own("tavLst", behavior.tavLst, before, () =>
						behavior.tavLst.length === 0 ? "" : `<p:tavLst>${behavior.tavLst.map(tavXml).join("")}</p:tavLst>`
					)
				]
			}
			case "animClr": {
				const before = prior?.type === "animClr" ? prior : undefined
				const by = behavior.by

				return [
					own("by", by, before?.by, () =>
						by === undefined
							? ""
							: "kind" in by
								? `<p:by>${colorXml(by)}</p:by>`
								: `<p:by><p:hsl${attr("h", by.h)}${attr("s", by.s)}${attr("l", by.l)}/></p:by>`
					),
					own("from", behavior.from, before?.from, () =>
						behavior.from === undefined ? "" : `<p:from>${colorXml(behavior.from)}</p:from>`
					),
					own("to", behavior.to, before?.to, () => (behavior.to === undefined ? "" : `<p:to>${colorXml(behavior.to)}</p:to>`))
				]
			}
			case "animMotion": {
				const before = prior?.type === "animMotion" ? prior.rCtr : undefined
				const center = behavior.rCtr

				return [
					own("rCtr", center, before, () => (center === undefined ? "" : `<p:rCtr${attr("x", center.x)}${attr("y", center.y)}/>`))
				]
			}
			case "animScale": {
				const before = prior?.type === "animScale" ? prior : undefined
				const point = (local: "by" | "from" | "to"): Slot => {
					const value = behavior[local]

					return own(local, value, before?.[local], () =>
						value === undefined ? "" : `<p:${local}${attr("x", value.x)}${attr("y", value.y)}/>`
					)
				}

				return [point("by"), point("from"), point("to")]
			}
			case "set": {
				const before = prior?.type === "set" ? prior.to : undefined
				const to = behavior.to

				return [own("to", to, before, () => (to === undefined ? "" : `<p:to>${valueXml(to)}</p:to>`))]
			}
			default:
				return []
		}
	}
}

function elementAttributes(node: TimeNode): string {
	if (node.kind === "seq") {
		const ctn = node.ctn

		return `${attr("concurrent", ctn.concurrent)}${attr("prevAc", ctn.prevAc)}${attr("nextAc", ctn.nextAc)}`
	}

	if (node.kind !== "behavior") return ""

	const b = node.behavior

	switch (b.type) {
		case "anim":
			return `${attr("calcmode", b.calcmode)}${attr("valueType", b.valueType)}${attr("by", b.by)}${attr("from", b.from)}${attr("to", b.to)}`
		case "animClr":
			return `${attr("clrSpc", b.clrSpc)}${attr("dir", b.dir)}`
		case "animEffect":
			return `${attr("transition", b.transition)}${attr("filter", b.filter)}${attr("prLst", b.prLst)}`
		case "animMotion":
			return `${attr("origin", b.origin)}${attr("path", b.path)}${attr("pathEditMode", b.pathEditMode)}${attr("rAng", optionalDecimal(b.rAng))}${attr("ptsTypes", b.ptsTypes)}`
		case "animRot":
			return `${attr("by", optionalDecimal(b.by))}${attr("from", optionalDecimal(b.from))}${attr("to", optionalDecimal(b.to))}`
		case "animScale":
			return attr("zoomContents", b.zoomContents)
		case "cmd":
			return `${attr("type", b.cmdType)}${attr("cmd", b.cmd)}`
		case "audio":
			return attr("isNarration", b.isNarration)
		case "video":
			return attr("fullScrn", b.fullScrn)
		default:
			return ""
	}
}

function iterateXml(ctn: CommonTimeNode): string {
	const iterate = ctn.iterate

	if (iterate === undefined) return ""

	const interval =
		"pct" in iterate.interval
			? `<p:tmPct${attr("val", iterate.interval.pct)}/>`
			: `<p:tmAbs${attr("val", formatTime(iterate.interval.ms))}/>`

	return `<p:iterate${attr("type", iterate.type)}${iterate.backwards ? attr("backwards", true) : ""}>${interval}</p:iterate>`
}

const TIMING_OPEN = encodeUtf8("<p:timing")

// Whether the part's p:timing (the file's own, the one this save writes over) spells empty elements with a space
// before "/>" (undefined: it has none or no timing).
function timingSpaced(bytes: Uint8Array): boolean | undefined {
	let at = -1

	for (let k = bytes.indexOf(0x3c); k >= 0 && at < 0; k = bytes.indexOf(0x3c, k + 1)) {
		let match = true

		for (let n = 0; n < TIMING_OPEN.length && match; n++) match = bytes[k + n] === TIMING_OPEN[n]

		if (match) at = k
	}

	if (at < 0) return undefined

	for (let k = at + 1; k + 1 < bytes.length; k++) if (bytes[k] === 0x2f && bytes[k + 1] === 0x3e) return bytes[k - 1] === 0x20

	return undefined
}

// Whether a source element writes its empty elements with a space before "/>" (undefined: it has none).
function spacedEmptyElements(context: EmitContext, node: number): boolean | undefined {
	const document = context.document

	if (document === undefined) return undefined

	const raw = document.raw(node)

	for (let k = 1; k + 1 < raw.length; k++) if (raw[k] === 0x2f && raw[k + 1] === 0x3e) return raw[k - 1] === 0x20

	return undefined
}

function conditionXml(local: string, condition: TimeCondition): string {
	const inner =
		condition.bookmark !== undefined && condition.tgtEl?.kind === "shape"
			? bookmarkTargetXml(condition.tgtEl.shape, condition.bookmark)
			: condition.tgtEl !== undefined
				? targetXml(condition.tgtEl)
				: condition.tn !== undefined
					? `<p:tn${attr("val", condition.tn)}/>`
					: condition.rtn !== undefined
						? `<p:rtn${attr("val", condition.rtn)}/>`
						: ""

	return `<p:${local}${attr("evt", condition.evt)}${attr("delay", formatTime(condition.delay))}${inner === "" ? "/>" : `>${inner}</p:${local}>`}`
}

function tavXml(tav: TimeAnimateValue): string {
	const head = `<p:tav${attr("tm", tav.tm === "indefinite" ? "indefinite" : formatInteger(tav.tm))}${attr("fmla", tav.fmla)}`

	return tav.val === undefined ? `${head}/>` : `${head}><p:val>${valueXml(tav.val)}</p:val></p:tav>`
}

function valueXml(value: string | number | boolean | ColorModel): string {
	if (typeof value === "boolean") return `<p:boolVal${attr("val", value)}/>`
	if (typeof value === "number")
		return Number.isInteger(value) ? `<p:intVal${attr("val", value)}/>` : `<p:fltVal${attr("val", decimal(value))}/>`
	if (typeof value === "string") return `<p:strVal${attr("val", value)}/>`

	return `<p:clrVal>${colorXml(value)}</p:clrVal>`
}

export function targetXml(target: AnimTarget): string {
	switch (target.kind) {
		case "slide":
			return "<p:tgtEl><p:sldTgt/></p:tgtEl>"
		case "sound":
			return `<p:tgtEl><p:sndTgt${attr("r:embed", target.embed ?? "")}${attr("name", target.name)}/></p:tgtEl>`
		case "ink":
			return `<p:tgtEl><p:inkTgt${attr("spid", target.shape)}/></p:tgtEl>`
		case "shape":
			return `<p:tgtEl><p:spTgt${attr("spid", target.shape)}/></p:tgtEl>`
		case "bg":
			return `<p:tgtEl><p:spTgt${attr("spid", target.shape)}><p:bg/></p:spTgt></p:tgtEl>`
		case "subShape":
			return `<p:tgtEl><p:spTgt${attr("spid", target.shape)}><p:subSp${attr("spid", target.subShape)}/></p:spTgt></p:tgtEl>`
		case "text": {
			const local = target.unit === "char" ? "charRg" : "pRg"

			return `<p:tgtEl><p:spTgt${attr("spid", target.shape)}><p:txEl><p:${local}${attr("st", target.start)}${attr("end", target.end)}/></p:txEl></p:spTgt></p:tgtEl>`
		}
		case "graphic": {
			let element: string

			if (target.part === "dgm") {
				element = `<a:dgm${attr("id", target.id)}${attr("bldStep", target.bldStep)}/>`
			} else {
				const [series, category] = target.id.split(",")

				element = `<a:chart${attr("seriesIdx", series ?? "-1")}${attr("categoryIdx", category ?? "-1")}${attr("bldStep", target.bldStep ?? "allPts")}/>`
			}

			return `<p:tgtEl><p:spTgt${attr("spid", target.shape)}><p:graphicEl>${element}</p:graphicEl></p:spTgt></p:tgtEl>`
		}
	}
}

const BUILD_MODELED: Readonly<Record<Build["kind"], ReadonlySet<string>>> = {
	bldP: new Set(["spid", "grpId", "build", "bldLvl", "animBg", "rev", "autoUpdateAnimBg"]),
	bldDgm: new Set(["spid", "grpId", "bld"]),
	bldOleChart: new Set(["spid", "grpId", "bld", "animBg"]),
	bldGraphic: new Set(["spid", "grpId"])
}

// A build entry from the model; `base` (its source element, or -1) gives the attributes and children the model does not
// hold. A graphic build's sub-element is the one it was read with, else the frame's kind: a:bldChart for a chart,
// a:bldDgm for a diagram (which has no animBg).
function buildPieces(context: EmitContext, build: Build, charts: ReadonlySet<number>, base: number): readonly EmitPiece[] {
	const head = `${attr("spid", build.shape)}${attr("grpId", build.grpId)}`
	const extra = base < 0 ? "" : unmodeledAttributes(context, base, BUILD_MODELED[build.kind])
	let open: string

	switch (build.kind) {
		case "bldP":
			open = `<p:bldP${head}${attr("build", build.build)}${attr("bldLvl", build.bldLvl)}${attr("animBg", build.animBg)}${attr("rev", build.rev)}${attr("autoUpdateAnimBg", build.autoUpdateAnimBg)}${extra}`
			break
		case "bldDgm":
			open = `<p:bldDgm${head}${attr("bld", build.bld)}${extra}`
			break
		case "bldOleChart":
			open = `<p:bldOleChart${head}${attr("bld", build.bld)}${attr("animBg", build.animBg)}${extra}`
			break
		case "bldGraphic": {
			const chart = build.sub === undefined ? charts.has(build.shape) : build.sub === "chart"
			const sub = chart
				? `<a:bldChart${attr("bld", build.bld)}${attr("animBg", build.animBg)}/>`
				: `<a:bldDgm${attr("bld", build.bld)}/>`

			return [`<p:bldGraphic${head}${extra}>${build.whole ? "<p:bldAsOne/>" : `<p:bldSub>${sub}</p:bldSub>`}</p:bldGraphic>`]
		}
	}

	const document = context.document

	// p:tmplLst, p:extLst: the source's children, as they were.
	if (base < 0 || document === undefined || document.firstChild(base) < 0) return [`${open}/>`]

	const out = new Pieces().text(`${open}>`)

	for (let child = document.firstChild(base); child >= 0; child = document.nextSibling(child)) out.hole(child)

	return out.text(`</p:${build.kind}>`).out
}

// The slide's p:timing markup: the source span when nothing in it changed, no pieces when the slide lost its timing.
export function timingPieces(context: EmitContext, tree: TimingTree | undefined, shapes: readonly ShapeNode[] = []): readonly EmitPiece[] {
	if (tree === undefined) return []

	const pristine = splicing(context) ? context.pristine?.slide.timing : undefined

	return new TimingWriter(context, pristine, shapes).timing(tree, pristine)
}

// The element a slide root holds its timing in: a bare p:timing, or an mc:AlternateContent one of whose branches holds
// one (MS-PPTX §2.2.2); -1 when it has none.
export function timingContainer(r: PartReader, root: number): number {
	for (let child = r.first(root); child >= 0; child = r.next(child)) if (isTimingIn(r, child)) return child

	return -1
}

export function isTimingContainer(document: XmlDocument, node: number): boolean {
	return isTimingIn(partReader(document), node)
}

function isTimingIn(r: PartReader, node: number): boolean {
	if (r.is(node, G.P, "timing")) return true
	if (!r.is(node, G.MC, "AlternateContent")) return false

	for (let branch = r.first(node); branch >= 0; branch = r.next(branch)) if (r.child(branch, G.P, "timing") >= 0) return true

	return false
}

const MC_URI = URIS["mc"] ?? ""
const P14_URI = URIS["p14"] ?? ""

// What a timing (or a node of one) holds, without where it was read from (source refs, held bytes).
function content(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(content)
	if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value

	const out: Record<string, unknown> = {}

	for (const [key, entry] of Object.entries(value)) {
		if (key === "src" || key === "raw" || key === "alternate" || key === "alternateRaw") continue

		out[key] = content(entry)
	}

	return out
}

const HELD = { part: "held", epoch: -1 }

// Markup of the part parsed on its own, in the scope of the part's root.
function parsedInPart(context: EmitContext, markup: readonly Uint8Array[]): XmlDocument {
	const scope = context.document === undefined ? new Map<string, string>() : rootScope(context.document)

	for (const prefix of ["p", "a", "r", "mc"]) if (!scope.has(prefix)) scope.set(prefix, URIS[prefix] ?? "")

	let declarations = ""

	for (const [prefix, uri] of scope) declarations += ` ${prefix === "" ? "xmlns" : `xmlns:${prefix}`}="${escapeAttribute(uri)}"`

	return parseXml(concatBytes([encodeUtf8(`<p:sld${declarations}>`), ...markup, encodeUtf8("</p:sld>")]))
}

// `raw` (a p:timing, or an mc:AlternateContent holding one, that an inverse held) read again in the scope of the part's
// root; undefined when it does not read.
function readHeld(context: EmitContext, raw: Uint8Array): { readonly document: XmlDocument; readonly timing: TimingTree } | undefined {
	try {
		const document = parsedInPart(context, [raw])
		const timing = readTiming(
			{ reader: partReader(document), ...HELD, budgets: DEFAULT_PRESENTATION_BUDGETS.timing },
			document.documentElement()
		)

		return timing === undefined ? undefined : { document, timing }
	} catch {
		return undefined
	}
}

// `node` with the elements of held markup as its sources: each node's is the one of its kind with its id there.
function onHeld(node: TimeNode, read: TimeNode): TimeNode {
	const byId = new Map<number, TimeNode>()
	const collect = (at: TimeNode): void => {
		if (!byId.has(at.ctn.id)) byId.set(at.ctn.id, at)

		for (const child of [...at.ctn.children, ...(at.ctn.subTnLst ?? [])]) collect(child)
	}
	const visit = (at: TimeNode): TimeNode => {
		const { raw: _raw, src: _src, subTnLst, ...ctn } = at.ctn
		const from = byId.get(ctn.id)
		const src = from?.kind === at.kind ? from.ctn.src : undefined

		return {
			...at,
			ctn: {
				...ctn,
				children: ctn.children.map(visit),
				...(subTnLst === undefined ? {} : { subTnLst: subTnLst.map(visit) }),
				...(src === undefined ? {} : { src })
			}
		} as TimeNode
	}

	collect(read)

	return visit(node)
}

// Whether `raw` (an mc:AlternateContent an inverse held) reads as `tree`.
function readsAs(context: EmitContext, raw: Uint8Array, tree: TimingTree): boolean {
	const read = readHeld(context, raw)?.timing

	return (
		read !== undefined &&
		sameModel(content({ root: read.root, builds: read.builds }), content({ root: tree.root, builds: tree.builds }))
	)
}

const P14_USE = /[\s<]p14:/u

// Whether what a timing's pieces copy from the source (or an inverse held) names the p14 prefix; the model holds no
// bounce ends.
function copiesP14(document: XmlDocument | undefined, pieces: readonly EmitPiece[]): boolean {
	return pieces.some(piece => {
		if (typeof piece === "string") return P14_USE.test(piece)
		if (piece instanceof Uint8Array) return P14_USE.test(decodeUtf8(piece))

		return document !== undefined && P14_USE.test(decodeUtf8(document.raw(piece.hole)))
	})
}

// Whether `container` is a bare p:timing that uses p14 itself and `pieces`, written in its place, still declare the prefix
// wherever they use it (an edit can drop the element that declared it).
function bareWithP14(context: EmitContext, r: PartReader, container: number, pieces: readonly EmitPiece[]): boolean {
	const source = r.document

	if (!r.is(container, G.P, "timing") || !P14_USE.test(decodeUtf8(source.raw(container)))) return false
	// Into another part, whose root declares the writer's prefixes.
	if (context.copier !== undefined) return true

	const document = parsedInPart(
		context,
		pieces.map(piece => (typeof piece === "string" ? encodeUtf8(piece) : piece instanceof Uint8Array ? piece : source.raw(piece.hole)))
	)
	const written = partReader(document)
	const bound = (node: number): boolean => {
		const named = document.prefix(node) === "p14" || document.attributes(node).some(attribute => attribute.name.startsWith("p14:"))

		if (named && written.namespaces.uri(node, "p14") === undefined) return false

		for (let child = written.first(node); child >= 0; child = written.next(child)) if (!bound(child)) return false

		return true
	}

	return bound(document.documentElement())
}

// A slide's timing in its place (`container`, the source's timingContainer, or -1). A timing the source held in
// mc:AlternateContent, or one that needs p14 (it names a media bookmark, or copies p14 markup such as a bounce end that
// is not already in a bare p:timing that goes on declaring it), is written as one: the timing in its p14 Choice (the
// source's Choice start tag kept), and a Fallback written again from the model with each bookmark condition a click on
// its clip, as PowerPoint writes it for readers without p14. Anything else is the bare p:timing. No timing: nothing.
export function timingSlotPieces(
	context: EmitContext,
	tree: TimingTree | undefined,
	shapes: readonly ShapeNode[],
	container: number
): readonly EmitPiece[] | Refused {
	if (tree === undefined) return []

	// An undo back to a timing the source held in mc:AlternateContent: those bytes, its Fallback included.
	if (tree.alternateRaw !== undefined && readsAs(context, tree.alternateRaw, tree)) return [tree.alternateRaw]

	const r = readerOf(context)
	const document = context.document
	const pieces = timingPieces(context, tree, shapes)
	const alternate = r !== undefined && container >= 0 && r.is(container, G.MC, "AlternateContent")
	const needsP14 =
		hasBookmarkTriggers(tree) ||
		(!(alternate && tree.alternate !== undefined) &&
			copiesP14(document, pieces) &&
			!(r !== undefined && container >= 0 && bareWithP14(context, r, container, pieces)))
	// The source's AlternateContent is rewritten for a timing read from one or one that needs p14; a timing from a bare
	// p:timing without p14 (an undo back past the edit that made the AlternateContent) is the bare p:timing again.
	const ac = alternate && (needsP14 || tree.alternate !== undefined) ? container : -1

	if (ac < 0 && !needsP14) return pieces

	const fallback = timingPieces({ ...context, document: undefined, mode: "model" }, bookmarkTriggersAsClicks(tree), shapes)

	if (ac < 0 || r === undefined || document === undefined) {
		return new Pieces()
			.text(`<mc:AlternateContent xmlns:mc="${MC_URI}"><mc:Choice xmlns:p14="${P14_URI}" Requires="p14">`)
			.append(pieces)
			.text("</mc:Choice><mc:Fallback>")
			.append(fallback)
			.text("</mc:Fallback></mc:AlternateContent>").out
	}

	const read = r.alternate(ac)

	// The model is the branch the reader took; when that is the Fallback (a Choice it does not understand), the Choice
	// would go stale.
	if (!r.is(read, G.MC, "Choice")) return refused("unsupported", "a timing whose mc:AlternateContent Choice is not read")

	const prefix = context.copier !== undefined ? "mc" : document.prefix(ac)
	const fallbackTag = prefix === "" ? "Fallback" : `${prefix}:Fallback`
	const out = new Pieces().append([startTag(context, ac)])

	for (let child = document.firstChild(ac); child >= 0; child = document.nextSibling(child)) {
		if (child === read) {
			out.append([startTag(context, read)])
				.append(pieces)
				.text(endTag(context, read))
		} else if (r.is(child, G.MC, "Fallback")) {
			out.text(`<${fallbackTag}>`).append(fallback).text(`</${fallbackTag}>`)
		} else {
			out.hole(child)
		}
	}

	if (r.child(ac, G.MC, "Fallback") < 0) out.text(`<${fallbackTag}>`).append(fallback).text(`</${fallbackTag}>`)

	return out.text(endTag(context, ac)).out
}

export const emitPptxTiming: PptxEmitFamily = {
	emit: (request, context): EmitResult => {
		const r = readerOf(context)
		const container = r === undefined ? -1 : timingContainer(r, r.document.documentElement())
		const pieces = timingSlotPieces(context, request.slide.timing, request.slide.shapes, container)

		return Array.isArray(pieces) ? { kind: "markup", pieces: pieces as readonly EmitPiece[] } : (pieces as Refused)
	}
}
