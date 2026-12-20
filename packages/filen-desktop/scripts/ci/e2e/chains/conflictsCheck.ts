import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import type {
	DesktopSyncActivity,
	DesktopSyncHeldDeletions,
	DesktopSyncPair,
	DesktopSyncPlan,
	DesktopSyncPlanSummary,
	DesktopSyncResolvedConflicts,
	DesktopSyncResult
} from "@filen/shared/desktop"
import { errorMessage, fail } from "../../support.ts"
import { desktop, desktopCall, underReminder } from "../app.ts"
import { seededBytes, type Tree, treeSnapshot } from "../fixtures.ts"
import { cloudSnapshot, diffSnapshots, localSnapshot, type Snapshot } from "../snapshot.ts"
import {
	approveHeldThroughIssues,
	binPathFromToast,
	resolveAllThroughIssues,
	resolveThroughIssues,
	restoreHeldThroughIssues,
	syncCount,
	syncText
} from "../syncUi.ts"
import { fileLockLog, HEAVY_WAIT_MS, type LockLog } from "../driveLock.ts"
import {
	activityTrail,
	awaitN,
	BIN_DIR,
	json,
	LIVE_TIMEOUT_MS,
	type Moment,
	moment,
	ok,
	planWithinGrantWindow,
	SETUP_TIMEOUT_MS,
	type Chain
} from "./common.ts"

// P12: conflicts and held deletions through the Issues tab, on N, in the two-way pair.
//   seed        conflicts/ (two keep files, three bulk files, thirty held files) is part of the pair's tree on N-1, so it
//               uploads during convergence and both sides track it
//   hold        the cloud's conflicts/held purged while the pair runs: more deletions than the engine's guard lets through
//               (max(10, 0.5 x tracked) per pass; ~50 tracked), so the pass holds them (exceededThreshold). The Issues
//               tab lists held deletions from the last pass, and a paused pair runs none: the hold comes first
//   edits       then the pair paused, the keep and bulk files edited on disk and in the cloud; a dry run (sync.plan) is
//               the barrier: five conflicts and the held deletions, exceededThreshold
//   approve     while paused: the page says the approval applies on resume, Approve off
//   resume      the resumed pass applies the approved batch (the held files go to the pair's bin) and holds the five
//               conflicts
//   resolve     keep-local with Keep this device's, keep-cloud with Keep the cloud's (the toast names the bin path), the
//               three bulk files with Keep both for all
//   restore     a second batch (conflicts/restore, thirty files written on this device while the pair runs) uploads; its
//               cloud copy purged, the pass holds it over the guard (exceededThreshold); Keep them through the Issues
//               tab puts it back in the cloud from this device's copy and the hold clears
//   end state   disk, cloud and bin byte for byte (the bin's day bucket within a day of now), every issue count 0, and
//               the pair's activity since P12 began holding only what these steps make

export const CONFLICTS_DIR = "conflicts"
const KEEP_LOCAL = `${CONFLICTS_DIR}/keep-local.txt`
const KEEP_CLOUD = `${CONFLICTS_DIR}/keep-cloud.txt`
const BULK = [1, 2, 3].map(index => `${CONFLICTS_DIR}/bulk-${String(index)}.txt`)
const HELD_DIR = `${CONFLICTS_DIR}/held`
export const HELD = Array.from({ length: 30 }, (_, index) => `${HELD_DIR}/h${String(index + 1).padStart(2, "0")}.txt`)
const CONFLICTS = [KEEP_LOCAL, KEEP_CLOUD, ...BULK]
const RESTORE_DIR = `${CONFLICTS_DIR}/restore`
// Written on N after the first batch went, so they never count toward the first hold's guard.
export const RESTORE = Array.from({ length: 30 }, (_, index) => `${RESTORE_DIR}/r${String(index + 1).padStart(2, "0")}.txt`)

const HOLD_TIMEOUT_MS = 3 * 60 * 1000
const BARRIER_TIMEOUT_MS = 3 * 60 * 1000
const RESUME_TIMEOUT_MS = 3 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

// The paused pair's dry run showing the five conflicts and the held deletions, read until it does within N's grant
// window (common.ts planWithinGrantWindow: the cloud edits reach the dry run only once N's cache lists the cloud, after
// N gets drive-write); fails naming the last summary read.
export async function heldDryRun(
	readSummary: () => Promise<DesktopSyncPlanSummary | null>,
	lock: LockLog | (() => string),
	timeoutMs = BARRIER_TIMEOUT_MS,
	pollMs = 10_000,
	capMs = HEAVY_WAIT_MS
): Promise<DesktopSyncPlanSummary> {
	let last: DesktopSyncPlanSummary | null = null
	const read = await planWithinGrantWindow(
		async () => {
			last = await readSummary()

			return last !== null &&
				last.conflicts === CONFLICTS.length &&
				last.heldDeletions >= HELD.length &&
				last.heldReason === "exceededThreshold"
				? last
				: null
		},
		lock,
		timeoutMs,
		pollMs,
		capMs
	)

	if ("value" in read) {
		return read.value
	}

	return fail(
		`no dry run with the five conflicts and the held deletions within ${String(Math.round(read.waitedMs / 1000))} s (last: ${json(last)}${read.note === "" ? "" : `; ${read.note}`})`
	)
}

function seedBytes(relPath: string): Buffer {
	return seededBytes(`conflicts/seed/${relPath}`, 700)
}

export function restoreBytes(relPath: string): Buffer {
	return seededBytes(`conflicts/restore/${relPath}`, 900)
}

// The edits while paused: each side's bytes differ from the seed and from each other (different sizes too).
export function localEdit(relPath: string): Buffer {
	return seededBytes(`conflicts/local/${relPath}`, 1100)
}

export function cloudEdit(relPath: string): Buffer {
	return seededBytes(`conflicts/cloud/${relPath}`, 1300)
}

// Adds conflicts/ to the pair's tree before N-1 writes it.
export function seedConflictsCheck(tree: Tree): void {
	for (const relPath of [...CONFLICTS, ...HELD]) {
		tree.files.set(relPath, seedBytes(relPath))
	}
}

// Keep both's copy of this device's version: `<stem>.old<ext>` (sdk-rs ConflictResolution::KeepBoth), no collision here.
export function keptAside(relPath: string): string {
	const ext = path.posix.extname(relPath)

	return `${relPath.slice(0, relPath.length - ext.length)}.old${ext}`
}

// What both sides hold under conflicts/ at the end: keep-local this device's edit, keep-cloud the cloud's, each bulk file the
// cloud's beside this device's as its copy, the restored batch; conflicts/held gone.
export function expectedSides(): Snapshot {
	const files = new Map<string, Buffer>([
		...RESTORE.map((relPath): [string, Buffer] => [relPath, restoreBytes(relPath)]),
		[KEEP_LOCAL, localEdit(KEEP_LOCAL)],
		[KEEP_CLOUD, cloudEdit(KEEP_CLOUD)],
		...BULK.flatMap((relPath): [string, Buffer][] => [
			[relPath, cloudEdit(relPath)],
			[keptAside(relPath), localEdit(relPath)]
		])
	])

	return treeSnapshot({ files, emptyDirs: [] })
}

// The UTC day buckets (YYYY-MM-DD) within a day of `now`: a pass or a resolution near midnight files into either.
export function binDays(now: number): string[] {
	return [now - DAY_MS, now, now + DAY_MS].map(at => new Date(at).toISOString().slice(0, 10))
}

// A bin path (absolute, either separator) as its day bucket and the path below it; null when it is not in a bin.
export function binPathParts(binPath: string): { day: string; relPath: string } | null {
	const parts = binPath.split(/[\\/]+/)
	const at = parts.lastIndexOf(BIN_DIR)
	const day = parts[at + 1]

	return at < 0 || day === undefined || parts.length < at + 3 ? null : { day, relPath: parts.slice(at + 2).join("/") }
}

// What the bin holds under conflicts/ at the end: this device's keep-cloud edit in its day's bucket (`keepCloudDay`) and the
// thirty held files with their seed bytes in the bucket of the pass that applied them (`heldDay`).
export function expectedBin(keepCloudDay: string, heldDay: string): Snapshot {
	const bin: Snapshot = new Map()
	const add = (day: string, files: Map<string, Buffer>) => {
		for (const [relPath, node] of treeSnapshot({ files, emptyDirs: [] })) {
			bin.set(`${day}/${relPath}`, node)
		}
	}

	add(keepCloudDay, new Map([[KEEP_CLOUD, localEdit(KEEP_CLOUD)]]))
	add(heldDay, new Map(HELD.map(relPath => [relPath, seedBytes(relPath)])))

	return bin
}

// A snapshot's entries at `prefix` and below it; with `day`, below any day bucket's `prefix`.
export function under(snapshot: Snapshot, prefix: string, day = false): Snapshot {
	const pattern = new RegExp(`^${day ? "\\d{4}-\\d{2}-\\d{2}/" : ""}${prefix}(/|$)`)

	return new Map([...snapshot].filter(([relPath]) => pattern.test(relPath)))
}

// What P12 lets the pair's activity hold (TRANSFER_KINDS only): the five conflicts, the holds, the held files binned
// (a directory or file at a time), each resolution's transfers (keep-local up, keep-cloud down, each bulk file down
// with its copy up), and the restored batch up (once written, again restored).
export function conflictsAllowed(pair: string): Set<string> {
	return new Set([
		`${pair}:deletionsHeld:`,
		...CONFLICTS.map(relPath => `${pair}:conflict:${relPath}`),
		...[HELD_DIR, ...HELD].flatMap(relPath => [`${pair}:deletedLocal:${relPath}`, `${pair}:binned:${relPath}`]),
		`${pair}:uploaded:${KEEP_LOCAL}`,
		`${pair}:downloaded:${KEEP_CLOUD}`,
		`${pair}:binned:${KEEP_CLOUD}`,
		...BULK.flatMap(relPath => [`${pair}:downloaded:${relPath}`, `${pair}:uploaded:${keptAside(relPath)}`]),
		`${pair}:createdRemoteDirectory:${RESTORE_DIR}`,
		...RESTORE.map(relPath => `${pair}:uploaded:${relPath}`)
	])
}

export interface ConflictsCheckOptions {
	pairs: readonly { name: string; id: string; localRoot: string }[]
	// The pair the check runs in (two-way), and its cloud directory.
	pair: string
	cloudDir: string
}

export async function runConflictsCheck(chain: Chain, options: ConflictsCheckOptions): Promise<void> {
	const { findings, cloud, page, work } = chain
	const pair = options.pairs.find(candidate => candidate.name === options.pair) ?? fail(`no pair ${options.pair}`)
	const since = Date.now()
	const read = async (): Promise<DesktopSyncPair> =>
		(await chain.syncOverview()).pairs.find(candidate => candidate.id === pair.id) ?? fail(`${pair.name} is gone`)
	const planSummary = async (): Promise<DesktopSyncPlanSummary | null> => {
		const plan = ok(
			"plan",
			await desktop<DesktopSyncResult<DesktopSyncPlan | null>>(page(), `window.desktop.sync.plan(${json(pair.id)})`)
		)

		if (plan === null) {
			return null
		}

		await desktopCall(page(), `window.desktop.sync.releasePlan(${json(plan.planId)})`)

		return plan.summary
	}
	const local = (relPath: string) => path.join(pair.localRoot, ...relPath.split("/"))
	// What a pass of N's must bring about after `from`, the pair's last state named on a timeout (awaitN).
	const pairAfter = <T>(
		from: Moment,
		what: string,
		windowMs: number,
		probe: (current: DesktopSyncPair) => T | null | Promise<T | null>
	) => {
		let last: DesktopSyncPair | null = null

		return awaitN(
			chain,
			from,
			what,
			windowMs,
			async () => {
				last = await read()

				return probe(last)
			},
			{ pollMs: 5000, describe: () => (last === null ? "" : `${last.phase}, issues ${json(last.issues)}`) }
		)
	}
	const putOff: number[] = []
	// The window to prove quiet is longer than the app's activity ring: the activity is gathered after every step.
	const trail = await activityTrail(limit =>
		desktop<DesktopSyncActivity[]>(page(), `window.desktop.sync.activity(${json(pair.id)}, ${String(limit)})`)
	)
	const check = async (name: string, probe: () => string | Promise<string>): Promise<boolean> => {
		try {
			return await findings.check(name, probe)
		} finally {
			await trail.read()
		}
	}
	const ui = async <T>(run: () => Promise<T>): Promise<T> => {
		const done = await underReminder(page(), run)

		putOff.push(done.putOff)

		return done.value
	}

	try {
		const held = await check(
			"P12 a pass holds the deletions of the purged conflicts/held (over the guard); paused, both sides edited, a dry run shows five conflicts and the hold",
			async () => {
				const purged = moment(chain)

				await cloud.purge(`${options.cloudDir}/${HELD_DIR}`)

				const holding = await pairAfter(purged, "the pass to hold the deletions", HOLD_TIMEOUT_MS, current =>
					current.phase === "idle" && current.issues.heldDeletions >= HELD.length ? current : null
				)

				ok("pausePair", await desktop<DesktopSyncResult<null>>(page(), `window.desktop.sync.pausePair(${json(pair.id)})`))

				for (const relPath of [KEEP_LOCAL, KEEP_CLOUD, ...BULK]) {
					writeFileSync(local(relPath), localEdit(relPath))
				}

				const edits = path.join(work, "conflicts-cloud-edits")

				mkdirSync(edits, { recursive: true })
				await Promise.all(
					[KEEP_LOCAL, KEEP_CLOUD, ...BULK].map(async relPath => {
						const file = path.join(edits, path.posix.basename(relPath))

						writeFileSync(file, cloudEdit(relPath))
						await cloud.uploadFile(file, `${options.cloudDir}/${relPath}`)
					})
				)

				const summary = await heldDryRun(planSummary, fileLockLog(chain.appOutput, chain.launchMark))
				const paused = await read()

				if (!paused.paused || paused.issues.heldDeletions < HELD.length) {
					fail(`after the pause: paused ${String(paused.paused)}, issues ${json(paused.issues)}`)
				}

				return `${String(holding.issues.heldDeletions)} held by the pass; paused; dry run ${json(summary)}`
			}
		)

		if (!held) {
			return
		}

		const approved = await check("P12 approving the held deletions while paused says it applies on resume", async () => {
			const shown = await ui(() => approveHeldThroughIssues(page(), pair.name, true, SETUP_TIMEOUT_MS))

			if (!existsSync(local(HELD_DIR))) {
				fail(`${HELD_DIR} went from the disk while paused`)
			}

			return `${shown}; nothing deleted while paused`
		})

		await check("P12 the resumed pass applies the approved batch and holds the five conflicts", async () => {
			// Without the page's approval, the contract's, so the steps after this one still run; this check then fails.
			if (!approved) {
				const list = ok(
					"heldDeletions",
					await desktop<DesktopSyncResult<DesktopSyncHeldDeletions>>(
						page(),
						`window.desktop.sync.heldDeletions(${json(pair.id)})`
					)
				)

				ok(
					"approveDeletions",
					await desktop<DesktopSyncResult<null>>(
						page(),
						`window.desktop.sync.approveDeletions(${json(pair.id)}, ${json(list.passToken ?? fail("no pass token"))})`
					)
				)
			}

			const resuming = moment(chain)

			ok("resumePair", await desktop<DesktopSyncResult<null>>(page(), `window.desktop.sync.resumePair(${json(pair.id)})`))

			const resumed = await pairAfter(resuming, "the batch applied and the conflicts held", RESUME_TIMEOUT_MS, current =>
				!current.paused &&
				current.issues.conflicts === CONFLICTS.length &&
				current.issues.heldDeletions === 0 &&
				!existsSync(local(HELD_DIR))
					? current
					: null
			)

			if (!approved) {
				fail(`applied, but with the contract's approval (the page's failed); issues ${json(resumed.issues)}`)
			}

			return `${HELD_DIR} gone from the disk; issues ${json(resumed.issues)}`
		})

		let keepCloudBin: { day: string; relPath: string } | null = null

		await check(`P12 ${KEEP_LOCAL} resolved with ${syncText("conflictKeepLocal")}`, async () => {
			const toast = await ui(() => resolveThroughIssues(page(), pair.name, KEEP_LOCAL, "keepLocal", SETUP_TIMEOUT_MS))

			if (toast !== syncText("conflictKeptLocal")) {
				fail(`toast "${toast}"`)
			}

			return `toast "${toast}"`
		})

		await check(`P12 ${KEEP_CLOUD} resolved with ${syncText("conflictKeepRemote")}; the toast names the bin path`, async () => {
			const toast = await ui(() => resolveThroughIssues(page(), pair.name, KEEP_CLOUD, "keepRemote", SETUP_TIMEOUT_MS))
			const binPath = binPathFromToast(toast) ?? fail(`toast "${toast}" names no bin path`)
			const parts = binPathParts(binPath)

			if (parts === null || parts.relPath !== KEEP_CLOUD || !binDays(Date.now()).includes(parts.day)) {
				fail(`the toast's bin path ${binPath} is not ${BIN_DIR}/<a day within one of today>/${KEEP_CLOUD}`)
			}

			keepCloudBin = parts

			return `toast "${toast}"`
		})

		await check(`P12 the three bulk conflicts resolved with ${syncText("conflictsKeepAllBoth")}`, async () => {
			const toast = await ui(() => resolveAllThroughIssues(page(), pair.name, "keepBoth", BULK.length, SETUP_TIMEOUT_MS))
			const want = syncCount("conflictsKeptAllBoth", BULK.length)

			if (toast !== want) {
				fail(`toast "${toast}", expected "${want}"`)
			}

			return `toast "${toast}"`
		})

		const cloudRestored = async (probeMs?: number): Promise<number> =>
			((await cloud.list(`${options.cloudDir}/${RESTORE_DIR}`, true, probeMs)) ?? []).filter(entry => !entry.isDir).length

		const restoreHeld = await check(
			`P12 a second batch (${RESTORE_DIR}, written on this device) uploads; its cloud purge is held over the guard`,
			async () => {
				const written = moment(chain)

				mkdirSync(local(RESTORE_DIR), { recursive: true })

				for (const relPath of RESTORE) {
					writeFileSync(local(relPath), restoreBytes(relPath))
				}

				let inCloud = 0

				await pairAfter(written, `${RESTORE_DIR} uploaded (${String(RESTORE.length)} files)`, RESUME_TIMEOUT_MS, async current => {
					inCloud = current.phase === "idle" ? await cloudRestored() : inCloud

					return current.phase === "idle" && inCloud === RESTORE.length ? true : null
				})

				const purged = moment(chain)

				await cloud.purge(`${options.cloudDir}/${RESTORE_DIR}`)

				const holding = await pairAfter(purged, "the pass to hold the second batch", HOLD_TIMEOUT_MS, current =>
					current.phase === "idle" && current.issues.heldDeletions >= RESTORE.length ? current : null
				)
				const list = ok(
					"heldDeletions",
					await desktop<DesktopSyncResult<DesktopSyncHeldDeletions>>(
						page(),
						`window.desktop.sync.heldDeletions(${json(pair.id)})`
					)
				)

				if (list.reason !== "exceededThreshold" || list.passToken === null) {
					fail(`held ${String(list.total)} for ${String(list.reason)}, token ${list.passToken === null ? "none" : "set"}`)
				}

				return `${String(holding.issues.heldDeletions)} held (${list.reason})`
			}
		)

		if (restoreHeld) {
			const restored = await check(`P12 ${syncText("heldRestore")} through the Issues tab`, async () => {
				const toast = await ui(() => restoreHeldThroughIssues(page(), pair.name, SETUP_TIMEOUT_MS))

				return `toast "${toast}"`
			})

			await check(`P12 the restoring pass puts ${RESTORE_DIR} back in the cloud and the hold clears`, async () => {
				const restoring = moment(chain)

				// Without the page's restoration, the contract's, so the end state still holds; this check then fails.
				if (!restored) {
					const list = ok(
						"heldDeletions",
						await desktop<DesktopSyncResult<DesktopSyncHeldDeletions>>(
							page(),
							`window.desktop.sync.heldDeletions(${json(pair.id)})`
						)
					)

					ok(
						"restoreDeletions",
						await desktop<DesktopSyncResult<null>>(
							page(),
							`window.desktop.sync.restoreDeletions(${json(pair.id)}, ${json(list.passToken ?? fail("no pass token"))})`
						)
					)
				}

				let inCloud = 0
				const back = await pairAfter(
					restoring,
					`${RESTORE_DIR} back in the cloud, nothing held`,
					RESUME_TIMEOUT_MS,
					async current => {
						if (current.phase !== "idle" || current.issues.heldDeletions !== 0) {
							return null
						}

						inCloud = await cloudRestored()

						return inCloud === RESTORE.length && RESTORE.every(relPath => existsSync(local(relPath))) ? current : null
					}
				).catch((error: unknown) => fail(`${errorMessage(error)}; ${String(inCloud)} in the cloud`))

				if (!restored) {
					fail(`restored, but with the contract's restoration (the page's failed); issues ${json(back.issues)}`)
				}

				return `${String(RESTORE.length)} files back in the cloud, still on the disk; issues ${json(back.issues)}`
			})
		}

		await findings.check("P12 disk, cloud and bin byte for byte; no issue left; only these steps in the activity", async () => {
			const settledFrom = moment(chain)
			const want = expectedSides()
			const sides = async (): Promise<string[]> => {
				const remote = await cloudSnapshot(cloud, options.cloudDir, work)

				return [
					...diffSnapshots(want, under(await chain.snapshotOf(pair.name), CONFLICTS_DIR), { identity: false }).map(
						line => `disk ${line}`
					),
					...(remote === null
						? [`cloud ${options.cloudDir} is gone`]
						: diffSnapshots(want, under(remote, CONFLICTS_DIR), { identity: false }).map(line => `cloud ${line}`))
				]
			}

			let differing: string[] = []

			await awaitN(
				chain,
				settledFrom,
				"both sides as resolved",
				LIVE_TIMEOUT_MS,
				async () => {
					differing = await sides()

					return differing.length === 0 ? true : null
				},
				{ pollMs: 15_000, describe: () => differing.join("; ") }
			)

			const bin = under(await localSnapshot(path.join(pair.localRoot, BIN_DIR)), CONFLICTS_DIR, true)
			const days = binDays(Date.now())
			const heldDay = [...bin.keys()].find(relPath => relPath.endsWith(`/${HELD_DIR}`))?.split("/")[0]
			const cloudCopy: { day: string } | null = keepCloudBin

			if (heldDay === undefined || !days.includes(heldDay) || cloudCopy === null) {
				fail(
					`the bin holds ${HELD_DIR} in ${heldDay ?? "no bucket"} (want one of ${days.join(", ")}); keep-cloud's bin path ${json(cloudCopy)}`
				)
			}

			const binned = diffSnapshots(expectedBin(cloudCopy.day, heldDay), bin, { identity: false })

			if (binned.length > 0) {
				fail(`bin: ${binned.join("; ")}`)
			}

			const issues = await pairAfter(settledFrom, "every issue count at 0", SETUP_TIMEOUT_MS, current =>
				Object.values(current.issues).every(count => count === 0) ? current.issues : null
			)

			return `${json(issues)}; ${await chain.quietActivity([pair], conflictsAllowed(pair.name), {}, since, new Map([[pair.id, trail]]))}`
		})
	} finally {
		findings.info(
			"P12 the master-key reminder over the Issues tab",
			putOff.some(count => count > 0) ? `put off ${String(putOff.reduce((sum, count) => sum + count, 0))} time(s)` : "not shown"
		)
		// What a failed step left is undone through the contract, so P11 meets a running pair with no conflict or hold.
		findings.info("P12 left the pair running with no conflict or held deletion", await settle(chain, pair.id).catch(errorMessage))
	}
}

// Resumes the pair, lets one pass run (a paused pair has not looked since the edits, so its counts are stale), then
// approves what it holds and resolves what conflicts (keeping this device's), and waits for both counts at 0: what P11
// reads as needs attention.
async function settle(chain: Chain, pairId: string): Promise<string> {
	const page = chain.page()
	const read = async (): Promise<DesktopSyncPair> =>
		(await chain.syncOverview()).pairs.find(candidate => candidate.id === pairId) ?? fail("the pair is gone")
	const done: string[] = []
	const resumed = moment(chain)
	const resumedAt = resumed.at
	let last: DesktopSyncPair | null = null
	const after = <T>(from: Moment, what: string, probe: (current: DesktopSyncPair) => T | null) =>
		awaitN(
			chain,
			from,
			what,
			SETUP_TIMEOUT_MS,
			async () => {
				last = await read()

				return probe(last)
			},
			{ pollMs: 5000, describe: () => (last === null ? "" : `${last.phase}, issues ${json(last.issues)}`) }
		)

	if ((await read()).paused) {
		ok("resumePair", await desktop<DesktopSyncResult<null>>(page, `window.desktop.sync.resumePair(${json(pairId)})`))
		done.push("resumed")
	}

	const passed = await after(resumed, "a pass to finish", current =>
		!current.paused &&
		current.phase === "idle" &&
		(done.length === 0 || (current.lastSyncedAt !== null && current.lastSyncedAt >= resumedAt))
			? current
			: null
	)
	const undoing = moment(chain)

	if (passed.issues.heldDeletions > 0) {
		const list = ok(
			"heldDeletions",
			await desktop<DesktopSyncResult<DesktopSyncHeldDeletions>>(page, `window.desktop.sync.heldDeletions(${json(pairId)})`)
		)

		ok(
			"approveDeletions",
			await desktop<DesktopSyncResult<null>>(
				page,
				`window.desktop.sync.approveDeletions(${json(pairId)}, ${json(list.passToken ?? fail("no pass token"))})`
			)
		)
		done.push(`${String(list.total)} held deletion(s) approved`)
	}

	if (passed.issues.conflicts > 0) {
		ok(
			"resolveConflicts",
			await desktop<DesktopSyncResult<DesktopSyncResolvedConflicts>>(
				page,
				`window.desktop.sync.resolveConflicts(${json(pairId)}, "keepLocal", ${String(passed.issues.conflicts)})`
			)
		)
		done.push(`${String(passed.issues.conflicts)} conflict(s) resolved keeping this device's`)
	}

	const settled = await after(undoing, "no conflict and no held deletion", current =>
		current.phase === "idle" && current.issues.conflicts === 0 && current.issues.heldDeletions === 0 ? current : null
	).catch((error: unknown) => fail(`${[...done, errorMessage(error)].join("; ")}`))

	return `${done.join("; ") || "nothing to undo"}; issues ${json(settled.issues)}`
}
