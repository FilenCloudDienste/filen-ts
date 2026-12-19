/// <reference lib="webworker" />
import { compileMacroDialectProject } from "@filen/office/core/macros/lang/dialects"
import { MACRO_MAX_FINDINGS } from "@filen/office/core/macros/lang/resolve"
import type { MacroFindingsReply, MacroFindingsRequest } from "@/features/office/macros/findings"

// The macro findings worker: one throwaway worker per project. It parses and compiles the project's source to list the
// refused constructs it names (Declare, Shell, CreateObject of a class outside the allow-list ...) for the consent
// dialog, and never runs any of it: no VM is made here. The page terminates it after its one reply, and after
// MACRO_INSPECTION_KILL_MS whatever it is doing (features/office/macros/findings.ts). Only the first message is
// served.

let served = false

self.addEventListener("message", (event: MessageEvent<MacroFindingsRequest>) => {
	if (served) {
		return
	}

	served = true

	try {
		const { language, modules } = event.data
		// No host globals: findings are named by the refused globals' own tables, whatever the object model.
		const program = compileMacroDialectProject(modules, { language, globals: new Set() })

		self.postMessage({ ok: true, findings: program.findings.slice(0, MACRO_MAX_FINDINGS) } satisfies MacroFindingsReply)
	} catch (error) {
		self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies MacroFindingsReply)
	}
})
