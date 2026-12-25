import { emphasisRoom, runEffect, runEmphasis, type Emphasis, type RunEffect } from "./effects"
import { equationAuthors } from "./objects"
import {
	cssFont,
	forEachSlotRun,
	isChineseCharset,
	isChineseLanguage,
	symbolTable,
	symbolText,
	type FontRequest,
	type FontSlot,
	type ResolvedFont,
	type SymbolTable
} from "../../fonts/index"
import { SYMBOL_FALLBACK_METRICS } from "../../fonts/metrics"
import {
	Caps,
	Strike,
	hyphenationLanguage,
	verticalAlignment,
	type HyphenationLibrary,
	type StyleTable,
	type TextStyle
} from "../../text/index"
import type { DocxModel } from "../model/index"
import { MAX_TEXT_SCALE } from "../props/index"
import type { ResolvedBorder, ResolvedRunProps, ResolvedShading } from "../props/types"
import { shadingColor } from "../theme/color"
import { artBorder } from "./borderLines"
import { eighthPoints, halfPoints, points, twips } from "./units"

// What layout needs from a font manager (FontManager satisfies it): faces are loaded by prepare() and
// resolve() must only be trusted for requests that were prepared. charset() is the w:charset the font table
// declares for a family; a source without it never applies Word's Chinese-font rule.
export interface FontSource {
	prepare(requests: Iterable<FontRequest>): Promise<void>
	resolve(request: FontRequest): ResolvedFont
	charset?(family: string): number | undefined
}

// Tracked-change look of a run in the Markup view.
export const TrackedLook = { NONE: 0, INSERTED: 1, DELETED: 2, MOVED_FROM: 3, MOVED_TO: 4 } as const

export type TrackedLook = (typeof TrackedLook)[keyof typeof TrackedLook]

// Authors told apart by colour (more wrap around); index -1 is a change without an author.
export const REVISION_AUTHOR_COLORS = 8

// A tracked look with its author's colour slot packed in (0: no author, 1..8 an author's colour): what text
// styles key on in the Markup view.
export function revisionLook(look: TrackedLook, author: number): TrackedLook {
	if (look === TrackedLook.NONE) return look

	const slot = author < 0 ? REVISION_AUTHOR_COLORS : (author % REVISION_AUTHOR_COLORS) + 1

	return (look | (slot << 3)) as TrackedLook
}

// Which tracked changes the Markup view marks (Word's Review > Show Markup); the others lay out as plain text,
// a deletion's text included, as Word draws hidden markup. Comments and formatting changes (default shown) never
// change the layout: the margin, change navigation and resolving all changes follow them.
export interface RevisionMarks {
	// Insertions, deletions and moves.
	readonly insertionsDeletions: boolean
	// Reviewers (names trimmed; "" for none) whose comments and changes are not shown.
	readonly hiddenAuthors: ReadonlySet<string>
	readonly comments?: boolean
	readonly formatting?: boolean
}

export const ALL_REVISION_MARKS: RevisionMarks = { insertionsDeletions: true, hiddenAuthors: new Set() }

export function sameRevisionMarks(a: RevisionMarks, b: RevisionMarks): boolean {
	if (a.insertionsDeletions !== b.insertionsDeletions || a.hiddenAuthors.size !== b.hiddenAuthors.size) return false

	for (const name of a.hiddenAuthors) if (!b.hiddenAuthors.has(name)) return false

	return true
}

// Whether every comment and change shows.
export function allRevisionMarks(marks: RevisionMarks): boolean {
	return marks.insertionsDeletions && marks.comments !== false && marks.formatting !== false && marks.hiddenAuthors.size === 0
}

export function revisionAuthorShown(marks: RevisionMarks, author: string | undefined): boolean {
	return marks.hiddenAuthors.size === 0 || !marks.hiddenAuthors.has(author?.trim() ?? "")
}

// Whether a change by `author` is marked.
export function revisionMarked(marks: RevisionMarks, author: string | undefined): boolean {
	return marks.insertionsDeletions && revisionAuthorShown(marks, author)
}

// Whether a change (a formatting one, or an insertion, deletion or move) by `author` shows.
export function revisionShown(marks: RevisionMarks, formatting: boolean, author: string | undefined): boolean {
	return (formatting ? marks.formatting !== false : marks.insertionsDeletions) && revisionAuthorShown(marks, author)
}

// Whether a comment thread whose first comment is by `author` shows.
export function commentShown(marks: RevisionMarks, author: string | undefined): boolean {
	return marks.comments !== false && revisionAuthorShown(marks, author)
}

// Reviewers numbered as Word numbers them: people.xml first, then comment authors, then the authors of tracked
// changes in document order (by part); names met later (edits) are numbered after them. `unnamed`: a comment or
// change without an author was met (index -1, no name of the list).
export interface RevisionAuthors {
	readonly names: readonly string[]
	readonly unnamed: boolean
	index(name: string | undefined): number
}

export function revisionAuthors(model: DocxModel): RevisionAuthors {
	const names: string[] = []
	const indices = new Map<string, number>()
	let unnamed = false
	const index = (name: string | undefined): number => {
		const trimmed = name?.trim() ?? ""

		if (trimmed.length === 0) {
			unnamed = true

			return -1
		}

		let at = indices.get(trimmed)

		if (at === undefined) {
			at = names.length
			names.push(trimmed)
			indices.set(trimmed, at)
		}

		return at
	}

	// people.xml lists reviewers, never a change: a blank one stands for no comment or change.
	for (const person of model.people) if ((person.author?.trim() ?? "") !== "") index(person.author)
	for (const comment of model.comments) index(comment.author)

	// Parts an editing layout dropped are gone from the list.
	for (let part = 0; part < model.parts.length; part++) {
		const table = model.parts[part]?.revisions

		if (table === undefined) continue

		for (let row = 0; row < table.count; row++) index(model.string(table.author[row] ?? -1))
	}

	// Equations are one item each: the authors of the changes inside them are in no revision table.
	for (const part of model.parts) if (part !== undefined) for (const author of equationAuthors(part)) index(author)

	return {
		names,
		get unnamed() {
			return unnamed
		},
		index
	}
}

const sharedAuthors = new WeakMap<DocxModel, RevisionAuthors>()
// The widest art border, in points (ST_Border art, w:sz).
const MAX_ART_SIZE = 31

// Reviewers of a model numbered once for every surface drawing their colours (the pages' text and equations,
// the balloons, Mobile view): authors met later (an author new in the session) are appended to this one list,
// so each keeps one colour everywhere.
export function modelAuthors(model: DocxModel): RevisionAuthors {
	let authors = sharedAuthors.get(model)

	if (authors === undefined) {
		authors = revisionAuthors(model)
		sharedAuthors.set(model, authors)
	}

	return authors
}

export type DecorationValue =
	| { readonly kind: "color"; readonly color: string }
	| { readonly kind: "underline"; readonly style: string; readonly color: string | undefined }
	| {
			readonly kind: "border"
			readonly style: string
			// px
			readonly width: number
			readonly space: number
			readonly color: string | undefined
			readonly shadow: boolean
	  }
	// Tracked-change marks: the renderer picks the author's colour.
	| { readonly kind: "revision"; readonly mark: TrackedLook }

// Interned decoration values; key 0 means none, so keys are 1-based indices into `values` + 1.
export class DecorationTable {
	readonly values: DecorationValue[] = []
	private readonly keys = new Map<string, number>()
	// Resolved borders and shadings are interned by the resolver: their keys are looked up by identity.
	private readonly borders = new WeakMap<ResolvedBorder, number>()
	private readonly shadings = new WeakMap<ResolvedShading, number>()

	private intern(signature: string, value: DecorationValue): number {
		let key = this.keys.get(signature)

		if (key === undefined) {
			this.values.push(value)
			key = this.values.length
			this.keys.set(signature, key)
		}

		return key
	}

	get(key: number): DecorationValue | undefined {
		return this.values[key - 1]
	}

	color(color: string | undefined): number {
		return color === undefined ? 0 : this.intern(`c${color}`, { kind: "color", color })
	}

	shading(shading: ResolvedShading | undefined): number {
		if (shading === undefined) return 0

		let key = this.shadings.get(shading)

		if (key === undefined) {
			key = this.color(shadingColor(shading.pattern, shading.color, shading.fill))
			this.shadings.set(shading, key)
		}

		return key
	}

	// Without a colour the underline is drawn in the text's: `ink` names that one, so underlines of different inks get
	// different keys (and are not merged into one span).
	underline(style: string, color: string | undefined, ink = ""): number {
		return this.intern(`u${style}|${color ?? `|${ink}`}`, { kind: "underline", style, color })
	}

	border(border: ResolvedBorder | undefined): number {
		if (border === undefined) return 0

		const cached = this.borders.get(border)

		if (cached !== undefined) return cached

		const width = borderWidth(border)
		const key = this.intern(`b${border.style}|${width}|${border.space}|${border.color ?? ""}|${border.shadow ? 1 : 0}`, {
			kind: "border",
			style: border.style,
			width,
			space: points(border.space),
			color: border.color,
			shadow: border.shadow
		})

		this.borders.set(border, key)

		return key
	}

	revision(mark: TrackedLook): number {
		return mark === TrackedLook.NONE ? 0 : this.intern(`r${mark}`, { kind: "revision", mark })
	}
}

function fontKey(request: FontRequest): string {
	return `${request.family.toLowerCase()}\u0000${request.bold ? 1 : 0}${request.italic ? 1 : 0}${request.slot}`
}

// Drawn thickness of a border in px. Double and multi-line styles take more room than their stroke width.
export function borderWidth(border: ResolvedBorder): number {
	// Padding kept as a border that draws nothing (StyleSettings.paddingBorders).
	if (border.style === "none") return 0

	if (artBorder(border.style)) return points(Math.min(Math.max(border.size, 1), MAX_ART_SIZE))

	const size = eighthPoints(border.size > 0 ? border.size : 2)

	switch (border.style) {
		case "double":
			return size * 3
		case "triple":
			return size * 5
		case "thinThickSmallGap":
		case "thickThinSmallGap":
		case "thinThickMediumGap":
		case "thickThinMediumGap":
		case "thinThickLargeGap":
		case "thickThinLargeGap":
			return size * 2
		default:
			return size
	}
}

// What the renderer needs per text style id besides TextStyle.
export interface RunStyleInfo {
	readonly css: string
	readonly color: string | undefined
	readonly run: ResolvedRunProps | undefined
	readonly revision: TrackedLook
	// The colour slot of the change's author (1..8), 0 without a tracked change.
	readonly author: number
	// Character effect and emphasis mark drawn (effects.ts).
	readonly effect: RunEffect
	readonly emphasis: Emphasis
}

const SLOT_INDEX: Readonly<Record<FontSlot, number>> = { ascii: 0, hAnsi: 1, eastAsia: 2, cs: 3 }

// Automatic text over a fill darker than this (perceived brightness, 0..1) is drawn white, as Word draws it.
export const AUTO_TEXT_DARK = 0.5
const AUTO_TEXT_LIGHT_COLOR = "FFFFFF"
const darkFills = new Map<string, boolean>()
const darkShadings = new WeakMap<ResolvedShading, boolean | undefined>()

// Whether `fill` (RRGGBB) is dark enough for automatic text to turn white.
export function darkFill(fill: string): boolean {
	let dark = darkFills.get(fill)

	if (dark === undefined) {
		const value = Number.parseInt(fill, 16)

		dark =
			/^[0-9A-Fa-f]{6}$/.test(fill) &&
			(((value >> 16) & 255) * 0.299 + ((value >> 8) & 255) * 0.587 + (value & 255) * 0.114) / 255 < AUTO_TEXT_DARK
		darkFills.set(fill, dark)
	}

	return dark
}

// Whether a shading darkens automatic text; undefined when it paints nothing (what lies behind it shows).
export function shadingDark(shading: ResolvedShading): boolean | undefined {
	if (darkShadings.has(shading)) return darkShadings.get(shading)

	const color = shadingColor(shading.pattern, shading.color, shading.fill)
	const dark = color === undefined ? undefined : darkFill(color)

	darkShadings.set(shading, dark)

	return dark
}

// Whether a run stands on a dark fill: its highlight, its shading, then what lies behind it (`behind`: dark).
export function runOnDark(run: ResolvedRunProps, behind: boolean): boolean {
	if (run.highlight !== undefined) return darkFill(run.highlight)

	return (run.shading === undefined ? undefined : shadingDark(run.shading)) ?? behind
}

const NON_ASCII = /[^ -~\t\n\r]/

// A section's character grid as text is laid out on it (w:docGrid linesAndChars or snapToChars, ECMA-376 §17.6.5).
export interface CharGrid {
	// What tells grids apart: styles made under one are kept for it.
	readonly key: string
	// The character pitch in px: the default font size plus `extra`.
	readonly pitch: number
	// Px added after each East Asian character (half of it after any other): the pitch minus the default font size.
	readonly extra: number
	// snapToChars: an East Asian character fills whole cells of `pitch`.
	readonly snap: boolean
}

// The grid of a section with character grid `type` and `charSpace` (px), on a document whose default font is `size` px.
export function charGridOf(type: "none" | "chars" | "snap", charSpace: number, size: number): CharGrid | null {
	if (type === "none") return null

	const snap = type === "snap"
	const pitch = size + charSpace

	if (!snap && charSpace === 0) return null
	// A pitch of zero or less (a large negative w:charSpace) would stack every character on the one before it.
	if (!(pitch > 0) || !Number.isFinite(pitch)) return null

	return { key: `${snap ? 1 : 0}|${charSpace}|${size}`, pitch, extra: charSpace, snap }
}

// Maps resolved run formatting to core/text styles, one TextStyle per distinct look, and tracks the fonts
// that were needed before they were prepared.
export class RunStyles {
	readonly table: StyleTable
	readonly decorations: DecorationTable
	readonly info: RunStyleInfo[] = []
	readonly missing: FontRequest[] = []
	private readonly fonts: FontSource
	private readonly byKey = new Map<number, number>()
	private readonly byFont = new Map<string, number>()
	private readonly roomy = new Map<string, number>()
	private readonly prepared = new Set<string>()
	private readonly pending = new Set<string>()
	private readonly loads = new Set<Promise<void>>()
	// Per eastAsia family: whether the font table declares it GB2312 or Big5 (Word's Chinese-font rule).
	private readonly chineseFonts = new Map<string, boolean>()
	// The character grid text is styled under (setCharGrid), and per grid the styles made for it, by base style
	// and whether the text is East Asian.
	private grid: CharGrid | null = null
	private gridStyles: Map<number, number> | null = null
	private readonly gridded = new Map<string, Map<number, number>>()
	// Per style, the code table of a symbol font drawn without the font itself, whose characters must be
	// drawn as the Unicode characters they show.
	private readonly symbols: (SymbolTable | undefined)[] = []
	// Whether the fill behind the text being laid out (paragraph, cell or table shading) is dark: automatic
	// text over it is drawn white unless the run's own highlight or shading lies between.
	darkBackground = false
	// The patterns of a document that hyphenates automatically: each style's language is loaded as it is made, and
	// counts as missing (as a font does) until it is, so the text laid out meanwhile is laid out again.
	readonly hyphenation: HyphenationLibrary | null

	constructor(table: StyleTable, fonts: FontSource, decorations: DecorationTable, hyphenation: HyphenationLibrary | null = null) {
		this.table = table
		this.fonts = fonts
		this.decorations = decorations
		this.hyphenation = hyphenation
	}

	// Fonts styles were made without are not loaded yet (requested, or loading), or hyphenation patterns.
	get hasMissing(): boolean {
		return this.missing.length > 0 || this.pending.size > 0 || this.hyphenation?.loading === true
	}

	// Loads the missing fonts, those requested while loading too; styles needing them can be made afterwards.
	async prepareMissing(): Promise<void> {
		for (;;) {
			if (this.missing.length > 0) {
				const requests = this.missing.splice(0)
				const keys = requests.map(fontKey)
				const done = (): void => {
					for (const key of keys) {
						this.prepared.add(key)
						this.pending.delete(key)
					}
				}
				const load = this.fonts.prepare(requests).then(done, done)

				this.loads.add(load)
				void load.then(() => this.loads.delete(load))
			}

			if (this.loads.size === 0 && this.hyphenation?.loading !== true) return

			await Promise.all([...this.loads, this.hyphenation?.whenLoaded()])
		}
	}

	// Requests for fonts layout will need, prepared ahead.
	async prepare(requests: readonly FontRequest[]): Promise<void> {
		for (const request of requests) this.need(request)

		await this.prepareMissing()
	}

	// The style for a run's text drawn from `slot`; `fontOverride` names the family instead (w:sym).
	style(run: ResolvedRunProps, slot: FontSlot, revision: TrackedLook = TrackedLook.NONE, fontOverride?: string): number {
		const light = this.lightText(run)

		if (fontOverride !== undefined) {
			const key = `${run.id}|${revision}|${fontOverride}|${light ? 1 : 0}`
			const cached = this.byFont.get(key)

			if (cached !== undefined) return cached

			const made = this.make(run, slot, revision, fontOverride, light)

			if (made.cacheable) this.byFont.set(key, made.id)

			return made.id
		}

		// Slots drawn with the same family share a style, so text switching between them stays one fragment.
		if (slot === "hAnsi" && run.fonts.hAnsi === run.fonts.ascii) slot = "ascii"
		else if (slot === "eastAsia" && run.fonts.eastAsiaUsesAscii) slot = "ascii"

		const key = ((run.id * 4 + SLOT_INDEX[slot]) * 128 + revision) * 2 + (light ? 1 : 0)
		const cached = this.byKey.get(key)

		if (cached !== undefined) return cached

		const made = this.make(run, slot, revision, undefined, light)

		if (made.cacheable) this.byKey.set(key, made.id)

		return made.id
	}

	// `style` with `room` px kept above the line (TextStyle.roomAbove) and `spacing` px more after each character: a
	// ruby's base text, which makes room for its annotation and spreads under a wider one.
	withRoom(style: number, room: number, spacing: number): number {
		if (room <= 0 && spacing <= 0) return style

		const key = `${style}|${Math.round(room * 100)}|${Math.round(spacing * 100)}`
		const cached = this.roomy.get(key)

		if (cached !== undefined) return cached

		const base = this.table.get(style)
		const scaleX = base.scaleX ?? 1
		// The table scales letter spacing with the glyphs (TextStyle.scaleX): spacing is given as drawn.
		const id = this.table.add({
			...base,
			roomAbove: (base.roomAbove ?? 0) + room,
			letterSpacing: (base.letterSpacing ?? 0) + (scaleX > 0 ? spacing / scaleX : spacing)
		})
		const info = this.info[style]

		if (info !== undefined) this.info[id] = info

		this.symbols[id] = this.symbols[style]
		this.roomy.set(key, id)

		return id
	}

	// `style` squeezed to `scale` of its width (below 1), its own letter spacing included, or spread by `spacing` px
	// after each character: text fitted into a width (w:fitText).
	fitted(style: number, scale: number, spacing: number): number {
		if (scale === 1 && spacing === 0) return style

		const key = `fit|${style}|${Math.round(scale * 10000)}|${Math.round(spacing * 100)}`
		const cached = this.roomy.get(key)

		if (cached !== undefined) return cached

		const base = this.table.get(style)
		const scaleX = (base.scaleX ?? 1) * scale
		// The table scales letter spacing with the glyphs (TextStyle.scaleX): the text's own is squeezed with them, and
		// `spacing` is given as drawn.
		const id = this.table.add({
			...base,
			scaleX,
			letterSpacing: (base.letterSpacing ?? 0) + spacing / scaleX
		})
		const info = this.info[style]

		if (info !== undefined) this.info[id] = info

		this.symbols[id] = this.symbols[style]
		this.roomy.set(key, id)

		return id
	}

	// The character grid the text styled from now on lies on (null: none). Text of a run with w:snapToGrid off
	// keeps its own spacing.
	setCharGrid(grid: CharGrid | null): void {
		if (grid === this.grid) return

		this.grid = grid

		if (grid === null) {
			this.gridStyles = null

			return
		}

		let styles = this.gridded.get(grid.key)

		if (styles === undefined) {
			styles = new Map()
			this.gridded.set(grid.key, styles)
		}

		this.gridStyles = styles
	}

	// `style` on the character grid: `eastAsian` text spaced to the pitch (or snapped to whole cells), other text by
	// half the extra pitch, as LibreOffice lays out Word's grid.
	private onGrid(style: number, run: ResolvedRunProps, eastAsian: boolean): number {
		const grid = this.grid
		const styles = this.gridStyles

		if (grid === null || styles === null || !run.snapToGrid) return style

		const key = style * 2 + (eastAsian ? 1 : 0)
		const cached = styles.get(key)

		if (cached !== undefined) return cached

		const base = this.table.get(style)
		const scaleX = base.scaleX ?? 1
		// As drawn: a full-width character is one em wide.
		const em = base.size * scaleX
		const add = !eastAsian ? grid.extra / 2 : grid.snap ? Math.max(1, Math.ceil(em / grid.pitch - 1e-6)) * grid.pitch - em : grid.extra
		let id = style

		if (add !== 0) {
			// The table scales letter spacing with the glyphs (TextStyle.scaleX): spacing is given as drawn.
			id = this.table.add({ ...base, letterSpacing: (base.letterSpacing ?? 0) + (scaleX > 0 ? add / scaleX : add) })

			const info = this.info[style]

			if (info !== undefined) this.info[id] = info

			this.symbols[id] = this.symbols[style]
		}

		styles.set(key, id)

		return id
	}

	// `text` as `style` draws it: a symbol font's codes become Unicode characters when the font is missing.
	drawn(style: number, text: string): string {
		const table = this.symbols[style]

		return table === undefined ? text : symbolText(table, text)
	}

	// Calls `out` for each stretch of `text` drawn by one style.
	forEachStyle(
		text: string,
		run: ResolvedRunProps,
		revision: TrackedLook,
		out: (start: number, end: number, style: number) => void
	): void {
		if (run.cs || run.rtl) {
			out(0, text.length, this.onGrid(this.style(run, "cs", revision), run, false))

			return
		}

		if (!NON_ASCII.test(text)) {
			out(0, text.length, this.onGrid(this.style(run, "ascii", revision), run, false))

			return
		}

		// Slots sharing a style make one stretch: a combining mark is measured with its letter.
		let from = 0
		let stretch = -1

		forEachSlotRun(
			text,
			{
				hint: run.fonts.hint,
				complexScript: false,
				chineseLanguage: isChineseLanguage(run.lang.eastAsia),
				// Only the eastAsia hint consults it.
				chineseFontCharset: run.fonts.hint === "eastAsia" && this.chineseFont(run.fonts.eastAsia)
			},
			(start, _end, slot) => {
				const style = this.onGrid(this.style(run, slot, revision), run, slot === "eastAsia")

				if (style === stretch) return
				if (stretch >= 0) out(from, start, stretch)

				from = start
				stretch = style
			}
		)

		if (stretch >= 0) out(from, text.length, stretch)
	}

	private chineseFont(family: string): boolean {
		let chinese = this.chineseFonts.get(family)

		if (chinese === undefined) {
			chinese = isChineseCharset(this.fonts.charset?.(family))
			this.chineseFonts.set(family, chinese)
		}

		return chinese
	}

	// Whether the run's automatic colour turns white over what lies behind it: its highlight, its shading, then
	// the background (darkBackground).
	private lightText(run: ResolvedRunProps): boolean {
		return run.color === undefined && runOnDark(run, this.darkBackground)
	}

	// The hyphenation language of text drawn from `slot` (its w:lang attribute), its patterns requested; 0 when the
	// document does not hyphenate. Text without a language (Word: its own editing language) is taken as US English.
	private language(run: ResolvedRunProps, slot: FontSlot): number {
		if (this.hyphenation === null) return 0

		const tag = slot === "cs" ? run.lang.bidi : slot === "eastAsia" ? run.lang.eastAsia : run.lang.latin
		const language = hyphenationLanguage(tag ?? "en-US")

		if (language !== 0) this.hyphenation.request(language)

		return language
	}

	private need(request: FontRequest): boolean {
		const key = fontKey(request)

		if (this.prepared.has(key)) return true

		if (!this.pending.has(key)) {
			this.pending.add(key)
			this.missing.push(request)
		}

		return false
	}

	private make(
		run: ResolvedRunProps,
		slot: FontSlot,
		revision: TrackedLook,
		fontOverride: string | undefined,
		light: boolean
	): { id: number; cacheable: boolean } {
		const complex = slot === "cs"
		const family =
			fontOverride ??
			(slot === "ascii"
				? run.fonts.ascii
				: slot === "hAnsi"
					? run.fonts.hAnsi
					: slot === "eastAsia"
						? run.fonts.eastAsiaUsesAscii
							? run.fonts.ascii
							: run.fonts.eastAsia
						: run.fonts.cs)
		const request: FontRequest = {
			family,
			bold: complex ? run.boldCs : run.bold,
			italic: complex ? run.italicCs : run.italic,
			slot
		}
		const ready = this.need(request)
		const resolved = this.fonts.resolve(request)
		const missing = resolved.source !== "embedded" && resolved.source !== "local"
		const symbols = missing ? symbolTable(family) : undefined
		// LibreOffice measures a symbol font it lacks (a code-table font, or one named a symbol font such as Segoe UI
		// Symbol) by the one it ships for them, whatever face draws the characters (measured).
		const font =
			missing &&
			(symbols !== undefined || family.toLowerCase().includes("symbol")) &&
			(this.table.rule === "hheaGapBelow" || this.table.rule === "hhea")
				? { ...resolved, metrics: SYMBOL_FALLBACK_METRICS, metricsBasis: "original" as const }
				: resolved
		const halfPointSize = complex ? run.sizeCs : run.size
		let size = halfPoints(halfPointSize)
		let shift = halfPoints(run.position)

		if (run.vertAlign !== "baseline") {
			const aligned = verticalAlignment(size, run.vertAlign)

			size = aligned.size
			shift += aligned.baselineShift
		}

		const decorations = this.decorations
		const emphasis = runEmphasis(run)
		const color = light ? AUTO_TEXT_LIGHT_COLOR : run.color
		const author = revision >> 3

		revision = (revision & 7) as TrackedLook

		// What the renderer draws the text in: a tracked change's author's colour, else its own.
		const ink = revision !== TrackedLook.NONE && author > 0 ? `author${author}` : (color ?? "")
		let underline = run.underline === undefined ? 0 : decorations.underline(run.underline.style, run.underline.color ?? color, ink)
		let strike: Strike = run.doubleStrike ? Strike.DOUBLE : run.strike ? Strike.SINGLE : Strike.NONE

		if (revision === TrackedLook.INSERTED || revision === TrackedLook.MOVED_TO) {
			underline = decorations.underline(revision === TrackedLook.MOVED_TO ? "double" : "single", undefined, ink)
		} else if (revision === TrackedLook.DELETED || revision === TrackedLook.MOVED_FROM) {
			strike = revision === TrackedLook.MOVED_FROM ? Strike.DOUBLE : Strike.SINGLE
		}

		const scaleX = run.scale > 0 ? Math.min(run.scale, MAX_TEXT_SCALE) / 100 : 1
		const style: TextStyle = {
			font,
			size,
			kerning: run.kern > 0 && halfPointSize >= run.kern,
			// The table scales letter spacing with the glyphs: w:spacing is given as drawn, whatever w:w says.
			letterSpacing: twips(run.spacing) / scaleX,
			scaleX,
			caps: run.caps ? Caps.CAPS : run.smallCaps ? Caps.SMALL_CAPS : Caps.NONE,
			baselineShift: shift,
			underline,
			underlineWords: run.underline?.style === "words",
			strike,
			ink,
			highlight: decorations.color(run.highlight),
			shading: decorations.shading(run.shading),
			border: decorations.border(run.border),
			marks: emphasisRoom(emphasis),
			language: this.language(run, slot)
		}
		const id = this.table.add(style)

		this.info[id] = {
			css: cssFont(font, size),
			color,
			run,
			revision,
			author: revision === TrackedLook.NONE ? 0 : author,
			effect: runEffect(run),
			emphasis
		}
		this.symbols[id] = symbols

		return { id, cacheable: ready }
	}
}
