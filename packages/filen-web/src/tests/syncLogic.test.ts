import { describe, expect, it } from "vitest"
import {
	type DesktopSyncActivity,
	type DesktopSyncOverview,
	type DesktopSyncPair,
	type DesktopSyncPlanSummary,
	SYNC_FINDING_KEY,
	SYNC_NOTICE_KEY
} from "@filen/shared/desktop"
import { sync } from "@/locales/en/sync"
import { hostBanner } from "@/features/desktop/lib/hostBanner.logic"
import { ACTIVITY_KIND_KEY, ACTIVITY_KIND_TONE, ACTIVITY_LIMIT, mergeActivity } from "@/features/sync/lib/activity.logic"
import { ROOT_PROBLEM_KEY, ROOT_WARNING_KEY, SYNC_ERROR_KEY, UNSYNCABLE_REASON_KEY } from "@/features/sync/lib/syncErrors.logic"
import {
	ACTION_KIND_KEY,
	aggregateSyncState,
	issueTotal,
	bulkResolutions,
	canRestoreHeld,
	conflictDetailKey,
	conflictResolvedToast,
	CONFLICTS_BULK,
	conflictsResolvedTone,
	HALT_KEY,
	HELD_REASON_KEY,
	DELETION_DECISION_KEY,
	HOLD_KEY,
	INFO_NOTICE_KEY,
	isRootRuleFile,
	isLargePlan,
	MODE_DESCRIPTION_KEY,
	MODE_DIRECTION,
	MODE_KEY,
	MODE_SHORT_KEY,
	modeBlocked,
	modeChangeNeedsBacklog,
	MODES,
	pairNeedsAttention,
	pathBasename,
	pathParent,
	pauseBlocked,
	PHASE_KEY,
	PLAN_LIST_KEY,
	planListsWithEntries,
	REFUSAL_KEY,
	SCAN_GAP_KEY,
	syncNowBlocked
} from "@/features/sync/lib/syncStatus.logic"
import { pairIdFromPath } from "@/features/sync/lib/route"

const CATALOG: Record<string, string> = sync

function expectAllKeysExist(map: Record<string, string>, members: readonly string[]): void {
	expect(Object.keys(map).sort()).toEqual([...members].sort())

	for (const [member, key] of Object.entries(map)) {
		expect(CATALOG[key], `${member} → ${key}`).toBeTypeOf("string")
	}
}

const PAIR: DesktopSyncPair = {
	id: "1",
	name: "Documents",
	localRoot: "/Users/a/Documents",
	remoteRoot: "uuid-1",
	mode: "twoWay",
	paused: false,
	phase: "idle",
	progress: null,
	transfers: [],
	lastSyncedAt: null,
	retrying: false,
	retryId: 0,
	retryOutcome: null,
	problemsRevision: null,
	lastError: null,
	issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
	degraded: { local: null, remote: null },
	review: null,
	notices: [],
	stage: null,
	halted: null,
	refused: null,
	rootProblem: null,
	holds: [],
	info: []
}

const SUMMARY: DesktopSyncPlanSummary = {
	actions: 3,
	uploadBytes: 10,
	downloadBytes: 0,
	heldDeletions: 0,
	heldReason: null,
	conflicts: 1,
	unsyncable: 0,
	skippedSymlinks: 0,
	ignored: 2,
	refused: null
}

function overview(pairs: DesktopSyncPair[], host: DesktopSyncOverview["host"] = { state: "running" }): DesktopSyncOverview {
	return { host, pairs, importNote: null }
}

describe("sync copy", () => {
	it("maps every activity kind to a key", () => {
		expectAllKeysExist(ACTIVITY_KIND_KEY, [
			"uploaded",
			"downloaded",
			"createdRemoteDirectory",
			"createdLocalDirectory",
			"trashedRemote",
			"deletedLocal",
			"movedRemote",
			"movedLocal",
			"binned",
			"failed",
			"conflict",
			"deletionsHeld",
			"passFailed",
			"passCompleted"
		])
		expect(Object.keys(ACTIVITY_KIND_TONE).sort()).toEqual(Object.keys(ACTIVITY_KIND_KEY).sort())
	})

	it("maps every error code to a key", () => {
		expectAllKeysExist(SYNC_ERROR_KEY, [
			"hostUnavailable",
			"timeout",
			"unauthenticated",
			"pairNotFound",
			"planExpired",
			"rootExpired",
			"rootRefused",
			"localRootMissing",
			"binMissing",
			"localRootUnsupported",
			"localRootChanged",
			"remoteRootMissing",
			"localRootInUse",
			"localRootNested",
			"localRootContains",
			"remoteRootInUse",
			"remoteRootNested",
			"remoteRootContains",
			"modeConflict",
			"invalidIgnore",
			"resolutionRefused",
			"preparationExpired",
			"canceled",
			"unknown"
		])
	})

	it("maps every root problem and warning to a key", () => {
		expectAllKeysExist(ROOT_PROBLEM_KEY, [
			"notDirectory",
			"notWritable",
			"filesystemRoot",
			"homeDirectory",
			"appData",
			"temporary",
			"insidePair",
			"containsPair",
			"insideMount",
			"containsMount",
			"fileProviderRoot"
		])
		expectAllKeysExist(ROOT_WARNING_KEY, ["iCloud", "cloudStorage", "oneDrive"])
	})

	// Both modes make the destination match the source: what exists or changed only there does not survive a pass.
	it.each([
		["localToRemote", "only in the cloud"],
		["remoteToLocal", "only on this device"]
	] as const)("the %s description warns that destination-only changes are lost", (mode, where) => {
		const description = sync[MODE_DESCRIPTION_KEY[mode] as keyof typeof sync]

		expect(description).toContain(where)
		expect(description).toMatch(/deleted or overwritten/)
	})

	it("maps every phase, mode, notice, finding, held reason, refusal, list, action and unsyncable reason", () => {
		expectAllKeysExist(PHASE_KEY, [
			"idle",
			"syncing",
			"paused",
			"preparing",
			"review",
			"waitingForRoot",
			"unsupported",
			"error",
			"waitingForCloud",
			"indexing",
			"offline",
			"remoteRootDeleted"
		])
		expectAllKeysExist(MODE_KEY, [...MODES])
		expectAllKeysExist(MODE_DESCRIPTION_KEY, [...MODES])
		expectAllKeysExist(MODE_SHORT_KEY, [...MODES])
		expectAllKeysExist(SYNC_NOTICE_KEY, [
			"refusedLocalRoot",
			"refusedRemoteMissing",
			"refusedLocalOverlap",
			"refusedRemoteOverlap",
			"refusedWholeDrive",
			"refusedModeConflict"
		])
		expectAllKeysExist(HOLD_KEY, ["ruleFileUnwritable", "ruleFileUndecodable", "driveRoot", "cloudListingSlow"])
		expectAllKeysExist(INFO_NOTICE_KEY, ["localTrashNowOn"])
		expectAllKeysExist(HALT_KEY, ["localStorageFull", "remoteStorageFull", "offline", "certificateUnverified", "remoteRootDeleted"])
		expectAllKeysExist(SCAN_GAP_KEY, ["unreadable", "changedDuringScan", "nonUtf8Name"])
		expectAllKeysExist(SYNC_FINDING_KEY, ["uploads", "downloads", "conflicts", "heldDeletions", "refused", "unconverged", "overwrites"])
		expectAllKeysExist(HELD_REASON_KEY, [
			"scanIncomplete",
			"firstSyncWithDeletions",
			"remoteUnconverged",
			"remoteEmptied",
			"exceededThreshold",
			"restoreUnfinished"
		])
		expectAllKeysExist(DELETION_DECISION_KEY, ["approvalRefused", "approvalPartial", "restoreRefused"])
		expectAllKeysExist(REFUSAL_KEY, ["remoteCollision", "localCollision"])
		expectAllKeysExist(PLAN_LIST_KEY, ["actions", "held", "conflicts", "unsyncable", "skippedSymlinks", "ignored"])
		expectAllKeysExist(ACTION_KIND_KEY, [
			"upload",
			"download",
			"createRemoteDirectory",
			"createLocalDirectory",
			"moveRemote",
			"moveLocal",
			"trashRemote",
			"deleteLocal",
			"adoptBaseline"
		])
		expectAllKeysExist(UNSYNCABLE_REASON_KEY, [
			"invalidName",
			"repeatedFailure",
			"remoteUndecodable",
			"remoteInvalidName",
			"remoteNameNotStorable",
			"remoteBrokenParent",
			"localNameCollision",
			"remoteNameCollision",
			"remoteContentHashMismatch"
		])
	})

	it("ships both plural forms of every counted string", () => {
		for (const base of [
			"detailIssues",
			"heldApproveBody",
			"heldRestoreBody",
			"reviewActions",
			"reviewHeld",
			"reviewConflicts",
			"reviewUnsyncable",
			"reviewIgnored"
		]) {
			expect(CATALOG[`${base}_one`], base).toBeTypeOf("string")
			expect(CATALOG[`${base}_other`], base).toBeTypeOf("string")
		}
	})

	it("says directory, never folder", () => {
		for (const [key, value] of Object.entries(CATALOG)) {
			expect(/folder/i.test(value), key).toBe(false)
		}
	})

	it("every host state that needs a banner has a key", () => {
		expect(hostBanner({ state: "off" })).toBeNull()
		expect(hostBanner({ state: "running" })).toBeNull()

		for (const reason of ["crashLoop", "addonMissing", "baselineInUse", "keychainLocked"] as const) {
			const banner = hostBanner({ state: "failed", reason })

			expect(banner?.retry).toBe(true)
			expect(CATALOG[banner?.key ?? ""]).toBeTypeOf("string")
		}

		expect(hostBanner({ state: "restarting", retryAt: 1 })?.retry).toBe(false)
	})
})

describe("aggregateSyncState", () => {
	it("is null before the first overview", () => {
		expect(aggregateSyncState(null)).toBeNull()
	})

	it("attention wins over syncing", () => {
		const syncing = { ...PAIR, id: "1", phase: "syncing" as const }
		const conflicted = { ...PAIR, id: "2", issues: { ...PAIR.issues, conflicts: 1 } }

		expect(aggregateSyncState(overview([syncing]))).toBe("syncing")
		expect(aggregateSyncState(overview([syncing, conflicted]))).toBe("attention")
		expect(aggregateSyncState(overview([{ ...PAIR, phase: "review" }]))).toBe("attention")
		expect(aggregateSyncState(overview([PAIR], { state: "failed", reason: "keychainLocked" }))).toBe("attention")
		expect(pairNeedsAttention({ ...PAIR, phase: "remoteRootDeleted", halted: "remoteRootDeleted" })).toBe(true)
	})

	it("is idle for paused, up-to-date and offline pairs", () => {
		expect(aggregateSyncState(overview([PAIR, { ...PAIR, id: "2", phase: "paused" }]))).toBe("idle")
		// A skipped directory symlink is no issue.
		expect(aggregateSyncState(overview([{ ...PAIR, issues: { ...PAIR.issues, skippedSymlinks: 3 } }]))).toBe("idle")
		expect(issueTotal({ conflicts: 1, heldDeletions: 0, unsyncable: 2, unsyncableUnlisted: 0, skippedSymlinks: 5, failed: 0 })).toBe(3)
		expect(aggregateSyncState(overview([{ ...PAIR, phase: "offline", halted: "offline", lastError: "connect" }]))).toBe("idle")
		expect(aggregateSyncState(overview([{ ...PAIR, phase: "preparing", holds: ["cloudListingSlow"] }]))).toBe("idle")
	})

	it("counts an unsyncable item once, though the engine's problems include it", () => {
		const issues = { conflicts: 1, heldDeletions: 2, unsyncable: 3, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 5 }

		// Five problems, three of them the unsyncable items.
		expect(issueTotal(issues)).toBe(8)
		// Problems left out (an outage's retry) or not counted yet: the unsyncable items still count.
		expect(issueTotal({ ...issues, failed: 0 })).toBe(6)
		// Offline, as before: the failures are the outage's, the unsyncable items count.
		expect(
			pairNeedsAttention({ ...PAIR, phase: "offline", halted: "offline", issues: { ...issues, conflicts: 0, heldDeletions: 0 } })
		).toBe(true)
		expect(pairNeedsAttention({ ...PAIR, phase: "offline", halted: "offline", issues: { ...PAIR.issues, failed: 4 } })).toBe(false)
	})

	it("counts the unsyncable items the problems leave out on top of them", () => {
		// A directory failed, and the three items under it that failed again and again are no problems of their own.
		const issues = { conflicts: 0, heldDeletions: 0, unsyncable: 3, unsyncableUnlisted: 3, skippedSymlinks: 0, failed: 1 }

		expect(issueTotal(issues)).toBe(4)
		// One of them is listed as well.
		expect(issueTotal({ ...issues, unsyncable: 4, failed: 2 })).toBe(5)
		// Problems not counted yet: the unsyncable items alone.
		expect(issueTotal({ ...issues, failed: 0 })).toBe(3)
	})

	it("asks for attention for a pair the engine cannot sync, as for one missing its directory", () => {
		for (const phase of ["unsupported", "waitingForRoot"] as const) {
			expect(aggregateSyncState(overview([{ ...PAIR, phase }]))).toBe("attention")
		}

		// A pair the engine took over again keeps its notice, and asks for nothing.
		expect(aggregateSyncState(overview([{ ...PAIR, notices: ["refusedLocalRoot"] }]))).toBe("idle")
	})

	it("asks for attention for a refusal and a hold that waits for the user", () => {
		expect(aggregateSyncState(overview([{ ...PAIR, refused: "localCollision" }]))).toBe("attention")

		for (const hold of ["driveRoot", "ruleFileUnwritable", "ruleFileUndecodable"] as const) {
			expect(aggregateSyncState(overview([{ ...PAIR, phase: "preparing", holds: [hold] }]))).toBe("attention")
		}
	})
})

describe("pauseBlocked", () => {
	it("keeps a running pair on a deleted cloud directory retrying, and lets a paused one resume", () => {
		expect(pauseBlocked({ ...PAIR, phase: "remoteRootDeleted", paused: false })).toBe(true)
		expect(pauseBlocked({ ...PAIR, phase: "remoteRootDeleted", paused: true })).toBe(false)
		expect(pauseBlocked(PAIR)).toBe(false)

		for (const phase of ["preparing", "waitingForRoot", "unsupported"] as const) {
			expect(pauseBlocked({ ...PAIR, phase })).toBe(true)
		}
	})
})

describe("syncNowBlocked", () => {
	it("blocks a paused pair and one the shell still owns, in every phase", () => {
		const phases = Object.keys(PHASE_KEY) as DesktopSyncPair["phase"][]

		expect(phases.filter(phase => syncNowBlocked({ ...PAIR, phase })).sort()).toEqual(["preparing", "unsupported", "waitingForRoot"])
		expect(phases.every(phase => syncNowBlocked({ ...PAIR, phase, paused: true }))).toBe(true)
	})
})

describe("modeBlocked", () => {
	it("blocks the pairs the engine does not hold, and no other preparing one", () => {
		const phases = Object.keys(PHASE_KEY) as DesktopSyncPair["phase"][]

		expect(phases.filter(phase => modeBlocked({ ...PAIR, phase })).sort()).toEqual(["unsupported", "waitingForRoot"])
		expect(modeBlocked({ ...PAIR, phase: "preparing", holds: ["driveRoot"] })).toBe(true)
		expect(modeBlocked({ ...PAIR, phase: "preparing", holds: ["cloudListingSlow"] })).toBe(false)
	})
})

describe("pairIdFromPath", () => {
	it("reads the pair of a page or one of its tabs, its id decoded", () => {
		expect(pairIdFromPath("/sync/7")).toBe("7")
		expect(pairIdFromPath("/sync/legacy%3Aa-1/settings")).toBe("legacy:a-1")
		expect(pairIdFromPath("/sync")).toBeNull()
		expect(pairIdFromPath("/mounts/drive")).toBeNull()
		// A mistyped address.
		expect(pairIdFromPath("/sync/%E0%A4%A")).toBe("%E0%A4%A")
	})
})

describe("sync status helpers", () => {
	it("tells the pair's own rule file from other conflicts", () => {
		expect(isRootRuleFile({ relPath: ".filenignore" })).toBe(true)
		expect(isRootRuleFile({ relPath: "docs/.filenignore" })).toBe(false)
	})

	it("asks for the backlog only when leaving a backup mode", () => {
		expect(modeChangeNeedsBacklog("localBackup", "twoWay")).toBe(true)
		expect(modeChangeNeedsBacklog("remoteBackup", "localBackup")).toBe(true)
		expect(modeChangeNeedsBacklog("twoWay", "localBackup")).toBe(false)
		expect(modeChangeNeedsBacklog("localBackup", "localBackup")).toBe(false)
	})

	it("names a local directory by its last segment on either platform", () => {
		expect(pathBasename("/Users/a/Documents")).toBe("Documents")
		expect(pathBasename("/Users/a/Documents/")).toBe("Documents")
		expect(pathBasename("C:\\Users\\a\\Work")).toBe("Work")
		expect(pathBasename("/")).toBe("/")
	})

	it("takes a path's parent, keeping a root's separator", () => {
		expect(pathParent("/Users/a/Documents")).toBe("/Users/a")
		expect(pathParent("/Users/a/Documents/")).toBe("/Users/a")
		expect(pathParent("/backup")).toBe("/")
		expect(pathParent("C:\\Users\\a\\Work")).toBe("C:\\Users\\a")
		expect(pathParent("C:\\Work")).toBe("C:\\")
		expect(pathParent("Pictures/2024/a.jpg")).toBe("Pictures/2024")
		expect(pathParent("a.jpg")).toBe("")
		expect(pathParent("/")).toBe("")
	})

	it("draws each mode's flow from the local directory to the cloud one", () => {
		expect(MODE_DIRECTION).toEqual({
			twoWay: "both",
			localToRemote: "toRemote",
			localBackup: "toRemote",
			remoteToLocal: "toLocal",
			remoteBackup: "toLocal"
		})
	})

	it("lists only plan lists that hold entries, and flags very large plans", () => {
		expect(planListsWithEntries(SUMMARY)).toEqual(["actions", "conflicts", "ignored"])
		expect(planListsWithEntries({ ...SUMMARY, unsyncable: 1, skippedSymlinks: 2 })).toEqual([
			"actions",
			"conflicts",
			"unsyncable",
			"skippedSymlinks",
			"ignored"
		])
		expect(isLargePlan(SUMMARY)).toBe(false)
		expect(isLargePlan({ ...SUMMARY, actions: 100_001 })).toBe(true)
		expect(isLargePlan(null)).toBe(false)
	})

	it("describes a conflict by the side that deleted", () => {
		expect(conflictDetailKey({ relPath: "a", local: null, remote: "file" })).toBe("conflictLocalDeleted")
		expect(conflictDetailKey({ relPath: "a", local: "file", remote: null })).toBe("conflictRemoteDeleted")
		expect(conflictDetailKey({ relPath: "a", local: "file", remote: "file" })).toBe("conflictBoth")
	})

	it("confirms each conflict resolution, naming the bin path or the name the kept copy took", () => {
		const bin = "/Users/a/Sync/.filen-sync-trash/2026-11-02/notes.txt"
		const none = { quarantined: null, keptAs: null }

		expect(conflictResolvedToast("keepLocal", none)).toEqual({ key: "conflictKeptLocal", path: null })
		expect(conflictResolvedToast("keepRemote", { quarantined: bin, keptAs: null })).toEqual({
			key: "conflictKeptRemoteBinned",
			path: bin
		})
		expect(conflictResolvedToast("keepRemote", none)).toEqual({ key: "conflictKeptRemote", path: null })
		expect(conflictResolvedToast("keepBoth", { quarantined: null, keptAs: "docs/report.old.docx" })).toEqual({
			key: "conflictKeptBothAs",
			path: "report.old.docx"
		})
		expect(conflictResolvedToast("keepBoth", { quarantined: null, keptAs: "report.old.docx" })).toEqual({
			key: "conflictKeptBothAs",
			path: "report.old.docx"
		})
		expect(conflictResolvedToast("keepBoth", none)).toEqual({ key: "conflictKeptBoth", path: null })
		expect(sync.conflictKeptRemoteBinned).toContain("{{path}}")
		expect(sync.conflictKeptBothAs).toContain("{{path}}")
		expect(sync.conflictKeptBoth).not.toContain("{{path}}")
	})

	it("offers Keep them only for holds whose deletions are real", () => {
		expect(canRestoreHeld("exceededThreshold")).toBe(true)
		expect(canRestoreHeld("firstSyncWithDeletions")).toBe(true)
		expect(canRestoreHeld("restoreUnfinished")).toBe(true)
		expect(canRestoreHeld("scanIncomplete")).toBe(false)
		expect(canRestoreHeld("remoteUnconverged")).toBe(false)
		expect(canRestoreHeld("remoteEmptied")).toBe(false)
		expect(canRestoreHeld(null)).toBe(false)
	})

	it("offers for all only the resolutions every listed conflict allows, in the engine's order", () => {
		const held = (resolutions: ("keepLocal" | "keepRemote" | "keepBoth")[]) => ({
			relPath: "a",
			local: "file" as const,
			remote: "directory" as const,
			resolutions
		})

		expect(bulkResolutions([])).toEqual(["keepLocal", "keepRemote", "keepBoth"])
		expect(bulkResolutions([held(["keepLocal", "keepRemote", "keepBoth"])])).toEqual(["keepLocal", "keepRemote", "keepBoth"])
		expect(bulkResolutions([held(["keepLocal", "keepRemote", "keepBoth"]), held(["keepRemote", "keepBoth"])])).toEqual([
			"keepRemote",
			"keepBoth"
		])
		expect(bulkResolutions([held(["keepBoth"]), held(["keepRemote", "keepBoth"])])).toEqual(["keepBoth"])
	})

	it("says why a refused resolution was refused, in the product's words", () => {
		expect(sync.errorResolutionRefused).toBeTypeOf("string")
		expect(sync.errorResolutionRefused).not.toMatch(/folder/i)
	})

	it("labels, confirms and reports every bulk resolution, warning when some paths stayed conflicts", () => {
		for (const resolution of ["keepLocal", "keepRemote", "keepBoth"] as const) {
			const bulk = CONFLICTS_BULK[resolution]

			expect(CATALOG[bulk.label]).toBeTypeOf("string")

			for (const plural of [`${bulk.body}_one`, `${bulk.body}_other`, `${bulk.kept}_one`, `${bulk.kept}_other`]) {
				expect(CATALOG[plural], plural).toContain("{{count}}")
			}
		}

		expect(CONFLICTS_BULK.keepBoth.destructive).toBe(false)
		expect(conflictsResolvedTone({ resolved: 3, failed: 0 })).toBe("success")
		expect(conflictsResolvedTone({ resolved: 0, failed: 0 })).toBe("success")
		expect(conflictsResolvedTone({ resolved: 2, failed: 1 })).toBe("warning")
		expect(conflictsResolvedTone({ resolved: 0, failed: 2 })).toBe("error")
	})
})

describe("mergeActivity", () => {
	function entry(seq: number, pairId = "1"): DesktopSyncActivity {
		return { seq, pairId, at: seq, kind: "uploaded", relPath: `f${String(seq)}` }
	}

	it("keeps one pair's entries, newest first, each once", () => {
		const merged = mergeActivity([entry(2)], [entry(3), entry(2), entry(4, "2"), entry(1)], "1")

		expect(merged.map(item => item.seq)).toEqual([3, 2, 1])
	})

	it("returns the same list when a batch adds nothing for the pair", () => {
		const current = [entry(1)]

		expect(mergeActivity(current, [entry(5, "2")], "1")).toBe(current)
	})

	it("caps the list", () => {
		const batch = Array.from({ length: ACTIVITY_LIMIT + 10 }, (_, index) => entry(index))

		expect(mergeActivity([], batch, "1")).toHaveLength(ACTIVITY_LIMIT)
	})
})
