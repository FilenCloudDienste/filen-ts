import type { Slicing } from "../../core/slicing"
import { isRtf, type RtfPreservedKind, type RtfReadResult } from "../../core/rtf/reader"
import { RtfWriteRefusal } from "../../core/rtf/write/out"
import { RtfAborted, openRtfSource, proveRtf, writeRtf, type RtfTurns } from "../../core/rtf/write/writer"
import type { DocxGateReason } from "../../core/docx/package"
import { hasMacros } from "../../core/macros/types"
import { odtGate } from "../../core/odt/open"
import { copyable } from "../../core/odt/write/package"
import { openOdtSource } from "../../core/odt/write/source"
import { OdtWriteRefusal, proveOdt, writeOdt } from "../../core/odt/write/writer"
import type { DocxEngineServices } from "./engine"
import { inThreadDocxHost, macrotaskYield } from "./host"
import { heldSource, type DocxAbortSignal } from "./protection"
import type { DocxOpenOptions } from "./protocol"
import {
	DocxRtfRefusal,
	type DocxPasswordCheck,
	type DocxRtf,
	type DocxRtfEdits,
	type DocxRtfLock,
	type DocxRtfSaved,
	type RtfLockedBlock
} from "./rtf"
import { checkOdfPassword, unlockOdfPackage, type OdfSealing } from "../../core/odf/crypto"
import { odfPasswordState } from "../../core/odf/encryption"
import { BytePieces, OpcPackage, bytesSource, memorySink, writeZip } from "../../core/opc/index"
import { nativeDeflate } from "../../core/docx/write/zip"
import { convertOdtEditToDocx, type TextConversion } from "../../core/convert/text/index"
import { TextConversionError } from "../../core/convert/text/report"
import { odtTranslationToDocx, rtfLossy } from "../../core/convert/text/toDocx"
import { answerOf } from "./convert"

// The RTF and OpenDocument text documents held where the engine runs: each one's source, read once into its
// translation (the reader keeps every block's source range), proved on request and written back on each save in its
// own format. A document's requests run in turn, in slices: closing it ends the one running (RtfAborted) and those
// still queued.

// A document format the server reads and writes losslessly.
export type DocxSourceFormat = "rtf" | "odt"

// A held document as its format's reader and writer see it.
interface SourceDocument {
	// The translation's package.
	readonly docx: Uint8Array
	// What the file shows that the package leaves out (a drawing object, an undrawn shape, a picture no reader takes...), counted.
	readonly untranslated: number
	// What makes the document view-only that the package does not say (a signed ODT: odtGate).
	readonly gate: readonly DocxGateReason[]
	// The plain package an ODT's macros are read from (a password-encrypted one decrypted), when it holds Basic or
	// script libraries; undefined for any other document.
	readonly macroPackage?: Uint8Array
	prove(turns: RtfTurns): Promise<readonly RtfLockedBlock[]>
	// The file as edited; `bytes` is the source itself for an untouched one.
	write(edits: DocxRtfEdits, turns: RtfTurns): Promise<DocxRtfSaved>
	// The document as edited converted to .docx: its package with the edits, never through its own writer.
	convertEdited?(edits: DocxRtfEdits, turns: RtfTurns): Promise<TextConversion>
	readonly bytes: Uint8Array
	// Opened with its password: whether the whole package was authenticated as one.
	readonly integrity?: "verified" | "unchecked"
	// Opened with its password: whether another password opens the file.
	readonly checkPassword?: (password: string, signal: { readonly aborted: boolean }) => Promise<DocxPasswordCheck>
}

// A password-encrypted file that did not open.
interface SourceLock {
	readonly lock: DocxRtfLock
}

// An error the span's writing of an RTF save threw, the whole file written in its place: logged where the worker has a
// console (the package's lib names none: read through Reflect).
function logFallback(error: unknown): void {
	const console = Reflect.get(globalThis, "console") as { warn?: (...data: unknown[]) => void } | undefined

	console?.warn?.("RTF span save fell back to the whole document", error)
}

// The translation package with the docx writer's parts in it: replaced where the package has them, added otherwise.
async function editedPackage(docx: Uint8Array, edits: DocxRtfEdits): Promise<Uint8Array> {
	const pkg = await OpcPackage.open(bytesSource(docx))
	const changes = edits.parts.map(([name, bytes]) => ({ name, bytes: BytePieces.of([bytes]) }))
	const plan = await pkg.plan({
		replace: changes.filter(change => pkg.has(change.name)),
		add: changes.filter(change => !pkg.has(change.name)),
		remove: edits.removed.filter(name => pkg.has(name))
	})
	const sink = memorySink()
	const deflate = nativeDeflate()

	await writeZip(plan, pkg.zip, sink, deflate === undefined ? {} : { deflate })

	return sink.bytes()
}

// What an RTF file shows that its pages, as the package draws them, leave out: shapes and objects drawn nowhere
// (RtfReadResult.undrawn), drawing objects, pictures in formats no reader takes, groups nested too deep, and text in
// code pages the platform cannot decode. Not counted: what the package draws another way (a shape's picture or preset
// geometry, a text box's text as paragraphs, WordArt, an equation as Office Math, an object's result, a form field's
// result), state words the text is shown under, and what no page shows (unknown destinations, bytes past the end,
// groups left open).
const UNDRAWN: ReadonlySet<RtfPreservedKind> = new Set<RtfPreservedKind>(["drawingObject", "picture", "tooDeep"])

function undrawn(read: RtfReadResult): number {
	let count = read.undrawn + read.unsupportedCodepages.length + (read.truncatedBinary ? 1 : 0)

	for (const preserved of read.preserved) if (UNDRAWN.has(preserved.kind)) count++

	return count
}

// An ODF text document, through its password when it is encrypted: the package it holds opened and written as any
// other, each written file sealed again with the password (an untouched one is the file itself).
async function openOdt(bytes: Uint8Array, turns: RtfTurns, password: string | undefined): Promise<SourceDocument | SourceLock | undefined> {
	let opened = await openOdtSource(bytes, turns)
	let sealing: OdfSealing | undefined
	let integrity: "verified" | "unchecked" | undefined

	if (!opened.ok && opened.reason === "encrypted") {
		// An encryption no password opens here (OpenPGP keys, the zip's own, an unknown cipher) asks for none.
		if ((await odfPasswordState(bytesSource(bytes))) !== "password") return { lock: "unsupported" }
		if (password === undefined) return { lock: "needsPassword" }

		const unlocked = await unlockOdfPackage(bytesSource(bytes), password, { signal: turns.signal })

		if (!unlocked.ok) return unlocked.reason === "aborted" ? undefined : { lock: unlocked.reason }

		opened = await openOdtSource(unlocked.bytes, turns)

		if (!opened.ok) return { lock: "damaged" }

		sealing = unlocked.sealing
		integrity = unlocked.integrity
	}

	if (!opened.ok) return undefined
	// Left to the viewer, which reads no encrypted file: one its password opened is held all the same.
	if (sealing === undefined && !(await copyable(opened.source.archive))) return undefined

	const source = opened.source
	const deflate = nativeDeflate()

	return {
		docx: source.docx,
		// The engine lays out the same translation an ODT file is shown and exported as.
		untranslated: 0,
		// Opened view-only and saved only as a new file: an edit saved in place would leave its signatures invalid.
		gate: odtGate(source.translation.facts),
		...(hasMacros(source.translation.facts.macroFacts) ? { macroPackage: source.bytes } : {}),
		bytes,
		...(integrity === undefined ? {} : { integrity }),
		...(sealing === undefined
			? {}
			: {
					checkPassword: async (candidate: string, signal: { readonly aborted: boolean }): Promise<DocxPasswordCheck> => {
						const checked = await checkOdfPassword(bytesSource(bytes), candidate, { signal })

						return checked.ok
							? "accepted"
							: checked.reason === "wrongPassword"
								? "wrong"
								: checked.reason === "aborted"
									? "aborted"
									: "failed"
					}
				}),
		prove: async proofTurns => (await proveOdt(source, proofTurns)).locked,
		write: async (edits, writeTurns) => {
			const written = await writeOdt(source, { parts: new Map(edits.parts), removed: edits.removed }, { turns: writeTurns })
			const sealed =
				written.bytes === source.bytes
					? bytes
					: sealing === undefined
						? written.bytes
						: await sealing.seal(written.bytes, deflate === undefined ? {} : { deflate })

			return {
				bytes: sealed,
				...(written.notices === undefined || written.notices.length === 0 ? {} : { notices: written.notices })
			}
		},
		convertEdited: async (edits, convertTurns) => convertOdtEditToDocx(await editedPackage(source.docx, edits), { turns: convertTurns })
	}
}

async function openSource(
	format: DocxSourceFormat,
	bytes: Uint8Array,
	turns: RtfTurns,
	password: string | undefined
): Promise<SourceDocument | SourceLock | undefined> {
	if (format === "rtf") {
		if (!isRtf(bytes)) return undefined

		const source = await openRtfSource(bytes, turns)

		return source === undefined
			? undefined
			: {
					docx: source.read.docx,
					untranslated: undrawn(source.read),
					gate: [],
					bytes: source.bytes,
					prove: async proofTurns => (await proveRtf(source, proofTurns)).locked.map(({ part, offset }) => ({ part, offset })),
					write: async (edits, writeTurns) => ({
						bytes: (
							await writeRtf(
								source,
								{ parts: new Map(edits.parts), removed: edits.removed },
								{
									turns: writeTurns,
									// The span's writing failed where it should have refused: the save is the whole document's.
									onFallback: logFallback
								}
							)
						).bytes
					}),
					convertEdited: async (edits, convertTurns) => {
						try {
							const converted = await odtTranslationToDocx(await editedPackage(source.read.docx, edits), {
								turns: convertTurns
							})
							const lossy = rtfLossy(source.read)

							for (const { kind, count } of converted.lossy.report("rtf", "docx").features) lossy.add(kind, count)

							return { ok: true, bytes: converted.bytes, lossy: lossy.report("rtf", "docx") }
						} catch (error) {
							if (error instanceof TextConversionError) return { ok: false, refusal: error.refusal }

							throw error
						}
					}
				}
	}

	return openOdt(bytes, turns, password)
}

export type DocxRtfOpened =
	| {
			readonly ok: true
			readonly size: number
			readonly untranslated: number
			readonly gate: readonly DocxGateReason[]
			readonly integrity?: "verified" | "unchecked"
			// The document holds Basic or script libraries (an ODT): macroPackage reads them.
			readonly macros?: true
	  }
	| { readonly ok: false; readonly notRtf: boolean; readonly lock?: DocxRtfLock }

export type DocxRtfWritten =
	| ({ readonly ok: true } & DocxRtfSaved)
	| { readonly ok: false; readonly reason: string; readonly message: string }

export interface DocxRtfServer {
	// `password`: an encrypted OpenDocument file's.
	open(id: number, bytes: Uint8Array, format?: DocxSourceFormat, password?: string): Promise<DocxRtfOpened>
	// The translation of an open document, for an engine session opened on it.
	package(id: number): Uint8Array | undefined
	// What makes an open document view-only that its translation does not say, for an engine session opened on it.
	gate(id: number): readonly DocxGateReason[] | undefined
	take(id: number): Uint8Array
	// A copy of the plain package an open document's macros are read from; throws for one without macros.
	macroPackage(id: number): Uint8Array
	// Whether `password` opens a document a password opened ("failed" for one that was not); `call` names the
	// request for abort(), `signal` ends it too (in-thread callers).
	checkPassword(id: number, call: number, password: string, signal?: { readonly aborted: boolean }): Promise<DocxPasswordCheck>
	prove(id: number): Promise<readonly RtfLockedBlock[]>
	write(id: number, edits: DocxRtfEdits): Promise<DocxRtfWritten>
	// The document as edited converted to .docx; `call` names the request for abort().
	convertEdited(id: number, call: number, edits: DocxRtfEdits): Promise<TextConversion>
	// Ends a convertEdited request at its next slice.
	abort(id: number, call: number): void
	// Drops a held document; false when `id` is not one.
	close(id: number): boolean
}

interface Held {
	source: SourceDocument | undefined
	queue: Promise<unknown>
	readonly turns: RtfTurns
	closed: boolean
}

// One macrotask turn for every server of the realm (a channel each would stay open).
let realmSlicing: Slicing | undefined

// `slicing`: how proofs and writes give the thread back (default a macrotask turn every 12 ms).
export function docxRtfServer(slicing?: Slicing): DocxRtfServer {
	const held = new Map<number, Held>()
	// convertEdited and checkPassword requests by "<document>:<call>", aborted by the page.
	const requests = new Map<string, { aborted: boolean }>()
	const slices = slicing ?? (realmSlicing ??= { pause: macrotaskYield(), sliceMs: 12, now: () => Date.now() })
	const holding = (): Held => {
		const document: Held = {
			source: undefined,
			queue: Promise.resolve(),
			turns: {
				signal: {
					get aborted() {
						return document.closed
					}
				},
				slicing: slices
			},
			closed: false
		}

		return document
	}
	// Runs `task` after the document's earlier requests.
	const inTurn = <T>(id: number, task: (document: Held) => Promise<T>): Promise<T> => {
		const document = held.get(id)

		if (document === undefined) return Promise.reject(new Error("The document is not open"))

		const run = document.queue.then(() => (document.closed ? Promise.reject(new RtfAborted()) : task(document)))

		document.queue = run.catch(() => undefined)

		return run
	}
	const sourceOf = (document: Held): SourceDocument => {
		if (document.source === undefined) throw new Error("The document did not open")

		return document.source
	}

	return {
		async open(id, bytes, format = "rtf", password) {
			if (format === "rtf" && !isRtf(bytes)) return { ok: false, notRtf: true }

			const opening = holding()

			held.set(id, opening)

			let source: SourceDocument | SourceLock | undefined

			try {
				source = await openSource(format, bytes, opening.turns, password)
			} catch (error) {
				if (!(error instanceof RtfAborted)) throw error
			}

			// Closed while reading (the read ended at its next slice): nothing is kept.
			if (opening.closed || source === undefined || "lock" in source) {
				if (held.get(id) === opening) held.delete(id)

				return {
					ok: false,
					notRtf: !opening.closed,
					...(!opening.closed && source !== undefined && "lock" in source ? { lock: source.lock } : {})
				}
			}

			const document = opening

			document.source = source

			return {
				ok: true,
				size: source.docx.length,
				untranslated: source.untranslated,
				gate: source.gate,
				...(source.integrity === undefined ? {} : { integrity: source.integrity }),
				...(source.macroPackage === undefined ? {} : { macros: true as const })
			}
		},
		package(id) {
			return held.get(id)?.source?.docx
		},
		gate(id) {
			return held.get(id)?.source?.gate
		},
		take(id) {
			const document = held.get(id)

			if (document === undefined) throw new Error("The document is not open")

			// The reader's package is already deflated; the copy crosses to the page, the held one stays.
			return sourceOf(document).docx.slice()
		},
		macroPackage(id) {
			const document = held.get(id)

			if (document === undefined) throw new Error("The document is not open")

			const plain = sourceOf(document).macroPackage

			if (plain === undefined) throw new Error("The document holds no macros")

			return plain.slice()
		},
		async checkPassword(id, call, password, signal) {
			const document = held.get(id)
			const check = document?.source?.checkPassword

			if (document === undefined || check === undefined) return "failed"

			const key = `${String(id)}:${String(call)}`
			const request = { aborted: false }

			requests.set(key, request)

			try {
				// Read-only on the file held: not queued behind the document's writes.
				return await check(password, {
					get aborted() {
						return document.closed || request.aborted || signal?.aborted === true
					}
				})
			} finally {
				requests.delete(key)
			}
		},
		prove(id) {
			return inTurn(id, async document => sourceOf(document).prove(document.turns))
		},
		write(id, edits) {
			return inTurn(id, async document => {
				const source = sourceOf(document)

				try {
					const written = await source.write(edits, document.turns)

					// An untouched file is the source itself: a copy goes, the source stays.
					return { ...written, ok: true, bytes: written.bytes === source.bytes ? written.bytes.slice() : written.bytes }
				} catch (error) {
					if (error instanceof RtfWriteRefusal || error instanceof OdtWriteRefusal)
						return { ok: false, reason: error.reason, message: error.message }

					throw error
				}
			})
		},
		convertEdited(id, call, edits) {
			const request = { aborted: false }

			requests.set(`${String(id)}:${String(call)}`, request)

			return inTurn(id, async (document): Promise<TextConversion> => {
				const source = sourceOf(document)

				if (source.convertEdited === undefined)
					return { ok: false, refusal: { reason: "unsupported", message: "This document does not convert as edited" } }

				if (request.aborted) return { ok: false, refusal: { reason: "aborted", message: "aborted" } }

				return source.convertEdited(edits, {
					signal: {
						get aborted() {
							return document.closed || request.aborted
						}
					},
					slicing: document.turns.slicing
				})
			}).finally(() => requests.delete(`${String(id)}:${String(call)}`))
		},
		abort(id, call) {
			const request = requests.get(`${String(id)}:${String(call)}`)

			if (request !== undefined) request.aborted = true
		},
		close(id) {
			const document = held.get(id)

			if (document === undefined) return false

			document.closed = true

			return held.delete(id)
		}
	}
}

// The same on the calling thread (tests, a host without workers).
export function inThreadDocxRtf(services: (options: DocxOpenOptions) => DocxEngineServices, format: DocxSourceFormat = "rtf"): DocxRtf {
	return {
		async open(bytes, options = {}) {
			if (options.signal?.aborted === true) return { kind: "aborted" }

			const server = docxRtfServer()
			const opened = await server.open(0, bytes.slice(), format, options.password)

			if (!opened.ok)
				return opened.notRtf ? { kind: "notRtf", ...(opened.lock === undefined ? {} : { lock: opened.lock }) } : { kind: "aborted" }

			const engines = inThreadDocxHost(services, opened.gate)

			return {
				kind: "opened",
				document: {
					host: (_source, listener, openOptions) =>
						engines(bytesSource(server.package(0) ?? new Uint8Array(0)), listener, openOptions),
					bytes: heldSource(opened.size),
					untranslated: opened.untranslated,
					gate: opened.gate,
					...(opened.integrity === undefined
						? {}
						: {
								integrity: opened.integrity,
								checkPassword: async (
									password: string,
									checkOptions: { readonly signal?: DocxAbortSignal } = {}
								): Promise<DocxPasswordCheck> =>
									checkOptions.signal?.aborted === true
										? "aborted"
										: server.checkPassword(0, 0, password, checkOptions.signal)
							}),
					take: () => Promise.resolve(server.take(0)),
					macros: opened.macros === true,
					macroPackage: () => Promise.resolve(server.macroPackage(0)),
					prove: () => server.prove(0),
					async write(edits) {
						const written = await server.write(0, edits)

						if (!written.ok) throw new DocxRtfRefusal(written.reason, written.message)

						return written
					},
					async convertEdited(edits, convertOptions = {}) {
						if (convertOptions.signal?.aborted === true) return { kind: "aborted" }

						return answerOf(await server.convertEdited(0, 0, edits))
					},
					release: () => {
						server.close(0)
					}
				}
			}
		}
	}
}
