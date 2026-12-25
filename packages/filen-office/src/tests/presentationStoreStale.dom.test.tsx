// @vitest-environment happy-dom
import { act } from "react"
import { describe, expect, it, vi } from "vitest"
import { slideRef, type SlideRef } from "../core/presentation/model"
import type { PresentationEvent, PresentationSessionApi, SlideRender } from "../dom/presentation/protocol"
import { createPresentationStore, type PresentationConnection, type PresentationHost } from "../react/presentation/store"
import { fixtureDeck } from "./fixtures/presentation/deck"
import { fixtureSlideRender } from "./fixtures/presentation/slideRender"

// A changed slide keeps its render until its new one arrives: an edit never blanks the slide (and the controls that
// follow the selection on it) for the worker's round trip.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

async function flush(turns = 5): Promise<void> {
	await act(async () => {
		for (let i = 0; i < turns; i++) await Promise.resolve()
	})
}

describe("the store's renders across a change", () => {
	it("shows a changed slide's render until its new one arrives", async () => {
		let listener: ((event: PresentationEvent) => void) | undefined
		let revision = 0
		let answer: ((renders: SlideRender[]) => void) | undefined
		const renderOf = (ref: SlideRef): SlideRender => ({
			...fixtureSlideRender(fixtureDeck(1), 0),
			ref,
			index: Number(ref) - 10,
			revision
		})
		const render = vi.fn((refs: readonly SlideRef[]) =>
			revision === 0 ? Promise.resolve(refs.map(renderOf)) : new Promise<SlideRender[]>(resolve => (answer = resolve))
		)
		const session = { render, thumbnails: vi.fn(() => Promise.resolve()), close: vi.fn() } as unknown as PresentationSessionApi
		const host: PresentationHost = (_source, onEvent) => {
			listener = onEvent

			return { session, unlock: vi.fn(), dispose: vi.fn() } satisfies PresentationConnection
		}
		const store = createPresentationStore({
			host,
			source: { kind: "bytes", bytes: new Uint8Array(1) },
			options: { format: "pptx", fileName: "deck.pptx" },
			renderWindow: 1
		})
		const unsubscribe = store.subscribe(() => undefined)
		const ref = slideRef(10)

		listener?.({
			type: "opened",
			info: {
				format: "pptx",
				variant: "pptx",
				slides: [{ ref, hidden: false }],
				size: { cx: 12_192_000, cy: 6_858_000 },
				notesSize: { cx: 6_858_000, cy: 9_144_000 },
				sections: [],
				customShows: [],
				protection: { writeProtected: false, encrypted: false },
				gate: [],
				editable: true,
				locks: 0,
				packageBytes: 1000,
				source: "bytes"
			}
		})
		await flush(20)

		const old = store.getSnapshot().renders.get(ref)

		expect(old?.revision).toBe(0)

		revision = 1
		listener?.({ type: "changed", revision: 1, dirty: true, step: 7, slides: [ref] })
		await flush()

		expect(store.getSnapshot().step).toBe(7)
		expect(store.getSnapshot().renders.get(ref)).toBe(old)
		expect(render).toHaveBeenCalledTimes(2)

		answer?.([renderOf(ref)])
		await flush()

		expect(store.getSnapshot().renders.get(ref)?.revision).toBe(1)
		unsubscribe()
		store.dispose()
	})
})

describe("the store's thumbnails across a change", () => {
	const SLIDE = slideRef(10)
	const OTHER = slideRef(11)

	// The worker's side as the protocol orders it: a call's thumbnails, then its answer, then the next call's.
	function openDeck(refs: readonly SlideRef[] = [SLIDE, OTHER]) {
		let listener: ((event: PresentationEvent) => void) | undefined
		const calls = new Map<Promise<void>, (error: Error) => void>()
		const refusals: (() => void)[] = []
		const thumbnails = vi.fn((_refs: readonly SlideRef[], _width: number) => {
			let refuse: (error: Error) => void = () => undefined
			const call = new Promise<void>((_resolve, reject) => {
				refuse = reject
			})

			calls.set(call, refuse)

			return call
		})
		const session = {
			render: vi.fn(() => new Promise<SlideRender[]>(() => undefined)),
			thumbnails,
			close: vi.fn()
		} as unknown as PresentationSessionApi
		const abort = (call: Promise<unknown>): void => {
			const refuse = calls.get(call as Promise<void>)

			if (refuse !== undefined) refusals.push(() => refuse(Object.assign(new Error("aborted"), { reason: "aborted" })))
		}
		const host: PresentationHost = (_source, onEvent) => {
			listener = onEvent

			return { session, unlock: vi.fn(), abort, dispose: vi.fn() } satisfies PresentationConnection
		}
		const store = createPresentationStore({
			host,
			source: { kind: "bytes", bytes: new Uint8Array(1) },
			options: { format: "pptx", fileName: "deck.pptx" }
		})

		store.subscribe(() => undefined)
		listener?.({
			type: "opened",
			info: {
				format: "pptx",
				variant: "pptx",
				slides: refs.map(ref => ({ ref, hidden: false })),
				size: { cx: 12_192_000, cy: 6_858_000 },
				notesSize: { cx: 6_858_000, cy: 9_144_000 },
				sections: [],
				customShows: [],
				protection: { writeProtected: false, encrypted: false },
				gate: [],
				editable: true,
				locks: 0,
				packageBytes: 1000,
				source: "bytes"
			}
		})

		return {
			store,
			thumbnails,
			// Calls aborted and not answered yet.
			refusals,
			ask: async (asked: readonly SlideRef[], width = 192) => {
				store.requestThumbnails(asked, width)
				await flush()
			},
			edit: (revision: number, slides: readonly SlideRef[] = [SLIDE]) =>
				listener?.({ type: "changed", revision, dirty: true, slides }),
			// The slides' own revisions stay: an edit of their layout changes their pictures without raising them.
			land: (slides: readonly SlideRef[] = [SLIDE], width = 192) => {
				const items = slides.map(slide => ({
					slide,
					revision: 0,
					bitmap: { width, height: Math.round((width * 9) / 16), close: vi.fn() }
				}))

				listener?.({ type: "thumbs", items })

				return items[0]?.bitmap
			},
			// The worker answers the oldest abort.
			refuse: async () => {
				refusals.shift()?.()
				await flush()
			},
			thumb: () => store.getSnapshot().thumbs.get(SLIDE)
		}
	}

	it("shows one drawn before the slide's last change, and asks for it again", async () => {
		const { store, thumbnails, ask, edit, land, refuse, thumb } = openDeck()

		// The slide's first thumbnail.
		await ask([SLIDE])
		edit(1)

		const first = land()

		expect(thumb()).toMatchObject({ bitmap: first, stale: true })

		await ask([SLIDE])
		await refuse()
		expect(thumbnails).toHaveBeenCalledTimes(2)

		// The next one, the slide changed twice while it was drawn.
		edit(2)
		edit(3)
		await ask([SLIDE])
		expect(thumbnails).toHaveBeenCalledTimes(2)
		land()
		expect(thumb()?.stale).toBe(true)

		await ask([SLIDE])
		await refuse()
		expect(thumbnails).toHaveBeenCalledTimes(3)
		land()
		expect(thumb()?.stale).toBe(false)

		await ask([SLIDE])
		expect(thumbnails).toHaveBeenCalledTimes(3)
		store.dispose()
	})

	it("does not take an aborted batch's late thumbnail for the one asked since", async () => {
		const { store, thumbnails, ask, edit, land, refuse, thumb } = openDeck()

		await ask([SLIDE])
		edit(1)
		// The rail scrolls twice before the first batch's thumbnail lands.
		await ask([SLIDE, OTHER])
		await ask([SLIDE])
		expect(thumbnails).toHaveBeenCalledTimes(3)
		land()
		expect(thumb()?.stale).toBe(true)

		// The one asked after the change is still on its way.
		await ask([SLIDE])
		expect(thumbnails).toHaveBeenCalledTimes(3)
		await refuse()
		await refuse()
		land()
		expect(thumb()?.stale).toBe(false)
		store.dispose()
	})

	it("asks again for a slide that left the rail when only an aborted batch drew it", async () => {
		const { store, thumbnails, ask, edit, land, refuse, thumb } = openDeck()

		await ask([SLIDE])
		edit(1)
		await ask([OTHER])
		land()
		expect(thumb()?.stale).toBe(true)
		await refuse()

		await ask([SLIDE, OTHER])
		expect(thumbnails).toHaveBeenLastCalledWith([SLIDE, OTHER], 192)
		await refuse()
		land()
		expect(thumb()?.stale).toBe(false)
		store.dispose()
	})

	it("tells the late thumbnails of two aborted batches from the one asked after the change", async () => {
		const { store, thumbnails, ask, edit, land, refuse, thumb } = openDeck()

		await ask([SLIDE])
		await ask([SLIDE, OTHER])
		edit(1)
		await ask([SLIDE])
		land()
		expect(thumb()?.stale).toBe(true)
		await refuse()
		land()
		expect(thumb()?.stale).toBe(true)
		await refuse()
		land()
		expect(thumb()?.stale).toBe(false)
		expect(thumbnails).toHaveBeenCalledTimes(3)
		store.dispose()
	})

	it("keeps the width a late thumbnail was asked at", async () => {
		const { store, ask, land, refuse, thumb } = openDeck()

		await ask([SLIDE], 192)
		await ask([SLIDE], 320)
		// The worker may draw it narrower than asked; its batch's width counts.
		land([SLIDE], 190)
		expect(thumb()?.width).toBe(192)
		await refuse()
		land([SLIDE], 318)
		expect(thumb()?.width).toBe(320)
		store.dispose()
	})

	it("restarts the batch once per edit when edits of every slide land while it is drawn", async () => {
		const all = Array.from({ length: 24 }, (_, index) => slideRef(10 + index))
		const { store, thumbnails, refusals, ask, edit, land, refuse } = openDeck(all)
		const stale = (): number => [...store.getSnapshot().thumbs.values()].filter(thumb => thumb.stale).length

		// The rail asks again after every thumbnails event.
		await ask(all)
		edit(1, all)
		land(all.slice(0, 4))
		await ask(all)
		expect(thumbnails).toHaveBeenCalledTimes(2)

		// The aborted batch's last group, and its answer.
		land(all.slice(4, 8))
		await ask(all)
		await refuse()
		expect(thumbnails).toHaveBeenCalledTimes(2)
		expect(stale()).toBe(8)

		land(all.slice(0, 4))
		await ask(all)
		edit(2, all)
		land(all.slice(4, 8))
		await ask(all)
		await refuse()
		expect(thumbnails).toHaveBeenCalledTimes(3)

		for (let from = 0; from < all.length; from += 4) {
			land(all.slice(from, from + 4))
			await ask(all)
		}

		expect(thumbnails).toHaveBeenCalledTimes(3)
		expect(refusals).toHaveLength(0)
		expect(store.getSnapshot().thumbs.size).toBe(24)
		expect(stale()).toBe(0)
		store.dispose()
	})
})
