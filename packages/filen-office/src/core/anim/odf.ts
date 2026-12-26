import { appendAll } from "../arrays"
import type { Fragment } from "../odp/read/context"
import type { EmitPiece } from "../pptx/write/types"
import type { ColorModel, ShapeNode, SourceRef } from "../presentation/model"
import { DEFAULT_THEME_COLORS } from "../presentation/edit/ops"
import { tooDeep, tooLarge } from "../presentation/refusal"
import { DEFAULT_CLR_MAP, resolveColor, themeSlot } from "../presentation/theme"
import { OdfNs, canonicalName } from "../odf/index"
import { decodeCharacterData, decodeUtf8, encodeUtf8, escapeAttribute } from "../xml/index"
import { attributeEntry, attributeFromOdf, attributeToOdf, colorFields, isMediaBehavior } from "./attributes"
import { svgMotionPath } from "./motionEdit"
import { heldMarkup, inScope } from "./prune"
import { isPageTransitionPar } from "./presets/transitions/odf"
import type {
	AnimTarget,
	Behavior,
	BehaviorCommon,
	CommonTimeNode,
	PresetClass,
	TimeCondition,
	TimeNode,
	TimeNodeType,
	TimeValue,
	TimingBudgets,
	TimingTree
} from "./model"

// ODF SMIL animations (ODF 1.3 Part 3 anim:* elements with smil:, presentation: and anim: attributes, the
// timing root of a draw:page) mapped onto the ECMA-376 §19.5 timing model, both ways. The tree is the same shape in
// both formats (timing root → main sequence → click groups → effect groups → effects → behaviours), so the mapping is
// node for node:
//   anim:par/seq → par/seq; anim:iterate → par with `iterate`; anim:set/animate/animateColor/animateMotion/
//   animateTransform/transitionFilter/command/audio → set/anim/animClr/animMotion/animRot|animScale/animEffect/cmd/audio;
//   smil:begin/end lists → conditions ("next" and "indefinite" wait for the next click, "id.click" is a shape trigger,
//   "id.begin+1s" a node condition); presentation:node-type/preset-class/preset-id/preset-sub-type → nodeType and the
//   preset numbers through the table LibreOffice 7.5 uses (measured over UNO on every ECMA preset id of each class).
// A page's transition (an anim:par holding only anim:transitionFilter) is not part of the tree; the writer keeps it.
// Writing keeps every node the model holds as read by span and rebuilds an edited one with the attributes and
// children it does not model copied from its source.

// --- Presets: LibreOffice's names for the ECMA preset ids (measured with LibreOffice 7.5.0.3) ---

const CLASS_PREFIX: Readonly<Record<string, string>> = {
	entr: "ooo-entrance-",
	exit: "ooo-exit-",
	emph: "ooo-emphasis-",
	path: "ooo-motionpath-",
	mediacall: "ppt_"
}

const PRESET_NAMES: Readonly<Record<string, Readonly<Record<number, string>>>> = {
	// PowerPoint's media Play, as LibreOffice 7.5 names it.
	mediacall: { 1: "mediacall_1" },
	entr: {
		1: "appear",
		2: "fly-in",
		3: "venetian-blinds",
		4: "box",
		5: "checkerboard",
		6: "circle",
		7: "fly-in-slow",
		8: "diamond",
		9: "dissolve-in",
		10: "fade-in",
		11: "flash-once",
		12: "peek-in",
		13: "plus",
		14: "random-bars",
		15: "spiral-in",
		16: "split",
		17: "stretchy",
		18: "diagonal-squares",
		19: "swivel",
		20: "wedge",
		21: "wheel",
		22: "wipe",
		23: "zoom",
		24: "random",
		25: "boomerang",
		26: "bounce",
		27: "colored-lettering",
		28: "movie-credits",
		29: "ease-in",
		30: "float",
		31: "turn-and-grow",
		34: "breaks",
		35: "pinwheel",
		37: "rise-up",
		38: "falling-in",
		39: "thread",
		40: "unfold",
		41: "whip",
		42: "ascend",
		43: "center-revolve",
		45: "fade-in-and-swivel",
		47: "descend",
		48: "sling",
		49: "spin-in",
		50: "compress",
		51: "magnify",
		52: "curve-up",
		53: "fade-in-and-zoom",
		54: "glide",
		55: "expand",
		56: "flip",
		58: "fold"
	},
	exit: {
		1: "disappear",
		2: "fly-out",
		3: "venetian-blinds",
		4: "box",
		5: "checkerboard",
		6: "circle",
		7: "crawl-out",
		8: "diamond",
		9: "dissolve",
		10: "fade-out",
		11: "flash-once",
		12: "peek-out",
		13: "plus",
		14: "random-bars",
		15: "spiral-out",
		16: "split",
		17: "collapse",
		18: "diagonal-squares",
		19: "swivel",
		20: "wedge",
		21: "wheel",
		22: "wipe",
		23: "zoom",
		24: "random",
		25: "boomerang",
		26: "bounce",
		27: "colored-lettering",
		28: "movie-credits",
		29: "ease-out",
		30: "float",
		31: "turn-and-grow",
		34: "breaks",
		35: "pinwheel",
		37: "sink-down",
		38: "swish",
		39: "thread",
		40: "unfold",
		41: "whip",
		42: "descend",
		43: "center-revolve",
		45: "fade-out-and-swivel",
		47: "ascend",
		48: "sling",
		49: "spin-out",
		50: "stretchy",
		51: "magnify",
		52: "curve-down",
		53: "fade-out-and-zoom",
		54: "glide",
		55: "contract",
		56: "flip",
		58: "fold"
	},
	emph: {
		1: "fill-color",
		2: "font",
		3: "font-color",
		4: "font-size",
		5: "font-style",
		6: "grow-and-shrink",
		7: "line-color",
		8: "spin",
		9: "transparency",
		10: "bold-flash",
		14: "blast",
		15: "bold-reveal",
		16: "color-over-by-word",
		18: "reveal-underline",
		19: "color-blend",
		20: "color-over-by-letter",
		21: "complementary-color",
		22: "complementary-color-2",
		23: "contrasting-color",
		24: "darken",
		25: "desaturate",
		26: "flash-bulb",
		27: "flicker",
		28: "grow-with-color",
		30: "lighten",
		31: "style-emphasis",
		32: "teeter",
		33: "vertical-highlight",
		34: "wave",
		35: "blink",
		36: "shimmer"
	},
	path: {
		1: "circle",
		2: "right-triangle",
		3: "diamond",
		4: "hexagon",
		5: "5-point-star",
		6: "crescent-moon",
		7: "square",
		8: "trapezoid",
		9: "heart",
		10: "octagon",
		11: "6-point-star",
		12: "oval",
		13: "equal-triangle",
		14: "parallelogram",
		15: "pentagon",
		16: "4-point-star",
		17: "8-point-star",
		18: "teardrop",
		19: "pointy-star",
		20: "curved-square",
		21: "curved-x",
		22: "vertical-figure-8",
		23: "curvy-star",
		24: "loop-de-loop",
		25: "buzz-saw",
		26: "horizontal-figure-8",
		27: "peanut",
		28: "figure-8-four",
		29: "neutron",
		30: "swoosh",
		31: "bean",
		32: "clover",
		33: "inverted-triangle",
		34: "inverted-square",
		35: "left",
		36: "turn-down-right",
		37: "arc-down",
		38: "zigzag",
		39: "s-curve-2",
		40: "sine-wave",
		41: "bounce-left",
		42: "down",
		43: "turn-up",
		44: "arc-up",
		45: "heartbeat",
		46: "spiral-right",
		47: "wave",
		48: "curvy-left",
		49: "diagonal-down-right",
		50: "turn-down",
		51: "arc-left",
		52: "funnel",
		53: "spring",
		54: "bounce-right",
		55: "spiral-left",
		56: "diagonal-up-right",
		57: "turn-up-right",
		58: "arc-right",
		59: "s-curve-1",
		60: "decaying-wave",
		61: "curvy-right",
		62: "stairs-down",
		63: "right",
		64: "up"
	}
}

// Entrance and exit subtypes are directions (the ECMA bit pattern of top 1, right 2, bottom 4, left 8, in 16, out 32,
// slightly 256, screen centre 512; measured on every value 0–1099); emphasis, motion paths and the wheel keep the number.
const DIRECTIONS: Readonly<Record<number, string>> = {
	1: "from-top",
	2: "from-right",
	3: "from-top-right",
	4: "from-bottom",
	5: "horizontal",
	6: "from-bottom-right",
	8: "from-left",
	9: "from-top-left",
	10: "vertical",
	12: "from-bottom-left",
	16: "in",
	21: "vertical-in",
	26: "horizontal-in",
	32: "out",
	36: "out-from-screen-center",
	37: "vertical-out",
	42: "horizontal-out",
	272: "in-slightly",
	288: "out-slightly",
	528: "in-from-screen-center"
}

const DIRECTION_OVERRIDES: Readonly<Record<number, Readonly<Record<number, string>>>> = {
	5: { 5: "downward", 10: "across" },
	17: { 10: "across" },
	18: { 3: "right-to-top", 6: "right-to-bottom", 9: "left-to-top", 12: "left-to-bottom" }
}

const ODF_CLASSES: Readonly<Record<string, PresetClass | "custom">> = {
	entrance: "entr",
	exit: "exit",
	emphasis: "emph",
	"motion-path": "path",
	"ole-action": "verb",
	"media-call": "mediacall",
	custom: "custom"
}

const CLASS_TO_ODF: Readonly<Record<PresetClass, string>> = {
	entr: "entrance",
	exit: "exit",
	emph: "emphasis",
	path: "motion-path",
	verb: "ole-action",
	mediacall: "media-call"
}

const NODE_TYPES: Readonly<Record<string, TimeNodeType>> = {
	"timing-root": "tmRoot",
	"main-sequence": "mainSeq",
	"interactive-sequence": "interactiveSeq",
	"on-click": "clickEffect",
	"with-previous": "withEffect",
	"after-previous": "afterEffect"
}

const NODE_TYPES_TO_ODF: Readonly<Partial<Record<TimeNodeType, string>>> = {
	tmRoot: "timing-root",
	mainSeq: "main-sequence",
	interactiveSeq: "interactive-sequence",
	clickEffect: "on-click",
	withEffect: "with-previous",
	afterEffect: "after-previous"
}

function directional(presetClass: PresetClass | undefined, id: number | undefined): boolean {
	return (presetClass === "entr" || presetClass === "exit") && id !== 21
}

// LibreOffice's preset id and subtype for an ECMA preset, undefined when it has no name for it.
export function presetToOdf(
	presetClass: PresetClass | undefined,
	id: number | undefined,
	subtype: number | undefined
): { readonly id?: string; readonly subtype?: string } {
	const names = presetClass === undefined ? undefined : PRESET_NAMES[presetClass]
	const name = id === undefined ? undefined : names?.[id]
	const prefix = presetClass === undefined ? "" : (CLASS_PREFIX[presetClass] ?? "")
	let sub: string | undefined

	if (subtype !== undefined && subtype !== 0) {
		sub = directional(presetClass, id)
			? (DIRECTION_OVERRIDES[id ?? 0]?.[subtype] ?? DIRECTIONS[subtype] ?? String(subtype))
			: String(subtype)
	}

	return { ...(name === undefined ? {} : { id: prefix + name }), ...(sub === undefined ? {} : { subtype: sub }) }
}

const NAME_INDEX = new Map<string, { readonly presetClass: PresetClass; readonly id: number }>()

for (const [presetClass, names] of Object.entries(PRESET_NAMES)) {
	for (const [id, name] of Object.entries(names)) {
		NAME_INDEX.set(`${CLASS_PREFIX[presetClass] ?? ""}${name}`, { presetClass: presetClass as PresetClass, id: Number(id) })
	}
}

// The ECMA preset of a LibreOffice preset id and subtype.
export function presetFromOdf(
	name: string | undefined,
	subtype: string | undefined
): { readonly presetClass?: PresetClass; readonly id?: number; readonly subtype?: number } {
	// Some writers put the ECMA number itself in presentation:preset-id.
	if (name !== undefined && /^\d+$/u.test(name.trim())) {
		const number = Number(subtype)

		return { id: Number(name), ...(subtype !== undefined && /^\d+$/u.test(subtype.trim()) && number !== 0 ? { subtype: number } : {}) }
	}

	const preset = name === undefined ? undefined : NAME_INDEX.get(name)

	if (preset === undefined) return {}

	let sub: number | undefined

	if (subtype !== undefined) {
		const number = Number(subtype)

		if (subtype.trim() !== "" && Number.isFinite(number)) sub = number
		else {
			const overrides = DIRECTION_OVERRIDES[preset.id] ?? {}
			const match =
				Object.entries(overrides).find(([, value]) => value === subtype) ??
				Object.entries(DIRECTIONS).find(([, value]) => value === subtype)

			if (match !== undefined) sub = Number(match[0])
		}
	}

	return { presetClass: preset.presetClass, id: preset.id, ...(sub === undefined ? {} : { subtype: sub }) }
}

// --- animEffect filters ↔ anim:transitionFilter (SMIL type/subtype, direction reverse) ---

const FILTERS: readonly (readonly [string, string, string, boolean])[] = [
	["fade", "fade", "crossfade", false],
	["dissolve", "dissolve", "", false],
	["blinds(horizontal)", "blindsWipe", "horizontal", false],
	["blinds(vertical)", "blindsWipe", "vertical", false],
	["box(in)", "irisWipe", "rectangle", true],
	["box(out)", "irisWipe", "rectangle", false],
	["checkerboard(across)", "checkerBoardWipe", "across", false],
	["checkerboard(down)", "checkerBoardWipe", "down", false],
	["circle(in)", "ellipseWipe", "circle", true],
	["circle(out)", "ellipseWipe", "circle", false],
	["diamond(in)", "irisWipe", "diamond", true],
	["diamond(out)", "irisWipe", "diamond", false],
	["plus(in)", "fourBoxWipe", "cornersIn", false],
	["plus(out)", "fourBoxWipe", "cornersOut", false],
	["barn(inVertical)", "barnDoorWipe", "vertical", true],
	["barn(outVertical)", "barnDoorWipe", "vertical", false],
	["barn(inHorizontal)", "barnDoorWipe", "horizontal", true],
	["barn(outHorizontal)", "barnDoorWipe", "horizontal", false],
	["randombar(horizontal)", "randomBarWipe", "horizontal", false],
	["randombar(vertical)", "randomBarWipe", "vertical", false],
	["strips(downLeft)", "waterfallWipe", "horizontalLeft", false],
	["strips(upLeft)", "waterfallWipe", "horizontalLeft", true],
	["strips(downRight)", "waterfallWipe", "horizontalRight", false],
	["strips(upRight)", "waterfallWipe", "horizontalRight", true],
	["wedge", "fanWipe", "centerTop", false],
	["wheel(1)", "pinWheelWipe", "oneBlade", false],
	["wheel(2)", "pinWheelWipe", "twoBladeVertical", false],
	["wheel(3)", "pinWheelWipe", "threeBlade", false],
	["wheel(4)", "pinWheelWipe", "fourBlade", false],
	["wheel(8)", "pinWheelWipe", "eightBlade", false],
	["wipe(left)", "barWipe", "leftToRight", false],
	["wipe(right)", "barWipe", "leftToRight", true],
	["wipe(up)", "barWipe", "topToBottom", false],
	["wipe(down)", "barWipe", "topToBottom", true],
	["slide(fromTop)", "slideWipe", "fromTop", false],
	["slide(fromBottom)", "slideWipe", "fromBottom", false],
	["slide(fromLeft)", "slideWipe", "fromLeft", false],
	["slide(fromRight)", "slideWipe", "fromRight", false]
]

// Read only: LibreOffice's circle and oval are ellipses by their axis, its plus the corner boxes either way.
const READ_FILTERS: typeof FILTERS = [
	["circle(in)", "ellipseWipe", "horizontal", true],
	["circle(out)", "ellipseWipe", "horizontal", false],
	["circle(in)", "ellipseWipe", "vertical", true],
	["circle(out)", "ellipseWipe", "vertical", false],
	["plus(out)", "fourBoxWipe", "cornersIn", true],
	["plus(in)", "fourBoxWipe", "cornersOut", true]
]

export function filterToOdf(filter: string): { readonly type: string; readonly subtype?: string; readonly reverse: boolean } | undefined {
	const entry = FILTERS.find(([name]) => name === filter) ?? FILTERS.find(([name]) => name === filter.replace(/\(.*$/u, ""))

	if (entry !== undefined) return { type: entry[1], ...(entry[2] === "" ? {} : { subtype: entry[2] }), reverse: entry[3] }

	// A SMIL wipe without an entry, named as filterFromOdf() does.
	const [, type, subtype] = /^(\w+Wipe)(?:\((\w+)\))?$/u.exec(filter) ?? []

	return type === undefined ? undefined : { type, ...(subtype === undefined ? {} : { subtype }), reverse: false }
}

export function filterFromOdf(type: string, subtype: string | undefined, reverse: boolean): string {
	const exact = ([, t, s, r]: (typeof FILTERS)[number]): boolean => t === type && (s === "" || s === subtype) && r === reverse
	const loose =
		FILTERS.find(exact) ??
		READ_FILTERS.find(exact) ??
		FILTERS.find(([, t, s]) => t === type && (s === "" || s === subtype)) ??
		FILTERS.find(([, t, , r]) => t === type && r === reverse) ??
		FILTERS.find(([, t]) => t === type)

	return loose?.[0] ?? `${type}${subtype === undefined ? "" : `(${subtype})`}`
}

// The filter of an anim:transitionFilter's attributes.
function odfFilter(a: ReadonlyMap<string, string>): string {
	return filterFromOdf(a.get("smil:type") ?? "fade", a.get("smil:subtype"), a.get("smil:direction") === "reverse")
}

// --- Values ---

type ColorOffset = NonNullable<Extract<Behavior, { type: "animClr" }>["by"]>

// A SMIL clock value (smil:dur, smil:begin offsets): "0.5s", "500ms", "2", "00:00:01.5", "indefinite".
export function parseClock(text: string | undefined): TimeValue | undefined {
	if (text === undefined) return undefined

	const value = text.trim()

	if (value === "indefinite") return "indefinite"

	const unit = /^(-?\d+(?:\.\d*)?|-?\.\d+)(h|min|s|ms)?$/u.exec(value)

	if (unit !== null) {
		const number = Number(unit[1])
		const scale = unit[2] === "h" ? 3_600_000 : unit[2] === "min" ? 60_000 : unit[2] === "ms" ? 1 : 1000

		return Number.isFinite(number) ? Math.round(number * scale * 1000) / 1000 : undefined
	}

	const clock = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/u.exec(value)

	if (clock !== null) return ((Number(clock[1] ?? 0) * 60 + Number(clock[2])) * 60 + Number(clock[3])) * 1000

	return undefined
}

// How long a node's content plays once from its begin: its own duration, else its children's by their delays.
function naturalSpan(node: TimeNode): number {
	const dur = node.ctn.dur

	if (typeof dur === "number") return dur
	if (dur === "indefinite") return 0

	let span = 0

	for (const child of node.ctn.children) {
		const delay = child.ctn.stCondLst.find(c => c.evt === undefined && c.tn === undefined && typeof c.delay === "number")?.delay
		const at = (typeof delay === "number" ? delay : 0) + naturalSpan(child)

		span = node.kind === "seq" ? span + at : Math.max(span, at)
	}

	return span
}

// The smil:attributeName written on an anim:animateMotion whose model names no attribute.
const MOTION_ATTRIBUTE = "translate"

// anim:iterate-interval is an xsd:duration (LibreOffice writes "PT00H00M00.1S"); a SMIL clock value is read too.
export function parseDuration(text: string | undefined): number | undefined {
	const match = text === undefined ? null : /^\s*PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?\s*$/u.exec(text)

	if (match === null) {
		const clock = parseClock(text)

		return typeof clock === "number" ? clock : undefined
	}

	const ms = ((Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)) * 60 + Number(match[3] ?? 0)) * 1000

	return Number.isFinite(ms) ? Math.round(ms * 1000) / 1000 : undefined
}

export function formatDuration(ms: number): string {
	return `PT${(Math.round(ms * 1000) / 1e6).toFixed(6).replace(/\.?0+$/u, "")}S`
}

export function formatClock(value: TimeValue): string {
	if (value === "indefinite") return "indefinite"

	// Microsecond precision, as fixed-point (SMIL clock values have no exponent).
	return `${(Math.round(value * 1000) / 1e6).toFixed(6).replace(/\.?0+$/u, "")}s`
}

// ECMA time-animate formulas use #ppt_x… ; LibreOffice's SMIL values use x, y, width, height.
const TO_ODF_VARIABLES: Readonly<Record<string, string>> = { ppt_x: "x", ppt_y: "y", ppt_w: "width", ppt_h: "height" }
const FROM_ODF_VARIABLES: Readonly<Record<string, string>> = { x: "#ppt_x", y: "#ppt_y", width: "#ppt_w", height: "#ppt_h" }

export function formulaToOdf(text: string): string {
	return text.replace(/#?(ppt_[xywh])\b/gu, (_, name: string) => TO_ODF_VARIABLES[name] ?? name)
}

export function formulaFromOdf(text: string): string {
	return text.replace(/(?<![A-Za-z_#.])(x|y|width|height)(?![A-Za-z_(])/gu, (_, name: string) => FROM_ODF_VARIABLES[name] ?? name)
}

// A font size of fewer points than this, up or down, is read as a factor: LibreOffice animates sizes by a factor of the text's own and
// writes it as points (smil:to="1.5pt" for 150%).
const MAX_FACTOR_POINTS = 5

// An animated font size: a factor of the text's own size as a number, a size in points as "24pt", else as written.
function fontSizeFromOdf(text: string): number | string {
	const match = /^\s*(-?\d+(?:\.\d+)?)(pt|%)?\s*$/u.exec(text)

	if (match === null) return text

	const value = Number(match[1])

	return match[2] === "%" ? value / 100 : Math.abs(value) < MAX_FACTOR_POINTS ? value : `${String(value)}pt`
}

// An animated value of the ECMA attribute `name` for a smil: attribute; a font size factor as LibreOffice writes it.
function animatedToOdf(name: string | undefined, value: string | number | boolean): string {
	const number = typeof value === "string" && value.trim() === "" ? Number.NaN : Number(value)

	if (name !== "style.fontSize" || !Number.isFinite(number)) return formulaToOdf(String(value))

	return Math.abs(number) < MAX_FACTOR_POINTS ? `${decimal(number)}pt` : `${decimal(number * 100)}%`
}

function colorFromOdf(text: string | undefined): ColorModel | undefined {
	const match = text === undefined ? null : /^#([0-9A-Fa-f]{6})$/u.exec(text.trim())

	return match === null ? undefined : { kind: "srgb", rgb: (match[1] ?? "").toUpperCase() }
}

// What an animateColor adds: an HSL offset "hsl(0,-12.549%,-25.098%)" (degrees, percent), else a colour.
function colorOffsetFromOdf(text: string | undefined): ColorOffset | undefined {
	const match =
		text === undefined
			? null
			: /^\s*hsl\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*%\s*,\s*(-?\d+(?:\.\d+)?)\s*%\s*\)\s*$/u.exec(text)

	if (match === null) return colorFromOdf(text)

	const scaled = (group: number, by: number): number => Math.round(Number(match[group]) * by)
	const [h, s, l] = [scaled(1, 60_000), scaled(2, 1000), scaled(3, 1000)]

	return Number.isFinite(h + s + l) ? { h, s, l } : undefined
}

// A colour as six hex digits where the page has no theme (ODF has none): a theme slot is our own theme's.
function themelessHex(color: ColorModel): string | undefined {
	const slot = color.kind === "scheme" ? themeSlot(color.slot, DEFAULT_CLR_MAP) : undefined
	const rgb = slot === undefined ? undefined : (DEFAULT_THEME_COLORS as Readonly<Record<string, string>>)[slot]
	const own: ColorModel = rgb === undefined ? color : { kind: "srgb", rgb, ...(color.mods === undefined ? {} : { mods: color.mods }) }

	return resolveColor(own, { theme: undefined, clrMap: DEFAULT_CLR_MAP })?.hex
}

function fraction(text: string | undefined): number | undefined {
	if (text === undefined) return undefined

	const value = Number(text.trim())

	return text.trim() !== "" && Number.isFinite(value) ? value : undefined
}

function decimal(value: number): string {
	return String(Math.round(value * 1e6) / 1e6)
}

// --- Reading ---

const CONTAINERS: ReadonlySet<string> = new Set(["anim:par", "anim:seq", "anim:iterate"])
const BEHAVIORS: ReadonlySet<string> = new Set([
	"anim:set",
	"anim:animate",
	"anim:animateColor",
	"anim:animateMotion",
	"anim:animateTransform",
	"anim:transitionFilter",
	"anim:command",
	"anim:audio"
])

// The page's timing root (anim:par presentation:node-type="timing-root", or the page's one anim:par), or -1.
export function odpTimingRoot(fragment: Fragment, page: number): number {
	const document = fragment.document

	for (let child = page < 0 ? -1 : document.firstChildElement(page); child >= 0; child = document.nextSiblingElement(child)) {
		if (fragment.name(child) === "anim:par") return child
	}

	return -1
}

// The page transition par (an untargeted transition filter, with only the transition's sound beside it), not an
// effect.
function isTransitionPar(fragment: Fragment, node: number): boolean {
	return isPageTransitionPar(fragment, node)
}

// The paragraphs a target may name: each text:p of a shape by its xml:id, else its text:id; one the save gives a name
// (`names`, by odpParagraphKey) by that alone, its ref may be of the element of another by then.
function paragraphIds(
	fragment: Fragment,
	shapes: readonly ShapeNode[],
	names: ReadonlyMap<string, string> | undefined
): Map<string, { readonly shape: number; readonly paragraph: number }> {
	const out = new Map<string, { readonly shape: number; readonly paragraph: number }>()
	const visit = (list: readonly ShapeNode[]): void => {
		for (const shape of list) {
			for (const [index, paragraph] of (shape.text?.paragraphs ?? []).entries()) {
				const src = paragraph.src
				const given = names?.get(odpParagraphKey(shape.id, index))

				if (given !== undefined) out.set(given, { shape: shape.id, paragraph: index })
				if (given !== undefined || !fragment.holds(src)) continue

				const attributes = fragment.attributes(src.node)

				for (const name of ["xml:id", "text:id"]) {
					const id = attributes.get(name)

					if (id !== undefined && !out.has(id)) out.set(id, { shape: shape.id, paragraph: index })
				}
			}

			if (shape.children !== undefined) visit(shape.children)
		}
	}

	visit(shapes)

	return out
}

// The id a shape is targeted by: its xml:id, else its draw:id.
function shapeIds(fragment: Fragment, shapes: readonly ShapeNode[]): Map<string, number> {
	const out = new Map<string, number>()
	const visit = (list: readonly ShapeNode[]): void => {
		for (const shape of list) {
			if (fragment.holds(shape.src)) {
				const attributes = fragment.attributes(shape.src.node)

				for (const name of ["xml:id", "draw:id"]) {
					const id = attributes.get(name)

					if (id !== undefined && !out.has(id)) out.set(id, shape.id)
				}
			}

			if (shape.children !== undefined) visit(shape.children)
		}
	}

	visit(shapes)

	return out
}

class OdfTimingReader {
	private readonly fragment: Fragment
	private readonly budgets: TimingBudgets
	private readonly shapes: Map<string, number>
	private readonly paragraphs: Map<string, { readonly shape: number; readonly paragraph: number }>
	// The smil:targetElement of the anim:iterate being read: its children animate what it iterates.
	private iterated: string | undefined
	// Anim node xml:ids to the ctn ids given in document order.
	private readonly nodeIds = new Map<string, number>()
	// Nodes naming a presentation:master-element: after-effects (LibreOffice's dim and hide), put under their master.
	private readonly afterEffects: { readonly time: TimeNode; readonly element: number; readonly master: string }[] = []
	private readonly order = new Map<number, number>()
	private count = 0

	constructor(fragment: Fragment, budgets: TimingBudgets, shapes: readonly ShapeNode[], names?: ReadonlyMap<string, string>) {
		this.fragment = fragment
		this.budgets = budgets
		this.shapes = shapeIds(fragment, shapes)
		this.paragraphs = paragraphIds(fragment, shapes, names)
	}

	// The ids given to other numbers.
	renumber(ids: ReadonlyMap<number, number>): void {
		for (const [name, id] of this.nodeIds) this.nodeIds.set(name, ids.get(id) ?? -id)
	}

	// A target of the elements read, by a name a save gives it.
	name(id: string, target: AnimTarget): void {
		if (target.kind === "slide" || target.kind === "sound") return
		if (target.kind === "text" && target.unit === "para" && target.start === target.end)
			this.paragraphs.set(id, { shape: target.shape, paragraph: target.start })
		else this.shapes.set(id, target.shape)
	}

	// First pass: ids for every anim element, so begin lists may name later nodes.
	number(node: number, depth: number): void {
		const fragment = this.fragment
		const document = fragment.document

		if (depth >= this.budgets.depth) tooDeep("time nodes", this.budgets.depth)
		if (this.count >= this.budgets.nodesPerSlide) tooLarge("time nodes on a slide", this.budgets.nodesPerSlide)

		const id = ++this.count
		const xmlId = xmlIdOf(fragment, node)

		this.order.set(node, id)

		if (xmlId !== undefined && !this.nodeIds.has(xmlId)) this.nodeIds.set(xmlId, id)

		if (!CONTAINERS.has(fragment.name(node))) return

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const name = fragment.name(child)

			if ((CONTAINERS.has(name) || BEHAVIORS.has(name)) && !isTransitionPar(fragment, child)) this.number(child, depth + 1)
		}
	}

	private src(node: number): SourceRef {
		return this.fragment.src(node)
	}

	private target(id: string | undefined, subItem: string | undefined): AnimTarget {
		if (id === undefined) return { kind: "slide" }

		const paragraph = this.paragraphs.get(id)

		if (paragraph !== undefined)
			return { kind: "text", shape: paragraph.shape, unit: "para", start: paragraph.paragraph, end: paragraph.paragraph }

		const shape = this.shapes.get(id)

		if (shape === undefined) return { kind: "slide" }

		// anim:sub-item (the text only, or the shape without it) has no ECMA target form: it stays on the element.
		void subItem

		return { kind: "shape", shape }
	}

	// A begin or end list: "0s; id3.click; id7.end+0.5s; next; indefinite".
	conditions(text: string | undefined): TimeCondition[] {
		if (text === undefined) return []

		const out: TimeCondition[] = []

		for (const raw of text.split(";")) {
			const value = raw.trim()

			if (value === "") continue
			if (value === "next" || value === "indefinite") {
				out.push(value === "next" ? { evt: "onNext", delay: 0 } : { delay: "indefinite" })

				continue
			}

			const plain = parseClock(value)

			if (plain !== undefined) {
				out.push({ delay: plain })

				continue
			}

			const match = /^([^.+\-\s]+)\.(click|begin|end|dblclick|mouseover|mouseout|beginEvent|endEvent)\s*(?:([+-])\s*(.+))?$/u.exec(
				value
			)

			if (match === null) continue

			const offset = match[4] === undefined ? 0 : parseClock(match[4])
			const delay = offset === undefined || offset === "indefinite" ? 0 : match[3] === "-" ? -offset : offset
			const ref = match[1] ?? ""
			const event = match[2] ?? ""

			if (event === "begin" || event === "end" || event === "beginEvent" || event === "endEvent") {
				const tn = this.nodeIds.get(ref)
				const shape = this.shapes.get(ref)

				if (tn !== undefined) out.push({ evt: event.startsWith("begin") ? "onBegin" : "onEnd", delay, tn })
				else if (shape !== undefined)
					out.push({ evt: event.startsWith("begin") ? "onBegin" : "onEnd", delay, tgtEl: { kind: "shape", shape } })

				continue
			}

			const shape = this.shapes.get(ref)

			if (shape === undefined) continue

			const evt =
				event === "click" ? "onClick" : event === "dblclick" ? "onDblClick" : event === "mouseover" ? "onMouseOver" : "onMouseOut"

			out.push({ evt, delay, tgtEl: { kind: "shape", shape } })
		}

		return out
	}

	node(node: number): TimeNode | undefined {
		const time = this.read(node)
		const master = time === undefined ? undefined : this.fragment.attributes(node).get("presentation:master-element")

		if (time !== undefined && master !== undefined) this.afterEffects.push({ time, element: node, master })

		return time
	}

	// An after-effect (a node with presentation:master-element, ODF 1.3 §19.402) as the p:subTnLst member PresentationML
	// holds it in: one inside its master (or beside a master that is a behaviour) plays from the master's begin by its
	// delay (masterRel sameClick), one elsewhere (LibreOffice puts "dim / hide on next click" in the next click's group)
	// at the next click, as one inside its master that waits indefinitely (written so when the slide has no next click).
	afterEffectsOf(root: TimeNode): void {
		if (this.afterEffects.length === 0) return

		const document = this.fragment.document
		const byId = new Map<number, TimeNode>()
		const parents = new Map<TimeNode, TimeNode>()
		const stack: TimeNode[] = [root]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			byId.set(node.ctn.id, node)

			for (const child of node.ctn.children) {
				parents.set(child, node)
				stack.push(child)
			}
		}

		const within = (inner: number, outer: number): boolean =>
			document.start(inner) >= document.start(outer) && document.end(inner) <= document.end(outer)

		for (const { time, element, master } of this.afterEffects) {
			const id = this.nodeIds.get(master)
			const owner = id === undefined ? undefined : byId.get(id)
			const parent = parents.get(time)
			const ownerElement = owner?.ctn.src?.format === "odp" ? owner.ctn.src.node : -1

			if (owner === undefined || parent === undefined || ownerElement < 0 || within(ownerElement, element)) continue

			const beside = owner.kind === "behavior" && document.parent(element) === document.parent(ownerElement)
			const inside = within(element, ownerElement) || beside
			const waits = time.ctn.stCondLst.length > 0 && time.ctn.stCondLst.every(c => c.delay === "indefinite" && c.evt === undefined)

			parent.ctn.children.splice(parent.ctn.children.indexOf(time), 1)
			time.ctn.masterRel = inside && !waits ? "sameClick" : "nextClick"

			const at = inside ? undefined : this.placeOf(element, ownerElement)

			if (at !== undefined) time.ctn.nextAt = at
			if (waits) time.ctn.stCondLst = [{ delay: 0 }]
			;(owner.ctn.subTnLst ??= []).push(time)
		}
	}

	// Where a next-click after-effect outside its master is: in the master's group, a later one of that click, or the next
	// click.
	private placeOf(own: number, master: number): CommonTimeNode["nextAt"] {
		const { document } = this.fragment
		const [group, masters] = [document.parent(own), document.parent(master)]

		if (group === masters) return "beside"
		if (document.start(group) < document.start(masters)) return undefined

		const [click, theirs] = [document.parent(group), document.parent(masters)]

		if (click === theirs) return "after"

		return click >= 0 && document.nextSiblingElement(theirs) === click ? "next" : undefined
	}

	private read(node: number): TimeNode | undefined {
		const fragment = this.fragment
		const document = fragment.document
		const name = fragment.name(node)
		const a = fragment.attributes(node)
		const id = this.order.get(node)

		if (id === undefined) return undefined

		const ctn: CommonTimeNode = {
			id,
			stCondLst: this.conditions(a.get("smil:begin")),
			endCondLst: this.conditions(a.get("smil:end")),
			children: [],
			src: this.src(node)
		}
		const set = <K extends keyof CommonTimeNode>(key: K, value: CommonTimeNode[K] | undefined): void => {
			if (value !== undefined) ctn[key] = value
		}
		const dur = parseClock(a.get("smil:dur"))
		const repeat = a.get("smil:repeatCount")
		const repeatNumber = fraction(repeat)
		const fill = a.get("smil:fill")
		const restart = a.get("smil:restart")
		const accel = fraction(a.get("smil:accelerate"))
		const decel = fraction(a.get("smil:decelerate"))
		const preset = presetFromOdf(a.get("presentation:preset-id"), a.get("presentation:preset-sub-type"))
		const odfClass = a.get("presentation:preset-class")
		const presetClass = odfClass !== undefined && Object.hasOwn(ODF_CLASSES, odfClass) ? ODF_CLASSES[odfClass] : undefined
		const group = fraction(a.get("presentation:group-id"))

		set("dur", dur)
		set(
			"repeatCount",
			repeat === "indefinite" ? "indefinite" : repeatNumber === undefined ? undefined : Math.round(repeatNumber * 1000)
		)
		set("repeatDur", parseClock(a.get("smil:repeatDur")))
		set("fill", fill === "remove" || fill === "freeze" || fill === "hold" || fill === "transition" ? fill : undefined)
		set("restart", restart === "always" || restart === "whenNotActive" || restart === "never" ? restart : undefined)
		set("accel", accel === undefined ? undefined : Math.round(accel * 100000))
		set("decel", decel === undefined ? undefined : Math.round(decel * 100000))
		set("autoRev", a.has("smil:autoReverse") ? a.get("smil:autoReverse") === "true" : undefined)
		const nodeType = a.get("presentation:node-type")

		set("nodeType", nodeType !== undefined && Object.hasOwn(NODE_TYPES, nodeType) ? NODE_TYPES[nodeType] : undefined)
		set("presetClass", presetClass === "custom" ? undefined : (presetClass ?? preset.presetClass))
		set("presetID", preset.id)
		set("presetSubtype", preset.subtype)

		// Another application's names (no ECMA number for them) are kept as written.
		if (preset.id === undefined) set("presetName", a.get("presentation:preset-id"))
		const subtypeText = a.get("presentation:preset-sub-type")

		// A number is presetSubtype's (0 being none); only a name the table does not know is kept as written.
		if (preset.subtype === undefined && subtypeText !== undefined && !/^\s*\d+\s*$/u.test(subtypeText))
			set("presetSubtypeName", subtypeText)
		set("grpId", group === undefined ? undefined : Math.trunc(group))

		if (CONTAINERS.has(name)) {
			if (name === "anim:iterate") {
				const type = a.get("anim:iterate-type")
				const interval = a.get("anim:iterate-interval")
				const ms = parseDuration(interval)

				ctn.iterate = {
					type: type === "by-word" ? "wd" : type === "by-letter" ? "lt" : "el",
					interval: { ms: typeof ms === "number" ? ms : 0 },
					backwards: false
				}
			}

			const outer = this.iterated

			if (name === "anim:iterate") this.iterated = a.get("smil:targetElement") ?? outer

			try {
				for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
					const time = this.node(child)

					if (time !== undefined) ctn.children.push(time)
				}

				const plays = unmodeledChildren(fragment, node).map(({ target: id }) => {
					const target = this.target(id, undefined)

					return target.kind === "slide" ? null : target
				})

				if (plays.some(target => target !== null)) ctn.plays = plays
			} finally {
				this.iterated = outer
			}

			return { kind: name === "anim:seq" ? "seq" : "par", ctn }
		}

		const behavior = this.behavior(name, a)

		return behavior === undefined ? undefined : { kind: "behavior", behavior, ctn }
	}

	private behavior(name: string, a: ReadonlyMap<string, string>): Behavior | undefined {
		const target = this.target(a.get("smil:targetElement") ?? this.iterated, a.get("anim:sub-item"))
		const named = a.get("smil:attributeName")
		const odfAttribute = name === "anim:animateMotion" && named === MOTION_ATTRIBUTE ? undefined : named
		const attribute = odfAttribute === undefined ? undefined : (attributeFromOdf(odfAttribute) ?? odfAttribute)
		const additive = a.get("smil:additive")
		const accumulate = a.get("smil:accumulate")
		const common: BehaviorCommon = {
			target,
			attrNames: attribute === undefined ? [] : [attribute],
			...(additive === "sum" ? { additive: "sum" as const } : additive === "replace" ? { additive: "repl" as const } : {}),
			...(accumulate === "sum" ? { accumulate: "always" as const } : {})
		}

		switch (name) {
			case "anim:set": {
				const to = a.get("smil:to")
				// A colour attribute's value (LibreOffice's "dim" after-effect sets color) is a colour, as p:clrVal.
				const entry = attribute === undefined ? undefined : attributeEntry(attribute)
				const color = colorFields(entry, target.kind).length > 0 ? colorFromOdf(to) : undefined

				const value = to === undefined || attribute !== "style.fontSize" ? to : fontSizeFromOdf(to)

				return { type: "set", common, ...(color !== undefined ? { to: color } : value === undefined ? {} : { to: value }) }
			}
			case "anim:animate": {
				const values = (a.get("smil:values") ?? "").split(";").filter(value => value.trim() !== "")
				const times = (a.get("smil:keyTimes") ?? "").split(";").map(value => Number(value))
				const from = a.get("smil:from")
				const to = a.get("smil:to")
				const by = a.get("smil:by")
				const formula = a.get("anim:formula")
				const calc = a.get("smil:calcMode")
				const sized = attribute === "style.fontSize"
				// Without a value list, a value to go to from the attribute's own, or one to add, is held as such.
				const own = values.length === 0 && formula === undefined && (to === undefined ? by !== undefined : from === undefined)
				const list = values.length > 0 ? values : own ? [] : [from, to].filter((value): value is string => value !== undefined)
				const held = (local: "from" | "to" | "by", value: string | undefined): { from?: string; to?: string; by?: string } =>
					!own || value === undefined ? {} : { [local]: sized ? String(fontSizeFromOdf(value)) : formulaFromOdf(value.trim()) }

				return {
					type: "anim",
					common,
					calcmode: calc === "discrete" ? "discrete" : formula !== undefined ? "fmla" : "lin",
					valueType: "num",
					...held("from", from),
					...held("to", to),
					...held("by", to === undefined ? by : undefined),
					tavLst: list.map((value, k) => {
						const time = times[k]
						const tm =
							time !== undefined && Number.isFinite(time)
								? Math.round(time * 100000)
								: list.length === 1
									? 0
									: // A discrete value holds until the next one's time, the last until the end.
										Math.round((k / (calc === "discrete" ? list.length : list.length - 1)) * 100000)
						const number = Number(value)

						return {
							tm,
							...(formula === undefined ? {} : { fmla: formulaFromOdf(formula) }),
							val: sized
								? fontSizeFromOdf(value)
								: value.trim() !== "" && Number.isFinite(number)
									? number
									: formulaFromOdf(value.trim())
						}
					})
				}
			}
			case "anim:animateColor": {
				const from = colorFromOdf(a.get("smil:from"))
				const to = colorFromOdf(a.get("smil:to"))
				const by = colorOffsetFromOdf(a.get("smil:by"))

				return {
					type: "animClr",
					common,
					clrSpc: a.get("anim:color-interpolation") === "hsl" ? "hsl" : "rgb",
					...(a.has("anim:color-interpolation-direction")
						? { dir: a.get("anim:color-interpolation-direction") === "counter-clockwise" ? ("ccw" as const) : ("cw" as const) }
						: {}),
					...(from === undefined ? {} : { from }),
					...(to === undefined ? {} : { to }),
					...(by === undefined ? {} : { by })
				}
			}
			case "anim:animateMotion": {
				const path = a.get("svg:path")

				return { type: "animMotion", common, ...(path === undefined ? {} : { path }) }
			}
			case "anim:animateTransform": {
				const type = a.get("svg:type")

				if (type === "rotate") {
					const angle = (text: string | undefined): number | undefined => {
						const value = fraction(text)

						return value === undefined ? undefined : Math.round(value * 60000)
					}
					const by = angle(a.get("smil:by"))
					const from = angle(a.get("smil:from"))
					const to = angle(a.get("smil:to"))

					return {
						type: "animRot",
						common: { ...common, attrNames: ["r"] },
						...(by === undefined ? {} : { by }),
						...(from === undefined ? {} : { from }),
						...(to === undefined ? {} : { to })
					}
				}

				const point = (text: string | undefined): { x: number; y: number } | undefined => {
					if (text === undefined) return undefined

					const [x, y] = text.split(/[\s,]+/u).map(Number)

					return x === undefined || !Number.isFinite(x)
						? undefined
						: { x: Math.round(x * 100000), y: Math.round((y !== undefined && Number.isFinite(y) ? y : x) * 100000) }
				}
				const by = point(a.get("smil:by"))
				const from = point(a.get("smil:from"))
				const to = point(a.get("smil:to"))

				return {
					type: "animScale",
					common,
					...(by === undefined ? {} : { by }),
					...(from === undefined ? {} : { from }),
					...(to === undefined ? {} : { to })
				}
			}
			case "anim:transitionFilter":
				return { type: "animEffect", common, transition: a.get("smil:mode") === "out" ? "out" : "in", filter: odfFilter(a) }
			case "anim:command": {
				const command = a.get("anim:command") ?? "custom"

				return {
					type: "cmd",
					common,
					cmdType: command === "verb" ? "verb" : "call",
					cmd: command === "toggle-pause" ? "togglePause" : command === "play" ? "playFrom(0.0)" : command
				}
			}
			case "anim:audio": {
				const href = a.get("xlink:href")

				return { type: "audio", target: { kind: "sound", ...(href === undefined ? {} : { name: href }) } }
			}
			default:
				return undefined
		}
	}
}

// The page's timing as the model holds it, undefined without one. `shapes` are the page's shapes as read (their source
// elements carry the ids smil:targetElement names), `names` those a save gives their paragraphs. Throws tooLarge/tooDeep
// past the budgets.
export function readOdpTiming(
	fragment: Fragment,
	page: number,
	shapes: readonly ShapeNode[],
	budgets: TimingBudgets,
	names?: ReadonlyMap<string, string>
): TimingTree | undefined {
	const root = odpTimingRoot(fragment, page)
	const media = pluginPlayback(fragment, shapes)

	if (root < 0) return media.length === 0 ? undefined : { root: mediaRoot(media), builds: [] }

	const reader = new OdfTimingReader(fragment, budgets, shapes, names)

	reader.number(root, 0)

	const tree = reader.node(root)

	if (tree !== undefined) reader.afterEffectsOf(tree)
	if (tree === undefined || (tree.ctn.children.length === 0 && media.length === 0)) return undefined

	return { root: media.length === 0 ? tree : withMedia(tree, media), builds: [], src: fragment.src(root) }
}

// A medium's playback options the frame's draw:plugin gives (ODF 1.3 §10.4.7 draw:param, the names LibreOffice
// writes: Loop, Mute, VolumeDB), as the media node PresentationML holds them in (p:video/p:audio of the shape, a
// child of the timing root started by an event): only where they differ from the defaults. Never written back as
// timing (OdfTimingWriter skips them); the plugin keeps them (core/odp/write/emit/media.ts).
type MediaNodeOptions = { readonly shape: ShapeNode; readonly loop: boolean; readonly mute: boolean; readonly vol: number | undefined }

function pluginPlayback(fragment: Fragment, shapes: readonly ShapeNode[]): MediaNodeOptions[] {
	const out: MediaNodeOptions[] = []
	const document = fragment.document
	const visit = (list: readonly ShapeNode[], depth: number): void => {
		if (depth > 64) return

		for (const shape of list) {
			if (shape.children !== undefined) visit(shape.children, depth + 1)

			const src = shape.src

			if (shape.frame?.kind !== "media" || !fragment.holds(src)) continue

			let loop = false
			let mute = false
			let vol: number | undefined

			for (let child = document.firstChildElement(src.node); child >= 0; child = document.nextSiblingElement(child)) {
				if (fragment.name(child) !== "draw:plugin") continue

				for (let param = document.firstChildElement(child); param >= 0; param = document.nextSiblingElement(param)) {
					if (fragment.name(param) !== "draw:param") continue

					const attributes = fragment.attributes(param)
					const value = attributes.get("draw:value")?.trim().toLowerCase()

					switch (attributes.get("draw:name")) {
						case "Loop":
							loop = value === "true"
							break
						case "Mute":
							mute = value === "true"
							break
						case "VolumeDB": {
							const db = Number(value)

							vol =
								Number.isFinite(db) && db < 0
									? Math.max(0, Math.min(100_000, Math.round(100_000 * 10 ** (db / 20))))
									: undefined
							break
						}
					}
				}

				break
			}

			if (loop || mute || vol !== undefined) out.push({ shape, loop, mute, vol })
		}
	}

	visit(shapes, 0)

	return out
}

function mediaNode(options: MediaNodeOptions, id: number): TimeNode {
	const media = options.shape.media ?? (options.shape.frame?.kind === "media" ? options.shape.frame.media : undefined)

	return {
		kind: "behavior",
		behavior: {
			type: media?.kind ?? "video",
			target: { kind: "shape", shape: options.shape.id },
			...(options.vol === undefined ? {} : { vol: options.vol }),
			...(options.mute ? { mute: true } : {})
		},
		ctn: {
			id,
			fill: "hold",
			stCondLst: [{ delay: "indefinite" }],
			endCondLst: [],
			children: [],
			...(options.loop ? { repeatCount: "indefinite" as const } : {})
		}
	}
}

function largestId(node: TimeNode): number {
	let max = node.ctn.id

	for (const child of node.ctn.children) max = Math.max(max, largestId(child))

	// After-effects were moved out of children into subTnLst before media is numbered.
	for (const child of node.ctn.subTnLst ?? []) max = Math.max(max, largestId(child))

	return max
}

function mediaRoot(media: readonly MediaNodeOptions[]): TimeNode {
	return {
		kind: "par",
		ctn: {
			id: 1,
			nodeType: "tmRoot",
			dur: "indefinite",
			restart: "never",
			stCondLst: [],
			endCondLst: [],
			children: media.map((options, k) => mediaNode(options, k + 2))
		}
	}
}

function withMedia(tree: TimeNode, media: readonly MediaNodeOptions[]): TimeNode {
	const first = largestId(tree) + 1

	return { ...tree, ctn: { ...tree.ctn, children: [...tree.ctn.children, ...media.map((options, k) => mediaNode(options, first + k))] } }
}

// --- Writing ---

// The xml:id (else anim:id) on the start tag of markup an undo held for a node.
function heldId(node: TimeNode): string | undefined {
	const held = heldMarkup(node.ctn)

	if (held === undefined) return undefined

	const end = held.indexOf(0x3e)
	const head = decodeUtf8(held, 0, end < 0 ? held.length : end)

	return /\s(?:xml:id|anim:id)\s*=\s*(?:"([^"]*)"|'([^']*)')/u
		.exec(head)
		?.slice(1)
		.find(id => id !== undefined)
}

// Numbering a source tree already read within the deck's budgets.
const NUMBERING_BUDGETS: TimingBudgets = {
	nodesPerSlide: Number.MAX_SAFE_INTEGER,
	depth: Number.MAX_SAFE_INTEGER,
	motionSegments: 0,
	scheduleMs: 0,
	eventsPerShow: 0
}

const WRITTEN_PREFIXES = ["anim", "smil", "presentation", "svg", "xlink"] as const

const ELEMENT: Readonly<Record<string, string>> = {
	set: "anim:set",
	anim: "anim:animate",
	animClr: "anim:animateColor",
	animMotion: "anim:animateMotion",
	animRot: "anim:animateTransform",
	animScale: "anim:animateTransform",
	animEffect: "anim:transitionFilter",
	cmd: "anim:command",
	audio: "anim:audio",
	video: "anim:audio"
}

// Canonical attribute names the writer models; anything else on a rebuilt element is copied from its source.
const MODELED: ReadonlySet<string> = new Set([
	"smil:begin",
	"smil:end",
	"smil:dur",
	"smil:repeatCount",
	"smil:repeatDur",
	"smil:fill",
	"smil:restart",
	"smil:accelerate",
	"smil:decelerate",
	"smil:autoReverse",
	"presentation:node-type",
	"presentation:preset-class",
	"presentation:preset-id",
	"presentation:preset-sub-type",
	"presentation:group-id",
	"presentation:master-element",
	"smil:targetElement",
	"smil:attributeName",
	"smil:to",
	"smil:from",
	"smil:by",
	"smil:values",
	"smil:keyTimes",
	"smil:calcMode",
	"anim:formula",
	"smil:additive",
	"smil:accumulate",
	"anim:color-interpolation",
	"anim:color-interpolation-direction",
	"svg:path",
	"svg:type",
	"smil:type",
	"smil:subtype",
	"smil:direction",
	"smil:mode",
	"anim:command",
	"anim:iterate-type",
	"anim:iterate-interval",
	"xlink:href"
])

export interface OdpTimingContext {
	// The page fragment the timing is spliced into (undefined for a fresh page).
	readonly fragment: Fragment | undefined
	// The page's shapes, for target ids.
	readonly shapes: readonly ShapeNode[]
	// Ids the writer gave shapes that had none (document-unique), by model id.
	readonly ids?: ReadonlyMap<number, string>
	// Ids the writer gave the paragraphs a by-paragraph effect targets that had none, by odpParagraphKey.
	readonly paragraphIds?: ReadonlyMap<string, string>
	// What the ids this page's timing makes start with: xml:id is unique in the whole document (ODF 1.3 Part 1
	// §19.914), model shape and time node ids only on their slide, so a writer of several new pages names each apart.
	readonly idPrefix?: string
	// An id no element of the document holds, `base` itself when it is free: what the nodes the timing refers to are
	// named by when it is given.
	readonly newId?: (base: string) => string
	// The id for a node whose held markup has `id`: that one unless something else of the document has it.
	readonly heldId?: (id: string) => string
	// Markup an undo held for one element, read on its own; undefined when it does not read. Without it none is written.
	readonly heldFragment?: (raw: Uint8Array) => Fragment | undefined
	// The fragment a source ref names, also of markup an undo held: the names its elements had there.
	readonly sourceFragment?: (src: SourceRef) => Fragment | undefined
	// A colour as six hex digits by the page's own theme and colour map; without it (an ODF page has none) a theme slot is
	// our own theme's. undefined: a colour that stands for none, whose attribute is left out.
	readonly colorHex?: (color: ColorModel) => string | undefined
}

const refKey = (src: SourceRef): string =>
	`${src.part}|${src.format === "odp" ? String(src.fragment) : ""}|${String(src.epoch)}|${String(src.node)}`

function eachNode(root: TimeNode, visit: (node: TimeNode) => void): void {
	const stack = [root]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		visit(node)
		appendAll(stack, node.ctn.children)
		appendAll(stack, node.ctn.subTnLst ?? [])
	}
}

// The id each node of a page's timing as read has in the slide's timing: the reader numbers nodes in document order, the
// session keeps the numbers its steps name. A node the slide's timing has no more takes a negative one.
function sessionIds(read: TimingTree, tree: TimingTree): Map<number, number> {
	const known = new Map<string, number>()
	const out = new Map<number, number>()
	// By its element; what a frame holds of a medium's playback has none.
	const keyOf = (node: TimeNode, root: TimeNode): string | undefined => {
		if (node.ctn.src !== undefined) return refKey(node.ctn.src)
		if (node.kind === "behavior" && isMediaBehavior(node.behavior) && node.behavior.target.kind === "shape")
			return `media ${String(node.behavior.target.shape)}`

		return node === root ? "root" : undefined
	}

	eachNode(tree.root, node => {
		const key = keyOf(node, tree.root)

		if (key !== undefined) known.set(key, node.ctn.id)
	})

	let found = false

	eachNode(read.root, node => {
		const key = keyOf(node, read.root)
		const id = key === undefined ? undefined : known.get(key)

		found ||= node.ctn.src !== undefined && id !== undefined
		out.set(node.ctn.id, id ?? -node.ctn.id)
	})

	// Read from another markup of the page (one an undo put back): node for node, while the two are built alike.
	if (!found) {
		const pairs: [TimeNode, TimeNode][] = []

		if (alike(read.root, tree.root, pairs)) for (const [mine, theirs] of pairs) out.set(mine.ctn.id, theirs.ctn.id)
	}

	return out
}

function alike(a: TimeNode, b: TimeNode, pairs: [TimeNode, TimeNode][]): boolean {
	const [left, right] = [a, b].map(({ ctn }) => [...ctn.children, ...(ctn.subTnLst ?? [])]) as [TimeNode[], TimeNode[]]

	pairs.push([a, b])

	return a.kind === b.kind && left.length === right.length && left.every((child, k) => alike(child, right[k] as TimeNode, pairs))
}

// A page's timing as read, numbered as the slide's timing `tree` is, to compare the two.
export function odpTimingNumberedAs(read: TimingTree, tree: TimingTree | undefined): TimingTree {
	const ids = tree === undefined ? undefined : sessionIds(read, tree)

	if (ids === undefined || [...ids].every(([was, id]) => was === id)) return read

	const list = (conditions: TimeCondition[]): TimeCondition[] =>
		conditions.map(condition => (condition.tn === undefined ? condition : { ...condition, tn: ids.get(condition.tn) ?? condition.tn }))
	const visit = (node: TimeNode): TimeNode => {
		const { ctn } = node

		return {
			...node,
			ctn: {
				...ctn,
				id: ids.get(ctn.id) ?? ctn.id,
				stCondLst: list(ctn.stCondLst),
				endCondLst: list(ctn.endCondLst),
				...(ctn.prevCondLst === undefined ? {} : { prevCondLst: list(ctn.prevCondLst) }),
				...(ctn.nextCondLst === undefined ? {} : { nextCondLst: list(ctn.nextCondLst) }),
				children: ctn.children.map(visit),
				...(ctn.subTnLst === undefined ? {} : { subTnLst: ctn.subTnLst.map(visit) })
			}
		} as TimeNode
	}

	return { ...read, root: visit(read.root) }
}

// Where a node was read from, and what else of it only the writer goes by.
const NOT_COMPARED: ReadonlySet<string> = new Set(["src", "nextAt", "plays"])

// A node without where it was read from, its nodes numbered in order (a page read again numbers them anew).
function numbered(root: TimeNode): unknown {
	const order = new Map<number, number>()
	const number = (node: TimeNode): void => {
		order.set(node.ctn.id, order.size + 1)

		for (const child of [...node.ctn.children, ...(node.ctn.subTnLst ?? [])]) number(child)
	}
	const visit = (value: unknown, key = ""): unknown => {
		if (typeof value === "number") return key === "id" || key === "tn" ? (order.get(value) ?? -value) : value
		if (Array.isArray(value)) return value.map(item => visit(item))
		if (value === null || typeof value !== "object") return value

		return Object.fromEntries(
			Object.entries(value)
				.filter(([name]) => name !== "raw" && !NOT_COMPARED.has(name))
				.map(([name, item]) => [name, visit(item, name)])
		)
	}

	number(root)

	return visit(root)
}

// The id the writer names a target shape by: its source xml:id (else draw:id), or `prefix` + "id" + its model id.
export function odpTargetId(shape: ShapeNode, fragment?: Fragment, prefix = ""): string {
	if (fragment?.holds(shape.src)) {
		const attributes = fragment.attributes(shape.src.node)
		const id = attributes.get("xml:id") ?? attributes.get("draw:id")

		if (id !== undefined) return id
	}

	return `${prefix}id${String(shape.id)}`
}

// A paragraph target (ECMA p:pRg) is named in ODF as LibreOffice names it: smil:targetElement is the text:p's own
// xml:id (anim:sub-item="text" on the behaviours that animate the text). Keyed by shape id and paragraph index.
export function odpParagraphKey(shape: number, paragraph: number): string {
	return `${String(shape)}:${String(paragraph)}`
}

// The id the writer names paragraph `index` of `shape` by: its source xml:id (else text:id), or `prefix` + "id" + the
// shape's model id + "p" + the index.
export function odpParagraphId(shape: ShapeNode, index: number, fragment?: Fragment, prefix = ""): string {
	const src = odpOwnParagraphSource(shape, index)

	if (fragment?.holds(src)) {
		const attributes = fragment.attributes(src.node)
		const id = attributes.get("xml:id") ?? attributes.get("text:id")

		if (id !== undefined) return id
	}

	return `${prefix}id${String(shape.id)}p${String(index)}`
}

// A paragraph's source when it is the first of its body to name it (the text writer gives a source's ids to that one
// only; a later paragraph naming the same source is written as new).
export function odpOwnParagraphSource(shape: ShapeNode, index: number): SourceRef | undefined {
	const paragraphs = shape.text?.paragraphs ?? []
	const src = paragraphs[index]?.src

	if (src === undefined) return undefined

	for (let k = 0; k < index; k++) {
		const other = paragraphs[k]?.src

		if (
			other !== undefined &&
			other.format === src.format &&
			other.part === src.part &&
			other.node === src.node &&
			other.epoch === src.epoch &&
			(other.format !== "odp" || src.format !== "odp" || other.fragment === src.fragment)
		)
			return undefined
	}

	return src
}

// The element a paragraph is written from: with a text the shape's markup reads as (`was`) and is copied from, the one at
// its place there (its own ref may be of an earlier file); in one `written` anew, its own.
export function odpParagraphSource(shape: ShapeNode, index: number, was: ShapeNode | undefined, written: boolean): SourceRef | undefined {
	return written || was === undefined ? odpOwnParagraphSource(shape, index) : was.text?.paragraphs[index]?.src
}

// The paragraphs a slide's timing targets one by one (their written text:p elements need the ids odpParagraphId gives).
// `played`: with those only something plays on that is no time node (physics, CommonTimeNode.plays), marked so.
export function odpParagraphTargets(
	tree: TimingTree | undefined,
	played = false
): readonly { readonly shape: number; readonly paragraph: number; readonly played?: true }[] {
	const out = new Map<string, { readonly shape: number; readonly paragraph: number; readonly played?: true }>()
	const only = new Map<string, { readonly shape: number; readonly paragraph: number; readonly played: true }>()

	if (tree !== undefined)
		eachNode(tree.root, node => {
			const target = node.kind === "behavior" && !isMediaBehavior(node.behavior) ? node.behavior.common.target : undefined

			if (target?.kind === "text" && target.unit === "para" && target.start === target.end)
				out.set(odpParagraphKey(target.shape, target.start), { shape: target.shape, paragraph: target.start })

			for (const each of played ? (node.ctn.plays ?? []) : [])
				if (each?.kind === "text")
					only.set(odpParagraphKey(each.shape, each.start), { shape: each.shape, paragraph: each.start, played: true })
		})

	return [...out.values(), ...[...only].flatMap(([key, target]) => (out.has(key) ? [] : [target]))]
}

// The shapes a slide's timing targets (their written elements need the ids odpTargetId gives).
export function odpTargetIds(tree: TimingTree | undefined): ReadonlySet<number> {
	return targetedShapes(tree, () => true, true)
}

// Of those, the ones its markup names by their own ids (not only by a paragraph's, or by the playback a medium's frame
// holds).
export function odpShapeTargets(tree: TimingTree | undefined): ReadonlySet<number> {
	return targetedShapes(tree, target => !(target.kind === "text" && target.unit === "para" && target.start === target.end), false)
}

function targetedShapes(tree: TimingTree | undefined, counts: (target: AnimTarget) => boolean, media: boolean): ReadonlySet<number> {
	const out = new Set<number>()
	const add = (target: AnimTarget | undefined): void => {
		if (target !== undefined && target.kind !== "slide" && target.kind !== "sound" && counts(target)) out.add(target.shape)
	}
	const visit = (node: TimeNode): void => {
		for (const c of [...node.ctn.stCondLst, ...node.ctn.endCondLst]) add(c.tgtEl)

		if (node.kind === "behavior") {
			if (!isMediaBehavior(node.behavior)) add(node.behavior.common.target)
			else if (media) add(node.behavior.target)
		}

		for (const child of node.ctn.children) visit(child)
		for (const child of node.ctn.subTnLst ?? []) visit(child)
	}

	if (tree !== undefined) visit(tree.root)

	return out
}

function attribute(name: string, value: string | undefined): string {
	return value === undefined ? "" : ` ${name}="${escapeAttribute(value)}"`
}

function sameModel(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b)
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false

		return a.every((value, k) => sameModel(value, b[k]))
	}

	const left = a as Record<string, unknown>
	const right = b as Record<string, unknown>

	for (const key of Object.keys(left)) if (!NOT_COMPARED.has(key) && !sameModel(left[key], right[key])) return false
	for (const key of Object.keys(right)) if (!NOT_COMPARED.has(key) && left[key] === undefined && right[key] !== undefined) return false

	return true
}

// The element a node is written from the model over: its source, or the one of markup an undo held that it was read from.
interface Origin {
	readonly fragment: Fragment
	readonly node: number
	// Of held markup, what the element's children that are no time node play on by now (playedOn).
	readonly plays?: ReadonlyMap<number, string | undefined>
}

// The name a time node's element has.
function xmlIdOf(fragment: Fragment, element: number): string | undefined {
	const attributes = fragment.attributes(element)

	return attributes.get("xml:id") ?? attributes.get("anim:id")
}

// The children of a time node's element that are no time node themselves and play on something (physics).
function unmodeledChildren(fragment: Fragment, element: number): { readonly child: number; readonly target: string }[] {
	const { document } = fragment
	const out: { readonly child: number; readonly target: string }[] = []

	for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
		const name = fragment.name(child)
		const target = CONTAINERS.has(name) || BEHAVIORS.has(name) ? undefined : fragment.attributes(child).get("smil:targetElement")

		if (target !== undefined) out.push({ child, target })
	}

	return out
}

// Whether an after-effect's element waits (in its master, on a slide without a next click).
function waitsIn(fragment: Fragment, element: number): boolean {
	return element >= 0 && /^\s*indefinite\s*$/u.test(fragment.attributes(element).get("smil:begin") ?? "")
}

class OdfTimingWriter {
	private readonly fragment: Fragment | undefined
	private readonly pristine: ReadonlyMap<number, TimeNode>
	private readonly targetIds: ReadonlyMap<number, string>
	private readonly shapeNodes = new Map<number, ShapeNode>()
	private readonly paragraphIds: ReadonlyMap<string, string> | undefined
	private readonly givenIds: ReadonlyMap<number, string> | undefined
	private readonly prefix: string
	private readonly heldFragment: OdpTimingContext["heldFragment"]
	private readonly colorHex: NonNullable<OdpTimingContext["colorHex"]>
	// ctn ids named by a node condition, and the xml:id each is written with.
	private readonly referenced = new Map<number, string>()
	// Those of them put back by an undo under another name than the held markup gives: something else has that one now.
	private readonly renumbered = new Set<number>()

	// The source's id maps, for reading its begin and end lists again.
	private readonly reader: OdfTimingReader | undefined
	// After-effects (p:subTnLst members) and the xml:id of their master; the next-click ones per the node they are
	// written in (the next click's first group), and those with no next click (written in the master, waiting).
	private readonly masters = new Map<TimeNode, number>()
	private readonly placed = new Map<TimeNode, TimeNode[]>()
	private readonly waiting = new Set<TimeNode>()
	// The elements of the next-click after-effects as read.
	private readonly readAfterEffects: number[] = []
	private readonly sourceFragment: OdpTimingContext["sourceFragment"]
	// The elements with a child that is no time node and plays on a shape that goes by another name now.
	private readonly renamed: number[] = []
	// Of nodes under held markup that no longer says what they do, their elements in it.
	private readonly heldOrigins = new Map<TimeNode, Origin>()

	constructor(context: OdpTimingContext, tree: TimingTree, read: TimingTree | undefined) {
		this.fragment = context.fragment
		this.prefix = context.idPrefix ?? ""
		this.heldFragment = context.heldFragment
		this.sourceFragment = context.sourceFragment
		this.colorHex = context.colorHex ?? themelessHex
		this.paragraphIds = context.paragraphIds
		this.givenIds = context.ids

		const root = this.fragment === undefined ? -1 : this.sourceOf(tree.root)

		if (this.fragment !== undefined && root >= 0) {
			this.reader = new OdfTimingReader(this.fragment, NUMBERING_BUDGETS, context.shapes, context.paragraphIds)
			this.reader.number(root, 0)
			if (read !== undefined) this.reader.renumber(sessionIds(read, tree))
		}

		const pristine = read === undefined ? undefined : odpTimingNumberedAs(read, tree)

		const index = new Map<number, TimeNode>()
		const visitPristine = (node: TimeNode): void => {
			if (node.ctn.src !== undefined) index.set(node.ctn.src.node, node)

			for (const child of node.ctn.children) visitPristine(child)
			for (const child of node.ctn.subTnLst ?? []) {
				if (child.ctn.masterRel === "nextClick" && child.ctn.src !== undefined) this.readAfterEffects.push(child.ctn.src.node)

				visitPristine(child)
			}
		}

		if (pristine !== undefined) visitPristine(pristine.root)

		this.pristine = index

		const ids = new Map<number, string>(context.ids)
		const visitShapes = (shapes: readonly ShapeNode[]): void => {
			for (const shape of shapes) {
				ids.set(shape.id, context.ids?.get(shape.id) ?? odpTargetId(shape, this.fragment, this.prefix))
				this.shapeNodes.set(shape.id, shape)

				if (shape.children !== undefined) visitShapes(shape.children)
			}
		}

		visitShapes(context.shapes)
		this.targetIds = ids

		const byId = new Map<number, TimeNode>()
		const collect = (node: TimeNode): void => {
			byId.set(node.ctn.id, node)

			const source = node.ctn.plays === undefined ? -1 : this.sourceOf(node)

			if (source >= 0 && this.fragment !== undefined) {
				const children = unmodeledChildren(this.fragment, source)
				const plays = this.playedOn(children, node)

				if (children.some(({ child, target }) => (plays.get(child) ?? target) !== target)) this.renamed.push(source)
			}

			for (const c of [...node.ctn.stCondLst, ...node.ctn.endCondLst]) if (c.tn !== undefined) this.referenced.set(c.tn, "")

			for (const child of node.ctn.children) collect(child)

			for (const sub of node.ctn.subTnLst ?? []) {
				// An after-effect names its master by the master's xml:id.
				this.referenced.set(node.ctn.id, "")
				this.masters.set(sub, node.ctn.id)
				collect(sub)
			}
		}

		collect(tree.root)
		this.placeAfterEffects(tree.root)

		for (const id of this.referenced.keys()) {
			const node = byId.get(id)
			const source = node === undefined ? -1 : this.sourceOf(node)
			const held = (source < 0 || this.fragment === undefined) && node !== undefined ? heldId(node) : undefined
			const own = held ?? (source < 0 || this.fragment === undefined ? undefined : xmlIdOf(this.fragment, source))
			const made = `${this.prefix}anim${String(id)}`
			const name = (held === undefined ? own : context.heldId?.(held)) ?? own ?? context.newId?.(made) ?? made

			if (held !== undefined && name !== held) this.renumbered.add(id)

			this.referenced.set(id, name)
		}
	}

	// "On next click" after-effects go to the first group of the main sequence's next click; without one they wait in their
	// master. One the page has beside its master, in a later group of its click or in the next click of a triggered sequence
	// (as LibreOffice also writes them) stays there.
	private placeAfterEffects(root: TimeNode): void {
		const nexts: TimeNode[] = []
		const stack: TimeNode[] = [root]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			for (const sub of node.ctn.subTnLst ?? []) if (sub.ctn.masterRel === "nextClick") nexts.push(sub)

			appendAll(stack, node.ctn.children)
		}

		if (nexts.length === 0) return

		// Each node of a click with what it is in, the click, the one after it and whether that is the main sequence's.
		const places = new Map<
			number,
			{ readonly parent: TimeNode; readonly click: TimeNode; readonly next?: TimeNode; readonly main: boolean }
		>()
		const sequences: TimeNode[] = [root]

		for (let sequence = sequences.pop(); sequence !== undefined; sequence = sequences.pop()) {
			const clicks = sequence.ctn.children
			const main = sequence.ctn.nodeType === "mainSeq"

			if (sequence.kind !== "seq" && !main) {
				appendAll(sequences, clicks)

				continue
			}

			for (const [k, click] of clicks.entries()) {
				const next = clicks[k + 1]
				const inner: (readonly [TimeNode, TimeNode])[] = [[click, sequence]]

				for (let at = inner.pop(); at !== undefined; at = inner.pop()) {
					const [node, parent] = at

					places.set(node.ctn.id, { parent, click, main, ...(next === undefined ? {} : { next }) })
					for (const child of node.ctn.children) inner.push([child, node])
				}
			}
		}

		for (const sub of nexts) {
			const at = places.get(this.masters.get(sub) ?? -1)
			const read = sub.ctn.nextAt
			const next = at?.main === true || read === "next" ? at?.next : undefined
			const groups = at?.click.ctn.children ?? []
			const group = at === undefined ? -1 : groups.indexOf(at.parent)
			const own = group < 0 ? undefined : read === "beside" ? groups[group] : read === "after" ? groups[group + 1] : undefined
			const target = own ?? next?.ctn.children[0] ?? next

			if (target === undefined) {
				this.waiting.add(sub)
				continue
			}

			const list = this.placed.get(target)

			if (list === undefined) this.placed.set(target, [sub])
			else list.push(sub)
		}
	}

	// Whether the source element of `node` holds the next-click after-effects written in it as they are now, and no other one
	// (whose master went to another click, or went).
	private holds(node: TimeNode, source: number): boolean {
		const fragment = this.fragment

		if (fragment === undefined) return false

		const master = this.masters.has(node) ? fragment.attributes(source).get("presentation:master-element") : undefined

		// One whose master goes by another name now.
		if (master !== undefined && master !== this.referenced.get(this.masters.get(node) ?? -1)) return false
		// One that waits now where it did not, or the other way round.
		if (node.ctn.masterRel === "nextClick" && this.masters.has(node) && this.waiting.has(node) !== waitsIn(fragment, source))
			return false

		const { document } = fragment
		const within = (own: number): boolean => document.start(own) >= document.start(source) && document.end(own) <= document.end(source)

		if (this.renamed.some(within)) return false
		if (this.readAfterEffects.length === 0 && this.placed.size === 0 && this.waiting.size === 0) return true

		const written = new Set<number>()
		let same = true

		eachNode(node, at => {
			// (A behaviour's stand beside it.)
			const waiting = at === node && at.kind === "behavior" ? [] : (at.ctn.subTnLst ?? []).filter(sub => this.waiting.has(sub))

			for (const sub of [...(this.placed.get(at) ?? []), ...waiting]) {
				const own = this.sourceOf(sub)

				written.add(own)
				same &&= own >= 0 && own !== source && within(own) && sameModel(sub, this.pristine.get(own)) && this.holds(sub, own)
			}
		})

		return same && this.readAfterEffects.every(own => own === source || !within(own) || written.has(own))
	}

	private sourceOf(node: TimeNode): number {
		const src = node.ctn.src
		const fragment = this.fragment

		return fragment?.holds(src) ? src.node : -1
	}

	private originOf(node: TimeNode): Origin | undefined {
		const source = this.sourceOf(node)

		return source >= 0 && this.fragment !== undefined ? { fragment: this.fragment, node: source } : this.heldOrigins.get(node)
	}

	// The element an iterated container's first behaviour animates.
	private iteratedName(node: TimeNode): string | undefined {
		const stack: TimeNode[] = [node]

		for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
			if (at.kind === "behavior")
				return this.targetName(isMediaBehavior(at.behavior) ? at.behavior.target : at.behavior.common.target)

			for (let k = at.ctn.children.length - 1; k >= 0; k--) {
				const child = at.ctn.children[k]

				if (child !== undefined) stack.push(child)
			}
		}

		return undefined
	}

	private targetName(target: AnimTarget): string | undefined {
		if (target.kind === "slide" || target.kind === "sound") return undefined

		if (target.kind === "text" && target.unit === "para" && target.start === target.end) {
			const shape = this.shapeNodes.get(target.shape)
			const given = this.paragraphIds?.get(odpParagraphKey(target.shape, target.start))

			if (given !== undefined) return given
			if (shape !== undefined) return odpParagraphId(shape, target.start, this.fragment, this.prefix)
		}

		return this.targetIds.get(target.shape) ?? `${this.prefix}id${String(target.shape)}`
	}

	private attributesOf(src: SourceRef | undefined): ReadonlyMap<string, string> | undefined {
		const fragment = src === undefined || this.fragment?.holds(src) === true ? this.fragment : this.sourceFragment?.(src)

		return src !== undefined && fragment?.holds(src) === true ? fragment.attributes(src.node) : undefined
	}

	// What the element of a target is named by when written (undefined: nothing, or it is not on the page).
	private writtenName(target: AnimTarget | null | undefined): string | undefined {
		if (target === null || target === undefined || target.kind === "slide" || target.kind === "sound") return undefined

		const shape = this.shapeNodes.get(target.shape)

		if (shape === undefined) return undefined

		if (target.kind === "text" && target.unit === "para") {
			const attributes = this.attributesOf(odpOwnParagraphSource(shape, target.start))

			return (
				this.paragraphIds?.get(odpParagraphKey(shape.id, target.start)) ?? attributes?.get("xml:id") ?? attributes?.get("text:id")
			)
		}

		const attributes = this.attributesOf(shape.src)

		return this.givenIds?.get(shape.id) ?? attributes?.get("xml:id") ?? attributes?.get("draw:id")
	}

	// What the children of an element of `node` that are no time node play on by now (undefined: not known), by child: what
	// each played on when read, else by the names `targets` gives.
	private playedOn(
		children: ReturnType<typeof unmodeledChildren>,
		node: TimeNode,
		targets?: ReadonlyMap<string, string>
	): Map<number, string | undefined> {
		const plays = node.ctn.plays?.length === children.length ? node.ctn.plays : []

		return new Map(children.map(({ child, target }, k) => [child, this.writtenName(plays[k]) ?? targets?.get(target)]))
	}

	// Whether markup an undo held for a node still says what the node does: not one with edits no save had written when the
	// undo's step came or made since, nor one whose targets go by other names now. Of those the nodes keep its elements.
	private readsAs(raw: Uint8Array, node: TimeNode): boolean {
		const fragment = this.heldFragment?.(raw)

		if (fragment === undefined) return true

		const element = fragment.document.firstChildElement(fragment.document.documentElement())
		const reader = new OdfTimingReader(fragment, NUMBERING_BUDGETS, [])
		const stack = [node]

		for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
			const targets = [...at.ctn.stCondLst, ...at.ctn.endCondLst].map(condition => condition.tgtEl)

			if (at.kind === "behavior") targets.push(isMediaBehavior(at.behavior) ? at.behavior.target : at.behavior.common.target)

			for (const target of targets) {
				const id = target === undefined ? undefined : this.targetName(target)

				if (target !== undefined && id !== undefined) reader.name(id, target)
			}

			appendAll(stack, at.ctn.children)
			appendAll(stack, at.ctn.subTnLst ?? [])
		}

		reader.number(element, 0)

		const read = reader.node(element)

		if (read !== undefined) reader.afterEffectsOf(read)

		if (read === undefined) return false

		const pairs: [TimeNode, TimeNode][] = []
		const same = alike(read, node, pairs)

		const kept = same ? pairs : this.partsOf(read, node, fragment)
		const named = kept.flatMap(([theirs, mine]) =>
			theirs.ctn.src === undefined || mine.kind !== "behavior"
				? []
				: [[fragment.attributes(theirs.ctn.src.node).get("smil:targetElement") ?? "", this.iteratedName(mine) ?? ""] as const]
		)
		// (By the names its behaviours have for theirs, where it is not known what one played on.)
		const targets = new Map(named.filter(([was, now]) => was !== "" && now !== ""))
		const held = kept.flatMap(([theirs, mine]) => {
			const own = theirs.ctn.src?.node
			const children = own === undefined || mine.kind === "behavior" ? [] : unmodeledChildren(fragment, own)

			return own === undefined ? [] : [{ mine, own, children, plays: this.playedOn(children, mine, targets) }]
		})

		if (
			same &&
			sameModel(numbered(read), numbered(node)) &&
			this.holdsPlaced(fragment, pairs) &&
			!this.namesRenumbered(node) &&
			held.every(({ children, plays }) => children.every(({ child, target }) => plays.get(child) === target))
		)
			return true

		for (const { mine, own, plays } of held) this.heldOrigins.set(mine, { fragment, node: own, plays })

		return false
	}

	// Whether anything in `node`'s subtree is, begins or ends with, or is an after-effect of an effect of another name now.
	private namesRenumbered(node: TimeNode): boolean {
		if (this.renumbered.size === 0) return false

		let found = false

		eachNode(node, at => {
			found ||=
				this.renumbered.has(at.ctn.id) ||
				this.renumbered.has(this.masters.get(at) ?? -1) ||
				[...at.ctn.stCondLst, ...at.ctn.endCondLst].some(({ tn }) => tn !== undefined && this.renumbered.has(tn))
		})

		return found
	}

	// The nodes read from held markup that is built otherwise now, each with the one it is of: all of them while only
	// after-effects differ (this one's, in another click's markup, or another's in this).
	private partsOf(read: TimeNode, node: TimeNode, fragment: Fragment): [TimeNode, TimeNode][] {
		const pairs: [TimeNode, TimeNode][] = []
		const pair = (theirs: TimeNode, mine: TimeNode): boolean => {
			const own = theirs.ctn.children.filter(
				({ ctn: { src } }) => src === undefined || !fragment.attributes(src.node).has("presentation:master-element")
			)
			const subs = theirs.ctn.subTnLst ?? []
			const held = (mine.ctn.subTnLst ?? []).filter(sub => sub.ctn.masterRel !== "nextClick" || this.waiting.has(sub))

			pairs.push([theirs, mine])

			return (
				theirs.kind === mine.kind &&
				own.length === mine.ctn.children.length &&
				own.every((child, k) => pair(child, mine.ctn.children[k] as TimeNode)) &&
				(subs.length !== held.length || subs.every((sub, k) => pair(sub, held[k] as TimeNode)))
			)
		}

		return pair(read, node) ? pairs : [[read, node]]
	}

	// Whether held markup has the next-click after-effects of a subtree (and no other) where they are written now. `pairs`:
	// the nodes read from it, each with the subtree's.
	private holdsPlaced(fragment: Fragment, pairs: readonly (readonly [TimeNode, TimeNode])[]): boolean {
		if (this.placed.size === 0 && this.waiting.size === 0) return true

		const elements = new Map(pairs.map(([theirs, mine]) => [mine, theirs.ctn.src?.node ?? -1]))
		let within = 0

		for (const [node, element] of elements) {
			for (const sub of this.placed.get(node) ?? []) {
				const own = elements.get(sub) ?? -1

				if (own < 0 || fragment.document.parent(own) !== element || waitsIn(fragment, own)) return false

				within++
			}

			for (const sub of node.ctn.subTnLst ?? []) {
				if (sub.ctn.masterRel !== "nextClick") continue
				if (!this.waiting.has(sub)) within--
				else if (!waitsIn(fragment, elements.get(sub) ?? -1)) return false
			}
		}

		return within === 0
	}

	private conditionList(conditions: readonly TimeCondition[]): string | undefined {
		const out: string[] = []

		for (const c of conditions) {
			const delay = c.delay === "indefinite" ? undefined : c.delay
			const offset = delay === undefined || delay === 0 ? "" : `${delay < 0 ? "-" : "+"}${formatClock(Math.abs(delay))}`

			if (c.tn !== undefined) {
				out.push(
					`${this.referenced.get(c.tn) ?? `anim${String(c.tn)}`}.${c.evt === "onEnd" || c.evt === "end" ? "end" : "begin"}${offset}`
				)
			} else if (c.evt === "onNext") {
				out.push("next")
			} else if (c.evt === "onMediaBookmark") {
				// ODF has no media bookmarks: started on a click of the clip instead, as PowerPoint's Fallback for readers
				// without p14 starts it (a conversion reports it); a clip not written waits.
				const name = c.tgtEl === undefined ? undefined : this.targetName(c.tgtEl)

				out.push(name === undefined ? "indefinite" : `${name}.click${offset}`)
			} else if (c.evt !== undefined && c.tgtEl !== undefined && this.targetName(c.tgtEl) !== undefined) {
				const event =
					c.evt === "onClick"
						? "click"
						: c.evt === "onDblClick"
							? "dblclick"
							: c.evt === "onMouseOver"
								? "mouseover"
								: c.evt === "onMouseOut"
									? "mouseout"
									: c.evt === "onBegin" || c.evt === "begin"
										? "begin"
										: "end"

				out.push(`${this.targetName(c.tgtEl) ?? ""}.${event}${offset}`)
			} else if (c.evt === undefined) {
				out.push(c.delay === "indefinite" ? "indefinite" : formatClock(c.delay))
			}
		}

		return out.length === 0 ? undefined : out.join(";")
	}

	// A begin or end list as the source wrote it when it reads as the model holds it (tokens the model cannot hold, such as a
	// page's id, stay), else written from the model.
	private conditionText(node: TimeNode, name: "smil:begin" | "smil:end", conditions: readonly TimeCondition[]): string | undefined {
		const source = this.sourceOf(node)
		const own = source < 0 || this.fragment === undefined ? undefined : this.fragment.attributes(source).get(name)

		if (own !== undefined && this.reader !== undefined && sameModel(this.reader.conditions(own), conditions)) return own

		return this.conditionList(conditions)
	}

	private ctnAttributes(node: TimeNode): string {
		const ctn = node.ctn
		const preset = presetToOdf(ctn.presetClass, ctn.presetID, ctn.presetSubtype)
		const xmlId = this.referenced.get(ctn.id)
		// anim:command takes no timing of its own beyond its begin and end (ODF 1.3 Part 3 §15.6.1, its schema: no
		// smil:dur, smil:fill, repeats, restart, acceleration or reverse).
		const timed = !(node.kind === "behavior" && node.behavior.type === "cmd")

		return (
			attribute(
				"smil:begin",
				this.waiting.has(node) && node.kind !== "behavior" ? "indefinite" : this.conditionText(node, "smil:begin", ctn.stCondLst)
			) +
			attribute("smil:end", this.conditionText(node, "smil:end", ctn.endCondLst)) +
			(timed ? this.timingAttributes(ctn) : "") +
			attribute("presentation:node-type", ctn.nodeType === undefined ? undefined : NODE_TYPES_TO_ODF[ctn.nodeType]) +
			attribute("presentation:preset-class", ctn.presetClass === undefined ? undefined : CLASS_TO_ODF[ctn.presetClass]) +
			attribute("presentation:preset-id", preset.id ?? ctn.presetName) +
			attribute("presentation:preset-sub-type", preset.subtype ?? ctn.presetSubtypeName) +
			attribute("presentation:group-id", ctn.grpId === undefined ? undefined : String(ctn.grpId)) +
			(xmlId === undefined || this.hasOwnXmlId(node) ? "" : attribute("xml:id", xmlId)) +
			// ODF 1.3 allows it on containers (common-anim-attlist): a behaviour's goes on the par afterEffect() wraps it in.
			attribute(
				"presentation:master-element",
				node.kind === "behavior" ? undefined : this.referenced.get(this.masters.get(node) ?? -1)
			)
		)
	}

	private timingAttributes(ctn: CommonTimeNode): string {
		return (
			attribute("smil:dur", ctn.dur === undefined ? undefined : formatClock(ctn.dur)) +
			attribute(
				"smil:repeatCount",
				ctn.repeatCount === undefined
					? undefined
					: ctn.repeatCount === "indefinite"
						? "indefinite"
						: decimal(ctn.repeatCount / 1000)
			) +
			attribute("smil:repeatDur", ctn.repeatDur === undefined ? undefined : formatClock(ctn.repeatDur)) +
			attribute("smil:fill", ctn.fill) +
			attribute("smil:restart", ctn.restart) +
			attribute("smil:accelerate", ctn.accel === undefined ? undefined : decimal(ctn.accel / 100000)) +
			attribute("smil:decelerate", ctn.decel === undefined ? undefined : decimal(ctn.decel / 100000)) +
			attribute("smil:autoReverse", ctn.autoRev === undefined ? undefined : String(ctn.autoRev))
		)
	}

	private hasOwnXmlId(node: TimeNode): boolean {
		const source = this.sourceOf(node)

		return source >= 0 && this.fragment !== undefined && xmlIdOf(this.fragment, source) !== undefined
	}

	// The source element's start tag up to its ">" or "/>", when its attributes are exactly the ones `head` writes.
	private sourceHead({ fragment, node: source }: Origin, head: string, around: number): Uint8Array | undefined {
		const { document } = fragment
		// (Held markup has the declarations it is read with.)
		const scope = fragment === this.fragment ? undefined : this.scopeAt(around)
		const written = [...head.matchAll(/\s([^\s=]+)="([^"]*)"/gu)].map(match => {
			const value = encodeUtf8(match[2] ?? "")

			return `${match[1] ?? ""}\u0000${decodeCharacterData(value, 0, value.length, true)}`
		})
		const own = document
			.attributes(source)
			.filter(({ name, value }) => scope === undefined || !/^xmlns(?::|$)/u.test(name) || scope.get(name.slice(6)) !== value)
			.map(attribute => `${attribute.name}\u0000${attribute.value}`)

		if (written.length !== own.length) return undefined

		written.sort()
		own.sort()

		if (written.some((entry, k) => entry !== own[k])) return undefined

		const raw = document.bytes.subarray(document.start(source), document.openEnd(source))
		const tag = scope === undefined ? raw : inScope(raw, scope)
		let end = tag.length - 1

		if (document.isSelfClosing(source)) {
			end--

			while (end > 0 && (tag[end - 1] === 0x20 || tag[end - 1] === 0x09 || tag[end - 1] === 0x0a || tag[end - 1] === 0x0d)) end--
		}

		return tag.subarray(0, end)
	}

	// The source element's attributes the writer does not model, as written (a preset id the table has no number for
	// included, and anim:sub-item unless the writer wrote one). `around` as in node().
	private unmodeled(origin: Origin | undefined, wroteSubItem: boolean, around: number): string {
		if (origin === undefined) return ""

		const { fragment, node: source } = origin
		const held = fragment !== this.fragment
		const scope = held ? this.scopeAt(around) : undefined
		let out = ""

		for (const written of fragment.document.attributes(source)) {
			const colon = written.name.indexOf(":")
			const prefix = colon < 0 ? "" : written.name.slice(0, colon)

			// The element's own namespace declarations travel with it.
			if (written.name === "xmlns" || prefix === "xmlns") {
				if (scope?.get(prefix === "" ? "" : written.name.slice(6)) !== written.value) out += attribute(written.name, written.value)

				continue
			}

			const local = colon < 0 ? written.name : written.name.slice(colon + 1)
			const name =
				prefix === "" ? local : prefix === "xml" ? `xml:${local}` : canonicalName(fragment.namespaces.uri(source, prefix), local)

			if (name === "anim:sub-item" && wroteSubItem) continue
			// (Held markup's own id is written where something names it.)
			if (held && (name === "xml:id" || name === "anim:id")) continue
			// Preset ids and subtypes are the model's too (presetName/presetSubtypeName hold names without a number).
			if (MODELED.has(name)) continue

			out += attribute(written.name, written.value)
		}

		return out
	}

	// ODF colours have no alpha: it is left off.
	private color(color: ColorModel): string | undefined {
		const hex = this.colorHex(color)

		return hex === undefined ? undefined : `#${hex.toLowerCase()}`
	}

	private colorOffset(by: ColorOffset): string | undefined {
		return "kind" in by ? this.color(by) : `hsl(${decimal(by.h / 60_000)},${decimal(by.s / 1000)}%,${decimal(by.l / 1000)}%)`
	}

	// The namespaces in scope where a node with nothing written from the page `around` it, or in that element, goes.
	private scopeAt(around: number): ReadonlyMap<string, string> | undefined {
		return this.fragment?.namespaces.inScope(around < 0 ? this.fragment.document.documentElement() : around)
	}

	// An element's children that are no time node (loext:animatePhysics, anim:param), which one written over it keeps: each by
	// the last sibling before it that stays (-1: before them all). One goes with all else that played on its target while
	// what played on another stays (a shape deleted): LibreOffice shows no slide with an animation of nothing.
	private keptChildren(origin: Origin | undefined, node: TimeNode): ReadonlyMap<number, EmitPiece[]> {
		const out = new Map<number, EmitPiece[]>()

		if (origin === undefined) return out

		const { fragment, node: source } = origin
		const { document } = fragment
		const plays = origin.plays ?? (node.ctn.plays === undefined ? undefined : this.playedOn(unmodeledChildren(fragment, source), node))
		const stay = new Set(node.ctn.children.map(child => this.placeIn(origin, child)))
		const targetOf = (child: number): string => fragment.attributes(child).get("smil:targetElement") ?? ""
		const staying = new Set([...stay].flatMap(child => (child < 0 ? [] : [targetOf(child)])))
		const gone = new Set<string>()
		let after = -1

		for (let child = document.firstChildElement(source); child >= 0 && staying.size > 0; child = document.nextSiblingElement(child)) {
			const name = fragment.name(child)

			if ((CONTAINERS.has(name) || BEHAVIORS.has(name)) && !staying.has(targetOf(child))) gone.add(targetOf(child))
		}

		for (let child = document.firstChildElement(source); child >= 0; child = document.nextSiblingElement(child)) {
			const name = fragment.name(child)

			if (CONTAINERS.has(name) || BEHAVIORS.has(name)) {
				if (stay.has(child)) after = child

				continue
			}

			const was = targetOf(child)

			if (was !== "" && gone.has(was)) continue

			const target = plays?.get(child)

			// (Held markup may play on an element the page has no more.)
			if (was !== "" && fragment !== this.fragment && target === undefined) continue

			const piece =
				target !== undefined && target !== was
					? encodeUtf8(
							decodeUtf8(document.raw(child)).replace(
								/([\w.-]+:targetElement\s*=\s*)(?:"[^"]*"|'[^']*')/u,
								(_, name: string) => `${name}"${escapeAttribute(target)}"`
							)
						)
					: fragment === this.fragment
						? { hole: child }
						: document.raw(child)
			const list = out.get(after)

			if (list === undefined) out.set(after, [piece])
			else list.push(piece)
		}

		return out
	}

	// The element of a node in the markup `origin` is of, or -1. (In held markup also one a save has a source for since.)
	private placeIn(origin: Origin, node: TimeNode): number {
		const own = origin.fragment === this.fragment ? this.originOf(node) : this.heldOrigins.get(node)

		return own?.fragment === origin.fragment ? own.node : -1
	}

	// `own`: the attributes of the source element the behaviour is rebuilt from, when it is one of the same kind.
	private behaviorAttributes(behavior: Behavior, own: ReadonlyMap<string, string> | undefined): string {
		if (isMediaBehavior(behavior)) {
			return attribute("xlink:href", behavior.target.kind === "sound" ? behavior.target.name : undefined)
		}

		const common = behavior.common
		const target = this.targetName(common.target)
		const first = common.attrNames[0]
		const name = first === undefined ? undefined : (attributeToOdf(first) ?? first)
		const head =
			attribute("smil:targetElement", target) +
			(common.target.kind === "text" ? attribute("anim:sub-item", "text") : "") +
			attribute("smil:additive", common.additive === "sum" ? "sum" : common.additive === "repl" ? "replace" : undefined) +
			attribute("smil:accumulate", common.accumulate === "always" ? "sum" : undefined)

		switch (behavior.type) {
			case "set":
				return (
					head +
					attribute("smil:attributeName", name) +
					attribute(
						"smil:to",
						behavior.to === undefined
							? undefined
							: typeof behavior.to === "object"
								? (this.color(behavior.to) ?? own?.get("smil:to"))
								: first === "style.fontSize"
									? animatedToOdf(first, behavior.to)
									: String(behavior.to)
					)
				)
			case "anim": {
				const values = behavior.tavLst.map(tav =>
					tav.val === undefined ? "" : typeof tav.val === "object" ? (this.color(tav.val) ?? "") : animatedToOdf(first, tav.val)
				)
				const times = behavior.tavLst.map(tav => (tav.tm === "indefinite" ? "0" : decimal(tav.tm / 100000)))
				const single = (value: string | undefined): string | undefined =>
					value === undefined ? undefined : animatedToOdf(first, value)
				const fmla = behavior.tavLst.find(tav => tav.fmla !== undefined)?.fmla

				return (
					head +
					attribute("smil:attributeName", name) +
					(values.length > 0
						? attribute("smil:values", values.join(";")) + attribute("smil:keyTimes", times.join(";"))
						: attribute("smil:from", single(behavior.from)) +
							attribute("smil:to", single(behavior.to)) +
							attribute("smil:by", single(behavior.by))) +
					attribute("anim:formula", fmla === undefined ? undefined : formulaToOdf(fmla)) +
					attribute("smil:calcMode", behavior.calcmode === "discrete" ? "discrete" : undefined)
				)
			}
			case "animClr": {
				// As the source has it when it reads as the model holds it (not at all included) or the model's cannot be written.
				const color = (key: "from" | "to" | "by"): string => {
					const value = behavior[key]
					const was = own?.get(`smil:${key}`)
					const reads = key === "by" ? colorOffsetFromOdf(was) : colorFromOdf(was)

					return attribute(
						`smil:${key}`,
						sameModel(reads, value) ? was : value === undefined ? undefined : (this.colorOffset(value) ?? was)
					)
				}

				return (
					head +
					attribute("smil:attributeName", name) +
					color("from") +
					color("to") +
					color("by") +
					attribute("anim:color-interpolation", behavior.clrSpc) +
					attribute(
						"anim:color-interpolation-direction",
						behavior.dir === undefined ? undefined : behavior.dir === "ccw" ? "counter-clockwise" : "clockwise"
					)
				)
			}
			case "animMotion":
				// ODF 1.3 requires smil:attributeName on anim:animateMotion (common-anim-named-target-attlist); a motion that
				// names none is written "translate", which reads back as naming none. svg:path is SVG path data, which has
				// no §19.5.4 E end mark.
				return (
					head +
					attribute("smil:attributeName", name ?? MOTION_ATTRIBUTE) +
					attribute("svg:path", behavior.path === undefined ? undefined : svgMotionPath(behavior.path))
				)
			case "animRot": {
				const angle = (value: number | undefined): string | undefined => (value === undefined ? undefined : decimal(value / 60000))

				return (
					head +
					attribute("smil:attributeName", "transform") +
					attribute("svg:type", "rotate") +
					attribute("smil:by", angle(behavior.by)) +
					attribute("smil:from", angle(behavior.from)) +
					attribute("smil:to", angle(behavior.to))
				)
			}
			case "animScale": {
				const point = (value: { readonly x: number; readonly y: number } | undefined): string | undefined =>
					value === undefined ? undefined : `${decimal(value.x / 100000)},${decimal(value.y / 100000)}`

				return (
					head +
					attribute("smil:attributeName", "transform") +
					attribute("svg:type", "scale") +
					attribute("smil:by", point(behavior.by)) +
					attribute("smil:from", point(behavior.from)) +
					attribute("smil:to", point(behavior.to))
				)
			}
			case "animEffect": {
				const filter = filterToOdf(behavior.filter ?? "fade") ?? { type: "fade", subtype: "crossfade", reverse: false }
				// The source's own names while they read as the model's filter: types without an entry, other subtypes of one.
				const kept = own !== undefined && odfFilter(own) === behavior.filter ? own : undefined

				return (
					head +
					(kept === undefined
						? attribute("smil:type", filter.type) +
							attribute("smil:subtype", filter.subtype) +
							attribute("smil:direction", filter.reverse ? "reverse" : undefined)
						: ["smil:type", "smil:subtype", "smil:direction"].map(key => attribute(key, kept.get(key))).join("")) +
					attribute("smil:mode", behavior.transition === "out" ? "out" : undefined)
				)
			}
			case "cmd": {
				const command = behavior.cmd.startsWith("playFrom")
					? "play"
					: behavior.cmd === "togglePause"
						? "toggle-pause"
						: behavior.cmd === "stop"
							? "stop"
							: behavior.cmd

				return head + attribute("anim:command", behavior.cmdType === "verb" ? "verb" : command)
			}
		}
	}

	// Declarations for the prefixes the writer uses that the page does not bind as such (a file that declares the
	// animation namespace on its timing root only); the source root's own declarations are copied with it.
	declarations(source: number, written: string): string {
		const fragment = this.fragment

		if (fragment === undefined) return ""

		const document = fragment.document
		const scope = source >= 0 ? document.parent(source) : document.firstChildElement(document.documentElement())
		const own = source >= 0 ? new Set(document.attributes(source).map(entry => entry.name)) : new Set<string>()
		let out = ""

		for (const prefix of WRITTEN_PREFIXES) {
			const uri = OdfNs[prefix]

			if (!written.includes(`${prefix}:`)) continue
			if (scope >= 0 && fragment.namespaces.prefixFor(scope, uri) === prefix) continue
			if (own.has(`xmlns:${prefix}`)) continue

			out += attribute(`xmlns:${prefix}`, uri)
		}

		return out
	}

	// The source element of the tree's root, when it is the element written for it.
	rootSource(tree: TimingTree): number {
		const source = this.sourceOf(tree.root)

		return source >= 0 && this.fragment?.name(source) === "anim:par" ? source : -1
	}

	// `around`: the source element of the nearest written ancestor that has one (whose namespace scope this node is in).
	node(node: TimeNode, out: EmitPiece[], around = -1): void {
		// A medium's own playback node: ODF keeps those options in its frame's draw:plugin (pluginPlayback), and
		// anim:audio plays a sound, never a shape.
		if (node.kind === "behavior" && isMediaBehavior(node.behavior) && node.behavior.target.kind === "shape") return

		const source = this.sourceOf(node)
		const before = source >= 0 ? this.pristine.get(source) : undefined
		// (A page of another document has no use for it: a converted deck's is another format's.)
		const held = source < 0 && this.heldFragment !== undefined ? heldMarkup(node.ctn) : undefined

		// A node whose source a save took out, put back by an undo: written as its source was while that says the same.
		if (held !== undefined && this.readsAs(held, node)) {
			out.push(this.fragment === undefined ? held : inScope(held, this.scopeAt(around) ?? new Map()))

			return
		}

		if (source >= 0 && before !== undefined && sameModel(node, before) && this.holds(node, source)) {
			out.push({ hole: source })

			// A behaviour's after-effects stand beside it, outside its element.
			if (node.kind === "behavior")
				for (const sub of node.ctn.subTnLst ?? [])
					if (sub.ctn.masterRel !== "nextClick" || this.waiting.has(sub)) this.afterEffect(sub, out, around)

			return
		}

		const name =
			node.kind === "behavior"
				? (ELEMENT[node.behavior.type] ?? "anim:set")
				: node.kind === "seq"
					? "anim:seq"
					: node.ctn.iterate !== undefined
						? "anim:iterate"
						: "anim:par"
		const fragment = this.fragment
		const origin = this.originOf(node)
		const own = origin?.fragment.name(origin.node) === name ? origin : undefined
		const sameElement = own !== undefined && source >= 0
		let head = `<${name}${this.ctnAttributes(node)}`

		if (node.kind === "behavior") head += this.behaviorAttributes(node.behavior, own?.fragment.attributes(own.node))

		if (node.ctn.iterate !== undefined && node.kind !== "behavior") {
			const iterate = node.ctn.iterate

			head +=
				// What it iterates (its children animate the same element).
				attribute("smil:targetElement", this.iteratedName(node)) +
				attribute("anim:iterate-type", iterate.type === "wd" ? "by-word" : iterate.type === "lt" ? "by-letter" : "by-paragraph") +
				// ODF has no share of the duration (tmPct): its time from the effect's duration.
				attribute(
					"anim:iterate-interval",
					formatDuration("ms" in iterate.interval ? iterate.interval.ms : (iterate.interval.pct / 100000) * naturalSpan(node))
				)
		}

		head += this.unmodeled(
			own,
			node.kind === "behavior" && !isMediaBehavior(node.behavior) && node.behavior.common.target.kind === "text",
			around
		)

		// After-effects: in their master, after its children (a behaviour's beside it), and those of the click before.
		const subs = (node.ctn.subTnLst ?? []).filter(sub => sub.ctn.masterRel !== "nextClick" || this.waiting.has(sub))
		const children = node.ctn.children
		const after = [...(node.kind === "behavior" ? [] : subs), ...(this.placed.get(node) ?? [])]
		// The source's own start tag when it says the same (its attribute order and quoting kept).
		const open = own === undefined ? head : (this.sourceHead(own, head, around) ?? head)
		const kept = this.keptChildren(own, node)

		if (children.length === 0 && after.length === 0 && kept.size === 0 && node.kind === "behavior") {
			out.push(typeof open === "string" ? `${open}/>` : concatBytes(open, encodeUtf8("/>")))

			for (const sub of subs) this.afterEffect(sub, out, around)

			return
		}

		out.push(typeof open === "string" ? `${open}>` : concatBytes(open, encodeUtf8(">")))

		// The page transition par stays first in the root, as LibreOffice reads it.
		if (sameElement && fragment !== undefined && node.ctn.nodeType === "tmRoot") {
			for (let child = fragment.document.firstChildElement(source); child >= 0; child = fragment.document.nextSiblingElement(child)) {
				if (isTransitionPar(fragment, child)) out.push({ hole: child })
			}
		}

		appendAll(out, kept.get(-1) ?? [])

		for (const child of children) {
			// (Before writing it: a child with held markup of its own may then go by that.)
			const place = own === undefined ? -1 : this.placeIn(own, child)

			this.node(child, out, sameElement ? source : around)

			if (place >= 0) appendAll(out, kept.get(place) ?? [])
		}

		for (const sub of after) this.afterEffect(sub, out, sameElement ? source : around)

		out.push(`</${name}>`)
	}

	// An after-effect: a container carries presentation:master-element itself; a behaviour (which may not) is wrapped in
	// a par that does, beginning with where it is written (or waiting, when the slide has no next click).
	private afterEffect(sub: TimeNode, out: EmitPiece[], around: number): void {
		if (sub.kind !== "behavior") {
			this.node(sub, out, around)

			return
		}

		out.push(
			`<anim:par${attribute("smil:begin", this.waiting.has(sub) ? "indefinite" : undefined)} smil:fill="hold"${attribute(
				"presentation:master-element",
				this.referenced.get(this.masters.get(sub) ?? -1)
			)}>`
		)
		this.node(sub, out, around)
		out.push("</anim:par>")
	}
}

function merge(pieces: readonly EmitPiece[]): EmitPiece[] {
	const out: EmitPiece[] = []

	for (const piece of pieces) {
		const last = out[out.length - 1]

		if (typeof piece === "string" && typeof last === "string") out[out.length - 1] = last + piece
		else out.push(piece)
	}

	return out
}

// The page's timing root markup: its source span when nothing in it changed, no pieces when the page lost its timing.
// `pristine` is the timing as read from the fragment (readOdpTiming), so only nodes that differ are written again.
export function odpTimingMarkup(
	context: OdpTimingContext,
	tree: TimingTree | undefined,
	pristine: TimingTree | undefined
): readonly EmitPiece[] {
	if (tree === undefined) return []

	const out: EmitPiece[] = []
	const writer = new OdfTimingWriter(context, tree, pristine)

	writer.node(tree.root, out)

	const pieces = merge(out)
	const head = pieces[0]

	// The root written anew declares the prefixes its markup uses that the page does not bind as such (a file that
	// declares the animation namespace on its timing root only).
	if (typeof head === "string") {
		const declarations = writer.declarations(writer.rootSource(tree), pieces.filter(piece => typeof piece === "string").join(""))
		const end = head.indexOf(">")

		if (declarations !== "" && end > 0) {
			const close = head[end - 1] === "/" ? end - 1 : end

			pieces[0] = head.slice(0, close) + declarations + head.slice(close)
		}
	}

	return pieces
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length)

	out.set(a, 0)
	out.set(b, a.length)

	return out
}
