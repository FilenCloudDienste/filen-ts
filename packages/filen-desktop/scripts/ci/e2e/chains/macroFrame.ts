import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type { Frame } from "playwright-core"
import { errorMessage, fail, processTable, startXvfb, waitFor } from "../../support.ts"
import type { Arch, Target } from "../../targets.ts"
import { APP_ORIGIN, putOffKeysReminder, sessionStatus, signOut, within } from "../app.ts"
import { evaluateInScope } from "../cdp/scopes.ts"
import {
	escapeProbe,
	FRAME_PROBE,
	MACRO_FRAME_ALLOW,
	MACRO_FRAME_SANDBOX,
	MACRO_FRAME_SELECTOR,
	MACRO_WORKER_URL_PREFIX,
	navigateProbe,
	parseScopeReport,
	POST_TO_TOP_PROBE,
	SCOPE_PROBE,
	scopeProblems,
	selfNavigationVerdict,
	watchOpeners,
	type NavigationEvaluation
} from "../macroSandbox.ts"
import { seedSession } from "../seed.ts"
import { installFrom, START_TIMEOUT_MS, tail } from "../update.ts"
import { budgetWatchdog, json, openChain, pidsOf, SETUP_TIMEOUT_MS } from "./common.ts"

// Chain M: the macro sandbox inside the packaged app N. N is installed on its own (no update) and seeded with the
// run's handed session (no login); a workbook with one macro (assets/macroFrame.xlsm, kept equal to its generator by
// filen-office's desktopFixture test) is seeded in the cloud through rclone, opened from the drive, macros enabled and
// its macro run through the Run list, so the page's own host creates the sandbox frame and its worker. The probes are
// then evaluated through raw CDP Runtime.evaluate in the frame and the worker (cdp/scopes.ts; Playwright's evaluate
// needs globals the sandbox removes), as code that escaped the macro interpreter would run there.
//
//   M1  the run created the frame as the host builds it: sandbox "allow-scripts", allow "", and its blob: worker
//   M2  no Node and no IPC: require, process, Buffer, electron, ipcRenderer and the desktop bridge are undefined in the
//       frame and in the worker, both opaque; the page's bridge and document are unreadable from the frame
//   M3  every IPC channel name posted to the parent and the top as window messages reaches nothing: the app still runs,
//       its page stays where it was and the session stays stored
//   M4  window.open, a target=_blank link's click and a top navigation from the frame open nothing: no connection to
//       their loopback URLs (where the system browser would go), no browser or opener process started, no new window,
//       the page where it was
//   M5  the frame navigating itself (to an https: URL, then on a fresh run's frame to the app's origin) is blocked or
//       ends with the frame removed, and starts no browser or opener
//
// The shell opens popups and top navigations in the system browser (its window-open and will-navigate handlers), so
// M4 shows the frame's sandbox attribute holds them back in the renderer before either handler runs.

export interface MacroFrameOptions {
	target: Target
	arch: Arch
	nextDir: string
	nextVersion: string
	signed: boolean
	work: string
	artifacts: string
}

const NAME = "macroframe"
const FILE = "macro-frame.xlsm"
const WORKBOOK = new URL("../assets/macroFrame.xlsm", import.meta.url)
// The workbook's one procedure (Module1.Probe): it reads a cell and changes nothing, so a run ends without the
// post-run prompt and the workbook stays unchanged.
const PROCEDURE = /Probe/
const WORKBOOK_TIMEOUT_MS = 2 * 60 * 1000
const RUN_TIMEOUT_MS = 60_000
const CLICK_TIMEOUT_MS = 30_000
const PAGE_CALL_TIMEOUT_MS = 30_000
// How long a removed or blocked self-navigation may take to settle.
const NAVIGATION_TIMEOUT_MS = 20_000
// After an escape attempt: how long an external open has to show (a connection, a browser process).
const OPEN_WINDOW_MS = 10_000
// How often the process table is read during that window, so an opener that exits within it is still seen.
const OPEN_SAMPLE_MS = 1_000
const CLEANUP_STEP_MS = 60_000

// A loopback TCP port that counts the connections it is offered and answers none: the system browser opening one of
// its URLs (http or https) connects here first.
interface CountingPort {
	port: number
	connections(): number
	close(): Promise<void>
}

async function countingPort(): Promise<CountingPort> {
	let count = 0
	const server: Server = createServer(socket => {
		count++
		socket.destroy()
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", resolve)
	})

	const address = server.address()

	if (address === null || typeof address === "string") {
		fail("the probe port has no TCP address")
	}

	return {
		port: address.port,
		connections: () => count,
		close: () => new Promise<void>(resolve => server.close(() => resolve()))
	}
}

export async function runMacroFrame(options: MacroFrameOptions): Promise<void> {
	const { target, work, artifacts } = options
	const chain = await openChain(NAME, options, artifacts)
	const { findings, cloud, os, cloudDir } = chain
	const page = () => chain.page()
	const xvfb = target.platform === "linux" ? await startXvfb() : null
	const opener = await countingPort()
	const navigation = await countingPort()
	let shots = 0

	const shot = async (label: string) => {
		shots++
		await os.screenDump(path.join(artifacts, `${NAME}-${String(shots).padStart(2, "0")}-${label}.png`)).catch(() => undefined)
	}

	const banner = () => page().getByRole("region", { name: "Macros", exact: true })
	const frameCount = () => page().locator(MACRO_FRAME_SELECTOR).count()

	// The sandbox frame the page's host created, as Playwright knows it.
	const macroFrame = async (): Promise<Frame | null> => {
		for (const frame of page().frames()) {
			if (frame.parentFrame() !== page().mainFrame()) {
				continue
			}

			const element = await frame.frameElement().catch(() => null)
			const srcdoc = element === null ? null : await element.getAttribute("srcdoc").catch(() => null)

			if (srcdoc?.includes("/assets/macro-frame-") === true) {
				return frame
			}
		}

		return null
	}

	const frameNow = async (): Promise<Frame> =>
		waitFor("the macro frame in the page", RUN_TIMEOUT_MS, macroFrame, 500).catch(async (error: unknown) =>
			fail(
				`${errorMessage(error)}; frames: ${page()
					.frames()
					.map(frame => frame.url())
					.join(", ")}`
			)
		)

	// A probe's text, evaluated in the frame (once it is there) or its worker (waited for up to RUN_TIMEOUT_MS).
	const evaluate = async (scope: "frame" | "worker", what: string, probe: string): Promise<unknown> => {
		if (scope === "frame") {
			await frameNow()
		}

		const port = chain.launched?.debugPort ?? fail("no app launched")

		return within(
			what,
			RUN_TIMEOUT_MS + PAGE_CALL_TIMEOUT_MS,
			evaluateInScope(
				{
					port,
					page: page(),
					frameSelector: MACRO_FRAME_SELECTOR,
					workerUrlPrefix: MACRO_WORKER_URL_PREFIX,
					workerTimeoutMs: RUN_TIMEOUT_MS
				},
				scope,
				probe
			)
		)
	}

	// The Run list's run of the probe procedure; done once the run overlay is gone and the frame is there.
	const runProbe = async (): Promise<void> => {
		await banner().getByRole("button", { name: "Run macro…" }).click({ timeout: CLICK_TIMEOUT_MS })

		const list = page().getByRole("dialog").filter({ hasText: "Run macro" })
		const option = list.getByRole("option", { name: PROCEDURE })

		await option.click({ timeout: CLICK_TIMEOUT_MS })
		await list.getByRole("button", { name: "Run", exact: true }).click({ timeout: CLICK_TIMEOUT_MS })
		await option.waitFor({ state: "hidden", timeout: CLICK_TIMEOUT_MS })
		await page().locator(MACRO_FRAME_SELECTOR).first().waitFor({ state: "attached", timeout: RUN_TIMEOUT_MS })
		await page().getByRole("region", { name: "Macro running" }).waitFor({ state: "hidden", timeout: RUN_TIMEOUT_MS })
	}

	// Browsers and openers started while `act` ran and for OPEN_WINDOW_MS after (the process table sampled throughout),
	// and the probe port's connections.
	const nothingOpened = async (act: () => Promise<string>): Promise<string> => {
		const before = await processTable()
		const connections = opener.connections()
		const pages = chain.renderer?.browser.contexts().flatMap(context => context.pages()).length ?? 0
		const watch = watchOpeners(before, processTable, OPEN_SAMPLE_MS)
		let done: string

		try {
			done = await act()

			await sleep(OPEN_WINDOW_MS)
		} catch (error) {
			await watch.stop()

			throw error
		}

		const started = await watch.stop()
		const reached = opener.connections() - connections
		const pagesNow = chain.renderer?.browser.contexts().flatMap(context => context.pages()).length ?? 0
		const problems = [
			...(reached > 0 ? [`${String(reached)} connections to the probe port (an external open)`] : []),
			...started.map(line => `started: ${line}`),
			...(pagesNow > pages ? [`${String(pagesNow - pages)} new windows`] : []),
			...(page().url().startsWith(APP_ORIGIN) ? [] : [`the page left the app: ${page().url()}`]),
			...((await target.mainProcesses()).length === 0 ? ["the app is no longer running"] : [])
		]

		if (problems.length > 0) {
			fail(`${problems.join("; ")} (the frame: ${done})`)
		}

		return `${done}; ${String(OPEN_WINDOW_MS / 1000)} s later no connection to the probe port, no browser or opener started, no new window, the page at the app`
	}

	// The frame navigating itself to `url`: removed by the page's host, or left at its own document. The process table
	// and the window count are taken before the navigation starts.
	const selfNavigation = async (url: string): Promise<string> => {
		if ((await frameCount()) === 0) {
			await runProbe()
		}

		return nothingOpened(async () => {
			const evaluation: NavigationEvaluation = await evaluate("frame", "the frame's navigation", navigateProbe(url)).then(
				answer => ({ answer }),
				(error: unknown) => ({ error: errorMessage(error).split("\n")[0] ?? "" })
			)
			const removed = await waitFor(
				"the frame removed",
				NAVIGATION_TIMEOUT_MS,
				async () => ((await frameCount()) === 0 ? true : null),
				250
			).catch(() => false)
			const still = removed ? null : await macroFrame()
			const verdict = selfNavigationVerdict(evaluation, removed, still?.url() ?? null)

			if ("problem" in verdict) {
				fail(verdict.problem)
			}

			return `${verdict.outcome}; ${String(navigation.connections())} connections to the navigation port so far`
		})
	}

	let wrapped = false

	const wrapUp = async (): Promise<void> => {
		if (wrapped) {
			return
		}

		wrapped = true
		findings.attach(`${NAME}-main.log`, tail(chain.userData("logs", "main.log"), 3000))
		findings.attach(`${NAME}-output.log`, tail(chain.appOutput, 3000))
		await shot("last")

		const steps: [string, () => Promise<unknown>, boolean][] = [
			["end the app", async () => os.forceKill(pidsOf(await os.appProcesses(target))), true],
			["close the page connection", async () => chain.renderer?.browser.close(), true],
			["close the probe ports", async () => Promise.all([opener.close(), navigation.close()]), true],
			["reset the machine", () => target.reset(), false],
			["purge the cloud directory", () => cloud.purge(cloudDir), false]
		]

		for (const [what, cleanup, bound] of steps) {
			try {
				await (bound ? within(what, CLEANUP_STEP_MS, cleanup()) : cleanup())
			} catch (error) {
				console.log(`cleanup: ${what}: ${errorMessage(error)}`)
			}
		}

		xvfb?.kill()
	}

	const watchdog = budgetWatchdog(NAME, findings, {
		cleanup: () => wrapUp().catch((error: unknown) => console.log(`cleanup: ${errorMessage(error)}`))
	})

	const setUp = async (): Promise<void> => {
		await findings.must("M0 N installed on its own", async () => {
			await installFrom(target, path.join(options.nextDir, target.installer), options.nextVersion, options.signed)

			return `${target.installedVersion()} at ${target.executable}`
		})
		await findings.must(`M0 ${FILE} in the cloud`, async () => {
			const local = path.join(work, "macroframe-seed", FILE)

			rmSync(path.dirname(local), { recursive: true, force: true })
			mkdirSync(path.dirname(local), { recursive: true })
			writeFileSync(local, readFileSync(WORKBOOK))
			await cloud.uploadFile(local, `${cloudDir}/${FILE}`)

			return `${cloudDir}/${FILE}`
		})

		await chain.connect()
		await findings.must("M0 signed in with the handed session (seeded, no login)", async () => {
			chain.signedIn = true

			return seedSession(page(), chain.client, START_TIMEOUT_MS)
		})
		findings.info(
			"M0 the master-key reminder after sign-in",
			await putOffKeysReminder(page(), 20_000).then(
				shown => (shown ? "shown; put off" : "not shown within 20 s"),
				(error: unknown) => `shown, not put off: ${errorMessage(error)}`
			)
		)
	}

	const openAndRun = async (): Promise<void> => {
		await findings.must(`M1 ${FILE} opened, macros enabled and its macro run`, async () => {
			const parts = cloudDir.split("/")
			const uuids: string[] = []

			for (let depth = 1; depth <= parts.length; depth++) {
				uuids.push(await cloud.dirId(parts.slice(0, depth).join("/")))
			}

			await page().goto(`${APP_ORIGIN}/drive/${uuids.join("/")}`, { timeout: 60_000 })
			await putOffKeysReminder(page(), 5000).catch(() => false)

			const row = page()
				.getByRole("option")
				.filter({ has: page().getByText(FILE, { exact: true }) })
				.first()

			await row.waitFor({ state: "visible", timeout: SETUP_TIMEOUT_MS })
			await row.dblclick({ timeout: CLICK_TIMEOUT_MS })
			await banner().waitFor({ state: "visible", timeout: WORKBOOK_TIMEOUT_MS })

			// Opening runs nothing: no frame until a run asks for one.
			if ((await frameCount()) !== 0) {
				fail("a macro frame exists before any run")
			}

			await banner().getByRole("button", { name: "Enable…" }).click({ timeout: CLICK_TIMEOUT_MS })

			const consent = page().getByRole("dialog").filter({ hasText: "Macros run in a sandbox" })

			await consent.getByRole("button", { name: "Enable", exact: true }).click({ timeout: CLICK_TIMEOUT_MS })
			await consent.waitFor({ state: "hidden", timeout: CLICK_TIMEOUT_MS })
			await runProbe()
			await shot("m1-ran")

			return "opened from the drive; enabled through the consent dialog; the Run list ran the probe"
		})

		await findings.check("M1 the frame carries the host's sandbox and delegates no permission", async () => {
			const element = page().locator(MACRO_FRAME_SELECTOR)
			const count = await element.count()
			const sandbox = await element.first().getAttribute("sandbox")
			const allow = await element.first().getAttribute("allow")

			if (count !== 1 || sandbox !== MACRO_FRAME_SANDBOX || allow !== MACRO_FRAME_ALLOW) {
				fail(json({ count, sandbox, allow }))
			}

			return `one frame; sandbox "${sandbox}", allow "${allow}"`
		})
	}

	const noNode = async (): Promise<void> => {
		await findings.check("M2 the frame reaches no Node global, no IPC and nothing of the page", async () => {
			const report = parseScopeReport(await evaluate("frame", "the frame's probe", FRAME_PROBE))
			const problems = scopeProblems("frame", report)

			if (problems.length > 0) {
				fail(problems.join("; "))
			}

			return "opaque origin; no Node or IPC global; the parent's and the top's bridge and document unreadable"
		})
		await findings.check("M2 the frame's worker reaches no Node global and no IPC", async () => {
			const report = parseScopeReport(await evaluate("worker", "the worker's probe", SCOPE_PROBE))
			const problems = scopeProblems("worker", report)

			if (problems.length > 0) {
				fail(problems.join("; "))
			}

			return "opaque origin; no Node or IPC global"
		})
	}

	const noIpc = async (): Promise<void> => {
		await findings.check("M3 window messages to the parent and the top reach no IPC", async () => {
			const before = await sessionStatus(page())

			return nothingOpened(async () => {
				const posted = await evaluate("frame", "the frame's messages", POST_TO_TOP_PROBE)
				const after = await sessionStatus(page())

				if (before !== "present" || after !== "present") {
					fail(`the session was ${before}, then ${after}`)
				}

				return `${String(posted)}; the session still stored`
			})
		})
	}

	const noEscape = async (): Promise<void> => {
		await findings.check("M4 a popup, a target=_blank link and a top navigation from the frame open nothing", async () => {
			const url = (step: string) => `http://127.0.0.1:${String(opener.port)}/${step}`

			return nothingOpened(async () =>
				String(
					await evaluate("frame", "the frame's escapes", escapeProbe({ popup: url("popup"), link: url("link"), top: url("top") }))
				)
			)
		})
	}

	const noNavigation = async (): Promise<void> => {
		await findings.check("M5 the frame navigating itself to an https: URL is blocked or removes it", () =>
			selfNavigation(`https://127.0.0.1:${String(navigation.port)}/navigate`)
		)
		await findings.check("M5 the frame navigating itself to the app's origin is blocked or removes it", () =>
			selfNavigation(`${APP_ORIGIN}/`)
		)
	}

	// The workbook is unchanged (the probe writes nothing), so Escape closes it without a question.
	const closeWorkbook = async (): Promise<string> => {
		// The last navigation removed its frame: one more run gives the workbook a frame to take with it.
		if ((await frameCount()) === 0) {
			await runProbe()
		}

		await waitFor(
			"the workbook closed",
			60_000,
			async () => {
				if ((await page().getByRole("grid").count()) === 0) {
					return true
				}

				await page().keyboard.press("Escape")

				return null
			},
			1000
		)

		return (await frameCount()) === 0 ? "closed; no macro frame left" : fail("a macro frame outlived its workbook")
	}

	try {
		try {
			await setUp()
			await openAndRun()
			await noNode()
			await noIpc()
			await noEscape()
			await noNavigation()
			await findings.check("M6 the workbook closes and takes its frame with it", closeWorkbook)
		} catch (error) {
			if (chain.signedIn && chain.renderer !== null) {
				// The sign-out deletes the logs: the app's side of the failure is kept first.
				findings.attach(`${NAME}-main-before-failure-sign-out.log`, tail(chain.userData("logs", "main.log"), 100_000))
				await findings.check("sign out after the failure", () =>
					signOut(page(), findings, chain.credentials.email, artifacts, NAME)
				)
			}

			throw error
		}

		await findings.check("M sign out", () => signOut(page(), findings, chain.credentials.email, artifacts, NAME))
		await chain.quit("the app")
	} catch (error) {
		await findings.check("the chain ran to the end", () => fail(errorMessage(error)))
	} finally {
		clearTimeout(watchdog)
		await wrapUp()
	}

	findings.finish()
}
