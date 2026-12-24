import { type } from "arktype"
import { MACRO_REFUSAL_KINDS, type MacroFinding } from "@filen/office/core/macros/lang/bytecode"
import { MACRO_MAX_FINDING_TEXT, MACRO_MAX_FINDINGS, type MacroModuleInput } from "@filen/office/core/macros/lang/resolve"
import { MACRO_INSPECTION_KILL_MS, MACRO_PROJECT_LIMITS } from "@filen/office/core/macros/limits"
import type { MacroLanguage, MacroModule } from "@filen/office/core/macros/types"
import MacroFindingsWorker from "@/workers/macroFindings.worker.ts?worker"
import { recoverIfNewerBuild } from "@/lib/appUpdate"
import { log } from "@/lib/log"
import { registerPreviewDisposer } from "@/lib/workers/previewDisposers"

// The refused constructs a project's code names, found without running it (the consent dialog lists them before
// macros are enabled). Each lookup gets its own throwaway same-origin worker (workers/macroFindings.worker.ts) that
// parses and compiles the source and never executes it; it is terminated after its one reply, after
// MACRO_INSPECTION_KILL_MS whatever it is doing, on abort and at sign-out. The reply is validated (undeclared keys
// rejected); a lookup that fails, times out or answers with something malformed resolves null, never an empty list:
// "nothing blocked" must never stand for "not checked".

export interface MacroFindingsRequest {
	readonly language: MacroLanguage
	readonly modules: readonly MacroModuleInput[]
}

export type MacroFindingsReply =
	| { readonly ok: true; readonly findings: readonly MacroFinding[] }
	| { readonly ok: false; readonly error: string }

// A worker error message is logged, never shown; this bounds what a log line holds.
const MAX_ERROR_CHARS = 1000

const LocationSchema = type({
	"+": "reject",
	module: type.number.divisibleBy(1).atLeast(0).lessThan(MACRO_PROJECT_LIMITS.modules),
	line: "number.integer >= 0"
})

const FindingSchema = type({
	"+": "reject",
	kind: type.enumerated(...MACRO_REFUSAL_KINDS),
	name: type.string.atMostLength(MACRO_MAX_FINDING_TEXT),
	module: type.string.atMostLength(MACRO_PROJECT_LIMITS.projectBytes),
	line: "number.integer >= 0",
	col: "number.integer >= 0",
	count: "number.integer >= 1",
	"locations?": LocationSchema.array().atMostLength(MACRO_PROJECT_LIMITS.modules)
})

const ReplySchema = type({ "+": "reject", ok: "true", findings: FindingSchema.array().atMostLength(MACRO_MAX_FINDINGS) }).or({
	"+": "reject",
	ok: "false",
	error: type.string
})

// The validated findings of a worker reply, or null when it is not a valid one.
export function parseMacroFindingsReply(data: unknown): readonly MacroFinding[] | null {
	const reply = ReplySchema(data)

	if (reply instanceof type.errors) {
		log.warn("macros", "findings reply rejected", reply.summary)

		return null
	}

	if (!reply.ok) {
		log.warn("macros", "finding the refused code failed", reply.error.slice(0, MAX_ERROR_CHARS))

		return null
	}

	return Object.freeze(reply.findings.map(finding => Object.freeze({ ...finding })))
}

// A project's modules as the compiler and the sandbox take them: fresh objects with the declared fields only, in the
// project's order (a finding's locations are indexes into it).
export function macroModuleInputs(modules: readonly MacroModule[]): MacroModuleInput[] {
	return modules.map(module => ({
		name: module.name,
		kind: module.kind,
		source: module.source,
		attributes: module.attributes.map(attribute => ({ name: attribute.name, value: attribute.value, member: attribute.member })),
		...(module.library === undefined ? {} : { library: module.library })
	}))
}

export interface FindMacroRefusalsOptions {
	readonly signal?: AbortSignal
	// Tests start a fake worker.
	readonly createWorker?: () => Worker
}

function abortError(reason: string): DOMException {
	return new DOMException(reason, "AbortError")
}

// The refused constructs `modules` name. Resolves with the validated findings, or null when the worker timed out,
// broke or answered with something malformed; rejects with an AbortError only when `signal` aborts or the session
// signs out.
export function findMacroRefusals(
	request: MacroFindingsRequest,
	options: FindMacroRefusalsOptions = {}
): Promise<readonly MacroFinding[] | null> {
	const { signal } = options

	if (signal?.aborted === true) {
		return Promise.reject(abortError("Finding the refused code was aborted"))
	}

	return new Promise<readonly MacroFinding[] | null>((resolve, reject) => {
		const worker = options.createWorker?.() ?? new MacroFindingsWorker({ name: "macro-findings" })
		let settled = false

		const finish = (outcome: { readonly value: readonly MacroFinding[] | null } | { readonly error: Error }): void => {
			if (settled) {
				return
			}

			settled = true
			clearTimeout(timer)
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

		const onMessage = (event: MessageEvent<unknown>): void => {
			finish({ value: parseMacroFindingsReply(event.data) })
		}

		const onError = (event: Event): void => {
			// A deploy that changed this worker removes its old file (appUpdate.ts).
			recoverIfNewerBuild()
			log.warn(
				"macros",
				"findings worker error",
				"message" in event && typeof event.message === "string" ? event.message.slice(0, MAX_ERROR_CHARS) : ""
			)
			finish({ value: null })
		}

		const onMessageError = (): void => {
			log.warn("macros", "findings reply could not be read")
			finish({ value: null })
		}

		const onAbort = (): void => {
			finish({ error: abortError("Finding the refused code was aborted") })
		}

		const timer = setTimeout(() => {
			log.warn("macros", `finding the refused code stopped after ${String(MACRO_INSPECTION_KILL_MS)} ms`)
			finish({ value: null })
		}, MACRO_INSPECTION_KILL_MS)

		const unregister = registerPreviewDisposer("macro-findings", () => {
			finish({ error: abortError("Finding the refused code was released at sign-out") })
		})

		worker.addEventListener("message", onMessage)
		worker.addEventListener("error", onError)
		worker.addEventListener("messageerror", onMessageError)
		signal?.addEventListener("abort", onAbort, { once: true })

		try {
			worker.postMessage({ language: request.language, modules: request.modules } satisfies MacroFindingsRequest)
		} catch (error) {
			log.warn("macros", "finding the refused code could not start", error)
			finish({ value: null })
		}
	})
}
