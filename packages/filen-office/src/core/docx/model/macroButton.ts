import type { ResolvedRunProps } from "../props/types"
import { hexToRgb, shadingColor } from "../theme/color"

const MACROBUTTON = /^\s*MACROBUTTON(?:\s+|$)/i
// The macro name: the first argument, quoted or not.
const MACRO_NAME = /^(?:"((?:[^"\\]|\\.)*)"|(\S+))/

// The macro a MACROBUTTON field names (its first argument, unquoted), as written: "Proc", "Module.Proc" or
// "Project.Module.Proc". Undefined for other fields and for one that names none.
export function macroButtonName(instruction: string): string | undefined {
	const head = MACROBUTTON.exec(instruction)

	if (head === null) return undefined

	const name = MACRO_NAME.exec(instruction.slice(head[0].length))
	const quoted = name?.[1]
	const value = quoted === undefined ? name?.[2] : quoted.replace(/\\(.)/g, "$1")

	return value === undefined || value.trim() === "" ? undefined : value.trim()
}

// What a MACROBUTTON field shows where it has no result of its own: its DisplayText (ECMA-376 Part 1
// §17.16.5.36, the field's value is its second argument): everything after the macro name, one quoted
// argument unquoted. Undefined for other fields. Shown only: the macro is never run.
export function macroButtonText(instruction: string): string | undefined {
	const head = MACROBUTTON.exec(instruction)

	if (head === null) return undefined

	const rest = instruction.slice(head[0].length)
	// The macro name: one argument, quoted or not.
	const name = /^(?:"(?:[^"\\]|\\.)*"|\S+)\s*/.exec(rest)
	// General switches (\* MERGEFORMAT) format a result; they are not shown.
	const text = withoutSwitches(name === null ? "" : rest.slice(name[0].length)).trim()
	const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(text)

	return quoted === null ? text : (quoted[1] ?? "").replace(/\\(.)/g, "$1")
}

// `text` without the general switches it ends with: from the first position where the rest is "\\*" switches
// (each "\\*", optional spaces and an argument) and spaces, as /(?:\s*\\\*\s*\S+)+\s*$/ would find it, but in
// one pass from the end: that expression backtracks exponentially on "\\*a" repeated before a plain word.
function withoutSwitches(text: string): string {
	const n = text.length
	const space = new Uint8Array(n)

	for (let i = 0; i < n; i++) space[i] = SPACE.test(text.charAt(i)) ? 1 : 0

	// The first non-space at or after each position, and the end of the run of non-spaces starting there.
	const nextWord = new Int32Array(n + 1)
	const wordEnd = new Int32Array(n + 1)

	nextWord[n] = n
	wordEnd[n] = n

	for (let i = n - 1; i >= 0; i--) {
		nextWord[i] = space[i] === 1 ? (nextWord[i + 1] ?? n) : i
		wordEnd[i] = space[i] === 1 ? i : i + 1 < n && space[i + 1] === 0 ? (wordEnd[i + 1] ?? n) : i + 1
	}

	// rests[i]: the positions at or after i where the rest is switches and spaces (zero switches allowed), counted.
	const rests = new Int32Array(n + 2)
	let first = -1

	for (let i = n; i >= 0; i--) {
		const at = nextWord[i] ?? n
		let switches = false

		if (at + 1 < n && text.charCodeAt(at) === 92 && text.charCodeAt(at + 1) === 42) {
			const argument = nextWord[at + 2] ?? n

			// An argument ending anywhere in its word where switches and spaces follow.
			if (argument < n) switches = (rests[argument + 1] ?? 0) - (rests[(wordEnd[argument] ?? n) + 1] ?? 0) > 0
		}

		if (switches) first = i

		rests[i] = (rests[i + 1] ?? 0) + (switches || at === n ? 1 : 0)
	}

	return first < 0 ? text : text.slice(0, first)
}

const SPACE = /\s/

// Text closer than this to the colour behind it is taken as not shown (WCAG 2 contrast ratio).
const MIN_CONTRAST = 1.5
const HEX = /^[0-9a-f]{6}$/i

// Whether a MACROBUTTON field's text is hidden by its effective (inherited) run properties: w:vanish or w:specVanish,
// whether hidden text is shown or not.
export function macroButtonHidden(run: ResolvedRunProps): boolean {
	return run.vanish || run.specVanish
}

// Whether a MACROBUTTON field's text, drawn with its effective run properties, can be seen: some colour of it is at
// least `minAlpha` opaque (a w14 text fill of none shows nothing) and stands out from what lies behind it: the run's
// highlight, its shading, then what the page paints behind the text (`backdrop`: six hex digits, "" for nothing but a
// page without a colour, white; docxTextBackdrop: the paragraph's own shading only where nothing is painted over it,
// as the page paints all shading below every fill; undefined when that is not one flat colour). An automatic colour is
// drawn to stand out. A colour that is not six hex digits fails, as does text over an undefined backdrop.
export function macroButtonTextShown(run: ResolvedRunProps, backdrop: string | undefined, minAlpha: number): boolean {
	const back = behind(run, backdrop)
	const fill = run.textEffects?.fill
	const shown = (rgb: string | undefined, alpha: number): boolean =>
		alpha >= minAlpha && (rgb === undefined || (back !== undefined && HEX.test(rgb) && contrast(rgb, back) >= MIN_CONTRAST))

	if (fill === undefined) return shown(run.color, 1)

	switch (fill.kind) {
		case "none":
			return false
		case "solid":
			return shown(rgbaHex(fill.color), (fill.color & 255) / 255)
		case "gradient":
			return fill.stops.some(([, color]) => shown(rgbaHex(color), (color & 255) / 255))
	}
}

// The flat colour behind a run; undefined when the nearest is not six hex digits or not known. The run's highlight and
// shading are painted with its line, over everything the page paints behind the text.
function behind(run: ResolvedRunProps, backdrop: string | undefined): string | undefined {
	const own = run.shading === undefined ? undefined : shadingColor(run.shading.pattern, run.shading.color, run.shading.fill)
	const color = run.highlight ?? own ?? (backdrop === "" ? "FFFFFF" : backdrop)

	return color !== undefined && HEX.test(color) ? color : undefined
}

function rgbaHex(color: number): string {
	return ((color >>> 8) & 0xffffff).toString(16).padStart(6, "0")
}

function luminance(hex: string): number {
	const { r, g, b } = hexToRgb(hex)
	const linear = (channel: number): number => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)

	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrast(a: string, b: string): number {
	const x = luminance(a)
	const y = luminance(b)

	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}
