import type { Rgba } from "../drawingml/index"
import { PresentationError, type ColorModel, type SlideNode, type SlideRef } from "../presentation/model"
import { tooDeep, tooLarge } from "../presentation/refusal"
import { shapeById } from "../presentation/shapes"
import { decodeUtf8, encodeUtf8 } from "../xml/index"
import {
	VAR_H,
	VAR_VALUE,
	VAR_W,
	VAR_X,
	VAR_Y,
	attributeEntry,
	byHsl,
	byRgb,
	colorFields,
	compileFormula,
	isMediaBehavior,
	ease,
	lerpHsl,
	lerpRgb,
	type AttributeEntry,
	type ColorField,
	type Formula
} from "./attributes"
import {
	LAYER_PAINTS,
	type AnimTarget,
	type Behavior,
	type CompiledTimegraph,
	type LayerIndex,
	type LayerState,
	type TimeAnimateValue,
	type TimeCondition,
	type TimeEvent,
	type TimegraphInstance,
	type TimegraphSnapshot,
	type TimegraphSource,
	type TimeNode,
	type TimingBudgets,
	type Track
} from "./model"
import { parseMotionPath, pointAt, type MotionPath } from "./motion"
import { DRAWING_RUN, RUN_INTS, RunInt, isRunLayer } from "./runs"

// The event-driven timegraph of one slide (ECMA-376 Part 1 §19.5, the SMIL timing model PresentationML profiles).
// compile() flattens the slide's TimingTree into typed arrays in document order (parents before children); an
// instance keeps the log of events fired at it and the schedule the log resolves: per time node its begin and end in
// slide milliseconds, NaN while unresolved. Resolution is eager: a node that begins schedules every child whose begin
// is a delay, a node whose end resolves starts the next child of its sequence and ends a container waiting for it, so
// after-effects and their whole chains are known as soon as their click is. Events (next, shape clicks, hovers, media
// bookmarks) begin, advance or end the nodes whose condition lists name them. sample(t) is a pure function of that
// schedule: it walks the behaviours once and folds their values into per-layer states by the attribute matrix.
//
// Choices where §19.5 leaves one (as PowerPoint plays them):
// - "next" while the current main-sequence step still runs, with nextAc="seek": the step jumps to its end state and
//   the click is spent (after-effects waiting for the next click wait on); nextAc="none" ends the step (keeping it
//   running when concurrent) and begins the next.
// - A container without dur ends when all of its begun children have ended (endsync "last" over timed children);
//   children waiting on an event do not hold it open. A repeating container (an "until next click" emphasis) repeats
//   that span.
// - fill defaults as SMIL's "auto": remove when the node has a dur, a repeat or an end condition, freeze otherwise.
//   A frozen value stays while every ancestor is active or frozen.
// - A shape whose first visibility behaviour sets it visible is hidden before that behaviour begins.
// - prev drops the event that began the current main-sequence step and everything after it, and replays the log, so
//   the state equals the snapshot taken at that step boundary (fill="remove" effects of earlier steps included).
// - spd scales a behaviour's own time only.
// - A trigger's sequence without next conditions (ODF has none) advances on its trigger, as PowerPoint writes one, also
//   when the trigger stands on its steps (LibreOffice): such a one begins with it, again only when it asks for a restart.
// - A colour animation without a start begins from the colour the behaviours begun before it leave, else the layer's
//   own; where that is unknown its end colour applies at once, and an offset does nothing.
// - Of the behaviours that hold one channel of a layer the one begun last shows. What a click brings forward as it
//   jumps a step to its end begins with that click for this, in its order, whatever its times became (Instance.rank);
//   what the click begins from there on (a listener of the step's end, a next click at the same time) comes after it.
// - A play command ends when a stop begins on its medium, the medium ends or its trigger is clicked again, so each
//   click plays; the player leaves a medium that plays on.
// - snapshot().step counts the main-sequence steps begun; it is mainSteps + 1 once a "next" found no step left (the
//   player then advances the slide). sample() returns the layers some behaviour targets, in layer order.

const PX_PER_EMU = 1 / 9525
const DEFAULT_SLIDE = { cx: 9144000, cy: 6858000 }

const KIND_PAR = 0
const KIND_SEQ = 1
const KIND_EXCL = 2
const KIND_BEHAVIOR = 3

const RESTART_ALWAYS = 0
const RESTART_WHEN_NOT_ACTIVE = 1
const RESTART_NEVER = 2

interface Condition {
	// An event key ("next", "click:4", "bmk:4:name"…) or undefined for a delay or node condition.
	readonly key: string | undefined
	// A node condition: the node index whose begin (true) or end (false) it waits for, -1 for none.
	readonly node: number
	readonly onBegin: boolean
	// Milliseconds; Infinity is "indefinite".
	readonly delay: number
}

export interface CompileOptions {
	// The slide's size in EMU (ppt_x/ppt_y/ppt_w/ppt_h and motion paths are fractions of it); the 4:3 default otherwise.
	readonly slideSize?: { readonly cx: number; readonly cy: number }
	// A shape's box in EMU as rendered (inherited placeholder geometry included); its own xfrm otherwise.
	readonly geometry?: (shape: number) => { readonly x: number; readonly y: number; readonly cx: number; readonly cy: number } | undefined
	// Theme colours of animClr/set values; sRGB values resolve without it.
	readonly color?: (color: ColorModel) => Rgba | undefined
	// TimegraphSource.paints.
	readonly paints?: Float64Array | undefined
}

interface CompiledBehavior {
	readonly node: number
	readonly kind: Track["kind"]
	readonly behavior: Behavior
	readonly attribute: string
	readonly entry: AttributeEntry | undefined
	readonly layers: Int32Array
	// anim: keyframe times (0..1), numeric values (NaN for formulas), formulas per value and per keyframe.
	readonly times?: Float64Array
	readonly values?: Float64Array
	readonly valueFormulas?: readonly (Formula | undefined)[]
	readonly fmlas?: readonly (Formula | undefined)[]
	readonly strings?: readonly (string | undefined)[]
	readonly colors?: readonly (Rgba | undefined)[]
	// A font size anim: per keyframe the points added to its value (a factor of the text's own size).
	readonly points?: Float64Array
	readonly from?: Rgba
	readonly to?: Rgba
	// An animClr's offset when it is a colour.
	readonly by?: Rgba
	// The colours of its layers the behaviour sets.
	readonly fields: readonly ColorField[]
	// What a command or a media node asks of its medium.
	readonly media?: NonNullable<LayerState["media"]>
	readonly path?: MotionPath
	// Under a by-letter or by-word build: per layer of `layers`, how long after the behaviour's begin its element
	// begins (ms).
	readonly offsets?: Float64Array
}

type GraphFields = Omit<Graph, "activeDuration">

class Graph implements CompiledTimegraph {
	readonly slide: CompiledTimegraph["slide"]
	readonly mainSteps: number
	readonly interactive: CompiledTimegraph["interactive"]
	readonly tracks: readonly Track[]
	// Per node, in document order.
	readonly count: number
	readonly kind: Uint8Array
	readonly parent: Int32Array
	readonly children: readonly Int32Array[]
	// p:subTnLst members per node (their parent is that node, their master), and per node 1 when it begins at the
	// first "next" after its master began (masterRel nextClick).
	readonly subs: readonly Int32Array[]
	readonly nextClick: Uint8Array
	readonly hasNextClick: boolean
	// Per behaviour node under a by-letter or by-word build, its last element's offset: the build's active duration
	// is the behaviour's plus this.
	readonly extension: Float64Array
	readonly dur: Float64Array
	readonly repeat: Float64Array
	readonly repeatDur: Float64Array
	readonly autoRev: Uint8Array
	readonly speed: Float64Array
	readonly accel: Float64Array
	readonly decel: Float64Array
	// Behaviour time filters (p:cTn tmFilter): node n's (t, t') pairs are filters[filterAt[n]..filterAt[n + 1]).
	readonly filterAt: Int32Array
	readonly filters: Float64Array
	readonly frozen: Uint8Array
	readonly restart: Uint8Array
	readonly seek: Uint8Array
	readonly concurrent: Uint8Array
	readonly behavior: Int32Array
	readonly begins: readonly (readonly Condition[])[]
	readonly ends: readonly (readonly Condition[])[]
	readonly nexts: readonly (readonly Condition[])[]
	readonly mainSeq: number
	// Nodes per event key, for begin, next and end conditions.
	readonly beginOn: ReadonlyMap<string, readonly number[]>
	readonly nextOn: ReadonlyMap<string, readonly number[]>
	readonly endOn: ReadonlyMap<string, readonly number[]>
	// Node conditions: listeners of a node's begin and end.
	readonly onBegin: ReadonlyMap<number, readonly number[]>
	readonly onEnd: ReadonlyMap<number, readonly number[]>
	readonly behaviors: readonly CompiledBehavior[]
	// The behaviours (indices) that set colours, when one of them starts from the colour it finds; else empty.
	readonly tinted: readonly number[]
	// CompileOptions.paints.
	readonly paints: Float64Array | undefined
	// Per stop command node the play commands on its medium, and the other way round.
	readonly playsOf: ReadonlyMap<number, readonly number[]>
	readonly stopsOf: ReadonlyMap<number, readonly number[]>
	// Per event key of a medium's end, the play commands on it.
	readonly endsPlay: ReadonlyMap<string, readonly number[]>
	// Per sequence but the main one, the play commands under its last child: its trigger begins them again.
	readonly replays: ReadonlyMap<number, readonly number[]>
	readonly layerCount: number
	readonly initiallyHidden: Uint8Array
	// Per layer: base centre and size in slide px.
	readonly base: Float64Array
	readonly slidePx: { readonly w: number; readonly h: number }
	readonly budgets: TimingBudgets

	constructor(fields: GraphFields) {
		this.slide = fields.slide
		this.mainSteps = fields.mainSteps
		this.interactive = fields.interactive
		this.tracks = fields.tracks
		this.count = fields.count
		this.kind = fields.kind
		this.parent = fields.parent
		this.children = fields.children
		this.subs = fields.subs
		this.nextClick = fields.nextClick
		this.hasNextClick = fields.hasNextClick
		this.extension = fields.extension
		this.dur = fields.dur
		this.repeat = fields.repeat
		this.repeatDur = fields.repeatDur
		this.autoRev = fields.autoRev
		this.speed = fields.speed
		this.accel = fields.accel
		this.decel = fields.decel
		this.filterAt = fields.filterAt
		this.filters = fields.filters
		this.frozen = fields.frozen
		this.restart = fields.restart
		this.seek = fields.seek
		this.concurrent = fields.concurrent
		this.behavior = fields.behavior
		this.begins = fields.begins
		this.ends = fields.ends
		this.nexts = fields.nexts
		this.mainSeq = fields.mainSeq
		this.beginOn = fields.beginOn
		this.nextOn = fields.nextOn
		this.endOn = fields.endOn
		this.onBegin = fields.onBegin
		this.onEnd = fields.onEnd
		this.behaviors = fields.behaviors
		this.tinted = fields.tinted
		this.paints = fields.paints
		this.playsOf = fields.playsOf
		this.stopsOf = fields.stopsOf
		this.endsPlay = fields.endsPlay
		this.replays = fields.replays
		this.layerCount = fields.layerCount
		this.initiallyHidden = fields.initiallyHidden
		this.base = fields.base
		this.slidePx = fields.slidePx
		this.budgets = fields.budgets
	}

	// The active duration of a node with a known simple duration (repeats, auto-reverse, repeatDur, speed and the
	// schedule cap applied); NaN for a container that ends with its children, Infinity for indefinite.
	activeDuration(n: number): number {
		const dur = this.dur[n] ?? Number.NaN

		if (Number.isNaN(dur)) return Number.NaN

		const once = dur * ((this.autoRev[n] ?? 0) === 1 ? 2 : 1)
		let active = once * (this.repeat[n] ?? 1)
		const repeatDur = this.repeatDur[n] ?? Number.NaN

		if (!Number.isNaN(repeatDur)) active = Math.min(active, repeatDur)

		active /= this.speed[n] ?? 1
		active += this.extension[n] ?? 0

		return Number.isFinite(active) ? Math.min(active, this.budgets.scheduleMs) : active
	}
}

function targetShape(target: AnimTarget): number {
	return target.kind === "slide" || target.kind === "sound" ? -1 : target.shape
}

function hexRgba(hex: string): Rgba | undefined {
	return /^[0-9A-Fa-f]{6}$/u.test(hex) ? (Number.parseInt(hex, 16) * 256 + 255) >>> 0 : undefined
}

function colorOf(value: unknown, options: CompileOptions): Rgba | undefined {
	if (typeof value !== "object" || value === null || !("kind" in value)) return undefined

	const color = value as ColorModel

	return options.color?.(color) ?? (color.kind === "srgb" && (color.mods ?? []).length === 0 ? hexRgba(color.rgb) : undefined)
}

// What a p:cmd asks of its medium; any other call plays it.
function mediaCommand(text: string): NonNullable<LayerState["media"]> {
	const command = text.trim()
	const from = /^playFrom\(\s*([\d.]+)\s*\)$/u.exec(command)

	if (from) return { command: "play", atMs: Number(from[1]) * 1000 }

	return { command: command === "stop" ? "stop" : command === "togglePause" ? "toggle" : command === "resume" ? "resume" : "play" }
}

// A size in points ("24pt"), or undefined for any other text.
function pointsOf(text: string): number | undefined {
	const match = /^\s*(-?\d+(?:\.\d+)?)pt\s*$/u.exec(text)

	return match === null ? undefined : Number(match[1])
}

// The value an attribute has unanimated, as an anim's formulas name it; undefined for one with no number to go from.
function restingValue(entry: AttributeEntry | undefined): string | undefined {
	switch (entry?.route) {
		case "transform":
			return entry.channel === "x" || entry.channel === "y" || entry.channel === "w" || entry.channel === "h"
				? `#ppt_${entry.channel}`
				: "0"
		case "opacity":
		case "fontSize":
			return "1"
		default:
			return undefined
	}
}

// `points`: a font size's points beside the factor `val` gives.
interface Keyframe extends TimeAnimateValue {
	readonly points?: number
}

// An anim's value list, or without one the two keyframes its from, to and by stand for: from its start (the attribute's
// own value when it names none) to its end, or to its start plus by. A blank attribute names nothing. A discrete one
// holds each for half its duration, and an end without a start for all of it, as SMIL has it.
function keyframesOf(behavior: Extract<Behavior, { type: "anim" }>, entry: AttributeEntry | undefined): readonly Keyframe[] {
	const given = (value: string | undefined): string | undefined => (value === undefined || value.trim() === "" ? undefined : value)
	const to = given(behavior.to)
	const by = given(behavior.by)

	if (behavior.tavLst.length > 0 || (to === undefined && by === undefined)) return behavior.tavLst

	const from = given(behavior.from)
	const start = from ?? restingValue(entry)
	const discrete = behavior.calcmode === "discrete"
	const last = discrete ? 50000 : 100000

	if (to !== undefined && (start === undefined || (discrete && from === undefined))) return [{ tm: 0, val: to }]
	if (start === undefined) return []
	if (to !== undefined || by === undefined)
		return [
			{ tm: 0, val: start },
			{ tm: last, val: to ?? start }
		]

	const sized = entry?.route === "fontSize"
	const startPoints = sized ? pointsOf(start) : undefined
	const byPoints = sized ? pointsOf(by) : undefined

	// A factor and points add up apart.
	return [
		{ tm: 0, val: start },
		{
			tm: last,
			val: `(${startPoints === undefined ? start : "0"})+(${byPoints === undefined ? by : "0"})`,
			points: (startPoints ?? 0) + (byPoints ?? 0)
		}
	]
}

function trackKind(behavior: Behavior): Track["kind"] {
	switch (behavior.type) {
		case "anim":
			return behavior.valueType === "clr" ? "color" : "value"
		case "animClr":
			return "color"
		case "animMotion":
			return "motion"
		case "animRot":
			return "rotation"
		case "animScale":
			return "scale"
		case "set":
			return "set"
		case "animEffect":
			return "filter"
		case "cmd":
			return "command"
		default:
			return "media"
	}
}

// Scheduling steps one event may take: every node begun, ended and notified a bounded number of times over. A graph
// that needs more (restarts fanning out along node conditions) is refused rather than run on.
function propagationLimit(count: number): number {
	return 64 * count + 65_536
}

// What a click brings forward ranks within this long after it (ms): before anything that begins later.
const BROUGHT_MS = 1e-3

// A node condition that closed a cycle: waits for an event nothing fires, so it never resolves.
const CYCLE: Condition = { key: "\u0000cycle", node: -1, onBegin: true, delay: 0 }

// A p:cTn tmFilter (ECMA-376 §19.5.33; MS-OI29500 2.1.1157: semicolon-separated "t,t'" pairs, both 0..1) appended to
// `out` as flat (t, t') pairs. Nothing is appended for a malformed filter: a pair outside 0..1 or not two numbers, t
// not strictly ascending, or fewer than two pairs.
function parseTimeFilter(source: string, out: number[]): void {
	const pairs = source.split(";")

	if (pairs.length < 2) return

	const start = out.length
	let last = -1

	for (const pair of pairs) {
		const comma = pair.indexOf(",")
		const ts = comma < 0 ? "" : pair.slice(0, comma).trim()
		const vs = comma < 0 ? "" : pair.slice(comma + 1).trim()
		const t = ts === "" ? Number.NaN : Number(ts)
		const v = vs === "" ? Number.NaN : Number(vs)

		if (!(t >= 0 && t <= 1 && v >= 0 && v <= 1) || t <= last) {
			out.length = start

			return
		}

		out.push(t, v)
		last = t
	}
}

// The piecewise-linear time filter of pairs [from, to) of `filters` at `u` (0..1); held flat before the first and
// after the last point.
function timeFiltered(filters: Float64Array, from: number, to: number, u: number): number {
	let t0 = filters[from] ?? 0
	let v0 = filters[from + 1] ?? 0

	if (u <= t0) return v0

	for (let i = from + 2; i < to; i += 2) {
		const t1 = filters[i] ?? 1
		const v1 = filters[i + 1] ?? 1

		if (u <= t1) return v0 + ((v1 - v0) * (u - t0)) / (t1 - t0)

		t0 = t1
		v0 = v1
	}

	return v0
}

// Cycles among the node conditions (tn begin/end references, SMIL syncbases) broken as SMIL 3.0 §5.4.5 "Detecting
// Cycles" does: a change notice that reaches an element already on its propagation path is ignored. The paths are the
// notices a begin or end of each node sends to the nodes whose conditions name it, walked depth-first in document
// order; the condition a notice would reach its path again through never resolves ("Cyclic dependencies in the
// timegraph": the times of a closed cycle stay unresolved). Every propagation an instance runs is then finite.
function breakCycles(count: number, begins: Condition[][], ends: Condition[][]): void {
	const dependents: number[][] = Array.from({ length: count }, () => [])

	for (let n = 0; n < count; n++) {
		for (const list of [begins[n] ?? [], ends[n] ?? []]) {
			for (const c of list) {
				if (c.node < 0) continue

				const at = dependents[c.node] as number[]

				if (at[at.length - 1] !== n) at.push(n)
			}
		}
	}

	// 0 unvisited, 1 on the current path, 2 done.
	const state = new Uint8Array(count)
	const nodes = new Int32Array(count)
	const edges = new Int32Array(count)

	for (let root = 0; root < count; root++) {
		if (state[root] !== 0 || (dependents[root] as number[]).length === 0) continue

		let depth = 0

		nodes[0] = root
		edges[0] = 0
		state[root] = 1

		while (depth >= 0) {
			const from = nodes[depth] as number
			const list = dependents[from] as number[]
			const k = edges[depth] as number

			if (k >= list.length) {
				state[from] = 2
				depth--

				continue
			}

			edges[depth] = k + 1

			const to = list[k] as number

			if (state[to] === 1) {
				for (const conditions of [begins[to] ?? [], ends[to] ?? []])
					for (let c = 0; c < conditions.length; c++) if (conditions[c]?.node === from) conditions[c] = CYCLE
			} else if (state[to] === 0) {
				state[to] = 1
				depth++
				nodes[depth] = to
				edges[depth] = 0
			}
		}
	}
}

// Compiles the slide's timing against its layers. Throws tooLarge/tooDeep past the budgets.
export function compile(slide: SlideNode, layers: LayerIndex, budgets: TimingBudgets, options: CompileOptions = {}): CompiledTimegraph {
	const size = options.slideSize ?? DEFAULT_SLIDE
	const slidePx = { w: size.cx * PX_PER_EMU, h: size.cy * PX_PER_EMU }
	const nodes: TimeNode[] = []
	const parents: number[] = []
	// Per node: 0, or 1 for a p:subTnLst member played from its master's begin, 2 for one played at the next click.
	const subKinds: number[] = []
	const root = slide.timing?.root

	if (root !== undefined) {
		const stack: { node: TimeNode; parent: number; depth: number; sub: number }[] = [{ node: root, parent: -1, depth: 0, sub: 0 }]

		while (stack.length > 0) {
			const item = stack.pop()

			if (item === undefined) break
			if (item.depth >= budgets.depth) tooDeep("time nodes", budgets.depth)
			if (nodes.length >= budgets.nodesPerSlide) tooLarge("time nodes on a slide", budgets.nodesPerSlide)

			const index = nodes.length

			nodes.push(item.node)
			parents.push(item.parent)
			subKinds.push(item.sub)

			const children = item.node.ctn.children
			const subs = item.node.ctn.subTnLst ?? []

			// Sub-nodes after the whole child subtree (document order keeps parents before children).
			for (let k = subs.length - 1; k >= 0; k--) {
				const sub = subs[k]

				if (sub !== undefined)
					stack.push({ node: sub, parent: index, depth: item.depth + 1, sub: sub.ctn.masterRel === "nextClick" ? 2 : 1 })
			}

			for (let k = children.length - 1; k >= 0; k--) {
				const child = children[k]

				if (child !== undefined) stack.push({ node: child, parent: index, depth: item.depth + 1, sub: 0 })
			}
		}
	}

	const count = nodes.length
	const kind = new Uint8Array(count)
	const parent = Int32Array.from(parents)
	const childLists: number[][] = nodes.map(() => [])
	const subLists: number[][] = nodes.map(() => [])
	const nextClick = Uint8Array.from(subKinds, kind => (kind === 2 ? 1 : 0))
	const dur = new Float64Array(count)
	const repeat = new Float64Array(count)
	const repeatDur = new Float64Array(count)
	const autoRev = new Uint8Array(count)
	const speed = new Float64Array(count)
	const accel = new Float64Array(count)
	const decel = new Float64Array(count)
	const filterAt = new Int32Array(count + 1)
	const filterPairs: number[] = []
	const frozen = new Uint8Array(count)
	const restart = new Uint8Array(count)
	const seek = new Uint8Array(count)
	const concurrent = new Uint8Array(count)
	const behaviorIndex = new Int32Array(count).fill(-1)
	const byId = new Map<number, number>()
	let mainSeq = -1

	for (let n = 0; n < count; n++) {
		const node = nodes[n] as TimeNode

		if (!byId.has(node.ctn.id)) byId.set(node.ctn.id, n)

		const p = parent[n] ?? -1

		if (p >= 0) ((subKinds[n] ?? 0) === 0 ? childLists : subLists)[p]?.push(n)
	}

	const condition = (c: TimeCondition, implicitShape: number): Condition => {
		const delay = c.delay === "indefinite" ? Number.POSITIVE_INFINITY : c.delay
		const shape = c.tgtEl === undefined ? implicitShape : targetShape(c.tgtEl)

		if (
			c.tn !== undefined &&
			(c.evt === undefined || c.evt === "onBegin" || c.evt === "begin" || c.evt === "onEnd" || c.evt === "end")
		) {
			return { key: undefined, node: byId.get(c.tn) ?? -1, onBegin: c.evt !== "onEnd" && c.evt !== "end", delay }
		}

		let key: string | undefined

		switch (c.evt) {
			case "onClick":
				key = shape < 0 ? "next" : `click:${String(shape)}`
				break
			case "onDblClick":
				key = `dbl:${String(shape)}`
				break
			case "onMouseOver":
				key = `over:${String(shape)}`
				break
			case "onMouseOut":
				key = `out:${String(shape)}`
				break
			case "onNext":
				key = "next"
				break
			case "onPrev":
				key = "prev"
				break
			case "onMediaBookmark":
				key = `bmk:${String(shape)}:${c.bookmark ?? ""}`
				break
			case "onStopAudio":
				key = "stopAudio"
				break
			case "onEnd":
			case "end":
				key = shape < 0 ? undefined : `mediaEnd:${String(shape)}`
				break
			default:
				key = undefined
		}

		return { key, node: -1, onBegin: true, delay }
	}

	const begins: Condition[][] = []
	const ends: Condition[][] = []
	const nexts: Condition[][] = []

	for (let n = 0; n < count; n++) {
		const node = nodes[n] as TimeNode
		const ctn = node.ctn

		kind[n] = node.kind === "par" ? KIND_PAR : node.kind === "seq" ? KIND_SEQ : node.kind === "excl" ? KIND_EXCL : KIND_BEHAVIOR
		dur[n] = ctn.dur === undefined ? Number.NaN : ctn.dur === "indefinite" ? Number.POSITIVE_INFINITY : Math.max(0, ctn.dur)
		repeat[n] =
			ctn.repeatCount === undefined
				? 1
				: ctn.repeatCount === "indefinite"
					? Number.POSITIVE_INFINITY
					: Math.max(0, ctn.repeatCount) / 1000
		repeatDur[n] = ctn.repeatDur === undefined ? Number.NaN : ctn.repeatDur === "indefinite" ? Number.POSITIVE_INFINITY : ctn.repeatDur
		autoRev[n] = ctn.autoRev === true ? 1 : 0
		speed[n] = ctn.spd === undefined || ctn.spd <= 0 ? 1 : ctn.spd / 100000
		accel[n] = Math.min(1, Math.max(0, (ctn.accel ?? 0) / 100000))
		decel[n] = Math.min(1, Math.max(0, (ctn.decel ?? 0) / 100000))

		// Only behaviours play a filter: one on a container would warp its children's times, which no deck shows.
		if (kind[n] === KIND_BEHAVIOR && ctn.tmFilter !== undefined) parseTimeFilter(ctn.tmFilter, filterPairs)

		filterAt[n + 1] = filterPairs.length
		restart[n] = ctn.restart === "never" ? RESTART_NEVER : ctn.restart === "whenNotActive" ? RESTART_WHEN_NOT_ACTIVE : RESTART_ALWAYS
		seek[n] = ctn.nextAc === "seek" ? 1 : 0
		concurrent[n] = ctn.concurrent === true ? 1 : 0

		const timed = ctn.dur !== undefined || ctn.repeatCount !== undefined || ctn.repeatDur !== undefined || ctn.endCondLst.length > 0

		frozen[n] = ctn.fill === undefined ? (timed ? 0 : 1) : ctn.fill === "remove" ? 0 : 1

		if (ctn.nodeType === "mainSeq" && mainSeq < 0) mainSeq = n

		begins.push(ctn.stCondLst.map(c => condition(c, -1)))
		ends.push(ctn.endCondLst.map(c => condition(c, -1)))

		const next = (ctn.nextCondLst ?? []).map(c => condition(c, -1))

		// A main sequence advances on "next" even when the file names no condition for it.
		if (ctn.nodeType === "mainSeq" && !next.some(c => c.key === "next")) next.push({ key: "next", node: -1, onBegin: true, delay: 0 })

		nexts.push(next)
	}

	breakCycles(count, begins, ends)

	for (let n = 0; n < count; n++) {
		const ctn = (nodes[n] as TimeNode).ctn

		if (ctn.nodeType !== "interactiveSeq" || (nexts[n] ?? []).length > 0) continue

		const steps = childLists[n] ?? []
		const first = begins[steps[0] ?? -1] ?? []
		let clicks = (begins[n] ?? []).filter(c => c.key !== undefined)

		if (clicks.length === 0 && first.length > 0 && first.every(c => c.key !== undefined)) {
			clicks = first
			begins[n] = first

			for (const [k, step] of steps.entries()) {
				if ((begins[step] ?? []).some(c => c.key !== undefined))
					begins[step] = [{ key: undefined, node: -1, onBegin: true, delay: k === 0 ? 0 : Number.POSITIVE_INFINITY }]
			}

			if (ctn.restart === undefined) restart[n] = RESTART_NEVER
		}

		if (clicks.length === 0) continue

		const p = parent[n] ?? -1

		// It waits for its trigger, however soon the rest of the slide's timing is over.
		if (Number.isNaN(dur[p] ?? 0)) dur[p] = Number.POSITIVE_INFINITY

		nexts[n] = clicks
		seek[n] = 1
	}

	const index = (lists: readonly (readonly Condition[])[]): Map<string, number[]> => {
		const out = new Map<string, number[]>()

		lists.forEach((list, n) => {
			for (const c of list) {
				if (c.key === undefined) continue

				const at = out.get(c.key)

				if (at === undefined) out.set(c.key, [n])
				else if (at[at.length - 1] !== n) at.push(n)
			}
		})

		return out
	}
	const listeners = (wantBegin: boolean): Map<number, number[]> => {
		const out = new Map<number, number[]>()

		for (const list of [begins, ends]) {
			list.forEach((conditions, n) => {
				for (const c of conditions) {
					if (c.node < 0 || c.onBegin !== wantBegin) continue

					const at = out.get(c.node)

					if (at === undefined) out.set(c.node, [n])
					else if (!at.includes(n)) at.push(n)
				}
			})
		}

		return out
	}

	// Layers by shape, and the layer's text range.
	const layersOf = new Map<number, number[]>()
	const layerCount = layers.shapes.length

	for (let layer = 0; layer < layerCount; layer++) {
		const shape = layers.shapes[layer] ?? -1
		const at = layersOf.get(shape)

		if (at === undefined) layersOf.set(shape, [layer])
		else at.push(layer)
	}

	const layersFor = (target: AnimTarget): Int32Array => {
		const shape = targetShape(target)
		const candidates = layersOf.get(shape) ?? []

		if (target.kind === "text") {
			const ranged = candidates.filter(layer => {
				const range = layers.ranges?.[layer]

				return range !== undefined && range.unit === target.unit && range.start >= target.start && range.end <= target.end
			})

			if (ranged.length > 0) return Int32Array.from(ranged)
		}

		const whole = candidates.filter(layer => layers.ranges?.[layer] === undefined)

		return Int32Array.from(whole.length > 0 ? whole : candidates.filter(layer => !isRunLayer(layers, layer)))
	}

	// Per iterated node, the time between its elements (ms); NaN until asked.
	const intervals = new Float64Array(count).fill(Number.NaN)
	// The span a node's content plays once from its begin: its own duration, else its children's by their delays.
	const natural = (n: number): number => {
		const own = dur[n] ?? Number.NaN

		if (!Number.isNaN(own)) return Number.isFinite(own) ? own * ((autoRev[n] ?? 0) === 1 ? 2 : 1) * Math.min(repeat[n] ?? 1, 1e6) : 0

		let span = 0

		for (const child of childLists[n] ?? []) {
			const delay = (begins[child] ?? []).find(c => c.key === undefined && c.node < 0 && Number.isFinite(c.delay))?.delay ?? 0
			const childSpan = natural(child)

			span = kind[n] === KIND_SEQ ? span + delay + childSpan : Math.max(span, delay + childSpan)
		}

		return span
	}
	const intervalOf = (n: number): number => {
		const held = intervals[n] ?? Number.NaN

		if (!Number.isNaN(held)) return held

		const interval = nodes[n]?.ctn.iterate?.interval
		// tmPct: a share (1/100,000) of the duration of the effect that is iterated.
		const value =
			interval === undefined ? 0 : "ms" in interval ? Math.max(0, interval.ms) : Math.max(0, interval.pct / 100000) * natural(n)

		intervals[n] = Number.isFinite(value) ? Math.min(value, budgets.scheduleMs) : 0

		return intervals[n] ?? 0
	}

	// Per node, the by-letter or by-word build it plays in (itself or its nearest container with p:iterate), -1 for none.
	const iteratedBy = new Int32Array(count).fill(-1)

	for (let n = 0; n < count; n++) {
		const type = (nodes[n] as TimeNode).ctn.iterate?.type

		iteratedBy[n] = type === "lt" || type === "wd" ? n : (iteratedBy[parent[n] ?? -1] ?? -1)
	}

	// Run layers per shape (by-letter and by-word layers, the drawing run first), in text order.
	const runsOf = new Map<number, number[]>()
	const runs = layers.runs

	for (let layer = 0; layer < layerCount; layer++) {
		if (!isRunLayer(layers, layer)) continue

		const shape = layers.shapes[layer] ?? -1
		const at = runsOf.get(shape)

		if (at === undefined) runsOf.set(shape, [layer])
		else at.push(layer)
	}

	const runInt = (layer: number, field: number): number => runs?.[layer * RUN_INTS + field] ?? -1

	for (const list of runsOf.values())
		list.sort(
			(a, b) => runInt(a, RunInt.PARAGRAPH) - runInt(b, RunInt.PARAGRAPH) || runInt(a, RunInt.LETTER) - runInt(b, RunInt.LETTER)
		)

	// The run layers an iterated behaviour plays on and each one's offset (ms), or undefined when the target has none.
	const iteratedLayers = (target: AnimTarget, n: number): { layers: Int32Array; offsets: Float64Array } | undefined => {
		const build = iteratedBy[n] ?? -1

		if (build < 0 || (target.kind !== "shape" && target.kind !== "text")) return undefined

		const list = runsOf.get(target.shape)

		if (list === undefined) return undefined

		const words = nodes[build]?.ctn.iterate?.type === "wd"
		const backwards = nodes[build]?.ctn.iterate?.backwards === true
		const interval = intervalOf(build)
		// Per paragraph, the ordinal of its first element in the whole text (paragraphs in order).
		const firsts = new Map<number, number>()
		let total = 0

		for (const layer of list) {
			const paragraph = runInt(layer, RunInt.PARAGRAPH)

			if (paragraph < 0) continue
			if (!firsts.has(paragraph)) firsts.set(paragraph, total)

			total += Math.max(0, runInt(layer, words ? RunInt.WORDS : RunInt.LETTERS))
		}

		const chosen = list.filter(layer => {
			const paragraph = runInt(layer, RunInt.PARAGRAPH)
			const range = layers.ranges?.[layer]

			if (paragraph < 0) return target.kind === "shape"
			if (target.kind === "shape") return true
			if (target.unit === "para") return paragraph >= target.start && paragraph <= target.end

			return range !== undefined && range.start >= target.start && range.end <= target.end
		})

		if (!chosen.some(layer => runInt(layer, RunInt.PARAGRAPH) >= 0)) return undefined

		const first = new Float64Array(chosen.length)
		const last = new Float64Array(chosen.length)
		let low = Number.POSITIVE_INFINITY
		let high = Number.NEGATIVE_INFINITY

		chosen.forEach((layer, k) => {
			const paragraph = runInt(layer, RunInt.PARAGRAPH)

			if (paragraph < 0) return

			const ordinal = (firsts.get(paragraph) ?? 0) + Math.max(0, runInt(layer, words ? RunInt.WORD : RunInt.LETTER))
			const units = Math.max(1, runInt(layer, words ? RunInt.WORDS : RunInt.LETTERS))

			first[k] = ordinal
			last[k] = ordinal + units - 1
			low = Math.min(low, ordinal)
			high = Math.max(high, ordinal + units - 1)
		})

		const offsets = new Float64Array(chosen.length)

		chosen.forEach((layer, k) => {
			// The drawing run plays as the first element.
			if (runInt(layer, RunInt.PARAGRAPH) === DRAWING_RUN) return

			offsets[k] = (backwards ? high - (last[k] ?? 0) : (first[k] ?? 0) - low) * interval
		})

		return { layers: Int32Array.from(chosen), offsets }
	}

	const extension = new Float64Array(count)

	const behaviors: CompiledBehavior[] = []
	// Per shape, the command nodes that play and stop its medium.
	const plays = new Map<number, number[]>()
	const stops = new Map<number, number[]>()
	const tracks: Track[] = []
	const firstVisibility = new Int8Array(layerCount).fill(-1)
	const aspect = slidePx.h > 0 ? slidePx.w / slidePx.h : 1
	const formulas = new Map<string, Formula | undefined>()
	const formula = (text: string): Formula | undefined => {
		if (!formulas.has(text)) formulas.set(text, compileFormula(text))

		return formulas.get(text)
	}

	for (let n = 0; n < count; n++) {
		const node = nodes[n] as TimeNode

		if (node.kind !== "behavior") continue

		const behavior = node.behavior
		const target = isMediaBehavior(behavior) ? behavior.target : behavior.common.target
		const attribute = isMediaBehavior(behavior) ? "" : (behavior.common.attrNames[0] ?? "")
		const entry = attributeEntry(attribute)
		const iterated = iteratedLayers(target, n)
		const targets = iterated?.layers ?? layersFor(target)
		let extra: Partial<CompiledBehavior> = {}

		if (iterated !== undefined) {
			let longest = 0

			for (const offset of iterated.offsets) longest = Math.max(longest, offset)

			extension[n] = longest
		}

		switch (behavior.type) {
			case "anim": {
				const keyframes = keyframesOf(behavior, entry)
				const times = new Float64Array(keyframes.length)
				const values = new Float64Array(keyframes.length)
				const points = entry?.route === "fontSize" ? new Float64Array(keyframes.length) : undefined
				const valueFormulas: (Formula | undefined)[] = []
				const fmlas: (Formula | undefined)[] = []
				const strings: (string | undefined)[] = []
				const colors: (Rgba | undefined)[] = []

				keyframes.forEach((tav, k) => {
					times[k] = tav.tm === "indefinite" ? Number.NaN : tav.tm / 100000
					// PowerPoint writes the animation's one formula on its first keyframe.
					fmlas.push(tav.fmla === undefined ? fmlas[k - 1] : formula(tav.fmla))

					const val = tav.val

					values[k] = Number.NaN
					valueFormulas.push(undefined)
					strings.push(undefined)
					colors.push(colorOf(val, options))

					if (points !== undefined) points[k] = tav.points ?? 0

					if (typeof val === "number") values[k] = val
					else if (typeof val === "boolean") values[k] = val ? 1 : 0
					else if (typeof val === "string") {
						const number = Number(val)
						const size = points === undefined ? undefined : pointsOf(val)

						if (points !== undefined && size !== undefined) {
							values[k] = 0
							points[k] = size
						} else if (val.trim() !== "" && Number.isFinite(number)) values[k] = number
						else {
							valueFormulas[k] = formula(val)
							strings[k] = val
						}
					}
				})

				// tm absent on every value spreads them evenly (SMIL keyTimes default).
				if (times.length > 0 && times.every(Number.isNaN))
					for (let k = 0; k < times.length; k++) times[k] = times.length === 1 ? 0 : k / (times.length - 1)

				extra = { times, values, valueFormulas, fmlas, strings, colors, ...(points === undefined ? {} : { points }) }

				break
			}
			case "animClr": {
				const from = colorOf(behavior.from, options)
				const to = colorOf(behavior.to, options)
				const by = colorOf(behavior.by, options)

				extra = {
					...(from === undefined ? {} : { from }),
					...(to === undefined ? {} : { to }),
					...(by === undefined ? {} : { by })
				}

				break
			}
			case "cmd": {
				const media = mediaCommand(behavior.cmd)
				const shape = targetShape(target)

				extra = { media }

				if (shape >= 0 && media.command !== "toggle") {
					const of = media.command === "stop" ? stops : plays
					const at = of.get(shape)

					if (at === undefined) of.set(shape, [n])
					else at.push(n)
				}

				break
			}
			case "audio":
			case "video":
				// It plays on from its begin by itself: the same command for as long as it lasts.
				extra = { media: { command: "play", atMs: 0 } }
				break
			case "set": {
				const to = behavior.to

				extra =
					typeof to === "string"
						? { strings: [to] }
						: typeof to === "number"
							? { values: Float64Array.of(to) }
							: { colors: [colorOf(to, options)] }

				if (entry?.route === "visibility" && typeof to === "string") {
					for (const layer of targets) if (firstVisibility[layer] === -1) firstVisibility[layer] = to === "visible" ? 1 : 0
				}

				break
			}
			case "animMotion":
				if (behavior.path !== undefined) extra = { path: parseMotionPath(behavior.path, aspect, budgets.motionSegments) }
				break
			default:
				break
		}

		behaviorIndex[n] = behaviors.length

		const kindOfTrack = trackKind(behavior)

		behaviors.push({
			node: n,
			kind: kindOfTrack,
			behavior,
			attribute,
			entry,
			fields: colorFields(entry, target.kind),
			layers: targets,
			...extra,
			...(iterated === undefined ? {} : { offsets: iterated.offsets })
		})

		for (const layer of targets) {
			const range =
				layers.ranges?.[layer] ?? (target.kind === "text" ? { unit: target.unit, start: target.start, end: target.end } : undefined)

			tracks.push({ layer, node: node.ctn.id, attribute, kind: kindOfTrack, ...(range === undefined ? {} : { range }) })
		}
	}

	const playsOf = new Map<number, readonly number[]>()
	const stopsOf = new Map<number, readonly number[]>()
	const endsPlay = new Map<string, readonly number[]>()
	const replays = new Map<number, number[]>()

	for (const [shape, playing] of plays) {
		const stopping = stops.get(shape)

		endsPlay.set(`mediaEnd:${String(shape)}`, playing)

		for (const n of playing) {
			for (let at = n, p = parent[at] ?? -1; p >= 0; at = p, p = parent[at] ?? -1) {
				if (kind[p] !== KIND_SEQ || p === mainSeq || (childLists[p] ?? []).at(-1) !== at) continue

				const under = replays.get(p)

				if (under === undefined) replays.set(p, [n])
				else under.push(n)
			}
		}

		if (stopping === undefined) continue

		for (const n of playing) stopsOf.set(n, stopping)
		for (const n of stopping) playsOf.set(n, playing)
	}

	const tinted = behaviors.some(({ behavior, from }) => behavior.type === "animClr" && from === undefined)
		? behaviors.flatMap(({ fields }, k) => (fields.length > 0 ? [k] : []))
		: []
	const initiallyHidden = new Uint8Array(layerCount)

	for (let layer = 0; layer < layerCount; layer++) initiallyHidden[layer] = firstVisibility[layer] === 1 ? 1 : 0

	const base = new Float64Array(layerCount * 4)

	for (let layer = 0; layer < layerCount; layer++) {
		const shapeId = layers.shapes[layer] ?? -1
		const own = layers.boxes
		// A run's own box (its glyphs), else its shape's.
		const box =
			own !== undefined && Number.isFinite(own[layer * 4] ?? Number.NaN)
				? { x: own[layer * 4] ?? 0, y: own[layer * 4 + 1] ?? 0, cx: own[layer * 4 + 2] ?? 0, cy: own[layer * 4 + 3] ?? 0 }
				: (options.geometry?.(shapeId) ?? shapeById(slide.shapes, shapeId)?.xfrm ?? { x: 0, y: 0, cx: size.cx, cy: size.cy })

		base[layer * 4] = (box.x + box.cx / 2) * PX_PER_EMU
		base[layer * 4 + 1] = (box.y + box.cy / 2) * PX_PER_EMU
		base[layer * 4 + 2] = box.cx * PX_PER_EMU
		base[layer * 4 + 3] = box.cy * PX_PER_EMU
	}

	// Main sequence steps: the children a "next" begins (an indefinite delay among their conditions and no other way in).
	let mainSteps = 0

	for (const child of mainSeq < 0 ? [] : (childLists[mainSeq] ?? [])) {
		const conditions = begins[child] ?? []

		const waits = conditions.some(c => c.key === "next" || (c.key === undefined && c.node < 0 && c.delay === Number.POSITIVE_INFINITY))

		if (waits && !conditions.some(c => c.node >= 0)) mainSteps++
	}

	const interactive: { trigger: { slide: typeof slide.ref; id: number }; seq: number }[] = []

	for (let n = 0; n < count; n++) {
		if ((nodes[n] as TimeNode).ctn.nodeType !== "interactiveSeq") continue

		// On the sequence (PowerPoint) or on its first child (LibreOffice).
		const own = nodes[n] as TimeNode
		const click = [...own.ctn.stCondLst, ...(own.ctn.children[0]?.ctn.stCondLst ?? [])].find(
			c => c.evt === "onClick" && c.tgtEl !== undefined
		)
		const shape = click?.tgtEl === undefined ? -1 : targetShape(click.tgtEl)

		if (shape >= 0) interactive.push({ trigger: { slide: slide.ref, id: shape }, seq: interactive.length })
	}

	return new Graph({
		slide: slide.ref,
		mainSteps,
		interactive,
		tracks,
		count,
		kind,
		parent,
		children: childLists.map(list => Int32Array.from(list)),
		subs: subLists.map(list => Int32Array.from(list)),
		nextClick,
		hasNextClick: nextClick.includes(1),
		extension,
		dur,
		repeat,
		repeatDur,
		autoRev,
		speed,
		accel,
		decel,
		filterAt,
		filters: Float64Array.from(filterPairs),
		frozen,
		restart,
		seek,
		concurrent,
		behavior: behaviorIndex,
		begins,
		ends,
		nexts,
		mainSeq,
		beginOn: index(begins),
		nextOn: index(nexts),
		endOn: index(ends),
		onBegin: listeners(true),
		onEnd: listeners(false),
		behaviors,
		tinted,
		paints: options.paints,
		playsOf,
		stopsOf,
		endsPlay,
		replays,
		layerCount,
		initiallyHidden,
		base,
		slidePx,
		budgets
	})
}

// compile() over a TimegraphSource (the slide's timing as the worker resolved it): the worker compiles one to check
// the budgets, the page the one it plays.
export function compileSource(slide: SlideRef, source: TimegraphSource, budgets: TimingBudgets): CompiledTimegraph {
	const boxes = new Map<number, { readonly x: number; readonly y: number; readonly cx: number; readonly cy: number }>()
	const g = source.geometry

	for (let k = 0; k + 4 < g.length; k += 5)
		boxes.set(g[k] ?? 0, { x: g[k + 1] ?? 0, y: g[k + 2] ?? 0, cx: g[k + 3] ?? 0, cy: g[k + 4] ?? 0 })

	const colors = new Map<string, Rgba>(source.colors)
	const node: SlideNode = {
		ref: slide,
		kind: "slide",
		part: "",
		showMasterShapes: true,
		hidden: false,
		shapes: [],
		comments: [],
		revision: 0,
		...(source.timing === undefined ? {} : { timing: source.timing })
	}

	return compile(node, source.layers, budgets, {
		slideSize: source.slideSize,
		geometry: shape => boxes.get(shape),
		color: color => colors.get(JSON.stringify(color)),
		paints: source.paints
	})
}

// --- Instance ---

type LoggedEvent = readonly [TimeEvent, number]

// One layer's non-transform output of a sample. The instance keeps one per layer and clears it each frame; every field
// is always present so the objects keep one shape.
interface SampleState {
	filter: LayerState["filter"] | undefined
	dom: Record<string, number | string | boolean> | undefined
	fontSize: LayerState["fontSize"] | undefined
	media: LayerState["media"] | undefined
}

// The single-valued channels of a layer's state: its medium, each colour and text style, its font size.
const CHANNELS = 8
const Channel = { fill: 0, stroke: 1, textColor: 2, fontWeight: 3, fontStyle: 4, underline: 5, fontSize: 6, media: 7 } as const

function eventKey(event: TimeEvent): string | undefined {
	switch (event.kind) {
		case "next":
			return "next"
		case "prev":
			return "prev"
		case "click":
			return `click:${String(event.shape)}`
		case "dblClick":
			return `dbl:${String(event.shape)}`
		case "hover":
			return `${event.entered ? "over" : "out"}:${String(event.shape)}`
		case "mediaBookmark":
			return `bmk:${String(event.shape)}:${event.bookmark}`
		case "mediaEnd":
			return `mediaEnd:${String(event.shape)}`
		case "slideBegin":
			return undefined
	}
}

class Instance implements TimegraphInstance {
	private readonly graph: Graph
	private log: LoggedEvent[] = []
	// Per node: begin and end in slide ms (NaN unresolved), the index of a sequence's current child, whether it ever began.
	private begin: Float64Array
	private end: Float64Array
	// Per node, from its start on: when it was to begin then (not before `floor`), whatever a click made of its times
	// since; where the click that brought the rest of its step forward ranks (Infinity for none), and the share of its
	// time after that click rank() keeps.
	private readonly started: Float64Array
	private readonly cut: Float64Array
	private readonly share: Float64Array
	// Where the last of what a click brought forward ranks: what starts after that click stands no lower.
	private floor = Number.NEGATIVE_INFINITY
	private current: Int32Array
	private began: Uint8Array
	// A repeating container's simple duration once its children resolve it (NaN otherwise).
	private simple: Float64Array
	private readonly local: Float64Array
	private now = 0
	private step = 0
	// The log index of the event that began each main-sequence step.
	private stepEvents: number[] = []
	// Nodes whose end resolved, read from `head` on (an index, never a shift).
	private readonly queue: number[] = []
	private head = 0
	// Begin notices to node listeners (listener, source, time), sent in order: a chain of node conditions is walked
	// iteratively, never by recursion.
	private readonly notices: number[] = []
	private noticeHead = 0
	// Containers without their own duration whose children's ends changed: measured once each when the ends settle.
	private readonly dirty: number[] = []
	private readonly dirtyFlag: Uint8Array
	// Scheduling steps left in one event's propagation (a hostile graph refuses tooLarge instead of running on).
	private work = 0
	// masterRel="nextClick" sub-nodes waiting for a click: (sub, the begin of its master that armed it) pairs.
	private readonly armed: number[] = []
	private readonly vars = new Float64Array(5)
	private readonly point = new Float64Array(2)
	// The points of the font size animValue() last sampled.
	private points = 0
	// sample()'s scratch, kept across frames: a show samples at display rate, so nothing here is allocated per frame.
	// Per node: active or frozen at the sampled time.
	private readonly alive: Uint8Array
	// Per layer: some track targets it (fixed by the graph), so it is in sample()'s output.
	private readonly used: Uint8Array
	// Per layer: dx, dy, sx, sy, rotation, xshear, yshear, opacity.
	private readonly transform: Float64Array
	private readonly visible: Int8Array
	// Per layer: the rank of the behaviour that last set its visibility / opacity / Channel (the latest begun wins).
	private readonly visibleAt: Float64Array
	private readonly opacityAt: Float64Array
	private readonly channelAt: Float64Array
	// Per layer and transform channel (dx, dy, sx, sy, rotation, xshear, yshear): the value a non-additive anim holds and
	// its rank. SMIL replaces such an animation by the one begun later rather than composing them; motion paths,
	// animRot / animScale and additive anims compose on top.
	private readonly held: Float64Array
	private readonly heldAt: Float64Array
	private readonly states: SampleState[]
	// The behaviours in the order they are sampled: the file's, but Graph.tinted by their rank among their places, so
	// each starts from the colour of those begun before it.
	private readonly order: Int32Array

	constructor(graph: Graph) {
		const layers = graph.layerCount

		this.graph = graph
		this.begin = new Float64Array(graph.count).fill(Number.NaN)
		this.end = new Float64Array(graph.count).fill(Number.NaN)
		this.started = new Float64Array(graph.count)
		this.cut = new Float64Array(graph.count)
		this.share = new Float64Array(graph.count)
		this.current = new Int32Array(graph.count).fill(-1)
		this.began = new Uint8Array(graph.count)
		this.simple = new Float64Array(graph.count).fill(Number.NaN)
		this.local = new Float64Array(graph.count)
		this.dirtyFlag = new Uint8Array(graph.count)
		this.alive = new Uint8Array(graph.count)
		this.used = new Uint8Array(layers)
		this.transform = new Float64Array(layers * 8)
		this.visible = new Int8Array(layers)
		this.visibleAt = new Float64Array(layers)
		this.opacityAt = new Float64Array(layers)
		this.channelAt = new Float64Array(layers * CHANNELS)
		this.held = new Float64Array(layers * 7)
		this.heldAt = new Float64Array(layers * 7)
		this.states = []
		this.order = Int32Array.from(graph.behaviors, (_, k) => k)

		for (const track of graph.tracks) this.used[track.layer] = 1

		for (let layer = 0; layer < layers; layer++) {
			this.states.push({ filter: undefined, dom: undefined, fontSize: undefined, media: undefined })
		}
	}

	// One scheduling step of the current event's propagation.
	private spend(): void {
		if (--this.work < 0) tooLarge("timing propagation steps", propagationLimit(this.graph.count))
	}

	private reset(): void {
		this.begin.fill(Number.NaN)
		this.end.fill(Number.NaN)
		this.current.fill(-1)
		this.began.fill(0)
		this.simple.fill(Number.NaN)
		this.now = 0
		this.floor = Number.NEGATIVE_INFINITY
		this.step = 0
		this.stepEvents = []
		this.queue.length = 0
		this.head = 0
		this.notices.length = 0
		this.noticeHead = 0
		this.armed.length = 0
		for (const n of this.dirty) this.dirtyFlag[n] = 0
		this.dirty.length = 0
	}

	private active(n: number, t: number): boolean {
		const begin = this.begin[n] ?? Number.NaN
		const end = this.end[n] ?? Number.NaN

		return begin <= t && !(end <= t)
	}

	private parentActive(n: number, t: number): boolean {
		const p = this.graph.parent[n] ?? -1

		return p < 0 || this.active(p, t)
	}

	// --- Scheduling ---

	private clear(n: number): void {
		this.begin[n] = Number.NaN
		this.end[n] = Number.NaN
		this.simple[n] = Number.NaN
		this.current[n] = -1

		for (const list of [this.graph.children[n], this.graph.subs[n]])
			for (const child of list ?? []) if (!Number.isNaN(this.begin[child] ?? Number.NaN)) this.clear(child)
	}

	// The earliest begin `n`'s delay conditions give relative to `origin`, or NaN when none is a plain delay.
	private timedBegin(n: number, origin: number): number {
		let best = Number.NaN

		for (const c of this.graph.begins[n] ?? []) {
			if (c.key !== undefined || c.node >= 0 || !Number.isFinite(c.delay)) continue

			const at = origin + c.delay

			if (!(at >= best)) best = at
		}

		// A node with no conditions at all begins with its parent (or after its predecessor in a sequence).
		if ((this.graph.begins[n] ?? []).length === 0) best = origin

		return best
	}

	private start(n: number, at: number): void {
		const g = this.graph

		this.spend()
		this.clear(n)
		this.begin[n] = at
		this.started[n] = Math.max(at, this.floor)
		this.cut[n] = Number.POSITIVE_INFINITY
		this.began[n] = 1

		const p = g.parent[n] ?? -1

		// An exclusive container plays one child at a time.
		if (p >= 0 && g.kind[p] === KIND_EXCL) {
			for (const sibling of g.children[p] ?? []) if (sibling !== n && this.active(sibling, at)) this.finish(sibling, at)
		}

		const active = g.activeDuration(n)

		if (!Number.isNaN(active)) {
			this.end[n] = at + active

			if (Number.isFinite(active)) this.queue.push(n)
		}

		// A stop ends the play commands on its medium, one still to come included.
		for (const play of g.playsOf.get(n) ?? []) if (this.active(play, at)) this.finish(play, at)

		for (const stop of g.stopsOf.get(n) ?? []) {
			const when = this.begin[stop] ?? Number.NaN

			if (when > at && this.active(n, when)) this.finish(n, when)
		}

		const children = g.children[n] ?? []

		if (g.kind[n] === KIND_SEQ) {
			const first = children[0]

			if (first !== undefined) {
				this.current[n] = 0

				const when = this.timedBegin(first, at)

				if (!Number.isNaN(when)) this.start(first, when)
			}
		} else if (g.kind[n] !== KIND_BEHAVIOR) {
			for (const child of children) {
				const when = this.timedBegin(child, at)

				if (!Number.isNaN(when)) this.start(child, when)
			}
		}

		// Sub-nodes: from this begin by their delays, or armed for the next click.
		for (const sub of g.subs[n] ?? []) {
			if (g.nextClick[sub] === 1) {
				this.armed.push(sub, at)

				continue
			}

			const when = this.timedBegin(sub, at)

			if (!Number.isNaN(when)) this.start(sub, when)
		}

		if (Number.isNaN(active) && g.kind[n] !== KIND_BEHAVIOR) this.containerChanged(n)

		for (const listener of g.onBegin.get(n) ?? []) this.notices.push(listener, n, at)
	}

	// Where behaviour node `n`, its element `offset` later, stands among those begun: its begin, but what a click brought
	// forward right after that click, in its order.
	private rank(n: number, offset: number): number {
		const at = (this.started[n] ?? 0) + offset
		const cut = this.cut[n] ?? Number.POSITIVE_INFINITY

		return at <= cut ? at : cut + (at - cut) * (this.share[n] ?? 0)
	}

	// A click at `t`: the sub-nodes armed by masters that began before it begin by their delays from it.
	private click(t: number): void {
		const g = this.graph
		const armed = this.armed
		let kept = 0

		for (let k = 0; k + 1 < armed.length; k += 2) {
			const sub = armed[k] as number
			const at = armed[k + 1] as number
			const master = g.parent[sub] ?? -1

			// Its master began again (or was cleared) since: that begin armed it anew.
			if (this.begin[master] !== at) continue

			if (at >= t) {
				armed[kept++] = sub
				armed[kept++] = at

				continue
			}

			const when = this.timedBegin(sub, t)

			if (!Number.isNaN(when)) this.start(sub, when)
		}

		armed.length = kept
	}

	// A listener of `source`'s begin or end at `time`.
	private nodeEvent(listener: number, source: number, onBegin: boolean, time: number): void {
		const g = this.graph

		this.spend()

		if (!Number.isFinite(time)) return

		for (const c of g.begins[listener] ?? []) {
			if (c.node === source && c.onBegin === onBegin && Number.isFinite(c.delay) && this.parentActive(listener, time)) {
				if (!this.active(listener, time + c.delay) || g.restart[listener] === RESTART_ALWAYS) this.start(listener, time + c.delay)

				return
			}
		}

		for (const c of g.ends[listener] ?? []) {
			if (c.node === source && c.onBegin === onBegin && Number.isFinite(c.delay) && this.active(listener, time + c.delay)) {
				this.finish(listener, time + c.delay)

				return
			}
		}
	}

	// Ends `n` at `at`: children still playing end with it, children not begun by then are unscheduled.
	private finish(n: number, at: number): void {
		const g = this.graph
		const begin = this.begin[n] ?? Number.NaN

		if (Number.isNaN(begin)) return

		this.spend()
		this.end[n] = Math.max(begin, at)

		for (const child of g.children[n] ?? []) {
			const childBegin = this.begin[child] ?? Number.NaN

			if (Number.isNaN(childBegin)) continue

			const childEnd = this.end[child] ?? Number.NaN

			if (childBegin >= at) this.clear(child)
			else if (!(childEnd <= at)) this.finish(child, at)
		}

		this.queue.push(n)
	}

	// A container without its own duration ends when every begun child has ended.
	private containerChanged(n: number): void {
		const g = this.graph

		if (g.kind[n] === KIND_BEHAVIOR || !Number.isNaN(g.activeDuration(n)) || Number.isNaN(this.begin[n] ?? Number.NaN)) return

		let last = this.begin[n] ?? 0

		if (g.kind[n] === KIND_SEQ) {
			const children = g.children[n] ?? []
			const index = this.current[n] ?? -1

			// A sequence ends after its last child.
			if (children.length > 0 && index < children.length - 1) return

			const child = children[children.length - 1]

			if (child !== undefined) {
				const end = this.end[child] ?? Number.NaN

				if (Number.isNaN(end) || Number.isNaN(this.begin[child] ?? Number.NaN)) return

				last = end
			}
		} else {
			for (const child of g.children[n] ?? []) {
				const childBegin = this.begin[child] ?? Number.NaN

				if (Number.isNaN(childBegin)) {
					// A child that will begin by its delay holds the container open.
					if (!Number.isNaN(this.timedBegin(child, this.begin[n] ?? 0))) return

					continue
				}

				const end = this.end[child] ?? Number.NaN

				if (Number.isNaN(end) || end === Number.POSITIVE_INFINITY) return

				last = Math.max(last, end)
			}
		}

		const begin = this.begin[n] ?? 0
		let end = last

		// A repeating container repeats what its children play (its simple duration).
		if ((g.repeat[n] ?? 1) !== 1 || (g.autoRev[n] ?? 0) === 1 || !Number.isNaN(g.repeatDur[n] ?? Number.NaN)) {
			const simple = last - begin
			let active = simple * ((g.autoRev[n] ?? 0) === 1 ? 2 : 1) * (g.repeat[n] ?? 1)
			const repeatDur = g.repeatDur[n] ?? Number.NaN

			if (!Number.isNaN(repeatDur)) active = Math.min(active, repeatDur)
			if (Number.isFinite(active)) active = Math.min(active, g.budgets.scheduleMs)

			this.simple[n] = simple
			end = simple > 0 ? begin + active : last
		}

		if (this.end[n] === end) return

		this.end[n] = end

		if (Number.isFinite(end)) this.queue.push(n)
	}

	// Begin notices first, then ends that resolved (the next child of a sequence, end listeners), then the containers
	// those ends left to measure, until nothing changes.
	private drain(): void {
		const g = this.graph

		for (;;) {
			if (this.noticeHead < this.notices.length) {
				const listener = this.notices[this.noticeHead] as number
				const source = this.notices[this.noticeHead + 1] as number
				const time = this.notices[this.noticeHead + 2] as number

				this.noticeHead += 3

				if (this.noticeHead === this.notices.length) {
					this.notices.length = 0
					this.noticeHead = 0
				}

				this.nodeEvent(listener, source, true, time)

				continue
			}

			if (this.head >= this.queue.length) {
				this.queue.length = 0
				this.head = 0

				const container = this.dirty.pop()

				if (container === undefined) return

				this.dirtyFlag[container] = 0
				this.containerChanged(container)

				continue
			}

			const n = this.queue[this.head++] as number
			const p = g.parent[n] ?? -1
			const end = this.end[n] ?? Number.NaN

			if (p >= 0 && Number.isFinite(end)) {
				if (g.kind[p] === KIND_SEQ) {
					const children = g.children[p] ?? []
					const index = this.current[p] ?? -1

					if (children[index] === n && index + 1 < children.length) {
						const next = children[index + 1] as number
						const when = this.timedBegin(next, end)

						if (!Number.isNaN(when)) {
							this.current[p] = index + 1
							this.start(next, when)
						}
					}
				}

				if (g.kind[p] === KIND_SEQ) this.containerChanged(p)
				else if (this.dirtyFlag[p] === 0) {
					this.dirtyFlag[p] = 1
					this.dirty.push(p)
				}
			}

			for (const listener of g.onEnd.get(n) ?? []) this.nodeEvent(listener, n, false, this.end[n] ?? Number.NaN)
		}
	}

	// The subtree of `n` has something timed still to play after `t`.
	private running(n: number, t: number): boolean {
		const begin = this.begin[n] ?? Number.NaN

		if (Number.isNaN(begin)) return false
		if (begin > t) return true

		const end = this.end[n] ?? Number.NaN

		if (Number.isFinite(end) && end > t) return true

		for (const child of this.graph.children[n] ?? []) if (this.running(child, t)) return true

		return false
	}

	// Seeks the subtree of `n` to its end at `t` (nextAc="seek"): every scheduled time moves back by the same amount.
	private seekToEnd(n: number, t: number): void {
		let latest = t
		const visit = (node: number, f: (node: number) => void): void => {
			if (Number.isNaN(this.begin[node] ?? Number.NaN)) return

			f(node)

			for (const child of this.graph.children[node] ?? []) visit(child, f)
			for (const sub of this.graph.subs[node] ?? []) visit(sub, f)
		}

		visit(n, node => {
			const begin = this.begin[node] ?? Number.NaN
			const end = this.end[node] ?? Number.NaN

			if (begin > latest) latest = begin
			if (Number.isFinite(end) && end > latest) latest = end
		})

		const shift = latest - t

		if (shift <= 0) return

		const armed = this.armed

		for (let k = 0; k + 1 < armed.length; k += 2) {
			const master = this.graph.parent[armed[k] as number] ?? -1

			if (this.begin[master] === armed[k + 1] && this.within(master, n)) armed[k + 1] = (armed[k + 1] as number) - shift
		}

		const stops: number[] = []
		const cut = Math.max(t, this.floor)

		this.floor = cut + BROUGHT_MS

		visit(n, node => {
			const begin = this.begin[node] ?? 0

			this.begin[node] = begin - shift

			const end = this.end[node] ?? Number.NaN

			if (Number.isFinite(end)) this.end[node] = end - shift

			if (this.cut[node] === Number.POSITIVE_INFINITY) {
				this.cut[node] = cut
				this.share[node] = BROUGHT_MS / shift
			}

			if (begin > t && this.graph.playsOf.has(node)) stops.push(node)
		})

		for (const stop of stops) for (const play of this.graph.playsOf.get(stop) ?? []) if (this.active(play, t)) this.finish(play, t)

		this.queue.push(n)
	}

	// `n` is `ancestor` or under it.
	private within(n: number, ancestor: number): boolean {
		let at = n

		while (at > ancestor) at = this.graph.parent[at] ?? -1

		return at === ancestor
	}

	// The current child of an active sequence at `t`, begun and still playing.
	private playing(seq: number, t: number): number | undefined {
		const child = this.graph.children[seq]?.[this.current[seq] ?? -1]

		return child !== undefined && this.active(seq, t) && this.running(child, t) ? child : undefined
	}

	// "next" (or a shape click) on an active sequence.
	private advance(seq: number, t: number, logIndex: number): void {
		const g = this.graph
		const children = g.children[seq] ?? []
		const index = this.current[seq] ?? -1
		const child = children[index]
		const pending = child !== undefined && Number.isNaN(this.begin[child] ?? Number.NaN)
		const playing = this.playing(seq, t)

		if (playing !== undefined) {
			if (g.seek[seq] === 1) {
				this.seekToEnd(playing, t)

				return
			}

			if (g.concurrent[seq] !== 1) this.finish(playing, t)
		}

		// The current child waits for this event, or the one after it.
		const target = pending ? index : index + 1
		const next = children[target]

		if (next === undefined) {
			if (seq === g.mainSeq) {
				this.step = g.mainSteps + 1
				this.stepEvents.push(logIndex)
			}

			return
		}

		this.current[seq] = target
		this.start(next, t)

		if (seq === g.mainSeq) {
			this.step++
			this.stepEvents.push(logIndex)
		}
	}

	private apply(event: TimeEvent, t: number, logIndex: number): void {
		const g = this.graph

		this.now = Math.max(this.now, t)
		this.work = propagationLimit(g.count)

		if (event.kind === "slideBegin") {
			if (g.count > 0) this.start(0, t)
			this.drain()

			return
		}

		const key = eventKey(event)

		if (key === undefined) return

		// Ends first: "until next click" ends with the click that also begins the next step.
		for (const n of g.endOn.get(key) ?? []) {
			if (!this.active(n, t)) continue

			const c = (g.ends[n] ?? []).find(condition => condition.key === key)

			this.finish(n, t + (c !== undefined && Number.isFinite(c.delay) ? c.delay : 0))
		}

		for (const n of g.endsPlay.get(key) ?? []) if (this.active(n, t)) this.finish(n, t)

		// A play command under a trigger clicked again does not hold its sequence: the click begins it anew.
		for (const seq of g.beginOn.get(key) ?? []) {
			if (g.restart[seq] === RESTART_NEVER) continue

			for (const n of g.replays.get(seq) ?? []) if (this.active(n, t)) this.finish(n, t)
		}

		this.drain()

		// After-effects waiting for this click (dim, hide on next click) begin with it, unless it only finishes the step.
		if (key === "next" && this.armed.length > 0 && !(g.seek[g.mainSeq] === 1 && this.playing(g.mainSeq, t) !== undefined)) {
			this.click(t)
			this.drain()
		}

		const advanced = new Set<number>()

		for (const seq of g.nextOn.get(key) ?? []) {
			if (!this.active(seq, t)) continue

			advanced.add(seq)
			this.advance(seq, t, logIndex)
		}

		this.drain()

		for (const n of g.beginOn.get(key) ?? []) {
			if (advanced.has(n) || !this.parentActive(n, t)) continue

			const p = g.parent[n] ?? -1

			// A sequence's child begins by its event only in its turn.
			if (p >= 0 && g.kind[p] === KIND_SEQ && (g.children[p] ?? [])[this.current[p] ?? -1] !== n) continue

			if (this.active(n, t)) {
				if (g.restart[n] !== RESTART_ALWAYS) continue
			} else if (g.restart[n] === RESTART_NEVER && this.began[n] === 1) {
				continue
			}

			const c = (g.begins[n] ?? []).find(condition => condition.key === key)

			this.start(n, t + (c !== undefined && Number.isFinite(c.delay) ? c.delay : 0))
		}

		this.drain()
	}

	private replay(log: readonly LoggedEvent[]): void {
		this.reset()
		this.log = []

		for (const [event, at] of log) {
			this.log.push([event, at])
			this.apply(event, at, this.log.length - 1)
		}

		this.arrange()
	}

	// Graph.tinted by rank (ties in the file's order), in the places they hold in `order`.
	private arrange(): void {
		const tinted = this.graph.tinted

		if (tinted.length < 2) return

		const rankOf = (k: number): number => this.rank(this.graph.behaviors[k]?.node ?? -1, 0)

		;[...tinted]
			.sort((a, b) => rankOf(a) - rankOf(b))
			.forEach((k, at) => {
				this.order[tinted[at] as number] = k
			})
	}

	fire(event: TimeEvent, atMs: number): void {
		const g = this.graph

		if (event.kind === "prev") {
			const from = this.stepEvents[this.stepEvents.length - 1]

			if (from === undefined) return

			this.replay(this.log.slice(0, from))
			this.now = Math.max(this.now, atMs)

			return
		}

		const key = eventKey(event)

		// Events nothing listens for are not kept (hover over a shape without a trigger).
		if (
			key !== undefined &&
			!g.beginOn.has(key) &&
			!g.nextOn.has(key) &&
			!g.endOn.has(key) &&
			!g.endsPlay.has(key) &&
			!(key === "next" && g.hasNextClick)
		)
			return
		if (this.log.length >= g.budgets.eventsPerShow) tooLarge("timing events", g.budgets.eventsPerShow)

		this.log.push([event, atMs])
		this.apply(event, atMs, this.log.length - 1)
		this.arrange()
	}

	// --- Sampling ---

	// The simple-time progress of behaviour node `n` at `t`, 0..1, or NaN when it has no effect at `t`. `offset`: the
	// element of a by-letter or by-word build begins this long after the behaviour.
	private progress(n: number, t: number, alive: Uint8Array, offset: number): number {
		const g = this.graph
		const begin = this.begin[n] ?? Number.NaN

		if (Number.isNaN(begin) || alive[n] !== 1) return Number.NaN

		const end = this.end[n] ?? Number.NaN
		let at = (Number.isFinite(end) ? Math.min(t, end) : t) - offset

		// The element has not begun (or the build ended before it did).
		if (begin > at || begin > t) return Number.NaN

		const extension = g.extension[n] ?? 0

		if (extension > 0) {
			// The element's own active interval within the build's.
			const own = begin + g.activeDuration(n) - extension

			if (at > own) {
				// An element whose interval ended holds its end value only when the behaviour freezes.
				if (g.frozen[n] !== 1) return Number.NaN

				at = own
			}
		}

		const local = (at - begin) * (g.speed[n] ?? 1)
		const dur = g.dur[n] ?? Number.NaN

		// No simple duration (a set, or indefinite): the start value holds; a zero duration is at its end at once.
		if (dur === 0) return 1
		if (!(dur > 0) || !Number.isFinite(dur)) return 0

		const period = dur * ((g.autoRev[n] ?? 0) === 1 ? 2 : 1)
		let within = local % period

		// At the very end of the last repetition the value is the end of that repetition, not the start of the next.
		if (within === 0 && local > 0) within = period

		let u = within / dur

		if (u > 1) u = 2 - u

		const eased = ease(Math.min(1, Math.max(0, u)), g.accel[n] ?? 0, g.decel[n] ?? 0)
		const from = g.filterAt[n] ?? 0
		const to = g.filterAt[n + 1] ?? 0

		// The time filter warps the eased simple time.
		return to > from ? timeFiltered(g.filters, from, to, eased) : eased
	}

	sample(tMs: number): LayerState[] {
		const g = this.graph
		const t = tMs
		const alive = this.alive
		// Per node, the time its children see: its parent's, folded into the current repetition of a repeating container.
		const local = this.local

		alive.fill(0)

		// Active, or ended with fill and every ancestor active or frozen (document order puts parents first).
		for (let n = 0; n < g.count; n++) {
			const p = g.parent[n] ?? -1
			const x = p < 0 ? t : (local[p] ?? t)

			local[n] = x

			if (p >= 0 && alive[p] !== 1) continue

			const begin = this.begin[n] ?? Number.NaN

			if (Number.isNaN(begin) || begin > x) continue

			const end = this.end[n] ?? Number.NaN

			alive[n] = !(end <= x) || g.frozen[n] === 1 ? 1 : 0

			const simple = this.simple[n] ?? Number.NaN

			if (simple > 0 && Number.isFinite(simple)) {
				const elapsed = (Number.isFinite(end) ? Math.min(x, end) : x) - begin
				const period = simple * ((g.autoRev[n] ?? 0) === 1 ? 2 : 1)
				let within = elapsed % period

				if (within === 0 && elapsed > 0) within = period
				if (within > simple) within = 2 * simple - within

				local[n] = begin + within
			}
		}

		const layers = g.layerCount
		const used = this.used
		const transform = this.transform
		const visible = this.visible
		const visibleAt = this.visibleAt
		const opacityAt = this.opacityAt
		const held = this.held
		const heldAt = this.heldAt
		const states = this.states

		transform.fill(0)
		visibleAt.fill(Number.NEGATIVE_INFINITY)
		opacityAt.fill(Number.NEGATIVE_INFINITY)
		this.channelAt.fill(Number.NEGATIVE_INFINITY)
		heldAt.fill(Number.NEGATIVE_INFINITY)

		for (let layer = 0; layer < layers; layer++) {
			const state = states[layer] as SampleState

			transform[layer * 8 + 2] = 1
			transform[layer * 8 + 3] = 1
			transform[layer * 8 + 7] = 1
			visible[layer] = g.initiallyHidden[layer] === 1 ? 0 : 1
			state.filter = undefined
			state.dom = undefined
			state.fontSize = undefined
			state.media = undefined
		}

		for (const at of this.order) {
			const compiled = g.behaviors[at] as CompiledBehavior
			const n = compiled.node
			const p = g.parent[n] ?? -1
			const x = p < 0 ? t : (local[p] ?? t)
			const offsets = compiled.offsets
			let u = offsets === undefined ? this.progress(n, x, alive, 0) : 0

			if (Number.isNaN(u)) continue

			const behavior = compiled.behavior
			const layerList = compiled.layers

			for (let k = 0; k < layerList.length; k++) {
				const layer = layerList[k] as number
				const offset = offsets?.[k] ?? 0

				if (offsets !== undefined) {
					u = this.progress(n, x, alive, offset)

					if (Number.isNaN(u)) continue
				}

				const rank = this.rank(n, offset)
				const o = layer * 8
				const state = states[layer] as SampleState

				switch (behavior.type) {
					case "set":
					case "anim": {
						const value = behavior.type === "set" ? this.setValue(compiled) : this.animValue(compiled, u, layer)

						this.assign(compiled, layer, value, rank, transform, visible, visibleAt, opacityAt, state)

						break
					}
					case "animClr": {
						for (const field of compiled.fields) {
							const color = this.colorAt(compiled, compiled.from ?? this.underlying(state, layer, field), u)

							if (color !== undefined && this.takes(layer, field, rank)) (state.dom ??= {})[field] = color
						}

						break
					}
					case "animMotion": {
						if (compiled.path === undefined) break

						pointAt(compiled.path, u, this.point)
						transform[o] = (transform[o] ?? 0) + (this.point[0] ?? 0) * g.slidePx.w
						transform[o + 1] = (transform[o + 1] ?? 0) + (this.point[1] ?? 0) * g.slidePx.h

						break
					}
					case "animRot": {
						const from = behavior.from ?? 0
						const delta = behavior.by ?? (behavior.to === undefined ? 0 : behavior.to - from)

						transform[o + 4] = (transform[o + 4] ?? 0) + (from + delta * u) / 60000

						break
					}
					case "animScale": {
						const scale = (axis: "x" | "y"): number => {
							if (behavior.by !== undefined) return 1 + (behavior.by[axis] / 100000 - 1) * u

							const from = behavior.from === undefined ? 1 : behavior.from[axis] / 100000
							const to = behavior.to === undefined ? 1 : behavior.to[axis] / 100000

							return from + (to - from) * u
						}

						transform[o + 2] = (transform[o + 2] ?? 1) * scale("x")
						transform[o + 3] = (transform[o + 3] ?? 1) * scale("y")

						break
					}
					case "animEffect": {
						if (behavior.filter === undefined) break

						state.filter = { name: behavior.filter, progress: u, reverse: behavior.transition === "out" }

						// An entrance filter shows the shape while it plays.
						if (behavior.transition === "in" && rank >= (visibleAt[layer] ?? 0)) {
							visible[layer] = 1
							visibleAt[layer] = rank
						}

						break
					}
					case "cmd":
					case "audio":
					case "video":
						if (compiled.media !== undefined && this.takes(layer, "media", rank))
							state.media = { ...compiled.media, activation: (this.started[n] ?? 0) + offset }
						break
				}
			}
		}

		for (let i = 0; i < heldAt.length; i++) {
			if (heldAt[i] === Number.NEGATIVE_INFINITY) continue

			const channel = i % 7
			const o = ((i - channel) / 7) * 8 + channel
			const value = held[i] ?? 0

			// Scale channels multiply, the others add.
			transform[o] = channel === 2 || channel === 3 ? (transform[o] ?? 1) * value : (transform[o] ?? 0) + value
		}

		const out: LayerState[] = []

		for (let layer = 0; layer < layers; layer++) {
			if (used[layer] !== 1) continue

			const o = layer * 8
			const state = states[layer] as SampleState
			const dom = state.dom

			out.push({
				layer,
				visible: visible[layer] === 1,
				opacity: Math.min(1, Math.max(0, transform[o + 7] ?? 1)),
				matrix: this.matrix(layer, transform),
				...(state.filter === undefined ? {} : { filter: state.filter }),
				...(dom === undefined ? {} : { dom: dom as NonNullable<LayerState["dom"]> }),
				...(state.fontSize === undefined ? {} : { fontSize: state.fontSize }),
				...(state.media === undefined ? {} : { media: state.media })
			})
		}

		return out
	}

	// Whether a behaviour of `rank` holds a layer's channel: none begun later has it.
	private takes(layer: number, channel: keyof typeof Channel, rank: number): boolean {
		const i = layer * CHANNELS + Channel[channel]

		if (!(rank >= (this.channelAt[i] ?? 0))) return false

		this.channelAt[i] = rank

		return true
	}

	// The colour an animation without a start begins from: the one sampled so far, else the layer's own.
	private underlying(state: SampleState, layer: number, field: ColorField): Rgba | undefined {
		const sampled = state.dom?.[field]

		if (typeof sampled === "number") return sampled

		const own = this.graph.paints?.[layer * LAYER_PAINTS + Channel[field]] ?? Number.NaN

		return Number.isNaN(own) ? undefined : own
	}

	// An animClr's colour at progress `u` from `from`, or undefined when it leaves the layer as it is.
	private colorAt(compiled: CompiledBehavior, from: Rgba | undefined, u: number): Rgba | undefined {
		const behavior = compiled.behavior

		if (behavior.type !== "animClr") return undefined

		const to = compiled.to

		if (to !== undefined)
			return from === undefined ? to : behavior.clrSpc === "hsl" ? lerpHsl(from, to, u, behavior.dir ?? "cw") : lerpRgb(from, to, u)
		if (behavior.by === undefined) return compiled.from
		if (from === undefined) return undefined
		if (!("kind" in behavior.by)) return byHsl(from, behavior.by, u)

		return compiled.by === undefined ? undefined : byRgb(from, compiled.by, u)
	}

	private setValue(compiled: CompiledBehavior): number | string | Rgba | undefined {
		return compiled.strings?.[0] ?? compiled.values?.[0] ?? compiled.colors?.[0]
	}

	// The anim's value at progress `u`: keyframes interpolated (or held, calcmode discrete), each formula evaluated with
	// the layer's geometry, the keyframe's fmla applied with $ = the interpolated value. A font size's points are left in
	// this.points.
	private animValue(compiled: CompiledBehavior, u: number, layer: number): number | string | undefined {
		const times = compiled.times
		const values = compiled.values

		if (times === undefined || values === undefined || times.length === 0) return undefined

		const behavior = compiled.behavior

		if (behavior.type !== "anim") return undefined

		const g = this.graph
		const vars = this.vars

		vars[VAR_X] = (g.base[layer * 4] ?? 0) / g.slidePx.w
		vars[VAR_Y] = (g.base[layer * 4 + 1] ?? 0) / g.slidePx.h
		vars[VAR_W] = (g.base[layer * 4 + 2] ?? 0) / g.slidePx.w
		vars[VAR_H] = (g.base[layer * 4 + 3] ?? 0) / g.slidePx.h

		let k = 0

		while (k + 1 < times.length && (times[k + 1] ?? 0) <= u) k++

		const valueAt = (index: number): number => {
			const number = values[index] ?? Number.NaN

			if (!Number.isNaN(number)) return number

			const formula = compiled.valueFormulas?.[index]

			vars[VAR_VALUE] = 0

			return formula === undefined ? Number.NaN : formula(vars)
		}

		if (behavior.valueType === "str" || (compiled.strings?.[k] !== undefined && compiled.valueFormulas?.[k] === undefined)) {
			return compiled.strings?.[k]
		}

		const a = valueAt(k)
		const next = k + 1 < times.length ? k + 1 : k
		const span = (times[next] ?? 1) - (times[k] ?? 0)
		const f = next === k || span <= 0 || behavior.calcmode === "discrete" ? 0 : (u - (times[k] ?? 0)) / span
		const value = next === k ? a : a + (valueAt(next) - a) * Math.min(1, Math.max(0, f))
		const fmla = compiled.fmlas?.[k]
		const points = compiled.points

		if (points !== undefined) this.points = (points[k] ?? 0) + ((points[next] ?? 0) - (points[k] ?? 0)) * Math.min(1, Math.max(0, f))
		if (fmla === undefined) return value

		vars[VAR_VALUE] = value

		return fmla(vars)
	}

	private assign(
		compiled: CompiledBehavior,
		layer: number,
		value: number | string | Rgba | undefined,
		rank: number,
		transform: Float64Array,
		visible: Int8Array,
		visibleAt: Float64Array,
		opacityAt: Float64Array,
		state: SampleState
	): void {
		if (value === undefined) return

		const g = this.graph
		const entry = compiled.entry
		const o = layer * 8

		switch (entry?.route) {
			case "visibility":
				if (rank >= (visibleAt[layer] ?? 0)) {
					visible[layer] = value === "hidden" || value === 0 ? 0 : 1
					visibleAt[layer] = rank
				}
				break
			case "opacity": {
				const number = typeof value === "number" ? value : Number(value)

				if (Number.isFinite(number) && rank >= (opacityAt[layer] ?? 0)) {
					transform[o + 7] = number
					opacityAt[layer] = rank
				}

				break
			}
			case "transform": {
				const number = typeof value === "number" ? value : Number(value)

				if (!Number.isFinite(number)) break

				let channel: number
				let amount: number

				switch (entry.channel) {
					case "x":
						channel = 0
						amount = number * g.slidePx.w - (g.base[layer * 4] ?? 0)
						break
					case "y":
						channel = 1
						amount = number * g.slidePx.h - (g.base[layer * 4 + 1] ?? 0)
						break
					case "w": {
						const base = g.base[layer * 4 + 2] ?? 0

						if (base <= 0) return

						channel = 2
						amount = (number * g.slidePx.w) / base
						break
					}
					case "h": {
						const base = g.base[layer * 4 + 3] ?? 0

						if (base <= 0) return

						channel = 3
						amount = (number * g.slidePx.h) / base
						break
					}
					case "rotation":
						channel = 4
						amount = number
						break
					case "xshear":
						channel = 5
						amount = number
						break
					case "yshear":
						channel = 6
						amount = number
						break
					default:
						return
				}

				const behavior = compiled.behavior
				const additive = "common" in behavior ? behavior.common.additive : undefined

				if (additive === "sum" || additive === "mult") {
					transform[o + channel] =
						channel === 2 || channel === 3 ? (transform[o + channel] ?? 1) * amount : (transform[o + channel] ?? 0) + amount
				} else {
					const i = layer * 7 + channel

					if (rank >= (this.heldAt[i] ?? 0)) {
						this.held[i] = amount
						this.heldAt[i] = rank
					}
				}

				break
			}
			case "fontSize": {
				const size = typeof value === "string" ? pointsOf(value) : undefined
				const scale = size === undefined ? Number(value) : 0

				if (Number.isFinite(scale) && this.takes(layer, "fontSize", rank))
					state.fontSize = { scale, points: size ?? (compiled.points === undefined ? 0 : this.points) }

				break
			}
			case "dom":
				this.domValue(compiled, entry, layer, rank, state, value)
				break
			default:
				break
		}
	}

	private domValue(
		compiled: CompiledBehavior,
		entry: AttributeEntry,
		layer: number,
		rank: number,
		state: SampleState,
		value: number | string
	): void {
		const dom = (state.dom ??= {})

		switch (entry.dom) {
			case "fill":
			case "stroke":
			case "textColor":
			case "dim":
				if (typeof value === "number") for (const field of compiled.fields) if (this.takes(layer, field, rank)) dom[field] = value
				break
			case "fontWeight":
				if (this.takes(layer, "fontWeight", rank))
					dom["fontWeight"] = value === "bold" ? 700 : value === "normal" ? 400 : typeof value === "number" ? value : 400
				break
			case "fontStyle":
				if (this.takes(layer, "fontStyle", rank)) dom["fontStyle"] = value === "italic" ? "italic" : "normal"
				break
			case "underline":
				if (this.takes(layer, "underline", rank))
					dom["underline"] = value === 1 || (typeof value === "string" && value !== "none" && value !== "false")
				break
			default:
				break
		}
	}

	// T(centre + d) · R · K · S · T(−centre), as [a, b, c, d, e, f].
	private matrix(layer: number, transform: Float64Array): number[] {
		const g = this.graph
		const o = layer * 8
		const cx = g.base[layer * 4] ?? 0
		const cy = g.base[layer * 4 + 1] ?? 0
		const dx = transform[o] ?? 0
		const dy = transform[o + 1] ?? 0
		const sx = transform[o + 2] ?? 1
		const sy = transform[o + 3] ?? 1
		const angle = ((transform[o + 4] ?? 0) * Math.PI) / 180
		const kx = Math.tan(((transform[o + 5] ?? 0) * Math.PI) / 180)
		const ky = Math.tan(((transform[o + 6] ?? 0) * Math.PI) / 180)
		const cos = Math.cos(angle)
		const sin = Math.sin(angle)
		// R · K, with K = [1 kx; ky 1], then · S.
		const m00 = (cos - sin * ky) * sx
		const m01 = (cos * kx - sin) * sy
		const m10 = (sin + cos * ky) * sx
		const m11 = (sin * kx + cos) * sy

		return [m00, m10, m01, m11, cx + dx - (m00 * cx + m01 * cy), cy + dy - (m10 * cx + m11 * cy)]
	}

	// The show reads a snapshot's step at every step boundary and its state only to go back, so the log is serialized
	// on first read of `state`. The log is append-only until a replay swaps in a new array, so its first `length`
	// entries are this snapshot's events whenever `state` is read.
	snapshot(): TimegraphSnapshot {
		const log = this.log
		const length = log.length
		let state: Uint8Array | undefined

		return {
			step: this.step,
			get state(): Uint8Array {
				state ??= encodeUtf8(JSON.stringify(length === log.length ? log : log.slice(0, length)))

				return state
			}
		}
	}

	restore(snapshot: TimegraphSnapshot): void {
		let log: LoggedEvent[]

		try {
			log = JSON.parse(decodeUtf8(snapshot.state, 0, snapshot.state.length)) as LoggedEvent[]
		} catch {
			throw new PresentationError("malformed", "timegraph snapshot")
		}

		const now = this.now

		this.replay(log)
		this.now = Math.max(this.now, now)
	}

	nextActivation(after?: number): number | undefined {
		let best = Number.POSITIVE_INFINITY
		const now = Math.max(this.now, after ?? Number.NEGATIVE_INFINITY)

		for (let n = 0; n < this.graph.count; n++) {
			const begin = this.begin[n] ?? Number.NaN
			const end = this.end[n] ?? Number.NaN

			if (begin > now && begin < best) best = begin
			if (Number.isFinite(end) && end > now && end < best) best = end
		}

		return Number.isFinite(best) ? best : undefined
	}

	// Whether a node timed finitely still plays after `after` or waits to begin by a delay. A node that repeats
	// indefinitely (repeatCount or repeatDur) and everything under it is left out, so is one whose dur is indefinite;
	// a node waiting on an event begins when it fires.
	holdsAdvance(after: number): boolean {
		const g = this.graph
		const now = Math.max(this.now, after)
		const endless = new Uint8Array(g.count)

		for (let n = 0; n < g.count; n++) {
			const p = g.parent[n] ?? -1

			if ((p >= 0 && endless[p] === 1) || g.repeat[n] === Number.POSITIVE_INFINITY || g.repeatDur[n] === Number.POSITIVE_INFINITY) {
				endless[n] = 1

				continue
			}

			const begin = this.begin[n] ?? Number.NaN
			const end = this.end[n] ?? Number.NaN

			if (Number.isFinite(begin) && begin > now) return true
			if (Number.isFinite(end) && end > now) return true
		}

		return false
	}
}

export function instantiate(graph: CompiledTimegraph): TimegraphInstance {
	if (!(graph instanceof Graph)) throw new PresentationError("failed", "a timegraph compiled elsewhere")

	return new Instance(graph)
}

// A slide's timed advance waits while this holds at its time (see Instance.holdsAdvance): effects that repeat
// indefinitely play on over the advance, as PowerPoint plays them.
export function holdsAdvance(instance: TimegraphInstance, tMs: number): boolean {
	if (!(instance instanceof Instance)) throw new PresentationError("failed", "a timegraph instance made elsewhere")

	return instance.holdsAdvance(tMs)
}
