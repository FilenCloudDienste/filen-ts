import type { JsSyncPairPreparation, SyncPairSurvey } from "@filen/sdk-rs"
import type { DesktopSyncEntries, DesktopSyncSurvey, DesktopSyncSurveyEntry, DesktopSyncSurveyList } from "@filen/shared/desktop"
import type { NativeSdk } from "./addon.ts"
import { clipPath, HostError, refusalCode } from "./errors.ts"

// A checked pair: its lists, and the token that adds it, which never leaves the host and is never logged.
export interface Preparation {
	handle: JsSyncPairPreparation
	token: string
}

export interface PreparationRegistry {
	put(preparation: Preparation): string
	// null once it was released.
	get(preparationId: string): Preparation | null
	release(preparationId: string): void
}

// The preparations main holds by id, until main releases them (the page is done with one, or gone): one a user looks at
// for long must still be there to start, so none expires.
export function createPreparationRegistry(): PreparationRegistry {
	const preparations = new Map<string, Preparation>()
	let nextId = 0

	return {
		put: preparation => {
			const preparationId = String(++nextId)

			preparations.set(preparationId, preparation)

			return preparationId
		},
		get: preparationId => preparations.get(preparationId) ?? null,
		release: preparationId => {
			const preparation = preparations.get(preparationId)

			if (preparation !== undefined) {
				preparations.delete(preparationId)
				preparation.handle.release()
			}
		}
	}
}

// The engine's sums stop at 2^64 - 1, past what the protocol carries.
export function boundedCount(value: bigint): number {
	return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value)
}

// The token of a check that was not refused; throws what refused it. A refusal the addon could not name leaves neither.
export function confirmable(sdk: NativeSdk, survey: SyncPairSurvey): string {
	if (survey.token === undefined) {
		throw new HostError({ code: refusalCode(survey.refusal) ?? "unknown" })
	}

	const check = survey.remoteRootCheck

	// The check swallows the server's answer; a session it no longer takes is a sign-out like on any call.
	if (check?.tag === "Unverified" && check.inner.kind === sdk.ErrorKind.Unauthenticated) {
		throw new HostError({ code: "unauthenticated" })
	}

	return survey.token
}

export function toSurvey(survey: SyncPairSurvey): DesktopSyncSurvey {
	return {
		complete: survey.complete,
		remoteUnverified: survey.remoteRootCheck?.tag === "Unverified",
		directories: boundedCount(survey.dirs),
		files: boundedCount(survey.files),
		bytes: boundedCount(survey.bytes),
		outsideDirectories: boundedCount(survey.outsideDirs),
		otherDeviceDirectories: boundedCount(survey.otherDeviceDirs),
		loops: boundedCount(survey.loops),
		unreadable: boundedCount(survey.unreadable),
		collisions: boundedCount(survey.collisions),
		invalidNames: boundedCount(survey.invalidNames),
		ignored: boundedCount(survey.ignored),
		ruleErrors: boundedCount(survey.ruleErrors)
	}
}

function entry(relPath: string, detail: string | null): DesktopSyncSurveyEntry {
	return { relPath: clipPath(relPath), detail: detail === null ? null : clipPath(detail) }
}

// One page of one of a preparation's lists.
export function preparationPage(
	handle: JsSyncPairPreparation,
	list: DesktopSyncSurveyList,
	offset: number,
	limit: number
): DesktopSyncEntries<DesktopSyncSurveyEntry> {
	const summary = toSurvey(handle.summary())
	const from = BigInt(offset)
	const size = BigInt(limit)

	switch (list) {
		case "outsideDirectories":
			return { total: summary[list], entries: handle.outsideDirs(from, size).map(dir => entry(dir.relPath, dir.target)) }
		case "loops":
			return { total: summary[list], entries: handle.loops(from, size).map(loop => entry(loop.relPath, loop.ancestor)) }
		case "unreadable":
			return { total: summary[list], entries: handle.unreadable(from, size).map(path => entry(path.relPath, path.error)) }
		case "collisions":
			return { total: summary[list], entries: handle.collisions(from, size).map(pair => entry(pair.refused, pair.taken)) }
		case "invalidNames":
			return {
				total: summary[list],
				entries: handle
					.invalidNames(from, size)
					.map(path => entry(path.relPath, path.reason.tag === "InvalidName" ? path.reason.inner.detail : null))
			}
	}
}
