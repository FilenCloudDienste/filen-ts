import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { Node } from "prosemirror-model"
import type { DeckOp, ShapeRef } from "@filen/office/core/presentation"
import {
	FIND_IN_NOTES,
	FIND_IN_SMARTART,
	FIND_IN_TABLE,
	FIND_LOCKED,
	PRESENTATION_FIND_INTS,
	PRESENTATION_FIND_LIMIT,
	PresentationCallError,
	type CommandResult,
	type OpenInfo,
	type PresentationSessionApi
} from "@filen/office/dom/presentation"
import type { ShapeSelection, TextEditing } from "@filen/office/react/presentation"
import type { DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"

// Find and replace in the presentation editor, as the document viewers' find field drives it (DocxFindControls, so
// the shell mounts DocxFindField unchanged). The worker searches the deck (slides, notes, tables, SmartArt) and
// answers PRESENTATION_FIND_INTS per match: slide index, shape id, paragraph, start, end, flags. A new search shows its
// first match from the slide in view on, a step the next one, a replaced match the one after it: the match's slide, its
// shape selected and a slide shape's text opened with the match selected, focus staying in the bar. The matches are
// found again when the deck changes (once typing pauses, and before a step or a replace), which moves no view and
// keeps the match the bar stands on. Replace sends the open
// body's pending text, then one command: a text.replace (slide shapes, notes, table cells) and a smartart.replace per
// diagram, batched when there are both (one undo step); the shell reports its refusal. A match in a locked shape,
// or one of a kind whose text cannot be edited (FIND_LOCKED), is found but neither opened nor replaced: Replace all
// leaves those shapes out and says how many matches it skipped, Replace on one says it cannot. Replace all over more
// matches than a find lists refuses (its targets would be partial).

export interface PresentationFindEditor {
	readonly text: TextEditing
	readonly selection: ShapeSelection
	// Shows the slide at this index of info.slides.
	show(index: number): void
	// Opens a slide shape's text in the editor (the shell mounts the text editor on it), leaving focus where it is.
	openText(shape: ShapeRef): void
	// Runs an op through the session; the shell reports a refusal.
	command(op: DeckOp): Promise<CommandResult>
}

export interface PresentationFindInput {
	readonly session: PresentationSessionApi | undefined
	readonly info: OpenInfo | undefined
	readonly editor: PresentationFindEditor | undefined
	// The index of the slide in view, where a new search starts.
	readonly current?: number
	// The deck's revision as rendered, and the deck as it is now (its "changed" events come before a command's answer,
	// maybe before a render).
	readonly revision?: number
	readonly latest?: () => { readonly info: OpenInfo | undefined; readonly revision: number }
	// After a replace, how many matches were replaced (the shell's notice).
	readonly onReplaced?: (count: number) => void
}

export interface FindMatch {
	readonly slide: number
	readonly shape: number
	readonly paragraph: number
	readonly start: number
	readonly end: number
	readonly flags: number
}

export function matchAt(matches: Int32Array, index: number): FindMatch | undefined {
	const at = index * PRESENTATION_FIND_INTS

	if (index < 0 || at + PRESENTATION_FIND_INTS > matches.length) return undefined

	return {
		slide: matches[at] ?? 0,
		shape: matches[at + 1] ?? 0,
		paragraph: matches[at + 2] ?? 0,
		start: matches[at + 3] ?? 0,
		end: matches[at + 4] ?? 0,
		flags: matches[at + 5] ?? 0
	}
}

// The editor position of `offset` in paragraph `paragraph`'s find text: text and a:br count the same in both, a field
// or content kept as source counts its text in find text and one position in the editor (an offset inside one lands
// after it).
export function findOffsetToPos(doc: Node, paragraph: number, offset: number): number | undefined {
	if (paragraph < 0 || paragraph >= doc.childCount) return undefined

	let pos = 1

	for (let p = 0; p < paragraph; p++) pos += doc.child(p).nodeSize

	const node = doc.child(paragraph)
	let left = offset
	let at = pos

	for (let index = 0; index < node.childCount && left > 0; index++) {
		const child = node.child(index)
		const findLength = child.isText
			? (child.text?.length ?? 0)
			: child.type.name === "br"
				? 1
				: String(child.attrs["text"] ?? "").length

		if (child.isText && left < findLength) return at + left

		left -= findLength
		at += child.nodeSize
	}

	return Math.min(at, pos + node.content.size)
}

export function replaceable(match: FindMatch): boolean {
	return (match.flags & FIND_LOCKED) === 0
}

// Replace-all targets: one per shape (notes bodies apart); slide shapes, notes and tables in a text.replace, each
// SmartArt diagram in a smartart.replace of its own. Matches flagged FIND_LOCKED are no target: `skipped` counts them,
// `replaced` the others.
export function replaceTargets(
	matches: Int32Array,
	count: number,
	info: OpenInfo
): {
	readonly text: { target: ShapeRef; notes?: true }[]
	readonly smartart: ShapeRef[]
	readonly replaced: number
	readonly skipped: number
} {
	const seen = new Set<string>()
	const text: { target: ShapeRef; notes?: true }[] = []
	const smartart: ShapeRef[] = []
	let replaced = 0
	let skipped = 0

	for (let index = 0; index < count; index++) {
		const match = matchAt(matches, index)
		const slide = match === undefined ? undefined : info.slides[match.slide]?.ref

		if (match === undefined || slide === undefined) continue

		if (!replaceable(match)) {
			skipped++

			continue
		}

		replaced++

		const notes = (match.flags & FIND_IN_NOTES) !== 0
		const key = `${String(match.slide)}:${String(match.shape)}:${notes ? "n" : "s"}`

		if (seen.has(key)) continue

		seen.add(key)

		const target = { slide, id: match.shape }

		if ((match.flags & FIND_IN_SMARTART) !== 0) smartart.push(target)
		else text.push(notes ? { target, notes: true } : { target })
	}

	return { text, smartart, replaced, skipped }
}

function someReplaceable(matches: Int32Array, count: number): boolean {
	for (let index = 0; index < count; index++) if (((matches[index * PRESENTATION_FIND_INTS + 5] ?? 0) & FIND_LOCKED) === 0) return true

	return false
}

interface FindState {
	readonly query: string
	readonly caseSensitive: boolean
	readonly matches: Int32Array
	readonly count: number
	readonly capped: boolean
	readonly active: number
	// The deck's revision the matches were found at, and its slides then (a match names one by index).
	readonly revision: number
	readonly slides: OpenInfo["slides"]
	// The active match was never shown: the deck changed and the one shown is gone. The next step shows it.
	readonly unseen: boolean
}

type FindSpot = Pick<FindState, "active" | "unseen">
type FindMatches = Pick<FindState, "matches" | "count" | "slides">

const EMPTY: FindState = {
	query: "",
	caseSensitive: false,
	matches: new Int32Array(0),
	count: 0,
	capped: false,
	active: -1,
	revision: 0,
	slides: [],
	unseen: false
}

// Text edits come in a stream while the user types: the matches are found again once they pause this long.
const REFRESH_MS = 500
// How long a replace waits for the body its match opened in.
const OPENING_MS = 250

// The first match on slide `slide` or after it, else the deck's first; -1 for none.
function firstFrom({ matches, count }: FindMatches, slide: number): number {
	for (let index = 0; index < count; index++) if ((matches[index * PRESENTATION_FIND_INTS] ?? 0) >= slide) return index

	return count === 0 ? -1 : 0
}

// The matches on slide `slide` (consecutive: a find walks the deck slide by slide).
function onSlide({ matches, count }: FindMatches, slide: number): { readonly from: number; readonly count: number } {
	let from = 0
	let found = 0

	for (let index = 0; index < count; index++) {
		if (matches[index * PRESENTATION_FIND_INTS] !== slide) continue
		if (found === 0) from = index

		found++
	}

	return { from, count: found }
}

// Where the active match of `held` is in the matches found after the deck changed: the same text in the same place;
// else, with as many matches left on its slide, the one of the same rank there (text before it changed); else it is
// gone, and the next one after it takes its place, not shown yet.
export function keepMatch(held: FindMatches & FindSpot, found: FindMatches, current: number): FindSpot {
	const match = matchAt(held.matches, held.active)

	if (found.count === 0 || match === undefined) return { active: firstFrom(found, current), unseen: found.count > 0 }

	const ref = held.slides[match.slide]?.ref
	const slide = found.slides.findIndex(each => each.ref === ref)

	if (slide < 0) return { active: firstFrom(found, match.slide), unseen: true }

	const before = onSlide(held, match.slide)
	const after = onSlide(found, slide)

	for (let index = after.from; index < after.from + after.count; index++) {
		const other = matchAt(found.matches, index)

		if (
			other?.shape === match.shape &&
			other.paragraph === match.paragraph &&
			other.start === match.start &&
			other.end === match.end &&
			(other.flags & FIND_IN_NOTES) === (match.flags & FIND_IN_NOTES)
		)
			return { active: index, unseen: held.unseen }
	}

	const rank = held.active - before.from

	return rank < after.count
		? { active: after.from + rank, unseen: held.unseen || after.count !== before.count }
		: { active: firstFrom(found, slide + 1), unseen: true }
}

// The match after `replaced` (the active one, replaced by `length` characters), past any the replacement itself holds.
function nextAfter(found: FindMatches, active: number, replaced: FindMatch, length: number): FindSpot {
	let at = active

	for (; at < found.count; at++) {
		const match = matchAt(found.matches, at)

		if (
			match === undefined ||
			match.slide !== replaced.slide ||
			match.shape !== replaced.shape ||
			match.paragraph !== replaced.paragraph ||
			(match.flags & FIND_IN_NOTES) !== (replaced.flags & FIND_IN_NOTES) ||
			match.start >= replaced.start + length
		)
			break
	}

	return { active: found.count === 0 ? -1 : at < found.count ? at : 0, unseen: false }
}

export function usePresentationFind(input: PresentationFindInput): DocxFindControls {
	const { info, editor } = input
	const revision = input.revision ?? 0
	const { t } = useTranslation("preview")
	const [state, setState] = useState<FindState>(EMPTY)
	// The same, for what runs between renders.
	const held = useRef<FindState>(EMPTY)
	const sequence = useRef(0)
	// The find on its way (a newer one makes its answer stale).
	const running = useRef<Promise<FindState | undefined> | undefined>(undefined)
	const replacing = useRef(false)
	// A body to select once the shell has opened it.
	const pendingSelect = useRef<{ readonly shape: ShapeRef; readonly match: FindMatch } | undefined>(undefined)

	useEffect(() => {
		const text = editor?.text

		if (text === undefined) return

		const select = (): void => {
			const pending = pendingSelect.current
			const active = text.active

			if (pending === undefined || active === undefined) return
			if (active.shape.slide !== pending.shape.slide || active.shape.id !== pending.shape.id) return

			pendingSelect.current = undefined

			const doc = active.state.doc
			const from = findOffsetToPos(doc, pending.match.paragraph, pending.match.start)
			const to = findOffsetToPos(doc, pending.match.paragraph, pending.match.end)

			if (from !== undefined && to !== undefined) active.setSelection(from, to)
		}

		return text.subscribe(select)
	}, [editor?.text])

	const hold = (next: FindState): void => {
		held.current = next
		setState(next)
	}
	const deck = (): { readonly info: OpenInfo | undefined; readonly revision: number } => input.latest?.() ?? { info, revision }

	// Finds in the deck as it is now, standing on the match `spot` picks; undefined when a newer find (or closing the
	// bar) took over.
	const find = (query: string, caseSensitive: boolean, spot: (found: FindMatches) => FindSpot): Promise<FindState | undefined> => {
		const ticket = ++sequence.current
		const { session } = input
		// Before the call: an edit that lands while it runs makes the answer stale, and it is found again.
		const at = deck()
		const none: FindState = { ...EMPTY, query, caseSensitive, revision: at.revision }

		if (session === undefined || query === "") {
			running.current = undefined
			hold(none)

			return Promise.resolve(none)
		}

		const answer = session.find(query, { caseSensitive, limit: PRESENTATION_FIND_LIMIT }).then(
			(matches): FindState => {
				const total = matches.length / PRESENTATION_FIND_INTS
				const found = { matches, count: Math.min(total, PRESENTATION_FIND_LIMIT), slides: at.info?.slides ?? [] }

				return { ...none, ...found, capped: total > PRESENTATION_FIND_LIMIT, ...spot(found) }
			},
			(error: unknown): FindState => {
				// A closed session or an aborted call is the deck going away: nothing to say. Any other refusal leaves no
				// result for this query, so the bar shows none rather than the previous query's.
				if (!(error instanceof PresentationCallError && (error.reason === "closed" || error.reason === "aborted"))) {
					log.warn("presentation", "find failed", { error })
				}

				return none
			}
		)
		const landed = answer.then(next => {
			if (ticket !== sequence.current) return undefined

			running.current = undefined
			hold(next)

			return next
		})

		running.current = landed

		return landed
	}

	// Whether the deck changed since the matches held were found.
	const stale = (): boolean => held.current.query !== "" && held.current.revision !== deck().revision
	// The same find again, on the match it stood on.
	const refresh = (): Promise<FindState | undefined> => {
		const before = held.current

		return find(before.query, before.caseSensitive, found => keepMatch(before, found, input.current ?? 0))
	}
	// The matches in the deck as it is now; undefined when the bar moved on to another search meanwhile.
	const fresh = async (): Promise<FindState | undefined> => {
		// The deck may change again while they are found. Whoever waits joins the find on its way: one of its own would
		// drop the others' steps.
		while (running.current !== undefined || stale()) if ((await (running.current ?? refresh())) === undefined) return undefined

		return held.current
	}

	const latest = useLatestRef({ editor, refresh })

	// The deck changed under the matches: found again once the changes pause. A find or a replace on its way ends in new
	// matches, which are looked at here again.
	useEffect(() => {
		if (state.query === "" || state.revision === revision) return undefined

		const timer = setTimeout(() => {
			if (running.current === undefined && !replacing.current) void latest.current.refresh()
		}, REFRESH_MS)

		return () => {
			clearTimeout(timer)
		}
	}, [state, revision, latest])

	// Shows the match `found` stands on.
	const go = (found: FindState): void => {
		const match = matchAt(found.matches, found.active)
		const slide = match === undefined ? undefined : found.slides[match.slide]?.ref
		const shell = latest.current.editor

		// A match shown before is not to be selected any more, whenever its body opens.
		pendingSelect.current = undefined

		if (match === undefined || slide === undefined || shell === undefined) return

		shell.show(match.slide)

		if ((match.flags & FIND_IN_NOTES) !== 0) return

		shell.selection.show(slide)
		shell.selection.set([match.shape])

		// Text that cannot be edited does not open: the worker would refuse it.
		if ((match.flags & (FIND_IN_TABLE | FIND_IN_SMARTART | FIND_LOCKED)) !== 0) return

		const shape = { slide, id: match.shape }

		const active = shell.text.active

		if (active?.shape.slide === slide && active.shape.id === match.shape) {
			const from = findOffsetToPos(active.state.doc, match.paragraph, match.start)
			const to = findOffsetToPos(active.state.doc, match.paragraph, match.end)

			if (from !== undefined && to !== undefined) active.setSelection(from, to)
		} else {
			pendingSelect.current = { shape, match }
			shell.openText(shape)
		}
	}
	const step = (found: FindState, direction: 1 | -1): void => {
		if (found.count === 0) return

		const active = found.unseen && direction === 1 ? found.active : (found.active + direction + found.count) % found.count
		const next = { ...found, active, unseen: false }

		hold(next)
		go(next)
	}

	// Once the body the match was shown in is ready: a replace before that would change it under the text it was given,
	// unseen by its editor.
	const opened = (text: TextEditing): Promise<void> =>
		new Promise(resolve => {
			if (pendingSelect.current === undefined) {
				resolve()

				return
			}

			const done = (): void => {
				clearTimeout(timer)
				off()
				resolve()
			}
			// After the listener above, which clears the pending selection.
			const off = text.subscribe(() => {
				if (pendingSelect.current === undefined) done()
			})
			const timer = setTimeout(done, OPENING_MS)
		})

	const replace = async (replacement: string, all: boolean): Promise<void> => {
		if (editor === undefined || state.query === "") return

		await opened(editor.text)

		try {
			await editor.text.flush()
		} catch {
			// The open body's text was not sent (its deck closed): replacing would miss it.
			return
		}

		// The matches as they are after that text: the targets and the count told come from them.
		const found = await fresh()
		const at = deck()

		// Searched for something else meanwhile: not what was to be replaced.
		if (found === undefined || found.query !== state.query || found.caseSensitive !== state.caseSensitive) return
		if (at.info === undefined || found.count === 0) return

		const query = { query: found.query, replacement, caseSensitive: found.caseSensitive } as const
		// Whether the bar closed or searched again while the command ran: what it holds by then stays.
		const ticket = sequence.current
		const superseded = (): boolean => ticket !== sequence.current

		if (all) {
			// The listed matches are not all of them: replacing only theirs would leave the rest unannounced.
			if (found.capped) {
				toast.error(t("previewPptxFindReplaceCapped", { count: PRESENTATION_FIND_LIMIT }))

				return
			}

			const { text, smartart, replaced, skipped } = replaceTargets(found.matches, found.count, at.info)
			// Text bodies, tables and every diagram in one command: one undo step.
			const ops: DeckOp[] = [
				...(text.length > 0 ? [{ family: "text", kind: "replace", ...query, targets: text } as const] : []),
				...smartart.map(target => ({ family: "smartart", kind: "replace", target, ...query }) as const)
			]
			const op: DeckOp | undefined = ops.length === 1 ? ops[0] : ops.length > 1 ? { family: "batch", kind: "batch", ops } : undefined

			if (op !== undefined && (await editor.command(op)).ok) input.onReplaced?.(replaced)
			if (skipped > 0) toast.warning(t("previewPptxFindSkippedLocked", { count: skipped }))
			if (!superseded()) await refresh()

			return
		}

		const match = matchAt(found.matches, found.active)
		const slide = match === undefined ? undefined : found.slides[match.slide]?.ref

		if (match === undefined || slide === undefined) return

		// The match shown is gone: the one that took its place is shown first, never replaced unseen.
		if (found.unseen) {
			step(found, 1)

			return
		}

		if (!replaceable(match)) {
			toast.error(t("previewPptxFindLocked"))

			return
		}

		const target = { slide, id: match.shape }
		const range = [match.paragraph, match.start, match.end] as const
		const notes = (match.flags & FIND_IN_NOTES) !== 0
		const result = await editor.command(
			(match.flags & FIND_IN_SMARTART) !== 0
				? { family: "smartart", kind: "replace", target, ...query, match: range }
				: { family: "text", kind: "replace", ...query, targets: [{ target, ...(notes ? { notes: true } : {}), match: range }] }
		)

		if (!result.ok) {
			if (!superseded()) await refresh()

			return
		}

		input.onReplaced?.(1)

		if (superseded()) return

		const next = await find(found.query, found.caseSensitive, after => nextAfter(after, found.active, match, replacement.length))

		if (next !== undefined) go(next)
	}
	// One at a time: a repeated key would replace the same match again before it is found anew.
	const startReplace = (replacement: string, all: boolean): void => {
		if (replacing.current) return

		replacing.current = true
		void replace(replacement, all).finally(() => {
			replacing.current = false

			// Another search landed meanwhile: found before the replace, and passed over by the timer above.
			if (running.current === undefined && stale()) void latest.current.refresh()
		})
	}

	return {
		query: state.query,
		caseSensitive: state.caseSensitive,
		count: state.count,
		capped: state.capped,
		active: state.active,
		search: (query, caseSensitive) => {
			const from = input.current ?? 0

			pendingSelect.current = undefined
			void find(query, caseSensitive, found => ({ active: firstFrom(found, from), unseen: false })).then(next => {
				if (next !== undefined) go(next)
			})
		},
		step: direction => {
			if (running.current === undefined && !stale()) {
				step(held.current, direction)

				return
			}

			void fresh().then(found => {
				// From where a step pressed meanwhile left it.
				if (found !== undefined) step(held.current, direction)
			})
		},
		close: () => {
			sequence.current++
			running.current = undefined
			pendingSelect.current = undefined
			hold(EMPTY)
		},
		...(info?.editable === true && editor !== undefined
			? {
					replace: {
						// Nothing found can be replaced: every match is in a locked shape.
						disabled: state.count > 0 && !someReplaceable(state.matches, state.count),
						one: (replacement: string) => {
							startReplace(replacement, false)
						},
						all: (replacement: string) => {
							startReplace(replacement, true)
						}
					}
				}
			: {})
	}
}
