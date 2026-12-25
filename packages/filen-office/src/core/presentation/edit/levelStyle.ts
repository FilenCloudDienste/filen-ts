import { paraPropsOver } from "../inherit"
import type { Deck, ListStyle, Paragraph, ParaProps, Run, RunProps, ShapeNode, SlideNode, TextBody } from "../model"
import type { LevelCarry } from "../output"
import { sameDigest } from "./changes"

// A layout's or master's placeholder passes its text formatting on through its a:lstStyle, not through its sample
// text's runs (ECMA-376 Part 1 §19.3.1.36, §21.1.2.4.12): a slide's placeholder inherits its layout's and master's
// list styles, never their runs. So formatting given to a whole level of such a placeholder (every paragraph of the
// level, every character of them) moves to that level of its list style, as PowerPoint's Slide Master view writes it;
// formatting of part of a level stays on its runs. The editor is seeded with each level's formatting on the level's
// own paragraphs and runs (levelSeed), so formatting cleared from a whole level leaves its list style too. A paragraph
// moved to another level in the editor trades the seeded formatting of the one for the other's (commands/text.ts),
// so what it carried from its old level is never read as formatting given to its new one.

// Run properties that are no formatting: the language and proofing of the sample text, and links.
export const RUN_KEPT: ReadonlySet<keyof RunProps> = new Set<keyof RunProps>(["lang", "altLang", "noProof", "hlinkClick", "hlinkMouseOver"])
// The paragraph's level itself, and the level's run defaults (merged from the runs instead).
const PARAGRAPH_KEPT: ReadonlySet<string> = new Set(["lvl", "defRPr"])

const MAX_LEVEL = 8

// A PresentationML layout's or master's placeholder: what its slides' placeholders inherit their formatting from.
export function passesOn(deck: Deck, node: SlideNode, shape: ShapeNode): boolean {
	return deck.format === "pptx" && (node.kind === "layout" || node.kind === "master") && shape.ph !== undefined
}

function levelOf(paragraph: Paragraph): number {
	return Math.max(0, Math.min(MAX_LEVEL, paragraph.pPr.lvl ?? 0))
}

// The properties every one of `all` writes with the same value, but `kept`.
function common<T extends object>(all: readonly T[], kept: ReadonlySet<string>): Partial<T> {
	const [first, ...rest] = all

	if (first === undefined) return {}

	const out: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(first)) {
		if (kept.has(key) || value === undefined) continue
		if (rest.every(each => sameDigest((each as Record<string, unknown>)[key], value))) out[key] = value
	}

	return out as Partial<T>
}

// `props` without the properties `moved` holds with the same value.
function without<T extends object>(props: T, moved: Partial<T>): T {
	const own = props as Record<string, unknown>
	const dropped = new Set(
		Object.entries(moved)
			.filter(([key, value]) => sameDigest(own[key], value))
			.map(([key]) => key)
	)

	if (dropped.size === 0) return props

	return Object.fromEntries(Object.entries(own).filter(([key]) => !dropped.has(key))) as T
}

function hasKeys(value: object): boolean {
	for (const key in value) if (Object.hasOwn(value, key)) return true

	return false
}

// Runs that show characters (what the level's formatting is read from).
function shows(run: Run): run is Extract<Run, { readonly kind: "r" | "fld" }> {
	return (run.kind === "r" && run.text !== "") || run.kind === "fld"
}

// What of `own` moves between a level and its paragraphs and runs: every property but `kept`.
function movable<T extends object>(own: T | undefined, kept: ReadonlySet<string>): Partial<T> {
	const out: Record<string, unknown> = {}

	if (own === undefined) return out as Partial<T>

	for (const [key, value] of Object.entries(own)) if (!kept.has(key) && value !== undefined) out[key] = value

	return out as Partial<T>
}

// `props` without the keys of `moved`; undefined when nothing is left.
function stripped<T extends object>(props: T, moved: object): T | undefined {
	const out = Object.fromEntries(Object.entries(props).filter(([key]) => !Object.hasOwn(moved, key)))

	return hasKeys(out) ? (out as T) : undefined
}

// Paragraphs by level, and the levels with a run that shows characters.
function levelsOf(body: TextBody): { readonly byLevel: Map<number, Paragraph[]>; readonly shown: Set<number> } {
	const byLevel = new Map<number, Paragraph[]>()
	const shown = new Set<number>()

	for (const paragraph of body.paragraphs) {
		const level = levelOf(paragraph)
		const own = byLevel.get(level)

		if (own === undefined) byLevel.set(level, [paragraph])
		else own.push(paragraph)

		if (paragraph.runs.some(shows)) shown.add(level)
	}

	return { byLevel, shown }
}

export interface LevelSeed {
	readonly body: TextBody
	// By level, the formatting moved from the list style onto the level's paragraphs and runs; absent when none was.
	readonly levels?: (LevelCarry | undefined)[]
}

// The body as the editor starts on it: each level's own formatting (of every level the body has paragraphs at, run
// formatting of the levels with characters) on the level's paragraphs and runs instead of in the list style, so the
// formatting shows as the text's own and clearing it reaches the level (withLevelStyles moves it back). `body` itself
// when no level has any.
export function levelSeed(body: TextBody): LevelSeed {
	const levels = body.lstStyle?.levels

	if (levels === undefined || levels.length === 0) return { body }

	const { byLevel, shown } = levelsOf(body)
	const pushed = new Map<number, LevelCarry>()

	for (const level of byLevel.keys()) {
		const own = levels[level]
		const pPr = movable<ParaProps>(own, PARAGRAPH_KEPT)
		const rPr = shown.has(level) ? movable<RunProps>(own?.defRPr, RUN_KEPT) : {}

		if (hasKeys(pPr) || hasKeys(rPr)) pushed.set(level, { pPr, rPr })
	}

	if (pushed.size === 0) return { body }

	const lstStyle: ListStyle = {
		...(body.lstStyle?.def === undefined ? {} : { def: body.lstStyle.def }),
		levels: levels.map((own, level) => {
			const moved = pushed.get(level)

			if (own === undefined || moved === undefined) return own

			const defRPr = own.defRPr === undefined ? undefined : stripped(own.defRPr, moved.rPr)
			const rest = stripped(own, { ...moved.pPr, defRPr: undefined }) ?? {}

			return defRPr === undefined ? (hasKeys(rest) ? rest : undefined) : { ...rest, defRPr }
		})
	}
	const paragraphs = body.paragraphs.map(paragraph => {
		const moved = pushed.get(levelOf(paragraph))

		if (moved === undefined) return paragraph

		return {
			...paragraph,
			pPr: { ...moved.pPr, ...paragraph.pPr },
			runs: hasKeys(moved.rPr)
				? paragraph.runs.map(run => (shows(run) ? { ...run, rPr: { ...moved.rPr, ...run.rPr } } : run))
				: paragraph.runs
		}
	})

	return { body: { ...body, lstStyle, paragraphs }, levels: levels.map((_, level) => pushed.get(level)) }
}

// Of `prior` (the level's properties before the edit, but `kept` and those moved now), the ones some of `carriers`
// still carries with the same value: those stay the level's (a part of the level formatted otherwise keeps its own);
// one no carrier has any more was cleared from the whole level.
function stillCarried<T extends object>(
	prior: T | undefined,
	kept: ReadonlySet<string>,
	moved: Partial<T>,
	carriers: readonly T[]
): Partial<T> {
	const out: Record<string, unknown> = {}

	if (prior === undefined) return out as Partial<T>

	for (const [key, value] of Object.entries(prior)) {
		if (kept.has(key) || value === undefined || Object.hasOwn(moved, key)) continue
		if (carriers.some(each => sameDigest((each as Record<string, unknown>)[key], value))) out[key] = value
	}

	return out as Partial<T>
}

// Of `prior` (the level's properties before the edit, but `kept`), the ones `current` does not hold with the same
// value: a level left without carriers (its paragraphs deleted or moved to another level, its characters deleted)
// cleared none of its formatting, so what the editor took off its list style goes back.
function notHeld<T extends object>(prior: T | undefined, kept: ReadonlySet<string>, current: T | undefined): Partial<T> {
	const out: Record<string, unknown> = {}

	if (prior === undefined) return out as Partial<T>

	const own = current as Record<string, unknown> | undefined

	for (const [key, value] of Object.entries(prior)) {
		if (kept.has(key) || value === undefined || sameDigest(own?.[key], value)) continue

		out[key] = value
	}

	return out as Partial<T>
}

// The body with the formatting each whole level shares moved to its list style; `body` itself when there is none.
// `prior` is the list style the placeholder had before the edit: of its level formatting, what the level's
// paragraphs and runs still carry stays the level's, and a level with no paragraphs (no characters, for its run
// formatting) keeps all of it.
export function withLevelStyles(body: TextBody, prior?: ListStyle): TextBody {
	const { byLevel } = levelsOf(body)
	const current = body.lstStyle?.levels
	const moved = new Map<number, { readonly pPr: Partial<ParaProps>; readonly rPr: Partial<RunProps> }>()
	let count = Math.min(MAX_LEVEL + 1, prior?.levels.length ?? 0)

	for (const level of byLevel.keys()) count = Math.max(count, level + 1)

	for (let level = 0; level < count; level++) {
		const paragraphs = byLevel.get(level) ?? []
		const before = prior?.levels[level]
		const now = current?.[level]
		const runs = paragraphs.flatMap(paragraph => paragraph.runs.filter(shows).map(run => run.rPr))
		const pPrs = paragraphs.map(paragraph => paragraph.pPr)
		let rPr: Partial<RunProps>
		let pPr: Partial<ParaProps>

		if (runs.length === 0) rPr = notHeld<RunProps>(before?.defRPr, RUN_KEPT, now?.defRPr)
		else {
			const shared = common<RunProps>(runs, RUN_KEPT)

			rPr = { ...stillCarried<RunProps>(before?.defRPr, RUN_KEPT, shared, runs), ...shared }
		}

		if (pPrs.length === 0) pPr = notHeld<ParaProps>(before, PARAGRAPH_KEPT, now)
		else {
			const sharedP = common<ParaProps>(pPrs, PARAGRAPH_KEPT)

			pPr = { ...stillCarried<ParaProps>(before, PARAGRAPH_KEPT, sharedP, pPrs), ...sharedP }
		}

		if (hasKeys(rPr) || hasKeys(pPr)) moved.set(level, { pPr, rPr })
	}

	if (moved.size === 0) return body

	const levels: (ParaProps | undefined)[] = [...(body.lstStyle?.levels ?? [])]

	for (const [level, { pPr, rPr }] of moved) {
		while (levels.length <= level) levels.push(undefined)

		levels[level] = paraPropsOver(levels[level] ?? {}, { ...pPr, ...(hasKeys(rPr) ? { defRPr: rPr } : {}) })
	}

	const lstStyle: ListStyle = { ...(body.lstStyle?.def === undefined ? {} : { def: body.lstStyle.def }), levels }
	const paragraphs = body.paragraphs.map(paragraph => {
		const own = moved.get(levelOf(paragraph))

		if (own === undefined) return paragraph

		const out: Paragraph = {
			...paragraph,
			pPr: without(paragraph.pPr, own.pPr),
			// An equation's run properties are its own XML's (a:rPr), which the list style's take nothing from.
			runs: paragraph.runs.map(run =>
				run.kind === "opaque" || run.kind === "math" ? run : { ...run, rPr: without(run.rPr, own.rPr) }
			)
		}

		if (paragraph.endRPr !== undefined) out.endRPr = without(paragraph.endRPr, own.rPr)

		return out
	})

	return { ...body, lstStyle, paragraphs }
}
