import { randomBytes } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type { DesktopDragState } from "@filen/shared/desktop"
import type { Locator } from "playwright-core"
import { errorMessage, fail, powershellBounded, psQuote, runBounded, startXvfb, waitFor } from "../../support.ts"
import type { Arch, Platform, Target } from "../../targets.ts"
import { APP_ORIGIN, clearDialogs, pageToasts, putOffKeysReminder, signOut, within } from "../app.ts"
import { dragDesktopFor, type DragDesktop } from "../dragDesktop.ts"
import { awaitCloud } from "../awaitCloud.ts"
import type { PageToast } from "../driveLock.ts"
import { type Calibration, dropPoint, gesture, type Point, type Rect, sideBySide, toScreen } from "../dragInput.ts"
import { seedSession } from "../seed.ts"
import { diffSnapshots, localSnapshot, type Snapshot, snapshotText } from "../snapshot.ts"
import { installFrom, START_TIMEOUT_MS, tail } from "../update.ts"
import { budgetWatchdog, inventory, json, openChain, pidsOf, SETUP_TIMEOUT_MS } from "./common.ts"

// Chain D: drag-out against the packaged app N, with real OS
// input. N is installed on its own (no update), seeded with the run's handed session (no login), and shown the drive
// directory the chain seeds in the cloud (rclone). The app's window and a file manager's (Explorer, Finder, Thunar
// under Xvfb) are placed side by side; every drag is the OS's own pointer (dragDesktop.ts), never the page's.
//
//   D0  installed, seeded, the fixtures listed, both windows placed, a real pointer move seen by the page (a runner
//       limit is recorded and the drags are skipped, never failed: on macOS no Accessibility or no display mode wide
//       enough, on windows-11-arm a session that takes no posted pointer input)
//   D1  a file and a directory (selected together) dragged out of the window and dropped in the file manager: every
//       dropped file's sha256 is the cloud's, the tree (its empty directory too) is the cloud's; the OS drag ended
//       dropped (Linux: ended, startDrag cannot tell); on Windows the release lands under the shell's drag image (our
//       process's window) and must still count as a drop onto Explorer, not as over our own window
//   D1q the dropped files carry the download mark: com.apple.quarantine on macOS; on Windows the Zone.Identifier
//       stream is recorded only (Explorer writes those files from our streams and leaves them unmarked)
//   D1t the drag's downloads are in the page's transfers feed with origin "drag", every one settled done
//   D2  Escape during the OS drag over the file manager: cancelled (Linux: ended), nothing written there. Skipped on
//       macOS with a warning, a hosted-runner limit: the VM's drag session ignores a synthesized Escape and the page
//       never sees the key (a real Mac passes it)
//   D3  the OS drag brought back over our own window and released: cancelled (Linux: ended), nothing written, nothing
//       uploaded (no native upload transfer; the cloud directory, polled for a page upload, as it was)
//   D4  an in-app drag of a file onto a directory row still moves it (the pointer engine), and prepares no drag-out
//   D5  the transfers screen lists the drag's rows
// A drag's end is matched by the id the page prepared in that step, and every step starts with no OS drag running: one
// whose end the last step never saw is waited for, then ended over the app's window, recorded as information.
// Wayland stays a manual check before release. Screens, the app's logs and each target's inventory are artifacts.

export interface DragOutOptions {
	target: Target
	platform: Platform
	arch: Arch
	nextDir: string
	nextVersion: string
	signed: boolean
	work: string
	artifacts: string
}

const NAME = "dragout"
const FILE = "alpha.bin"
const DIR = "tree"
const MOVED = "move-me.txt"
const DEST = "dest"
// The fixture tree: what D1 drags (FILE and DIR), what D4 moves (MOVED into DEST).
const FIXTURES: readonly { path: string; bytes: number | null }[] = [
	{ path: FILE, bytes: 300 * 1024 },
	{ path: `${DIR}/one.txt`, bytes: 64 },
	{ path: `${DIR}/sub/two.bin`, bytes: 1536 * 1024 },
	{ path: `${DIR}/empty`, bytes: null },
	{ path: MOVED, bytes: 32 },
	{ path: DEST, bytes: null }
]
// What a file manager may write into a directory it shows.
const JUNK = new Set([".DS_Store", "desktop.ini", "Thumbs.db"])
// After the drop: Explorer and Finder pull the bytes after the OS drag returned.
const FILES_TIMEOUT_MS = 3 * 60 * 1000
const ENDED_TIMEOUT_MS = 60_000
// macOS: a drop with no end this long after its release gets one more release over the drop point (a hosted VM's drag
// session can miss the first mouse-up), then the rest of ENDED_TIMEOUT_MS.
const LOST_RELEASE_MS = 5000
// How long nothing may appear after a cancelled drag.
const NOTHING_MS = 15_000
// How often the cloud directory is listed meanwhile: a page upload of the small seeded file lands well within NOTHING_MS.
const CLOUD_POLL_MS = 3000
// The OS drag starts once main prepared the items (Linux: staged copies first); until then the button stays held.
const HAND_OFF_TIMEOUT_MS = { win: 0, mac: 30_000, linux: 120_000 } as const
// Windows' DoDragDrop stops main's JS, and CDP with it, so its hand-off is waited out with the button held over the
// target instead of polled.
const WINDOWS_HOLD_MS = 8000
// The app's minimum width (src/main/window.ts) in CSS px.
const APP_MIN_WIDTH = 800

// The page side: drag states, the transfers feed and the last pointer event, recorded from the window.desktop
// contract and the DOM (no secret crosses: names, ids, kinds and outcomes only).
const RECORDER = `(() => {
	if (globalThis.__filenE2eDrag) return true
	const record = { states: [], added: [], settled: [], pointer: null, presses: [], escapes: [] }
	globalThis.__filenE2eDrag = record
	window.desktop.drag.onState(state => record.states.push({ id: state.id, state: state.state, outcome: state.outcome ?? null, at: Date.now() }))
	window.desktop.transfers.onEvents(event => {
		if (event.t === "snapshot" || event.t === "added") {
			for (const t of event.transfers) record.added.push({ id: t.id, direction: t.direction, kind: t.kind, origin: t.origin, name: t.name, at: Date.now() })
		} else if (event.t === "settled") {
			record.settled.push({ id: event.id, outcome: event.outcome, code: event.error?.code ?? null, at: Date.now() })
		}
	})
	// Escape keys the page saw (macOS: one that reached the page went to Chromium, not to AppKit's drag).
	addEventListener("keydown", event => {
		if (event.key === "Escape") record.escapes.push({ focused: document.hasFocus(), at: Date.now() })
	}, { capture: true, passive: true })
	// The moves since the last press, and how many of them said no button was down (which ends a press).
	let pressed = null
	addEventListener("pointermove", event => {
		record.pointer = { screenX: event.screenX, screenY: event.screenY, clientX: event.clientX, clientY: event.clientY, buttons: event.buttons, type: event.pointerType, at: Date.now() }
		if (pressed !== null) {
			pressed.moves++
			if (event.buttons === 0) pressed.buttonless++
		}
	}, { capture: true, passive: true })
	for (const type of ["pointerdown", "pointerup", "pointercancel", "contextmenu"]) {
		addEventListener(type, event => {
			const entry = { type, x: event.clientX, y: event.clientY, buttons: event.buttons, keys: (event.altKey ? "a" : "") + (event.ctrlKey ? "c" : "") + (event.metaKey ? "m" : "") + (event.shiftKey ? "s" : ""), dragging: document.body.classList.contains("pointer-drag"), at: Date.now() }
			if (type === "pointerdown") {
				pressed = { moves: 0, buttonless: 0 }
			} else if (pressed !== null) {
				entry.moves = pressed.moves
				entry.buttonless = pressed.buttonless
				if (type !== "contextmenu") pressed = null
			}
			record.presses.push(entry)
			record.presses.splice(0, record.presses.length - 20)
		}, { capture: true, passive: true })
	}
	return true
})()`

interface Recorded {
	states: { id: string; state: DesktopDragState["state"]; outcome: string | null; at: number }[]
	added: { id: string; direction: string; kind: string; origin: string; name: string; at: number }[]
	settled: { id: string; outcome: string; code: string | null; at: number }[]
	pointer: { screenX: number; screenY: number; clientX: number; clientY: number; buttons: number; type: string; at: number } | null
	// The last presses, releases and context menus the page saw: the modifier keys held (a, c, m, s), whether the pointer
	// engine was dragging then, and after a press the moves since it, `buttonless` of them without a button down.
	presses: {
		type: string
		x: number
		y: number
		buttons: number
		keys: string
		dragging: boolean
		moves?: number
		buttonless?: number
		at: number
	}[]
	escapes: { focused: boolean; at: number }[]
}

// The pointer engine handed the drag to the OS: its chip hidden, the drag still on (pointerDrag.ts handOff).
const HANDED_OFF = `document.body.classList.contains("pointer-drag") && [...document.body.children].some(node => node.tagName === "CANVAS" && node.style.display === "none")`

function writeFixtures(root: string): void {
	for (const fixture of FIXTURES) {
		const full = path.join(root, ...fixture.path.split("/"))

		if (fixture.bytes === null) {
			mkdirSync(full, { recursive: true })
		} else {
			mkdirSync(path.dirname(full), { recursive: true })
			writeFileSync(full, randomBytes(fixture.bytes))
		}
	}
}

// What a file manager has written below `dir` so far; its own files left out.
async function dropped(dir: string): Promise<Snapshot> {
	return localSnapshot(dir, { skip: relPath => JUNK.has(path.posix.basename(relPath)) })
}

// How long a page call may hold the chain: Windows' drag loop stalls CDP.
const PAGE_CALL_TIMEOUT_MS = 10_000
// One step of the wrap-up that bounds nothing of its own.
const CLEANUP_STEP_MS = 60_000

// Waits for a drag's end. With `retryAfterMs`, one that has not come by then gets `releaseAgain` (its error text, ""
// when posted, null when not posted) and the wait goes on to `timeoutMs` in all; still none is null, as without it.
export async function awaitDragEnd<T>(options: {
	timeoutMs: number
	retryAfterMs: number | null
	pollMs: number
	ended: () => Promise<T | null>
	releaseAgain: () => Promise<string | null>
}): Promise<{ ended: T | null; again: string | null }> {
	const started = Date.now()
	const poll = (ms: number) => waitFor("the OS drag's end", ms, options.ended, options.pollMs).catch(() => null)

	if (options.retryAfterMs === null) {
		return { ended: await poll(options.timeoutMs), again: null }
	}

	const first = await poll(options.retryAfterMs)

	if (first !== null) {
		return { ended: first, again: null }
	}

	const again = await options.releaseAgain()

	return { ended: await poll(Math.max(0, options.timeoutMs - (Date.now() - started))), again }
}

// When main's log (service.ts) says Finder's drag `id` began and settled, against the harness's release at `released`
// (both epoch ms on this machine).
export function mainDragTimeline(log: string, id: string, released: number): string {
	const quoted = id.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
	const began = new RegExp(`dragOut: Finder drag ${quoted} began at (\\d+)`).exec(log)
	const settled = new RegExp(`dragOut: Finder drag ${quoted} settled (\\w+) at (\\d+)`).exec(log)
	const relative = (at: string | undefined) => {
		const delta = Number(at) - released

		return `${(Math.abs(delta) / 1000).toFixed(1)} s ${delta <= 0 ? "before" : "after"} the release`
	}

	return `main: ${began === null ? "no begin logged" : `began ${relative(began[1])}`}, ${settled === null ? "not settled" : `settled ${String(settled[1])} ${relative(settled[2])}`}`
}

export async function runDragOut(options: DragOutOptions): Promise<void> {
	const { target, platform, work, artifacts } = options
	const chain = await openChain(NAME, options, artifacts)
	const { findings, cloud, os, cloudDir } = chain
	const desktop: DragDesktop = dragDesktopFor(platform, options.arch, work)
	const page = () => chain.page()
	const drops = path.join(work, "drops")
	const seen = new Set<string>()
	let expected: Snapshot = new Map()
	let calibration: Calibration | null = null
	let layout: { app: Rect; target: Rect } | null = null
	let shots = 0

	const shot = async (label: string) => {
		shots++
		await os.screenDump(path.join(artifacts, `${NAME}-${String(shots).padStart(2, "0")}-${label}.png`)).catch(() => undefined)
	}

	const recorded = async (): Promise<Recorded> =>
		(JSON.parse(
			String(
				await within(
					"read the recorder",
					PAGE_CALL_TIMEOUT_MS,
					page().evaluate("JSON.stringify(globalThis.__filenE2eDrag ?? null)")
				)
			)
		) as Recorded | null) ?? fail("the page has no recorder")

	const appPid = async () => (await target.mainProcesses())[0]?.pid ?? fail("no main process of the app")

	const row = (name: string): Locator =>
		page()
			.getByRole("option")
			.filter({ has: page().getByText(name, { exact: true }) })
			.first()

	// A row's centre on the screen, in OS units.
	const rowPoint = async (name: string): Promise<Point> => {
		const box = (await row(name).boundingBox({ timeout: PAGE_CALL_TIMEOUT_MS })) ?? fail(`the ${name} row has no box`)

		return toScreen(calibration ?? fail("not calibrated"), { x: box.x + Math.min(box.width / 2, 120), y: box.y + box.height / 2 })
	}

	const viewport = async (): Promise<{ width: number; height: number }> =>
		JSON.parse(
			String(
				await within(
					"read the viewport",
					PAGE_CALL_TIMEOUT_MS,
					page().evaluate("JSON.stringify({ width: innerWidth, height: innerHeight })")
				)
			)
		) as {
			width: number
			height: number
		}

	const toasts = (): Promise<PageToast[]> => pageToasts(page(), PAGE_CALL_TIMEOUT_MS)

	const toastText = async (): Promise<string> =>
		toasts().then(
			read => read.map(toast => toast.text).join(" | "),
			(error: unknown) => errorMessage(error)
		)

	// A fresh empty directory in a fresh file manager window.
	const freshTarget = async (label: string): Promise<{ dir: string; rect: Rect }> => {
		const dir = path.join(drops, `filen-drop-${label}-${randomBytes(3).toString("hex")}`)

		mkdirSync(dir, { recursive: true })

		const rect = await desktop.openTarget(dir, (layout ?? fail("no layout")).target)

		await desktop.focusApp(await appPid())

		return { dir, rect }
	}

	type Ending = "drop" | "escape" | "back"

	// The drag-out the last step prepared, while its end is unseen.
	let lastDrag: string | null = null

	const endedOf = async (id: string) =>
		(await recorded().catch(() => null))?.states.find(state => state.id === id && state.state === "ended") ?? null

	// Every step starts with no OS drag running: a drag whose end the last step never saw takes this step's input (an
	// AppKit drag still tracked drops where this step releases). Waited for a while, then ended over the app's own window
	// (Escape and a release there cancel it); recorded as information, never as this step's result.
	const settlePrevious = async (label: string): Promise<void> => {
		const id = lastDrag

		lastDrag = null

		if (id === null || (await endedOf(id)) !== null) {
			return
		}

		const check = `${label} the previous step's OS drag (${id}) before this step`
		const late = await waitFor("the previous drag's end", 15_000, () => endedOf(id), 1000).catch(() => null)

		if (late !== null) {
			findings.info(check, `ended ${String(late.outcome)} late, before this step`)

			return
		}

		// OS units, from the placed window (Windows' drag loop stalls the page, so nothing here asks it): the listing's empty
		// lower part, clear of the selection bar at the bottom.
		const app = (layout ?? fail("no layout")).app
		const rest = { x: Math.round(app.x + app.width * 0.55), y: Math.round(app.y + app.height * 0.6) }
		const posted = await desktop
			.perform(gesture(rest).held().at(rest).hold(300).escape().hold(300).release().primitives())
			.then(() => "", errorMessage)
		const ended = await waitFor("the previous drag's end", 30_000, () => endedOf(id), 1000).catch(() => null)

		findings.info(
			check,
			`still running 15 s into this step; Escape and a release over the app's window${posted === "" ? "" : ` (${posted})`}: ${ended === null ? "still no end" : `ended ${String(ended.outcome)}`}`
		)
	}

	// One drag out of the window with the real pointer: press on `from`, leave the window over the file manager, wait
	// for the OS drag (or hold through it on Windows), then end it. Returns the drag-out the page prepared in this step
	// and its end as main told the page (another id's end is never this drag's), the hand-off, and on Windows what was
	// under the pointer before the release.
	const dragOut = async (from: string, into: Rect, ending: Ending, label: string) => {
		const pid = await appPid()

		await settlePrevious(label.toUpperCase())
		await clearDialogs(page(), findings, seen)

		// Windows: a window left over the session (windows-11-arm's console prompts come back) takes the press otherwise.
		const uncovered = await desktop.uncover(pid, await rowPoint(from))

		if (uncovered !== null && uncovered !== "nothing over the app") {
			console.log(`${label}: ${uncovered}`)
		}

		await desktop.focusApp(pid)

		const since = Date.now()
		const size = await viewport()
		const cal = calibration ?? fail("not calibrated")
		const box = (await row(from).boundingBox({ timeout: PAGE_CALL_TIMEOUT_MS })) ?? fail(`the ${from} row has no box`)
		const start = toScreen(cal, { x: box.x + Math.min(box.width / 2, 120), y: box.y + box.height / 2 })
		// Past the window's right edge on the row's line, then over the file manager.
		const exit = toScreen(cal, { x: size.width + 12, y: box.y + box.height / 2 })
		const drop = dropPoint(into)
		const back = toScreen(cal, { x: size.width * 0.55, y: size.height - 48 })
		const windows = platform === "win"
		let handedOff: boolean | null = null
		let under = ""
		let released: number

		try {
			await desktop.perform(
				gesture(start)
					.at(start)
					.wait(250)
					.press()
					.wait(150)
					.glide({ x: start.x + 40, y: start.y }, 160)
					.glide(exit, 400)
					.glide(drop, 450)
					.hold(windows ? WINDOWS_HOLD_MS : 600)
					.primitives()
			)

			if (windows) {
				under = await desktop.underPointer().catch(errorMessage)
			} else {
				handedOff = await waitFor(
					"the hand-off to the OS drag",
					HAND_OFF_TIMEOUT_MS[platform],
					async () =>
						(await within("read the hand-off", PAGE_CALL_TIMEOUT_MS, page().evaluate(HANDED_OFF)).catch(() => false)) === true
							? true
							: null,
					500
				).catch(() => false)
			}

			// The button is still down from the first gesture: every move is a drag move.
			const end = gesture(drop).held().hold(1500)

			if (ending === "drop") {
				end.release()
			} else if (ending === "escape") {
				// macOS: motion after the key too, so AppKit's drag loop turns round before the release.
				end.escape()

				if (platform === "mac") {
					end.hold(500)
				} else {
					end.wait(500)
				}

				end.release()
			} else {
				end.glide(back, 700).hold(1500).release()
			}

			await desktop.perform(end.primitives())
			released = Date.now()
		} catch (error) {
			// The button never stays down for the next step.
			await desktop.perform(gesture(drop).release().primitives()).catch(() => undefined)

			throw error
		}

		await shot(`${label}-released`)

		let id: string | null = null
		let others: string[] = []
		const { ended, again } = await awaitDragEnd({
			timeoutMs: ENDED_TIMEOUT_MS,
			retryAfterMs: platform === "mac" && ending === "drop" ? LOST_RELEASE_MS : null,
			pollMs: 1000,
			ended: async () => {
				const states = (await recorded().catch(() => null))?.states ?? []

				id ??= states.find(state => state.at >= since && state.state !== "ended")?.id ?? null
				others = states
					.filter(state => state.at >= since && state.state === "ended" && state.id !== id)
					.map(state => `${state.id} ended ${String(state.outcome)}`)

				return id === null ? null : (states.find(state => state.id === id && state.state === "ended") ?? null)
			},
			// The same held path: jitter over the drop point, then the mouse-up.
			releaseAgain: async () =>
				id === null ? null : desktop.perform(gesture(drop).held().hold(600).release().primitives()).then(() => "", errorMessage)
		})

		if (again !== null) {
			findings.info(
				`${label.toUpperCase()} release`,
				`first release lost on the hosted VM: no end ${String(LOST_RELEASE_MS / 1000)} s after it, one more release over the drop point${again === "" ? "" : ` (${again})`}: ${ended === null ? "still no end" : `ended ${String(ended.outcome)}`}`
			)
		}

		lastDrag = ended === null ? id : null

		return { since, released, id, outcome: ended?.outcome ?? null, handedOff, under, others }
	}

	const expectOutcome = async (
		drag: {
			since: number
			released: number
			id: string | null
			outcome: string | null
			handedOff: boolean | null
			under: string
			others: string[]
		},
		wanted: string
	): Promise<string> => {
		const others = drag.others.length === 0 ? "" : `; meanwhile ${drag.others.join(", ")}`

		if (drag.id === null) {
			fail(`no drag-out was prepared${others}; toasts: ${await toastText()}`)
		}

		if (drag.outcome === null) {
			// macOS: whether main had begun the drag before the release.
			const main =
				platform === "mac" ? `; ${mainDragTimeline(tail(chain.userData("logs", "main.log"), 400), drag.id, drag.released)}` : ""

			fail(
				`no OS drag ended (${drag.id})${drag.handedOff === false ? " (the page never handed the drag to the OS)" : ""}${main}${others}; toasts: ${await toastText()}`
			)
		}

		if (drag.outcome !== wanted) {
			// Where the input went: the foreground window on Windows, the Escape keys the page itself saw.
			const escapes = (await recorded().catch(() => null))?.escapes.filter(escape => escape.at >= drag.since) ?? null
			const under = drag.under === "" ? "" : `; before the release: ${drag.under}`

			fail(
				`the OS drag ended ${drag.outcome}, expected ${wanted}${others}${under}; Escape keys the page saw: ${escapes === null ? "not read" : json(escapes)}`
			)
		}

		return `ended ${drag.outcome}${others}`
	}

	const nothingIn = async (dir: string): Promise<string> => {
		await sleep(NOTHING_MS)

		const left = [...(await dropped(dir)).keys()]

		if (left.length > 0) {
			fail(`written: ${left.join(", ")}`)
		}

		return `nothing in ${path.basename(dir)} ${String(NOTHING_MS / 1000)} s later`
	}

	const xvfb = platform === "linux" ? await startXvfb() : null
	let wrapped = false

	const wrapUp = async (): Promise<void> => {
		if (wrapped) {
			return
		}

		wrapped = true
		findings.attach(`${NAME}-main.log`, tail(chain.userData("logs", "main.log"), 3000))
		findings.attach(`${NAME}-output.log`, tail(chain.appOutput, 3000))
		findings.attach(`${NAME}-drops.txt`, inventory(drops))
		await shot("last")

		// The app goes first: a drag it never ended (Windows' drag loop holds main, and CDP with it) ends with it. A step
		// that bounds nothing of its own gets CLEANUP_STEP_MS; reset() and the purge bound each of their commands.
		const steps: [string, () => Promise<unknown>, boolean][] = [
			["end the app", async () => os.forceKill(pidsOf(await os.appProcesses(target))), true],
			["close the page connection", async () => chain.renderer?.browser.close(), true],
			["stop the drag desktop", () => desktop.stop(), true],
			["reset the machine", () => target.reset(), false],
			["purge the cloud directory", () => cloud.purge(cloudDir), false],
			["remove the drops", async () => rmSync(drops, { recursive: true, force: true }), false]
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

	const setUp = async (): Promise<boolean> => {
		await findings.must("D0 N installed on its own", async () => {
			await installFrom(target, path.join(options.nextDir, target.installer), options.nextVersion, options.signed)

			return `${target.installedVersion()} at ${target.executable}`
		})
		await findings.must(`D0 the drag desktop (${desktop.fileManager})`, () => desktop.prepare())
		await findings.must("D0 fixtures in the cloud", async () => {
			const seed = path.join(work, "dragout-seed")

			rmSync(seed, { recursive: true, force: true })
			writeFixtures(seed)
			await cloud.upload(seed, cloudDir)

			const listed = (await cloud.list(cloudDir)) ?? fail(`${cloudDir} is not in the cloud`)
			const dragged = listed.filter(entry => entry.path === FILE || entry.path === DIR || entry.path.startsWith(`${DIR}/`))

			expected = new Map()

			for (const entry of dragged) {
				expected.set(entry.path, {
					kind: entry.isDir ? "dir" : "file",
					size: entry.size,
					sha256: entry.isDir ? null : await cloud.sha256Of(`${cloudDir}/${entry.path}`),
					identity: null
				})
			}

			findings.attach(`${NAME}-expected.jsonl`, snapshotText(expected))

			return `${String(listed.length)} entries in ${cloudDir}; ${String(expected.size)} dragged, hashed through rclone`
		})

		await chain.connect()
		await findings.must("D0 signed in with the handed session (seeded, no login)", async () => {
			chain.signedIn = true

			return seedSession(page(), chain.client, START_TIMEOUT_MS)
		})
		findings.info(
			"D0 the master-key reminder after sign-in",
			await putOffKeysReminder(page(), 20_000).then(
				shown => (shown ? "shown; put off" : "not shown within 20 s"),
				(error: unknown) => `shown, not put off: ${errorMessage(error)}`
			)
		)

		await findings.must("D0 the drive directory lists the fixtures", async () => {
			const parts = cloudDir.split("/")
			const uuids: string[] = []

			for (let depth = 1; depth <= parts.length; depth++) {
				uuids.push(await cloud.dirId(parts.slice(0, depth).join("/")))
			}

			await page().goto(`${APP_ORIGIN}/drive/${uuids.join("/")}`, { timeout: 60_000 })
			await putOffKeysReminder(page(), 5000).catch(() => false)

			for (const name of [FILE, DIR, MOVED, DEST]) {
				await row(name).waitFor({ state: "visible", timeout: SETUP_TIMEOUT_MS })
			}

			await page().evaluate(RECORDER)

			return `${FILE}, ${DIR}, ${MOVED}, ${DEST} listed (${String(uuids.length)} directories deep)`
		})

		// A limit of the hosted runner rather than of the app: recorded and annotated, the drags skipped, never failed.
		const runnerLimit = (check: string, why: string): false => {
			findings.info(check, `not on this runner: ${why}; D1-D5 not run`)
			console.log(`::warning::${NAME} ${platform} ${options.arch}: ${check}: not on this runner, D1-D5 not run: ${why}`)

			return false
		}
		const placed = `D0 the app's window and ${desktop.fileManager}'s side by side`
		const screen = await desktop.screen()
		const dpr = Number(await page().evaluate("devicePixelRatio"))
		const planned = sideBySide(screen, Math.ceil(APP_MIN_WIDTH * (desktop.pixels ? dpr : 1)), desktop.insets)

		// macOS: the helper raised the display to its widest mode (prepare); a VM offering none wide enough is the runner's.
		if (planned === null && platform === "mac") {
			return runnerLimit(placed, `the screen ${json(screen)} is too narrow and the display offers no wider mode`)
		}

		await findings.must(placed, async () => {
			const fits = planned ?? fail(`the screen ${json(screen)} is too narrow`)
			const app = await desktop.placeApp(await appPid(), fits.app)

			layout = { app, target: fits.target }

			return `screen ${json(screen)}, devicePixelRatio ${String(dpr)}; app at ${json(app)}, ${desktop.fileManager} planned at ${json(fits.target)}`
		})

		const blocked = await desktop.inputBlocked()

		// The page must see the real pointer: its event's screen and client positions place the page on the screen.
		const calibrate = async (): Promise<string> => {
			const app = (layout ?? fail("no layout")).app
			const centre = { x: app.x + Math.round(app.width / 2), y: app.y + Math.round(app.height / 2) }
			const sent = { x: centre.x + 6, y: centre.y + 4 }
			const uncovered = await desktop.uncover(await appPid(), centre)
			// `wake`: Escape and a click on the window first, which close a shell surface left open over the session (the
			// Start menu, a console's prompt) and give the window the foreground.
			const move = async (wake: boolean) => {
				await desktop.focusApp(await appPid())
				await page().evaluate("globalThis.__filenE2eDrag.pointer = null")

				const steps = gesture(centre).at(centre)

				if (wake) {
					steps.escape().wait(300).press().wait(80).release().wait(300)
				}

				await desktop.perform(steps.wait(100).glide(sent, 100).wait(300).primitives())

				return (await recorded()).pointer
			}
			let pointer = await move(false)
			let retried = ""

			if (pointer === null && platform === "win") {
				const before = await desktop.underPointer().catch(errorMessage)
				const again = await desktop.uncover(await appPid(), centre)

				pointer = await move(true)
				retried = `; the first move reached nothing (under the pointer: ${before}; then ${again ?? "not checked"}), the second came after Escape and a click`
			}

			if (pointer === null) {
				fail(
					`no pointermove reached the page; under the pointer: ${await desktop.underPointer().catch(errorMessage)}${uncovered === null ? "" : `; before the move: ${uncovered}`}${retried}`
				)
			}

			const scale = desktop.pixels ? dpr : 1
			const landed = { x: Math.round(pointer.screenX * scale), y: Math.round(pointer.screenY * scale) }

			// The event must be where the helper put the pointer, else every later press lands elsewhere.
			if (Math.abs(landed.x - sent.x) > 3 || Math.abs(landed.y - sent.y) > 3) {
				fail(`the page saw the pointer at ${json(landed)} OS units; it was sent to ${json(sent)}`)
			}

			calibration = {
				offset: { x: pointer.screenX - pointer.clientX, y: pointer.screenY - pointer.clientY },
				scale
			}

			return `${pointer.type} at client ${String(pointer.clientX)},${String(pointer.clientY)}, screen ${String(pointer.screenX)},${String(pointer.screenY)}; offset ${json(calibration.offset)}, ${String(calibration.scale)} OS units per CSS px${uncovered === null ? "" : `; ${uncovered}`}${retried}${blocked === null ? "" : `; the system reported ${blocked}`}`
		}
		const reaches = "D0 a real pointer move reaches the page"
		const calibrated = await calibrate().then(
			detail => ({ detail, error: null }),
			(error: unknown) => ({ detail: "", error: errorMessage(error) })
		)

		if (calibrated.error === null) {
			await findings.check(reaches, () => calibrated.detail)
		} else if (platform === "mac" && blocked !== null) {
			// A hosted runner that grants no Accessibility.
			return runnerLimit(reaches, `${blocked} (${calibrated.error})`)
		} else if (platform === "win" && options.arch === "arm64") {
			// The windows-11-arm image's first-logon session: shell surfaces over the desktop take the posted input even
			// with our window under the pointer. win-x64 runs the same helper and checks the drags.
			return runnerLimit(reaches, `the session takes no posted pointer input: ${calibrated.error}`)
		} else {
			await findings.must(reaches, () => fail(calibrated.error))
		}

		await shot("placed")

		return true
	}

	const dropFileAndDirectory = async (): Promise<void> => {
		const { dir, rect } = await freshTarget("d1")

		await findings.must(`D1 ${FILE} and ${DIR} selected together`, async () => {
			await row(FILE).click({ timeout: 30_000 })
			await row(DIR).click({ modifiers: ["ControlOrMeta"], timeout: 30_000 })

			const selected = await page().locator('[role="option"][aria-selected="true"]').count()

			if (selected !== 2) {
				fail(`${String(selected)} rows selected`)
			}

			return `${desktop.fileManager} at ${json(rect)}`
		})

		const drag = await dragOut(DIR, rect, "drop", "d1")

		findings.attach(`${NAME}-d1-recorded.json`, JSON.stringify(await recorded().catch(() => null), null, "\t"))
		await findings.check(`D1 the OS drag dropped onto ${desktop.fileManager}`, () =>
			expectOutcome(drag, platform === "linux" ? "ended" : "dropped")
		)

		if (platform === "win") {
			await findings.check(
				"D1w the release under the shell's drag image counts as a drop onto Explorer, not as over our window",
				() => {
					if (drag.outcome !== "dropped") {
						fail(`ended ${String(drag.outcome)}; under the pointer before the release: ${drag.under}`)
					}

					return `dropped; under the pointer before the release: ${drag.under}`
				}
			)
		}

		await findings.check(`D1 the dropped file and directory are the cloud's, byte for byte (sha256)`, async () => {
			let differences: string[] = []

			await waitFor(
				"the dropped tree",
				FILES_TIMEOUT_MS,
				async () => {
					differences = diffSnapshots(expected, await dropped(dir), { identity: false })

					return differences.length === 0 ? true : null
				},
				2000
			).catch(() => fail(differences.join("; ")))

			return `${String(expected.size)} entries in ${path.basename(dir)}, every file's sha256 the cloud's, ${DIR}/empty present`
		})
		findings.attach(`${NAME}-d1-dropped.jsonl`, snapshotText(await dropped(dir)))
		await shot("d1-dropped")

		const files = [...expected].filter(([, node]) => node.kind === "file").map(([relPath]) => path.join(dir, ...relPath.split("/")))

		if (platform === "mac") {
			await findings.check("D1q every dropped file carries com.apple.quarantine", async () => {
				const missing: string[] = []

				for (const file of files) {
					const result = await runBounded("xattr", ["-p", "com.apple.quarantine", file], 30_000)

					if (result.status !== 0) {
						missing.push(path.relative(dir, file))
					}
				}

				if (missing.length > 0) {
					fail(`no quarantine on ${missing.join(", ")}`)
				}

				return `${String(files.length)} files quarantined`
			})
		} else if (platform === "win") {
			const result = await powershellBounded(
				files
					.map(
						file =>
							`$z = Get-Content -LiteralPath ${psQuote(file)} -Stream Zone.Identifier -ErrorAction SilentlyContinue; "${path.relative(dir, file).replaceAll("\\", "/")}: $(if ($z) { ($z -join ' ') } else { 'none' })"`
					)
					.join("\n"),
				60_000
			)

			findings.info(
				"D1q Zone.Identifier on the files Explorer wrote (information: Explorer writes them from our streams)",
				result.status === 0 ? result.stdout.trim().replace(/\r?\n/g, "; ") : `not read: ${result.stderr.trim().slice(-300)}`
			)
		} else {
			findings.info("D1q download mark", "none on Linux")
		}

		await findings.check(`D1t the drag's downloads are in the transfers feed with origin "drag", each settled done`, async () => {
			const record = await recorded()
			const transfers = record.added.filter(item => item.origin === "drag" && item.at >= drag.since)
			// A row may name an entry by its path in the drag (Explorer asks for each file of the tree).
			const names = new Set(transfers.map(item => path.posix.basename(item.name.replaceAll("\\", "/"))))

			if (transfers.length === 0) {
				fail("no drag transfer was added")
			}

			// A transfer settles a moment after its last bytes are on disk.
			const open = (settled: Recorded["settled"]) =>
				transfers.filter(item => !settled.some(entry => entry.id === item.id && entry.outcome === "done"))
			const settled = await waitFor(
				"the drag transfers to settle",
				30_000,
				async () => {
					const now = (await recorded()).settled

					return open(now).length === 0 ? now : null
				},
				1000
			).catch(() => record.settled)
			const unsettled = open(settled)

			if (!names.has(FILE) || !(names.has(DIR) || (names.has("one.txt") && names.has("two.bin")))) {
				fail(`the drag transfers are ${[...names].join(", ")}`)
			}

			if (unsettled.length > 0) {
				fail(
					`not settled done: ${unsettled.map(item => `${item.name} ${json(settled.filter(entry => entry.id === item.id))}`).join(", ")}`
				)
			}

			return `${String(transfers.length)} drag transfers (${[...names].join(", ")}), every one done`
		})
		await desktop.closeTarget()
	}

	const escapeCheck = `D2 Escape during the OS drag over ${desktop.fileManager} cancels it and writes nothing`

	const cancelled = async (ending: "escape" | "back"): Promise<void> => {
		const label = ending === "escape" ? "d2" : "d3"
		const { dir, rect } = await freshTarget(label)
		const before = (await cloud.list(cloudDir)) ?? []
		const drag = await dragOut(FILE, rect, ending, label)
		const wanted = platform === "linux" ? "ended" : "cancelled"

		if (ending === "escape") {
			await findings.check(escapeCheck, async () => {
				const outcome = await expectOutcome(drag, wanted)

				return `${outcome}; ${await nothingIn(dir)}`
			})
		} else {
			await findings.check(
				"D3 the OS drag released back over our own window is ignored: nothing written, nothing uploaded",
				async () => {
					const outcome = await expectOutcome(drag, wanted)
					const key = (entries: typeof before) =>
						entries
							.map(entry => `${entry.path} ${entry.id}`)
							.sort()
							.join("\n")
					const expected = key(before)
					// The same NOTHING_MS window as the local check, polled alongside it; stops at the first change.
					const polled = async () => {
						const deadline = Date.now() + NOTHING_MS
						let entries = (await cloud.list(cloudDir)) ?? []

						while (key(entries) === expected && Date.now() < deadline) {
							await sleep(CLOUD_POLL_MS)
							entries = (await cloud.list(cloudDir)) ?? []
						}

						return entries
					}
					const [nothing, after] = await Promise.all([nothingIn(dir), polled()])
					// Manual uploads run on the page, so a native upload row here is a regression to the old path.
					const uploads = (await recorded()).added.filter(item => item.direction === "upload" && item.at >= drag.since)

					if (uploads.length > 0) {
						fail(`uploads started: ${uploads.map(item => item.name).join(", ")}`)
					}

					if (key(after) !== expected) {
						fail(`the cloud directory changed: ${after.map(entry => entry.path).join(", ")}`)
					}

					return `${outcome}; ${nothing}; no upload (${String(NOTHING_MS / 1000)} s); the cloud directory as it was (${String(after.length)} entries)`
				}
			)
		}

		await shot(`${label}-after`)
		await desktop.closeTarget()
	}

	const moveInApp = async (): Promise<void> => {
		await settlePrevious("D4")
		await findings.check(`D4 an in-app drag moves ${MOVED} into ${DEST}, preparing no drag-out`, async () => {
			await clearDialogs(page(), findings, seen)

			const from = await rowPoint(MOVED)
			const onto = await rowPoint(DEST)

			// Windows: what covers the rows (windows-11-arm's console prompts come back) is ended first.
			for (const point of [from, onto]) {
				const uncovered = await desktop.uncover(await appPid(), point)

				if (uncovered !== null && uncovered !== "nothing over the app") {
					console.log(`D4: ${uncovered}`)
				}
			}

			await desktop.focusApp(await appPid())

			const since = Date.now()

			try {
				await desktop.perform(
					gesture(from)
						.at(from)
						.wait(250)
						.press()
						.wait(150)
						.glide({ x: from.x + 30, y: from.y }, 160)
						.glide(onto, 500)
						.hold(300)
						.release()
						.primitives()
				)
			} catch (error) {
				await desktop.perform(gesture(onto).release().primitives()).catch(() => undefined)

				throw error
			}

			// The page's SDK takes drive-write for the move, which other clients on the account may hold for minutes: the
			// wait goes on while the page's toast still shows the move running (awaitCloud's page timing).
			await awaitCloud({
				what: `${MOVED} in ${DEST} in the cloud`,
				via: { page: { name: MOVED, since, toasts } },
				probe: async remainingMs => {
					const listed = (await cloud.list(cloudDir, true, remainingMs)) ?? []

					return listed.some(entry => entry.path === `${DEST}/${MOVED}`) && !listed.some(entry => entry.path === MOVED)
						? true
						: null
				},
				pollMs: CLOUD_POLL_MS
			}).catch(async (error: unknown) => {
				const record = await recorded().catch(() => null)

				fail(
					`${errorMessage(error)}; pressed at ${json(from)}, released at ${json(onto)} OS units; the page's presses since: ${json(record?.presses.filter(press => press.at >= since) ?? null)}; drag states since: ${json(record?.states.filter(state => state.at >= since) ?? null)}; toasts: ${await toastText()}`
				)
			})

			const prepared = (await recorded()).states.filter(state => state.at >= since)

			if (prepared.length > 0) {
				fail(`the in-app drag prepared a drag-out: ${json(prepared)}`)
			}

			return `${DEST}/${MOVED} in the cloud, ${MOVED} gone from the top; no drag state`
		})
		await shot("d4-moved")
	}

	const transfersScreen = async (): Promise<void> => {
		await findings.check("D5 the transfers screen lists the drag's rows", async () => {
			// In-app navigation: main drops a row once it settled, so only this page's store still holds the finished
			// drag rows; a reload (goto) would show an empty list.
			await clearDialogs(page(), findings, seen)
			await page().locator('a[href="/transfers"]').first().click({ timeout: 30_000 })

			const rows = page().locator("[data-transfer-id]")

			await rows.first().waitFor({ state: "visible", timeout: 60_000 })

			const names = JSON.parse(
				String(
					await page().evaluate(
						`JSON.stringify([...document.querySelectorAll("[data-transfer-id]")].map(node => node.getAttribute("aria-label") ?? ""))`
					)
				)
			) as string[]

			await page()
				.screenshot({ path: path.join(artifacts, `${NAME}-transfers.png`) })
				.catch(() => undefined)

			if (!names.includes(FILE)) {
				fail(`the rows are ${names.join(", ")}`)
			}

			return `${String(names.length)} rows: ${names.join(", ")}`
		})
	}

	try {
		if (platform === "linux") {
			findings.info("D Wayland", "GNOME and KDE Wayland stay a manual check before release; this run is X11 under Xvfb")
		}

		await chain.signedOutOnFailure(async () => {
			if (await setUp()) {
				await dropFileAndDirectory()

				// A hosted-runner limit, recorded and annotated rather than failed, so the rest of the chain can gate.
				if (platform === "mac") {
					const why =
						"the hosted VM's drag session ignores a synthesized Escape and the page never sees the key (a real Mac passes it)"

					findings.info(escapeCheck, `skipped, a hosted-runner limit: ${why}`)
					console.log(`::warning::${NAME} ${platform} ${options.arch}: ${escapeCheck}: skipped, a hosted-runner limit: ${why}`)
				} else {
					await cancelled("escape")
				}

				await cancelled("back")
				await moveInApp()
				await transfersScreen()
			}
		})

		await findings.check("D sign out", () => signOut(page(), findings, chain.credentials.email, artifacts, NAME))
		await chain.quit("the app")
	} catch (error) {
		await findings.check("the chain ran to the end", () => fail(errorMessage(error)))
	} finally {
		clearTimeout(watchdog)
		await wrapUp()
	}

	findings.finish()
}
