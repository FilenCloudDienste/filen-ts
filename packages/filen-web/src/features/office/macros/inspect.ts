import { type } from "arktype"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import { MACRO_INSPECTION_KILL_MS, MACRO_INSPECTION_TOTAL_MS, MACRO_PROJECT_LIMITS } from "@filen/office/core/macros/limits"
import { BASIC_EVENT_LIMIT } from "@filen/office/core/macros/basic/odf"
import { XLM_LIMITS } from "@filen/office/core/macros/xlm"
import { DEFAULT_ZIP_LIMITS } from "@filen/office/core/opc"
import MacroInspectWorker from "@/workers/macroInspect.worker.ts?worker"
import { recoverIfNewerBuild } from "@/lib/appUpdate"
import { log } from "@/lib/log"
import { registerPreviewDisposer } from "@/lib/workers/previewDisposers"

// The page side of macro inspection. Every inspection gets its own throwaway
// same-origin worker (workers/macroInspect.worker.ts) that parses the project and verifies its signatures and never
// executes code. The worker is terminated after its one reply, after MACRO_INSPECTION_KILL_MS whatever it is doing,
// on abort and at sign-out, so a parser stuck on hostile bytes holds neither the CPU nor the document's bytes. For a
// document read through a range port, the time the worker waits for its reads (downloads) does not count towards that
// limit; MACRO_INSPECTION_TOTAL_MS bounds them.
//
// The reply is validated with arktype before anything reads it (undeclared keys rejected at every level). An inspection
// that times out, fails or answers with something malformed reports the project as unreadable, never as "no macros":
// a file whose inspection broke must not hide that it has them.

// What the worker posts, once.
export type MacroInspectReply = { readonly ok: true; readonly inspection: MacroInspection } | { readonly ok: false; readonly error: string }

// What the worker posts before its reply, around every read of a range input.
export interface MacroInspectNotice {
	readonly read: "start" | "end"
}

// The fixed reasons of an inspection that produced no result. They are ours, never document data.
export const MACRO_INSPECT_FAILURES = Object.freeze({
	timeout: "The macro inspection took too long and was stopped",
	failed: "The macro inspection failed",
	invalid: "The macro inspection returned an invalid result"
})

// A worker error message is logged, never shown; this bounds what a log line holds.
const MAX_ERROR_CHARS = 1000

// Every list and string is capped at what the producer can emit under its own limits, so a reply past them is
// malformed and fails closed. No string can be longer than the project bytes it was read from.
const Text = type.string.atMostLength(MACRO_PROJECT_LIMITS.projectBytes)
const OptionalText = Text.or("undefined")
const Source = type.string.atMostLength(MACRO_PROJECT_LIMITS.sourcePerModule)
// One blob per signature stream of a CFB project (four names) or per relationship format of an OOXML one.
const MAX_SIGNATURES = 4
const OptionalNumber = type("number | undefined")
const Container = type("'ooxml' | 'doc' | 'xls' | 'ppt' | 'odf'")
const SignatureState = type("'unsigned' | 'valid' | 'weak' | 'certificateProblem' | 'invalid' | 'unverifiable' | 'notVerified'")
const SignatureFormat = type("'legacy' | 'agile' | 'v3' | 'odf'")

const Xlm = type({
	"+": "reject",
	sheets: type({
		"+": "reject",
		name: Text,
		formulas: type({ "+": "reject", ref: Text, formula: type.string.atMostLength(XLM_LIMITS.formulaChars) })
			.array()
			.atMostLength(XLM_LIMITS.formulas)
	})
		.array()
		.atMostLength(XLM_LIMITS.sheets),
	autoNames: Text.array().atMostLength(XLM_LIMITS.autoNames)
})

const XlmRead = type({ "+": "reject", kind: "'none'" })
	.or({ "+": "reject", kind: "'found'", xlm: Xlm })
	.or({ "+": "reject", kind: "'unreadable'", reason: Text })

const Module = type({
	"+": "reject",
	name: Text,
	kind: "'standard' | 'document' | 'class' | 'form'",
	library: OptionalText,
	source: Source.or("undefined"),
	// Each attribute is a line of the module's source.
	attributes: type({ "+": "reject", name: Text, value: Text, member: OptionalText })
		.array()
		.atMostLength(MACRO_PROJECT_LIMITS.sourcePerModule),
	hidden: "boolean",
	readOnly: "boolean",
	stomped: "boolean"
})

const ProjectBase = {
	container: Container,
	language: "'vba' | 'basic'",
	xlm: Xlm.or("undefined"),
	// ODF entry paths: at most one per zip entry.
	scripts: Text.array().atMostLength(DEFAULT_ZIP_LIMITS.maxEntries),
	// Like scripts, every zip entry under Dialogs/ (index files included), so bounded only by the entry count.
	dialogs: Text.array().atMostLength(DEFAULT_ZIP_LIMITS.maxEntries)
} as const

const Project = type({
	"+": "reject",
	...ProjectBase,
	readable: "true",
	name: Text,
	codepage: OptionalNumber,
	lockedForViewing: "boolean",
	modules: Module.array().atMostLength(MACRO_PROJECT_LIMITS.modules),
	refusedLibraries: type({ "+": "reject", name: Text, reason: "'linked' | 'passwordProtected'" })
		.array()
		.atMostLength(MACRO_PROJECT_LIMITS.modules),
	// Each reference is a record of the dir stream.
	projectReferences: Text.array().atMostLength(MACRO_PROJECT_LIMITS.dirRecords),
	events: type({
		"+": "reject",
		event: Text,
		library: Text,
		module: Text,
		procedure: Text,
		location: Text,
		trigger: "boolean"
	})
		.array()
		.atMostLength(BASIC_EVENT_LIMIT)
}).or({ "+": "reject", ...ProjectBase, readable: "false", reason: Text })

const Signature = type({
	"+": "reject",
	state: SignatureState,
	signatures: type({
		"+": "reject",
		format: SignatureFormat,
		state: SignatureState,
		subjectName: OptionalText,
		issuerName: OptionalText,
		notBefore: OptionalNumber,
		notAfter: OptionalNumber,
		digestAlgorithm: OptionalText,
		signatureAlgorithm: OptionalText
	})
		.array()
		.atMostLength(MAX_SIGNATURES)
})

export const MacroInspectionSchema = type({ "+": "reject", kind: "'none'", xlm: XlmRead })
	.or({ "+": "reject", kind: "'unreadable'", container: Container.or("undefined"), reason: Text, xlm: XlmRead })
	.or({
		"+": "reject",
		kind: "'project'",
		project: Project,
		// Consent binds to it: exactly a lower-case SHA-256 hex digest.
		projectDigest: /^[0-9a-f]{64}$/,
		signature: Signature,
		stomped: "boolean",
		xlm: XlmRead
	})

const NoticeSchema = type({ "+": "reject", read: "'start' | 'end'" })
const ReplySchema = type({ "+": "reject", ok: "true", inspection: "unknown" }).or({ "+": "reject", ok: "false", error: Text })

// The validated value is assignable to the core type: a schema that drifts from it fails the typecheck here.
function asInspection(value: typeof MacroInspectionSchema.infer): MacroInspection {
	return value
}

function unreadable(reason: string): MacroInspection {
	return { kind: "unreadable", container: undefined, reason, xlm: { kind: "none" } }
}

// The checked inspection of a worker reply, or the unreadable result its failure stands for.
export function parseMacroInspectReply(data: unknown): MacroInspection {
	const reply = ReplySchema(data)

	if (reply instanceof type.errors) {
		log.warn("macros", "inspection reply rejected", reply.summary)

		return unreadable(MACRO_INSPECT_FAILURES.invalid)
	}

	if (!reply.ok) {
		log.warn("macros", "inspection failed", reply.error.slice(0, MAX_ERROR_CHARS))

		return unreadable(MACRO_INSPECT_FAILURES.failed)
	}

	const inspection = MacroInspectionSchema(reply.inspection)

	if (inspection instanceof type.errors) {
		log.warn("macros", "inspection result rejected", inspection.summary)

		return unreadable(MACRO_INSPECT_FAILURES.invalid)
	}

	return asInspection(inspection)
}

// A document the inspection reads through a range port (sdkApi.openRangePort's other end) instead of as bytes: only
// the parts that locate and hold the project are fetched, so a large document is never held whole. The port is
// handed to the worker.
export interface MacroInspectRange {
	readonly kind: "range"
	readonly port: MessagePort
	readonly size: number
}

export type MacroInspectInput = Uint8Array<ArrayBuffer> | MacroInspectRange

export interface InspectMacrosOptions {
	readonly signal?: AbortSignal
	// Hand the bytes' whole buffer to the worker instead of copying it; the caller's views of it are detached then.
	readonly transfer?: boolean
	// Tests start a fake worker.
	readonly createWorker?: () => Worker
}

function abortError(reason: string): DOMException {
	return new DOMException(reason, "AbortError")
}

// Inspects a document's macros from its bytes, or through a range port, in a throwaway worker. Resolves with the
// validated inspection, or an unreadable one when the worker timed out, broke or answered with something malformed;
// rejects with an AbortError only when `signal` aborts or the session signs out.
export function inspectMacrosInWorker(input: MacroInspectInput, options: InspectMacrosOptions = {}): Promise<MacroInspection> {
	const { signal } = options

	if (signal?.aborted === true) {
		return Promise.reject(abortError("The macro inspection was aborted"))
	}

	return new Promise<MacroInspection>((resolve, reject) => {
		const worker = options.createWorker?.() ?? new MacroInspectWorker({ name: "macro-inspect" })
		const ranged = !(input instanceof Uint8Array)
		let settled = false
		let pendingReads = 0
		// What is left of the kill budget at `resumedAt`, the last time the worker had no read pending.
		let budget = MACRO_INSPECTION_KILL_MS
		let resumedAt = performance.now()

		// Ends the inspection once: the worker is terminated whatever the outcome, and every hook is released.
		const finish = (outcome: { readonly value: MacroInspection } | { readonly error: Error }): void => {
			if (settled) {
				return
			}

			settled = true
			clearTimeout(killTimer)
			clearTimeout(totalTimer)
			unregister()
			signal?.removeEventListener("abort", onAbort)
			worker.removeEventListener("message", onMessage)
			worker.removeEventListener("error", onError)
			worker.removeEventListener("messageerror", onMessageError)
			worker.terminate()

			if ("value" in outcome) {
				resolve(outcome.value)
			} else {
				reject(outcome.error)
			}
		}

		// The budget carries over from read to read, so no number of reads gives a parser more time.
		const onNotice = ({ read }: MacroInspectNotice): void => {
			if (read === "start") {
				if (pendingReads++ === 0) {
					clearTimeout(killTimer)
					budget -= performance.now() - resumedAt
				}
			} else if (pendingReads > 0 && --pendingReads === 0) {
				resumedAt = performance.now()
				killTimer = setTimeout(onTimeout, budget, MACRO_INSPECTION_KILL_MS)
			}
		}

		const onMessage = (event: MessageEvent<unknown>): void => {
			if (settled) {
				return
			}

			if (ranged && NoticeSchema.allows(event.data)) {
				onNotice(event.data)

				return
			}

			finish({ value: parseMacroInspectReply(event.data) })
		}

		const onError = (event: Event): void => {
			// A deploy that changed this worker removes its old file (appUpdate.ts).
			recoverIfNewerBuild()
			log.warn(
				"macros",
				"inspection worker error",
				"message" in event && typeof event.message === "string" ? event.message.slice(0, MAX_ERROR_CHARS) : ""
			)
			finish({ value: unreadable(MACRO_INSPECT_FAILURES.failed) })
		}

		const onMessageError = (): void => {
			log.warn("macros", "inspection reply could not be read")
			finish({ value: unreadable(MACRO_INSPECT_FAILURES.invalid) })
		}

		const onAbort = (): void => {
			finish({ error: abortError("The macro inspection was aborted") })
		}

		const onTimeout = (limit: number): void => {
			log.warn("macros", `inspection stopped at its limit of ${String(limit)} ms`)
			finish({ value: unreadable(MACRO_INSPECT_FAILURES.timeout) })
		}

		let killTimer = setTimeout(onTimeout, budget, MACRO_INSPECTION_KILL_MS)
		const totalTimer = ranged ? setTimeout(onTimeout, MACRO_INSPECTION_TOTAL_MS, MACRO_INSPECTION_TOTAL_MS) : undefined

		const unregister = registerPreviewDisposer("macro-inspect", () => {
			finish({ error: abortError("The macro inspection was released at sign-out") })
		})

		worker.addEventListener("message", onMessage)
		worker.addEventListener("error", onError)
		worker.addEventListener("messageerror", onMessageError)
		signal?.addEventListener("abort", onAbort, { once: true })

		try {
			if (ranged) {
				worker.postMessage({ kind: "range", port: input.port, size: input.size }, [input.port])
			} else if (options.transfer === true) {
				worker.postMessage(input, [input.buffer])
			} else {
				worker.postMessage(input)
			}
		} catch (error) {
			log.warn("macros", "inspection could not start", error)
			finish({ value: unreadable(MACRO_INSPECT_FAILURES.failed) })
		}
	})
}
