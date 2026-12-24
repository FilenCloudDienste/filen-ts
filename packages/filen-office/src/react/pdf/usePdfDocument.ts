import { useEffect, useRef, useState } from "react"
import {
	classifyPdfError,
	openPdf,
	type PdfErrorKind,
	type PdfJs,
	type PdfOpenOptions,
	type PdfOpening,
	type PdfAssets,
	type PdfPasswordReason,
	type PdfSource,
	type PdfWorker
} from "../../dom/pdf/index"
import { markSameFile } from "./sameFile"
import type { PdfDomDocument } from "./types"

export type PdfDocumentState =
	| { readonly status: "loading" }
	// pdf.js waits for an answer through `password`.
	| { readonly status: "password"; readonly reason: PdfPasswordReason }
	| { readonly status: "ready"; readonly document: PdfDomDocument }
	| { readonly status: "error"; readonly kind: PdfErrorKind }

export type PdfDocumentOptions = Omit<PdfOpenOptions, "onPassword" | "onReadError" | "onFullyRead" | "onRangeReads"> & {
	// Bytes of a ranged source pdf.js may hold before the handle reports `resident`. Unset: never.
	readonly residentLimit?: number
}

export interface PdfDocumentHandle {
	readonly state: PdfDocumentState
	readonly password: (password: string) => void
	// Opens the same source again after an error.
	readonly retry: () => void
	// pdf.js has read every byte of a ranged source and holds the whole file (a search of every page, printing, its
	// read-everything fallback for a damaged file).
	readonly fullyRead: boolean
	// pdf.js holds more than `residentLimit` bytes of a ranged source and has had no read pending for a moment: a reopen
	// would drop what it read away from the view. A document a reopen made counts only what it read after its first
	// reads settled (what the view needed, which another reopen would read again).
	readonly resident: boolean
	// Opens the same source again in the background, answering a password with the one accepted before, and swaps
	// the new document in once it is ready: the old one keeps showing meanwhile, and its memory goes with it. One that
	// cannot be opened again changes nothing: the old document stays.
	readonly reopen: () => void
	// The password pdf.js accepted for the document shown, null when none was asked (memory only: an editor taking over
	// opens the file with it). The same function for the hook's life: an effect handing it on does not run again on
	// every render.
	readonly acceptedPassword: () => string | null
	// Closes the document now (another engine took over its view); `state` stays as it was, never used again.
	readonly release: () => void
}

const LOADING = { status: "loading" } as const

// One opening of the source and what it says so far. A reopen keeps the shown one behind the new opening, and puts it
// back when that one fails: its callbacks act on it wherever it is, and it shows only while it is the current one.
interface Held {
	readonly opening: PdfOpening<ReadableStream>
	readonly source: PdfSource
	readonly attempt: number
	// Hands `state`, `fullyRead` and `resident` to the view, if this is the current opening.
	readonly publish: () => void
	document: PdfDomDocument | null
	state: PdfDocumentState
	fullyRead: boolean
	resident: boolean
	idle: ReturnType<typeof setTimeout> | undefined
}

function close(held: Held | null): void {
	if (held === null) return

	clearTimeout(held.idle)
	void held.opening.destroy()
}

// How long pdf.js must have had no read pending before a document over its resident limit says so: the reads of a
// scroll or a render have settled.
export const RESIDENT_IDLE_MS = 1000

function sameSource(a: PdfSource, b: PdfSource): boolean {
	if (a === b) return true
	if (a.kind === "bytes") return b.kind === "bytes" && a.bytes === b.bytes
	if (b.kind === "bytes") return false

	return a.read === b.read && a.length === b.length && a.maxRead === b.maxRead && a.chunkSize === b.chunkSize
}

function sameAssets(a: PdfAssets | undefined, b: PdfAssets | undefined): boolean {
	if (a === b) return true
	if (a === undefined || b === undefined || a.kind !== b.kind) return false
	if (a.kind === "inline" && b.kind === "inline") return a.read === b.read
	if (a.kind === "urls" && b.kind === "urls") {
		return (
			a.cMapUrl === b.cMapUrl && a.standardFontDataUrl === b.standardFontDataUrl && a.wasmUrl === b.wasmUrl && a.iccUrl === b.iccUrl
		)
	}

	return true
}

function sameWorker(a: PdfWorker, b: PdfWorker): boolean {
	switch (a.kind) {
		case "inThread":
			return b.kind === "inThread"
		case "script":
			return b.kind === "script" && a.src === b.src
		case "shared":
			return b.kind === "shared" && a.worker === b.worker
	}
}

function sameOptions(a: PdfDocumentOptions, b: PdfDocumentOptions): boolean {
	return (
		a === b ||
		(sameWorker(a.worker, b.worker) &&
			sameAssets(a.assets, b.assets) &&
			a.maxImageSize === b.maxImageSize &&
			a.canvasMaxAreaInBytes === b.canvasMaxAreaInBytes &&
			a.residentLimit === b.residentLimit)
	)
}

// One loading task's life: the password loop on the same task (a second getDocument would get a detached
// buffer; the task already holds the file in its worker), and teardown on unmount or a new source. A source or
// options equal to the previous ones (the same bytes, the same reader) keep the document open, however the
// host built them.
export function usePdfDocument(pdfjs: PdfJs<ReadableStream>, source: PdfSource, options: PdfDocumentOptions): PdfDocumentHandle {
	const [attempt, setAttempt] = useState(0)
	// Bumped by reopen(): the same source, opened again.
	const [generation, setGeneration] = useState(0)
	const [opened, setOpened] = useState({ source, options })
	// Tagged with what it belongs to, so a new source shows as loading from its first render on. A reopen keeps the
	// entry until the new document replaces it.
	const [entry, setEntry] = useState<{
		readonly source: PdfSource
		readonly attempt: number
		readonly state: PdfDocumentState
		readonly fullyRead: boolean
		readonly resident: boolean
	} | null>(null)
	const currentRef = useRef<Held | null>(null)
	// The password last answered, and the one pdf.js accepted: a reopen answers with it (memory only, never kept
	// beyond this hook).
	const triedRef = useRef<string | null>(null)
	const acceptedRef = useRef<string | null>(null)
	const [acceptedPassword] = useState(() => () => acceptedRef.current)
	// Set by reopen() for the open effect's cleanup, which then keeps the shown document until the new one shows.
	const reopeningRef = useRef(false)
	const retiringRef = useRef<Held | null>(null)
	const current = opened.source
	const currentOptions = opened.options

	if (!sameSource(current, source) || !sameOptions(currentOptions, options)) setOpened({ source, options })

	const tagged = entry !== null && entry.source === current && entry.attempt === attempt ? entry : null
	const state = tagged?.state ?? LOADING
	const shown = state.status === "ready" ? state.document : null

	useEffect(() => {
		// A reopened document's bytes at its first settle: the view's working set, which a reopen reads again.
		let settled: number | null = null
		// The shown document's own source again (a new one may have come with the reopen). Only this flag, never the
		// document itself: the callbacks below live as long as this opening, and would hold every one before it.
		const reopening = retiringRef.current?.source === current && retiringRef.current.attempt === attempt
		const { residentLimit, ...openOptions } = currentOptions

		if (!reopening) {
			acceptedRef.current = null
			triedRef.current = null
		}

		// What a failed read or opening shows; a reopen that fails puts the document it was to replace back instead.
		const fail = (state: PdfDocumentState): void => {
			const retiring = retiringRef.current

			held.state = state

			if (reopening && currentRef.current === held && retiring !== null) {
				retiringRef.current = null
				currentRef.current = retiring
				close(held)
				retiring.publish()
			} else held.publish()
		}

		const opening = openPdf(pdfjs, current, {
			...openOptions,
			onPassword: reason => {
				const accepted = acceptedRef.current

				if (reopening && reason === "required" && accepted !== null && opening.password(accepted)) return

				fail({ status: "password", reason })
			},
			onReadError: () => {
				fail({ status: "error", kind: "transportFailed" })
			},
			onFullyRead: () => {
				held.fullyRead = true

				if (held.state.status === "ready") held.publish()
			},
			onRangeReads: (loaded, pending) => {
				clearTimeout(held.idle)

				if (residentLimit === undefined || held.resident || pending > 0) return

				held.idle = setTimeout(() => {
					if (reopening && settled === null) settled = loaded

					if (loaded - (settled ?? 0) <= residentLimit) return

					held.resident = true

					if (held.state.status === "ready") held.publish()
				}, RESIDENT_IDLE_MS)
			}
		})
		const held: Held = {
			opening,
			source: current,
			attempt,
			publish: () => {
				if (currentRef.current !== held) return

				setEntry({ source: current, attempt, state: held.state, fullyRead: held.fullyRead, resident: held.resident })
			},
			document: null,
			state: LOADING,
			fullyRead: false,
			resident: false,
			idle: undefined
		}

		currentRef.current = held
		opening.promise.then(
			document => {
				if (currentRef.current !== held) return

				const replaced = retiringRef.current?.document ?? null

				held.document = document
				held.state = { status: "ready", document }
				acceptedRef.current = triedRef.current ?? acceptedRef.current

				if (reopening && replaced !== null) markSameFile(replaced, document)

				held.publish()
			},
			(error: unknown) => {
				const failure = classifyPdfError(error)

				if (failure.type !== "aborted") {
					fail(
						failure.type === "password"
							? { status: "password", reason: failure.reason }
							: { status: "error", kind: failure.kind }
					)
				}
			}
		)

		return () => {
			// This run's opening, or the one put back in its place.
			const last = currentRef.current

			currentRef.current = null

			if (reopeningRef.current && last !== null && last.document !== null) retiringRef.current = last
			else close(last)

			reopeningRef.current = false
		}
	}, [pdfjs, current, currentOptions, attempt, generation])

	// The document a reopen replaced goes once another one shows (or none does).
	useEffect(() => {
		const retiring = retiringRef.current

		if (retiring !== null && retiring.document !== shown) {
			retiringRef.current = null
			close(retiring)
		}
	}, [shown])

	useEffect(
		() => () => {
			const retiring = retiringRef.current

			retiringRef.current = null
			close(retiring)
		},
		[]
	)

	return {
		state,
		fullyRead: tagged?.fullyRead ?? false,
		resident: tagged?.resident ?? false,
		password: password => {
			triedRef.current = password

			const held = currentRef.current

			if (held?.opening.password(password) === true) {
				held.state = LOADING
				held.publish()
			}
		},
		retry: () => {
			setAttempt(value => value + 1)
		},
		reopen: () => {
			if (state.status !== "ready" || retiringRef.current !== null || reopeningRef.current) return

			reopeningRef.current = true
			setGeneration(value => value + 1)
		},
		acceptedPassword,
		release: () => {
			const held = currentRef.current
			const retiring = retiringRef.current

			currentRef.current = null
			retiringRef.current = null
			close(held)
			close(retiring)
		}
	}
}
