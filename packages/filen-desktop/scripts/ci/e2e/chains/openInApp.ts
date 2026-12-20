import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type { DesktopOpenAttention } from "@filen/shared/desktop"
import { DESKTOP_SHELL_STRINGS } from "@filen/shared/desktopShellStrings"
import { JOURNAL_FILE, openCopiesRoot, TEMP_SESSION_NAME } from "../../../../src/shared/tempLayout.ts"
import { errorMessage, fail, waitFor, WaitTimeout } from "../../support.ts"
import type { Arch, Target } from "../../targets.ts"
import { APP_ORIGIN, clearDialogs, desktop, pageToasts, putOffKeysReminder, SIGN_OUT_TIMEOUT_MS, signOut, within } from "../app.ts"
import type { CloudEntry } from "../cloud.ts"
import type { MessageBoxButton } from "../os.ts"
import { appPids, offlineBlockFor, relaunchThrough, startThrough } from "../offlineBlock.ts"
import { seedSession } from "../seed.ts"
import { installFrom, START_TIMEOUT_MS, tail } from "../update.ts"
import { awaitCloud } from "../awaitCloud.ts"
import {
	awaitN,
	budgetWatchdog,
	BUSY_QUIT_BUTTON,
	inventory,
	json,
	LIVE_TIMEOUT_MS,
	type Moment,
	moment,
	openChain,
	pidsOf,
	readJson,
	SETUP_TIMEOUT_MS
} from "./common.ts"

// Chain O: a drive file opened in its default app from the packaged app N, its saves followed back to Filen. N is
// installed on its own (no update) and seeded with the run's handed session (no login); the file is seeded in the cloud
// through rclone and opened through its row's real menu entry, clicked by a page global the harness injects
// (__filenE2E.openInApp, as chain D injects its recorder: nothing of it ships in the app). The harness then edits the
// temp copy as an app saving it would and reads the cloud through rclone.
//
//   O1  the file opened: its copy at open-copies/s-*/open.txt (userData on macOS, LOCALAPPDATA on Windows), with the
//       cloud's bytes, watched (the journal says so)
//   O2  an atomic replace (open.txt.tmp renamed over the copy) goes up as a new version under the same name
//   O3  the cloud file renamed (rclone), then a save: a new version under the new name
//   O4  the cloud file given a newer version (rclone: the head gets a new uuid), then a save: the edit goes up as
//       "<name> (edited copy).txt", the cloud file left as rclone wrote it
//   O5  N cut off (offlineBlock.ts), a save (the journal: waiting), the quit through the quit prompt for open copies'
//       edits (main's message box, answered Quit), N started again still cut off, the block lifted: the edit lands
//   O6  the followed file trashed (rclone), then a save: no upload and a Needs attention entry (read through CDP);
//       Upload to Filen… into the chain's directory (the directory picker): a new file under the drive's keep-both
//       name, which is the name itself (the trashed file no longer holds it)
//   O7  the sign-out, the chain's last step, with an edit not saved (its file trashed again): main's confirm answered
//       Sign out anyway, the edit in <Downloads>/Filen unsaved edits
// The confirm before opening an executable is main's own message box and is not driven here: no executable is opened
// (it stays a manual check before release). Linux is not planned: the runners have no default app for xdg-open.

export interface OpenInAppOptions {
	target: Target
	arch: Arch
	nextDir: string
	nextVersion: string
	signed: boolean
	work: string
	artifacts: string
}

const NAME = "openinapp"
const FILE = "open.txt"
const RENAMED = "renamed.txt"
// The edited copy's name follows the cloud's current name (O3 renamed it).
const EDITED_COPY = "renamed (edited copy).txt"
// The page's English labels (filen-web locales): the row menu's entry, the Needs attention section's button and the
// directory picker's confirm.
const MENU_ENTRY = "Open in default app"
const UPLOAD_TO = "Upload to Filen…"
const UPLOAD_HERE = "Upload here"
const NEEDS_ATTENTION = "needs-attention"
// Main's message boxes and the directory a sign-out moves unsaved edits to.
// Main's boxes, each button with its index in the box's `buttons`: the quit prompt is [Quit, Cancel] (confirmUnload),
// the sign-out confirm [Wait, Sign out anyway].
const QUIT = BUSY_QUIT_BUTTON
const SIGN_OUT_ANYWAY: MessageBoxButton = { label: DESKTOP_SHELL_STRINGS.shellOpenInAppSignOutAnyway, index: 1 }
const UNSAVED_DIR = DESKTOP_SHELL_STRINGS.shellOpenInAppUnsavedDirectory
// How long an open (download, then the default app) and a save's journal state may take.
const OPEN_TIMEOUT_MS = 2 * 60 * 1000
const STATE_TIMEOUT_MS = 3 * 60 * 1000
// How long a message box may take to come up.
const BOX_TIMEOUT_MS = 60_000
// After a save that must not upload: how long the cloud is watched.
const NOTHING_MS = 15_000
const POLL_MS = 2000
// How long a save's rename may be refused while another process holds the copy, and how often it is tried.
const SAVE_RENAME_TIMEOUT_MS = 15_000
const SAVE_RENAME_POLL_MS = 250
// How long a page call may hold the chain.
const PAGE_CALL_TIMEOUT_MS = 30_000
// One step of the wrap-up that bounds nothing of its own.
const CLEANUP_STEP_MS = 60_000

// The page side: a global that opens `name`'s row menu the way the keyboard's menu key does (the app's own
// openOptionContextMenu: a contextmenu event on the row) and clicks its real "Open in default app" entry.
const HOOK = `(() => {
	globalThis.__filenE2E ??= {}
	globalThis.__filenE2E.openInApp ??= async name => {
		const row = [...document.querySelectorAll('[role="option"]')].find(option =>
			[...option.querySelectorAll("*")].some(node => node.childElementCount === 0 && node.textContent === name)
		)
		if (row === undefined) throw new Error("no row " + name)
		row.scrollIntoView({ block: "nearest" })
		const rect = row.getBoundingClientRect()
		row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: rect.left + Math.min(rect.width / 2, 120), clientY: rect.top + rect.height / 2 }))
		const deadline = Date.now() + 10000
		for (;;) {
			const entry = [...document.querySelectorAll('[role="menuitem"]')].find(item => (item.textContent ?? "").trim().startsWith(${JSON.stringify(MENU_ENTRY)}))
			if (entry !== undefined) {
				entry.click()
				return true
			}
			if (Date.now() > deadline) throw new Error("no " + ${JSON.stringify(JSON.stringify(MENU_ENTRY))} + " entry in the menu of " + name)
			await new Promise(resolve => setTimeout(resolve, 100))
		}
	}
	return true
})()`

// What the harness reads of main's journal (<open-copies root>/journal.json): ids, paths, states, kinds.
interface JournalEntry {
	id: string
	path: string
	name: string
	state: string
	attention: { kind: DesktopOpenAttention["kind"]; copyName: string | null } | null
}

function content(step: string): string {
	return `${step} ${randomBytes(8).toString("hex")}\n`
}

export async function runOpenInApp(options: OpenInAppOptions): Promise<void> {
	const { target, work, artifacts } = options
	const chain = await openChain(NAME, options, artifacts)
	const { findings, cloud, os, cloudDir } = chain
	const page = () => chain.page()
	const block = offlineBlockFor(target)
	const seen = new Set<string>()
	// Windows keeps the copies in the non-roaming app data (src/main/fileProvider/cloudFiles/paths.ts localBase).
	const localBase = path.win32.join(
		process.env["LOCALAPPDATA"] ?? path.win32.join(homedir(), "AppData", "Local"),
		path.basename(path.dirname(target.userData)),
		path.basename(target.userData)
	)
	const root = openCopiesRoot({ platform: process.platform, userData: target.userData, localBase })
	// Main's journal lives in the root: under LOCALAPPDATA on Windows, not the roaming userData.
	const journalFile = path.join(root, JOURNAL_FILE)
	const unsavedDir = path.join(homedir(), "Downloads", UNSAVED_DIR)
	let copy = ""
	let entryId = ""
	let shots = 0

	const shot = async (label: string) => {
		shots++
		await os.screenDump(path.join(artifacts, `${NAME}-${String(shots).padStart(2, "0")}-${label}.png`)).catch(() => undefined)
	}

	const journal = (): JournalEntry[] => {
		const read = readJson(journalFile)

		return typeof read === "object" && read !== null && "entries" in read && Array.isArray(read.entries)
			? (read.entries as JournalEntry[])
			: []
	}

	const entry = (): JournalEntry | null => journal().find(item => item.id === entryId) ?? null

	// Until the copy's entry is in `state` (and, for an ask, of `kind`), STATE_TIMEOUT_MS from N's latest drive-write
	// after the call (a state a cloud read or write follows); fails with the entry as it was.
	const entryIn = async (state: string, kind?: DesktopOpenAttention["kind"]): Promise<JournalEntry> =>
		awaitN(
			chain,
			moment(chain),
			`the copy's journal entry to be ${state}${kind === undefined ? "" : ` (${kind})`}`,
			STATE_TIMEOUT_MS,
			() => {
				const current = entry()

				return current?.state === state && (kind === undefined || current.attention?.kind === kind) ? current : null
			},
			{ pollMs: POLL_MS, describe: () => `the entry: ${json(entry())}` }
		)

	// The way an app saves safely: the new bytes beside the copy, renamed over it. On Windows the default app or an
	// antivirus scan may still hold the copy, so a rename refused as busy is tried again for a while.
	const save = async (text: string): Promise<void> => {
		const temp = `${copy}.tmp`
		let last: unknown = null

		writeFileSync(temp, text)

		try {
			await waitFor(
				`the rename of ${path.basename(temp)} over the copy`,
				SAVE_RENAME_TIMEOUT_MS,
				() => {
					try {
						renameSync(temp, copy)

						return true
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code

						if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
							throw error
						}

						last = error

						return null
					}
				},
				SAVE_RENAME_POLL_MS
			)
		} catch (error) {
			throw error instanceof WaitTimeout && last !== null ? last : error
		}
	}

	const listed = async (probeMs?: number): Promise<CloudEntry[]> =>
		(await cloud.list(cloudDir, false, probeMs)) ?? fail(`${cloudDir} is not in the cloud`)

	// The cloud file's text, null while it is not listed; an rclone failure throws (awaitCloud records it).
	const read = async (name: string, probeMs?: number): Promise<string | null> =>
		(await listed(probeMs)).some(item => item.path === name && !item.isDir)
			? (await cloud.cat(`${cloudDir}/${name}`, probeMs)).toString("utf8")
			: null

	// What open-in-app logged in main.log lately, for a failure.
	const openLog = () =>
		tail(chain.userData("logs", "main.log"), 20_000)
			.split("\n")
			.filter(line => line.includes("open-in-app:"))
			.slice(-5)
			.join(" | ")

	// Until the cloud file `name` holds `text`: the host's upload of a save, LIVE_TIMEOUT_MS from N's latest drive-write
	// after `from` (awaitN).
	const lands = async (name: string, text: string, from: Moment = moment(chain)): Promise<void> => {
		await awaitN(
			chain,
			from,
			`${name} in the cloud to hold the save`,
			LIVE_TIMEOUT_MS,
			async remainingMs => ((await read(name, remainingMs)) === text ? true : null),
			{
				pollMs: 3000,
				describe: async () =>
					`the directory: ${(await listed().catch(() => [])).map(item => item.path).join(", ")}; the entry: ${json(entry())}; main.log: ${openLog() || "no open-in-app line"}`
			}
		)
	}

	const idOf = async (name: string): Promise<string> =>
		(await listed()).find(item => item.path === name)?.id ?? fail(`${name} is not in ${cloudDir}`)

	// The cloud files holding `text`.
	const holding = async (text: string): Promise<string[]> => {
		const names: string[] = []

		for (const item of await listed()) {
			if (!item.isDir && (await cloud.cat(`${cloudDir}/${item.path}`)).toString("utf8") === text) {
				names.push(item.path)
			}
		}

		return names
	}

	const mainPids = async () => (await target.mainProcesses()).map(item => item.pid)

	const answer = async (button: MessageBoxButton, label: string, timeoutMs = BOX_TIMEOUT_MS): Promise<string> => {
		const answerBox = os.answerMessageBox ?? fail(`no message box driver on ${target.platform}`)

		return answerBox(button, await mainPids(), timeoutMs, path.join(artifacts, `${NAME}-${label}`))
	}

	// The account menu's sign-out; main's confirm for unsaved edits answered Sign out anyway. `required`: the confirm must
	// come; otherwise it is answered only if it comes.
	const signOutAnswering = async (required: boolean): Promise<string> => {
		// Started with the sign-out, the wait covers what comes before main's confirm can appear (dialogs over the shell
		// closed, the account menu, the page's own confirm), each bounded by SIGN_OUT_TIMEOUT_MS, then the box itself.
		const box = answer(SIGN_OUT_ANYWAY, "sign-out", SIGN_OUT_TIMEOUT_MS + BOX_TIMEOUT_MS)

		if (!required) {
			// No unsaved edit, no confirm: its wait ends on its own bound.
			box.catch(() => undefined)

			return signOut(page(), findings, chain.credentials.email, artifacts, NAME)
		}

		const [answered, signedOut] = await Promise.allSettled([box, signOut(page(), findings, chain.credentials.email, artifacts, NAME)])

		if (answered.status === "rejected") {
			fail(`main's sign-out confirm: ${errorMessage(answered.reason)}`)
		}

		if (signedOut.status === "rejected") {
			fail(`${errorMessage(signedOut.reason)} (the confirm: ${answered.value})`)
		}

		return `${signedOut.value}; the confirm: ${answered.value}`
	}

	const toDirectory = async (): Promise<number> => {
		const parts = cloudDir.split("/")
		const uuids: string[] = []

		for (let depth = 1; depth <= parts.length; depth++) {
			uuids.push(await cloud.dirId(parts.slice(0, depth).join("/")))
		}

		await page().goto(`${APP_ORIGIN}/drive/${uuids.join("/")}`, { timeout: 60_000 })
		await putOffKeysReminder(page(), 5000).catch(() => false)

		return uuids.length
	}

	let wrapped = false

	const wrapUp = async (): Promise<void> => {
		if (wrapped) {
			return
		}

		wrapped = true
		findings.attach(`${NAME}-main.log`, tail(chain.userData("logs", "main.log"), 3000))
		findings.attach(`${NAME}-output.log`, tail(chain.appOutput, 3000))
		findings.attach(`${NAME}-open-copies.txt`, inventory(root))
		findings.attach(`${NAME}-journal.json`, JSON.stringify(journal(), null, "\t"))
		findings.attach(`${NAME}-unsaved-edits.txt`, inventory(unsavedDir))
		await shot("last")

		// The app goes first (a message box left open holds its quit); reset() and the purge bound each of their commands.
		const steps: [string, () => Promise<unknown>, boolean][] = [
			["lift the offline block", () => block.lift(), true],
			["end the app", async () => os.forceKill(pidsOf(await os.appProcesses(target))), true],
			["close the page connection", async () => chain.renderer?.browser.close(), true],
			["reset the machine", () => target.reset(), false],
			["purge the cloud directory", () => cloud.purge(cloudDir), false],
			["remove the unsaved edits", async () => rmSync(unsavedDir, { recursive: true, force: true }), false]
		]

		for (const [what, cleanup, bound] of steps) {
			try {
				await (bound ? within(what, CLEANUP_STEP_MS, cleanup()) : cleanup())
			} catch (error) {
				console.log(`cleanup: ${what}: ${errorMessage(error)}`)
			}
		}
	}

	const watchdog = budgetWatchdog(NAME, findings, {
		cleanup: () => wrapUp().catch((error: unknown) => console.log(`cleanup: ${errorMessage(error)}`))
	})

	const setUp = async (seeded: string): Promise<void> => {
		await findings.must("O0 N installed on its own", async () => {
			await installFrom(target, path.join(options.nextDir, target.installer), options.nextVersion, options.signed)

			return `${target.installedVersion()} at ${target.executable}`
		})
		await findings.must("O0 the offline block prepared", () => block.prepare())
		await findings.must(`O0 ${FILE} in the cloud`, async () => {
			const local = path.join(work, "openinapp-seed", FILE)

			rmSync(path.dirname(local), { recursive: true, force: true })
			mkdirSync(path.dirname(local), { recursive: true })
			writeFileSync(local, seeded)
			await cloud.uploadFile(local, `${cloudDir}/${FILE}`)

			if ((await read(FILE)) !== seeded) {
				fail(`${cloudDir}/${FILE} does not hold what was uploaded`)
			}

			return `${cloudDir}/${FILE}, ${String(Buffer.byteLength(seeded))} bytes`
		})

		await chain.connect()
		await findings.must("O0 signed in with the handed session (seeded, no login)", async () => {
			chain.signedIn = true

			return seedSession(page(), chain.client, START_TIMEOUT_MS)
		})
		findings.info(
			"O0 the master-key reminder after sign-in",
			await putOffKeysReminder(page(), 20_000).then(
				shown => (shown ? "shown; put off" : "not shown within 20 s"),
				(error: unknown) => `shown, not put off: ${errorMessage(error)}`
			)
		)
	}

	const open = async (seeded: string): Promise<void> => {
		await findings.must(`O1 ${FILE} opened in its default app through its row's menu`, async () => {
			const depth = await toDirectory()
			const row = page()
				.getByRole("option")
				.filter({ has: page().getByText(FILE, { exact: true }) })
				.first()

			await row.waitFor({ state: "visible", timeout: SETUP_TIMEOUT_MS })
			await clearDialogs(page(), findings, seen)
			await within("inject the page global", PAGE_CALL_TIMEOUT_MS, page().evaluate(HOOK))
			await within(`open ${FILE}`, PAGE_CALL_TIMEOUT_MS, page().evaluate(`globalThis.__filenE2E.openInApp(${JSON.stringify(FILE)})`))

			const opened = await waitFor(
				`the copy of ${FILE} under ${root}, watched`,
				OPEN_TIMEOUT_MS,
				() => {
					const sessions = existsSync(root) ? readdirSync(root).filter(name => TEMP_SESSION_NAME.test(name)) : []
					const file = sessions.map(session => path.join(root, session, FILE)).find(candidate => existsSync(candidate))
					const watched = journal().find(item => path.basename(item.path) === FILE && item.state === "watching")

					return file !== undefined && watched !== undefined ? { file, watched } : null
				},
				POLL_MS
			).catch((error: unknown) => fail(`${errorMessage(error)}; the root: ${inventory(root)}; the journal: ${json(journal())}`))

			copy = opened.file
			entryId = opened.watched.id

			if (path.resolve(opened.watched.path).toLowerCase() !== path.resolve(copy).toLowerCase()) {
				fail(`the journal's entry is at ${opened.watched.path}, the copy at ${copy}`)
			}

			if (readFileSync(copy, "utf8") !== seeded) {
				fail("the copy does not hold the cloud's bytes")
			}

			return `listed ${String(depth)} directories deep; the copy at ${path.relative(root, copy)} under ${root}, the cloud's bytes, watching`
		})
		await shot("o1-opened")
	}

	const replaceAtomically = async (): Promise<void> => {
		await findings.must(`O2 an atomic replace of the copy goes up as a new version of ${FILE}`, async () => {
			const before = await idOf(FILE)
			const text = content("o2")

			await save(text)
			await lands(FILE, text)

			const names = (await listed()).map(item => item.path)

			if (names.length !== 1) {
				fail(`the directory holds ${names.join(", ")}`)
			}

			if ((await idOf(FILE)) === before) {
				fail(`${FILE} kept its uuid: no new version`)
			}

			return `${FILE} holds the save, under a new uuid; nothing else in the directory`
		})
	}

	const renameInCloud = async (): Promise<void> => {
		await findings.must(`O3 ${FILE} renamed to ${RENAMED} in the cloud, then a save: a new version under the new name`, async () => {
			await cloud.moveto(`${cloudDir}/${FILE}`, `${cloudDir}/${RENAMED}`)

			const renamed = await idOf(RENAMED)
			const text = content("o3")

			await save(text)
			await lands(RENAMED, text)

			const names = (await listed()).map(item => item.path)

			if (names.join() !== RENAMED) {
				fail(`the directory holds ${names.join(", ")}`)
			}

			if ((await idOf(RENAMED)) === renamed) {
				fail(`${RENAMED} kept its uuid: no new version`)
			}

			return `${RENAMED} holds the save, under a new uuid; ${FILE} not back`
		})
	}

	const newerInCloud = async (): Promise<void> => {
		await findings.must(
			`O4 ${RENAMED} given a newer version in the cloud, then a save: "${EDITED_COPY}", the cloud file as rclone wrote it`,
			async () => {
				const before = await idOf(RENAMED)
				const remote = content("o4-cloud")
				const local = path.join(work, "openinapp-seed", RENAMED)

				writeFileSync(local, remote)
				await cloud.uploadFile(local, `${cloudDir}/${RENAMED}`)

				if ((await idOf(RENAMED)) === before) {
					fail(`rclone's upload left ${RENAMED} under its uuid`)
				}

				const text = content("o4")

				await save(text)
				await lands(EDITED_COPY, text)

				if ((await read(RENAMED)) !== remote) {
					fail(`${RENAMED} no longer holds what rclone wrote`)
				}

				const attention = await desktop<DesktopOpenAttention[]>(page(), "window.desktop.openInApp.attention()")

				findings.info("O4 Needs attention after the edited copy", json(attention.map(item => [item.kind, item.copyName])))

				return `${EDITED_COPY} holds the save; ${RENAMED} as rclone wrote it`
			}
		)
	}

	// The edit's file in the cloud now: the edited copy O4 uploaded, which the copy follows from then on.
	const offlineQuit = async (): Promise<void> => {
		await findings.must(
			"O5 a save while cut off waits, the quit asks first, and the next start saves it once back online",
			async () => {
				const text = content("o5")
				const notes: string[] = []

				// macOS: the block matches N's group, which N gets only when started through the wrapper.
				if (block.via !== null) {
					await relaunchThrough(chain, "N-before-offline", block.via, "")
					notes.push("restarted through the offline group")
				}

				try {
					notes.push(await block.block(target, await appPids(chain)))
					await save(text)
					await entryIn("waiting")

					if ((await read(EDITED_COPY)) === text) {
						fail("the save reached the cloud through the block")
					}

					notes.push("the save waits")

					// A user's quit: a SIGTERM ends the app without asking.
					const [answered, quit] = await Promise.allSettled([answer(QUIT, "quit"), chain.quit("N-offline", "user")])

					if (answered.status === "rejected") {
						fail(`the quit prompt: ${errorMessage(answered.reason)}`)
					}

					if (quit.status === "rejected") {
						fail(`${errorMessage(quit.reason)} (the prompt: ${answered.value})`)
					}

					notes.push(`the quit prompt: ${answered.value}`)
					await startThrough(chain, block.via, "")
					await entryIn("waiting")
					notes.push("started again cut off, the save still waiting")
				} finally {
					notes.push(await block.lift())
				}

				await lands(EDITED_COPY, text)

				return `${notes.join("; ")}; ${EDITED_COPY} holds the save after the lift`
			}
		)
	}

	const trashed = async (): Promise<void> => {
		const text = content("o6")
		let before: CloudEntry[] = []
		let attentionName = ""

		await findings.must(`O6 ${EDITED_COPY} trashed in the cloud, then a save: no upload, a Needs attention entry`, async () => {
			await cloud.purgeFiles(cloudDir, EDITED_COPY)
			before = await listed()

			if (before.some(item => item.path === EDITED_COPY)) {
				fail(`${EDITED_COPY} still listed after the trash`)
			}

			await save(text)

			const asked = await entryIn("ask", "fileGone")

			await sleep(NOTHING_MS)

			const after = await listed()
			const key = (entries: readonly CloudEntry[]) =>
				entries
					.map(item => `${item.path} ${item.id}`)
					.sort()
					.join("\n")

			if (key(after) !== key(before) || (await holding(text)).length > 0) {
				fail(`the cloud directory changed: ${after.map(item => item.path).join(", ")}`)
			}

			// By address, not the rail: its transfers link renders only while there are transfers to list, and the
			// restart in O5 left none. The section reads main's list, so a load shows it.
			await page().goto(`${APP_ORIGIN}/transfers#${NEEDS_ATTENTION}`, { timeout: 60_000 })
			await putOffKeysReminder(page(), 5000).catch(() => false)
			await clearDialogs(page(), findings, seen)

			const listedEntry = page().locator(`#${NEEDS_ATTENTION} li`).filter({ hasText: asked.name })

			await listedEntry.first().waitFor({ state: "visible", timeout: 60_000 })

			const attention = await desktop<DesktopOpenAttention[]>(page(), "window.desktop.openInApp.attention()")
			const mine = attention.find(item => item.id === entryId) ?? fail(`attention() lists ${json(attention)}`)

			if (mine.kind !== "fileGone") {
				fail(`attention() says ${mine.kind}`)
			}

			attentionName = asked.name
			await shot("o6-attention")

			return `the journal asks (fileGone); Needs attention lists "${(await listedEntry.first().innerText()).replace(/\s+/g, " ")}"; the cloud directory as it was ${String(NOTHING_MS / 1000)} s later`
		})

		// The drive's keep-both name (driveKeepBothName, the SDK's naming) is the name itself while it is free, and the
		// trash freed it: the first half saw it gone from the directory.
		await findings.must(`O6 ${UPLOAD_TO} into ${cloudDir}: a new file under the keep-both name, its own`, async () => {
			await page()
				.locator(`#${NEEDS_ATTENTION} li`)
				.filter({ hasText: attentionName })
				.getByRole("button", { name: UPLOAD_TO, exact: true })
				.click({ timeout: 30_000 })

			const picker = page().getByRole("dialog").filter({ hasText: UPLOAD_HERE })

			await picker.waitFor({ state: "visible", timeout: 30_000 })

			for (const segment of cloudDir.split("/")) {
				const filter = picker.locator("input")

				if ((await filter.count()) > 0) {
					await filter.first().fill(segment, { timeout: 30_000 })
				}

				await picker.getByRole("button", { name: segment, exact: true }).dblclick({ timeout: 60_000 })
				await picker
					.getByRole("navigation")
					.getByRole("button", { name: segment, exact: true, disabled: true })
					.waitFor({ state: "visible", timeout: 60_000 })
			}

			const since = Date.now()

			await picker.getByRole("button", { name: UPLOAD_HERE, exact: true }).click({ timeout: 30_000 })

			// The page's own upload (its wasm SDK): timed by its toast, which runs while it waits for drive-write.
			const names = new Set(before.map(item => item.path))
			const { value: added } = await awaitCloud({
				what: "the uploaded file",
				via: { page: { name: attentionName, since, toasts: () => pageToasts(page(), PAGE_CALL_TIMEOUT_MS) } },
				probe: async () => {
					const fresh = (await holding(text)).filter(name => !names.has(name))

					return fresh.length > 0 ? fresh : null
				},
				pollMs: 3000,
				describe: async () => `the directory: ${(await listed().catch(() => [])).map(item => item.path).join(", ")}`
			})

			if (added.length !== 1 || added[0] !== attentionName) {
				fail(`uploaded as ${added.join(", ")}, not ${attentionName}`)
			}

			await shot("o6-uploaded")

			return `uploaded as "${added[0] ?? ""}" beside ${[...names].join(", ")}`
		})
	}

	const signOutUnsaved = async (): Promise<void> => {
		await findings.must(
			`O7 a sign-out with an edit not saved (its file trashed): confirmed Sign out anyway, the edit in Downloads/${UNSAVED_DIR}`,
			async () => {
				const followed = entry() ?? fail(`no journal entry ${entryId}`)
				const name =
					(await listed()).find(item => item.path === followed.name)?.path ?? fail(`${followed.name} is not in ${cloudDir}`)
				const text = content("o7")

				await cloud.purgeFiles(cloudDir, name)
				await save(text)
				await entryIn("ask", "fileGone")

				const signedOut = await signOutAnswering(true)
				const moved = await waitFor(
					`the edit in ${unsavedDir}`,
					60_000,
					() => {
						const files = existsSync(unsavedDir) ? readdirSync(unsavedDir) : []

						return files.find(file => readFileSync(path.join(unsavedDir, file), "utf8") === text) ?? null
					},
					POLL_MS
				).catch((error: unknown) => fail(`${errorMessage(error)}: ${inventory(unsavedDir)}`))

				return `${name} trashed, the save asked; ${signedOut}; ${UNSAVED_DIR}/${moved} holds the edit`
			}
		)
	}

	try {
		const seeded = content("o1")

		try {
			await setUp(seeded)
			await open(seeded)
			await replaceAtomically()
			await renameInCloud()
			await newerInCloud()
			await offlineQuit()
			await trashed()
		} catch (error) {
			if (chain.signedIn && chain.renderer !== null) {
				// The sign-out deletes the logs: the app's side of the failure is kept first.
				findings.attach(`${NAME}-main-before-failure-sign-out.log`, tail(chain.userData("logs", "main.log"), 100_000))
				await findings.check("sign out after the failure", () => signOutAnswering(false))
			}

			throw error
		}

		await signOutUnsaved()
		await chain.quit("the app")
	} catch (error) {
		await findings.check("the chain ran to the end", () => fail(errorMessage(error)))
	} finally {
		clearTimeout(watchdog)
		await wrapUp()
	}

	findings.finish()
}
