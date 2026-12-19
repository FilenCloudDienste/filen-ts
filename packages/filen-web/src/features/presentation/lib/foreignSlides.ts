import type { Format, PresentationRefusal, SlideRef } from "@filen/office/core/presentation"
import type {
	ClipSlidesResult,
	PresentationClient,
	PresentationEvent,
	PresentationSessionApi,
	PresentationWorkerPool,
	SourceSpec
} from "@filen/office/dom/presentation"
import { officeChartText } from "@/features/office/lib/chartText"
import type { SlideTargetFormat } from "@/features/presentation/lib/presentationClipboard"
import { joinFreshPackage, readFreshPackage } from "@/features/presentation/lib/presentationConvert"

// Slides another deck gives this one (Reuse Slides, and slides copied from a deck of another format): a PresentationML
// deck takes slides as PresentationML parts and an ODP deck as ODP pages, so a deck of another format is opened
// again, view-only on a worker of its own, as its copy in the format of the deck taking them, and its slides are
// asked of that. The copy lives only as long as the slides are asked.

export type SlideSourceRefusal = PresentationRefusal | "password"

export interface SlideSourceDeck {
	readonly client: PresentationClient
	// Its slides in order (of the copy for a deck of another format).
	readonly slides: readonly SlideRef[]
	// Its slide size (EMU).
	readonly size: { readonly cx: number; readonly cy: number }
	close(): void
}

export type SlideSourceOpen =
	| { readonly ok: true; readonly deck: SlideSourceDeck }
	| { readonly ok: false; readonly refusal: SlideSourceRefusal }

// Read again after an await (a check before it does not hold after).
function ended(signal: AbortSignal): boolean {
	return signal.aborted
}

// Opens `source` view-only; its first answer (opened, a password asked, refused). Events after it go to `onEvent`.
function openOnce(
	pool: PresentationWorkerPool,
	source: SourceSpec,
	format: Format,
	fileName: string,
	onEvent: ((event: PresentationEvent) => void) | undefined
): { readonly answer: Promise<SlideSourceOpen>; close(): void } {
	let settle: ((value: SlideSourceOpen) => void) | undefined
	const answer = new Promise<SlideSourceOpen>(resolve => {
		settle = resolve
	})
	// The client, once the open returned it (its listener answers only after).
	const held: { client?: PresentationClient } = {}
	// The pool sends nothing after a close: an open still unanswered is answered here.
	const close = (): void => {
		const resolve = settle

		settle = undefined
		held.client?.close()
		resolve?.({ ok: false, refusal: "aborted" })
	}
	const listener = (event: PresentationEvent): void => {
		const resolve = settle

		if (resolve === undefined) {
			onEvent?.(event)

			return
		}

		if (event.type === "opened") {
			settle = undefined

			const opened = held.client

			if (opened === undefined) return

			resolve({
				ok: true,
				deck: { client: opened, slides: event.info.slides.map(slide => slide.ref), size: event.info.size, close }
			})
		} else if (event.type === "error") {
			settle = undefined
			close()
			resolve({
				ok: false,
				refusal: event.reason === "needsPassword" || event.reason === "wrongPassword" ? "password" : event.reason
			})
		}
	}

	const client = pool.open(source, { format, fileName, viewOnly: true, chartText: officeChartText() }, listener)

	held.client = client

	return { answer, close }
}

// The deck at `source` as a source of slides for a deck of `target` format: a deck of that format as it is, another
// format's as its copy in it.
export async function openSlideSource(
	pool: PresentationWorkerPool,
	source: SourceSpec,
	format: Format,
	fileName: string,
	signal: AbortSignal,
	onEvent?: (event: PresentationEvent) => void,
	target: SlideTargetFormat = "pptx"
): Promise<SlideSourceOpen> {
	const first = openOnce(pool, source, format, fileName, format === target ? onEvent : undefined)
	const end = (): void => {
		first.close()
	}

	signal.addEventListener("abort", end, { once: true })

	try {
		const opened = await first.answer

		if (!opened.ok || format === target || signal.aborted) {
			if (signal.aborted && opened.ok) opened.deck.close()

			return ended(signal) ? { ok: false, refusal: "aborted" } : opened
		}

		// The original is let go of once its copy is read: only the copy is open while the copy opens.
		let bytes: Uint8Array

		try {
			bytes = await copyBytes(opened.deck.client, target, signal)
		} finally {
			opened.deck.close()
		}

		return await openCopy(pool, bytes, fileName, target, signal, onEvent)
	} catch {
		return { ok: false, refusal: signal.aborted ? "aborted" : "unsupported" }
	} finally {
		signal.removeEventListener("abort", end)
	}
}

// The session's copy in `format` as one buffer; its chunks are let go of once joined.
async function copyBytes(session: PresentationSessionApi, format: SlideTargetFormat, signal: AbortSignal): Promise<Uint8Array> {
	const fresh = await readFreshPackage(session, format, signal)

	return joinFreshPackage({ chunks: [...fresh.chunks], size: fresh.size })
}

// A session's deck (its unsaved changes in) opened again as its copy in `format`.
async function asCopy(
	pool: PresentationWorkerPool,
	session: PresentationSessionApi,
	fileName: string,
	format: SlideTargetFormat,
	signal: AbortSignal
): Promise<SlideSourceOpen> {
	return await openCopy(pool, await copyBytes(session, format, signal), fileName, format, signal, undefined)
}

// A copy's bytes opened view-only.
async function openCopy(
	pool: PresentationWorkerPool,
	bytes: Uint8Array,
	fileName: string,
	format: SlideTargetFormat,
	signal: AbortSignal,
	onEvent: ((event: PresentationEvent) => void) | undefined
): Promise<SlideSourceOpen> {
	if (signal.aborted) return { ok: false, refusal: "aborted" }

	const copy = openOnce(pool, { kind: "bytes", bytes }, format, fileName, onEvent)
	const end = (): void => {
		copy.close()
	}

	signal.addEventListener("abort", end, { once: true })

	try {
		const opened = await copy.answer

		// A protected deck's copy is sealed under its password, which the page does not hold.
		return ended(signal) ? { ok: false, refusal: "aborted" } : opened
	} finally {
		signal.removeEventListener("abort", end)
	}
}

// The slides at `indices` of a deck opened as a source of slides; with `designs`, their masters too (Keep Source
// Formatting, PresentationML only).
export async function sourceSlides(deck: SlideSourceDeck, indices: readonly number[], designs = false): Promise<ClipSlidesResult> {
	const refs = indices.flatMap(index => {
		const ref = deck.slides[index]

		return ref === undefined ? [] : [ref]
	})

	if (refs.length === 0 || refs.length !== indices.length) return { ok: false, refusal: "notFound" }

	try {
		return designs ? await deck.client.clipSlides(refs, true) : await deck.client.clipSlides(refs)
	} catch {
		return { ok: false, refusal: "notFound" }
	}
}

// A copy of a deck being made for its slides: pastes made while it is made share it, and it is closed when the last of
// them has its slides.
interface Conversion {
	readonly opened: Promise<SlideSourceOpen>
	readonly lifetime: AbortController
	users: number
}

// By deck, by the format of its copy.
const conversions = new WeakMap<PresentationSessionApi, Map<SlideTargetFormat, Conversion>>()

// Slides of an open deck (`refs`, in `order` as the deck has them now) as a paste into a deck of `format`, another than
// theirs, takes them: through its copy in that format (its masters too with `designs`).
export async function convertedSlides(
	pool: PresentationWorkerPool,
	session: PresentationSessionApi,
	order: readonly SlideRef[],
	refs: readonly SlideRef[],
	format: SlideTargetFormat,
	designs = false
): Promise<ClipSlidesResult> {
	const indices = refs.map(ref => order.indexOf(ref))

	// Slides cut from it are no longer in its copy.
	if (indices.length === 0 || indices.includes(-1)) return { ok: false, refusal: "notFound" }

	let byFormat = conversions.get(session)

	if (byFormat === undefined) {
		byFormat = new Map()
		conversions.set(session, byFormat)
	}

	const made = byFormat
	let conversion = made.get(format)

	if (conversion === undefined) {
		const lifetime = new AbortController()

		conversion = {
			opened: asCopy(pool, session, `slides.${format}`, format, lifetime.signal).catch((): SlideSourceOpen => ({
				ok: false,
				refusal: "notFound"
			})),
			lifetime,
			users: 0
		}
		made.set(format, conversion)
	}

	const shared = conversion
	let opened: SlideSourceOpen | undefined

	shared.users++

	try {
		opened = await shared.opened

		if (!opened.ok) return { ok: false, refusal: opened.refusal === "password" ? "unsupported" : opened.refusal }

		return await sourceSlides(opened.deck, indices, designs)
	} finally {
		shared.users--

		if (shared.users === 0) {
			if (made.get(format) === shared) made.delete(format)
			if (made.size === 0 && conversions.get(session) === made) conversions.delete(session)
			if (opened?.ok === true) opened.deck.close()
		}
	}
}

// Stops making the copies of `session`'s deck (the deck closed); pastes waiting for them are refused.
export function endConversions(session: PresentationSessionApi): void {
	const made = conversions.get(session)

	if (made === undefined) return

	conversions.delete(session)

	for (const conversion of made.values()) conversion.lifetime.abort()
}
