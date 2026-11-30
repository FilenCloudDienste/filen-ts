import { randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import type { DesktopLockStatus } from "@filen/shared/desktop"
import { DESKTOP_SHELL_STRINGS } from "@filen/shared/desktopShellStrings"
import { desktop as DESKTOP_TEXT } from "../../../../../filen-web/src/locales/en/desktop.ts"
import { BUSY_CONFIRM_CANCEL } from "../../../../src/main/confirmDialogs.ts"
import { errorMessage, fail, waitFor } from "../../support.ts"
import { APP_ORIGIN, desktop, desktopCall, putOffKeysReminder, underReminder, unlockThroughScreen } from "../app.ts"
import { connectRenderer } from "../cdp/renderer.ts"
import { cancelMessageBox, visibleWindowsOf } from "../linux.ts"
import type { MessageBoxButton } from "../os.ts"
import { START_TIMEOUT_MS } from "../update.ts"
import { logMark, logSince, type LogMark } from "../updateFaults.ts"
import { SETUP_TIMEOUT_MS, type Chain } from "./common.ts"

// Chain P's P18, inside N-1's update launch (FILEN_DESKTOP_TEST_UPDATE_INSTALL=quit, so the update waits for Restart):
// once N is ready, Settings > Desktop > Updates shows N-1's version, N as ready and Restart now; with a sync pass
// running (a 50 MB file in the two-way pair) Restart now asks first and a cancel leaves N-1 running; once the pass is
// done Restart now asks nothing and starts the install, which P1 (the update scenario) then verifies.

// How long N may take to download from the loopback feed and be ready.
const READY_TIMEOUT_MS = 10 * 60 * 1000
// The 50 MB upload's pass, from its start to every pair idle.
const PASS_TIMEOUT_MS = 10 * 60 * 1000
const BOX_TIMEOUT_MS = 30_000
// How long N-1 may take to start its install (and quit) after a Restart that asks nothing.
const RESTART_TIMEOUT_MS = 60_000
const BUSY_FILE = "p18-busy.bin"
const BUSY_SIZE = 50 * 1024 * 1024
const READY_LOG = "is ready to install"
const ASKED_LOG = "updater: restart asked while busy"
const CANCELLED_LOG = "updater: restart cancelled while busy"
const CANCEL: MessageBoxButton = { label: DESKTOP_SHELL_STRINGS.shellCancel, index: BUSY_CONFIRM_CANCEL }

export interface UpdateRowCheck {
	debugPort: number
	pin: string
	prevVersion: string
	nextVersion: string
	// main.log from before the update launch.
	mark: LogMark
	// The two-way pair's root, where the busy file goes.
	busyPair: string
	// Once the busy file synced: what N must hold untouched now includes it.
	rebaseline(): Promise<void>
}

export async function runUpdateRowCheck(chain: Chain, check: UpdateRowCheck): Promise<void> {
	const { findings, target, os, artifacts } = chain
	const page = () => chain.page()
	const restartNow = () => page().getByRole("button", { name: DESKTOP_TEXT.settingsUpdatesRestartNow, exact: true })
	const mainPids = () => target.mainProcesses().map(entry => entry.pid)
	const phases = async () => (await chain.syncOverview()).pairs.map(pair => pair.phase)
	let restarted = false

	try {
		const ready = await findings.check("P18 N is ready to install, N-1's page connected and unlocked", async () => {
			chain.renderer = await connectRenderer(check.debugPort, APP_ORIGIN, START_TIMEOUT_MS)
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

		const pids = mainPids()
		const busy = await findings.check("P18 Restart now while a pass syncs asks first; Cancel keeps N-1 running", async () => {
			writeFileSync(path.join(check.busyPair, BUSY_FILE), randomBytes(BUSY_SIZE))
			await waitFor("a sync pass", SETUP_TIMEOUT_MS, async () => ((await phases()).includes("syncing") ? true : null), 250)

			const before = target.platform === "linux" ? new Set((await Promise.all(pids.map(visibleWindowsOf))).flat()) : null
			const mark = logMark(target)

			await underReminder(page(), () => restartNow().click({ timeout: 30_000 }))

			let answered: string

			if (before === null) {
				const answer = os.answerMessageBox ?? fail(`no message box driver on ${target.platform}`)

				answered = await answer(CANCEL, pids, BOX_TIMEOUT_MS, path.join(artifacts, "previous-P18-busy"))
			} else {
				// No message box driver: main's log says the box came, and its window gets Escape.
				await waitFor("the busy prompt", BOX_TIMEOUT_MS, () =>
					logSince(target, mark).includes(`${ASKED_LOG} (shellBusySyncDetail)`) ? true : null
				)
				answered = await cancelMessageBox(pids, before, BOX_TIMEOUT_MS, path.join(artifacts, "previous-P18-busy"))
			}

			await waitFor(`"${CANCELLED_LOG}"`, BOX_TIMEOUT_MS, () => (logSince(target, mark).includes(CANCELLED_LOG) ? true : null))

			const now = mainPids()

			if (now.length !== pids.length || now.some(pid => !pids.includes(pid))) {
				fail(`N-1's main process changed: ${pids.join(", ")} before, ${now.join(", ") || "none"} now`)
			}

			return `${answered}; N-1 still pid ${pids.join(", ")}; main.log: ${CANCELLED_LOG}`
		})

		if (!busy) {
			return
		}

		await findings.check("P18 once the pass is done, Restart now asks nothing and starts the install", async () => {
			await waitFor(
				"every pair idle",
				PASS_TIMEOUT_MS,
				async () => ((await phases()).every(phase => phase === "idle") ? true : null),
				2000
			)
			await check.rebaseline()

			const mark = logMark(target)

			await underReminder(page(), () => restartNow().click({ timeout: 30_000 }))
			restarted = true

			const gone = await waitFor(
				"N-1 to quit for its install",
				RESTART_TIMEOUT_MS,
				() => {
					if (logSince(target, mark).includes(ASKED_LOG)) {
						fail(`main.log: ${ASKED_LOG}`)
					}

					return mainPids().some(pid => pids.includes(pid)) ? null : true
				},
				500
			).catch((error: unknown) => {
				if (logSince(target, mark).includes(ASKED_LOG)) {
					throw error
				}

				return false
			})

			return `no busy prompt; N-1 ${gone ? "quit for its install" : `still running after ${String(RESTART_TIMEOUT_MS / 1000)} s`}`
		})
	} finally {
		// The update must still go ahead for P1 when P18 stopped before its Restart: the contract's, once the passes settle.
		if (!restarted && chain.renderer !== null) {
			findings.info(
				"P18 stopped before its Restart; the install started through the contract",
				await waitFor(
					"every pair idle",
					PASS_TIMEOUT_MS,
					async () => ((await phases()).every(phase => phase === "idle") ? true : null),
					2000
				)
					.then(() => desktopCall(page(), "window.desktop.app.installUpdate()"))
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
