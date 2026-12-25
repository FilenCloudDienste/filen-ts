// @vitest-environment happy-dom
import { act } from "react"
import { describe, expect, it, vi } from "vitest"
import { slideRef, type SlideRef } from "../core/presentation/model"
import type { BitmapLike, OpenInfo, PresentationEvent, PresentationSessionApi, SlideRender } from "../dom/presentation/protocol"
import { createPresentationStore, type PresentationConnection, type PresentationHost } from "../react/presentation/store"
import { fixtureDeck } from "./fixtures/presentation/deck"
import { fixtureSlideRender } from "./fixtures/presentation/slideRender"

// The Slide Master view's layout or master in the store: rendered before the slides' window, kept while shown, its
// render refreshed by a change that names it, let go of when the view leaves it; its and the other levels'
// thumbnails kept beside the slides'.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

async function flush(turns = 20): Promise<void> {
	await act(async () => {
		for (let i = 0; i < turns; i++) await Promise.resolve()
	})
}

const SLIDE = slideRef(10)
const MASTER = slideRef(1)
const LAYOUT = slideRef(2)

const INFO: OpenInfo = {
	format: "pptx",
	variant: "pptx",
	slides: [{ ref: SLIDE, hidden: false }],
	layouts: [{ ref: LAYOUT, master: MASTER, name: "Blank" }],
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

function bitmap(): BitmapLike {
	return { width: 10, height: 10, close: vi.fn() } as unknown as BitmapLike
}

describe("the Slide Master view in the store", () => {
	it("renders the level first, keeps and refreshes it, and lets it go when the view leaves it", async () => {
		let listener: ((event: PresentationEvent) => void) | undefined
		let revision = 0
		const renderOf = (ref: SlideRef): SlideRender => ({ ...fixtureSlideRender(fixtureDeck(1), 0), ref, index: -1, revision })
		const asked: SlideRef[] = []
		const render = vi.fn((refs: readonly SlideRef[]) => {
			asked.push(...refs)

			return Promise.resolve(refs.map(renderOf))
		})
		const session = { render, thumbnails: vi.fn(() => Promise.resolve()), close: vi.fn() } as unknown as PresentationSessionApi
		const host: PresentationHost = (_source, onEvent) => {
			listener = onEvent

			return { session, unlock: vi.fn(), dispose: vi.fn() } satisfies PresentationConnection
		}
		const store = createPresentationStore({
			host,
			source: { kind: "bytes", bytes: new Uint8Array(1) },
			options: { format: "pptx", fileName: "deck.pptx" },
			renderWindow: 0
		})
		const unsubscribe = store.subscribe(() => undefined)

		listener?.({ type: "opened", info: INFO })
		await flush()
		expect(asked).toEqual([SLIDE])

		store.setLevel(LAYOUT)
		await flush()
		expect(asked).toEqual([SLIDE, LAYOUT])
		expect(store.getSnapshot().level).toBe(LAYOUT)
		expect(store.getSnapshot().renders.get(LAYOUT)?.revision).toBe(0)

		// A change to the layout (and the slide drawn on it) renders both again.
		revision = 1
		listener?.({ type: "changed", revision: 1, dirty: true, slides: [LAYOUT, SLIDE] })
		await flush()
		expect(asked.slice(2)).toEqual([LAYOUT, SLIDE])
		expect(store.getSnapshot().renders.get(LAYOUT)?.revision).toBe(1)

		store.setLevel(MASTER)
		await flush()
		expect(store.getSnapshot().renders.has(LAYOUT)).toBe(false)
		expect(store.getSnapshot().renders.get(MASTER)).toBeDefined()

		// A level the deck no longer has is dropped with its render.
		listener?.({ type: "changed", revision: 2, dirty: true, slides: [], info: { layouts: [], design: { themes: [] } } })
		await flush()
		expect(store.getSnapshot().renders.has(MASTER)).toBe(false)
		unsubscribe()
		store.dispose()
	})

	it("asks again for a level changed while it rendered, and names one refused until it is retried or left", async () => {
		let listener: ((event: PresentationEvent) => void) | undefined
		const calls: { ref: SlideRef; resolve: () => void; reject: (reason: string) => void }[] = []
		const render = vi.fn(
			(refs: readonly SlideRef[]) =>
				new Promise<SlideRender[]>((resolve, reject) => {
					for (const ref of refs)
						calls.push({
							ref,
							resolve: () => resolve([{ ...fixtureSlideRender(fixtureDeck(1), 0), ref, index: -1, revision: 0 }]),
							reject: reason => reject(Object.assign(new Error(reason), { reason }))
						})
				})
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
			renderWindow: 0
		})
		const unsubscribe = store.subscribe(() => undefined)
		const asked = (): SlideRef[] => calls.map(call => call.ref)
		const failed = (): unknown[] => [...store.getSnapshot().failedRenders]

		listener?.({ type: "opened", info: INFO })
		calls[0]?.resolve()
		await flush()
		store.setLevel(LAYOUT)
		listener?.({ type: "changed", revision: 1, dirty: true, slides: [LAYOUT] })
		await flush()
		expect(asked()).toEqual([SLIDE, LAYOUT])

		calls[1]?.resolve()
		await flush()
		expect(asked()).toEqual([SLIDE, LAYOUT, LAYOUT])
		calls[2]?.resolve()
		await flush()

		store.setLevel(MASTER)
		await flush()
		calls[3]?.reject("malformed")
		await flush()
		expect(failed()).toEqual([[MASTER, "malformed"]])

		store.retryRender(MASTER)
		await flush()
		expect(asked().slice(3)).toEqual([MASTER, MASTER])
		calls[4]?.reject("failed")
		await flush()
		expect(failed()).toEqual([[MASTER, "failed"]])

		// The view closes: opened on it again, it is asked for again.
		store.setLevel(undefined)
		expect(failed()).toEqual([])
		store.setLevel(MASTER)
		await flush()
		expect(asked().slice(3)).toEqual([MASTER, MASTER, MASTER])

		// Refused once the view left it: not kept.
		store.setLevel(undefined)
		calls[5]?.reject("failed")
		await flush()
		expect(failed()).toEqual([])
		unsubscribe()
		store.dispose()
	})

	it("keeps the layouts' and masters' thumbnails beside the slides'", async () => {
		let listener: ((event: PresentationEvent) => void) | undefined
		const session = {
			render: vi.fn((refs: readonly SlideRef[]) => Promise.resolve(refs.map(() => fixtureSlideRender(fixtureDeck(1), 0)))),
			thumbnails: vi.fn(() => Promise.resolve()),
			close: vi.fn()
		} as unknown as PresentationSessionApi
		const host: PresentationHost = (_source, onEvent) => {
			listener = onEvent

			return { session, unlock: vi.fn(), dispose: vi.fn() } satisfies PresentationConnection
		}
		const store = createPresentationStore({
			host,
			source: { kind: "bytes", bytes: new Uint8Array(1) },
			options: { format: "pptx", fileName: "deck.pptx" }
		})
		const unsubscribe = store.subscribe(() => undefined)

		listener?.({ type: "opened", info: INFO })
		await flush()
		listener?.({
			type: "thumbs",
			items: [
				{ slide: LAYOUT, revision: 0, bitmap: bitmap() },
				{ slide: MASTER, revision: 0, bitmap: bitmap() },
				{ slide: slideRef(99), revision: 0, bitmap: bitmap() }
			]
		})
		await flush()
		expect([...store.getSnapshot().thumbs.keys()].sort()).toEqual([MASTER, LAYOUT])

		// A change to the master marks its thumbnail stale, never drops it.
		listener?.({ type: "changed", revision: 1, dirty: true, slides: [MASTER] })
		await flush()
		expect(store.getSnapshot().thumbs.get(MASTER)?.stale).toBe(true)
		expect(store.getSnapshot().thumbs.get(LAYOUT)?.stale).toBe(false)
		unsubscribe()
		store.dispose()
	})
})
