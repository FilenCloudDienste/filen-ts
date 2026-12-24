// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import { Schema, type Node } from "prosemirror-model"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import {
	FIND_IN_NOTES,
	FIND_IN_SMARTART,
	FIND_IN_TABLE,
	FIND_LOCKED,
	PRESENTATION_FIND_LIMIT,
	PresentationCallError,
	type CommandResult,
	type OpenInfo,
	type PresentationSessionApi
} from "@filen/office/dom/presentation"
import { createShapeSelection, createTextEditing, type TextEditController } from "@filen/office/react/presentation"
import {
	findOffsetToPos,
	replaceTargets,
	usePresentationFind,
	type PresentationFindEditor
} from "@/features/presentation/components/presentationFind"

// Find and replace in the presentation editor: a new search and a replace show the match they stand on, results follow
// the deck as it changes without moving the view, find-text offsets map to editor positions through breaks, fields and
// kept content; replace-all targets each shape once (notes apart, tables in the text op, each diagram in a smartart op),
// sent as one command; the
// controls search the worker, step to a match's slide and shape and select it in the opened body, and send the open
// body's text before any replace.

// The editing schema's shape (paragraphs of text, a:br, fields): what findOffsetToPos walks.
const schema = new Schema({
	nodes: {
		doc: { content: "paragraph+" },
		paragraph: { content: "inline*" },
		text: { group: "inline" },
		br: { group: "inline", inline: true, atom: true },
		field: { group: "inline", inline: true, atom: true, attrs: { text: { default: "" } } }
	}
})

// "Hello" / "ab", a slide number field showing "12", a break, "cd".
function bodyDoc(): Node {
	return schema.node("doc", null, [
		schema.node("paragraph", null, [schema.text("Hello")]),
		schema.node("paragraph", null, [schema.text("ab"), schema.node("field", { text: "12" }), schema.node("br"), schema.text("cd")])
	])
}

const S1 = slideRef(256)
const S2 = slideRef(257)
const INFO = {
	slides: [
		{ ref: S1, hidden: false },
		{ ref: S2, hidden: false }
	],
	editable: true
} as unknown as OpenInfo

// slide, shape, paragraph, start, end, flags
function matches(...rows: number[][]): Int32Array {
	return Int32Array.from(rows.flat())
}

describe("presentation find positions", () => {
	it("maps find-text offsets to editor positions through fields and breaks", () => {
		const doc = bodyDoc()

		expect(findOffsetToPos(doc, 0, 0)).toBe(1)
		expect(findOffsetToPos(doc, 0, 5)).toBe(6)
		// Paragraph 1 starts at 8: "ab" 8–10, the field (find text "12") one position, the break one.
		expect(findOffsetToPos(doc, 1, 1)).toBe(9)
		expect(findOffsetToPos(doc, 1, 2)).toBe(10)
		expect(findOffsetToPos(doc, 1, 4)).toBe(11)
		expect(findOffsetToPos(doc, 1, 5)).toBe(12)
		expect(findOffsetToPos(doc, 1, 6)).toBe(13)
		expect(findOffsetToPos(doc, 2, 0)).toBeUndefined()
	})

	it("targets each shape once, notes bodies apart, tables with them and each diagram apart", () => {
		const found = matches(
			[0, 2, 0, 0, 1, 0],
			[0, 2, 1, 0, 1, 0],
			[0, 3, 0, 0, 1, FIND_IN_NOTES],
			[1, 4, 0, 0, 1, FIND_IN_TABLE],
			[1, 5, 2, 0, 1, FIND_IN_SMARTART]
		)

		expect(replaceTargets(found, 5, INFO)).toEqual({
			text: [{ target: { slide: S1, id: 2 } }, { target: { slide: S1, id: 3 }, notes: true }, { target: { slide: S2, id: 4 } }],
			smartart: [{ slide: S2, id: 5 }],
			replaced: 5,
			skipped: 0
		})
	})
})

function editorFor(sent: DeckOp[], order: string[]): PresentationFindEditor & { opened: unknown[]; shown: number[] } {
	const text = createTextEditing()
	const opened: unknown[] = []
	const shown: number[] = []

	vi.spyOn(text, "flush").mockImplementation(() => {
		order.push("flush")

		return Promise.resolve()
	})

	return {
		text,
		selection: createShapeSelection(),
		opened,
		shown,
		show: index => {
			shown.push(index)
		},
		openText: shape => {
			opened.push(shape)
		},
		command: (op: DeckOp): Promise<CommandResult> => {
			order.push("command")
			sent.push(op)

			return Promise.resolve({ ok: true, revision: sent.length, dirty: true })
		}
	}
}

describe("presentation find controls", () => {
	it("searches the worker, shows its first match, steps on to the next one's slide and selects it in the body it opens", async () => {
		const found = matches([1, 7, 1, 0, 2, 0], [0, 3, 0, 0, 1, FIND_IN_NOTES])
		const find = vi.fn(() => Promise.resolve(found))
		const session = { find } as unknown as PresentationSessionApi
		const editor = editorFor([], [])
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor }))

		act(() => {
			result.current.search("ab", true)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(2)
		})
		expect(find).toHaveBeenCalledWith("ab", { caseSensitive: true, limit: 10_000 })
		expect(result.current.active).toBe(0)
		expect(editor.shown).toEqual([1])
		expect(editor.selection.getSnapshot()).toMatchObject({ slide: S2, ids: [7] })
		expect(editor.opened).toEqual([{ slide: S2, id: 7 }])

		act(() => {
			result.current.step(1)
		})
		// A notes match shows its slide only.
		expect(editor.shown).toEqual([1, 0])
		expect(editor.opened).toHaveLength(1)

		act(() => {
			result.current.step(1)
		})
		expect(editor.shown).toEqual([1, 0, 1])
		expect(editor.selection.getSnapshot()).toMatchObject({ slide: S2, ids: [7] })
		expect(editor.opened).toEqual([
			{ slide: S2, id: 7 },
			{ slide: S2, id: 7 }
		])

		// The shell opens the body: the match is selected in it.
		const doc = bodyDoc()
		const setSelection = vi.fn()
		const controller = {
			shape: { slide: S2, id: 7 },
			state: { doc },
			setSelection,
			subscribe: () => () => undefined
		} as unknown as TextEditController

		act(() => {
			editor.text.set(controller)
		})
		expect(setSelection).toHaveBeenCalledWith(8, 10)
	})

	it("replace sends the open body first, then one replace op for one match or for all", async () => {
		const found = matches([0, 2, 0, 1, 3, 0], [0, 2, 0, 5, 7, 0], [1, 3, 0, 0, 2, FIND_IN_NOTES], [1, 4, 0, 0, 2, FIND_IN_TABLE])
		const find = vi.fn(() => Promise.resolve(found))
		const session = { find } as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const order: string[] = []
		const replaced: number[] = []
		const editor = editorFor(sent, order)
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor, onReplaced: count => replaced.push(count) }))

		act(() => {
			result.current.search("xy", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(4)
		})

		await act(async () => {
			result.current.replace?.one("Z")
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})
		expect(sent[0]).toEqual({
			family: "text",
			kind: "replace",
			query: "xy",
			replacement: "Z",
			caseSensitive: false,
			targets: [{ target: { slide: S1, id: 2 }, match: [0, 1, 3] }]
		})

		await act(async () => {
			result.current.replace?.all("Z")
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(sent).toHaveLength(2)
		})
		// Slide shapes, notes and the table's cells in one op: one undo step.
		expect(sent[1]).toMatchObject({
			kind: "replace",
			targets: [{ target: { slide: S1, id: 2 } }, { target: { slide: S2, id: 3 }, notes: true }, { target: { slide: S2, id: 4 } }]
		})
		expect(order.slice(0, 2)).toEqual(["flush", "command"])
		expect(order.indexOf("flush", 2)).toBeLessThan(order.indexOf("command", 2))
		expect(replaced).toEqual([1, 4])
		// Every replace searches again.
		await waitFor(() => {
			expect(find).toHaveBeenCalledTimes(3)
		})
	})

	it("replaces all in text, tables and diagrams as one batch, and one SmartArt match by its node", async () => {
		const found = matches(
			[0, 2, 0, 1, 3, 0],
			[1, 4, 0, 0, 2, FIND_IN_TABLE],
			[1, 5, 2, 3, 5, FIND_IN_SMARTART],
			[1, 6, 0, 0, 2, FIND_IN_SMARTART]
		)
		const session = { find: vi.fn(() => Promise.resolve(found)) } as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const replaced: number[] = []
		const editor = editorFor(sent, [])
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor, onReplaced: count => replaced.push(count) }))

		act(() => {
			result.current.search("xy", true)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(4)
		})

		await act(async () => {
			result.current.replace?.all("Z")
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})

		const query = { query: "xy", replacement: "Z", caseSensitive: true }

		// One command, so one undo reverts the text, the table and both diagrams.
		expect(sent[0]).toEqual({
			family: "batch",
			kind: "batch",
			ops: [
				{
					family: "text",
					kind: "replace",
					...query,
					targets: [{ target: { slide: S1, id: 2 } }, { target: { slide: S2, id: 4 } }]
				},
				{ family: "smartart", kind: "replace", target: { slide: S2, id: 5 }, ...query },
				{ family: "smartart", kind: "replace", target: { slide: S2, id: 6 }, ...query }
			]
		})
		expect(replaced).toEqual([4])

		for (const expected of [1, 2]) {
			act(() => {
				result.current.step(1)
			})
			await waitFor(() => {
				expect(result.current.active).toBe(expected)
			})
		}
		await act(async () => {
			result.current.replace?.one("Z")
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(sent).toHaveLength(2)
		})
		expect(sent[1]).toEqual({ family: "smartart", kind: "replace", target: { slide: S2, id: 5 }, ...query, match: [2, 3, 5] })
	})

	it("sends a lone diagram's replace all as its own op", async () => {
		const session = {
			find: vi.fn(() => Promise.resolve(matches([1, 5, 0, 0, 2, FIND_IN_SMARTART])))
		} as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const editor = editorFor(sent, [])
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor }))

		act(() => {
			result.current.search("xy", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(1)
		})
		await act(async () => {
			result.current.replace?.all("Z")
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})
		expect(sent[0]).toEqual({
			family: "smartart",
			kind: "replace",
			target: { slide: S2, id: 5 },
			query: "xy",
			replacement: "Z",
			caseSensitive: false
		})
	})

	it("replace all leaves locked shapes out, replaces the rest in one step and reports how many it skipped", async () => {
		const found = matches(
			[0, 2, 0, 1, 3, 0],
			[0, 3, 0, 0, 2, FIND_LOCKED],
			[1, 3, 1, 0, 2, FIND_LOCKED | FIND_IN_TABLE],
			[1, 4, 0, 0, 2, 0]
		)
		const session = { find: vi.fn(() => Promise.resolve(found)) } as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const replaced: number[] = []
		const editor = editorFor(sent, [])
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor, onReplaced: count => replaced.push(count) }))

		act(() => {
			result.current.search("xy", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(4)
		})

		expect(result.current.replace?.disabled).toBe(false)

		await act(async () => {
			result.current.replace?.all("Z")
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})
		expect(sent[0]).toEqual({
			family: "text",
			kind: "replace",
			query: "xy",
			replacement: "Z",
			caseSensitive: false,
			targets: [{ target: { slide: S1, id: 2 } }, { target: { slide: S2, id: 4 } }]
		})
		expect(replaced).toEqual([2])
		expect(replaceTargets(found, 4, INFO)).toMatchObject({ replaced: 2, skipped: 2 })

		// Replace on a locked match sends nothing.
		act(() => {
			result.current.step(1)
		})
		await waitFor(() => {
			expect(result.current.active).toBe(1)
		})
		await act(async () => {
			result.current.replace?.one("Z")
			await Promise.resolve()
		})
		expect(sent).toHaveLength(1)
	})

	it("offers no replace when every match is locked, and refuses replace all past the find limit", async () => {
		const locked = { find: vi.fn(() => Promise.resolve(matches([0, 3, 0, 0, 2, FIND_LOCKED]))) } as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const first = renderHook(() => usePresentationFind({ session: locked, info: INFO, editor: editorFor(sent, []) }))

		act(() => {
			first.result.current.search("xy", false)
		})
		await waitFor(() => {
			expect(first.result.current.replace?.disabled).toBe(true)
		})

		const many = Int32Array.from({ length: (PRESENTATION_FIND_LIMIT + 1) * 6 }, (_, k) => (k % 6 === 1 ? 2 : 0))
		const capped = { find: vi.fn(() => Promise.resolve(many)) } as unknown as PresentationSessionApi
		const second = renderHook(() => usePresentationFind({ session: capped, info: INFO, editor: editorFor(sent, []) }))

		act(() => {
			second.result.current.search("xy", false)
		})
		await waitFor(() => {
			expect(second.result.current.capped).toBe(true)
		})
		await act(async () => {
			second.result.current.replace?.all("Z")
			await Promise.resolve()
		})
		expect(sent).toHaveLength(0)
	})

	it("has no replace in a deck that is only viewed", () => {
		const session = { find: vi.fn(() => Promise.resolve(new Int32Array(0))) } as unknown as PresentationSessionApi
		const { result } = renderHook(() => usePresentationFind({ session, info: { ...INFO, editable: false }, editor: editorFor([], []) }))

		expect(result.current.replace).toBeUndefined()
	})
})

describe("presentation find showing a match", () => {
	const S3 = slideRef(258)
	const THREE = { ...INFO, slides: [...INFO.slides, { ref: S3, hidden: false }] } as unknown as OpenInfo

	it("starts a new search at the slide in view, going round to the first match, and shows none it superseded", async () => {
		const answers: ((found: Int32Array) => void)[] = []
		const session = {
			find: () => new Promise<Int32Array>(resolve => answers.push(resolve))
		} as unknown as PresentationSessionApi
		const editor = editorFor([], [])
		const { result, rerender } = renderHook(({ current }) => usePresentationFind({ session, info: THREE, editor, current }), {
			initialProps: { current: 1 }
		})
		const found = matches([0, 2, 0, 0, 1, 0], [1, 3, 0, 0, 1, 0], [1, 4, 0, 0, 1, 0])

		act(() => {
			result.current.search("a", false)
			result.current.search("ab", false)
		})
		await act(async () => {
			answers[0]?.(matches([2, 9, 0, 0, 1, 0]))
			answers[1]?.(found)
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(result.current.active).toBe(1)
		})
		expect(editor.shown).toEqual([1])

		rerender({ current: 2 })
		act(() => {
			result.current.search("abc", false)
		})
		await act(async () => {
			answers[2]?.(found)
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(result.current).toMatchObject({ query: "abc", active: 0 })
		})
		expect(editor.shown).toEqual([1, 0])
	})

	it("selects a match's locked shape without opening its text, which the worker refuses", async () => {
		const find = vi.fn(() => Promise.resolve(matches([0, 2, 0, 0, 1, FIND_LOCKED], [1, 3, 0, 0, 1, 0])))
		const editor = editorFor([], [])
		const { result } = renderHook(() =>
			usePresentationFind({ session: { find } as unknown as PresentationSessionApi, info: THREE, editor })
		)

		act(() => {
			result.current.search("a", false)
		})
		await waitFor(() => {
			expect(editor.shown).toEqual([0])
		})
		expect(editor.selection.getSnapshot()).toMatchObject({ slide: S1, ids: [2] })
		expect(editor.opened).toEqual([])

		act(() => {
			result.current.step(1)
		})
		expect(editor.opened).toEqual([{ slide: S2, id: 3 }])
	})

	it("shows the next match after a replace, past what the replacement itself holds, and none after a refused one or Replace all", async () => {
		const find = vi
			.fn<PresentationSessionApi["find"]>()
			.mockResolvedValueOnce(matches([0, 2, 0, 0, 1, 0], [1, 7, 0, 0, 1, 0]))
			// "a" replaced by "aba": two of its own, then the match on slide 2.
			.mockResolvedValueOnce(matches([0, 2, 0, 0, 1, 0], [0, 2, 0, 2, 3, 0], [1, 7, 0, 0, 1, 0]))
			.mockResolvedValue(matches([0, 2, 0, 0, 1, 0], [0, 2, 0, 2, 3, 0], [1, 7, 0, 0, 1, 0]))
		const session = { find } as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const editor = editorFor(sent, [])
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor }))

		act(() => {
			result.current.search("a", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(2)
		})
		expect(editor.shown).toEqual([0])

		act(() => {
			result.current.replace?.one("aba")
			// Pressed again before the first ended.
			result.current.replace?.one("aba")
		})
		await waitFor(() => {
			expect(result.current).toMatchObject({ count: 3, active: 2 })
		})
		expect(sent).toHaveLength(1)
		expect(editor.shown).toEqual([0, 1])

		vi.spyOn(editor, "command").mockResolvedValueOnce({ ok: false, refusal: "stale" })
		act(() => {
			result.current.replace?.one("aba")
		})
		await waitFor(() => {
			expect(find).toHaveBeenCalledTimes(3)
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		act(() => {
			result.current.replace?.all("Z")
		})
		await waitFor(() => {
			expect(find).toHaveBeenCalledTimes(4)
		})
		await act(() => new Promise(resolve => setTimeout(resolve, 0)))
		expect(editor.shown).toEqual([0, 1])
	})

	it("forgets a match still to be selected once another search starts", async () => {
		const found = matches([0, 7, 0, 0, 1, 0])
		const find = vi.fn(() => Promise.resolve(found))
		const editor = editorFor([], [])
		const session = { find } as unknown as PresentationSessionApi
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor }))

		act(() => {
			result.current.search("a", false)
		})
		await waitFor(() => {
			expect(editor.opened).toHaveLength(1)
		})
		act(() => {
			result.current.search("", false)
		})

		const setSelection = vi.fn()

		act(() => {
			editor.text.set({
				shape: { slide: S1, id: 7 },
				state: { doc: bodyDoc() },
				setSelection,
				subscribe: () => () => undefined
			} as unknown as TextEditController)
		})
		expect(setSelection).not.toHaveBeenCalled()
	})
})

describe("presentation find in a deck that changes", () => {
	const refs = Array.from({ length: 9 }, (_, index) => slideRef(300 + index))

	// A deck as the store holds it; an edit changes it before the page renders it.
	function deckOf(found: Int32Array) {
		const deck = { info: infoOf(refs), revision: 1, found }
		const sent: DeckOp[] = []
		const editor = editorFor(sent, [])
		const replaced: number[] = []
		const find = vi.fn(() => Promise.resolve(deck.found))
		const session = { find } as unknown as PresentationSessionApi
		const view = renderHook(
			({ info, revision }) =>
				usePresentationFind({
					session,
					info,
					revision,
					latest: () => ({ info: deck.info, revision: deck.revision }),
					editor,
					onReplaced: count => replaced.push(count)
				}),
			{ initialProps: { info: deck.info, revision: deck.revision } }
		)

		return {
			deck,
			sent,
			editor,
			replaced,
			find,
			result: view.result,
			change: (next: Partial<typeof deck>, rendered = true) => {
				Object.assign(deck, { revision: deck.revision + 1 }, next)

				if (rendered) view.rerender({ info: deck.info, revision: deck.revision })
			},
			search: async (query: string) => {
				act(() => {
					view.result.current.search(query, false)
				})
				await waitFor(() => {
					expect(view.result.current.query).toBe(query)
				})
			}
		}
	}

	function infoOf(slides: readonly (typeof refs)[number][]): OpenInfo {
		return { slides: slides.map(ref => ({ ref, hidden: false })), editable: true } as unknown as OpenInfo
	}

	async function pass(ms: number): Promise<void> {
		await act(() => vi.advanceTimersByTimeAsync(ms))
	}

	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true })
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("finds again once the changes pause, from no match too (Replace all undone), moving no view, and never with the bar closed", async () => {
		const { find, editor, result, change, search } = deckOf(matches())

		change({})
		await pass(5000)
		expect(find).not.toHaveBeenCalled()

		await search("ab")
		expect(result.current.count).toBe(0)

		change({ found: matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 0, 2, 0]) })
		await pass(300)
		change({})
		await pass(300)
		expect(find).toHaveBeenCalledTimes(1)
		await pass(300)
		expect(find).toHaveBeenCalledTimes(2)
		expect(result.current).toMatchObject({ query: "ab", count: 2, active: 0 })
		expect(editor.shown).toEqual([])

		// The match it stands on was not shown yet.
		act(() => {
			result.current.step(1)
		})
		expect(editor.shown).toEqual([2])

		act(() => {
			result.current.close()
		})
		change({})
		await pass(5000)
		expect(find).toHaveBeenCalledTimes(2)
	})

	it("keeps the match it stands on by its slide and place", async () => {
		const { result, change, search } = deckOf(matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 3, 5, 0], [7, 7, 0, 0, 2, 0]))

		await search("ab")
		act(() => {
			result.current.step(1)
		})
		expect(result.current.active).toBe(1)

		// The first slide deleted, a match added on another one before.
		change({
			info: infoOf(refs.slice(1)),
			found: matches([0, 2, 0, 0, 2, 0], [1, 7, 0, 0, 2, 0], [3, 7, 0, 3, 5, 0], [6, 7, 0, 0, 2, 0])
		})
		await pass(600)
		expect(result.current).toMatchObject({ count: 4, active: 2 })

		// Text typed before it.
		change({ found: matches([0, 2, 0, 0, 2, 0], [1, 7, 0, 0, 2, 0], [3, 7, 0, 9, 11, 0], [6, 7, 0, 0, 2, 0]) })
		await pass(600)
		expect(result.current).toMatchObject({ count: 4, active: 2 })
	})

	it("steps to the right slide when one before it was just deleted", async () => {
		const { find, editor, result, change, search } = deckOf(matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 0, 2, 0], [7, 7, 0, 0, 2, 0]))

		await search("ab")
		change({ info: infoOf(refs.slice(1)), found: matches([1, 7, 0, 0, 2, 0], [3, 7, 0, 0, 2, 0], [6, 7, 0, 0, 2, 0]) })
		act(() => {
			result.current.step(1)
		})
		await pass(1)
		expect(editor.opened.at(-1)).toEqual({ slide: refs[4], id: 7 })
		expect(editor.shown.at(-1)).toBe(3)
		await pass(5000)
		expect(find).toHaveBeenCalledTimes(2)
	})

	it("steps once for each press while the matches are found again", async () => {
		const found = matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 0, 2, 0], [7, 7, 0, 0, 2, 0])
		const { editor, result, change, search } = deckOf(found)

		await search("ab")
		change({ found })
		act(() => {
			result.current.step(1)
			result.current.step(1)
		})
		await pass(1)
		expect(result.current.active).toBe(2)
		expect(editor.shown.at(-1)).toBe(7)
	})

	it.each([
		{ name: "the first step's own find", timer: false },
		{ name: "a find the pause started", timer: true }
	])("counts every step when the deck changes again during $name", async ({ timer }) => {
		const found = matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 0, 2, 0], [7, 7, 0, 0, 2, 0])
		const { find, editor, result, change, search } = deckOf(found)
		const step = (): void => {
			act(() => {
				result.current.step(1)
			})
		}
		let answer: (found: Int32Array) => void = () => undefined

		await search("ab")
		find.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)
		change({ found })

		if (timer) await pass(600)
		else step()

		expect(find).toHaveBeenCalledTimes(2)
		change({ found })
		step()
		if (timer) step()

		await act(async () => {
			answer(found)
			await Promise.resolve()
		})
		await pass(1)
		expect(result.current.active).toBe(2)
		expect(editor.shown.at(-1)).toBe(7)
		expect(find).toHaveBeenCalledTimes(3)
	})

	it("replaces what the deck holds after the open body's text went in, and finds once for its own change", async () => {
		const { find, editor, sent, replaced, result, change, search } = deckOf(matches([2, 7, 0, 0, 2, 0]))

		await search("ab")
		// The flush adds a match, which the page has not rendered yet.
		vi.spyOn(editor.text, "flush").mockImplementationOnce(() => {
			change({ found: matches([2, 7, 0, 0, 2, 0], [3, 8, 0, 0, 2, 0]) }, false)

			return Promise.resolve()
		})
		vi.spyOn(editor, "command").mockImplementationOnce(op => {
			sent.push(op)
			change({ found: matches() })

			return Promise.resolve({ ok: true, revision: 3, dirty: true })
		})
		act(() => {
			result.current.replace?.all("Z")
		})
		await pass(300)
		expect(sent).toMatchObject([{ targets: [{ target: { slide: refs[2], id: 7 } }, { target: { slide: refs[3], id: 8 } }] }])
		expect(replaced).toEqual([2])
		expect(result.current.count).toBe(0)
		await pass(5000)
		expect(find).toHaveBeenCalledTimes(3)
	})

	it("shows the match that took the place of one gone rather than replacing it unseen", async () => {
		const { editor, sent, result, change, search } = deckOf(matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 0, 2, 0]))

		await search("ab")
		change({ found: matches([4, 7, 0, 0, 2, 0]) })
		act(() => {
			result.current.replace?.one("Z")
		})
		await pass(300)
		expect(sent).toEqual([])
		expect(editor.shown).toEqual([2, 4])

		act(() => {
			result.current.replace?.one("Z")
		})
		await pass(300)
		expect(sent).toHaveLength(1)
	})

	it("never cancels a search on its way", async () => {
		const { find, editor, result, change, search } = deckOf(matches([2, 7, 0, 0, 2, 0]))

		await search("ab")

		let answer: (found: Int32Array) => void = () => undefined

		find.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)
		act(() => {
			result.current.search("abc", false)
		})
		change({})
		await pass(2000)
		expect(find).toHaveBeenCalledTimes(2)

		await act(async () => {
			answer(matches([5, 7, 0, 0, 3, 0]))
			await Promise.resolve()
		})
		expect(result.current.query).toBe("abc")
		expect(editor.shown).toEqual([2, 5])
		// Its answer may predate the change.
		await pass(600)
		expect(find).toHaveBeenCalledTimes(3)
		expect(find).toHaveBeenLastCalledWith("abc", { caseSensitive: false, limit: PRESENTATION_FIND_LIMIT })
	})

	describe.each([
		{ name: "a replace", all: false, ok: true },
		{ name: "a refused replace", all: false, ok: false },
		{ name: "a Replace all", all: true, ok: true }
	])("what the user did while $name ran", ({ all, ok }) => {
		// A replace of "ab" whose command answers only when told to, its change coming just before.
		async function replacing() {
			const deck = deckOf(matches([2, 7, 0, 0, 2, 0], [4, 7, 0, 0, 2, 0]))
			let answer: (result: CommandResult) => void = () => undefined

			await deck.search("ab")

			const command = vi.spyOn(deck.editor, "command").mockImplementationOnce(
				() =>
					new Promise(resolve => {
						answer = resolve
					})
			)
			act(() => {
				deck.result.current.replace?.[all ? "all" : "one"]("Z")
			})
			await pass(300)
			expect(command).toHaveBeenCalledTimes(1)

			return {
				...deck,
				finish: async () => {
					await act(async () => {
						deck.change({ found: matches([4, 7, 0, 0, 2, 0]) })
						answer(ok ? { ok, revision: 2, dirty: true } : ({ ok, refusal: { reason: "locked" } } as unknown as CommandResult))
						await Promise.resolve()
					})
					await pass(10)
				}
			}
		}

		it("leaves a closed bar closed, finding nothing more", async () => {
			const { find, editor, result, change, finish } = await replacing()

			act(() => {
				result.current.close()
			})
			await finish()
			change({})
			await pass(5000)
			expect(result.current).toMatchObject({ query: "", count: 0, active: -1 })
			expect(find).toHaveBeenCalledTimes(1)
			expect(editor.shown).toEqual([2])
			expect(editor.opened).toHaveLength(1)
		})

		it("keeps a newer search that landed, and finds it again in the changed deck", async () => {
			const { find, editor, result, search, finish } = await replacing()

			await search("new")
			expect(editor.shown).toEqual([2, 2])
			await finish()
			await pass(5000)
			expect(result.current).toMatchObject({ query: "new", count: 1 })
			expect(find.mock.calls.map(call => (call as unknown[])[0])).toEqual(["ab", "new", "new"])
			expect(editor.shown).toEqual([2, 2])
		})

		it("never cancels a newer search on its way", async () => {
			const { find, editor, result, finish } = await replacing()
			let answer: (found: Int32Array) => void = () => undefined

			find.mockImplementationOnce(
				() =>
					new Promise(resolve => {
						answer = resolve
					})
			)
			act(() => {
				result.current.search("new", false)
			})
			await finish()
			await act(async () => {
				answer(matches([5, 7, 0, 0, 3, 0]))
				await Promise.resolve()
			})
			expect(result.current.query).toBe("new")
			expect(editor.shown).toEqual([2, 5])
			await pass(5000)
			expect(find.mock.calls.map(call => (call as unknown[])[0])).toEqual(["ab", "new", "new"])
		})
	})

	it("finds a newer search again when the replace it came in outlasts the pause", async () => {
		const { find, editor, result, change, search } = deckOf(matches([2, 7, 0, 0, 2, 0]))
		let answer: (result: CommandResult) => void = () => undefined

		await search("ab")
		vi.spyOn(editor, "command").mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)
		act(() => {
			result.current.replace?.one("Z")
		})
		await pass(300)
		await search("new")
		change({ found: matches() })
		await pass(2000)
		expect(find).toHaveBeenCalledTimes(2)

		answer({ ok: true, revision: 2, dirty: true })
		await pass(1000)
		expect(find).toHaveBeenCalledTimes(3)
		expect(result.current).toMatchObject({ query: "new", count: 0 })
	})
})

describe("presentation find failures", () => {
	const unhandled: unknown[] = []
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason)
	}

	process.on("unhandledRejection", onUnhandled)

	afterEach(() => {
		unhandled.length = 0
	})

	// Lets rejected promises settle and Node report any left unhandled.
	async function settle(): Promise<void> {
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})
	}

	it("a failing find leaves no unhandled rejection and shows no result for the current query", async () => {
		const find = vi
			.fn<PresentationSessionApi["find"]>()
			.mockResolvedValueOnce(matches([0, 2, 0, 0, 1, 0], [1, 4, 0, 0, 1, 0]))
			.mockRejectedValueOnce(new PresentationCallError("failed", "find"))
			.mockRejectedValueOnce(new PresentationCallError("closed", "find"))
		const session = { find } as unknown as PresentationSessionApi
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor: editorFor([], []) }))

		act(() => {
			result.current.search("ab", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(2)
		})

		act(() => {
			result.current.search("abc", true)
		})
		await waitFor(() => {
			expect(result.current.query).toBe("abc")
		})
		expect(result.current).toMatchObject({ query: "abc", caseSensitive: true, count: 0, active: -1, capped: false })

		// A closed session is as quiet.
		act(() => {
			result.current.search("abcd", false)
		})
		await waitFor(() => {
			expect(result.current.query).toBe("abcd")
		})
		await settle()
		expect(result.current.count).toBe(0)
		expect(unhandled).toEqual([])
	})

	it("a superseded find's failure changes nothing", async () => {
		let rejectFirst: (error: unknown) => void = () => undefined
		const find = vi
			.fn<PresentationSessionApi["find"]>()
			.mockImplementationOnce(
				() =>
					new Promise<Int32Array>((_, reject) => {
						rejectFirst = reject
					})
			)
			.mockResolvedValueOnce(matches([0, 2, 0, 0, 1, 0]))
		const session = { find } as unknown as PresentationSessionApi
		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor: editorFor([], []) }))

		act(() => {
			result.current.search("a", false)
			result.current.search("ab", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(1)
		})

		rejectFirst(new PresentationCallError("failed", "find"))
		await settle()
		expect(result.current).toMatchObject({ query: "ab", count: 1, active: 0 })
		expect(unhandled).toEqual([])
	})

	it("a failing flush ends replace quietly, sending nothing", async () => {
		const find = vi.fn(() => Promise.resolve(matches([0, 2, 0, 1, 3, 0])))
		const session = { find } as unknown as PresentationSessionApi
		const sent: DeckOp[] = []
		const editor = editorFor(sent, [])

		vi.spyOn(editor.text, "flush").mockRejectedValue(new PresentationCallError("closed", "flush"))

		const { result } = renderHook(() => usePresentationFind({ session, info: INFO, editor }))

		act(() => {
			result.current.search("xy", false)
		})
		await waitFor(() => {
			expect(result.current.count).toBe(1)
		})

		act(() => {
			result.current.replace?.one("Z")
			result.current.replace?.all("Z")
		})
		await settle()
		expect(sent).toEqual([])
		expect(find).toHaveBeenCalledTimes(1)
		expect(unhandled).toEqual([])
	})
})
