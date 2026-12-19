import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { slideRef, type ImportedSlide } from "@filen/office/core/presentation"
import type {
	BitmapLike,
	PresentationClient,
	PresentationEvent,
	PresentationSessionApi,
	PresentationWorkerPool,
	SourceSpec
} from "@filen/office/dom/presentation"
import {
	convertedSlides,
	endConversions,
	openSlideSource,
	sourceSlides,
	type SlideSourceDeck
} from "@/features/presentation/lib/foreignSlides"
import { SlideThumbs } from "@/features/presentation/lib/reuseThumbs"

// Slides another deck gives this one: asked of a deck opened as a source of slides by index, and of an open deck of
// another format through its copy in the format of the deck taking them; the decks opened for it are closed once their
// slides are taken.

const fresh = vi.hoisted(() => ({ read: vi.fn() }))

vi.mock("@/features/presentation/lib/presentationConvert", () => ({
	readFreshPackage: fresh.read,
	joinFreshPackage: () => new Uint8Array(0)
}))

vi.mock("@/features/office/lib/chartText", () => ({ officeChartText: () => undefined }))

const IMPORTED: ImportedSlide = { parts: [], layout: { type: "obj" } }
const SOURCE: SourceSpec = { kind: "bytes", bytes: new Uint8Array(0) }

function deckOf(slides: number[]) {
	const clipSlides = vi.fn(() => Promise.resolve({ ok: true as const, slides: [IMPORTED] }))
	const deck: SlideSourceDeck = {
		client: { clipSlides } as unknown as PresentationClient,
		slides: slides.map(slideRef),
		size: { cx: 4, cy: 3 },
		close: vi.fn()
	}

	return { deck, clipSlides }
}

type Listener = (event: PresentationEvent) => void

interface FakeClient {
	readonly close: ReturnType<typeof vi.fn>
	readonly clipSlides: ReturnType<typeof vi.fn>
	listener: Listener
}

// A pool whose n-th open answers with the n-th script (run after the open returned, as a worker answers).
function poolOf(...scripts: ((listener: Listener) => void)[]) {
	const clients: FakeClient[] = []
	const open = vi.fn((_source: SourceSpec, _options: unknown, listener: Listener) => {
		const client: FakeClient = {
			close: vi.fn(),
			clipSlides: vi.fn(() => Promise.resolve({ ok: true as const, slides: [IMPORTED] })),
			listener
		}
		const script = scripts[clients.length]

		clients.push(client)
		queueMicrotask(() => script?.(listener))

		return client as unknown as PresentationClient
	})

	return { pool: { open } as unknown as PresentationWorkerPool, open, clients }
}

function opened(refs: number[]): (listener: Listener) => void {
	return listener => {
		listener({
			type: "opened",
			info: { slides: refs.map(ref => ({ ref: slideRef(ref), hidden: false })), size: { cx: 4, cy: 3 } }
		} as unknown as PresentationEvent)
	}
}

const thumbsEvent = { type: "thumbs", items: [] } as unknown as PresentationEvent

beforeEach(() => {
	fresh.read.mockReset()
	fresh.read.mockResolvedValue({ chunks: [], size: 0 })
})

afterEach(() => {
	vi.clearAllMocks()
})

describe("slides of another deck", () => {
	it("asks a source deck for the slides at the chosen indices", async () => {
		const { deck, clipSlides } = deckOf([7, 8, 9])

		expect(await sourceSlides(deck, [0, 2])).toEqual({ ok: true, slides: [IMPORTED] })
		expect(clipSlides).toHaveBeenCalledWith([slideRef(7), slideRef(9)])
		expect(await sourceSlides(deck, [5])).toEqual({ ok: false, refusal: "notFound" })
		expect(await sourceSlides(deck, [])).toEqual({ ok: false, refusal: "notFound" })
	})

	it("opens a PresentationML deck as it is, with its size, forwarding its later events", async () => {
		const { pool, clients } = poolOf(opened([1, 2]))
		const onEvent = vi.fn()
		const result = await openSlideSource(pool, SOURCE, "pptx", "a.pptx", new AbortController().signal, onEvent)

		expect(result.ok).toBe(true)

		if (!result.ok) return

		expect(result.deck.slides).toEqual([slideRef(1), slideRef(2)])
		expect(result.deck.size).toEqual({ cx: 4, cy: 3 })

		clients[0]?.listener(thumbsEvent)
		expect(onEvent).toHaveBeenCalledWith(thumbsEvent)

		result.deck.close()
		expect(clients[0]?.close).toHaveBeenCalledTimes(1)
	})

	it("refuses a protected deck as one needing its password, and closes it", async () => {
		const { pool, clients } = poolOf(listener => {
			listener({ type: "error", reason: "needsPassword" } as unknown as PresentationEvent)
		})

		expect(await openSlideSource(pool, SOURCE, "pptx", "a.pptx", new AbortController().signal)).toEqual({
			ok: false,
			refusal: "password"
		})
		expect(clients[0]?.close).toHaveBeenCalled()
	})

	it("closes the deck being opened when the open is given up", async () => {
		const { pool, clients } = poolOf()
		const lifetime = new AbortController()
		const result = openSlideSource(pool, SOURCE, "pptx", "a.pptx", lifetime.signal)

		lifetime.abort()
		expect(clients[0]?.close).toHaveBeenCalled()

		// A closed client tells its listener nothing more: the open is answered without it.
		expect(await result).toEqual({ ok: false, refusal: "aborted" })
	})

	it("gives up the copy being opened of another format's deck, closing it", async () => {
		const lifetime = new AbortController()
		const { pool, clients } = poolOf(opened([1]), () => {
			lifetime.abort()
		})
		const result = await openSlideSource(pool, SOURCE, "odp", "a.odp", lifetime.signal)

		expect(result).toEqual({ ok: false, refusal: "aborted" })
		expect(clients[1]?.close).toHaveBeenCalled()
	})

	it("closes another format's deck once its copy is read, before the copy opens", async () => {
		const closedWhenCopyOpened: number[] = []
		const { pool, clients } = poolOf(opened([1]), listener => {
			closedWhenCopyOpened.push(clients[0]?.close.mock.calls.length ?? -1)
			opened([5])(listener)
		})

		fresh.read.mockImplementation(() => {
			expect(clients[0]?.close).not.toHaveBeenCalled()

			return Promise.resolve({ chunks: [], size: 0 })
		})

		expect((await openSlideSource(pool, SOURCE, "odp", "a.odp", new AbortController().signal)).ok).toBe(true)
		expect(closedWhenCopyOpened).toEqual([1])
	})

	it("takes another format's slides from its PresentationML copy, closing the original", async () => {
		const { pool, open, clients } = poolOf(opened([1]), opened([5, 6]))
		const onEvent = vi.fn()
		const result = await openSlideSource(pool, SOURCE, "odp", "a.odp", new AbortController().signal, onEvent)

		expect(open).toHaveBeenCalledTimes(2)
		expect(open.mock.calls[1]?.[1]).toMatchObject({ format: "pptx", viewOnly: true })
		expect(result.ok && result.deck.slides).toEqual([slideRef(5), slideRef(6)])
		expect(clients[0]?.close).toHaveBeenCalledTimes(1)
		expect(clients[1]?.close).not.toHaveBeenCalled()

		// Only the copy's events reach the dialog.
		clients[0]?.listener(thumbsEvent)
		expect(onEvent).not.toHaveBeenCalled()
		clients[1]?.listener(thumbsEvent)
		expect(onEvent).toHaveBeenCalledTimes(1)
	})

	it("opens an ODP deck as it is for an ODP deck, and a PresentationML deck as its OpenDocument copy", async () => {
		const same = poolOf(opened([1]))

		expect((await openSlideSource(same.pool, SOURCE, "odp", "a.odp", new AbortController().signal, undefined, "odp")).ok).toBe(true)
		expect(same.open).toHaveBeenCalledTimes(1)
		expect(fresh.read).not.toHaveBeenCalled()

		const other = poolOf(opened([1]), opened([5]))

		expect((await openSlideSource(other.pool, SOURCE, "pptx", "a.pptx", new AbortController().signal, undefined, "odp")).ok).toBe(true)
		expect(fresh.read.mock.calls[0]?.[1]).toBe("odp")
		expect(other.open.mock.calls[1]?.[1]).toMatchObject({ format: "odp", viewOnly: true })
		expect(other.clients[0]?.close).toHaveBeenCalled()
	})

	it("keeps a copy for each format a paste asks for", async () => {
		const { pool, open } = poolOf(opened([1]), opened([1]))
		const session = {} as PresentationSessionApi
		const order = [slideRef(1)]

		await Promise.all([convertedSlides(pool, session, order, order, "pptx"), convertedSlides(pool, session, order, order, "odp")])

		expect(open).toHaveBeenCalledTimes(2)
		expect(fresh.read.mock.calls.map(call => call[1] as unknown)).toEqual(["pptx", "odp"])
	})

	it("tells what is gone when slides are no longer in the deck, before converting anything", async () => {
		const { pool, open } = poolOf()

		expect(await convertedSlides(pool, {} as PresentationSessionApi, [slideRef(1), slideRef(2)], [slideRef(3)], "pptx")).toEqual({
			ok: false,
			refusal: "notFound"
		})
		expect(fresh.read).not.toHaveBeenCalled()
		expect(open).not.toHaveBeenCalled()
	})

	it("shares one copy among pastes made while it is made, and closes it after the last", async () => {
		const { pool, open, clients } = poolOf(opened([1, 2]), opened([1, 2]))
		const session = {} as PresentationSessionApi
		const order = [slideRef(1), slideRef(2)]
		const [a, b] = await Promise.all([
			convertedSlides(pool, session, order, [slideRef(1)], "pptx"),
			convertedSlides(pool, session, order, [slideRef(2)], "pptx")
		])

		expect(a).toEqual({ ok: true, slides: [IMPORTED] })
		expect(b).toEqual({ ok: true, slides: [IMPORTED] })
		expect(open).toHaveBeenCalledTimes(1)
		expect(fresh.read).toHaveBeenCalledTimes(1)
		expect(clients[0]?.close).toHaveBeenCalledTimes(1)

		// A later paste makes a new copy (of the deck as it is then).
		await convertedSlides(pool, session, order, [slideRef(1)], "pptx")
		expect(open).toHaveBeenCalledTimes(2)
		expect(clients[1]?.close).toHaveBeenCalledTimes(1)
	})

	it("refuses a protected deck's slides as not pasteable", async () => {
		const { pool } = poolOf(listener => {
			listener({ type: "error", reason: "wrongPassword" } as unknown as PresentationEvent)
		})

		expect(await convertedSlides(pool, {} as PresentationSessionApi, [slideRef(1)], [slideRef(1)], "pptx")).toEqual({
			ok: false,
			refusal: "unsupported"
		})
	})

	it("stops making the copy when its deck closes", async () => {
		let release: (value: unknown) => void = () => undefined

		fresh.read.mockReturnValue(
			new Promise(resolve => {
				release = resolve
			})
		)

		const { pool, open } = poolOf(opened([1]))
		const session = {} as PresentationSessionApi
		const result = convertedSlides(pool, session, [slideRef(1)], [slideRef(1)], "pptx")

		endConversions(session)
		release({ chunks: [], size: 0 })

		expect(await result).toEqual({ ok: false, refusal: "aborted" })
		expect(fresh.read.mock.calls[0]?.[2]).toHaveProperty("aborted", true)
		expect(open).not.toHaveBeenCalled()
	})

	it("refuses pastes waiting on a copy whose deck closes while the copy opens", async () => {
		const { pool, open, clients } = poolOf()
		const session = {} as PresentationSessionApi
		const result = convertedSlides(pool, session, [slideRef(1)], [slideRef(1)], "pptx")

		await vi.waitFor(() => {
			expect(open).toHaveBeenCalledTimes(1)
		})
		endConversions(session)

		expect(await result).toEqual({ ok: false, refusal: "aborted" })
		expect(clients[0]?.close).toHaveBeenCalled()
	})
})

describe("thumbnails of slides to reuse", () => {
	function bitmap(): BitmapLike & { readonly closed: ReturnType<typeof vi.fn> } {
		const closed = vi.fn()

		return { width: 1, height: 1, close: closed, closed }
	}

	it("asks for the slides that came near together, each once", async () => {
		const request = vi.fn(() => Promise.resolve())
		const thumbs = new SlideThumbs(request)

		thumbs.want(slideRef(1))
		thumbs.want(slideRef(2))
		thumbs.want(slideRef(1))
		await Promise.resolve()

		expect(request).toHaveBeenCalledTimes(1)
		expect(request).toHaveBeenCalledWith([slideRef(1), slideRef(2)])

		thumbs.want(slideRef(2))
		await Promise.resolve()
		expect(request).toHaveBeenCalledTimes(1)
	})

	it("asks again for a slide whose request failed", async () => {
		const request = vi.fn(() => Promise.reject(new Error("closed")))
		const thumbs = new SlideThumbs(request)

		thumbs.want(slideRef(1))
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()

		thumbs.want(slideRef(1))
		await Promise.resolve()

		expect(request).toHaveBeenCalledTimes(2)
	})

	it("tells only the slide's own tile, closes what a thumbnail replaces, and closes all with the dialog", () => {
		const thumbs = new SlideThumbs(vi.fn())
		const one = vi.fn()
		const two = vi.fn()

		thumbs.subscribe(slideRef(1), one)
		thumbs.subscribe(slideRef(2), two)

		const first = bitmap()
		const second = bitmap()

		thumbs.put(slideRef(1), first)
		thumbs.put(slideRef(1), second)

		expect(one).toHaveBeenCalledTimes(2)
		expect(two).not.toHaveBeenCalled()
		expect(first.closed).toHaveBeenCalled()
		expect(thumbs.get(slideRef(1))).toBe(second)

		thumbs.close()
		expect(second.closed).toHaveBeenCalled()

		const late = bitmap()

		thumbs.put(slideRef(2), late)
		expect(late.closed).toHaveBeenCalled()
		expect(thumbs.get(slideRef(2))).toBeUndefined()
	})
})
