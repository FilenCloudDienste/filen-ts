import type { DesktopSyncErrorCode, DesktopSyncLocalRootChoice, DesktopSyncMode, DesktopSyncNewPair } from "@filen/shared/desktop"
import { isDotFilenName } from "@filen/shared"
import type { SyncKey } from "@/lib/i18n"
import { ROOT_PROBLEM_KEY, ROOT_WARNING_KEY } from "@/features/sync/lib/syncErrors.logic"
import { pathBasename } from "@/features/sync/lib/syncStatus.logic"

// The steps before the check of the directory; once preparePair answered the dialog shows what it found instead.
export type AddPairStep = "local" | "remote" | "mode" | "name"

export const ADD_PAIR_STEPS: readonly AddPairStep[] = ["local", "remote", "mode", "name"]

const REPLACE_STEPS: readonly AddPairStep[] = ["remote"]

// Moving a pair to another cloud directory keeps its local directory, mode and name: only the remote step is left.
export function addPairSteps(replacing: boolean): readonly AddPairStep[] {
	return replacing ? REPLACE_STEPS : ADD_PAIR_STEPS
}

export type LocalChoice = Extract<DesktopSyncLocalRootChoice, { status: "ok" }>

export interface AddPairForm {
	local: LocalChoice | null
	remote: string | null
	mode: DesktopSyncMode
	name: string
}

export const INITIAL_ADD_PAIR_FORM: AddPairForm = { local: null, remote: null, mode: "twoWay", name: "" }

// What the local step shows for a choice: a refusal blocks it, warnings never do.
export type LocalChoiceOutcome =
	| { kind: "canceled" }
	| { kind: "refused"; path: string; key: SyncKey }
	| { kind: "ok"; choice: LocalChoice; warningKeys: SyncKey[] }

export function localChoiceOutcome(choice: DesktopSyncLocalRootChoice): LocalChoiceOutcome {
	switch (choice.status) {
		case "canceled":
			return { kind: "canceled" }
		case "refused":
			return { kind: "refused", path: choice.path, key: ROOT_PROBLEM_KEY[choice.problem] }
		case "ok":
			return { kind: "ok", choice, warningKeys: choice.warnings.map(warning => ROOT_WARNING_KEY[warning]) }
	}
}

// The remote pick: the directory open in the chooser. At the top level there is none until the user chooses the whole
// drive, the account's root (null until it is known).
export function remotePick(openUuid: string | null, accountRootUuid: string | undefined, wholeDrive: boolean): string | null {
	if (openUuid !== null && openUuid.length > 0) {
		return openUuid
	}

	return wholeDrive ? (accountRootUuid ?? null) : null
}

// Whether the pick is the whole drive, whose first sync lists all of it.
export function isWholeDrivePick(remote: string | null, accountRootUuid: string | undefined): boolean {
	return remote !== null && remote === accountRootUuid
}

export function defaultPairName(choice: LocalChoice): string {
	const name = choice.name.trim()

	return name.length > 0 ? name : pathBasename(choice.path)
}

export function canAdvance(step: AddPairStep, form: AddPairForm, replacing = false): boolean {
	switch (step) {
		case "local":
			return form.local !== null
		case "remote":
			return form.remote !== null && (replacing || form.local !== null)
		case "mode":
			return form.local !== null && form.remote !== null
		case "name":
			return form.local !== null && form.remote !== null && form.name.trim().length > 0
	}
}

export function nextStep(step: AddPairStep, steps: readonly AddPairStep[] = ADD_PAIR_STEPS): AddPairStep | null {
	return steps[steps.indexOf(step) + 1] ?? null
}

export function previousStep(step: AddPairStep, steps: readonly AddPairStep[] = ADD_PAIR_STEPS): AddPairStep | null {
	const index = steps.indexOf(step)

	return index > 0 ? (steps[index - 1] ?? null) : null
}

// The new pair as preparePair takes it; null until every step is filled in.
export function addPairRequest(form: AddPairForm): DesktopSyncNewPair | null {
	if (form.local === null || form.remote === null || form.name.trim().length === 0) {
		return null
	}

	return { localRootId: form.local.id, remoteRoot: form.remote, mode: form.mode, name: form.name.trim() }
}

const LOCAL_ERRORS: ReadonlySet<DesktopSyncErrorCode> = new Set([
	"rootExpired",
	"rootRefused",
	"localRootMissing",
	"localRootUnsupported",
	"localRootChanged",
	"localRootInUse",
	"localRootNested",
	"localRootContains"
])

const REMOTE_ERRORS: ReadonlySet<DesktopSyncErrorCode> = new Set([
	"remoteRootMissing",
	"remoteRootInUse",
	"remoteRootNested",
	"remoteRootContains"
])

// The step an error of the check or the start is fixed at: where another directory is chosen, or the last one, to try
// again.
export function errorStep(code: DesktopSyncErrorCode): AddPairStep {
	return LOCAL_ERRORS.has(code) ? "local" : REMOTE_ERRORS.has(code) ? "remote" : "name"
}

// A newly chosen local directory names the pair unless the user already typed a name of their own.
export function withLocalChoice(form: AddPairForm, choice: LocalChoice): AddPairForm {
	const previousDefault = form.local === null ? "" : defaultPairName(form.local)
	const keepName = form.name.trim().length > 0 && form.name !== previousDefault

	return { ...form, local: choice, name: keepName ? form.name : defaultPairName(choice) }
}

// The drive's own `.filen` directory at the top level: the app's data, never a sync root.
export function isHiddenRemoteRow(name: string, atDriveRoot: boolean): boolean {
	return atDriveRoot && isDotFilenName(name)
}
