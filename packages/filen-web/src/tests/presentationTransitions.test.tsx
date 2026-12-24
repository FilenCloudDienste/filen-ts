// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render as mount, renderHook, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import type { Transition } from "@filen/office/core/anim"
import { slideRef, type DeckOp, type SlideRef } from "@filen/office/core/presentation"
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

describe("Transitions effect options", () => {
	it("name a preset's X and Y inversion as mirroring, not as a side the default may already run from", async () => {
		const ops: DeckOp[] = []
		const shown = { kind: "peelOff", namespace: "p15", options: {}, advance: { onClick: true } }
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
			editor: { selection: [ref], document: { slides: [{ ref }], renders: new Map() } }
		} as unknown as PresentationEditorScope
		const group = transitionsGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor }).find(
			entry => entry.id === "effectOptions"
		)

		mount(
			<PresentationEditorContext value={scope}>
				<RibbonToolbar label="Commands">{group?.content}</RibbonToolbar>
			</PresentationEditorContext>
		)

		const trigger = screen.getByRole("button", { name: "Effect Options" })

		await waitFor(() => {
			expect(trigger.hasAttribute("disabled")).toBe(false)
		})
		fireEvent.click(trigger)

		const mirrored = await screen.findByRole("menuitemcheckbox", { name: "Mirror left to right" })

		expect(screen.getByRole("menuitemcheckbox", { name: "Mirror top to bottom" })).toBeTruthy()
		fireEvent.click(mirrored)
		expect(ops).toMatchObject([
			{ family: "transition", kind: "patch", slides: [ref], patch: { options: { kind: "peelOff", values: { invX: true } } } }
		])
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
		expect(ops).toEqual([{ family: "transition", kind: "patch", slides: [ref, slideRef(2)], patch: { afterMs: 5000 } }])
	})
})

describe("the Transitions tab on several slides", () => {
	const other = slideRef(2)

	function tab(shown: Transition | undefined, selection: readonly SlideRef[] = [ref, other]) {
		const ops: DeckOp[] = []
		const commands: ((ok: boolean) => void)[] = []
		const answers: ((now: Transition | undefined) => void)[] = []
		const session = {
			timegraph: vi.fn(
				() =>
					new Promise(resolve => {
						answers.push(now => {
							resolve({ source: now === undefined ? {} : { transition: now } })
						})
					})
			)
		}
		const scope = {
			editor: { selection, document: { slides: [ref, other].map(slide => ({ ref: slide })), renders: new Map() } }
		} as unknown as PresentationEditorScope
		const view = (revision: number) => {
			const editor = {
				info: { editable: true },
				render: { ref, revision },
				session,
				command: (op: DeckOp) => {
					ops.push(op)

					return new Promise(resolve => {
						commands.push(ok => {
							resolve(ok ? { ok, revision: ops.length, dirty: true } : { ok, refusal: "unsupported" })
						})
					})
				}
			} as unknown as PresentationRibbonEditor

			return (
				<PresentationEditorContext value={scope}>
					{transitionsGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor }).map(group => (
						<div key={group.id}>{group.content}</div>
					))}
				</PresentationEditorContext>
			)
		}
		const mounted = mount(view(0))
		const settle = async (run: () => void): Promise<void> => {
			await act(async () => {
				run()
				await new Promise(resolve => setTimeout(resolve, 0))
			})
		}

		return {
			ops,
			session,
			start: () => settle(() => answers.at(-1)?.(shown)),
			answer: (now: Transition | undefined) => settle(() => answers.at(-1)?.(now)),
			command: (at: number, ok = true) => settle(() => commands[at]?.(ok)),
			revision: (revision: number) =>
				settle(() => {
					mounted.rerender(view(revision))
				})
		}
	}

	const field = (name: string): HTMLInputElement => screen.getByRole<HTMLInputElement>("textbox", { name })
	const type = (name: string, value: string): void => {
		act(() => {
			field(name).focus()
		})
		fireEvent.change(field(name), { target: { value } })
		fireEvent.keyDown(field(name), { key: "Enter" })
	}
	const pick = async (menu: string, item: string): Promise<void> => {
		fireEvent.click(screen.getByRole("button", { name: menu }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: item }))
	}
	const timed: Transition = { ...transition("fade"), durationMs: 700, advance: { onClick: true, afterMs: 2000 } }

	it("sends only the field changed, so each slide keeps the rest of its own", async () => {
		const deck = tab(undefined)

		await deck.start()

		// Its input, where a browser's click ends: happy-dom's label clicks it again before the switch prevents that.
		const input = screen.getByRole("switch", { name: "On Mouse Click" }).closest("label")?.control

		fireEvent.click(input ?? document.body)
		fireEvent.click(screen.getByRole("switch", { name: "After (s)" }))

		expect(deck.ops).toEqual([
			{ family: "transition", kind: "patch", slides: [ref, other], patch: { onClick: false } },
			{ family: "transition", kind: "patch", slides: [ref, other], patch: { afterMs: 0 } }
		])
	})

	it("puts the shown slide's transition on the others when it is picked again, and None off them", async () => {
		const deck = tab(timed)

		await deck.start()
		await pick("Transition", "Fade")
		expect(deck.ops).toEqual([
			{
				family: "transition",
				kind: "patch",
				slides: [ref, other],
				patch: { effect: { kind: "fade", namespace: "p", options: {}, durationMs: 700 } }
			}
		])

		cleanup()

		const bare = tab(undefined)

		await bare.start()
		await pick("Transition", "None")
		expect(bare.ops).toEqual([{ family: "transition", kind: "set", slides: [ref, other], transition: undefined }])
		cleanup()

		const alone = tab(timed, [ref])

		await alone.start()
		await pick("Transition", "Fade")
		expect(alone.ops).toEqual([])
	})

	it("gives an option to the slides with the effect it is of", async () => {
		const deck = tab(transition("push"))

		await deck.start()
		await pick("Effect Options", "From Top")
		expect(deck.ops).toEqual([
			{
				family: "transition",
				kind: "patch",
				slides: [ref, other],
				patch: { options: { kind: "push", namespace: "p", values: { dir: "d" } } }
			}
		])
	})

	it("keeps the field in use enabled and focused while the slide is read again, and shows its answer", async () => {
		const deck = tab(timed)

		await deck.start()
		type("Duration (s)", "2")
		act(() => {
			field("After (s)").focus()
		})
		await deck.command(0)
		await deck.revision(1)

		expect(field("After (s)").disabled).toBe(false)
		expect(document.activeElement).toBe(field("After (s)"))
		expect(field("Duration (s)").value).toBe("2")

		await deck.answer({ ...timed, durationMs: 1990 })
		expect(field("Duration (s)").value).toBe("1.99")
	})

	it("shows a change at once, through a render that comes before the last one is answered", async () => {
		const deck = tab(timed)

		await deck.start()
		type("Duration (s)", "2")
		type("Duration (s)", "3")
		await deck.command(0)
		await deck.revision(1)
		// The first change's render is older than what is shown: nothing is asked for it yet.
		expect(deck.session.timegraph).toHaveBeenCalledTimes(1)
		expect(field("Duration (s)").value).toBe("3")

		await deck.command(1)
		expect(deck.session.timegraph).toHaveBeenCalledTimes(2)
		expect(field("Duration (s)").value).toBe("3")
	})

	it("takes a refused change back", async () => {
		const deck = tab(timed)

		await deck.start()
		type("Duration (s)", "2")
		expect(field("Duration (s)").value).toBe("2")
		await deck.command(0, false)
		await deck.answer(timed)
		expect(field("Duration (s)").value).toBe("0.7")
	})
})
