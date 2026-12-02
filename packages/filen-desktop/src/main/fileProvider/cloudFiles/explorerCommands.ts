import { type } from "arktype"
import type { DesktopExplorerCommand, DesktopPlatform } from "@filen/shared/desktop"
import type { DesktopShellStringKey } from "@filen/shared/desktopShellStrings"
import { errorCode } from "../../atomicFile.ts"
import { CloudFilesError } from "./errors.ts"
import type { CloudFilesIdentified } from "./protocol.ts"

// File Explorer's context menu commands on the root's items (filen-cloud-files writes them, per user, when a register
// names explorerCommands): each starts the packaged app as `"<exe>" --filen-explorer-command=<action> "<item path>"`.
// A launch that finds the app running hands the command to it through the single-instance lock's additional data,
// never its argv, which Chromium may reorder; the first instance takes its own argv's.

export const EXPLORER_COMMAND_SWITCH = "--filen-explorer-command="

export type ExplorerAction = "share" | "web" | "versions"

export interface ExplorerCommand {
	action: ExplorerAction
	path: string
}

// A command as it crosses from another instance: nothing but the action and a Windows long path without a NUL.
export const explorerCommandSchema = type({
	action: "'share' | 'web' | 'versions'",
	path: type("0 < string <= 32767").narrow(value => !value.includes("\0")),
	"+": "reject"
})

// How long a command waits for the root to be served, counted from the end of startup: a launch the command started
// registers and serves the root in that time; later, a root not served answers at once.
export const EXPLORER_READY_WAIT_MS = 30_000

// How often a waiting command asks again.
export const EXPLORER_READY_POLL_MS = 500

// The most commands waiting behind the one in hand; more are dropped.
export const MAX_QUEUED_EXPLORER_COMMANDS = 4

export const WEB_APP_ORIGIN = "https://app.filen.io"

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// The command an argv carries: exactly one switch with a known action, the item's path the next element. null without
// one; `log` is told when a switch was there but the rest was not.
export function parseExplorerArgv(argv: readonly string[], log: (message: string) => void): ExplorerCommand | null {
	const at = argv.flatMap((arg, index) => (arg.startsWith(EXPLORER_COMMAND_SWITCH) ? [index] : []))

	if (at.length === 0) {
		return null
	}

	const index = at[0] ?? 0
	const command = explorerCommandSchema({ action: argv[index]?.slice(EXPLORER_COMMAND_SWITCH.length), path: argv[index + 1] })

	if (at.length > 1 || command instanceof type.errors) {
		log("explorer: the command line's File Explorer command was not one Filen writes; ignored")

		return null
	}

	return command
}

// The command a launch carries: Windows only, so elsewhere the argv is never looked at.
export function launchExplorerCommand(
	platform: DesktopPlatform,
	argv: readonly string[],
	log: (message: string) => void
): ExplorerCommand | null {
	return platform === "win32" ? parseExplorerArgv(argv, log) : null
}

// The single-instance lock, asked with the launch's command as its additional data when there is one, else exactly
// as without File Explorer commands.
export function requestInstanceLock(
	command: ExplorerCommand | null,
	request: (additionalData?: Record<string, unknown>) => boolean
): boolean {
	return command === null ? request() : request({ explorerCommand: command })
}

// A launch for "View on filen.io" only opens the browser: it starts in the tray.
export function explorerStartsHidden(command: ExplorerCommand | null): boolean {
	return command?.action === "web"
}

// What a second instance led to, for the log.
export type SecondInstanceDecision = "ignored (quitting)" | "explorer command" | "show"

// Another instance was started: a quitting app does nothing; on Windows a File Explorer command it carried is run
// instead of showing the window; otherwise the window shows. Its argv is not looked at.
export function onSecondInstance(context: {
	platform: DesktopPlatform
	quitting: boolean
	additionalData: unknown
	// null where the app offers no File Explorer commands.
	explorer: { fromSecondInstance(additionalData: unknown): boolean } | null
	showWindow(): void
}): SecondInstanceDecision {
	if (context.quitting) {
		return "ignored (quitting)"
	}

	if (context.platform === "win32" && context.explorer?.fromSecondInstance(context.additionalData) === true) {
		return "explorer command"
	}

	context.showWindow()

	return "show"
}

// Whether `target` lies in `root` or is the root, as spelled: on a drive letter with backslashes, no `.` or `..`
// component, compared ignoring case, the root with or without a trailing backslash. The helper checks again against the
// root it serves.
export function insideRoot(target: string, root: string): boolean {
	if (!/^[A-Za-z]:\\/.test(target) || target.includes("/")) {
		return false
	}

	if (
		target
			.slice(3)
			.split("\\")
			.some(component => component === "." || component === "..")
	) {
		return false
	}

	const folded = target.toLowerCase()
	const base = root.toLowerCase().replace(/\\+$/, "")

	return folded === base || folded.startsWith(`${base}\\`)
}

// Where the web app shows an item: a file in its directory, a directory itself, the root as the drive. Only the
// helper's uuids go in, on the constant origin; null when one is not a uuid.
export function explorerWebUrl(item: CloudFilesIdentified): string | null {
	const chain = item.kind === "dir" ? [...item.parents, item.uuid] : item.kind === "file" ? item.parents : []

	if (!UUID.test(item.uuid) || !chain.every(uuid => UUID.test(uuid))) {
		return null
	}

	return chain.length === 0 ? `${WEB_APP_ORIGIN}/drive` : `${WEB_APP_ORIGIN}/drive/${chain.join("/")}`
}

export type ExplorerMessage = Extract<
	DesktopShellStringKey,
	"shellExplorerNotSynced" | "shellExplorerNotReady" | "shellExplorerGone" | "shellExplorerRoot"
>

export interface ExplorerCommandsDeps {
	// The sync root.
	root: string
	// Settles once startup finished: the app lock is read and the launch's register is under way.
	whenStarted: Promise<void>
	// Locks the app now when the inactivity lock is due, as showing the window does first.
	checkInactivity(): void
	isLocked(): boolean
	showWindow(): void
	// The addon's identify; rejects with notRegistered while no root is registered.
	identify(path: string): Promise<CloudFilesIdentified>
	// Hands the command to the page, now or once it has loaded.
	sendToPage(command: DesktopExplorerCommand): void
	openExternal(url: string): Promise<void>
	// Settles once the user closed it.
	messageBox(message: ExplorerMessage): Promise<void>
	log: { info(message: string): void; warn(message: string): void }
	now(): number
	sleep(ms: number): Promise<void>
}

export interface ExplorerCommands {
	// A command from this launch's argv.
	submit(command: ExplorerCommand): void
	// Takes the command a second instance's additional data carries, true when it carried one (taken, or refused and
	// logged); false when it carried none.
	fromSecondInstance(additionalData: unknown): boolean
	// Settles once no command is in hand or waiting.
	idle(): Promise<void>
}

// Codes that mean the root is not served yet or at all, which a command waits out within the bound.
const NOT_READY = new Set(["notRegistered", "notServing", "timeout", "helperUnavailable", "shuttingDown"])

function codeOf(error: unknown): string {
	return error instanceof CloudFilesError ? error.code : errorCode(error)
}

// File Explorer's commands, one at a time: each checks its path, waits for startup and for the root to be served, asks
// the helper which drive item the path is, then shows the window and opens the dialog in the page (or a message box),
// or the web app in the browser. A locked app shows its lock screen and drops the command. Any process of the user can
// start one, so the window shows only for a command that passed those checks. Logs name the action and the outcome,
// never the path.
export function createExplorerCommands(deps: ExplorerCommandsDeps): ExplorerCommands {
	const { info, warn } = deps.log
	const queue: ExplorerCommand[] = []
	let running: Promise<void> | null = null
	let startedAt: number | null = null

	void deps.whenStarted.then(() => {
		startedAt = deps.now()
	})

	async function identify(command: ExplorerCommand): Promise<CloudFilesIdentified | ExplorerMessage | null> {
		for (;;) {
			try {
				return await deps.identify(command.path)
			} catch (error) {
				const code = codeOf(error)

				if (NOT_READY.has(code)) {
					if (deps.now() < (startedAt ?? 0) + EXPLORER_READY_WAIT_MS) {
						await deps.sleep(EXPLORER_READY_POLL_MS)

						continue
					}

					info(`explorer: ${command.action}: Filen in File Explorer is not running (${code})`)

					return "shellExplorerNotReady"
				}

				info(`explorer: ${command.action}: ${code}`)

				switch (code) {
					case "notSynced":
						return "shellExplorerNotSynced"
					case "unknownItem":
						return "shellExplorerGone"
					default:
						// notInRoot, notFound (gone since the click) and what the helper could not read: nothing to tell.
						return null
				}
			}
		}
	}

	async function act(command: ExplorerCommand, item: CloudFilesIdentified): Promise<void> {
		if (command.action === "web") {
			const url = explorerWebUrl(item)

			if (url === null) {
				warn("explorer: web: the helper named an item that is not a uuid")

				return
			}

			await deps.openExternal(url).catch((error: unknown) => {
				warn(`explorer: web: the browser did not open: ${errorCode(error)}`)
			})
			info(`explorer: web: ${item.kind} opened in the browser`)

			return
		}

		if (item.kind === "root") {
			if (command.action === "share") {
				deps.showWindow()
				await deps.messageBox("shellExplorerRoot")
			} else {
				info("explorer: versions: the root has none; ignored")
			}

			return
		}

		if (command.action === "versions") {
			if (item.kind !== "file") {
				info("explorer: versions: not a file; ignored")

				return
			}

			deps.showWindow()
			deps.sendToPage({ action: "versions", item: { type: "file", uuid: item.uuid, stableUuid: item.stableUuid } })
		} else {
			deps.showWindow()
			deps.sendToPage({
				action: "share",
				item:
					item.kind === "file"
						? { type: "file", uuid: item.uuid, stableUuid: item.stableUuid }
						: { type: "directory", uuid: item.uuid }
			})
		}

		info(`explorer: ${command.action}: ${item.kind} handed to the page`)
	}

	async function run(command: ExplorerCommand): Promise<void> {
		if (!insideRoot(command.path, deps.root)) {
			info(`explorer: ${command.action}: not in the Filen directory; ignored`)

			return
		}

		await deps.whenStarted

		// Every action, "web" too, which shows no window: an inactivity lock that is due but has not fired yet applies.
		deps.checkInactivity()

		if (deps.isLocked()) {
			deps.showWindow()
			info(`explorer: ${command.action}: the app is locked; dropped`)

			return
		}

		const outcome = await identify(command)

		if (outcome === null) {
			return
		}

		if (typeof outcome === "string") {
			// The box's window.
			deps.showWindow()
			await deps.messageBox(outcome)

			return
		}

		await act(command, outcome)
	}

	async function drain(): Promise<void> {
		for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
			try {
				await run(command)
			} catch (error) {
				warn(`explorer: ${command.action} failed: ${codeOf(error)}`)
			}
		}

		running = null
	}

	function submit(command: ExplorerCommand): void {
		if (queue.length >= MAX_QUEUED_EXPLORER_COMMANDS) {
			info(`explorer: ${command.action}: too many commands waiting; dropped`)

			return
		}

		queue.push(command)
		running ??= drain()
	}

	return {
		submit,
		fromSecondInstance: additionalData => {
			if (typeof additionalData !== "object" || additionalData === null || !Object.hasOwn(additionalData, "explorerCommand")) {
				return false
			}

			const command = explorerCommandSchema((additionalData as { explorerCommand: unknown }).explorerCommand)

			if (command instanceof type.errors) {
				info("explorer: another instance's File Explorer command was not one Filen writes; ignored")

				return true
			}

			submit(command)

			return true
		},
		idle: async () => {
			while (running !== null) {
				await running
			}
		}
	}
}
