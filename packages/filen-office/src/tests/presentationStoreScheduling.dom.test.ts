// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"
import type { FontHost } from "../core/fonts/index"

const { released } = vi.hoisted(() => ({ released: [] as unknown[] }))

vi.mock("../react/presentation/paint/slide", () => ({
	releaseSlidePictures: (session: unknown) => {
		released.push(session)
	}
}))
import { slideRef, type SlideRef } from "../core/presentation/model"
import type { OpenInfo, PresentationEvent, PresentationSessionApi, SlideRender } from "../dom/presentation/protocol"
import { thumbnailOrder } from "../react/shared/railWindow"
import { createPresentationStore, type PresentationConnection, type PresentationHost } from "../react/presentation/store"
import { fixtureDeck } from "./fixtures/presentation/deck"
import { fixtureSlideRender } from "./fixtures/presentation/slideRender"

// Worker time goes to what the page shows: the open window streams first and the rest of the window waits for it,
// the slide in view is asked for before its neighbours, and work for a window or a rail range the user left is
// aborted.

interface Deferred<T> {
	readonly promise: Promise<T>
	resolve(value: T): void
	reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => undefined
	let reject: (error: unknown) => void = () => undefined
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})

	return { promise, resolve, reject }
}

function render(ref: SlideRef): SlideRender {
	return { ...fixtureSlideRender(fixtureDeck(1), 0), ref, index: Number(ref) - 10 }
}

function info(count: number): OpenInfo {
	return {
		format: "pptx",
		variant: "pptx",
		slides: Array.from({ length: count }, (_, index) => ({ ref: slideRef(10 + index), hidden: false })),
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
}

function fake() {
	let listener: ((event: PresentationEvent) => void) | undefined
	const renders: { refs: readonly SlideRef[]; call: Deferred<SlideRender[]> }[] = []
	const thumbs: { refs: readonly SlideRef[]; call: Deferred<undefined> }[] = []
	const aborted: Promise<unknown>[] = []
	const session = {
		render: vi.fn((refs: readonly SlideRef[]) => {
			const call = deferred<SlideRender[]>()

			renders.push({ refs, call })

			return call.promise
		}),
		thumbnails: vi.fn((refs: readonly SlideRef[]) => {
			const call = deferred<undefined>()

			thumbs.push({ refs, call })

			return call.promise
		}),
		close: vi.fn()
	} as unknown as PresentationSessionApi
	const abort = (call: Promise<unknown>): void => {
		aborted.push(call)

		const rejects = [...renders, ...thumbs].filter(entry => entry.call.promise === call).map(entry => entry.call.reject)

		for (const reject of rejects) reject(Object.assign(new Error("aborted"), { reason: "aborted" }))
	}
	const host: PresentationHost = (_source, onEvent) => {
		listener = onEvent

		return { session, unlock: vi.fn(), abort, dispose: vi.fn() } satisfies PresentationConnection
	}

	return { host, renders, thumbs, aborted, emit: (event: PresentationEvent) => listener?.(event) }
}

const settle = async (): Promise<void> => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

function open(window?: { from: number; count: number }, renderWindow = 3, fontHost?: FontHost) {
	const host = fake()
	const store = createPresentationStore({
		host: host.host,
		source: { kind: "bytes", bytes: new Uint8Array(1) },
		options: { format: "pptx", fileName: "a.pptx", ...(window === undefined ? {} : { window }) },
		renderWindow,
		...(fontHost === undefined ? {} : { fontHost })
	})

	store.subscribe(() => undefined)

	return { host, store }
}

describe("presentation store scheduling", () => {
	it("leaves the open window to the worker's stream and asks for the rest of the window after it", async () => {
		const { host, store } = open({ from: 0, count: 2 })

		host.emit({ type: "opened", info: info(20) })
		await settle()

		expect(store.getSnapshot().status).toBe("streaming")
		expect(host.renders).toEqual([])

		host.emit({ type: "slides", renders: [render(slideRef(10))], final: false })
		await settle()
		expect(store.getSnapshot().renders.has(slideRef(10))).toBe(true)
		expect(host.renders).toEqual([])

		host.emit({ type: "slides", renders: [render(slideRef(11))], final: true })
		await settle()

		expect(store.getSnapshot().status).toBe("ready")
		// Slides 0 and 1 came by the stream: the window's rest, one per call, nearest first.
		expect(host.renders.map(entry => entry.refs)).toEqual([[slideRef(12)]])
		host.renders[0]?.call.resolve([render(slideRef(12))])
		await settle()
		expect(host.renders.map(entry => entry.refs)).toEqual([[slideRef(12)], [slideRef(13)]])
		store.dispose()
	})

	it("asks for the slide in view first, then its neighbours nearest first", async () => {
		const { host, store } = open(undefined, 2)

		host.emit({ type: "opened", info: info(20) })
		store.setWindow(5)
		await settle()
		// Slide 0, asked for at the open, was aborted by the move.
		host.renders.shift()

		for (let k = 0; k < 5; k++) {
			const last = host.renders[host.renders.length - 1]

			last?.call.resolve(last.refs.map(render))
			await settle()
		}

		expect(host.renders.map(entry => Number(entry.refs[0]) - 10)).toEqual([5, 6, 4, 7, 3])
		store.dispose()
	})

	it("aborts the slide in flight when the window moves away from it, and asks for the new slide at once", async () => {
		const { host, store } = open(undefined, 2)

		host.emit({ type: "opened", info: info(100) })
		await settle()

		const first = host.renders[0]

		expect(first?.refs).toEqual([slideRef(10)])

		store.setWindow(80)
		await settle()

		expect(host.aborted).toHaveLength(1)
		expect(host.aborted[0]).toBe(first?.call.promise)
		expect(host.renders[1]?.refs).toEqual([slideRef(90)])
		store.dispose()
	})

	it("keeps the slide in flight when the new window still holds it", async () => {
		const { host, store } = open(undefined, 2)

		host.emit({ type: "opened", info: info(100) })
		await settle()
		store.setWindow(1)
		await settle()

		expect(host.aborted).toHaveLength(0)
		store.dispose()
	})

	it("asks for a slide whose render the worker refused once, until the deck changes or the window moves", async () => {
		const { host, store } = open(undefined, 1)
		const refused = (): Error => Object.assign(new Error("tooLarge"), { reason: "tooLarge" })
		const asked = (): number[] => host.renders.map(entry => Number(entry.refs[0]) - 10)
		const answer = async (ok: boolean): Promise<void> => {
			const last = host.renders[host.renders.length - 1]

			if (ok) last?.call.resolve(last.refs.map(render))
			else last?.call.reject(refused())

			await settle()
		}

		host.emit({ type: "opened", info: info(10) })
		await settle()
		await answer(false)

		// The refused slide is not asked for again; the rest of the window still is.
		expect(asked()).toEqual([0, 1])
		await answer(true)
		expect(asked()).toEqual([0, 1])

		// The same centre again (the show re-asks for its window): still nothing.
		store.setWindow(0)
		await settle()
		expect(asked()).toEqual([0, 1])

		// A change naming the slide allows one more attempt.
		host.emit({ type: "changed", revision: 2, dirty: true, slides: [slideRef(10)] })
		await settle()
		expect(asked()).toEqual([0, 1, 0])
		await answer(false)
		expect(asked()).toEqual([0, 1, 0])

		// A moved window asks again too.
		store.setWindow(1)
		await settle()
		await answer(true)
		expect(asked()).toEqual([0, 1, 0, 2, 0])
		await answer(false)
		expect(asked()).toEqual([0, 1, 0, 2, 0])
		store.dispose()
	})

	const refusal = (reason: string): Error => Object.assign(new Error(reason), { reason })
	const changed = (revision: number, ...slides: number[]): PresentationEvent => ({
		type: "changed",
		revision,
		dirty: true,
		slides: slides.map(index => slideRef(10 + index))
	})
	const shown = (host: ReturnType<typeof fake>, at: number, revision: number): void => {
		const entry = host.renders[at]

		entry?.call.resolve(entry.refs.map(ref => ({ ...render(ref), revision })))
	}

	it("asks again for a slide that changed while its render was in flight, once the late one lands", async () => {
		const { host, store } = open(undefined, 0)

		host.emit({ type: "opened", info: info(1) })
		await settle()
		shown(host, 0, 0)
		await settle()
		host.emit(changed(1, 0))
		await settle()
		host.emit(changed(2, 0))
		await settle()
		expect(host.renders).toHaveLength(2)

		shown(host, 1, 1)
		await settle()
		expect(host.renders).toHaveLength(3)

		shown(host, 2, 2)
		await settle()
		expect(store.getSnapshot().renders.get(slideRef(10))?.revision).toBe(2)
		expect(host.renders).toHaveLength(3)
		store.dispose()
	})

	it("asks again for a slide that changed while its render was in flight and was refused", async () => {
		const { host, store } = open(undefined, 0)

		host.emit({ type: "opened", info: info(1) })
		await settle()
		shown(host, 0, 0)
		await settle()
		host.emit(changed(1, 0))
		await settle()
		host.emit(changed(2, 0))
		await settle()
		host.renders[1]?.call.reject(refusal("failed"))
		await settle()

		// The refusal is of the slide before its last change.
		expect(host.renders).toHaveLength(3)
		expect(store.getSnapshot().failedRenders.size).toBe(0)

		shown(host, 2, 2)
		await settle()
		expect(store.getSnapshot().renders.get(slideRef(10))?.revision).toBe(2)
		store.dispose()
	})

	it("asks again for a slide that changed while its render waited for its fonts", async () => {
		const face = deferred<boolean>()
		const { host, store } = open(undefined, 0, {
			addBytes: () => face.promise,
			addLocal: () => face.promise,
			remove: () => undefined
		} as unknown as FontHost)

		host.emit({ type: "opened", info: info(1) })
		await settle()
		shown(host, 0, 0)
		await settle()
		host.emit({ type: "fonts", faces: [{ kind: "local", face: { family: "A" }, name: "A" }] as never })
		host.emit(changed(1, 0))
		await settle()
		shown(host, 1, 1)
		await settle()
		host.emit(changed(2, 0))
		await settle()
		expect(host.renders).toHaveLength(2)

		face.resolve(true)
		await settle()
		expect(host.renders).toHaveLength(3)

		shown(host, 2, 2)
		await settle()
		expect(store.getSnapshot().renders.get(slideRef(10))?.revision).toBe(2)
		store.dispose()
	})

	it("asks again for a pinned slide outside the window that changed while its render was in flight", async () => {
		const { host, store } = open(undefined, 0)

		host.emit({ type: "opened", info: info(60) })
		await settle()
		shown(host, 0, 0)
		await settle()
		store.setPinned(slideRef(50))
		host.emit(changed(1, 40))
		await settle()
		expect(host.renders).toHaveLength(2)

		shown(host, 1, 0)
		await settle()
		expect(host.renders[2]?.refs).toEqual([slideRef(50)])
		store.dispose()
	})

	it("stops asking for slides that are always refused, an edit made while one was in flight", async () => {
		const { host, store } = open(undefined, 1)

		host.emit({ type: "opened", info: info(2) })
		await settle()
		host.emit(changed(1, 0, 1))
		await settle()

		for (let at = 0; at < host.renders.length && at < 40; at++) {
			host.renders[at]?.call.reject(refusal("tooLarge"))
			await settle()
		}

		// Each slide once after the edit, and the call the edit found in flight.
		expect(host.renders).toHaveLength(3)
		expect([...store.getSnapshot().failedRenders.keys()].sort()).toEqual([slideRef(10), slideRef(11)])
		store.dispose()
	})

	it("asks again for a slide refused after the window moved, which let go of the refusals", async () => {
		const { host, store } = open(undefined, 1)

		host.emit({ type: "opened", info: info(2) })
		await settle()
		store.setWindow(1)
		await settle()

		for (let at = 0; at < host.renders.length && at < 40; at++) {
			host.renders[at]?.call.reject(refusal("failed"))
			await settle()
		}

		expect(host.renders.map(entry => Number(entry.refs[0]) - 10)).toEqual([0, 1, 0])
		store.dispose()
	})

	it("names a slide whose render was refused, with the reason, until it is asked for again", async () => {
		const { host, store } = open(undefined, 0)
		const failed = (): unknown[] => [...store.getSnapshot().failedRenders]

		host.emit({ type: "opened", info: info(3) })
		await settle()
		expect(failed()).toEqual([])
		host.renders[0]?.call.reject(refusal("malformed"))
		await settle()
		expect(failed()).toEqual([[slideRef(10), "malformed"]])

		// The same map while nothing about it changes.
		const map = store.getSnapshot().failedRenders

		store.setWindow(0)
		await settle()
		expect(store.getSnapshot().failedRenders).toBe(map)

		// An explicit retry: one more attempt, named again when it fails too. An error without a reason is a failure.
		store.retryRender(slideRef(10))
		expect(failed()).toEqual([])
		await settle()
		expect(host.renders).toHaveLength(2)
		host.renders[1]?.call.reject(new Error("read timed out"))
		await settle()
		expect(failed()).toEqual([[slideRef(10), "failed"]])
		expect(host.renders).toHaveLength(2)

		store.retryRender(slideRef(10))
		shown(host, 2, 0)
		await settle()
		expect(failed()).toEqual([])
		expect(store.getSnapshot().renders.has(slideRef(10))).toBe(true)

		// Nothing to retry: nothing asked.
		store.retryRender(slideRef(10))
		await settle()
		expect(host.renders).toHaveLength(3)
		store.dispose()
	})

	it("forgets a refused slide with a change, a moved window and the slide's removal", async () => {
		const { host, store } = open(undefined, 0)
		const failed = (): SlideRef[] => [...store.getSnapshot().failedRenders.keys()]
		const refuseLast = async (): Promise<void> => {
			host.renders[host.renders.length - 1]?.call.reject(refusal("failed"))
			await settle()
		}

		host.emit({ type: "opened", info: info(3) })
		await settle()
		await refuseLast()
		expect(failed()).toEqual([slideRef(10)])

		// A change of another slide lets it be asked for again too.
		host.emit(changed(1, 2))
		expect(failed()).toEqual([])
		await settle()
		await refuseLast()
		expect(failed()).toEqual([slideRef(10)])

		store.setWindow(1)
		expect(failed()).toEqual([])
		await settle()
		await refuseLast()
		expect(failed()).toEqual([slideRef(11)])

		host.emit({ ...changed(2), info: { slides: info(1).slides } } as PresentationEvent)
		expect(failed()).toEqual([])
		store.dispose()
	})

	it("keeps the render of a slide whose next one was refused", async () => {
		const { host, store } = open(undefined, 0)

		host.emit({ type: "opened", info: info(1) })
		await settle()
		shown(host, 0, 0)
		await settle()
		host.emit(changed(1, 0))
		await settle()
		host.renders[1]?.call.reject(refusal("tooLarge"))
		await settle()

		expect(store.getSnapshot().renders.get(slideRef(10))?.revision).toBe(0)
		expect(store.getSnapshot().failedRenders.get(slideRef(10))).toBe("tooLarge")
		store.dispose()
	})

	it("lets go of a pinned slide's refusal with the slide", async () => {
		const { host, store } = open(undefined, 0)

		host.emit({ type: "opened", info: info(60) })
		await settle()
		shown(host, 0, 0)
		await settle()
		store.setPinned(slideRef(50))
		host.renders[1]?.call.reject(refusal("failed"))
		await settle()
		expect([...store.getSnapshot().failedRenders.keys()]).toEqual([slideRef(50)])

		store.setPinned(undefined)
		expect(store.getSnapshot().failedRenders.size).toBe(0)
		store.setPinned(slideRef(50))
		await settle()
		expect(host.renders).toHaveLength(3)
		store.dispose()
	})

	// Answers every render call in order; the slides asked for, by deck index.
	const answerAll = async (host: ReturnType<typeof fake>): Promise<number[]> => {
		for (let at = 0; at < host.renders.length; at++) {
			const entry = host.renders[at]

			entry?.call.resolve(entry.refs.map(render))
			await settle()
		}

		return host.renders.map(entry => Number(entry.refs[0]) - 10)
	}
	const held = (store: ReturnType<typeof open>["store"]): number[] =>
		[...store.getSnapshot().renders.keys()].map(ref => Number(ref) - 10).sort((a, b) => a - b)

	it("renders and keeps a pinned slide outside the window, right after the slide in view", async () => {
		const { host, store } = open(undefined, 1)

		host.emit({ type: "opened", info: info(60) })
		await settle()
		store.setPinned(slideRef(50))

		expect(await answerAll(host)).toEqual([0, 40, 1])
		expect(held(store)).toEqual([0, 1, 40])

		// A moved window keeps it, a change renders it again.
		store.setWindow(5)
		await answerAll(host)
		expect(held(store)).toEqual([4, 5, 6, 40])

		const asked = host.renders.length

		host.emit({ type: "changed", revision: 2, dirty: true, slides: [slideRef(50)] })
		await settle()
		expect((await answerAll(host)).slice(asked)).toEqual([40])
		store.dispose()
	})

	it("lets go of a pinned slide once it is replaced or cleared, unless the window holds it", async () => {
		const { host, store } = open(undefined, 1)

		host.emit({ type: "opened", info: info(60) })
		await settle()
		store.setPinned(slideRef(50))
		await answerAll(host)
		store.setPinned(slideRef(40))
		await answerAll(host)
		expect(held(store)).toEqual([0, 1, 30])

		// The show goes to the pinned slide: the window holds it now.
		store.setWindow(30)
		store.setPinned(undefined)
		await answerAll(host)
		expect(held(store)).toEqual([29, 30, 31])

		store.setPinned(slideRef(10))
		await answerAll(host)
		expect(held(store)).toEqual([0, 29, 30, 31])
		store.setPinned(undefined)
		expect(held(store)).toEqual([29, 30, 31])
		store.dispose()
	})

	it("aborts a pinned slide's render nobody waits for any more, and never asks for one the deck lost", async () => {
		const { host, store } = open(undefined, 0)

		host.emit({ type: "opened", info: info(60) })
		await settle()
		await answerAll(host)
		store.setPinned(slideRef(50))
		await settle()
		store.setPinned(undefined)
		await settle()
		expect(host.aborted).toEqual([host.renders[1]?.call.promise])

		store.setPinned(slideRef(50))
		await answerAll(host)
		expect(held(store)).toEqual([0, 40])

		const asked = host.renders.length

		host.emit({ type: "changed", revision: 2, dirty: true, slides: [], info: { slides: info(20).slides } })
		await settle()
		expect(held(store)).toEqual([0])
		expect(host.renders).toHaveLength(asked)
		store.dispose()
	})

	it("keeps one thumbnail batch in flight, replacing it when the rail shows other slides", async () => {
		const { host, store } = open()

		host.emit({ type: "opened", info: info(100) })
		store.requestThumbnails([slideRef(10), slideRef(11)], 192)
		await settle()
		// The same slides again (the rail re-asks as thumbnails land): nothing new.
		store.requestThumbnails([slideRef(10), slideRef(11)], 192)
		await settle()
		store.requestThumbnails([slideRef(11), slideRef(12)], 192)
		await settle()
		store.requestThumbnails([slideRef(60), slideRef(61)], 192)
		await settle()

		expect(host.thumbs.map(entry => entry.refs)).toEqual([
			[slideRef(10), slideRef(11)],
			[slideRef(11), slideRef(12)],
			[slideRef(60), slideRef(61)]
		])
		expect(host.aborted).toHaveLength(2)
		expect(host.aborted[0]).toBe(host.thumbs[0]?.call.promise)
		expect(host.aborted[1]).toBe(host.thumbs[1]?.call.promise)

		// A thumbnail that landed is never asked for again; the rest of a slide shown again is.
		host.emit({
			type: "thumbs",
			items: [{ slide: slideRef(60), revision: 0, bitmap: { width: 192, height: 108, close: () => undefined } }]
		})
		store.requestThumbnails([slideRef(60), slideRef(11)], 192)
		await settle()

		expect(host.thumbs[3]?.refs).toEqual([slideRef(11)])
		store.dispose()
	})

	it("asks the rail's thumbnails in view first, then the overscan nearest first", () => {
		expect(thumbnailOrder({ first: 7, last: 16 }, { first: 10, last: 13 })).toEqual([10, 11, 12, 13, 14, 9, 15, 8, 16, 7])
		expect(thumbnailOrder({ first: 0, last: 5 }, { first: 0, last: 2 })).toEqual([0, 1, 2, 3, 4, 5])
	})

	it("revokes the deck's slide pictures when the worker fails, and keeps what was open", async () => {
		const { host, store } = open()

		host.emit({ type: "opened", info: info(3) })
		await settle()

		const session = store.getSnapshot().session

		released.length = 0
		host.emit({ type: "error", reason: "failed", message: "The presentation worker failed" })

		expect(released).toEqual([session])
		expect(store.getSnapshot()).toMatchObject({ status: "error", info: { slides: info(3).slides } })

		store.dispose()
		expect(released).toEqual([session])
	})
})
