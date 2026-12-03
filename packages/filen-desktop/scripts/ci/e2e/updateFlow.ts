import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { TEST_UPDATE_CHECK_INTERVAL_MS } from "../../../src/main/updater.ts"
import { parseFeed } from "../../feed.ts"
import { STEP_MINUTES } from "../e2ePlan.ts"
import {
	errorMessage,
	fail,
	holds,
	powershellArgs,
	powershellBounded,
	powershellEnv,
	runBounded,
	section,
	startXvfb,
	TestFailure,
	waitFor,
	type FeedRequest
} from "../support.ts"
import { type AppProcess, type Target, updateFileFor, WINDOWS_MAIN_PROCESS_QUERY, windowsMainProcesses } from "../targets.ts"
import { createFindings, type Findings } from "./findings.ts"
import { visibleWindowsOf } from "./linux.ts"
import { osFor } from "./os.ts"
import { startR2Feed, type R2FeedServer } from "./r2Feed.ts"
import {
	describeProcesses,
	INSTALL_START_TIMEOUT_MS,
	installFrom,
	processesAt,
	sameVersion,
	START_TIMEOUT_MS,
	startedVersions,
	tail,
	TEST_FEED_ENV,
	TEST_FEED_LOG,
	TEST_UPDATE_INSTALL_ENV,
	type UpdateOptions
} from "./update.ts"
import { installerProcesses, logMark, logSince, type LogMark } from "./updateFaults.ts"

// Scenario update-flow (install depth, nothing signed in): N-1 against the release Worker's feed (r2Feed.ts) while the
// pointer moves as a rollout moves it, with the update installed only on quit (TEST_UPDATE_INSTALL_ENV=quit). Each step
// is one check:
//
//   U0   N-1 installed, its staging id seeded (SEEDED_UPDATER_ID, 75 % into the rollout), launched on a pointer at 0 %
//   U1   two checks at 0 % fetch manifests only
//   U2   two checks at 50 % fetch nothing of the update (the seeded id is outside it)
//   U3   at 100 % the update downloads, is ready and the tray offers the restart
//   U4   the window brought up by a second launch shows the reminder (brought forward from outside if it did not take
//        focus), once: a second show within the day shows none
//   U5   a check while the update waits fetches manifests only
//   U6   (Windows, Linux) back to 0 %: the waiting update is withdrawn, a quit installs nothing, N-1 relaunches
//   U7   (Windows, Linux) back to 100 %: ready again; single ranges or one full download, which is recorded
//   U9   a quit installs N without relaunching it; the harness's launch runs N
//   U10  (unsigned Windows, AppImage) a fresh N-1 with N waiting: a newer release (N's files re-versioned) replaces it,
//        and a quit installs that one
//   U8   judged last, over the whole run: the app never started itself. The install's main processes are sampled every
//        SAMPLE_MS; each must be one a harness launch started (none may run before it), and each launch's must run
//        until the harness quit it.
//
// The app's side: the "updater: " lines src/main/index.ts and updater.ts log. The scenario ends itself DEADLINE_MS in,
// so its findings and logs are kept before the workflow step's timeout.
//
//   node scripts/ci/e2e.ts --scenario update-flow ... (see e2e.ts)

// electron-updater's staging id: bytes 12-15 (0xc0000000) put it at 75 % of the rollout, outside 50 %.
export const SEEDED_UPDATER_ID = "00000000-0000-4000-8000-0000c0000000"

// Every wait for a check: at most three test intervals.
const CHECKS_MS = 3 * TEST_UPDATE_CHECK_INTERVAL_MS
// Until a download is ready: its checks, then the download and its verification (Squirrel's staging on macOS).
const DOWNLOAD_MS = CHECKS_MS + INSTALL_START_TIMEOUT_MS
// How long the app's batched log writes and a check's follow-up requests may take to show.
const SETTLE_MS = 10_000
const EXIT_TIMEOUT_MS = 2 * 60 * 1000
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000
const SECOND_LAUNCH_MS = 60_000
const ALIVE_MS = 20_000
// How long U4 waits for the reminder after a second launch before bringing the window forward itself.
const REMINDER_MS = 15_000
const SAMPLE_MS = 2000
const TOOL_TIMEOUT_MS = 60_000
// The scenario's own end, ahead of the step's timeout (STEP_MINUTES.updateFlow), leaving time for the reset and the
// findings.
const DEADLINE_MS = (STEP_MINUTES.updateFlow - 10) * 60 * 1000
// How long the reset waits after the deadline for the scenario to stop and any installer it started to end.
const STOP_WAIT_MS = 3 * 60 * 1000
// electron-updater's own lines (through the app's "updater: " logger) once it installs on quit.
const ENGINE_INSTALL_LOGS = ["Auto install update on quit", "Install: isSilent"]
const NOT_ON_QUIT_LOG = "Update will not be installed on quit"

const readyLog = (version: string) => `updater: ${version} is ready to install`
const trayLog = (version: string) => `updater: tray offers restart to ${version}`
const reminderLog = (version: string) => `updater: reminder shown for ${version}`
const quitInstallLog = (version: string) => `updater: install on quit of ${version}`
const withdrawnLog = (version: string) => `updater: ${version} was withdrawn from the feed`
const startedLog = (version: string) => ` INFO Filen ${version} starting (`

export type UpdateFlowOptions = Omit<UpdateOptions, "scenario" | "hooks" | "prevDir" | "prevVersion"> & {
	scenario: "update-flow"
	prevDir: string
	prevVersion: string
	artifacts: string
}

function isFile(request: FeedRequest, file: string): boolean {
	return request.path === file || request.path.endsWith(`/${file}`)
}

// Only manifests were asked for: no artifact (an update file, a blockmap) was requested, so none of its bytes served.
export function manifestOnly(requests: readonly FeedRequest[]): boolean {
	return requests.every(request => request.path.endsWith(".yml"))
}

// The bytes the feed sent of `file`, over every request for it.
export function artifactBytes(requests: readonly FeedRequest[], file: string): number {
	return requests.filter(request => isFile(request, file)).reduce((sum, request) => sum + request.bytes, 0)
}

// No request for `file` asked for more than one byte range.
export function singleRangeOnly(requests: readonly FeedRequest[], file: string): boolean {
	return requests
		.filter(request => isFile(request, file))
		.every(request => request.range === undefined || /^bytes=[^,]*$/.test(request.range.trim()))
}

// The stable release above `version` (a prerelease of X.Y.Z included): X.Y.(Z+1).
export function nextRelease(version: string): string {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? fail(`${version} is not a semver version`)

	return `${match[1] ?? ""}.${match[2] ?? ""}.${String(Number(match[3]) + 1)}`
}

export interface Sighting {
	first: number
	last: number
}

// Main processes the app started itself: neither one a harness launch started (`instances`) nor one seen only while
// the harness was launching something (`launches`: a second launch's process, gone once it handed over).
export function unexplainedPids(
	seen: ReadonlyMap<number, Sighting>,
	instances: ReadonlySet<number>,
	launches: readonly { from: number; to: number }[]
): number[] {
	return [...seen]
		.filter(([pid, { first, last }]) => !instances.has(pid) && !launches.some(launch => first >= launch.from && last <= launch.to))
		.map(([pid]) => pid)
}

function count(text: string, needle: string): number {
	return text.split(needle).length - 1
}

function describeRequests(requests: readonly FeedRequest[]): string {
	return (
		requests
			.map(
				request =>
					`${String(request.status)} ${request.path} ${String(request.bytes)}${request.range === undefined ? "" : ` ${request.range}`}`
			)
			.join("; ") || "none"
	)
}

interface Flow {
	options: UpdateFlowOptions
	target: Target
	findings: Findings
	feed: R2FeedServer
	updateFile: string
	env: NodeJS.ProcessEnv
	// The launches' stdout and stderr.
	output: string
	// The harness's latest launch as spawned: how it ended is told when a quit left no trace in main.log.
	launched: ChildProcess | null
	// The running N-1's main processes (the harness's latest launch, until it asks it to quit); empty while none runs.
	instance: number[]
	// Every main process a harness launch started, and that launch's ordinal for the report.
	instances: Map<number, number>
	launchCount: number
	// Every main process seen at the install, when first and last.
	seen: Map<number, Sighting>
	// When the harness was launching a second instance, which hands over and exits.
	launches: { from: number; to: number }[]
	// What broke "never restarts": a launch's main process gone before the harness quit it, or one running before a
	// harness launch.
	gone: string[]
	// When `instance` was last set: a listing begun before then cannot show it.
	instanceSince: number
	// Aborted at the scenario's deadline: every wait and launch stops at its next look.
	signal: AbortSignal
}

function live(flow: Flow): void {
	if (flow.signal.aborted) {
		throw new TestFailure("stopped: the scenario's deadline passed")
	}
}

// Records a listing of the install's main processes, begun at `startedAt` and complete at `at`; the running launch's
// must be in it.
function record(flow: Flow, running: readonly AppProcess[], at: number, when: string, startedAt = at): void {
	for (const entry of running) {
		flow.seen.set(entry.pid, { first: flow.seen.get(entry.pid)?.first ?? at, last: at })
	}

	if (startedAt < flow.instanceSince) {
		return
	}

	const missing = flow.instance.filter(pid => !running.some(entry => entry.pid === pid))

	if (missing.length > 0) {
		flow.gone.push(`${when}: pid ${missing.join(", ")} gone (running: ${describeProcesses(running)})`)
		// Told once.
		flow.instance = flow.instance.filter(pid => !missing.includes(pid))
	}
}

async function observe(flow: Flow, step: string): Promise<void> {
	record(flow, await processesAt(flow.target), Date.now(), `after ${step}`)
}

const SAMPLE_END = "--sample--"
// A listing that failed (the query's or ps's error): skipped, never read as no process running.
const SAMPLE_FAILED = "--sample-failed--"

// One long-lived lister per run, printing the install's main processes and SAMPLE_END every SAMPLE_MS (a PowerShell loop
// on Windows, with no process per sample; a shell loop forking ps and sleep on macOS), read line by line: no harness
// command per sample and nothing echoed to the job log. Linux reads /proc in-process. Stops with the returned function.
function startSampler(flow: Flow): () => void {
	const { target } = flow

	if (target.platform === "linux") {
		const timer = setInterval(() => {
			const at = Date.now()

			processesAt(target)
				.then(found => record(flow, found, at, `at ${new Date(at).toISOString()}`))
				.catch((error: unknown) => console.log(`sampling main processes: ${errorMessage(error)}`))
		}, SAMPLE_MS)

		return () => {
			clearInterval(timer)
		}
	}

	const lister =
		target.platform === "win"
			? spawn(
					"powershell.exe",
					powershellArgs(
						`while ($true) { try { $ErrorActionPreference = 'Stop'; ${WINDOWS_MAIN_PROCESS_QUERY} } catch { '${SAMPLE_FAILED}' }; '${SAMPLE_END}'; Start-Sleep -Milliseconds ${String(SAMPLE_MS)} }`
					),
					{ env: powershellEnv(), stdio: ["ignore", "pipe", "ignore"] }
				)
			: spawn(
					"/bin/sh",
					[
						"-c",
						`while :; do ps -axo pid=,comm= || echo ${SAMPLE_FAILED}; echo ${SAMPLE_END}; sleep ${String(SAMPLE_MS / 1000)}; done`
					],
					{
						stdio: ["ignore", "pipe", "ignore"]
					}
				)
	const parse = (listing: string): AppProcess[] => {
		if (target.platform === "win") {
			const executable = target.executable.toLowerCase()

			return windowsMainProcesses(listing).filter(entry => entry.path.toLowerCase() === executable)
		}

		return listing
			.split("\n")
			.map(line => /^\s*(\d+)\s+(.+?)\s*$/.exec(line))
			.filter(match => match !== null && match[2] === target.executable)
			.map(match => ({ pid: Number(match?.[1]), path: match?.[2] ?? "" }))
	}
	let stopped = false
	let failedSamples = 0
	let lines: string[] = []
	// A listing starts after the previous one ended.
	let startedAt = Date.now()

	createInterface({ input: lister.stdout }).on("line", line => {
		if (line.trim() !== SAMPLE_END) {
			lines.push(line)

			return
		}

		const at = Date.now()

		if (lines.some(entry => entry.trim() === SAMPLE_FAILED)) {
			failedSamples++
			console.log(`sampling main processes failed at ${new Date(at).toISOString()}; that listing is skipped`)
		} else {
			record(flow, parse(lines.join("\n")), at, `at ${new Date(at).toISOString()}`, startedAt)
		}

		lines = []
		startedAt = at
	})
	lister.once("error", error => {
		flow.gone.push(`the process sampler failed: ${errorMessage(error)}`)
	})
	lister.once("exit", code => {
		if (!stopped) {
			flow.gone.push(`the process sampler ended (exit ${String(code)}): the run is not watched from then on`)
		}
	})

	return () => {
		stopped = true
		lister.kill()

		if (failedSamples > 0) {
			console.log(`${String(failedSamples)} process samples failed and were skipped`)
		}
	}
}

function seedUpdaterId(target: Target): void {
	mkdirSync(target.userData, { recursive: true })
	writeFileSync(path.join(target.userData, ".updaterId"), SEEDED_UPDATER_ID)
}

// Launches the installed app (N-1 unless `version` says otherwise) with the scenario's environment; resolves with its
// main processes once it logged its start and, for N-1, took the test feed.
async function launchApp(flow: Flow, version: string): Promise<number[]> {
	const { target } = flow

	live(flow)
	const mark = logMark(target)
	const before = await processesAt(target)

	// Whatever runs now started without the harness.
	record(flow, before, Date.now(), `before launching ${version}`)

	if (before.length > 0) {
		flow.gone.push(`before launching ${version}: ${describeProcesses(before)} already running`)
	}

	mkdirSync(path.dirname(flow.output), { recursive: true })

	const fd = openSync(flow.output, "a", 0o600)

	try {
		flow.launched = target.launch(flow.env, [], fd)
	} finally {
		// The child holds its own copy.
		closeSync(fd)
	}

	await waitFor(`${version} to start and take the test feed`, START_TIMEOUT_MS, () => {
		live(flow)

		const text = logSince(target, mark)

		return text.includes(startedLog(version)) && text.includes(TEST_FEED_LOG) ? true : null
	})

	const pids = (
		await waitFor(`${version}'s main process`, START_TIMEOUT_MS, async () => {
			live(flow)

			const found = await processesAt(target)

			return found.length > 0 ? found : null
		})
	).map(entry => entry.pid)

	flow.launchCount++

	for (const pid of pids) {
		flow.instances.set(pid, flow.launchCount)
	}

	return pids
}

async function launchPrevious(flow: Flow): Promise<number[]> {
	const pids = await launchApp(flow, flow.options.prevVersion)

	flow.instance = pids
	flow.instanceSince = Date.now()
	await observe(flow, `launch ${String(flow.launchCount)}`)

	return pids
}

// A second launch of the executable, which hands over to the running app (second-instance: its window shown and
// focused) and exits.
async function secondLaunch(flow: Flow): Promise<void> {
	live(flow)

	const from = Date.now()
	const child = flow.target.launch(flow.env)
	const exited =
		child.exitCode !== null ||
		(await new Promise<boolean>(resolve => {
			const timer = setTimeout(() => {
				resolve(false)
			}, SECOND_LAUNCH_MS)

			child.once("exit", () => {
				clearTimeout(timer)
				resolve(true)
			})
		}))

	// Two samples past its exit: a process it left would be seen after the window.
	flow.launches.push({ from, to: Date.now() + 2 * SAMPLE_MS })

	if (!exited) {
		fail(`the second launch did not exit within ${String(SECOND_LAUNCH_MS / 1000)} s`)
	}
}

async function quitGracefully(flow: Flow, what: string): Promise<void> {
	live(flow)

	const pids = flow.instance

	// Asked to go: no longer held to running.
	flow.instance = []
	await osFor(flow.target).requestQuit(pids)
	await waitFor(`${what} to quit`, EXIT_TIMEOUT_MS, async () =>
		(await processesAt(flow.target)).some(entry => pids.includes(entry.pid)) ? null : true
	)
}

// How the launch asked to quit ended, for a quit that left no install line: its exit code or signal, whether main
// logged its quit at all (before-quit's line goes to the output file synchronously), and a crash report.
async function howItEnded(flow: Flow, mark: LogMark, pids: readonly number[]): Promise<string> {
	const child = flow.launched
	const exit =
		child === null
			? "no launch held"
			: child.pid === undefined || !pids.includes(child.pid)
				? `the launched process ${String(child.pid)} is not the one asked to quit (${pids.join(", ") || "none"})`
				: child.exitCode === null && child.signalCode === null
					? `the launched process ${String(child.pid)} is not reported exited`
					: `the launched process ${String(child.pid)} exited with code ${String(child.exitCode)}, signal ${String(child.signalCode)}`
	const text = logSince(flow.target, mark)
	const quitLines = text.split("\n").filter(line => line.includes("quit:") || line.includes("updater:"))
	const reports: string[] = []

	for (const pid of pids) {
		const report = await osFor(flow.target)
			.crashReport(flow.target.executable, pid)
			.catch((error: unknown) => `crash report of ${String(pid)} unreadable: ${errorMessage(error)}`)

		if (report !== null) {
			reports.push(report.slice(0, report.indexOf("\n")))
			flow.findings.attach(`update-flow-crash-${String(pid)}.txt`, report)
		}
	}

	return `${exit}; main.log since the quit: ${quitLines.length === 0 ? "no quit or updater line" : quitLines.join(" | ")}; ${reports.length === 0 ? "no crash report" : reports.join(", ")}`
}

// The installed file's identity: electron-updater moves a new AppImage over the old one, a new inode.
function fileIdentity(file: string): string {
	const stat = statSync(file, { throwIfNoEntry: false })

	return stat === undefined ? "missing" : `${String(stat.ino)}:${String(stat.mtimeMs)}`
}

// Brings the running app's window forward from outside, as a user's click would.
async function bringForward(flow: Flow, pid: number): Promise<string> {
	const { target } = flow

	if (target.platform === "linux") {
		const [window] = await visibleWindowsOf(pid)

		if (window === undefined) {
			return `no visible window of pid ${String(pid)}`
		}

		// Without a window manager there is no _NET_ACTIVE_WINDOW to ask; the input focus is set instead.
		const activated = await runBounded("xdotool", ["windowactivate", "--sync", window], TOOL_TIMEOUT_MS)

		if (activated.status === 0) {
			return `xdotool windowactivate ${window}`
		}

		const focused = await runBounded("xdotool", ["windowfocus", "--sync", window], TOOL_TIMEOUT_MS)

		return `xdotool windowfocus ${window}: ${focused.status === 0 ? "done" : focused.stderr.trim()}`
	}

	if (target.platform === "win") {
		// An Alt press lifts the foreground lock for this process, so SetForegroundWindow is honoured.
		const result = await powershellBounded(
			`Add-Type -Namespace E2e -Name User32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr window); [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, System.UIntPtr extra);'
$process = Get-Process -Id ${String(pid)}
[E2e.User32]::keybd_event(0x12, 0, 0, [System.UIntPtr]::Zero)
[E2e.User32]::keybd_event(0x12, 0, 2, [System.UIntPtr]::Zero)
"SetForegroundWindow: $([E2e.User32]::SetForegroundWindow($process.MainWindowHandle))"`,
			TOOL_TIMEOUT_MS
		)

		return result.stdout.trim() || result.stderr.trim()
	}

	// LaunchServices activates the running app, which needs no Accessibility permission.
	const app = path.resolve(target.executable, "..", "..", "..")
	const result = await runBounded("open", ["-a", app], TOOL_TIMEOUT_MS)

	return `open -a: ${result.status === 0 ? "done" : result.stderr.trim()}`
}

// Waits for `count` manifest requests past `since`, then lets their follow-up requests come; returns them all.
async function checks(flow: Flow, since: number, count: number, what: string): Promise<FeedRequest[]> {
	const manifests = () => flow.feed.requests.slice(since).filter(request => request.path === flow.target.manifest).length

	await waitFor(
		`${String(count)} update check(s) ${what}`,
		CHECKS_MS,
		() => {
			live(flow)

			return manifests() >= count ? true : null
		},
		1000
	)
	await sleep(SETTLE_MS)

	return flow.feed.requests.slice(since)
}

function stagingLine(text: string): string {
	return /updater: Staging percentage: [^\n]*/.exec(text)?.[0] ?? "no staging line logged"
}

async function waitForLog(flow: Flow, mark: LogMark, needle: string, timeoutMs: number): Promise<void> {
	await waitFor(
		`"${needle}" in main.log`,
		timeoutMs,
		() => {
			live(flow)

			return logSince(flow.target, mark).includes(needle) ? true : null
		},
		1000
	)
}

// Quits the running app, which installs the waiting `offered` update on its way out, and waits for that install to
// finish without the app coming back (no relaunch: isForceRunAfter is false on quit); then launches the app, which must
// run `installed` (the version of the bytes `offered` was made of).
async function quitAndInstall(flow: Flow, offered: string, installed: string): Promise<string> {
	const { target } = flow
	const mark = logMark(target)
	const identity = fileIdentity(target.executable)

	const quitPids = [...flow.instance]

	await quitGracefully(flow, `N-1 with ${offered} waiting`)
	await waitForLog(flow, mark, quitInstallLog(offered), SETTLE_MS).catch(async (error: unknown) =>
		fail(`${errorMessage(error)}; ${await howItEnded(flow, mark, quitPids)}`)
	)

	const installers = new Set<string>()
	const relaunched = new Set<number>()
	const look = async (): Promise<string[]> => {
		const running = await installerProcesses(target).catch((error: unknown) => {
			console.log(`listing installer processes: ${errorMessage(error)}`)

			return [] as string[]
		})

		for (const line of running) {
			installers.add(line)
		}

		for (const entry of await processesAt(target)) {
			relaunched.add(entry.pid)
		}

		return running
	}

	// An AppImage's version is read by extracting it: once, after its swap (a new file in its place, nothing installing).
	// Elsewhere the version is a cheap read.
	await waitFor(
		`${offered}'s install to finish`,
		INSTALL_TIMEOUT_MS,
		async () => {
			live(flow)

			const running = await look()

			if (running.length > 0) {
				return null
			}

			if (target.format === "AppImage") {
				const now = fileIdentity(target.executable)

				return now !== "missing" && now !== identity ? true : null
			}

			try {
				return sameVersion(target.installedVersion(), installed) ? true : null
			} catch (error) {
				// Mid-install, the files can be gone for a moment.
				console.log(`reading the installed version: ${errorMessage(error)}`)

				return null
			}
		},
		5000
	)
	await holds("no relaunch after the install", ALIVE_MS, async () => {
		for (const entry of await processesAt(target)) {
			relaunched.add(entry.pid)
		}

		return relaunched.size === 0 && !logSince(target, mark).includes(startedLog(installed))
	}).catch((error: unknown) => fail(`${errorMessage(error)}: the app came back by itself (pid ${[...relaunched].join(", ")})`))

	const text = logSince(target, mark)
	const engine = ENGINE_INSTALL_LOGS.filter(needle => text.includes(needle))
	const forceRun = /isForceRunAfter: (\w+)/.exec(text)?.[1] ?? "not logged"
	const version = target.installedVersion()

	if (!sameVersion(version, installed)) {
		fail(`the installed app is ${version} after the install on quit, expected ${installed}`)
	}

	const launchMark = logMark(target)
	const pids = await launchApp(flow, installed)
	const started = startedVersions(target)
	const last = started.at(-1)

	target.kill(pids)

	if (last === undefined || !sameVersion(last, installed) || !logSince(target, launchMark).includes(startedLog(installed))) {
		fail(`the harness's launch did not start ${installed}: main.log's starts end [${started.slice(-3).join(", ")}]`)
	}

	return `quit logged "${quitInstallLog(offered)}"; electron-updater: ${engine.join(", ") || "no install line"} (isForceRunAfter ${forceRun}); installers seen: ${[...installers].join("; ") || "none listed"}; nothing relaunched for ${String(ALIVE_MS / 1000)} s; the harness's launch runs ${version}`
}

async function scenario(flow: Flow, u0: LogMark): Promise<void> {
	const { target, findings, feed, options, updateFile } = flow
	const { platform, nextVersion, prevVersion, signed } = options
	const next = nextVersion

	// U1: the first check comes UPDATE_FIRST_CHECK_DELAY_MS after the start, the second an interval later.
	await findings.check("U1: at 0 % two checks fetch manifests only", async () => {
		const requests = await checks(flow, 0, 2, "at 0 %")

		if (!manifestOnly(requests)) {
			fail(`requests beyond the manifest: ${describeRequests(requests)}`)
		}

		if (logSince(target, u0).includes(readyLog(next))) {
			fail(`${next} was reported ready at 0 %`)
		}

		return `${describeRequests(requests)}; ${stagingLine(logSince(target, u0))}`
	})
	await observe(flow, "U1")

	await findings.check("U2: at 50 % two checks fetch nothing of the update (the seeded id is at 75 %)", async () => {
		const mark = logMark(target)
		const since = feed.requests.length

		feed.setPointer({ version: next, stagingPercentage: 50 })

		const requests = await checks(flow, since, 2, "at 50 %")
		const bytes = artifactBytes(requests, updateFile)
		const staging = stagingLine(logSince(target, mark))

		if (!staging.includes(`user id: ${SEEDED_UPDATER_ID}`)) {
			fail(`the updater did not use the seeded staging id: ${staging}`)
		}

		if (bytes !== 0) {
			fail(`${String(bytes)} bytes of ${updateFile} sent: ${describeRequests(requests)}`)
		}

		return `${describeRequests(requests)}; ${staging}`
	})
	await observe(flow, "U2")

	await findings.must("U3: at 100 % the update downloads, is ready and the tray offers the restart", async () => {
		const mark = logMark(target)
		const since = feed.requests.length

		feed.setPointer({ version: next })
		await waitForLog(flow, mark, readyLog(next), DOWNLOAD_MS)
		await waitForLog(flow, mark, trayLog(next), SETTLE_MS)

		const requests = feed.requests.slice(since)

		return `"${readyLog(next)}" and "${trayLog(next)}" logged; ${String(artifactBytes(requests, updateFile))} bytes of ${updateFile} sent`
	})
	await observe(flow, "U3")

	await findings.check("U4: the window shown by a second launch reminds, and a second show within the day does not", async () => {
		const mark = logMark(target)
		const sinceU0 = logSince(target, u0)
		// Up to the mark only: a line logged after it came with the second launch.
		const atReady = count(sinceU0.slice(0, sinceU0.length - logSince(target, mark).length), reminderLog(next))
		let how = `at ready, before any second launch (${String(atReady)} line)`

		await secondLaunch(flow)

		if (atReady === 0) {
			how = "at the second launch"

			try {
				await waitForLog(flow, mark, reminderLog(next), REMINDER_MS)
			} catch {
				const pid = flow.instance[0] ?? fail("no running N-1 to bring forward")
				const forward = await bringForward(flow, pid)

				how = `after the harness brought the window forward (${forward})`

				try {
					await waitForLog(flow, mark, reminderLog(next), CHECKS_MS)
				} catch (error) {
					await osFor(target)
						.screenDump(path.join(options.artifacts, "update-flow-u4.png"))
						.catch((dump: unknown) => console.log(`screen dump: ${errorMessage(dump)}`))

					fail(`${errorMessage(error)}; ${how} (screen in update-flow-u4.png)`)
				}
			}
		}

		findings.info("U4: when the reminder came", how)
		await secondLaunch(flow)
		await sleep(SETTLE_MS)

		const shown = count(logSince(target, u0), reminderLog(next))

		if (shown !== 1) {
			fail(`"${reminderLog(next)}" logged ${String(shown)} times, expected once a day`)
		}

		return `"${reminderLog(next)}" logged once (${how}); a second show logged none`
	})
	await observe(flow, "U4")

	await findings.check("U5: a check while the update waits fetches manifests only", async () => {
		const mark = logMark(target)
		const requests = await checks(flow, feed.requests.length, 1, "while ready")
		const bytes = artifactBytes(requests, updateFile)

		if (!manifestOnly(requests) || bytes !== 0) {
			fail(`requests beyond the manifest (${String(bytes)} bytes of ${updateFile}): ${describeRequests(requests)}`)
		}

		if (logSince(target, mark).includes(withdrawnLog(next))) {
			fail(`${next} was withdrawn at 100 %`)
		}

		return describeRequests(requests)
	})
	await observe(flow, "U5")

	if (platform === "mac") {
		// Squirrel.Mac staged the update when it became ready, and installs it on quit whatever the feed says since.
		findings.info("U6: withdrawal", "skipped on macOS: Squirrel has staged the update")
		findings.info("U7: back to 100 %", "skipped on macOS: nothing was withdrawn")
	} else {
		let previousDownload = false

		await findings.check("U6: back to 0 % withdraws the waiting update; a quit installs nothing", async () => {
			const mark = logMark(target)
			const identity = fileIdentity(target.executable)

			feed.setPointer({ version: next, stagingPercentage: 0 })
			await waitForLog(flow, mark, withdrawnLog(next), CHECKS_MS)
			await observe(flow, "U6's withdrawal")
			await quitGracefully(flow, `${prevVersion} after the withdrawal`)
			await sleep(SETTLE_MS)

			const installers = await installerProcesses(target)
			const text = logSince(target, mark)
			const engine = ENGINE_INSTALL_LOGS.filter(needle => text.includes(needle))

			previousDownload = existsSync(path.join(target.updaterCache, "pending", updateFile))
			await launchPrevious(flow)

			const installed = target.installedVersion()
			const problems = [
				...(sameVersion(installed, prevVersion) ? [] : [`the installed app is ${installed}`]),
				...(fileIdentity(target.executable) === identity ? [] : [`${target.executable} was replaced`]),
				...(logSince(target, u0).includes(quitInstallLog(next)) ? [`"${quitInstallLog(next)}" logged`] : []),
				...engine.map(needle => `electron-updater logged "${needle}"`),
				...installers.map(line => `an installer runs: ${line}`)
			]

			if (problems.length > 0) {
				fail(problems.join("; "))
			}

			return `withdrawn; quit with nothing installed (${text.includes(NOT_ON_QUIT_LOG) ? `electron-updater: "${NOT_ON_QUIT_LOG}"` : "no install line"}); relaunched ${prevVersion} as pid ${flow.instance.join(", ")}; previous download ${previousDownload ? "kept" : "not kept"} in pending/`
		})
		await observe(flow, "U6")

		await findings.check("U7: back to 100 % the update is ready again, in single ranges or one full download", async () => {
			const mark = logMark(target)
			const since = feed.requests.length

			feed.setPointer({ version: next })
			await waitForLog(flow, mark, readyLog(next), DOWNLOAD_MS)

			const requests = feed.requests.slice(since)
			const fetched = requests.filter(request => isFile(request, updateFile))
			const ranged = fetched.filter(request => request.range !== undefined)
			const whole = fetched.filter(request => request.range === undefined && request.bytes > 0)

			if (!singleRangeOnly(requests, updateFile)) {
				fail(`multi-range requests for ${updateFile}: ${describeRequests(ranged)}`)
			}

			if (whole.length > 1) {
				fail(`${String(whole.length)} full downloads of ${updateFile}: ${describeRequests(whole)}`)
			}

			const how =
				fetched.length === 0
					? "nothing fetched: the previous download was reused"
					: ranged.length > 0
						? `${String(ranged.length)} single ranges (${String(artifactBytes(ranged, updateFile))} bytes)${whole.length > 0 ? `, then one full download (${String(artifactBytes(whole, updateFile))} bytes)` : ""}`
						: `one full download (${String(artifactBytes(whole, updateFile))} bytes)`
			// The installed release's blockmap for the file it downloads: where electron-updater finds the old blockmap
			// of a differential download.
			const oldBlockmap = existsSync(path.join(options.prevDir, `${updateFile}.blockmap`))

			findings.info(
				"U7: how the update came back",
				`${how}; a previous download ${previousDownload ? "was" : "was not"} in pending/; ${prevVersion}'s ${updateFile}.blockmap ${oldBlockmap ? "stored" : "not built or not uploaded"}; blockmap requests: ${describeRequests(requests.filter(request => request.path.endsWith(".blockmap")))}`
			)

			return how
		})
		await observe(flow, "U7")
	}

	await findings.must("U9: a quit installs N, nothing relaunches, and the harness's launch runs N", () =>
		quitAndInstall(flow, next, next)
	)

	if (!((platform === "win" && !signed) || target.format === "AppImage")) {
		findings.info(
			"U10: replacement",
			platform === "mac"
				? "skipped on macOS: Squirrel installs only what it staged"
				: "skipped on signed Windows: unsigned builds and the AppImage only"
		)

		return
	}

	await findings.check("U10: a newer release replaces the waiting update, and a quit installs it", async () => {
		live(flow)
		// The reset below deletes userData.
		findings.attach("update-flow-main-u0-u9.log", tail(path.join(target.userData, "logs", "main.log"), 600))
		await installFrom(target, path.join(options.prevDir, target.installer), prevVersion, signed)
		seedUpdaterId(target)
		feed.setPointer({ version: next })

		const mark = logMark(target)

		await launchPrevious(flow)
		await waitForLog(flow, mark, readyLog(next), DOWNLOAD_MS)

		const newer = nextRelease(next)
		const replaced = logMark(target)

		feed.storeCopy(newer)
		feed.setPointer({ version: newer })
		await waitForLog(flow, replaced, readyLog(newer), DOWNLOAD_MS)
		await waitForLog(flow, replaced, trayLog(newer), SETTLE_MS)

		const text = logSince(target, replaced)
		const order = [`updater: Found version ${newer}`, `updater: ${next} is replaced by ${newer}`, readyLog(newer)].map(needle =>
			text.indexOf(needle)
		)

		if (order.some(at => at === -1) || !order.every((at, index) => index === 0 || at > (order[index - 1] ?? 0))) {
			fail(`main.log does not show ${newer} found, then ${next} cleared for it, then ${newer} ready`)
		}

		return `${next} waiting, ${newer} (${next}'s files) found, ${next} cleared for it, ${newer} ready; ${await quitAndInstall(flow, newer, next)}`
	})
}

export async function runUpdateFlow(options: UpdateFlowOptions): Promise<void> {
	const { target, platform, nextDir, nextVersion, prevDir, prevVersion, signed, work, artifacts } = options

	if (platform === "mac" && !signed) {
		console.log("::notice::update-flow skipped on macOS: Squirrel.Mac needs both builds signed by the same Developer ID")

		return
	}

	const findings = createFindings("update-flow", artifacts)
	const updateFile = updateFileFor(target, "update-flow")
	const manifest = parseFeed(readFileSync(path.join(nextDir, target.manifest), "utf8"), target.manifest)

	if (manifest.top.get("version") !== nextVersion) {
		fail(`${target.manifest} offers ${manifest.top.get("version") ?? "no version"}, expected ${nextVersion}`)
	}

	if (!manifest.files.some(file => file.url === updateFile)) {
		fail(`${target.manifest} does not list ${updateFile}, the file N-1 downloads`)
	}

	mkdirSync(work, { recursive: true })

	const xvfb = platform === "linux" ? await startXvfb() : null
	// Set by U0 once its feed runs.
	const held: { flow: Flow | null } = { flow: null }
	let stopSampler: () => void = () => undefined
	let deadline: ReturnType<typeof setTimeout> | undefined
	const abort = new AbortController()

	const body = async (): Promise<void> => {
		const u0 = logMark(target)

		await findings.must("U0: N-1 installed with a seeded staging id, launched on a pointer at 0 %", async () => {
			await installFrom(target, path.join(prevDir, target.installer), prevVersion, signed)
			seedUpdaterId(target)

			const names = [target.manifest, ...manifest.files.map(file => file.url).filter(url => existsSync(path.join(nextDir, url)))]
			// Multi-range requests are recorded, not refused: U7 judges them.
			const feed = await startR2Feed({
				dir: nextDir,
				version: nextVersion,
				names,
				strictRanges: false,
				previous: { dir: prevDir, version: prevVersion }
			})

			feed.setPointer({ version: nextVersion, stagingPercentage: 0 })
			const flow: Flow = {
				options,
				target,
				findings,
				feed,
				updateFile,
				env: { ...process.env, [TEST_FEED_ENV]: feed.url, [TEST_UPDATE_INSTALL_ENV]: "quit" },
				output: path.join(work, "update-flow-launch-output.log"),
				instance: [],
				instances: new Map(),
				launchCount: 0,
				seen: new Map(),
				launches: [],
				gone: [],
				instanceSince: 0,
				launched: null,
				signal: abort.signal
			}

			held.flow = flow
			stopSampler = startSampler(flow)

			const pids = await launchPrevious(flow)

			return `${prevVersion} running as pid ${pids.join(", ")} against ${feed.url} (${names.join(", ")} under ${feed.releasePath})`
		})

		await scenario(held.flow ?? fail("U0 left no feed"), u0)
	}

	const running = body()

	try {
		await Promise.race([
			running,
			new Promise<never>((_resolve, reject) => {
				deadline = setTimeout(() => {
					abort.abort()
					reject(new TestFailure(`the scenario's deadline (${String(DEADLINE_MS / 60_000)} min) passed`))
				}, DEADLINE_MS)
			})
		])
	} catch (error) {
		await findings.check("the update-flow scenario ran", () => fail(errorMessage(error)))
	} finally {
		clearTimeout(deadline)

		// Stopped at its next look; the reset must not race a launch it still runs, nor an installer one left running.
		if (abort.signal.aborted) {
			const until = Date.now() + STOP_WAIT_MS

			await Promise.race([running.catch(() => undefined), sleep(STOP_WAIT_MS)])
			await waitFor(
				"the installers to finish before the reset",
				Math.max(0, until - Date.now()),
				async () => ((await installerProcesses(target).catch(() => [])).length === 0 ? true : null),
				5000
			).catch((error: unknown) => {
				console.log(`before the reset: ${errorMessage(error)}`)
			})
		}

		stopSampler()

		const ran = held.flow

		if (ran !== null) {
			await findings.check("U8: the app never started itself over the whole run", async () => {
				await observe(ran, "the run")

				const unexplained = unexplainedPids(ran.seen, new Set(ran.instances.keys()), ran.launches)
				const problems = [
					...ran.gone,
					...unexplained.map(pid => `pid ${String(pid)} ran with no launch of the harness starting it`)
				]

				if (problems.length > 0) {
					fail(problems.join("; "))
				}

				return `every main process was a harness launch's and ran until the harness ended it (${[...ran.instances].map(([pid, ordinal]) => `launch ${String(ordinal)}: pid ${String(pid)}`).join(", ")}); ${String(ran.seen.size)} seen`
			})
		}

		findings.attach("update-flow-main.log", tail(path.join(target.userData, "logs", "main.log"), 600))
		findings.attach("update-flow-feed.txt", ran === null ? "(no feed)" : describeRequests(ran.feed.requests).split("; ").join("\n"))

		if (ran !== null) {
			findings.attach("update-flow-output.log", tail(ran.output, 400))
		}

		await target.reset().catch((error: unknown) => console.log(`cleanup: ${errorMessage(error)}`))
		await ran?.feed.close()
		xvfb?.kill()
	}

	findings.finish()
	section(`update-flow: ${prevVersion} -> ${nextVersion} on ${platform} ${options.arch} ${options.format}`)
}
