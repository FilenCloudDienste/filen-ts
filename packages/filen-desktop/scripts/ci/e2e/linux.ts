import { spawn, type ChildProcess } from "node:child_process"
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync
} from "node:fs"
import os from "node:os"
import { crc32, deflateSync } from "node:zlib"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { errorMessage, fail, run, runBounded, waitFor } from "../support.ts"
import { linuxExe, linuxParent } from "../targets.ts"

// Linux desktop session pieces of the deep chains: the GTK folder chooser driven with xdotool under Xvfb (no window
// manager, so focus is set on the window itself), mounts, the keyring and the package manager. Every tool runs
// bounded.

const TOOL_TIMEOUT_MS = 30_000
const DIALOG_TIMEOUT_MS = 60_000

async function xdotool(args: string[]): Promise<string> {
	const result = await runBounded("xdotool", args, TOOL_TIMEOUT_MS)

	if (result.status !== 0) {
		fail(`xdotool ${args.join(" ")}: ${result.timedOut ? "timed out" : `exit ${String(result.status)}`} ${result.stderr.trim()}`)
	}

	return result.stdout.trim()
}

async function windowsNamed(title: string): Promise<string[]> {
	const result = await runBounded("xdotool", ["search", "--onlyvisible", "--name", `^${title}$`], TOOL_TIMEOUT_MS)

	return result.status === 0 ? result.stdout.split("\n").filter(line => line.trim() !== "") : []
}

// An X window dump of a 24-bit TrueColor screen (Xvfb's: 32 bits per pixel, ZPixmap) as a PNG.
export function xwdToPng(xwd: Buffer): Buffer {
	const field = (index: number) => xwd.readUInt32BE(index * 4)
	const [headerSize, width, height, byteOrder, bitsPerPixel, bytesPerLine, colors] = [
		field(0),
		field(4),
		field(5),
		field(7),
		field(11),
		field(12),
		field(19)
	]

	if (bitsPerPixel !== 32) {
		fail(`an X window dump with ${String(bitsPerPixel)} bits per pixel`)
	}

	const pixels = headerSize + colors * 12
	const raw = Buffer.alloc(height * (1 + width * 3))

	for (let y = 0; y < height; y++) {
		const row = y * (1 + width * 3)

		for (let x = 0; x < width; x++) {
			const at = pixels + y * bytesPerLine + x * 4
			const target = row + 1 + x * 3

			// LSBFirst stores B, G, R, pad; MSBFirst pad, R, G, B.
			raw[target] = xwd[byteOrder === 0 ? at + 2 : at + 1] ?? 0
			raw[target + 1] = xwd[byteOrder === 0 ? at + 1 : at + 2] ?? 0
			raw[target + 2] = xwd[byteOrder === 0 ? at : at + 3] ?? 0
		}
	}

	const chunk = (type: string, data: Buffer) => {
		const length = Buffer.alloc(4)
		const crc = Buffer.alloc(4)
		const body = Buffer.concat([Buffer.from(type, "latin1"), data])

		length.writeUInt32BE(data.length)
		crc.writeUInt32BE(crc32(body))

		return Buffer.concat([length, body, crc])
	}
	const header = Buffer.alloc(13)

	header.writeUInt32BE(width, 0)
	header.writeUInt32BE(height, 4)
	header.set([8, 2, 0, 0, 0], 8)

	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0))
	])
}

// The whole Xvfb screen as a PNG for the artifacts; the raw dump is kept when it cannot be converted.
export async function screenDump(file: string): Promise<void> {
	const dump = file.replace(/\.png$/, ".xwd")

	if ((await runBounded("xwd", ["-root", "-silent", "-out", dump], TOOL_TIMEOUT_MS)).status !== 0) {
		return
	}

	try {
		writeFileSync(file, xwdToPng(readFileSync(dump)))
		rmSync(dump, { force: true })
	} catch (error) {
		console.log(`screen dump ${path.basename(dump)} kept unconverted: ${errorMessage(error)}`)
	}
}

async function closedWithin(title: string, timeoutMs: number): Promise<boolean> {
	return waitFor("the dialog to close", timeoutMs, async () => ((await windowsNamed(title)).length === 0 ? true : null), 500).catch(
		() => false
	)
}

// Answers the app's open-directory dialog titled `title` (Chromium's GTK folder chooser) with `dir`, leaving PNGs of
// every step as `<evidence>-<step>.png`. Done when the dialog is gone; what the app made of it is the caller's check.
//
// The location field (Ctrl+L) takes the path; GTK completes a folder with a selected "/", and in a folder chooser a
// folder in that field is the answer. The answer is given with the accept button's mnemonic (Alt+O, "_Open"), not
// Enter: an Enter left the dialog open on the first run and closed it as canceled on the second, and Chromium treats
// Return and Space presses specially around its file dialogs. Enter stays as the last resort.
export async function chooseDirectory(title: string, dir: string, evidence: string): Promise<void> {
	const [window] = await waitFor(`the "${title}" dialog`, DIALOG_TIMEOUT_MS, async () => {
		const found = await windowsNamed(title)

		return found.length > 0 ? found : null
	})

	if (window === undefined) {
		fail(`no "${title}" window`)
	}

	await xdotool(["windowfocus", "--sync", window])
	await xdotool(["key", "--clearmodifiers", "ctrl+l"])
	await xdotool(["type", "--delay", "20", "--clearmodifiers", dir])
	// The completion reads the parent folder asynchronously.
	await sleep(1500)
	await screenDump(`${evidence}-1-typed.png`)

	for (const [step, key] of [
		["2-open", "alt+o"],
		["3-return", "Return"]
	] as const) {
		await xdotool(["windowfocus", "--sync", window])
		await xdotool(["key", "--clearmodifiers", key])

		const closed = await closedWithin(title, 10_000)

		if (closed) {
			return
		}

		await screenDump(`${evidence}-${step}.png`)
	}

	fail(`the "${title}" dialog stayed open after the path and its answer (see ${path.basename(evidence)}-*.png)`)
}

// The visible X windows of process `pid` (_NET_WM_PID, which Chromium's and GTK's toplevels set).
export async function visibleWindowsOf(pid: number): Promise<string[]> {
	const result = await runBounded("xdotool", ["search", "--onlyvisible", "--pid", String(pid)], TOOL_TIMEOUT_MS)

	return result.status === 0 ? result.stdout.split("\n").filter(line => line.trim() !== "") : []
}

// Whether X window `id` is a dialog (_NET_WM_WINDOW_TYPE_DIALOG, GtkDialog's type hint; Chromium's tooltips and popups
// have types of their own). xprop is x11-utils' (desktop-e2e.yml DEEP_PACKAGES).
async function isDialog(id: string): Promise<boolean> {
	const result = await runBounded("xprop", ["-id", id, "_NET_WM_WINDOW_TYPE"], TOOL_TIMEOUT_MS)

	return result.status === 0 && result.stdout.includes("_NET_WM_WINDOW_TYPE_DIALOG")
}

// Cancels a message box main shows: GTK's, transient for the app's window, takes keys only on its own window (a key sent
// to the page never reaches it). The first visible dialog window of `pids` that `before` does not list gets Escape,
// which GTK answers as the box's cancel. Done when that window is gone; PNGs of the screen are left as
// `<evidence>-*.png` when not.
export async function cancelMessageBox(
	pids: readonly number[],
	before: ReadonlySet<string>,
	timeoutMs: number,
	evidence: string
): Promise<string> {
	const listed = async () => (await Promise.all(pids.map(visibleWindowsOf))).flat()
	const box = await waitFor(
		"main's message box",
		timeoutMs,
		async () => {
			for (const window of (await listed()).filter(id => !before.has(id))) {
				if (await isDialog(window)) {
					return window
				}
			}

			return null
		},
		500
	).catch(async (error: unknown) => {
		await screenDump(`${evidence}-no-box.png`)

		return fail(`${errorMessage(error)}; windows before: ${[...before].join(", ") || "none"}`)
	})

	await xdotool(["windowfocus", "--sync", box])
	await xdotool(["key", "--clearmodifiers", "Escape"])

	const closed = await waitFor("the message box to close", 10_000, async () => ((await listed()).includes(box) ? null : true), 500).catch(
		() => false
	)

	if (!closed) {
		await screenDump(`${evidence}-open.png`)
		fail(`Escape left the message box (window ${box}) open (see ${path.basename(evidence)}-open.png)`)
	}

	return `Escape on the message box (window ${box}); it closed`
}

// The file system type mounted at `point`, or null.
export async function mountedType(point: string): Promise<string | null> {
	const result = await runBounded("findmnt", ["--noheadings", "--output", "FSTYPE", "--mountpoint", point], TOOL_TIMEOUT_MS)

	return result.status === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : null
}

// sha256 of a file read through a mount, bounded: a FUSE read can block.
export async function sha256Through(file: string, timeoutMs: number): Promise<string> {
	const result = await runBounded("sha256sum", [file], timeoutMs)

	if (result.status !== 0) {
		fail(`sha256sum ${file}: ${result.timedOut ? "timed out" : result.stderr.trim()}`)
	}

	return result.stdout.split(" ")[0] ?? ""
}

// The secret service items an application stored, by label and attributes only: secret-tool prints the secrets too,
// and those lines are dropped before anything else sees the output. `env` points it at another session bus.
export async function keyringItems(application: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
	const result = await runBounded(
		"secret-tool",
		["search", "--all", "application", application],
		TOOL_TIMEOUT_MS,
		env === undefined ? {} : { env: { ...process.env, ...env } }
	)

	return `${result.stdout}\n${result.stderr}`
		.split("\n")
		.filter(line => /^(label|attribute\.)/.test(line.trim()))
		.map(line => line.trim())
}

// What a user does to remove a deb: remove, then purge.
export function uninstallDeb(): void {
	for (const action of ["remove", "purge"]) {
		run("sudo", ["--non-interactive", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", action, "--yes", "filen"])
	}

	if (existsSync("/opt/Filen")) {
		fail("/opt/Filen is still there after apt-get purge")
	}
}

// When process `pid` started, in epoch milliseconds: its start in clock ticks after boot (/proc/<pid>/stat, field 22,
// counted after the parenthesised command name) plus the boot time (/proc/stat btime). USER_HZ is 100 on Linux.
export function processStartMs(pid: number): number {
	const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8")
	const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19])
	const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1])

	if (!Number.isFinite(ticks) || !Number.isFinite(boot)) {
		fail(`cannot read when process ${String(pid)} started`)
	}

	return boot * 1000 + ticks * 10
}

// Where the deep workflow step's kernel.core_pattern writes core dumps: core.<pid>.<crashing thread's name>.<signal>.
export const CORE_DIR = "/tmp/filen-e2e-cores"
const GDB_TIMEOUT_MS = 5 * 60 * 1000

// The crashing thread's stack, every thread's and the mappings (to symbolise the stripped frames offline against the
// release's debug symbols) from process `pid`'s core dump; null when it left none.
export async function coreReport(executable: string, pid: number): Promise<string | null> {
	const core = (existsSync(CORE_DIR) ? readdirSync(CORE_DIR) : []).find(name => name.startsWith(`core.${String(pid)}.`))

	if (core === undefined) {
		return null
	}

	const result = await runBounded(
		"gdb",
		[
			"--batch",
			"--nx",
			"-ex",
			"set pagination off",
			"-ex",
			"bt 64",
			"-ex",
			"thread apply all bt 32",
			"-ex",
			"info proc mappings",
			executable,
			path.join(CORE_DIR, core)
		],
		GDB_TIMEOUT_MS
	)

	return `${core}\n${result.timedOut ? "gdb timed out\n" : ""}${result.stdout}\n${result.stderr}`
}

// Processes whose executable lies below `prefix` (an install's helpers too, rclone say), as "pid exe".
export function processesUnder(prefix: string): string[] {
	const found: string[] = []

	for (const entry of readdirSync("/proc")) {
		if (/^\d+$/.test(entry)) {
			const exe = linuxExe(Number(entry))

			if (exe?.startsWith(prefix) === true) {
				found.push(`${entry} ${exe}`)
			}
		}
	}

	return found
}

export interface ProcessEntry {
	pid: number
	ppid: number
	// /proc/<pid>/exe, null where it cannot be read (another group, see linuxExe).
	exe: string | null
	// The first argument of its command line, cut where a retitled Chromium child joined its arguments.
	argv0: string | null
}

// Where an AppImage runtime puts the app it starts: the directory it extracts to (APPIMAGE_EXTRACT_AND_RUN) or its FUSE
// mount, under $TMPDIR or /tmp.
export function appImagePrefixes(tmp: string): string[] {
	return [...new Set([tmp, "/tmp"])].flatMap(dir => [path.join(dir, "appimage_extracted_"), path.join(dir, ".mount_")])
}

// The processes of AppImage `executable`, as "pid path": its runtime (the file itself running, "(deleted)" once an
// update replaced it) and everything below it, and any process whose exe or argv0 lies under `prefixes`. The runtime
// execs the app from its mount, so the app is not always the runtime's child; a helper exec'd from there keeps the
// prefix. argv0 stands in where exe is unreadable (N started with sudo -g).
export function appImageTree(entries: readonly ProcessEntry[], executable: string, prefixes: readonly string[]): string[] {
	const isRuntime = (entry: ProcessEntry) =>
		entry.exe === executable || entry.exe === `${executable} (deleted)` || (entry.exe === null && entry.argv0 === executable)
	const under = (file: string | null) => file !== null && prefixes.some(prefix => file.startsWith(prefix))
	const children = new Map<number, ProcessEntry[]>()

	for (const entry of entries) {
		children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry])
	}

	const found = new Map<number, ProcessEntry>()
	const queue = entries.filter(entry => isRuntime(entry) || under(entry.exe) || under(entry.argv0))

	for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
		if (!found.has(entry.pid)) {
			found.set(entry.pid, entry)
			queue.push(...(children.get(entry.pid) ?? []))
		}
	}

	return [...found.values()].sort((a, b) => a.pid - b.pid).map(entry => `${String(entry.pid)} ${entry.exe ?? entry.argv0 ?? "?"}`)
}

function processEntry(pid: number): ProcessEntry | null {
	try {
		const argv0 =
			readFileSync(`/proc/${String(pid)}/cmdline`, "utf8")
				.split("\0")[0]
				?.split(" --")[0] ?? ""
		let exe: string | null

		try {
			exe = readlinkSync(`/proc/${String(pid)}/exe`)
		} catch {
			exe = null
		}

		return { pid, ppid: linuxParent(pid), exe, argv0: argv0.startsWith("/") ? argv0 : null }
	} catch {
		// Gone.
		return null
	}
}

// The running processes of AppImage `executable` (appImageTree), read from /proc.
export function appImageProcesses(executable: string): string[] {
	const entries = readdirSync("/proc")
		.filter(entry => /^\d+$/.test(entry))
		.map(entry => processEntry(Number(entry)))
		.filter(entry => entry !== null)

	return appImageTree(entries, executable, appImagePrefixes(os.tmpdir()))
}

// A Secret Service for one launch of chain K (scripts/ci/e2e/chains/keyring.ts), on a D-Bus session bus of its own that
// nothing else uses: "none" is the bus alone (no service directories, so nothing is activated on it either: not
// gnome-keyring, not a prompter), "unlocked" gnome-keyring with the login keyring unlocked (created on first use),
// "locked" gnome-keyring with that keyring locked, as after a login that did not unlock it. No prompter can start on
// the bus, so an unlock prompt fails at once: what a user dismissing it gives the app. The app reaches only this bus
// (`env`), as a GNOME session's apps do.

export type SecretServiceMode = "none" | "locked" | "unlocked"

// Where a login keyring lives across launches (gnome-keyring's XDG_DATA_HOME), and its password.
export interface KeyringStore {
	dir: string
	password: string
}

export interface SecretService {
	readonly mode: SecretServiceMode
	// What a launch merges into its environment to use this bus and nothing else.
	readonly env: NodeJS.ProcessEnv
	// The service's items for `application`, by label and attributes (keyringItems on this bus); none without a service.
	items(application: string): Promise<string[]>
	// Bus and daemon ended; idempotent.
	stop(): Promise<void>
}

const SECRETS_NAME = "org.freedesktop.secrets"
const LOGIN_COLLECTION = "/org/freedesktop/secrets/collection/login"
const SERVICE_TIMEOUT_MS = 30_000

function xmlText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

// A session bus listening on `socket` only, with the session bus's open policy and no service directories.
export function dbusSessionConfig(socket: string): string {
	return [
		'<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"',
		' "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">',
		"<busconfig>",
		"  <type>session</type>",
		"  <keep_umask/>",
		`  <listen>unix:path=${xmlText(socket)}</listen>`,
		"  <auth>EXTERNAL</auth>",
		'  <policy context="default">',
		'    <allow send_destination="*" eavesdrop="true"/>',
		'    <allow eavesdrop="true"/>',
		'    <allow own="*"/>',
		"  </policy>",
		"</busconfig>",
		""
	].join("\n")
}

// gnome-keyring-daemon's arguments: secrets only, in the foreground (this harness ends it), replacing any on the bus;
// with `unlock` it reads the login keyring's password from stdin and unlocks (or creates) that keyring.
export function keyringDaemonArgs(unlock: boolean): string[] {
	return ["--replace", "--foreground", "--components=secrets", ...(unlock ? ["--unlock"] : [])]
}

// A long-running child in its own process group, so that stopping it takes whatever it started.
function daemon(command: string, args: readonly string[], env: NodeJS.ProcessEnv, log: string, input?: string): ChildProcess {
	const fd = openSync(log, "a", 0o600)

	try {
		const child = spawn(command, args, { detached: true, stdio: ["pipe", fd, fd], env })

		child.on("error", error => {
			console.error(`${command}: ${error.message}`)
		})
		// Never logged: the keyring's password.
		child.stdin?.end(input)

		return child
	} finally {
		closeSync(fd)
	}
}

async function end(child: ChildProcess | null): Promise<void> {
	if (child === null || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
		return
	}

	const exited = new Promise<void>(resolve => child.once("exit", () => resolve()))

	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		try {
			process.kill(-child.pid, signal)
		} catch {
			// Already gone.
		}

		let timer: NodeJS.Timeout | undefined
		const done = await Promise.race([
			exited.then(() => true),
			new Promise<boolean>(resolve => {
				timer = setTimeout(() => resolve(false), 5000)
			})
		])

		clearTimeout(timer)

		if (done) {
			return
		}
	}
}

async function busCall(env: NodeJS.ProcessEnv, args: readonly string[]): Promise<string> {
	const result = await runBounded("dbus-send", ["--session", "--print-reply", ...args], TOOL_TIMEOUT_MS, {
		env: { ...process.env, ...env }
	})

	if (result.status !== 0) {
		fail(`dbus-send ${args.join(" ")}: ${result.timedOut ? "timed out" : `exit ${String(result.status)}`} ${result.stderr.trim()}`)
	}

	return result.stdout
}

// Whether the login keyring is locked, as the service reports it.
async function loginLocked(env: NodeJS.ProcessEnv): Promise<boolean> {
	const reply = await busCall(env, [
		`--dest=${SECRETS_NAME}`,
		LOGIN_COLLECTION,
		"org.freedesktop.DBus.Properties.Get",
		"string:org.freedesktop.Secret.Collection",
		"string:Locked"
	])

	return /boolean true/.test(reply)
}

// Starts the bus and, unless `mode` is "none", gnome-keyring on it with `keyring`; its output goes to `log`.
export async function secretService(mode: SecretServiceMode, work: string, log: string, keyring?: KeyringStore): Promise<SecretService> {
	mkdirSync(work, { recursive: true })

	const runtime = mkdtempSync(path.join(work, "bus-"))
	const socket = path.join(runtime, "bus")
	const config = path.join(runtime, "session.conf")
	// Nothing of the harness's own session reaches the app: its bus is this one, and no keyring control socket.
	const env: NodeJS.ProcessEnv = {
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}`,
		XDG_CURRENT_DESKTOP: "GNOME",
		GNOME_KEYRING_CONTROL: undefined
	}
	let bus: ChildProcess | null = null
	let keyringDaemon: ChildProcess | null = null

	const stop = async () => {
		await end(keyringDaemon)
		await end(bus)
		keyringDaemon = null
		bus = null
		rmSync(runtime, { recursive: true, force: true })
	}

	try {
		writeFileSync(config, dbusSessionConfig(socket))
		bus = daemon("dbus-daemon", ["--config-file", config, "--nofork", "--nopidfile"], process.env, log)
		await waitFor("the session bus", SERVICE_TIMEOUT_MS, () => (existsSync(socket) ? true : null), 200)

		if (mode !== "none") {
			const store = keyring ?? fail(`a ${mode} Secret Service needs a keyring`)
			const daemonEnv = { ...process.env, ...env, XDG_DATA_HOME: store.dir, XDG_RUNTIME_DIR: runtime }
			// Asked again while the daemon is still coming up.
			const owned = async () =>
				/boolean true/.test(
					await busCall(env, [
						"--dest=org.freedesktop.DBus",
						"/org/freedesktop/DBus",
						"org.freedesktop.DBus.NameHasOwner",
						`string:${SECRETS_NAME}`
					]).catch(() => "")
				)
					? true
					: null
			const start = async (unlock: boolean) => {
				keyringDaemon = daemon(
					"gnome-keyring-daemon",
					keyringDaemonArgs(unlock),
					daemonEnv,
					log,
					unlock ? store.password : undefined
				)
				await waitFor(`gnome-keyring to own ${SECRETS_NAME}`, SERVICE_TIMEOUT_MS, owned, 300)
			}
			const loginKeyring = path.join(store.dir, "keyrings", "login.keyring")

			mkdirSync(store.dir, { recursive: true, mode: 0o700 })

			// A locked keyring is one that exists: created (unlocked) first, then started without its password.
			if (mode === "locked" && !existsSync(loginKeyring)) {
				await start(true)
				await waitFor("the login keyring to be written", SERVICE_TIMEOUT_MS, () => (existsSync(loginKeyring) ? true : null), 300)
				await end(keyringDaemon)
				keyringDaemon = null
			}

			await start(mode === "unlocked")

			if ((await loginLocked(env)) !== (mode === "locked")) {
				fail(`the login keyring is not ${mode}`)
			}
		}
	} catch (error) {
		await stop()

		throw error
	}

	return {
		mode,
		env,
		items: async application => (mode === "none" ? [] : keyringItems(application, env)),
		stop
	}
}
