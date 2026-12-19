import { ELLIPSIS } from "../../drawingml/paintShared"
import {
	DECORATION_FLOATS,
	DECORATION_INTS,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_LEVEL_SHIFT,
	FragmentFlag,
	FragmentFloat,
	FragmentInt,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt,
	clusterCount,
	nextCluster,
	type StyleTable,
	type TextLayout
} from "../../text/index"
import { DecorationFloat, FRAGMENT_KIND_MASK, FragmentKind } from "../../text/displayList"

// a:bodyPr vertOverflow="ellipsis" (ECMA-376 §21.1.2.1.1, ST_TextVertOverflowType): the text ends at the last line
// that fits the box, which ends in an ellipsis. The lines laid out from the top of a box `height` tall that show: those
// before the first whose bottom passes the box (the first line always shows).
export function linesShown(out: TextLayout, height: number): number {
	for (let line = 1; line < out.lineCount; line++) {
		const lf = line * LINE_FLOATS

		if ((out.lineFloats[lf + LineFloat.TOP] ?? 0) + (out.lineFloats[lf + LineFloat.HEIGHT] ?? 0) > height + 0.01) return line
	}

	return out.lineCount
}

// The room a cut line ends in: from its column's start edge to its end edge, x in page px.
export interface EllipsisRoom {
	readonly left: number
	readonly right: number
}

// `laid` cut to its first `shown` lines, the last of which ends in an ellipsis: its trailing characters dropped until the
// ellipsis fits in `room` (set in the style of the last text kept), and `texts` with the ellipsis appended to that line's
// paragraph (so no offset of the paragraph moves). `laid` itself is left as it is (hit testing keeps every line).
export function ellipsized(
	laid: TextLayout,
	shown: number,
	texts: readonly string[],
	styles: StyleTable,
	room: (line: number) => EllipsisRoom
): { readonly layout: TextLayout; readonly texts: readonly string[] } {
	const layout = laid.compact()

	layout.truncate(shown)

	const line = shown - 1

	if (line < 0) return { layout, texts }

	const lf = line * LINE_FLOATS
	const li = line * LINE_INTS
	const source = layout.lineInts[li + LineInt.SOURCE] ?? 0
	const text = texts[source] ?? ""
	const flags = layout.lineInts[li + LineInt.FLAGS] ?? 0
	const rtl = (flags & LineFlag.RTL) !== 0
	const first = layout.lineInts[li + LineInt.FIRST_FRAGMENT] ?? 0
	const count = layout.lineInts[li + LineInt.FRAGMENT_COUNT] ?? 0
	const fragments: Fragment[] = []

	for (let k = first; k < first + count; k++) fragments.push(fragmentAt(layout, k))

	// Visual order: the line's logical end is its right end, or its left end in a right-to-left line.
	if (rtl) fragments.reverse()

	const base = fragments.findLast(isText)

	if (base === undefined) return { layout, texts }

	const bounds = room(line)
	const ellipsisWidth = textWidth(styles, base.style, base.info, ELLIPSIS, 0, ELLIPSIS.length)
	// How far the content may reach with the ellipsis after it: the end edge, from the line's direction.
	const fits = (fragment: Fragment): boolean =>
		rtl ? fragment.x - ellipsisWidth >= bounds.left - 0.01 : fragment.x + fragment.width + ellipsisWidth <= bounds.right + 0.01
	let end = fragments.length

	while (end > 0) {
		const fragment = fragments[end - 1]

		if (fragment === undefined) break
		if (fits(fragment)) break

		// A text fragment running the line's way keeps the longest start that fits; any other goes whole.
		const trimmed = isText(fragment) && levelRtl(fragment.info) === rtl ? trim(styles, fragment, text, rtl, fits) : undefined

		if (trimmed !== undefined) {
			fragments[end - 1] = trimmed
			break
		}

		end--
	}

	fragments.length = end

	// The last text kept loses its trailing spaces (and the hyphen of a break), so the ellipsis follows its last glyph.
	for (;;) {
		const tail = fragments[fragments.length - 1]

		if (tail === undefined || !isText(tail)) break

		const bare = withoutTrailingSpaces(styles, tail, text, rtl)

		if (bare.end > bare.start) {
			fragments[fragments.length - 1] = bare
			break
		}

		fragments.pop()
	}

	const last = fragments[fragments.length - 1]
	const lastText = fragments.findLast(isText) ?? base
	const lineX = layout.lineFloats[lf + LineFloat.X] ?? 0
	const edge =
		last === undefined ? (rtl ? lineX + (layout.lineFloats[lf + LineFloat.WIDTH] ?? 0) : lineX) : rtl ? last.x : last.x + last.width
	const at = text.length
	const ellipsis: Fragment = {
		x: rtl ? edge - ellipsisWidth : edge,
		width: ellipsisWidth,
		wordSpacing: 0,
		letterSpacing: 0,
		start: at,
		end: at + ELLIPSIS.length,
		style: lastText.style,
		// The level of the text it follows; no caps, hyphen or upright flag.
		info: FragmentKind.TEXT | (lastText.info & ~0xff),
		aux: 0
	}

	fragments.push(ellipsis)

	if (rtl) fragments.reverse()

	layout.fragmentCount = first
	layout.lineInts[li + LineInt.FRAGMENT_COUNT] = 0

	for (const fragment of fragments)
		layout.addFragment(
			fragment.x,
			fragment.width,
			fragment.wordSpacing,
			fragment.letterSpacing,
			fragment.start,
			fragment.end,
			fragment.style,
			fragment.info,
			fragment.aux
		)

	const left = fragments[0]?.x ?? ellipsis.x
	const lastFragment = fragments[fragments.length - 1] ?? ellipsis
	const right = lastFragment.x + lastFragment.width

	layout.lineFloats[lf + LineFloat.X] = left
	layout.lineFloats[lf + LineFloat.WIDTH] = right - left
	layout.lineInts[li + LineInt.FLAGS] = flags & ~LineFlag.HYPHENATED
	trimDecorations(layout, line, rtl ? edge : -Infinity, rtl ? Infinity : edge)

	const out = texts.slice()

	out[source] = text + ELLIPSIS

	return { layout, texts: out }
}

interface Fragment {
	readonly x: number
	readonly width: number
	readonly wordSpacing: number
	readonly letterSpacing: number
	readonly start: number
	readonly end: number
	readonly style: number
	readonly info: number
	readonly aux: number
}

function fragmentAt(layout: TextLayout, k: number): Fragment {
	const f = k * FRAGMENT_FLOATS
	const i = k * FRAGMENT_INTS

	return {
		x: layout.fragmentFloats[f + FragmentFloat.X] ?? 0,
		width: layout.fragmentFloats[f + FragmentFloat.WIDTH] ?? 0,
		wordSpacing: layout.fragmentFloats[f + FragmentFloat.WORD_SPACING] ?? 0,
		letterSpacing: layout.fragmentFloats[f + FragmentFloat.LETTER_SPACING] ?? 0,
		start: layout.fragmentInts[i + FragmentInt.TEXT_START] ?? 0,
		end: layout.fragmentInts[i + FragmentInt.TEXT_END] ?? 0,
		style: layout.fragmentInts[i + FragmentInt.STYLE] ?? 0,
		info: layout.fragmentInts[i + FragmentInt.INFO] ?? 0,
		aux: layout.fragmentInts[i + FragmentInt.AUX] ?? 0
	}
}

function isText(fragment: Fragment): boolean {
	return (fragment.info & FRAGMENT_KIND_MASK) === FragmentKind.TEXT
}

function levelRtl(info: number): boolean {
	return ((info >> FRAGMENT_LEVEL_SHIFT) & 1) === 1
}

// The fragment cut to the longest start of its text (whole clusters, trailing spaces dropped) that `fits`, kept at its
// start edge; undefined when not even one cluster does.
function trim(
	styles: StyleTable,
	fragment: Fragment,
	text: string,
	rtl: boolean,
	fits: (fragment: Fragment) => boolean
): Fragment | undefined {
	const boundaries: number[] = []

	for (let k = fragment.start; k < fragment.end;) {
		k = nextCluster(text, k, fragment.end)

		if (k < fragment.end) boundaries.push(k)
	}

	let low = 0
	let high = boundaries.length - 1
	let found: Fragment | undefined

	while (low <= high) {
		const mid = (low + high) >> 1
		const probe = cut(styles, fragment, text, boundaries[mid] ?? fragment.start, rtl)

		if (probe.end > probe.start && fits(probe)) {
			found = probe
			low = mid + 1
		} else {
			high = mid - 1
		}
	}

	return found
}

// The fragment's text cut at `end` (trailing spaces dropped), its start edge kept.
function cut(styles: StyleTable, fragment: Fragment, text: string, end: number, rtl: boolean): Fragment {
	let to = end

	while (to > fragment.start && isSpace(text.charCodeAt(to - 1))) to--

	const width = fragmentWidth(styles, fragment, text, fragment.start, to)

	return {
		...fragment,
		end: to,
		width,
		x: rtl ? fragment.x + fragment.width - width : fragment.x,
		info: fragment.info & ~FragmentFlag.HYPHEN
	}
}

function withoutTrailingSpaces(styles: StyleTable, fragment: Fragment, text: string, rtl: boolean): Fragment {
	let to = fragment.end

	while (to > fragment.start && isSpace(text.charCodeAt(to - 1))) to--

	if (to === fragment.end)
		return (fragment.info & FragmentFlag.HYPHEN) === 0 ? fragment : { ...fragment, info: fragment.info & ~FragmentFlag.HYPHEN }

	return cut(styles, fragment, text, to, rtl)
}

function isSpace(code: number): boolean {
	return code === 0x20 || code === 0xa0 || code === 0x3000
}

// A text fragment's width over text[start, end), with the spacing justification added to it.
function fragmentWidth(styles: StyleTable, fragment: Fragment, text: string, start: number, end: number): number {
	let spaces = 0

	for (let k = start; k < end; k++) if (isSpace(text.charCodeAt(k))) spaces++

	return (
		textWidth(styles, fragment.style, fragment.info, text, start, end) +
		fragment.wordSpacing * spaces +
		fragment.letterSpacing * clusterCount(text, start, end)
	)
}

// The advance of text[start, end) in a style, drawn upper-cased (at the small-caps size) as the fragment's flags say.
function textWidth(styles: StyleTable, style: number, info: number, text: string, start: number, end: number): number {
	if (end <= start) return 0

	const small = (info & FragmentFlag.SMALL_CAPS) !== 0
	const font = small ? (styles.smallFontKey[style] ?? 0) : (styles.fontKey[style] ?? 0)
	const upper = (info & (FragmentFlag.CAPS | FragmentFlag.SMALL_CAPS)) !== 0
	const shown = upper ? text.slice(start, end).toUpperCase() : undefined
	const raw = shown === undefined ? styles.cache.measure(font, text, start, end) : styles.cache.measure(font, shown, 0, shown.length)
	const letterSpacing = styles.letterSpacing[style] ?? 0
	const clusters = clusterCount(text, start, end)
	const advance = letterSpacing >= 0 ? raw + letterSpacing * clusters : Math.max(0, raw + letterSpacing * clusters)

	return advance * (styles.scaleX[style] ?? 1)
}

// The decorations of the cut line (the last) kept to [from, to] along it: those wholly outside go.
function trimDecorations(layout: TextLayout, line: number, from: number, to: number): void {
	const first = layout.lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] ?? layout.decorationCount
	let kept = first

	for (let d = first; d < layout.decorationCount; d++) {
		const f = d * DECORATION_FLOATS
		const x = layout.decorationFloats[f + DecorationFloat.X] ?? 0
		const width = layout.decorationFloats[f + DecorationFloat.WIDTH] ?? 0
		const left = Math.max(x, from)
		const right = Math.min(x + width, to)

		if (right <= left) continue

		const into = kept * DECORATION_FLOATS

		layout.decorationFloats[into + DecorationFloat.X] = left
		layout.decorationFloats[into + DecorationFloat.Y] = layout.decorationFloats[f + DecorationFloat.Y] ?? 0
		layout.decorationFloats[into + DecorationFloat.WIDTH] = right - left
		layout.decorationFloats[into + DecorationFloat.HEIGHT] = layout.decorationFloats[f + DecorationFloat.HEIGHT] ?? 0

		for (let k = 0; k < DECORATION_INTS; k++)
			layout.decorationInts[kept * DECORATION_INTS + k] = layout.decorationInts[d * DECORATION_INTS + k] ?? 0

		kept++
	}

	layout.decorationCount = kept
}
