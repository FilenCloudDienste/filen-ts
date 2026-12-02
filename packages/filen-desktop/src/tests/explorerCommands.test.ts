import { type } from "arktype"
import { describe, expect, it, vi } from "vitest"
import type { DesktopExplorerCommand } from "@filen/shared/desktop"
import { CloudFilesError } from "../main/fileProvider/cloudFiles/errors.ts"
import {
	createExplorerCommands,
	EXPLORER_READY_POLL_MS,
	EXPLORER_READY_WAIT_MS,
	type ExplorerCommand,
	explorerCommandSchema,
	type ExplorerMessage,
	explorerStartsHidden,
	explorerWebUrl,
	insideRoot,
	launchExplorerCommand,
	MAX_QUEUED_EXPLORER_COMMANDS,
	onSecondInstance,
	parseExplorerArgv,
	requestInstanceLock
} from "../main/fileProvider/cloudFiles/explorerCommands.ts"
import type { CloudFilesIdentified } from "../main/fileProvider/cloudFiles/protocol.ts"
import { createExplorerCommandRelay, EXPLORER_COMMAND_HOLD_MS } from "../preload/explorerCommands.ts"

const ROOT = "C:\\Users\\u\\Filen"
const EXE = "C:\\Program Files\\Filen\\Filen.exe"
const A = "00000000-0000-0000-0000-000000000201"
const B = "00000000-0000-0000-0000-000000000202"
const FILE_VERSION = "00000000-0000-0000-0000-000000000303"
const FILE_STABLE = "00000000-0000-0000-0000-000000000302"
const ACCOUNT_ROOT = "00000000-0000-0000-0000-000000000100"

const FILE: CloudFilesIdentified = { kind: "file", uuid: FILE_VERSION, stableUuid: FILE_STABLE, parents: [A, B] }
const DIR: CloudFilesIdentified = { kind: "dir", uuid: B, parents: [A] }
const ROOT_ITEM: CloudFilesIdentified = { kind: "root", uuid: ACCOUNT_ROOT, parents: [] }

describe("parseExplorerArgv", () => {
	function parse(argv: string[]) {
		const logged: string[] = []

		return { command: parseExplorerArgv(argv, message => logged.push(message)), logged }
	}

	it("takes the switch's action and the next element as the path", () => {
		expect(parse([EXE, "--filen-explorer-command=share", `${ROOT}\\my file (1).txt`])).toEqual({
			command: { action: "share", path: `${ROOT}\\my file (1).txt` },
			logged: []
		})
		expect(parse([EXE, "--some-chromium-flag", "--filen-explorer-command=versions", `${ROOT}\\a&b %x% ^c.txt`]).command).toEqual({
			action: "versions",
			path: `${ROOT}\\a&b %x% ^c.txt`
		})
		expect(parse([EXE, "--filen-explorer-command=web", `${ROOT}\\Ünïcödé 文件.txt`]).command).toEqual({
			action: "web",
			path: `${ROOT}\\Ünïcödé 文件.txt`
		})
	})

	it("is null without the switch, and says nothing", () => {
		expect(parse([EXE])).toEqual({ command: null, logged: [] })
		expect(parse([EXE, "--hidden"])).toEqual({ command: null, logged: [] })
	})

	it("is null, with one line, for a switch Filen never writes", () => {
		for (const argv of [
			[EXE, "--filen-explorer-command=share", `${ROOT}\\a`, "--filen-explorer-command=web", `${ROOT}\\b`],
			[EXE, "--filen-explorer-command=delete", `${ROOT}\\a`],
			[EXE, "--filen-explorer-command=", `${ROOT}\\a`],
			[EXE, "--filen-explorer-command=share"],
			[EXE, "--filen-explorer-command=share", ""],
			[EXE, "--filen-explorer-command=share", `${ROOT}\\a\0b`]
		]) {
			const { command, logged } = parse(argv)

			expect(command, argv.join(" ")).toBeNull()
			expect(logged, argv.join(" ")).toEqual(["explorer: the command line's File Explorer command was not one Filen writes; ignored"])
		}
	})

	it("never looks at the argv outside Windows", () => {
		const logged: string[] = []

		expect(launchExplorerCommand("darwin", [EXE, "--filen-explorer-command=share", ROOT], message => logged.push(message))).toBeNull()
		expect(launchExplorerCommand("linux", [EXE, "--filen-explorer-command=share", ROOT], message => logged.push(message))).toBeNull()
		expect(launchExplorerCommand("win32", [EXE, "--filen-explorer-command=share", ROOT], message => logged.push(message))).toEqual({
			action: "share",
			path: ROOT
		})
		expect(logged).toEqual([])
	})
})

describe("explorerCommandSchema", () => {
	it("takes only an action Filen writes and a long path without a NUL", () => {
		expect(explorerCommandSchema({ action: "web", path: ROOT })).toEqual({ action: "web", path: ROOT })
		expect(explorerCommandSchema({ action: "share", path: "x".repeat(32767) })).not.toBeInstanceOf(type.errors)

		for (const value of [
			{ action: "share", path: ROOT, extra: 1 },
			{ action: "open", path: ROOT },
			{ action: "share", path: 1 },
			{ action: "share" },
			{ path: ROOT },
			{ action: "share", path: "" },
			{ action: "share", path: "a\0b" },
			{ action: "share", path: "x".repeat(32768) },
			"share",
			null
		]) {
			expect(explorerCommandSchema(value), JSON.stringify(value)).toBeInstanceOf(type.errors)
		}
	})
})

describe("insideRoot", () => {
	it("takes the root and what is below it, ignoring case", () => {
		expect(insideRoot(ROOT, ROOT)).toBe(true)
		expect(insideRoot(`${ROOT}\\`, ROOT)).toBe(true)
		expect(insideRoot("c:\\users\\U\\filen\\a\\b.txt", ROOT)).toBe(true)
		expect(insideRoot(`${ROOT}\\a\\..b.txt`, ROOT)).toBe(true)
	})

	it("takes a root spelled with a trailing backslash, and a drive's root", () => {
		expect(insideRoot(`${ROOT}\\a.txt`, `${ROOT}\\`)).toBe(true)
		expect(insideRoot(ROOT, `${ROOT}\\`)).toBe(true)
		expect(insideRoot("C:\\Users\\u\\Filen2\\a.txt", `${ROOT}\\`)).toBe(false)
		expect(insideRoot("D:\\a.txt", "D:\\")).toBe(true)
		expect(insideRoot("C:\\a.txt", "D:\\")).toBe(false)
	})

	it("refuses a sibling, a dot component and every other spelling", () => {
		for (const target of [
			"C:\\Users\\u\\Filen Dev\\a.txt",
			"C:\\Users\\u\\Filen2",
			"C:\\Users\\u",
			`${ROOT}\\..\\secret.txt`,
			`${ROOT}\\a\\.\\b.txt`,
			`${ROOT}\\..`,
			"C:/Users/u/Filen/a.txt",
			`${ROOT}\\a/b.txt`,
			"\\\\server\\share\\Filen\\a.txt",
			"\\\\?\\C:\\Users\\u\\Filen\\a.txt",
			"Filen\\a.txt",
			"D:\\Users\\u\\Filen\\a.txt"
		]) {
			expect(insideRoot(target, ROOT), target).toBe(false)
		}

		expect(insideRoot("C:\\Users\\u\\Filen\\a.txt", "C:\\Users\\u\\Filen Dev")).toBe(false)
	})

	// Windows reads a stream, a trailing dot or space and a short name otherwise than spelled: below the root, the helper
	// decides (its identify refuses a name Windows cannot hold as spelled, and answers only for a placeholder of the root).
	it("leaves a stream, a trailing dot or space and a short name below the root to the helper", () => {
		for (const target of [
			`${ROOT}\\a.txt:hidden`,
			`${ROOT}\\a.txt::$DATA`,
			`${ROOT}\\a.txt.`,
			`${ROOT}\\a.txt `,
			`${ROOT}\\dir.\\a.txt`,
			`${ROOT}\\LONGNA~1.TXT`
		]) {
			expect(insideRoot(target, ROOT), target).toBe(true)
		}
	})

	it("refuses the root spelled as Windows alone reads it: by its short name, a trailing dot or space, or a stream", () => {
		for (const target of [
			"C:\\Users\\u\\FILEN~1\\a.txt",
			"C:\\Users\\U~1\\Filen\\a.txt",
			`${ROOT}.\\a.txt`,
			`${ROOT} \\a.txt`,
			`${ROOT}::$INDEX_ALLOCATION\\a.txt`,
			`${ROOT}:stream`,
			"\\\\.\\C:\\Users\\u\\Filen\\a.txt",
			"\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Users\\u\\Filen\\a.txt"
		]) {
			expect(insideRoot(target, ROOT), target).toBe(false)
		}
	})
})

describe("explorerWebUrl", () => {
	it("opens a file's directory, a directory itself and the root as the drive", () => {
		expect(explorerWebUrl(FILE)).toBe(`https://app.filen.io/drive/${A}/${B}`)
		expect(explorerWebUrl({ ...FILE, parents: [] })).toBe("https://app.filen.io/drive")
		expect(explorerWebUrl(DIR)).toBe(`https://app.filen.io/drive/${A}/${B}`)
		expect(explorerWebUrl({ ...DIR, parents: [] })).toBe(`https://app.filen.io/drive/${B}`)
		expect(explorerWebUrl(ROOT_ITEM)).toBe("https://app.filen.io/drive")
	})

	it("is null for anything but uuids", () => {
		expect(explorerWebUrl({ ...DIR, uuid: "../../x" })).toBeNull()
		expect(explorerWebUrl({ ...FILE, parents: [A, "evil.example"] })).toBeNull()
		expect(explorerWebUrl({ ...FILE, uuid: "x" })).toBeNull()
		expect(explorerWebUrl({ ...DIR, parents: [A.toUpperCase().replace(/0/g, "A")] })).toBeNull()
	})
})

describe("the single-instance lock and a second instance", () => {
	it("asks the lock exactly as before without a command", () => {
		const request = vi.fn((..._args: unknown[]) => true)

		expect(requestInstanceLock(null, request)).toBe(true)
		expect(request).toHaveBeenCalledTimes(1)
		expect(request.mock.calls[0]).toEqual([])
	})

	it("hands a launch's command over as the lock's additional data", () => {
		const request = vi.fn((..._args: unknown[]) => false)
		const command: ExplorerCommand = { action: "share", path: `${ROOT}\\a.txt` }

		expect(requestInstanceLock(command, request)).toBe(false)
		expect(request.mock.calls[0]).toEqual([{ explorerCommand: command }])
	})

	it("shows the window on macOS whatever the additional data says", () => {
		const explorer = { fromSecondInstance: vi.fn(() => true) }
		const showWindow = vi.fn()

		onSecondInstance({
			platform: "darwin",
			quitting: false,
			additionalData: { explorerCommand: { action: "share", path: ROOT } },
			explorer,
			showWindow
		})
		expect(onSecondInstance({ platform: "darwin", quitting: false, additionalData: undefined, explorer: null, showWindow })).toBe(
			"show"
		)

		expect(showWindow).toHaveBeenCalledTimes(2)
		expect(explorer.fromSecondInstance).not.toHaveBeenCalled()
	})

	it("does nothing while quitting", () => {
		const explorer = { fromSecondInstance: vi.fn(() => true) }
		const showWindow = vi.fn()

		for (const platform of ["darwin", "win32"] as const) {
			expect(onSecondInstance({ platform, quitting: true, additionalData: {}, explorer, showWindow })).toBe("ignored (quitting)")
		}

		expect(showWindow).not.toHaveBeenCalled()
		expect(explorer.fromSecondInstance).not.toHaveBeenCalled()
	})

	it("on Windows runs a carried command instead of showing the window, and shows it without one", () => {
		const taken: unknown[] = []
		const explorer = {
			fromSecondInstance: (data: unknown) => {
				taken.push(data)

				return typeof data === "object" && data !== null && "explorerCommand" in data
			}
		}
		const showWindow = vi.fn()
		const data = { explorerCommand: { action: "web", path: ROOT } }

		expect(onSecondInstance({ platform: "win32", quitting: false, additionalData: data, explorer, showWindow })).toBe(
			"explorer command"
		)
		expect(showWindow).not.toHaveBeenCalled()

		expect(onSecondInstance({ platform: "win32", quitting: false, additionalData: {}, explorer, showWindow })).toBe("show")
		expect(showWindow).toHaveBeenCalledTimes(1)
		expect(taken).toEqual([data, {}])
	})

	it("starts in the tray only for View on filen.io", () => {
		expect(explorerStartsHidden(null)).toBe(false)
		expect(explorerStartsHidden({ action: "web", path: ROOT })).toBe(true)
		expect(explorerStartsHidden({ action: "share", path: ROOT })).toBe(false)
		expect(explorerStartsHidden({ action: "versions", path: ROOT })).toBe(false)
	})
})

type Answer = CloudFilesIdentified | CloudFilesError

function setup(options: { locked?: boolean; lockDue?: boolean; started?: boolean; answers?: (path: string, call: number) => Answer } = {}) {
	let clock = 1_000_000
	let locked = options.locked ?? false
	const started = Promise.withResolvers<void>()
	const calls: string[] = []
	const sent: DesktopExplorerCommand[] = []
	const opened: string[] = []
	const boxes: ExplorerMessage[] = []
	const infos: string[] = []
	const warns: string[] = []
	const asked: string[] = []
	let call = 0
	const commands = createExplorerCommands({
		root: ROOT,
		whenStarted: started.promise,
		// The inactivity lock's check: locks the app when the lock is due.
		checkInactivity: () => {
			if (options.lockDue === true) {
				locked = true
			}
		},
		isLocked: () => locked,
		showWindow: () => calls.push("showWindow"),
		identify: target => {
			asked.push(target)
			calls.push("identify")

			const answer = options.answers?.(target, call++) ?? FILE

			return answer instanceof CloudFilesError ? Promise.reject(answer) : Promise.resolve(answer)
		},
		sendToPage: command => {
			calls.push("send")
			sent.push(command)
		},
		openExternal: url => {
			calls.push("openExternal")
			opened.push(url)

			return Promise.resolve()
		},
		messageBox: message => {
			calls.push("messageBox")
			boxes.push(message)

			return Promise.resolve()
		},
		log: { info: message => infos.push(message), warn: message => warns.push(message) },
		now: () => clock,
		sleep: ms => {
			clock += ms

			return Promise.resolve()
		}
	})

	if (options.started !== false) {
		started.resolve()
	}

	return {
		commands,
		calls,
		sent,
		opened,
		boxes,
		infos,
		warns,
		asked,
		start: () => {
			started.resolve()
		},
		lock: (value: boolean) => {
			locked = value
		},
		advance: (ms: number) => {
			clock += ms
		},
		clock: () => clock
	}
}

// Lets the controller note when startup ended.
async function afterStartup(): Promise<void> {
	await Promise.resolve()
}

const notServing = () => new CloudFilesError("notServing", "reply", "the root is not served")
const notRegistered = () => new CloudFilesError("notRegistered", "local")

describe("createExplorerCommands", () => {
	it("shows the window once the helper named the item, then opens the link dialog of a file in the page", async () => {
		const { commands, calls, sent, asked } = setup()

		commands.submit({ action: "share", path: `${ROOT}\\a\\b.txt` })
		await commands.idle()

		expect(calls).toEqual(["identify", "showWindow", "send"])
		expect(asked).toEqual([`${ROOT}\\a\\b.txt`])
		expect(sent).toEqual([{ action: "share", item: { type: "file", uuid: FILE_VERSION, stableUuid: FILE_STABLE } }])
	})

	it("opens a directory's link dialog, and the root's box", async () => {
		const answers = [DIR, ROOT_ITEM]
		const { commands, sent, boxes } = setup({ answers: (_path, call) => answers[call] ?? FILE })

		commands.submit({ action: "share", path: `${ROOT}\\a\\b` })
		commands.submit({ action: "share", path: ROOT })
		await commands.idle()

		expect(sent).toEqual([{ action: "share", item: { type: "directory", uuid: B } }])
		expect(boxes).toEqual(["shellExplorerRoot"])
	})

	it("opens a file's version history, and ignores one for a directory or the root", async () => {
		const answers = [FILE, DIR, ROOT_ITEM]
		const { commands, sent, boxes, infos } = setup({ answers: (_path, call) => answers[call] ?? FILE })

		for (const name of ["a.txt", "dir", ""]) {
			commands.submit({ action: "versions", path: name === "" ? ROOT : `${ROOT}\\${name}` })
		}

		await commands.idle()

		expect(sent).toEqual([{ action: "versions", item: { type: "file", uuid: FILE_VERSION, stableUuid: FILE_STABLE } }])
		expect(boxes).toEqual([])
		expect(infos).toContain("explorer: versions: not a file; ignored")
		expect(infos).toContain("explorer: versions: the root has none; ignored")
	})

	it("opens the web app in the browser without showing the window", async () => {
		const answers = [FILE, DIR, ROOT_ITEM]
		const { commands, calls, opened, sent } = setup({ answers: (_path, call) => answers[call] ?? FILE })

		for (let index = 0; index < 3; index++) {
			commands.submit({ action: "web", path: `${ROOT}\\x` })
		}

		await commands.idle()

		expect(calls).not.toContain("showWindow")
		expect(sent).toEqual([])
		expect(opened).toEqual([
			`https://app.filen.io/drive/${A}/${B}`,
			`https://app.filen.io/drive/${A}/${B}`,
			"https://app.filen.io/drive"
		])
	})

	it("ignores a path outside the root before anything else, with a line that names no path", async () => {
		const { commands, calls, infos } = setup()

		commands.submit({ action: "share", path: "C:\\Users\\u\\Filen Dev\\a.txt" })
		commands.submit({ action: "web", path: `${ROOT}\\..\\a.txt` })
		await commands.idle()

		expect(calls).toEqual([])
		expect(infos).toEqual([
			"explorer: share: not in the Filen directory; ignored",
			"explorer: web: not in the Filen directory; ignored"
		])
	})

	it("drops a command while the app is locked, after showing its lock screen", async () => {
		for (const action of ["share", "versions", "web"] as const) {
			const { commands, calls, infos } = setup({ locked: true })

			commands.submit({ action, path: `${ROOT}\\a.txt` })
			await commands.idle()

			expect(calls, action).toEqual(["showWindow"])
			expect(infos, action).toEqual([`explorer: ${action}: the app is locked; dropped`])
		}
	})

	it("asks the helper about a path Windows reads otherwise than spelled, and goes by its answer", async () => {
		const answers: Record<string, Answer> = {
			// identify refuses a name Windows cannot hold as spelled (a stream, a trailing dot) as not synced.
			[`${ROOT}\\a.txt:hidden`]: new CloudFilesError("notSynced", "reply", "the item is not synced with the drive"),
			[`${ROOT}\\a.txt.`]: new CloudFilesError("notSynced", "reply", "the item is not synced with the drive"),
			[`${ROOT}\\gone.txt `]: new CloudFilesError("notFound", "reply", "nothing is at the path"),
			// A short name Windows resolves to the placeholder is that item.
			[`${ROOT}\\LONGNA~1.TXT`]: FILE
		}
		const { commands, calls, asked, boxes, sent } = setup({ answers: target => answers[target] ?? ROOT_ITEM })

		for (const target of Object.keys(answers)) {
			commands.submit({ action: "share", path: target })
		}

		await commands.idle()

		expect(asked).toEqual(Object.keys(answers))
		expect(boxes).toEqual(["shellExplorerNotSynced", "shellExplorerNotSynced"])
		expect(sent).toEqual([{ action: "share", item: { type: "file", uuid: FILE_VERSION, stableUuid: FILE_STABLE } }])
		// Not for the path nothing is at.
		expect(calls.filter(entry => entry === "showWindow")).toHaveLength(3)
	})

	it("while locked, shows the lock screen only for a path in the root and never asks the helper", async () => {
		const { commands, calls, asked, infos } = setup({ locked: true })

		commands.submit({ action: "share", path: `${ROOT}\\a.txt:hidden` })
		commands.submit({ action: "versions", path: "C:\\Users\\u\\FILEN~1\\a.txt" })
		commands.submit({ action: "web", path: `${ROOT}\\..\\..\\x` })
		await commands.idle()

		expect(asked).toEqual([])
		expect(calls).toEqual(["showWindow"])
		expect(infos).toEqual([
			"explorer: share: the app is locked; dropped",
			"explorer: versions: not in the Filen directory; ignored",
			"explorer: web: not in the Filen directory; ignored"
		])
	})

	it("drops every action, View on filen.io too, once the inactivity lock is due though it has not fired", async () => {
		for (const action of ["share", "versions", "web"] as const) {
			const { commands, asked, sent, opened, infos } = setup({ lockDue: true })

			commands.submit({ action, path: `${ROOT}\\a.txt` })
			await commands.idle()

			expect(asked, action).toEqual([])
			expect(sent, action).toEqual([])
			expect(opened, action).toEqual([])
			expect(infos, action).toEqual([`explorer: ${action}: the app is locked; dropped`])
		}
	})

	it("waits for startup before looking at the lock and the helper, and before showing the window", async () => {
		const { commands, calls, start, lock } = setup({ started: false, locked: true })

		commands.submit({ action: "share", path: `${ROOT}\\a.txt` })
		await Promise.resolve()
		expect(calls).toEqual([])

		// The app lock is read by the end of startup.
		lock(false)
		start()
		await commands.idle()
		expect(calls).toEqual(["identify", "showWindow", "send"])
	})

	it("shows no window for a command the helper does not answer with an item or a message, and shows it before a message", async () => {
		for (const [error, shown] of [
			[new CloudFilesError("notInRoot", "reply"), false],
			[new CloudFilesError("notFound", "reply"), false],
			[new CloudFilesError("notSynced", "reply"), true]
		] as const) {
			const { commands, calls, advance } = setup({ answers: () => error })

			await afterStartup()
			advance(EXPLORER_READY_WAIT_MS)
			commands.submit({ action: "share", path: `${ROOT}\\a.txt` })
			await commands.idle()

			expect(calls, error.code).toEqual(shown ? ["identify", "showWindow", "messageBox"] : ["identify"])
		}
	})

	it("on a launch, asks again until the root is served", async () => {
		const { commands, sent, boxes, asked, start, clock } = setup({
			started: false,
			answers: (_path, call) => (call >= 3 ? FILE : call === 0 ? notRegistered() : notServing())
		})

		commands.submit({ action: "share", path: `${ROOT}\\a.txt` })
		const startedAt = clock()

		start()
		await commands.idle()

		expect(asked).toHaveLength(4)
		expect(clock() - startedAt).toBe(3 * EXPLORER_READY_POLL_MS)
		expect(sent).toHaveLength(1)
		expect(boxes).toEqual([])
	})

	it("tells Filen in File Explorer is not running once 30 s after startup passed", async () => {
		const { commands, sent, boxes, asked, clock, infos } = setup({ answers: () => notRegistered() })
		const startedAt = clock()

		commands.submit({ action: "versions", path: `${ROOT}\\a.txt` })
		await commands.idle()

		expect(clock() - startedAt).toBe(EXPLORER_READY_WAIT_MS)
		expect(asked).toHaveLength(EXPLORER_READY_WAIT_MS / EXPLORER_READY_POLL_MS + 1)
		expect(sent).toEqual([])
		expect(boxes).toEqual(["shellExplorerNotReady"])
		expect(infos.at(-1)).toBe("explorer: versions: Filen in File Explorer is not running (notRegistered)")
	})

	it("answers at once later in the run", async () => {
		const { commands, boxes, asked, advance } = setup({ answers: () => notServing() })

		await afterStartup()
		advance(EXPLORER_READY_WAIT_MS)
		commands.submit({ action: "share", path: `${ROOT}\\a.txt` })
		await commands.idle()

		expect(asked).toHaveLength(1)
		expect(boxes).toEqual(["shellExplorerNotReady"])
	})

	it("tells what each of the helper's answers means", async () => {
		const cases: [CloudFilesError, ExplorerMessage | null][] = [
			[new CloudFilesError("notSynced", "reply"), "shellExplorerNotSynced"],
			[new CloudFilesError("unknownItem", "reply"), "shellExplorerGone"],
			[new CloudFilesError("notInRoot", "reply"), null],
			[new CloudFilesError("notFound", "reply"), null],
			[new CloudFilesError("io", "reply"), null],
			[new CloudFilesError("timeout", "local"), "shellExplorerNotReady"],
			[new CloudFilesError("helperUnavailable", "local"), "shellExplorerNotReady"]
		]

		for (const [error, message] of cases) {
			for (const action of ["share", "web", "versions"] as const) {
				const { commands, boxes, sent, opened, advance } = setup({ answers: () => error })

				await afterStartup()
				advance(EXPLORER_READY_WAIT_MS)
				commands.submit({ action, path: `${ROOT}\\a.txt` })
				await commands.idle()

				expect(boxes, `${error.code} ${action}`).toEqual(message === null ? [] : [message])
				expect(sent).toEqual([])
				expect(opened).toEqual([])
			}
		}
	})

	it("runs one command at a time and drops those past the queue", async () => {
		const { commands, sent, asked, infos } = setup()

		// The first is in hand at once; the queue fills behind it.
		for (let index = 0; index <= MAX_QUEUED_EXPLORER_COMMANDS + 2; index++) {
			commands.submit({ action: "share", path: `${ROOT}\\${index}.txt` })
		}

		await commands.idle()

		expect(asked).toEqual(Array.from({ length: 1 + MAX_QUEUED_EXPLORER_COMMANDS }, (_, index) => `${ROOT}\\${index}.txt`))
		expect(sent).toHaveLength(1 + MAX_QUEUED_EXPLORER_COMMANDS)
		expect(infos.filter(line => line === "explorer: share: too many commands waiting; dropped")).toHaveLength(2)
	})

	it("takes a second instance's command only from its additional data's explorerCommand", async () => {
		const { commands, sent, infos } = setup()

		expect(commands.fromSecondInstance(undefined)).toBe(false)
		expect(commands.fromSecondInstance({})).toBe(false)
		expect(commands.fromSecondInstance("share")).toBe(false)
		expect(commands.fromSecondInstance({ explorerCommand: { action: "share", path: ROOT, url: "https://evil.example" } })).toBe(true)
		expect(infos).toEqual(["explorer: another instance's File Explorer command was not one Filen writes; ignored"])
		expect(sent).toEqual([])

		expect(commands.fromSecondInstance({ explorerCommand: { action: "share", path: `${ROOT}\\a.txt` } })).toBe(true)
		await commands.idle()
		expect(sent).toHaveLength(1)
	})

	it("logs a browser that did not open, and goes on", async () => {
		const warns: string[] = []
		const failing = createExplorerCommands({
			root: ROOT,
			whenStarted: Promise.resolve(),
			checkInactivity: () => undefined,
			isLocked: () => false,
			showWindow: () => undefined,
			identify: () => Promise.resolve(DIR),
			sendToPage: () => undefined,
			openExternal: () => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" })),
			messageBox: () => Promise.resolve(),
			log: { info: () => undefined, warn: message => warns.push(message) },
			now: () => 0,
			sleep: () => Promise.resolve()
		})

		failing.submit({ action: "web", path: ROOT })
		await failing.idle()

		expect(warns).toEqual(["explorer: web: the browser did not open: ENOENT"])
	})
})

describe("the preload's explorer command relay", () => {
	const SHARE: DesktopExplorerCommand = { action: "share", item: { type: "directory", uuid: B } }
	const VERSIONS: DesktopExplorerCommand = { action: "versions", item: { type: "file", uuid: FILE_VERSION, stableUuid: FILE_STABLE } }

	it("holds the latest command for the first subscriber, then hands each over", () => {
		const relay = createExplorerCommandRelay()
		const got: DesktopExplorerCommand[] = []

		relay.push(SHARE)
		relay.push(VERSIONS)

		const unsubscribe = relay.subscribe(command => got.push(command))

		expect(got).toEqual([VERSIONS])

		relay.push(SHARE)
		expect(got).toEqual([VERSIONS, SHARE])

		unsubscribe()
		relay.push(VERSIONS)
		expect(got).toEqual([VERSIONS, SHARE])

		const late: DesktopExplorerCommand[] = []

		relay.subscribe(command => late.push(command))
		expect(late).toEqual([VERSIONS])
	})

	it("drops a held command once it waited past its hold, as the page signed in later may be another account's", () => {
		let clock = 1000
		const relay = createExplorerCommandRelay(() => clock)
		const got: DesktopExplorerCommand[] = []

		relay.push(SHARE)
		clock += EXPLORER_COMMAND_HOLD_MS
		relay.subscribe(command => got.push(command))()
		expect(got).toEqual([SHARE])

		relay.push(VERSIONS)
		clock += EXPLORER_COMMAND_HOLD_MS + 1
		relay.subscribe(command => got.push(command))
		expect(got).toEqual([SHARE])
	})
})
