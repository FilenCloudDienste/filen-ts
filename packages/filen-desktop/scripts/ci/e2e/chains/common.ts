import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type {
	DesktopMountsOverview,
	DesktopMountsResult,
	DesktopSyncActivity,
	DesktopSyncOverview,
	DesktopSyncPair,
	DesktopSyncPlan,
	DesktopSyncResult
} from "@filen/shared/desktop"
import type { StringifiedClient } from "@filen/sdk-rs"
import { DESKTOP_SHELL_STRINGS } from "@filen/shared/desktopShellStrings"
import type { Page } from "playwright-core"
import { errorMessage, fail, onTimeout, processTable, waitFor } from "../../support.ts"
import { BUSY_CONFIRM_PROCEED } from "../../../../src/main/confirmDialogs.ts"
import { PROFILE_ENTRIES } from "../../../../src/main/signOut.ts"
import { ACTIVITY_PER_PAIR } from "../../../../src/main/sync/activity.ts"
import type { Target } from "../../targets.ts"
import { APP_ORIGIN, desktop, desktopCall, signOut, within } from "../app.ts"
import { listTargets } from "../cdp/inspector.ts"
import { connectRenderer, type Renderer, targetsNote } from "../cdp/renderer.ts"
import { openCloud, runDir, type Cloud } from "../cloud.ts"
import { awaitCloud, type CloudWait, hostWindow } from "../awaitCloud.ts"
import {
	ACQUIRE_REPORTED_MS,
	editTiming,
	fileLockLog,
	HEAVY_WAIT_MS,
	type LockLog,
	type LockParser,
	outputMark,
	planTiming,
	textLockLog
} from "../driveLock.ts"
import { createFindings, type Findings } from "../findings.ts"
import { type Exit, exitWithin, launchDebuggable, type LaunchExtra, type Launched } from "../launch.ts"
import { type DesktopOs, type MessageBoxButton, osFor } from "../os.ts"
import { redactor } from "../redact.ts"
import { type SignIn, signInMode } from "../seed.ts"
import { type Credentials, harnessSession, type HarnessRemote, mask, secretsOf, takeCredentials } from "../session.ts"
import { filesHolding, localSnapshot, type Snapshot } from "../snapshot.ts"
import {
	describeExit,
	noUpdateFeed,
	runUpdate,
	START_TIMEOUT_MS,
	tail,
	TEST_FEED_ENV,
	type UpdateHooks,
	type UpdateOptions
} from "../update.ts"
import { logMark, logSince } from "../updateFaults.ts"

// What the deep chains share: the account (credentials, the handed session, the redacted findings), the run's local and
// cloud directories, launching and quitting 4.x with its debugging port, reading the window.desktop contract, and the
// run around the update scenario (evidence before the reset, the cloud directory purged, the findings finished).

export const SETUP_TIMEOUT_MS = 2 * 60 * 1000
export const QUIET_MS = 30_000
export const QUIET_MAX_MS = 3 * 60 * 1000
export const LIVE_TIMEOUT_MS = 2 * 60 * 1000
export const EXIT_TIMEOUT_MS = 60_000
const STAGGER_MAX_S = 300
// What a sign-out deletes and logs (src/main/signOut.ts), the drive idle and the native host running.
const SIGN_OUT_FILES = ["lock.vault", "migration.stash"]
const PROFILE_SENTINEL_KEY = "filen-e2e-profile-sentinel"

// What the chain knows before its sign-out: the launch's first main.log line, and a value the page stored then.
export interface SignOutWitness {
	startLine: string
	sentinel: string
}

// An entry's identity, to tell it from one created anew.
function identity(file: string): { ino: number; birthtimeMs: number } | null {
	const stat = statSync(file, { throwIfNoEntry: false })

	return stat === undefined ? null : { ino: stat.ino, birthtimeMs: stat.birthtimeMs }
}
// What a launch decided about its window (main.log, src/main/index.ts), and how long a launch may log neither nor show a
// page before it counts as started hidden: a build from before the line (an older N-1) is still told by its page.
export const STARTED_HIDDEN_LOG = "window: started hidden"
export const SHOWN_AT_START_LOG = "window: shown at start"
const HIDDEN_PROBE_MS = 30_000

// What a launch's page and main.log show of its window: the page up, a decision logged, or neither yet.
export function startDecision(pageUp: boolean, log: string): "page" | "hidden" | "shown" | null {
	return pageUp ? "page" : log.includes(STARTED_HIDDEN_LOG) ? "hidden" : log.includes(SHOWN_AT_START_LOG) ? "shown" : null
}

// Activity that means the engine moved, created or removed something.
export const TRANSFER_KINDS = new Set<DesktopSyncActivity["kind"]>([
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
	"passFailed"
])

// The engine's bin in a pair root: not the user's tree.
export const BIN_DIR = ".filen-sync-trash"

export function readJson(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"))
	} catch {
		return null
	}
}

export function json(value: unknown): string {
	return JSON.stringify(value)
}

// The engine's remote cache (sdk-rs cache/state: every drive event of the account, whichever client caused it, is
// stored, applied and its watermark advanced there), so it is written whenever anything changes anywhere on the
// account, other jobs of the same run included. What the engine keeps of its pairs is the baseline.
const ACCOUNT_CACHE = /[\\/]sync-engine[\\/][^\\/]+[\\/]cache\.db(-wal|-shm|-journal)?$/

// Size and mtime per file below `dirs` (the account cache aside): changes whenever anything is written.
function fingerprint(dirs: readonly string[]): Map<string, string> {
	const files = new Map<string, string>()
	const walk = (dir: string) => {
		for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
			const full = path.join(dir, entry.name)

			if (entry.isDirectory()) {
				walk(full)
			} else if (!ACCOUNT_CACHE.test(full)) {
				const stat = statSync(full, { throwIfNoEntry: false })

				files.set(full, `${String(stat?.size)} ${String(stat?.mtimeMs)}`)
			}
		}
	}

	for (const dir of dirs) {
		walk(dir)
	}

	return files
}

// The files added, removed or rewritten between two fingerprints.
function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
	return [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file))
}

// The newest modification time of any file below `dir` (0 when there is none).
export function newestWrite(dir: string): number {
	let newest = 0

	for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true, recursive: true }) : []) {
		if (entry.isFile()) {
			newest = Math.max(newest, statSync(path.join(entry.parentPath, entry.name), { throwIfNoEntry: false })?.mtimeMs ?? 0)
		}
	}

	return newest
}

export interface QuietTiming {
	quietMs: number
	maxMs: number
	pollMs: number
}

const QUIET_TIMING: QuietTiming = { quietMs: QUIET_MS, maxMs: QUIET_MAX_MS, pollMs: 5000 }

// Until nothing under `dirs` changed for QUIET_MS, at most QUIET_MAX_MS; a failure names what kept changing. Says
// nothing of whether a pass ran: a settle before a hard kill. A check of what passes did uses quiet().
export async function writesSettled(dirs: readonly string[], timing: QuietTiming = QUIET_TIMING): Promise<void> {
	const deadline = Date.now() + timing.maxMs
	const writes = new Map<string, number>()
	let last = fingerprint(dirs)
	let since = Date.now()

	while (Date.now() - since < timing.quietMs) {
		if (Date.now() > deadline) {
			const named = [...writes].sort((a, b) => b[1] - a[1]).map(([file, polls]) => `${file} (${String(polls)})`)

			fail(
				`still writing after ${String(timing.maxMs / 1000)} s; changed in how many ${String(timing.pollMs / 1000)} s polls: ${named.slice(0, 20).join(", ")}${named.length > 20 ? ` and ${String(named.length - 20)} more` : ""}`
			)
		}

		await sleep(timing.pollMs)

		const now = fingerprint(dirs)
		const changed = changedFiles(last, now)

		if (changed.length > 0) {
			for (const file of changed) {
				writes.set(file, (writes.get(file) ?? 0) + 1)
			}

			last = now
			since = Date.now()
		}
	}
}

// What passes did, settled: first the evidence that N's passes ran (`passesRan`, which fails when they did not), then
// nothing written under `dirs` for QUIET_MS. Quiet alone passes while a pass still waits for the account's drive-write.
export async function quiet(dirs: readonly string[], passesRan: () => Promise<unknown>, timing: QuietTiming = QUIET_TIMING): Promise<void> {
	await passesRan()
	await writesSettled(dirs, timing)
}

// Where the chain's app output and the clock stand: a wait on what N does after an action is timed from here.
export interface Moment {
	at: number
	mark: number
}

export function moment(chain: Pick<Chain, "appOutput">): Moment {
	return { mark: outputMark(chain.appOutput), at: Date.now() }
}

// What a pass of N's must bring about after `from` (an edit, a syncNow, an approval): `probe` until it gives a value,
// `windowMs` from N's latest drive-write grant after `from`, up to the lock's HEAVY_WAIT_MS before any (awaitCloud).
export async function awaitN<T>(
	chain: Pick<Chain, "appOutput">,
	from: Moment,
	what: string,
	windowMs: number,
	probe: CloudWait<T>["probe"],
	options: { pollMs?: number; describe?: CloudWait<T>["describe"] } = {}
): Promise<T> {
	const arrived = await awaitCloud({
		what,
		via: { host: fileLockLog(chain.appOutput, from.mark), timing: editTiming(from.at, windowMs) },
		probe,
		...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
		...(options.describe === undefined ? {} : { describe: options.describe })
	})

	return arrived.value
}

// Every pair of `ids` idle with a pass completed at or after `since` (a launch: lastSyncedAt is the run's own).
export function firstPassesDone(
	pairs: readonly Pick<DesktopSyncPair, "id" | "phase" | "lastSyncedAt">[],
	ids: ReadonlySet<string>,
	since: number
): boolean {
	const mine = pairs.filter(pair => ids.has(pair.id))

	return mine.length === ids.size && mine.every(pair => pair.phase === "idle" && pair.lastSyncedAt !== null && pair.lastSyncedAt >= since)
}

// N's passes over `ids` after `from` done, read from the contract: every pair idle with a pass completed since then.
export async function passesAfter(chain: Chain, ids: ReadonlySet<string>, from: Moment, windowMs = SETUP_TIMEOUT_MS): Promise<string> {
	let last = ""

	await awaitN(
		chain,
		from,
		`every pair's pass after ${new Date(from.at).toISOString()}`,
		windowMs,
		async () => {
			const pairs = (await chain.syncOverview()).pairs.filter(pair => ids.has(pair.id))

			last = pairs.map(pair => `${pair.name}:${pair.phase}@${String(pair.lastSyncedAt)}`).join(", ")

			return firstPassesDone(pairs, ids, from.at) ? true : null
		},
		{ describe: () => last }
	)

	return last
}

// What shows N's launch ran its passes, read from main.log (N as the updater relaunched it runs without a debugging
// port): no acquire of drive-write still running, and either a grant at or after `since` (the cache relisted the cloud
// under it, or a pass wrote) or the host ready at or after `since` with ACQUIRE_REPORTED_MS gone by since. A launch
// whose cache is current (the drive's event id unchanged since the last app's cache saw it: sdk-rs gap-check) lists
// nothing and a pass with nothing to write takes no lock, so it logs no grant; an acquire it started and still waited
// on would be reported by then. Null until then.
export function launchEvidence(read: LockParser, since: number, now: number): string | null {
	if (read.waiting()) {
		return null
	}

	const grant = read.grants().find(at => at >= since)

	if (grant !== undefined) {
		return `N took drive-write ${String(Math.round((grant - since) / 1000))} s after its start`
	}

	const ready = read.readies().find(at => at >= since)

	return ready !== undefined && now - ready >= ACQUIRE_REPORTED_MS
		? `N's host ready ${String(Math.round((ready - since) / 1000))} s after its start and no acquire of drive-write reported running within ${String(ACQUIRE_REPORTED_MS / 1000)} s after (nothing to list)`
		: null
}

// N's launch ran its passes (launchEvidence), from main.log since N's start `since`.
export async function launchPassesRan(target: Pick<Target, "userData">, since: number): Promise<string> {
	const log = textLockLog(() => logSince(target, { size: 0 }))
	const arrived = await awaitCloud({
		what: "N's launch to run its passes (main.log: a drive-write grant, or the host ready with no acquire left running)",
		via: { host: log, timing: editTiming(since, SETUP_TIMEOUT_MS) },
		probe: () => launchEvidence(log.read(), since, Date.now()),
		pollMs: 5000
	})

	return arrived.value
}
// The pids of process lines ("pid path", DesktopOs.appProcesses).
export function pidsOf(lines: readonly string[]): number[] {
	return lines.map(line => Number.parseInt(line, 10)).filter(pid => Number.isSafeInteger(pid))
}

// After an app's main process ended: whatever of it still runs `timeoutMs` later (a helper, crash handler or
// watchdog it left) is hard-killed once `settle` resolves (what it may still write gone quiet), then must be gone within
// `timeoutMs`. Returns what lingered ("pid path"), empty when nothing did.
export async function endLeftovers(
	os: Pick<DesktopOs, "appProcesses" | "forceKill">,
	target: Target,
	settle: () => Promise<void>,
	timeoutMs: number,
	pollMs = 2000
): Promise<string[]> {
	const gone = async () => ((await os.appProcesses(target)).length === 0 ? true : null)
	const lingering = await waitFor("the old app's processes to end", timeoutMs, gone, pollMs).then(
		() => [],
		async () => os.appProcesses(target)
	)

	if (lingering.length === 0) {
		return []
	}

	await settle()
	await os.forceKill(pidsOf(lingering))
	await waitFor("the old app's processes to end after the hard kill", timeoutMs, gone, pollMs).catch(async (error: unknown) =>
		fail(`${errorMessage(error)}: ${(await os.appProcesses(target)).join("; ")}`)
	)

	return lingering
}

// How long a pair's plan may answer null (its cloud listing not converged) before that counts as a problem: an answer
// right after the pair went idle can be a resync in flight.
export const PLAN_TIMEOUT_MS = 60_000
// Reads a pair's plan (`read` gives null until the plan is the one wanted) for `timeoutMs` from the first read or from
// N's latest drive-write grant after it (`lock`: N's lock lines since its launch), open while N's acquire still runs, up
// to HEAVY_WAIT_MS (driveLock.ts planTiming). The cache lists the cloud only once N holds drive-write, and each read
// blocks until that listing converges (up to the host's own 60 s), so a grant can land inside a read that returns past
// the first deadline: the window is read from N's log after every read, not from whether N waits at that moment.
// The plan, or what N's log says of the lock when the window closed ("" for nothing) and how long it ran.
// `capMs` is HEAVY_WAIT_MS but in the harness's own tests.
export async function planWithinGrantWindow<T>(
	read: () => Promise<T | null>,
	lock: LockLog | (() => string),
	timeoutMs: number,
	pollMs: number,
	capMs = HEAVY_WAIT_MS
): Promise<{ value: T } | { note: string; waitedMs: number }> {
	const since = Date.now()
	// Output given whole (the harness's own tests): complete, its last line counts.
	const log =
		typeof lock === "function"
			? textLockLog(() => {
					const text = lock()

					return text === "" || text.endsWith("\n") ? text : `${text}\n`
				})
			: lock
	const { value, window } = await hostWindow(log, { ...planTiming(since, timeoutMs), capMs }, read, pollMs)

	if (value !== null) {
		return { value }
	}

	const waitedMs = Date.now() - since
	const seconds = (ms: number) => String(Math.round(ms / 1000))

	return {
		waitedMs,
		note: window.waiting
			? `N still waiting for drive-write after ${seconds(waitedMs)} s`
			: window.grant === null
				? ""
				: `N's latest drive-write ${seconds(window.grant - since)} s after the first read`
	}
}

// The problem with a pair's plan, null for none: a plan with an action, a held deletion, a refusal or other than
// `conflicts` conflicts, or none at all within N's grant window (planWithinGrantWindow). Every plan read is released.
export async function planProblem(
	pair: string,
	readPlan: () => Promise<DesktopSyncPlan | null>,
	release: (planId: string) => Promise<unknown>,
	conflicts: number,
	timeoutMs = PLAN_TIMEOUT_MS,
	pollMs = 2000,
	lock: LockLog | (() => string) = () => "",
	capMs = HEAVY_WAIT_MS
): Promise<string | null> {
	const read = await planWithinGrantWindow(readPlan, lock, timeoutMs, pollMs, capMs)

	if (!("value" in read)) {
		return `${pair}: no plan (the cloud side not read${read.note === "" ? "" : `; ${read.note}`})`
	}

	const plan = read.value

	await release(plan.planId)

	const { actions, heldDeletions, refused } = plan.summary

	return actions !== 0 || heldDeletions !== 0 || plan.summary.conflicts !== conflicts || refused !== null
		? `${pair}: plan ${json(plan.summary)}`
		: null
}

// A pair's activity gathered over reads, for a window longer than the app's ring (ACTIVITY_PER_PAIR entries) holds.
export interface ActivityTrail {
	// Reads the ring and merges it in (by seq); a full read reaching no further back than the last read's newest entry
	// lost what lay between, which is kept as a gap. A failed read is a gap too.
	read(): Promise<void>
	// What every read since the first one brought in, newest first.
	entries(): DesktopSyncActivity[]
	gaps(): string[]
}

// The trail starts with a read; only what is newer than that read counts. A read never throws.
export async function activityTrail(
	readRing: (limit: number) => Promise<DesktopSyncActivity[]>,
	limit = ACTIVITY_PER_PAIR
): Promise<ActivityTrail> {
	const gathered = new Map<number, DesktopSyncActivity>()
	const gaps: string[] = []
	// Awaited inside the try so a reader that throws before returning its promise is a gap too.
	const readOrGap = async () => {
		try {
			return await readRing(limit)
		} catch (error) {
			gaps.push(`an activity read failed: ${errorMessage(error)}`)

			return null
		}
	}
	// The first read's newest seq: what is at or below it predates the trail.
	const start = (await readOrGap())?.[0]?.seq ?? -1
	let newest = start

	return {
		async read() {
			const ring = await readOrGap()

			if (ring === null) {
				return
			}

			const oldest = ring.at(-1)

			if (ring.length >= limit && oldest !== undefined && oldest.seq > newest) {
				gaps.push(`activity lost between seq ${String(newest)} and ${String(oldest.seq)} (the ring overran between two reads)`)
			}

			for (const item of ring) {
				if (item.seq > start) {
					gathered.set(item.seq, item)
				}
			}

			newest = Math.max(newest, ring[0]?.seq ?? -1)
		},
		entries: () => [...gathered.values()].sort((a, b) => b.seq - a.seq),
		gaps: () => [...gaps]
	}
}

// The quit prompt main shows while busy (confirmUnload: [Quit, Cancel]).
export const BUSY_QUIT_BUTTON: MessageBoxButton = { label: DESKTOP_SHELL_STRINGS.shellBusyQuit, index: BUSY_CONFIRM_PROCEED }
// How long a quit may take before quitInstance looks for that prompt, and how long it then looks.
const QUIT_PROMPT_PROBE_MS = 15_000
const QUIT_PROMPT_TIMEOUT_MS = 20_000

export interface QuitPrompt {
	probeMs: number
	// Presses Quit on the prompt of a window of `pids`; says what it pressed, or rejects when there was none.
	answer(pids: readonly number[]): Promise<string>
	note(text: string): void
}

// How the instance a chain started ended when nobody asked it to (a crash, which a page's call only meets as a closed
// page): its exit and the first line of its crash report. Null while it runs, and for an exit with 0.
export async function unaskedEnd(
	os: Pick<DesktopOs, "crashReport">,
	target: Pick<Target, "executable">,
	launched: Launched | null
): Promise<string | null> {
	const exit = launched === null ? null : await exitWithin(launched, 0)

	if (exit === null || (exit.code === 0 && exit.signal === null)) {
		return null
	}

	const pid = launched?.child.pid
	const report = pid === undefined ? null : await os.crashReport(target.executable, pid).catch(errorMessage)

	return `${describeExit(exit)}; ${report?.split("\n")[0] ?? "no crash report"}`
}

// Quits the instance a chain started: asks its main processes to quit gracefully (DesktopOs.requestQuit) and fails on
// an unclean exit or a crash report. The launched child (the app, its AppImage runtime or the wrapper it was started
// through) must exit with 0 and no signal when it still runs at the quit; when it has already exited and no main process
// is left, an exit other than that fails too. A child that exited cleanly long ago (an update or relaunch started the
// running app) is not this instance's. Where the quit closes the window (Windows), main asks first while it is busy (a
// sync pass running, say: quitConfirm.ts) and blocks on that prompt: `prompt` answers it Quit, as a user does, once the
// app has not gone within its probe, and notes what it did.
export async function quitInstance(
	os: Pick<DesktopOs, "crashReport" | "requestQuit">,
	target: Pick<Target, "executable" | "mainProcesses">,
	launched: Launched | null,
	what: string,
	attach: (file: string, text: string) => void,
	output: () => string,
	timeoutMs = EXIT_TIMEOUT_MS,
	pollMs = 1000,
	prompt: QuitPrompt | null = null
): Promise<void> {
	const pids = (await target.mainProcesses()).map(item => item.pid)
	const running = launched !== null && (await exitWithin(launched, 0)) === null

	if (pids.length === 0 && running) {
		fail(`${what}: the launched instance is running but no main process is visible`)
	}

	const evidence = async (extra: readonly number[] = []): Promise<string[]> => {
		const cores: string[] = []

		for (const pid of [...pids, ...extra.filter(pid => !pids.includes(pid))]) {
			const report = await os.crashReport(target.executable, pid)

			if (report !== null) {
				cores.push(report.slice(0, report.indexOf("\n")))
				attach(`core-${String(pid)}.txt`, report)
			}
		}

		attach("output.log", output())

		return cores
	}
	const unclean = (exit: Exit | null) => exit === null || exit.code !== 0 || exit.signal !== null

	if (launched !== null && !running && pids.length === 0) {
		const exit = await launched.exited

		if (unclean(exit)) {
			const cores = await evidence(launched.child.pid === undefined ? [] : [launched.child.pid])

			fail(`${what} had already exited, not gracefully: ${json(exit)}${cores.length > 0 ? ` (${cores.join(", ")})` : ""}`)
		}
	}

	await os.requestQuit(pids)

	if (prompt !== null && pids.length > 0) {
		const gone =
			launched !== null && running
				? (await exitWithin(launched, prompt.probeMs)) !== null
				: await waitFor(
						`${what} to exit`,
						prompt.probeMs,
						async () => ((await target.mainProcesses()).length === 0 ? true : null),
						pollMs
					).catch(onTimeout(false))

		if (!gone) {
			prompt.note(await prompt.answer(pids).catch((error: unknown) => `no quit prompt answered: ${errorMessage(error)}`))
		}
	}

	if (launched !== null && running) {
		const exit = await exitWithin(launched, timeoutMs)

		if (unclean(exit)) {
			const cores = await evidence()

			fail(`${what} did not quit gracefully: ${json(exit)}${cores.length > 0 ? ` (${cores.join(", ")})` : ""}`)
		}
	}

	await waitFor(`${what} to exit`, timeoutMs, async () => ((await target.mainProcesses()).length === 0 ? true : null), pollMs)

	const cores = await evidence()

	if (cores.length > 0) {
		fail(`${what} crashed while quitting: ${cores.join(", ")}`)
	}
}

// A contract result's value; anything but { ok: true, value } fails, named, with what came back.
export function ok<T>(what: string, result: DesktopSyncResult<T> | DesktopMountsResult<T>): T {
	const shaped: unknown = result

	if (typeof shaped !== "object" || shaped === null || !("ok" in shaped) || typeof shaped.ok !== "boolean") {
		fail(`${what}: not a result: ${json(shaped)}`)
	}

	if (!result.ok) {
		fail(`${what}: ${json(result.error)}`)
	}

	if (!("value" in result)) {
		fail(`${what}: ok without a value`)
	}

	return result.value
}

// Every path below `root` with its size, sorted; to show what stays behind.
export function inventory(root: string): string {
	const lines: string[] = []
	const walk = (dir: string) => {
		for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
			const full = path.join(dir, entry.name)

			if (entry.isDirectory()) {
				lines.push(`${path.relative(root, full)}/`)
				walk(full)
			} else {
				lines.push(`${path.relative(root, full)} ${String(statSync(full, { throwIfNoEntry: false })?.size ?? 0)}`)
			}
		}
	}

	walk(root)

	return lines.sort().join("\n") || "(empty)"
}

// Once the budget ran out: how long the evidence may take, then the cleanup. The process table takes at most a minute
// of its own (processTable). Whatever is still pending then is left: the run exits before the step's deadline
// (E2E_STEP_DEADLINE_MINUTES, scripts/ci/deepSession.sh), so the workflow's evidence upload still runs.
export const WATCHDOG_EVIDENCE_MS = 60_000
export const WATCHDOG_CLEANUP_MS = 2 * 60 * 1000

// The chain's whole budget (E2E_CHAIN_BUDGET_MINUTES, below the workflow step's timeout): once it is spent, the
// evidence so far is written and the run fails by name, instead of the step being cut off with nothing kept. In order:
// the machine's process table, `evidence`, the failing check, `cleanup`, the findings, the exit; the evidence and the
// cleanup are each given a bound (a stalled page or a hung uninstaller never holds the exit). It fires only while the
// event loop runs, so every wait in a chain is asynchronous and every synchronous command bounded. Undefined without a
// budget; the caller clears it.
export function budgetWatchdog(
	name: string,
	findings: Findings,
	{ evidence, cleanup }: { evidence?: () => Promise<unknown>; cleanup: () => Promise<unknown> }
): NodeJS.Timeout | undefined {
	const budgetMinutes = Number(process.env["E2E_CHAIN_BUDGET_MINUTES"] ?? "") || 0
	const bounded = (what: string, timeoutMs: number, step: () => Promise<unknown>) =>
		within(`the watchdog's ${what}`, timeoutMs, step()).catch((error: unknown) =>
			console.error(`::error::${name}: ${errorMessage(error)}`)
		)

	return budgetMinutes > 0
		? setTimeout(() => {
				void (async () => {
					console.error(`::error::${name}: the chain's ${String(budgetMinutes)}-minute budget ran out`)

					const processes = await processTable()

					console.log(`the processes when the budget ran out:\n${processes}`)
					findings.attach(`${name}-processes.txt`, processes)
					await bounded("evidence", WATCHDOG_EVIDENCE_MS, async () => evidence?.())
					await findings.check(`the chain finished within its ${String(budgetMinutes)}-minute budget`, () => fail("it did not"))
					await bounded("cleanup", WATCHDOG_CLEANUP_MS, cleanup)

					try {
						findings.finish()
					} finally {
						process.exit(1)
					}
				})()
			}, budgetMinutes * 60_000)
		: undefined
}

export interface Chain {
	readonly name: string
	readonly target: Target
	readonly work: string
	readonly artifacts: string
	readonly credentials: Credentials
	readonly remote: HarnessRemote
	// The run's handed session, which seeds the app when this chain does not sign in through its form.
	readonly client: StringifiedClient
	// Through the form, or seeded (the plan's choice for this entry and chain).
	readonly signIn: SignIn
	readonly findings: Findings
	readonly cloud: Cloud
	readonly os: DesktopOs
	// This chain's directories: in the cloud (relative to the drive root) and on disk.
	readonly cloudDir: string
	readonly localDir: string
	// Chromium's logging and the app's stdout and stderr of every launch.
	readonly appOutput: string
	// appOutput's size and the clock when the last connect() launched.
	launchMark: number
	launchedAt: number
	launched: Launched | null
	// A command 4.x is started through on the next connect() (the offline spike's group), null for none.
	launchVia: readonly string[] | null
	renderer: Renderer | null
	signedIn: boolean
	// A value never to appear in a log or artifact from here on.
	secret(value: string): void
	userData(...parts: string[]): string
	page(): Page
	syncOverview(): Promise<DesktopSyncOverview>
	mountsOverview(): Promise<DesktopMountsOverview>
	// Launches 4.x with its debugging port, on the feed that offers no update (update.ts noUpdateFeed), and connects to
	// its page; a launch that shows no page (startMinimized) gets a second instance, which shows the window, sent once
	// more when no page follows. Returns whether it started hidden. `extra` reaches this launch only.
	connect(extra?: LaunchExtra): Promise<boolean>
	// Asks 4.x's main processes to quit gracefully, failing on an unclean exit or a crash report: as the OS does
	// (DesktopOs.requestQuit: a SIGTERM ends the app without asking), or with `by` "user" as a user's quit does
	// (the page's quit, which asks first while anything runs).
	quit(what: string, by?: "os" | "user"): Promise<void>
	// A step that leaves a session behind on failure signs out through the page first.
	signedOutOnFailure(step: () => Promise<void>): Promise<void>
	// Before the sign-out, signed in: main.log as it is (the sign-out deletes it) and the witness.
	beforeSignOut(): Promise<SignOutWitness>
	// After a sign-out with the drive idle and the host running (src/main/signOut.ts): the user's sync and drive data,
	// the stash, the PIN record and the logs gone, and the marker left for the browser profile.
	signOutWiped(witness: SignOutWitness): Promise<string>
	// With the app quit after its sign-out: one launch, which deletes the browser profile before ready, to its sign-in
	// screen, the marker gone and the page without the value stored before the sign-out. The profile's files are left
	// alone while it runs (Windows refuses to open what Chromium holds).
	profileWipedOnLaunch(): Promise<string>
	// Once that launch quit: none of the profile's entries is the one from before it, and no profile file holds the
	// witness's value or `oldValues`.
	profileHoldsNoOldValue(witness: SignOutWitness, oldValues?: readonly string[]): string
	// Deep jobs that sign in through a form do so some seconds apart (the plan's per-entry offset); logins are
	// rate-limited.
	stagger(): Promise<void>
	// The local snapshot of a pair root, the engine's bin left out.
	snapshotOf(name: string): Promise<Snapshot>
	rootOf(name: string): string
	// No transfer in any pair's activity but the `allowed` ("<pair>:<kind>:<relPath>"), and every plan empty but for
	// exactly the held `conflicts` per pair name. With `since` (epoch ms), only the activity from then on counts. A pair
	// with a trail (by pair id) is read through it: what the trail gathered counts, and so does a gap in it.
	quietActivity(
		pairs: readonly { name: string; id: string }[],
		allowed: ReadonlySet<string>,
		conflicts?: Readonly<Record<string, number>>,
		since?: number,
		trails?: ReadonlyMap<string, ActivityTrail>
	): Promise<string>
	// The update scenario with the chain's hooks, then evidence, cleanup and the findings.
	run(options: Omit<UpdateOptions, "hooks">, hooks: Omit<UpdateHooks, "beforeReset">): Promise<void>
}

export async function openChain(name: string, options: Pick<UpdateOptions, "target" | "work" | "arch">, artifacts: string): Promise<Chain> {
	const { target, work } = options

	const os = osFor(target)

	const credentials = takeCredentials()
	const { client, remote } = harnessSession()
	const secrets = [credentials.email, credentials.password, ...secretsOf(remote)]
	const findings = createFindings(name, artifacts, text => redactor(secrets)(text))
	const cloud = await openCloud(remote, work)

	await os.prepare()

	const entry = `${target.platform}-${options.arch}-${target.format}`
	const localDir = path.join(homedir(), "FilenE2E", path.posix.basename(runDir()), name)
	const userData = (...parts: string[]) => path.join(target.userData, ...parts)
	const appOutput = path.join(work, `${name}-app-output.log`)

	// The profile's entries as they were before the launch after a sign-out, and when it started.
	let profileBefore: { at: number; entries: Map<string, ReturnType<typeof identity>> } | undefined

	const chain: Chain = {
		name,
		target,
		work,
		artifacts,
		credentials,
		remote,
		client,
		signIn: signInMode(),
		findings,
		cloud,
		os,
		cloudDir: `${runDir()}/${entry}/${name}`,
		localDir,
		appOutput,
		launchMark: 0,
		launchedAt: 0,
		launched: null,
		launchVia: null,
		renderer: null,
		signedIn: false,
		secret(value) {
			secrets.push(value)
			mask([value])
		},
		userData,
		page: () => chain.renderer?.page ?? fail("no page connected"),
		syncOverview: () => desktop<DesktopSyncOverview>(chain.page(), "window.desktop.sync.overview()"),
		mountsOverview: () => desktop<DesktopMountsOverview>(chain.page(), "window.desktop.mounts.overview()"),
		rootOf: pair => path.join(localDir, pair),
		snapshotOf: pair => localSnapshot(path.join(localDir, pair), { skip: relPath => relPath === BIN_DIR }),

		async connect(extra) {
			mkdirSync(work, { recursive: true })

			chain.launchMark = outputMark(appOutput)
			chain.launchedAt = Date.now()

			const startLog = logMark(target)
			const feed = await noUpdateFeed(target, work)
			const launched = await launchDebuggable(target, false, appOutput, chain.launchVia ?? undefined, {
				...extra,
				env: { [TEST_FEED_ENV]: feed.url, ...extra?.env }
			})

			chain.launched = launched

			const pageUp = async () => (await listTargets(launched.debugPort))?.some(item => item.url.startsWith(APP_ORIGIN)) === true
			const decided = await waitFor(
				"a page or main.log's start decision",
				HIDDEN_PROBE_MS,
				async () => {
					const decision = startDecision(await pageUp(), logSince(target, startLog))

					// Shown at start: its page follows (connectRenderer waits for it), no second instance.
					return decision === "shown" ? "page" : decision
				},
				1000
			).catch(onTimeout(null))
			const shown = decided === "page"

			if (decided === null) {
				findings.info(
					`${name} launch's window`,
					`no page and no start decision in main.log within ${String(HIDDEN_PROBE_MS / 1000)} s (a build without the line): counted as started hidden (targets: ${await targetsNote(launched.debugPort)})`
				)
			}

			if (!shown) {
				const exit = await exitWithin(launched, 0)

				if (exit !== null) {
					fail(`the launch exited before its debugging port answered, handed to an instance still running: ${json(exit)}`)
				}

				// The single-instance lock hands the second launch to the first, which shows its window. An AppImage's second
				// runtime would extract to the running one's $TMPDIR/appimage_extracted_<digest> (same file, same digest) and
				// delete it once its app hands over and exits, taking the running app's files (rclone among them) with it: it
				// gets a TMPDIR of its own. The lock is found through userData, never TMPDIR.
				const secondInstance = () =>
					target.launch(
						target.format === "AppImage"
							? { ...process.env, TMPDIR: mkdtempSync(path.join(work, "second-instance-")) }
							: { ...process.env }
					)

				secondInstance()

				// Sent once more when no page follows: main.log then tells whether either reached the running instance.
				const paged = await waitFor(
					"a page after the second instance",
					HIDDEN_PROBE_MS,
					async () => ((await pageUp()) ? true : null),
					1000
				).catch(onTimeout(false))

				if (!paged) {
					findings.info(
						`${name} second instance sent again`,
						`no page ${String(HIDDEN_PROBE_MS / 1000)} s after the second instance (targets: ${await targetsNote(launched.debugPort)})`
					)
					secondInstance()
				}
			}

			chain.renderer = await connectRenderer(launched.debugPort, APP_ORIGIN, START_TIMEOUT_MS, note =>
				findings.info(`${name} the page connected on a second try`, note)
			)

			return !shown
		},

		async quit(what, by = "os") {
			const renderer = chain.renderer

			chain.renderer = null

			const asked: Pick<DesktopOs, "crashReport" | "requestQuit"> =
				by === "os"
					? os
					: {
							...os,
							requestQuit: async () => {
								const page = renderer?.page ?? fail(`${what}: no page to quit through`)

								// Sent after the evaluate answered: the quit's busy box blocks main, which relays the answer.
								await page.evaluate("setTimeout(() => window.desktop.app.quit())")
								await renderer?.browser.close().catch(() => undefined)
							}
						}

			if (by === "os") {
				await renderer?.browser.close().catch(() => undefined)
			}

			// Only the window's close can meet the busy prompt: a SIGTERM ends the app without asking, and a page quit's
			// caller answers it itself.
			const answerBox = by === "os" && target.platform === "win" ? os.answerMessageBox : undefined
			const prompt: QuitPrompt | null =
				answerBox === undefined
					? null
					: {
							probeMs: QUIT_PROMPT_PROBE_MS,
							answer: pids =>
								answerBox(
									BUSY_QUIT_BUTTON,
									pids,
									QUIT_PROMPT_TIMEOUT_MS,
									path.join(artifacts, `${name}-${what}-quit-prompt`)
								),
							note: text => findings.info(`${what} quit prompt`, text)
						}

			await quitInstance(
				asked,
				target,
				chain.launched,
				what,
				(file, text) => findings.attach(`${name}-${what}-${file}`, text),
				() => tail(appOutput, 3000),
				EXIT_TIMEOUT_MS,
				1000,
				prompt
			)
			chain.launched = null
		},

		async signedOutOnFailure(step) {
			try {
				await step()
			} catch (error) {
				if (chain.signedIn && chain.renderer !== null) {
					// The sign-out deletes the logs: the app's side of the failure is kept first.
					findings.attach(`${name}-main-before-failure-sign-out.log`, tail(userData("logs", "main.log"), 100_000))
					await findings.check("sign out after the failure", () =>
						signOut(chain.page(), findings, credentials.email, artifacts, name)
					)
				}

				throw error
			}
		},

		async beforeSignOut() {
			const log = tail(userData("logs", "main.log"), 100_000)

			findings.attach(`${name}-main-before-sign-out.log`, log)

			const startLine =
				log
					.split("\n")
					.findLast(line => / starting \(Electron /.test(line))
					?.trim() ?? fail("main.log has no starting line before the sign-out")
			const sentinel = randomBytes(16).toString("hex")

			await chain.page().evaluate(([key, value]) => localStorage.setItem(key, value), [PROFILE_SENTINEL_KEY, sentinel] as const)

			return { startLine, sentinel }
		},

		async signOutWiped(witness) {
			const userDirs = (root: string) =>
				existsSync(userData(root))
					? readdirSync(userData(root), { withFileTypes: true })
							.filter(entry => entry.isDirectory())
							.map(entry => `${root}/${entry.name}`)
					: []
			// The logs directory goes last; the file log may start a new main.log after it, never with this launch's start.
			const oldLog = () => existsSync(userData("logs")) && tail(userData("logs", "main.log"), 100_000).includes(witness.startLine)
			const left = () => [
				...userDirs("sync-engine"),
				...userDirs("mounts"),
				...SIGN_OUT_FILES.filter(file => existsSync(userData(file))),
				...(oldLog() ? ["logs (this launch's main.log)"] : [])
			]

			await waitFor("the sign-out to delete the user's data", SETUP_TIMEOUT_MS, () => (left().length === 0 ? true : null)).catch(
				(error: unknown) => fail(`${errorMessage(error)}; left: ${left().join(", ")}`)
			)

			const marker = readJson(userData("signOut.pending"))

			if (typeof marker !== "object" || marker === null || !("profile" in marker) || marker.profile !== true) {
				fail(`signOut.pending does not list the browser profile: ${json(marker)}`)
			}

			return "sync-engine and mounts hold no user directory; lock.vault, migration.stash and the logs gone; signOut.pending lists the profile"
		},

		async profileWipedOnLaunch() {
			profileBefore = { at: Date.now(), entries: new Map(PROFILE_ENTRIES.map(entry => [entry, identity(userData(entry))])) }

			await chain.connect()
			await chain.page().getByText("Sign in to Filen").waitFor({ state: "visible", timeout: START_TIMEOUT_MS })
			await waitFor("signOut.pending to be removed", SETUP_TIMEOUT_MS, () => (existsSync(userData("signOut.pending")) ? null : true))

			if (!tail(userData("logs", "main.log"), 4000).includes("sign-out: browser profile deleted")) {
				fail("main.log does not log the browser profile's deletion")
			}

			if ((await chain.page().evaluate(key => localStorage.getItem(key), PROFILE_SENTINEL_KEY)) !== null) {
				fail("the page's localStorage still has the value stored before the sign-out")
			}

			return "signOut.pending gone; main.log logs the deletion; localStorage without the old value"
		},

		profileHoldsNoOldValue(witness, oldValues = []) {
			const before = profileBefore ?? fail("the profile was not recorded before the launch")
			const kept = [...before.entries].filter(([entry, old]) => {
				const now = identity(userData(entry))

				return old !== null && now !== null && now.ino === old.ino && now.birthtimeMs <= before.at
			})

			if (kept.length > 0) {
				fail(`not deleted: ${kept.map(([entry]) => entry).join(", ")}`)
			}

			const held = PROFILE_ENTRIES.flatMap(entry =>
				filesHolding(userData(entry), [witness.sentinel, ...oldValues]).map(file => path.join(entry, file))
			)

			if (held.length > 0) {
				fail(`old values left in ${held.join(", ")}`)
			}

			const existed = [...before.entries].filter(([, old]) => old !== null).length

			return `${String(existed)} profile entries deleted (recreated ones are new); no profile file holds a value from before the sign-out`
		},

		async stagger() {
			const seconds = Math.min(Number(process.env["E2E_STAGGER_SECONDS"] ?? "0") || 0, STAGGER_MAX_S)

			if (seconds > 0) {
				console.log(`waiting ${String(seconds)} s before the sign-in (stagger)`)
				await sleep(seconds * 1000)
			}
		},

		async quietActivity(pairs, allowed, conflicts = {}, since = 0, trails) {
			const problems: string[] = []
			const lock = fileLockLog(appOutput, chain.launchMark)

			for (const pair of pairs) {
				const trail = trails?.get(pair.id)

				await trail?.read()

				const activity =
					trail?.entries() ??
					(await desktop<DesktopSyncActivity[]>(
						chain.page(),
						`window.desktop.sync.activity(${json(pair.id)}, ${String(ACTIVITY_PER_PAIR)})`
					))

				problems.push(
					...(trail?.gaps() ?? []).map(gap => `${pair.name}: ${gap}`),
					...activity
						.filter(
							item =>
								item.at >= since &&
								TRANSFER_KINDS.has(item.kind) &&
								!allowed.has(`${pair.name}:${item.kind}:${item.relPath ?? ""}`)
						)
						.map(item => `${pair.name}: ${item.kind} ${item.relPath ?? ""}`)
				)

				const problem = await planProblem(
					pair.name,
					async () =>
						ok(
							"plan",
							await desktop<DesktopSyncResult<DesktopSyncPlan | null>>(
								chain.page(),
								`window.desktop.sync.plan(${json(pair.id)})`
							)
						),
					planId => desktopCall(chain.page(), `window.desktop.sync.releasePlan(${json(planId)})`),
					conflicts[pair.name] ?? 0,
					PLAN_TIMEOUT_MS,
					2000,
					lock
				)

				if (problem !== null) {
					problems.push(problem)
				}
			}

			if (problems.length > 0) {
				fail(problems.join("; "))
			}

			return "no unexpected transfer activity; every plan empty"
		},

		async run(updateOptions, hooks) {
			const beforeReset = async (): Promise<void> => {
				findings.attach(`${name}-main.log`, tail(userData("logs", "main.log"), 1000))
				findings.attach(`${name}-output.log`, tail(appOutput, 3000))

				const end = await unaskedEnd(os, target, chain.launched)

				if (end !== null) {
					findings.info("the app ended without being asked to", end)
				}

				await os.screenDump(path.join(artifacts, `${name}-last-screen.png`))
				await chain.renderer?.browser.close().catch(() => undefined)
			}

			// A quarantined app would meet Gatekeeper's first-launch prompt, which no user of an installed app sees.
			const unquarantined = async (when: string): Promise<void> => {
				const quarantine = os.quarantine

				if (quarantine !== undefined) {
					await findings.check(`the app carries no quarantine (${when})`, async () => {
						const attribute = await quarantine(target)

						if (attribute !== null) {
							fail(`quarantined: ${attribute}`)
						}

						return "no com.apple.quarantine attribute"
					})
				}
			}

			const watchdog = budgetWatchdog(name, findings, {
				evidence: () => beforeReset().catch(() => undefined),
				cleanup: () => cloud.purge(chain.cloudDir).catch(() => undefined)
			})

			try {
				await runUpdate({
					...updateOptions,
					hooks: {
						...hooks,
						beforeReset,
						// The update fault launch's checks and its graceful quit (e2e/updateFaults.ts).
						findings,
						stopFaultLaunch: pids => os.requestQuit(pids),
						beforeUpdate: async () => {
							await unquarantined("installed, before its first launch")
							await hooks.beforeUpdate()
						},
						afterUpdate: async () => {
							await unquarantined("after the update")
							await hooks.afterUpdate()
						}
					}
				})
			} catch (error) {
				await findings.check("the chain ran to the end", () => fail(errorMessage(error)))
			} finally {
				clearTimeout(watchdog)
				await cloud.purge(chain.cloudDir).catch((error: unknown) => console.log(`cleanup: ${errorMessage(error)}`))
			}

			findings.finish()
		}
	}

	return chain
}
