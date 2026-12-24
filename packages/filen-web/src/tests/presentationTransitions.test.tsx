// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render as mount, renderHook, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import type { Transition } from "@filen/office/core/anim"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { RibbonToolbar } from "@/features/office/components/ribbon/ribbonToolbar"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { transitionsGroups, useSlideTransition } from "@/features/presentation/components/ribbon/transitions"
import { PresentationEditorContext, type PresentationEditorScope } from "@/features/presentation/hooks/usePresentationSession"
import "@/lib/i18n"

// The Transitions tab's slide state is per session: two decks whose slides share a ref and a revision never see each
// other's transition.

afterEach(() => {
	cleanup()
})

const ref = slideRef(1)
const render = { ref, revision: 0 } as unknown as SlideRender

function transition(kind: string): Transition {
	return { kind, namespace: "p", options: {}, advance: { onClick: true } } as unknown as Transition
}

function sessionOf(kind: string) {
	let answer: (() => void) | undefined
	const timegraph = vi.fn(
		() =>
			new Promise<{ source: { transition: Transition } }>(resolve => {
				answer = () => {
					resolve({ source: { transition: transition(kind) } })
				}
			})
	)

	return {
		session: { timegraph } as unknown as PresentationSessionApi,
		timegraph,
		answer: async (): Promise<void> => {
			await act(async () => {
				answer?.()
				await Promise.resolve()
			})
		}
	}
}

describe("useSlideTransition", () => {
	it("asks a second deck for its own slide, idle until it answers", async () => {
		const first = sessionOf("push")
		const second = sessionOf("fade")
		const seen: { readonly session: PresentationSessionApi; readonly kind: string | undefined; readonly loaded: boolean }[] = []
		const { result, rerender } = renderHook(
			({ session }) => {
				const state = useSlideTransition({ render, session })

				seen.push({ session, kind: state.transition?.kind, loaded: state.loaded })

				return state
			},
			{ initialProps: { session: first.session } }
		)

		expect(first.timegraph).toHaveBeenCalledTimes(1)
		await first.answer()
		expect(result.current.loaded).toBe(true)
		expect(result.current.transition?.kind).toBe("push")

		rerender({ session: second.session })

		// Every render of the other deck, the first one included, holds nothing of the first deck's answer.
		expect(seen.filter(entry => entry.session === second.session)).toEqual(
			expect.arrayContaining([{ session: second.session, kind: undefined, loaded: false }])
		)
		expect(seen.filter(entry => entry.session === second.session && entry.kind === "push")).toEqual([])
		expect(second.timegraph).toHaveBeenCalledTimes(1)
		expect(second.timegraph).toHaveBeenCalledWith(ref)

		await second.answer()
		expect(result.current.loaded).toBe(true)
		expect(result.current.transition?.kind).toBe("fade")
	})
})

describe("Transitions timing fields", () => {
	// Two slides selected, the one in view advancing after 4567 ms, which its field shows as 4.57.
	async function timing(): Promise<{ ops: DeckOp[]; after: HTMLInputElement }> {
		const ops: DeckOp[] = []
		const selection = [ref, slideRef(2)]
		const shown = { kind: "fade", namespace: "p", options: {}, durationMs: 1234, advance: { onClick: true, afterMs: 4567 } }
		const editor = {
			info: { editable: true },
			render,
			session: { timegraph: () => Promise.resolve({ source: { transition: shown } }) },
			command: (op: DeckOp) => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: ops.length, dirty: true })
			}
		} as unknown as PresentationRibbonEditor
		const scope = {
			editor: { selection, document: { slides: selection.map(slide => ({ ref: slide })), renders: new Map() } }
		} as unknown as PresentationEditorScope
		const group = transitionsGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor }).find(
			entry => entry.id === "timing"
		)

		mount(
			<PresentationEditorContext value={scope}>
				<RibbonToolbar label="Commands">{group?.content}</RibbonToolbar>
			</PresentationEditorContext>
		)

		const after = screen.getByRole<HTMLInputElement>("textbox", { name: "After (s)" })

		await waitFor(() => {
			expect(after.value).toBe("4.57")
		})

		return { ops, after }
	}

	it("sends nothing when the arrow keys walk through them", async () => {
		const { ops, after } = await timing()
		const duration = screen.getByRole<HTMLInputElement>("textbox", { name: "Duration (s)" })
		const last = screen.getByRole("button", { name: "Apply To All" })
		const walk = (key: string, to: HTMLElement): void => {
			for (let step = 0; step < 10 && document.activeElement !== to; step++) {
				const at = document.activeElement

				if (at instanceof HTMLInputElement) {
					const caret = key === "ArrowRight" ? at.value.length : 0

					at.setSelectionRange(caret, caret)
				}

				fireEvent.keyDown(at ?? document.body, { key })
			}

			expect(document.activeElement).toBe(to)
		}

		act(() => {
			duration.focus()
		})
		walk("ArrowRight", last)
		walk("ArrowLeft", duration)
		walk("ArrowLeft", last)
		expect(after.value).toBe("4.57")
		expect(ops).toEqual([])
	})

	it("sends what was typed on leaving the field", async () => {
		const { ops, after } = await timing()

		act(() => {
			after.focus()
		})
		fireEvent.change(after, { target: { value: "5" } })
		act(() => {
			after.blur()
		})
		expect(ops).toMatchObject([{ family: "transition", kind: "set", transition: { advance: { onClick: true, afterMs: 5000 } } }])
	})
})
