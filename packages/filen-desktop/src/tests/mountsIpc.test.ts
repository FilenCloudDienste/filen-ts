import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
	DesktopFuseStatus,
	DesktopMountsErrorCode,
	DesktopMountsRole,
	DesktopServeProtocol,
	DesktopSyncHostState
} from "@filen/shared/desktop"
import { CHANNELS, mountsChannel, type MountsCall } from "../shared/channels.ts"
import type { MountsOp, NativeMountsDesired, NativeMountsStatus, NativeOpArgs } from "../shared/nativeProtocol.ts"
import { createCredentialStore, type CredentialStore } from "../main/mounts/credentials.ts"
import { registerMountsIpc } from "../main/mounts/ipc.ts"
import { CACHE_MEASURE_INTERVAL_MS, createMountsService, type MountsServiceDeps } from "../main/mounts/service.ts"
import { codedError } from "../main/atomicFile.ts"
import { defaultServe, loadMountsStore, type MountsConfig, DEFAULT_MOUNTS } from "../main/mounts/store.ts"
import type { IpcEvent } from "../main/pages.ts"
import { fakeIpc } from "./ipcFakes.ts"
import { createRootTokens, ROOT_TOKEN_TTL_MS } from "../main/sync/localRoot.ts"
import { fakeCipher, memoryFile } from "./fileFakes.ts"

const APP = "filen://app/"
const LAN = "192.168.1.5"

// An answer that fails the call with `code`.
class Refusal {
	readonly code: DesktopMountsErrorCode
	readonly message: string | undefined

	constructor(code: DesktopMountsErrorCode, message?: string) {
		this.code = code
		this.message = message
	}
}

type Answers = { [K in MountsOp]?: ((args: NativeOpArgs<K>) => unknown) | undefined }

const DRIVE_RUNNING: NativeMountsStatus = { roles: [{ role: "drive", state: "running", error: null }], uploads: { pending: 0, errored: 0 } }

let directory: string

beforeEach(async () => {
	directory = await realpath(await mkdtemp(path.join(tmpdir(), "filen-mounts-ipc-")))
})

afterEach(async () => {
	vi.useRealTimers()
	// The service may still be creating a user's state and cache directories from its last apply; rm retries the
	// ENOTEMPTY that race gives instead of failing the next test's teardown.
	await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

async function setup(
	options: {
		platform?: NodeJS.Platform
		answers?: Answers
		senderUrl?: string
		config?: MountsConfig
		binary?: boolean
		confirm?: boolean
		confirmOpenCopies?: boolean
		// The answer to switching the last role off with uploads waiting.
		confirmLastRoleOff?: boolean
		// What a server's credentials are asked with, instead of the store's own.
		ensure?: CredentialStore["ensure"]
		confirmFileProvider?: () => Promise<boolean>
		install?: MountsServiceDeps["fuse"]["install"]
		legacy?: MountsServiceDeps["legacy"]
		// The certificate replaced a stored one.
		regenerated?: boolean
	} = {}
) {
	let clock = 1_000
	const host: { state: DesktopSyncHostState } = { state: { state: "running" } }
	const store = await loadMountsStore(
		memoryFile(options.config === undefined ? null : Buffer.from(JSON.stringify(options.config))),
		vi.fn()
	)
	const answers: Answers = {
		mountsApply: ({ desired }) =>
			desired.drive === null && desired.serves.length === 0 ? { roles: [], uploads: null } : DRIVE_RUNNING,
		mountsStatus: () => DRIVE_RUNNING,
		mountsStats: () => ({ transfers: [], uploadsInProgress: 0, uploadsQueued: 0 }),
		cacheUsage: () => ({ usedBytes: 10, freeBytes: 20 }),
		clearCache: () => null,
		driveLetters: () => ["X", "Y"],
		...options.answers
	}
	const callMounts = vi.fn((op: MountsOp, args: unknown) => {
		const answer = answers[op] as ((args: unknown) => unknown) | undefined
		const value = answer === undefined ? new Refusal("unknown") : answer(args)

		return Promise.resolve(
			value instanceof Refusal
				? { ok: false, error: value.message === undefined ? { code: value.code } : { code: value.code, message: value.message } }
				: { ok: true, value }
		)
	})
	const supervisor = {
		callMounts: callMounts as unknown as MountsServiceDeps["supervisor"]["callMounts"],
		subscribe: vi.fn(),
		ensure: vi.fn(),
		retry: vi.fn(),
		user: () => Promise.resolve({ userId: "1", rootUuid: "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b" }),
		state: () => host.state
	}
	const tokens = createRootTokens(() => clock)
	const stored = createCredentialStore(memoryFile(), () => Promise.resolve(fakeCipher()), vi.fn())
	const credentials: CredentialStore = { ...stored, ensure: options.ensure ?? stored.ensure }
	const clipboard = { writeText: vi.fn() }
	const confirmSignOut = vi.fn(() => Promise.resolve(options.confirm ?? true))
	const confirmOpenCopies = vi.fn(() => Promise.resolve(options.confirmOpenCopies ?? true))
	const confirmLastRoleOff = vi.fn(() => Promise.resolve(options.confirmLastRoleOff ?? true))
	const confirmParkedSignOut = vi.fn(() => Promise.resolve(options.confirm ?? true))
	const mountsDir = path.join(directory, "mounts", "1")
	const fuse: { status: DesktopFuseStatus } = { status: { state: "missing", installable: options.install !== undefined } }
	const log = { info: vi.fn(), warn: vi.fn() }
	const certificate = vi.fn<MountsServiceDeps["certificate"]>((_dir, protocol) =>
		Promise.resolve({
			cert: `/tls/${protocol}.crt`,
			key: `/tls/${protocol}.key`,
			fingerprint: "AA:BB",
			regenerated: options.regenerated ?? false
		})
	)
	const statusChanged = vi.fn()
	const service = createMountsService({
		supervisor,
		platform: options.platform ?? "linux",
		storeFor: () => Promise.resolve(store),
		credentialsFor: () => credentials,
		mountsDir: () => mountsDir,
		logFile: null,
		mountName: "Filen",
		binary: options.binary === false ? null : { path: "/opt/filen/rclone", sha256: null },
		fuse: {
			status: () => Promise.resolve(fuse.status),
			gap: () => "fuse3",
			install: options.install ?? null
		},
		certificate,
		interfaces: () => ({
			en0: [{ address: LAN, netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: `${LAN}/24` }]
		}),
		tokens,
		dialogs: {
			showOpenDialog: () => Promise.reject(new Error("unused")),
			mountPointContext: () =>
				Promise.resolve({
					platform: options.platform ?? "linux",
					home: directory,
					appData: [],
					temporary: [],
					pairRoots: [],
					fileProviderRoots: []
				}),
			confirmSignOut,
			confirmOpenCopies,
			confirmLastRoleOff,
			confirmParkedSignOut,
			...(options.confirmFileProvider === undefined ? {} : { confirmFileProviderSignOut: options.confirmFileProvider })
		},
		shell: { openPath: vi.fn(() => Promise.resolve("")) },
		clipboard,
		legacy: options.legacy ?? { prepare: () => Promise.resolve(), drain: () => Promise.resolve() },
		statusChanged,
		now: () => clock,
		log
	})
	const { ipc, handlers, listeners } = fakeIpc()
	const sent: [string, unknown][] = []
	const event: IpcEvent = {
		senderFrame: { url: options.senderUrl ?? APP },
		sender: {
			id: 3,
			send: (channel, payload) => {
				sent.push([channel, payload])
			},
			isDestroyed: () => false
		}
	}

	registerMountsIpc(ipc, service, url => url?.startsWith(APP) === true)
	service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")

	const ops = () => callMounts.mock.calls.map(([op]) => op)

	return {
		service,
		answers,
		host,
		statusChanged,
		store,
		tokens,
		callMounts,
		supervisor,
		clipboard,
		confirmSignOut,
		confirmOpenCopies,
		confirmLastRoleOff,
		confirmParkedSignOut,
		credentials,
		fuse,
		sent,
		mountsDir,
		log,
		certificate,
		ops,
		argsOf: (op: MountsOp) => callMounts.mock.calls.filter(([name]) => name === op).map(([, args]) => args),
		advance: (ms: number) => {
			clock += ms
		},
		invoke: async (name: MountsCall, ...args: unknown[]) => {
			const handler = handlers.get(mountsChannel(name))

			if (handler === undefined) {
				throw new Error(`no handler for ${name}`)
			}

			return handler(event, ...args)
		},
		subscribe: (subscription: unknown) => listeners.get(CHANNELS.mountsSubscribe)?.(event, subscription),
		// Lets the apply a change queued run.
		settled: () => new Promise(resolve => setImmediate(resolve))
	}
}

// Long enough for an apply that was not held back to create its state directory, which an absence check then sees.
function idle(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 100))
}

async function mountPoint(): Promise<string> {
	const dir = path.join(directory, "Filen")

	await mkdir(dir, { recursive: true })

	return dir
}

async function withDriveMounted(context: Awaited<ReturnType<typeof setup>>): Promise<void> {
	expect(await context.invoke("setDrive", { enabled: true, mountPointId: context.tokens.issue(await mountPoint()) })).toEqual({
		ok: true,
		value: null
	})
	await vi.waitFor(() => {
		expect(context.ops()).toContain("mountsApply")
	})
}

describe("registerMountsIpc", () => {
	it("rejects unknown/expired/reused mount point ids", async () => {
		const { invoke, tokens, advance, store } = await setup()
		const dir = await mountPoint()

		expect(await invoke("setDrive", { mountPointId: "0".repeat(32) })).toEqual({ ok: false, error: { code: "mountPointExpired" } })

		const expired = tokens.issue(dir)

		advance(ROOT_TOKEN_TTL_MS)
		expect(await invoke("setDrive", { mountPointId: expired })).toEqual({ ok: false, error: { code: "mountPointExpired" } })

		const id = tokens.issue(dir)

		expect(await invoke("setDrive", { mountPointId: id })).toEqual({ ok: true, value: null })
		expect(await invoke("setDrive", { mountPointId: id })).toEqual({ ok: false, error: { code: "mountPointExpired" } })
		expect(store.get().drive.mountPoint).toBe(dir)
	})

	it("never takes a path from the page", async () => {
		const { invoke, ops } = await setup()
		const dir = await mountPoint()

		await expect(invoke("setDrive", { mountPointId: dir })).rejects.toThrow("invalid mounts payload")
		await expect(invoke("setDrive", { enabled: true, mountPoint: dir })).rejects.toThrow("invalid mounts payload")
		await expect(invoke("setServe", "webdav", { address: "" })).rejects.toThrow("invalid mounts payload")
		await expect(invoke("setServe", "webdav", { port: 0 })).rejects.toThrow("invalid mounts payload")
		await expect(invoke("overview", dir)).rejects.toThrow("invalid mounts payload")
		expect(ops()).toEqual([])
	})

	it("re-checks the mount point when it is set", async () => {
		const { invoke, tokens } = await setup()
		const dir = await mountPoint()

		await mkdir(path.join(dir, "inside"))
		expect(await invoke("setDrive", { mountPointId: tokens.issue(dir) })).toEqual({
			ok: false,
			error: { code: "mountPointInvalid", message: "notEmpty" }
		})
	})

	it("drive letter outside D-Z rejected", async () => {
		const { invoke, store } = await setup({ platform: "win32" })

		await expect(invoke("setDrive", { driveLetter: "C" })).rejects.toThrow("invalid mounts payload")
		await expect(invoke("setDrive", { driveLetter: "x" })).rejects.toThrow("invalid mounts payload")
		expect(await invoke("setDrive", { driveLetter: "Z" })).toEqual({ ok: false, error: { code: "driveLetterInUse" } })
		expect(await invoke("setDrive", { enabled: true })).toEqual({ ok: true, value: null })
		expect(store.get().drive).toMatchObject({ enabled: true, driveLetter: "X" })
	})

	it("untrusted sender rejected", async () => {
		const { invoke, subscribe, supervisor, ops } = await setup({ senderUrl: "https://example.com/" })

		await expect(invoke("overview")).rejects.toThrow("untrusted sender")
		await expect(invoke("setDrive", { enabled: true })).rejects.toThrow("untrusted sender")
		subscribe({ overview: true, stats: true })
		expect(supervisor.subscribe).not.toHaveBeenCalled()
		expect(ops()).toEqual([])
	})

	it("credentials returned only to the trusted frame", async () => {
		const trusted = await setup()
		const credentials = await trusted.invoke("credentials", "webdav")

		expect(credentials).toMatchObject({ ok: true, value: { kind: "basic" } })
		expect(await trusted.invoke("credentials", "webdav")).toEqual(credentials)
		await expect(trusted.invoke("credentials", "nfs")).rejects.toThrow("invalid mounts payload")

		expect(await trusted.invoke("copyCredential", "s3", "secret")).toEqual({ ok: true, value: null })
		const s3 = await trusted.credentials.get("s3")

		expect(trusted.clipboard.writeText).toHaveBeenCalledWith(s3?.kind === "s3" ? s3.secretAccessKey : null)

		const untrusted = await setup({ senderUrl: "filen://evil/" })

		await expect(untrusted.invoke("credentials", "webdav")).rejects.toThrow("untrusted sender")
		await expect(untrusted.invoke("copyCredential", "webdav", "secret")).rejects.toThrow("untrusted sender")
		expect(untrusted.clipboard.writeText).not.toHaveBeenCalled()
	})

	it("custom credentials pass the strength check", async () => {
		const { invoke, credentials } = await setup()

		expect(await invoke("setCredentials", "webdav", { kind: "basic", user: "bob", password: "short-pw" })).toEqual({
			ok: false,
			error: { code: "credentialsWeak" }
		})
		expect(
			await invoke("setCredentials", "webdav", { kind: "s3", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "a".repeat(40) })
		).toEqual({ ok: false, error: { code: "credentialsInvalid" } })

		const invalid = [
			["webdav", { kind: "basic", user: "bob", password: "with:colon-in-it" }],
			["webdav", { kind: "basic", user: "bob", password: "x".repeat(300) }],
			["s3", { kind: "s3", accessKeyId: "filen", secretAccessKey: "0123456789abcdefghij" }],
			["s3", { kind: "s3", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "short-strong1" }]
		] as const

		for (const [protocol, pair] of invalid) {
			expect(await invoke("setCredentials", protocol, pair)).toEqual({ ok: false, error: { code: "credentialsInvalid" } })
		}

		expect(await credentials.get("webdav")).toBeNull()
		await expect(invoke("setCredentials", "webdav", { kind: "basic", user: "bob" })).rejects.toThrow("invalid mounts payload")

		const strong = { kind: "basic", user: "bob", password: "correct horse battery staple" } as const

		expect(await invoke("setCredentials", "webdav", strong)).toEqual({ ok: true, value: null })
		expect(await credentials.get("webdav")).toEqual(strong)
		expect(await invoke("regenerateCredentials", "webdav")).toEqual({ ok: true, value: null })
		expect(await credentials.get("webdav")).not.toEqual(strong)
	})

	it("unauthenticated protocol needs acknowledgement", async () => {
		const { invoke, store } = await setup()

		expect(await invoke("setServe", "nfs", { enabled: true })).toEqual({ ok: false, error: { code: "acknowledgementRequired" } })
		expect(await invoke("setServe", "nfs", { address: LAN })).toEqual({ ok: false, error: { code: "addressUnavailable" } })
		expect(store.get().serves.nfs).toBeUndefined()
		expect(await invoke("setServe", "nfs", { enabled: true, acknowledgeUnauthenticated: true })).toEqual({ ok: true, value: null })
		expect(store.get().serves.nfs).toMatchObject({ enabled: true, host: "127.0.0.1", acknowledgedUnauthenticated: true })
	})

	it("nfs not offered on win32", async () => {
		const { invoke, store } = await setup({ platform: "win32" })

		expect(await invoke("setServe", "nfs", { enabled: true, acknowledgeUnauthenticated: true })).toEqual({
			ok: false,
			error: { code: "unsupportedProtocol" }
		})
		expect(store.get().serves.nfs).toBeUndefined()
		expect(((await invoke("overview")) as { protocols: string[] }).protocols).not.toContain("nfs")
	})

	it("LAN pre-ticks https", async () => {
		const { invoke, store } = await setup()

		expect(await invoke("setServe", "webdav", { address: LAN })).toEqual({ ok: true, value: null })
		expect(store.get().serves.webdav).toMatchObject({ host: LAN, https: true })
		expect(await invoke("setServe", "s3", { address: LAN, https: false })).toEqual({ ok: true, value: null })
		expect(store.get().serves.s3).toMatchObject({ host: LAN, https: false })
		expect(await invoke("setServe", "ftp", { address: LAN })).toEqual({ ok: true, value: null })
		expect(store.get().serves.ftp).toMatchObject({ host: LAN, https: false })
		expect(await invoke("setServe", "ftp", { https: true })).toEqual({ ok: false, error: { code: "unsupportedProtocol" } })
		expect(await invoke("setServe", "http", { address: "10.9.9.9" })).toEqual({ ok: false, error: { code: "addressUnavailable" } })
	})

	it("refuses a port another server listens on", async () => {
		const { invoke } = await setup()

		expect(await invoke("setServe", "webdav", { enabled: true, port: 8080 })).toEqual({ ok: true, value: null })
		expect(await invoke("setServe", "http", { enabled: true, port: 8080 })).toEqual({ ok: false, error: { code: "portInUse" } })
		expect(await invoke("setServe", "http", { enabled: true, port: 8081 })).toEqual({ ok: true, value: null })
	})

	it("two servers enabled at once on one port: one is refused", async () => {
		const { invoke, store } = await setup()
		const results = await Promise.all([
			invoke("setServe", "webdav", { enabled: true, port: 8080 }),
			invoke("setServe", "http", { enabled: true, port: 8080 })
		])

		expect(results).toEqual([
			{ ok: true, value: null },
			{ ok: false, error: { code: "portInUse" } }
		])
		expect(store.get().serves.http?.enabled ?? false).toBe(false)
	})

	it("a drive change made while another is checked keeps both", async () => {
		const { invoke, tokens, store } = await setup()
		const dir = await mountPoint()
		const chosen = invoke("setDrive", { mountPointId: tokens.issue(dir) })
		const readOnly = invoke("setDrive", { readOnly: true })

		expect(await Promise.all([chosen, readOnly])).toEqual([
			{ ok: true, value: null },
			{ ok: true, value: null }
		])
		expect(store.get().drive).toMatchObject({ mountPoint: dir, readOnly: true })
	})

	it("an enabled server gets its credentials and certificate before the host is told", async () => {
		const { invoke, argsOf, credentials, service } = await setup()

		expect(await invoke("setServe", "webdav", { enabled: true, address: LAN })).toEqual({ ok: true, value: null })
		await vi.waitFor(() => {
			expect(argsOf("mountsApply")).toHaveLength(1)
		})

		const [apply] = argsOf("mountsApply") as NativeOpArgs<"mountsApply">[]

		expect(apply?.desired.serves).toEqual([
			{
				protocol: "webdav",
				host: LAN,
				port: 1900,
				auth: await credentials.get("webdav"),
				tls: { cert: "/tls/webdav.crt", key: "/tls/webdav.key", fingerprint: "AA:BB" },
				readOnly: false
			}
		])
		const { serves } = await service.overview()

		expect(serves.find(serve => serve.protocol === "webdav")).toMatchObject({
			url: `https://${LAN}:1900`,
			addressKind: "lan",
			httpsCapable: true,
			tlsFingerprint: "AA:BB",
			authenticated: true
		})
		expect(serves.find(serve => serve.protocol === "ftp")).toMatchObject({ addressKind: "loopback", httpsCapable: false, https: false })
	})

	it("a certificate made the first time raises no notice", async () => {
		const { invoke, store, certificate } = await setup()

		expect(await invoke("setServe", "webdav", { enabled: true, address: LAN })).toEqual({ ok: true, value: null })
		expect(certificate).toHaveBeenCalledWith(expect.any(String), "webdav", [LAN], expect.any(Number), false)
		expect(store.get().notices).toEqual([])
	})

	it("a replaced certificate raises the notice once", async () => {
		const { invoke, store, certificate } = await setup({ regenerated: true })

		expect(await invoke("setServe", "webdav", { enabled: true, address: "0.0.0.0", https: true })).toEqual({ ok: true, value: null })
		expect(await invoke("setServe", "s3", { enabled: true, address: "0.0.0.0", https: true })).toEqual({ ok: true, value: null })
		expect(certificate).toHaveBeenCalledWith(expect.any(String), "webdav", ["127.0.0.1", LAN, "0.0.0.0"], expect.any(Number), true)
		expect(store.get().notices).toEqual(["certificateRegenerated"])
	})

	it("clearCache refuses with pending uploads", async () => {
		const pending = { value: 2 }
		const context = await setup({
			answers: { mountsStatus: () => ({ ...DRIVE_RUNNING, uploads: { pending: pending.value, errored: 0 } }) }
		})

		await withDriveMounted(context)
		expect(await context.invoke("clearCache")).toEqual({ ok: false, error: { code: "uploadsPending" } })
		expect(context.ops()).not.toContain("clearCache")

		pending.value = 0
		context.callMounts.mockClear()
		expect(await context.invoke("clearCache")).toEqual({ ok: true, value: null })
		expect(context.ops().slice(0, 4)).toEqual(["mountsStatus", "mountsApply", "clearCache", "mountsApply"])

		const [stop, restore] = context.argsOf("mountsApply") as NativeOpArgs<"mountsApply">[]

		expect(stop?.desired).toMatchObject({ drive: null, serves: [] })
		expect(restore?.desired.drive).not.toBeNull()
		expect(context.argsOf("clearCache")).toEqual([
			{ stateDir: path.join(context.mountsDir, "state"), dir: path.join(context.mountsDir, "cache") }
		])
	})

	it("mounts the host cannot run are an error, not a retry loop", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] })

		const context = await setup({ answers: { mountsApply: () => new Refusal("unknown", "mounts are not available") } })

		await withDriveMounted(context)
		await vi.advanceTimersByTimeAsync(60_000)
		expect(context.ops().filter(op => op === "mountsApply")).toHaveLength(1)
		expect((await context.service.overview()).drive).toMatchObject({
			enabled: true,
			state: "error",
			error: { code: "unknown", message: "mounts are not available" }
		})
	})

	it("without rclone nothing is sent and the overview says so", async () => {
		const context = await setup({ binary: false })

		expect(await context.invoke("setDrive", { enabled: true, mountPointId: context.tokens.issue(await mountPoint()) })).toEqual({
			ok: true,
			value: null
		})
		await vi.waitFor(() => {
			expect(context.log.warn).toHaveBeenCalledWith("mounts: no rclone in this build")
		})
		await idle()
		expect(context.ops()).toEqual([])
		expect(existsSync(path.join(context.mountsDir, "state"))).toBe(false)
		expect(await context.service.overview()).toMatchObject({
			available: false,
			drive: { enabled: true, state: "error", error: { code: "binaryInvalid" } }
		})
	})

	it("a server left out of the apply is an error, until an apply takes it in", async () => {
		const locked = { value: true }
		const ftp = { kind: "basic", user: "filen", password: "correct horse battery staple" } as const
		const context = await setup({
			config: {
				...DEFAULT_MOUNTS,
				serves: { webdav: { ...defaultServe("webdav"), enabled: true }, ftp: { ...defaultServe("ftp"), enabled: true } }
			},
			ensure: protocol =>
				protocol === "webdav" && locked.value ? Promise.reject(codedError("credentialsUnreadable")) : Promise.resolve(ftp),
			answers: {
				mountsApply: ({ desired }) => ({
					roles: desired.serves.map(({ protocol }) => ({ role: protocol, state: "running", error: null })),
					uploads: { pending: 0, errored: 0 }
				})
			}
		})
		const serve = async (protocol: string) => (await context.service.overview()).serves.find(entry => entry.protocol === protocol)

		await vi.waitFor(async () => {
			expect(await serve("ftp")).toMatchObject({ state: "running", error: null })
		})
		expect(await serve("webdav")).toMatchObject({
			enabled: true,
			state: "error",
			error: { code: "unknown", message: "credentialsUnreadable" }
		})

		locked.value = false
		expect(await context.invoke("setServe", "ftp", { readOnly: true })).toEqual({ ok: true, value: null })
		await vi.waitFor(async () => {
			expect(await serve("webdav")).toMatchObject({ state: "running", error: null })
		})

		locked.value = true
		expect(await context.invoke("setServe", "ftp", { readOnly: false })).toEqual({ ok: true, value: null })
		await vi.waitFor(async () => {
			expect(await serve("webdav")).toMatchObject({ state: "error" })
		})
		expect(await context.invoke("setServe", "webdav", { enabled: false })).toEqual({ ok: true, value: null })
		expect(await serve("webdav")).toMatchObject({ enabled: false, state: "off", error: null })
	})

	it("a switch flipped while the host has failed reaches the tray, which reads the config then", async () => {
		const context = await setup()

		await withDriveMounted(context)
		context.host.state = { state: "failed", reason: "crashLoop" }
		context.service.hostChanged(context.host.state)
		context.statusChanged.mockClear()
		await context.invoke("setDrive", { enabled: false })
		expect(context.statusChanged).toHaveBeenCalledExactlyOnceWith([])
	})

	it("a role switched off after an error starts without it", async () => {
		const locked = { value: true }
		const context = await setup({
			config: { ...DEFAULT_MOUNTS, serves: { webdav: { ...defaultServe("webdav"), enabled: true } } },
			ensure: () =>
				locked.value
					? Promise.reject(codedError("credentialsUnreadable"))
					: Promise.resolve({ kind: "basic", user: "filen", password: "correct horse battery staple" }),
			answers: { mountsApply: () => ({ roles: [], uploads: null }) }
		})
		const webdav = async () => (await context.service.overview()).serves.find(entry => entry.protocol === "webdav")

		await vi.waitFor(async () => {
			expect(await webdav()).toMatchObject({ state: "error" })
		})
		await context.settled()
		await context.invoke("setServe", "webdav", { enabled: false })
		await idle()
		locked.value = false
		await context.invoke("setServe", "webdav", { enabled: true })
		// Before the queued apply has made its directories.
		expect(await webdav()).toMatchObject({ enabled: true, state: "starting", error: null })
	})

	it("an apply that fails before the host is told is an error of every role", async () => {
		const context = await setup()

		// The state directory cannot be made below a file.
		await mkdir(path.dirname(context.mountsDir), { recursive: true })
		await writeFile(context.mountsDir, "")
		expect(await context.invoke("setDrive", { enabled: true, mountPointId: context.tokens.issue(await mountPoint()) })).toEqual({
			ok: true,
			value: null
		})
		await vi.waitFor(async () => {
			expect((await context.service.overview()).drive).toMatchObject({ state: "error", error: { code: "unknown" } })
		})
		expect(context.ops()).toEqual([])
	})

	it("stats stream only while a page listens and a role runs", async () => {
		const context = await setup()

		context.subscribe({ overview: false, stats: true })
		expect(context.supervisor.subscribe).toHaveBeenLastCalledWith(false, "mounts")
		expect(await context.invoke("stats")).toEqual({ transfers: [], uploadsInProgress: 0, uploadsQueued: 0 })
		expect(context.ops()).toEqual([])

		await withDriveMounted(context)
		await vi.waitFor(() => {
			expect(context.supervisor.subscribe).toHaveBeenLastCalledWith(true, "mounts")
		})

		context.service.nativeEvent({ t: "mountsStats", stats: { transfers: [], uploadsInProgress: 1, uploadsQueued: 0 } }, "1")
		expect(context.sent.filter(([channel]) => channel === CHANNELS.mountsStats)).toHaveLength(1)

		context.service.pageGone(3)
		expect(context.supervisor.subscribe).toHaveBeenLastCalledWith(false, "mounts")
	})

	it("FUSE is looked up for a page and again after an install, which mounts the drive again", async () => {
		const install = vi.fn(() => Promise.resolve("installed" as const))
		const context = await setup({ install })

		expect(await context.invoke("installFuse")).toEqual({ ok: true, value: "installed" })
		expect(install).toHaveBeenCalledTimes(1)

		context.subscribe({ overview: true, stats: false })
		await vi.waitFor(async () => {
			expect(await context.service.overview()).toMatchObject({ fuse: { state: "missing", installable: true }, fuseGap: "fuse3" })
		})

		await withDriveMounted(context)
		context.fuse.status = { state: "ready", provider: "winFsp" }
		context.callMounts.mockClear()
		expect(await context.invoke("installFuse")).toEqual({ ok: true, value: "installed" })
		expect(context.ops()).toEqual(["mountsApply"])
		expect(await context.service.overview()).toMatchObject({ fuse: { state: "ready", provider: "winFsp" }, fuseGap: null })

		const without = await setup()

		expect(await without.invoke("installFuse")).toEqual({ ok: false, error: { code: "fuseMissing" } })
	})

	it("dismissing a notice removes it", async () => {
		const { invoke, store } = await setup({ config: { ...DEFAULT_MOUNTS, notices: ["credentialsRegenerated", "addressInvalid"] } })

		await invoke("dismissNotice", "addressInvalid")
		expect(store.get().notices).toEqual(["credentialsRegenerated"])
		await expect(invoke("dismissNotice", "dlna")).rejects.toThrow("invalid mounts payload")
	})
})

describe("the cache's size", () => {
	it("is unknown until a page that shows it asks, then measured at most once a minute", async () => {
		const used = { value: 0 }
		const context = await setup({ answers: { cacheUsage: () => ({ usedBytes: used.value, freeBytes: 20 }) } })
		const cache = async () => (await context.service.overview()).cache

		context.subscribe({ overview: true, stats: false })
		await idle()
		expect(context.ops()).toEqual([])
		expect(await cache()).toEqual({ usedBytes: null, freeBytes: null, pendingUploads: 0, erroredFiles: 0 })

		await context.invoke("refreshCacheUsage")
		await context.invoke("refreshCacheUsage")
		await context.settled()
		expect(context.ops()).toEqual(["cacheUsage"])
		expect(await cache()).toMatchObject({ usedBytes: 0, freeBytes: 20 })

		used.value = 40
		await context.invoke("refreshCacheUsage")
		await context.settled()
		expect(context.ops()).toEqual(["cacheUsage"])

		context.advance(CACHE_MEASURE_INTERVAL_MS)
		await context.invoke("refreshCacheUsage")
		await context.settled()
		expect(await cache()).toMatchObject({ usedBytes: 40, freeBytes: 20 })
	})

	it("keeps the last value when a measurement fails", async () => {
		const answer: { value: unknown } = { value: { usedBytes: 10, freeBytes: 20 } }
		const context = await setup({ answers: { cacheUsage: () => answer.value } })

		await context.invoke("refreshCacheUsage")
		await context.settled()
		answer.value = new Refusal("timeout")
		context.advance(CACHE_MEASURE_INTERVAL_MS)
		await context.invoke("refreshCacheUsage")
		await context.settled()
		expect(context.ops()).toEqual(["cacheUsage", "cacheUsage"])
		expect((await context.service.overview()).cache).toMatchObject({ usedBytes: 10, freeBytes: 20 })
	})

	it("is measured again after a clear, whatever a walk from before it says", async () => {
		const context = await setup()
		const walks: ((usedBytes: number) => void)[] = []
		const call = context.callMounts.getMockImplementation()

		context.callMounts.mockImplementation((op, args) =>
			op === "cacheUsage"
				? new Promise(resolve => {
						walks.push(usedBytes => {
							resolve({ ok: true, value: { usedBytes, freeBytes: 20 } })
						})
					})
				: (call?.(op, args) ?? Promise.reject(new Error("no answers")))
		)

		await context.invoke("refreshCacheUsage")
		// One walk at a time, however long it takes.
		context.advance(CACHE_MEASURE_INTERVAL_MS)
		await context.invoke("refreshCacheUsage")
		expect(walks).toHaveLength(1)

		expect(await context.invoke("clearCache")).toEqual({ ok: true, value: null })
		expect(walks).toHaveLength(2)
		walks[1]?.(1)
		await context.settled()
		walks[0]?.(5000)
		await context.settled()
		expect((await context.service.overview()).cache.usedBytes).toBe(1)
	})
})

describe("switching the last role off with uploads waiting", () => {
	const uploading = (pending: number, errored = 0): Answers => {
		const uploads = { pending, errored }

		return {
			mountsStatus: () => ({ ...DRIVE_RUNNING, uploads }),
			mountsApply: ({ desired }) =>
				desired.drive === null && desired.serves.length === 0 ? { roles: [], uploads: null } : { ...DRIVE_RUNNING, uploads }
		}
	}
	const lastApply = (context: Awaited<ReturnType<typeof setup>>) =>
		(context.argsOf("mountsApply") as NativeOpArgs<"mountsApply">[]).at(-1)?.desired

	it("asks, and changes nothing when the user waits", async () => {
		const context = await setup({ confirmLastRoleOff: false, answers: uploading(40, 2) })

		await withDriveMounted(context)
		expect(await context.invoke("setDrive", { enabled: false })).toEqual({ ok: true, value: null })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(42)
		expect(context.store.get().drive.enabled).toBe(true)
		await context.settled()
		expect(lastApply(context)?.drive).not.toBeNull()
	})

	it("tells of the files it left behind, until a role runs again", async () => {
		const context = await setup({ confirm: false, answers: uploading(42) })

		await withDriveMounted(context)
		expect(await context.invoke("setDrive", { enabled: false })).toEqual({ ok: true, value: null })
		await vi.waitFor(async () => {
			// Nothing uploads now, so they are no pending uploads: the page and a quit would wait for them.
			expect((await context.service.overview()).cache).toMatchObject({ pendingUploads: 0, erroredFiles: 0, parkedUploads: 42 })
		})
		expect(context.service.pendingUploads()).toBe(0)

		// The host stops when idle; the files stay.
		context.service.hostChanged({ state: "off" })
		expect((await context.service.overview()).cache.parkedUploads).toBe(42)
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(context.confirmParkedSignOut).toHaveBeenCalledExactlyOnceWith(42)
		expect(context.confirmSignOut).not.toHaveBeenCalled()

		expect(await context.invoke("setDrive", { enabled: true })).toEqual({ ok: true, value: null })
		await vi.waitFor(async () => {
			expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")
		})
	})

	it.each([
		["rclone gave up", "daemonUnstable", "error"],
		["rclone waits to start again", null, "starting"]
	] as const)("asks with the last count although it is gone: %s", async (_name, code, state) => {
		const context = await setup({ confirm: false, confirmLastRoleOff: false, answers: uploading(40, 2) })
		const crashed: NativeMountsStatus = {
			roles: [{ role: "drive", state, error: code === null ? null : { code } }],
			uploads: null
		}

		await withDriveMounted(context)
		await context.settled()
		context.service.nativeEvent({ t: "mounts", status: { ...DRIVE_RUNNING, uploads: { pending: 40, errored: 2 } } }, "1")
		context.service.nativeEvent({ t: "mounts", status: crashed }, "1")
		context.answers.mountsStatus = () => crashed

		// On its way, the drive uploads them soon: nothing to tell of yet.
		expect((await context.service.overview()).cache.parkedUploads).toBe(code === null ? undefined : 42)
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(context.confirmParkedSignOut).toHaveBeenCalledExactlyOnceWith(42)

		await context.invoke("setDrive", { enabled: false })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(42)
		expect(context.store.get().drive.enabled).toBe(true)

		context.confirmLastRoleOff.mockResolvedValue(true)
		await context.invoke("setDrive", { enabled: false })
		await context.settled()
		context.service.nativeEvent({ t: "mounts", status: { roles: [], uploads: null } }, "1")
		expect((await context.service.overview()).cache.parkedUploads).toBe(42)
	})

	it("asks with the last count while the host is down", async () => {
		const context = await setup({ confirmLastRoleOff: false, answers: uploading(42) })

		await withDriveMounted(context)
		await context.settled()
		context.service.nativeEvent({ t: "mounts", status: { ...DRIVE_RUNNING, uploads: { pending: 42, errored: 0 } } }, "1")
		context.host.state = { state: "restarting", retryAt: 0 }
		context.service.hostChanged(context.host.state)
		expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")

		await context.invoke("setDrive", { enabled: false })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(42)

		// Running again, rclone counts them itself.
		context.host.state = { state: "running" }
		context.service.hostChanged(context.host.state)
		context.service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		await vi.waitFor(async () => {
			expect((await context.service.overview()).cache.pendingUploads).toBe(42)
		})
		expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")
	})

	it("a role that does not start leaves them told of", async () => {
		const blocked = { value: false }
		const answers = uploading(42)
		const context = await setup({
			confirm: false,
			answers: {
				...answers,
				// Without a mount or server rclone has no cache open, so it counts none.
				mountsApply: args =>
					blocked.value && args.desired.drive !== null
						? {
								roles: [{ role: "drive", state: "error", error: { code: "driveLetterInUse" } }],
								uploads: { pending: 0, errored: 0 }
							}
						: answers.mountsApply?.(args),
				mountsStatus: () =>
					blocked.value
						? {
								roles: [{ role: "drive", state: "error", error: { code: "driveLetterInUse" } }],
								uploads: { pending: 0, errored: 0 }
							}
						: { ...DRIVE_RUNNING, uploads: { pending: 42, errored: 0 } }
			}
		})
		const view = () => context.service.overview()

		await withDriveMounted(context)
		await context.invoke("setDrive", { enabled: false })
		await vi.waitFor(async () => {
			expect((await view()).cache.parkedUploads).toBe(42)
		})

		blocked.value = true
		await context.invoke("setDrive", { enabled: true })
		await vi.waitFor(async () => {
			expect((await view()).drive.state).toBe("error")
		})
		expect((await view()).cache.parkedUploads).toBe(42)

		await context.invoke("setDrive", { enabled: false })
		await vi.waitFor(async () => {
			expect((await view()).drive.state).toBe("off")
		})
		expect((await view()).cache.parkedUploads).toBe(42)
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(context.confirmParkedSignOut).toHaveBeenCalledExactlyOnceWith(42)
	})

	it("a cleared cache and another user leave none behind", async () => {
		const context = await setup({ answers: uploading(3) })

		const switchOff = async () => {
			expect(await context.invoke("setDrive", { enabled: false })).toEqual({ ok: true, value: null })
			await vi.waitFor(async () => {
				expect((await context.service.overview()).cache.parkedUploads).toBe(3)
			})
		}

		await withDriveMounted(context)
		await switchOff()
		expect(await context.invoke("clearCache")).toEqual({ ok: true, value: null })
		expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")

		await context.invoke("setDrive", { enabled: true })
		await vi.waitFor(() => {
			expect(lastApply(context)?.drive).not.toBeNull()
		})
		await switchOff()
		context.service.signedOut()
		context.service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")
	})

	it("asks only when no role is left, and for no other change", async () => {
		const context = await setup({ answers: uploading(42) })

		await withDriveMounted(context)
		expect(await context.invoke("setDrive", { readOnly: true })).toEqual({ ok: true, value: null })
		expect(await context.invoke("setServe", "webdav", { enabled: true })).toEqual({ ok: true, value: null })
		expect(await context.invoke("setDrive", { enabled: false })).toEqual({ ok: true, value: null })
		expect(context.confirmLastRoleOff).not.toHaveBeenCalled()

		await context.settled()
		expect(await context.invoke("setServe", "webdav", { enabled: false })).toEqual({ ok: true, value: null })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(42)
	})

	// rclone with files waiting in the cache only roles that write to it upload, whatever else runs.
	const rclone = (files: number, failing: readonly DesktopMountsRole[] = []) => {
		let told: NativeMountsDesired | null = null
		let counted = 0
		const roles = (): NativeMountsStatus["roles"] => {
			const names: DesktopMountsRole[] = [
				...(told === null || told.drive === null ? [] : (["drive"] as const)),
				...(told?.serves ?? []).map(serve => serve.protocol)
			]

			return names.map(role =>
				failing.includes(role) ? { role, state: "error", error: { code: "portInUse" } } : { role, state: "running", error: null }
			)
		}
		const status = (): NativeMountsStatus => ({ roles: roles(), uploads: { pending: counted, errored: 0 } })
		const answers: Answers = {
			mountsApply: ({ desired }) => {
				const before = roles().length

				told = desired

				if (roles().length === 0) {
					return { roles: [], uploads: null }
				}

				// The host counts again only when a role starts; one that only stops leaves the last count in its answer.
				return roles().length < before ? status() : answers.mountsStatus?.({})
			},
			mountsStatus: () => {
				const open = [
					...(told === null || told.drive === null ? [] : [{ role: "drive" as const, readOnly: told.drive.readOnly }]),
					...(told?.serves ?? []).map(serve => ({ role: serve.protocol, readOnly: serve.readOnly }))
				].some(({ role, readOnly }) => !readOnly && role !== "restic" && !failing.includes(role))

				counted = open ? files : 0

				return status()
			}
		}

		return { answers, status }
	}

	it.each<{ name: string; protocol: DesktopServeProtocol; readOnly: boolean; failing: DesktopMountsRole[] }>([
		{ name: "a read-only server", protocol: "webdav", readOnly: true, failing: [] },
		{ name: "a server that writes past the cache", protocol: "restic", readOnly: false, failing: [] },
		{ name: "a server in error", protocol: "webdav", readOnly: false, failing: ["webdav"] }
	])("$name uploads none of them: the drive asks and tells of them", async ({ protocol, readOnly, failing }) => {
		const { answers, status } = rclone(42, failing)
		const context = await setup({ confirm: false, answers })
		const cache = async () => (await context.service.overview()).cache

		await withDriveMounted(context)
		await context.invoke("setServe", protocol, { enabled: true, readOnly })
		await vi.waitFor(() => {
			expect(lastApply(context)?.serves).toHaveLength(1)
		})
		await context.settled()

		expect(await context.invoke("setDrive", { enabled: false })).toEqual({ ok: true, value: null })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(42)
		await vi.waitFor(async () => {
			expect(await cache()).toMatchObject({ pendingUploads: 0, parkedUploads: 42 })
		})

		// The host's own pushes, with that server listed, do not end it.
		context.service.nativeEvent({ t: "mounts", status: status() }, "1")
		expect((await cache()).parkedUploads).toBe(42)
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(context.confirmParkedSignOut).toHaveBeenCalledExactlyOnceWith(42)

		await context.invoke("setDrive", { enabled: true })
		await vi.waitFor(async () => {
			expect(await cache()).toMatchObject({ pendingUploads: 42 })
		})
		expect(await cache()).not.toHaveProperty("parkedUploads")
	})

	it("a server that uploads is the last one while the drive is in error", async () => {
		const context = await setup({ confirmLastRoleOff: false, answers: rclone(42, ["drive"]).answers })

		await withDriveMounted(context)
		await context.invoke("setServe", "webdav", { enabled: true })
		await vi.waitFor(async () => {
			expect((await context.service.overview()).cache.pendingUploads).toBe(42)
		})

		expect(await context.invoke("setServe", "webdav", { enabled: false })).toEqual({ ok: true, value: null })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(42)
		expect(context.store.get().serves.webdav?.enabled).toBe(true)
	})

	it("a drive made read-only leaves them told of without a question, until it writes again", async () => {
		const context = await setup({ answers: rclone(42).answers })
		const cache = async () => (await context.service.overview()).cache

		await withDriveMounted(context)
		await vi.waitFor(async () => {
			expect((await cache()).pendingUploads).toBe(42)
		})

		await context.invoke("setDrive", { readOnly: true })
		await vi.waitFor(async () => {
			expect(await cache()).toMatchObject({ pendingUploads: 0, parkedUploads: 42 })
		})

		await context.invoke("setDrive", { readOnly: false })
		await vi.waitFor(async () => {
			expect((await cache()).pendingUploads).toBe(42)
		})
		expect(await cache()).not.toHaveProperty("parkedUploads")
		expect(context.confirmLastRoleOff).not.toHaveBeenCalled()
	})

	it("what rclone still uploads after the switch-off is not left behind", async () => {
		const kept: Answers = {
			...uploading(42),
			mountsStatus: () => ({ roles: [{ role: "webdav", state: "running", error: null }], uploads: { pending: 40, errored: 0 } })
		}
		const context = await setup({ answers: kept })

		await withDriveMounted(context)
		await context.invoke("setServe", "webdav", { enabled: true, readOnly: true })
		await context.invoke("setDrive", { enabled: false })
		await vi.waitFor(async () => {
			expect((await context.service.overview()).cache.pendingUploads).toBe(40)
			expect(lastApply(context)?.drive).toBeNull()
		})
		await idle()
		expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")
	})

	it("a file that finished while the question was open is not told of as left behind", async () => {
		const context = await setup({ answers: uploading(1) })

		await withDriveMounted(context)
		context.confirmLastRoleOff.mockImplementationOnce(() => {
			// No push of the host's tells of it yet.
			context.answers.mountsStatus = () => DRIVE_RUNNING

			return Promise.resolve(true)
		})
		await context.invoke("setDrive", { enabled: false })
		expect(context.confirmLastRoleOff).toHaveBeenCalledExactlyOnceWith(1)
		await vi.waitFor(() => {
			expect(lastApply(context)?.drive).toBeNull()
		})
		await idle()
		expect((await context.service.overview()).cache).not.toHaveProperty("parkedUploads")
	})

	it("a clear refused for files left behind keeps telling of them", async () => {
		const context = await setup({ answers: { ...uploading(42), clearCache: () => new Refusal("uploadsPending") } })

		await withDriveMounted(context)
		await context.invoke("setDrive", { enabled: false })
		await vi.waitFor(async () => {
			expect((await context.service.overview()).cache.parkedUploads).toBe(42)
		})
		expect(await context.invoke("clearCache")).toEqual({ ok: false, error: { code: "uploadsPending" } })
		expect((await context.service.overview()).cache.parkedUploads).toBe(42)
	})

	it("an open question holds no other setting back, and roles switched off together are asked about once", async () => {
		const context = await setup({ answers: uploading(42) })
		let answer = (_: boolean) => undefined as void

		await withDriveMounted(context)
		expect(await context.invoke("setServe", "webdav", { enabled: true })).toEqual({ ok: true, value: null })
		context.confirmLastRoleOff.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)

		const off = Promise.all([context.invoke("setDrive", { enabled: false }), context.invoke("setServe", "webdav", { enabled: false })])

		await vi.waitFor(() => {
			expect(context.confirmLastRoleOff).toHaveBeenCalledTimes(1)
		})
		expect(context.store.get().drive.enabled).toBe(false)
		expect(context.store.get().serves.webdav?.enabled).toBe(true)
		expect(await context.invoke("setServe", "ftp", { port: 2200 })).toEqual({ ok: true, value: null })

		answer(true)
		expect(await off).toEqual([
			{ ok: true, value: null },
			{ ok: true, value: null }
		])
		expect(context.store.get().serves.webdav?.enabled).toBe(false)
		expect(context.confirmLastRoleOff).toHaveBeenCalledTimes(1)
	})
})

describe("signing out", () => {
	it("asks only with pending uploads", async () => {
		const pending = { value: 0 }
		const context = await setup({
			confirm: false,
			answers: { mountsStatus: () => ({ ...DRIVE_RUNNING, uploads: { pending: pending.value, errored: 0 } }) }
		})

		expect(await context.invoke("confirmSignOut")).toBe(true)
		await withDriveMounted(context)
		expect(await context.invoke("confirmSignOut")).toBe(true)
		expect(context.confirmSignOut).not.toHaveBeenCalled()

		pending.value = 3
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(context.confirmSignOut).toHaveBeenCalledWith(3)
	})

	it("asks the file provider after the drive, and only when the drive's question was answered yes", async () => {
		const pending = { value: 0 }
		const asked = { answer: false }
		const confirmFileProvider = vi.fn(() => Promise.resolve(asked.answer))
		const context = await setup({
			confirm: false,
			confirmFileProvider,
			answers: { mountsStatus: () => ({ ...DRIVE_RUNNING, uploads: { pending: pending.value, errored: 0 } }) }
		})

		await withDriveMounted(context)
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(confirmFileProvider).toHaveBeenCalledTimes(1)

		asked.answer = true
		expect(await context.invoke("confirmSignOut")).toBe(true)

		pending.value = 2
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(confirmFileProvider).toHaveBeenCalledTimes(2)
	})

	it("confirmSignOut asks for open copies first", async () => {
		const confirmFileProvider = vi.fn(() => Promise.resolve(true))
		const context = await setup({
			confirmOpenCopies: false,
			confirmFileProvider,
			answers: { mountsStatus: () => ({ ...DRIVE_RUNNING, uploads: { pending: 3, errored: 0 } }) }
		})

		await withDriveMounted(context)
		expect(await context.invoke("confirmSignOut")).toBe(false)
		expect(context.confirmOpenCopies).toHaveBeenCalledTimes(1)
		expect(context.confirmSignOut).not.toHaveBeenCalled()
		expect(confirmFileProvider).not.toHaveBeenCalled()
	})

	it("logout keeps a cache with pending uploads", async () => {
		const context = await setup({ answers: { mountsStatus: () => ({ ...DRIVE_RUNNING, uploads: { pending: 1, errored: 0 } }) } })

		await withDriveMounted(context)
		// The user's mounts directory stays with it.
		expect(await context.service.signOut("1")).toBe(false)

		expect(context.ops()).not.toContain("clearCache")
		expect((context.argsOf("mountsApply") as NativeOpArgs<"mountsApply">[]).at(-1)?.desired).toMatchObject({ drive: null, serves: [] })
	})

	it("an errored upload keeps the cache too", async () => {
		const context = await setup({ answers: { mountsStatus: () => ({ ...DRIVE_RUNNING, uploads: { pending: 0, errored: 1 } }) } })

		await withDriveMounted(context)
		expect(await context.service.signOut("1")).toBe(false)
		expect(context.ops()).not.toContain("clearCache")
	})

	it("clean logout deletes the cache", async () => {
		const context = await setup()

		await withDriveMounted(context)
		expect(await context.service.signOut("1")).toBe(true)

		const ops = context.ops()

		expect(ops.slice(-3)).toEqual(["mountsStatus", "mountsApply", "clearCache"])
		expect(context.argsOf("clearCache")).toEqual([
			{ stateDir: path.join(context.mountsDir, "state"), dir: path.join(context.mountsDir, "cache") }
		])
	})

	it("roles start only after quiesce", async () => {
		const order: string[] = []
		let release = () => undefined as void
		const context = await setup({
			config: {
				...DEFAULT_MOUNTS,
				drive: { enabled: true, mountPoint: path.join(directory, "Filen"), driveLetter: null, readOnly: false }
			},
			answers: {
				mountsApply: () => {
					// Asserted here, not after a wait: the apply would be parked on its mkdir either way.
					expect(order).toContain("prepared")
					order.push("mountsApply")

					return DRIVE_RUNNING
				}
			},
			legacy: {
				prepare: () =>
					new Promise(resolve => {
						order.push("prepare")
						release = () => {
							order.push("prepared")
							resolve()
						}
					}),
				drain: () => {
					order.push("drain")

					return Promise.resolve()
				}
			}
		})

		await idle()
		expect(order).toEqual(["prepare"])
		// Creating the state directory is the apply's first side effect.
		expect(existsSync(path.join(context.mountsDir, "state"))).toBe(false)
		release()
		await vi.waitFor(() => {
			expect(order).toEqual(["prepare", "prepared", "mountsApply", "drain"])
		})
	})

	it("a user without a cache has nothing to delete", async () => {
		const context = await setup()

		expect(await context.service.signOut("1")).toBe(true)
		expect(context.ops()).toEqual([])
	})

	it("keeps the directory when rclone refuses to clear the cache", async () => {
		const context = await setup({ answers: { clearCache: () => new Refusal("unknown", "The cache is in use.") } })

		await withDriveMounted(context)
		expect(await context.service.signOut("1")).toBe(false)
		expect(context.ops()).toContain("clearCache")
	})

	it("keeps a cache no host could check, and lets a user without one go", async () => {
		const context = await setup()

		// The host ran for user 1 only; the fake's directory is the same for every user.
		expect(await context.service.signOut("2")).toBe(true)
		await mkdir(path.join(context.mountsDir, "cache"), { recursive: true })
		expect(await context.service.signOut("2")).toBe(false)
		expect(context.ops()).toEqual([])
	})
})
