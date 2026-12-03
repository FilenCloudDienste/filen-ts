import { randomBytes } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { DesktopLockStatus } from "@filen/shared/desktop"
import { DESKTOP_SHELL_STRINGS } from "@filen/shared/desktopShellStrings"
import { desktop as DESKTOP_TEXT } from "../../../../../filen-web/src/locales/en/desktop.ts"
import { BUSY_CONFIRM_CANCEL } from "../../../../src/main/confirmDialogs.ts"
import { errorMessage, fail, waitFor } from "../../support.ts"
import { APP_ORIGIN, desktop, desktopCall, putOffKeysReminder, underReminder, unlockThroughScreen } from "../app.ts"
import { connectRenderer } from "../cdp/renderer.ts"
import { awaitCloud } from "../awaitCloud.ts"
import { driveWriteGrants, editTiming, HEAVY_WAIT_MS, textLockLog } from "../driveLock.ts"
import { cancelMessageBox, visibleWindowsOf } from "../linux.ts"
import type { MessageBoxButton } from "../os.ts"
import type { Snapshot } from "../snapshot.ts"
import { START_TIMEOUT_MS } from "../update.ts"
import { logMark, logSince, type LogMark } from "../updateFaults.ts"
import { SETUP_TIMEOUT_MS, type Chain } from "./common.ts"

// Chain P's P18, inside N-1's update launch (FILEN_DESKTOP_TEST_UPDATE_INSTALL=quit, so the update waits for Restart):
// once N is ready, Settings > Desktop > Updates shows N-1's version, N as ready and Restart now; with a sync pass
// running (a pull of 1000 small files and a 50 MB one into a remoteToLocal pair) Restart now asks first and a cancel
// leaves N-1 running; once the pass is done Restart now asks nothing and starts the install, which P1 (the update
// scenario) then verifies. The busy files are staged in the cloud during set-up and one cloud move brings them into the
// pair: a pull takes no drive-write, so the pass holds no other client of the account up.

// How long N may take to download from the loopback feed and be ready.
const READY_TIMEOUT_MS = 10 * 60 * 1000
// The busy pull's pass, from its start to every pair idle.
const PASS_TIMEOUT_MS = 10 * 60 * 1000
const BOX_TIMEOUT_MS = 30_000
// A click that opens main's box settles only after it is answered: past the wait for the box and its answer.
const CLICK_TIMEOUT_MS = 4 * BOX_TIMEOUT_MS
// How long N-1 may take to start its install (and quit) after a Restart that asks nothing.
const RESTART_TIMEOUT_MS = 60_000
// The one directory the busy files are in, staged and moved whole.
export const BUSY_DIR = "p18-busy"
const BUSY_FILE = "large.bin"
const BUSY_SIZE = 50 * 1024 * 1024
// Beside the 50 MB file, small files the pass downloads one by one: each costs its own requests whatever the runner's
// bandwidth, so the pass stays busy well past the click and the box on a fast runner too. Too short a pass is fixed
// with more files, not larger ones.
const BUSY_FILES = 1000
const BUSY_FILE_SIZE = 4096
// What makes Restart ask (main's shellBusySyncing): a pass running, or waiting for the cloud's listing.
const BUSY_PHASES: ReadonlySet<string> = new Set(["syncing", "waitingForCloud"])
const READY_LOG = "is ready to install"
const ASKED_LOG = "updater: restart asked while busy"
const CANCELLED_LOG = "updater: restart cancelled while busy"
const CANCEL: MessageBoxButton = { label: DESKTOP_SHELL_STRINGS.shellCancel, index: BUSY_CONFIRM_CANCEL }

// The first pair phase that makes Restart ask, if any.
export function busyPhaseOf(phases: readonly string[]): string | undefined {
	return phases.find(phase => BUSY_PHASES.has(phase))
}

export interface UpdateRowCheck {
	debugPort: number
	pin: string
	prevVersion: string
	nextVersion: string
	// main.log from before the update launch.
	mark: LogMark
	// Moves the staged busy files into the pair (one cloud move): the pull that keeps a pass syncing.
	startBusy(): Promise<void>
	// Once the busy files are pulled: what N must hold untouched now includes them.
	rebaseline(): Promise<void>
}

// The busy files under `root`/p18-busy, for the harness to stage in the cloud.
export function writeBusyTree(root: string): void {
	const dir = path.join(root, BUSY_DIR)

	mkdirSync(dir, { recursive: true })

	for (let index = 0; index < BUSY_FILES; index++) {
		writeFileSync(path.join(dir, `${String(index).padStart(4, "0")}.bin`), randomBytes(BUSY_FILE_SIZE))
	}

	writeFileSync(path.join(dir, BUSY_FILE), randomBytes(BUSY_SIZE))
}

// The busy files (`expected`, a snapshot of the staged tree) a pair's snapshot does not hold with the same bytes.
export function busyMissing(expected: Snapshot, local: Snapshot): string[] {
	return [...expected]
		.filter(([relPath, node]) => {
			if (node.kind !== "file") {
				return false
			}

			const held = local.get(relPath)

			return held?.kind !== "file" || held.size !== node.size || held.sha256 !== node.sha256
		})
		.map(([relPath]) => relPath)
}

export async function runUpdateRowCheck(chain: Chain, check: UpdateRowCheck): Promise<void> {
	const { findings, target, os, artifacts } = chain
	const page = () => chain.page()
	const restartNow = () => page().getByRole("button", { name: DESKTOP_TEXT.settingsUpdatesRestartNow, exact: true })
	const mainPids = async () => (await target.mainProcesses()).map(entry => entry.pid)
	const phases = async () => (await chain.syncOverview()).pairs.map(pair => pair.phase)
	// N-1 runs from its update launch: its lock lines are in main.log from the check's mark on.
	const lockLog = () => textLockLog(() => logSince(target, check.mark))
	// Every pair idle: PASS_TIMEOUT_MS from `since` or from N-1's latest drive-write after it, open while it waits for
	// the lock.
	const allIdle = async (since = Date.now()) => {
		let last: string[] = []

		await awaitCloud({
			what: "every pair idle",
			via: {
				host: lockLog(),
				timing: { since, untilGrantMs: PASS_TIMEOUT_MS, windowMs: PASS_TIMEOUT_MS, capMs: PASS_TIMEOUT_MS + HEAVY_WAIT_MS }
			},
			probe: async () => {
				last = await phases()

				return last.every(phase => phase === "idle") ? true : null
			},
			describe: () => last.join(", ")
		})
	}
	// The windows a Linux box is told apart from (no message box driver there), null elsewhere.
	const windowsBefore = async (pids: readonly number[]) =>
		target.platform === "linux" ? new Set((await Promise.all(pids.map(visibleWindowsOf))).flat()) : null
	// Main's busy prompt cancelled: Cancel through the OS's driver; on Linux, Escape to the box's window.
	const cancelBox = async (pids: readonly number[], before: ReadonlySet<string> | null, evidence: string) =>
		before === null
			? (os.answerMessageBox ?? fail(`no message box driver on ${target.platform}`))(
					CANCEL,
					pids,
					BOX_TIMEOUT_MS,
					path.join(artifacts, evidence)
				)
			: cancelMessageBox(pids, before, BOX_TIMEOUT_MS, path.join(artifacts, evidence))
	let restarted = false
	// The busy files moved into the pair: what N must hold untouched changed, whatever P18 got to.
	let moved = false

	try {
		const ready = await findings.check("P18 N is ready to install, N-1's page connected and unlocked", async () => {
			chain.renderer = await connectRenderer(check.debugPort, APP_ORIGIN, START_TIMEOUT_MS, note =>
				findings.info("P18 the page connected on a second try", note)
			)
			await waitFor(`N-1 to log "${READY_LOG}"`, READY_TIMEOUT_MS, () =>
				logSince(target, check.mark).includes(READY_LOG) ? true : null
			)
			await unlockThroughScreen(page(), check.pin, START_TIMEOUT_MS)
			await waitFor("the unlock", SETUP_TIMEOUT_MS, async () =>
				(await desktop<DesktopLockStatus>(page(), "window.desktop.lock.status()")).locked ? null : true
			)
			await putOffKeysReminder(page(), 5000).catch(() => false)

			return "ready; unlocked with the PIN"
		})

		if (!ready) {
			return
		}

		const row = await findings.check("P18 Settings > Desktop > Updates shows N-1's version, N ready and Restart now", async () => {
			await page().goto(`${APP_ORIGIN}/settings/desktop`, { timeout: 60_000 })

			const version = DESKTOP_TEXT.settingsUpdatesVersion.replace("{{version}}", check.prevVersion)
			const status = DESKTOP_TEXT.settingsUpdatesReady.replace("{{version}}", check.nextVersion)

			await underReminder(page(), async () => {
				await page().getByText(version, { exact: true }).waitFor({ state: "visible", timeout: 60_000 })
				await page().getByText(status, { exact: true }).waitFor({ state: "visible", timeout: 60_000 })
				await restartNow().waitFor({ state: "visible", timeout: 60_000 })
			})

			return `"${version}", "${status}", ${DESKTOP_TEXT.settingsUpdatesRestartNow}`
		})

		if (!row) {
			return
		}

		const pids = await mainPids()
		const pullMark = logMark(target)
		let busySince: number | null = null
		const busy = await findings.check("P18 Restart now while a pass syncs asks first; Cancel keeps N-1 running", async () => {
			const movedAt = Date.now()

			await check.startBusy()
			moved = true

			// The pull's pass waits for the cache to list the moved-in directory, then downloads; Restart asks in both.
			let seen: string[] = []
			const { value: phase } = await awaitCloud({
				what: "a sync pass",
				via: { host: lockLog(), timing: editTiming(movedAt, SETUP_TIMEOUT_MS) },
				probe: async () => {
					seen = await phases()

					return busyPhaseOf(seen) ?? null
				},
				pollMs: 250,
				describe: () => seen.join(", ")
			})

			busySince = Date.now()

			const before = await windowsBefore(pids)
			const mark = logMark(target)

			// Not awaited before the box: main shows it synchronously, and the click's input event is acknowledged only once
			// main runs again, after the box is answered.
			const click = underReminder(page(), () => restartNow().click({ timeout: CLICK_TIMEOUT_MS })).then(
				() => null,
				(error: unknown) => errorMessage(error)
			)

			await waitFor("the busy prompt", BOX_TIMEOUT_MS, () =>
				logSince(target, mark).includes(`${ASKED_LOG} (shellBusySyncing, `) ? true : null
			).catch(async (error: unknown) => {
				// A box open without its line would block main for the rest of the chain: cancelled first, best effort.
				const box = await cancelBox(pids, before, "previous-P18-unlogged").catch(errorMessage)

				fail(
					`${errorMessage(error)}; the box: ${box}; pair phases now: ${(await phases().catch(() => [errorMessage(error)])).join(", ")}; the click: ${(await click) ?? "done"}`
				)
			})

			const answered = await cancelBox(pids, before, "previous-P18-busy")

			await waitFor(`"${CANCELLED_LOG}"`, BOX_TIMEOUT_MS, () => (logSince(target, mark).includes(CANCELLED_LOG) ? true : null))

			const clicked = await click

			if (clicked !== null) {
				fail(`the click did not settle once the box was answered: ${clicked}`)
			}

			const now = await mainPids()

			if (now.length !== pids.length || now.some(pid => !pids.includes(pid))) {
				fail(`N-1's main process changed: ${pids.join(", ")} before, ${now.join(", ") || "none"} now`)
			}

			return `a pair ${phase}; main.log: ${ASKED_LOG}; ${answered}; N-1 still pid ${pids.join(", ")}; main.log: ${CANCELLED_LOG}`
		})

		if (!busy) {
			return
		}

		await findings.check("P18 once the pass is done, Restart now asks nothing and starts the install", async () => {
			await allIdle(busySince ?? Date.now())
			// How long the pull kept a pair busy past the first look (the margin over the click and the box), and the
			// drive-write grants N-1 logged meanwhile: a pull takes none (the cache's relist of the moved-in directory
			// may take one, briefly).
			findings.info(
				"P18 the busy pull",
				`busy for at least ${String(Math.round((Date.now() - (busySince ?? Date.now())) / 1000))} s; ${String(driveWriteGrants(logSince(target, pullMark)).length)} drive-write grant(s) in main.log from the move to idle`
			)
			await check.rebaseline()

			const before = await windowsBefore(pids)
			const mark = logMark(target)

			// Counted from before the click: the install may quit N-1 and close the page before the click settles.
			restarted = true

			const clicked = await underReminder(page(), () => restartNow().click({ timeout: 30_000 })).then(
				() => null,
				(error: unknown) => errorMessage(error)
			)
			const outcome = await waitFor(
				"N-1 to quit for its install",
				RESTART_TIMEOUT_MS,
				async () =>
					logSince(target, mark).includes(ASKED_LOG)
						? "asked"
						: (await mainPids()).some(pid => pids.includes(pid))
							? null
							: "gone",
				500
			).catch(() => "running")

			if (outcome === "asked") {
				// A box left open blocks N-1's main process, and P1 behind it: cancelled, then the fallback installs.
				const cancelled = await cancelBox(pids, before, "previous-P18-unexpected").catch(errorMessage)

				restarted = false
				fail(`main.log: ${ASKED_LOG}; the prompt: ${cancelled}`)
			}

			if (outcome === "running" && clicked !== null) {
				fail(`the click: ${clicked}`)
			}

			return `no busy prompt; N-1 ${outcome === "gone" ? "quit for its install" : `still running after ${String(RESTART_TIMEOUT_MS / 1000)} s`}${clicked === null ? "" : ` (the click: ${clicked})`}`
		})
	} finally {
		// The update must still go ahead for P1 when P18 stopped before its Restart: the contract's, once the passes settle,
		// with what N must hold untouched taken again when the busy files were moved in (P4).
		if (!restarted && chain.renderer !== null) {
			findings.info(
				"P18 stopped before its Restart; the install started through the contract",
				await allIdle()
					.then(async () => {
						if (moved) {
							await check.rebaseline()
						}

						await desktopCall(page(), "window.desktop.app.installUpdate()")
					})
					.then(
						() => "asked",
						(error: unknown) => errorMessage(error)
					)
			)
		}

		await chain.renderer?.browser.close().catch(() => undefined)
		chain.renderer = null
	}
}
