import { existsSync, readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DesktopFileProviderAbandoned } from "@filen/shared/desktop"
import { stringifyEnvelope } from "@filen/shared/session"
import { fileProviderChannel, type SessionRead } from "../shared/channels.ts"
import type { FileProviderAddon, FileProviderDomain } from "../main/fileProvider/addon.ts"
import {
	domainIdentifier,
	fileProviderAuth,
	THUMBNAIL_MEM_BUDGET_BYTES,
	thumbnailMemBudgetBytes,
	WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES
} from "../main/fileProvider/authFile.ts"
import { CloudFilesError, type CloudFilesErrorKind, OPEN_IN_ANOTHER_PROGRAM, replyError } from "../main/fileProvider/cloudFiles/errors.ts"
import { registerFileProviderIpc } from "../main/fileProvider/ipc.ts"
import { holdsKeptFiles, shortenHome } from "../main/fileProvider/kept.ts"
import {
	createFileProviderService,
	fileProviderDirectory,
	HELD_SWITCH_OFF_RETRY_MAX_MS,
	HELD_SWITCH_OFF_RETRY_MS,
	heldRetryDelay,
	fileProviderErrorCode,
	type FileProviderDeps,
	type FileProviderService,
	PENDING_ITEMS_TIMEOUT_MS,
	runsTranslocated
} from "../main/fileProvider/service.ts"
import { createFileProviderStore } from "../main/fileProvider/store.ts"
import type { IpcEvent } from "../main/pages.ts"
import { fakeIpc } from "./ipcFakes.ts"
import { memoryFile } from "./fileFakes.ts"

// The helper's unregister in the filen-rs submodule, there while it is checked out: it words the refusal for a file open
// in another program, which OPEN_IN_ANOTHER_PROGRAM matches.
const HELPER_UNREGISTER = new URL("../../filen-rs/filen-cloud-files/src/helper/unregister/mod.rs", import.meta.url)

function blob(userId: bigint, email = "user@example.com"): string {
	return stringifyEnvelope({
		email,
		userId,
		rootUuid: "root-uuid",
		authInfo: "key1|key2",
		privateKey: "private",
		apiKey: "api-key",
		authVersion: 2
	})
}

// Records every call; a method named in `fail` rejects like the addon does. `windows` is the Cloud Files addon's shape: the
// domain goes before the session, and a failure is a CloudFilesError of `cloudCode`.
function fakeAddon(windows = false) {
	const calls: string[] = []
	const domains = new Map<string, FileProviderDomain>()
	const fail = new Set<keyof FileProviderAddon>()
	const pushed: string[] = []
	// The identifiers a removal asked to hold, in order (Windows).
	const holds: string[] = []
	// What addDomain rejects with when it fails; the addon's "no auth service" by default.
	const failure = { domain: "FilenFileProvider", code: 3 }
	// What macOS reports for a newly added domain's switch.
	const added = { userEnabled: true }
	const cloud: { code: string; kind: CloudFilesErrorKind } = { code: "unsyncedChanges", kind: "reply" }
	// macOS: what a removal answers, undefined as an addon that names no path, and what pendingItems answers.
	const mac = { kept: undefined as string | null | undefined, pending: 0 as number | null }
	// A method named here waits for its promise before it answers.
	const blocked = new Map<keyof FileProviderAddon, Promise<void>>()

	async function maybeFail(method: keyof FileProviderAddon): Promise<void> {
		await blocked.get(method)

		if (fail.has(method)) {
			return Promise.reject(windows ? new CloudFilesError(cloud.code, cloud.kind, "m") : Object.assign(new Error("failed"), failure))
		}

		return Promise.resolve()
	}

	const addon: FileProviderAddon = {
		addDomain: async ({ identifier, displayName }) => {
			calls.push(`add ${identifier}`)
			await maybeFail("addDomain")
			domains.set(identifier, { identifier, displayName, userEnabled: added.userEnabled })
		},
		removeDomain: async ({ identifier, hold }) => {
			calls.push(`remove ${identifier}`)

			if (hold === true) {
				holds.push(identifier)
			}

			await maybeFail("removeDomain")
			domains.delete(identifier)

			return mac.kept
		},
		...(windows
			? {}
			: {
					pendingItems: async ({ identifier }: { identifier: string }) => {
						calls.push(`pending ${identifier}`)
						await maybeFail("pendingItems")

						return mac.pending
					}
				}),
		listDomains: async () => {
			await maybeFail("listDomains")

			return [...domains.values()]
		},
		pushAuth: async ({ identifier, json }) => {
			calls.push(`push ${identifier}`)
			await maybeFail("pushAuth")
			pushed.push(json)
		},
		clearAuth: async ({ identifier }) => {
			calls.push(`clear ${identifier}`)
			await maybeFail("clearAuth")
		},
		...(windows ? { teardownOrder: "removeDomainFirst" as const } : {})
	}

	return { addon, calls, domains, fail, failure, added, pushed, cloud, blocked, holds, mac }
}

function setup(
	options: {
		session?: SessionRead
		supported?: boolean
		pin?: boolean
		translocated?: boolean
		windows?: boolean
		confirmOff?: NonNullable<FileProviderDeps["confirmOff"]>
	} = {}
) {
	const fake = fakeAddon(options.windows)
	const files = new Map<string, ReturnType<typeof memoryFile>>()
	const fileFor = (userId: string) => {
		let file = files.get(userId)

		if (file === undefined) {
			file = memoryFile()
			files.set(userId, file)
		}

		return file
	}
	const state = {
		supported: options.supported ?? true,
		session: options.session ?? ({ status: "present", blob: blob(7n) } as SessionRead),
		pin: options.pin ?? false,
		loads: 0,
		cloudStorage: ["Filen-user@example.com", "iCloud Drive"],
		// Windows: the Filen directory, null while it is not there.
		windowsRoot: "C:\\Users\\a\\Filen" as string | null,
		openFailure: "",
		online: true,
		opened: [] as string[],
		settingsOpened: 0,
		addonMissing: false,
		// What loading the addon throws, when set.
		loadError: null as Error | null
	}
	const clearOwed = memoryFile()
	const removeOwed = memoryFile()
	const warnings: string[] = []
	const infos: string[] = []
	const kept: string[] = []
	// Windows: how often the helper was told to start over, and how often a held switch-off was told.
	const told = {
		held: 0,
		startOver: 0,
		unbranded: false,
		unsettled: [] as { userId: string; error: unknown }[],
		helperMissing: false,
		heldRoots: [] as string[],
		// What the helper's abandon of a user's root does: what it kept, or its refusal; `abandoned` counts the calls.
		abandon: (_userId: string): Promise<DesktopFileProviderAbandoned> => Promise.reject(new CloudFilesError("notHeld", "local")),
		abandoned: 0
	}
	const deps: FileProviderDeps = {
		supported: () => state.supported,
		addon: () => {
			state.loads++

			if (state.loadError !== null) {
				throw state.loadError
			}

			return state.addonMissing ? null : fake.addon
		},
		vault: { get: () => Promise.resolve(state.session) },
		store: createFileProviderStore(fileFor, message => warnings.push(message), { rereadUnreadable: options.windows === true }),
		clearOwed,
		removeOwed,
		pinSet: () => state.pin,
		translocated: () => options.translocated ?? false,
		cloudStorage: { root: "/Users/a/Library/CloudStorage", list: () => Promise.resolve(state.cloudStorage) },
		onKept: target => kept.push(target),
		networkOnline: () => state.online,
		...(options.confirmOff === undefined ? {} : { confirmOff: options.confirmOff }),
		openPath: target => {
			state.opened.push(target)

			return Promise.resolve(state.openFailure)
		},
		openSettings: () => {
			state.settingsOpened++

			return Promise.resolve()
		},
		...(options.windows === true
			? {
					windows: {
						startOver: () => {
							told.startOver++
						},
						onSwitchOffHeld: () => {
							told.held++
						},
						unbranded: () => told.unbranded,
						unsettledRoots: () => told.unsettled,
						heldRoots: () => told.heldRoots,
						abandon: userId => {
							told.abandoned++

							return told.abandon(userId)
						},
						helperMissing: () => told.helperMissing,
						revealDirectory: () => Promise.resolve(state.windowsRoot)
					}
				}
			: {}),
		log: { info: message => infos.push(message), warn: message => warnings.push(message) }
	}

	return { ...fake, service: createFileProviderService(deps), state, files: fileFor, clearOwed, removeOwed, warnings, infos, told, kept }
}

describe("fileProviderAuth", () => {
	it("maps the session blob to the extension's AuthFile", () => {
		const auth = fileProviderAuth(blob(123n), "darwin")

		expect(auth?.userId).toBe("123")
		expect(auth?.displayName).toBe("user@example.com")
		expect(JSON.parse(auth?.json ?? "")).toEqual({
			providerEnabled: true,
			sdkConfig: {
				email: "user@example.com",
				password: "redacted",
				twoFactorCode: "redacted",
				masterKeys: ["key1", "key2"],
				apiKey: "api-key",
				publicKey: "",
				privateKey: "private",
				authVersion: 2,
				baseFolderUUID: "root-uuid",
				userId: 123,
				metadataCache: false,
				tmpPath: "",
				connectToSocket: false
			},
			thumbnailMemBudget: THUMBNAIL_MEM_BUDGET_BYTES
		})
	})

	it("is null for anything but a session", () => {
		expect(fileProviderAuth("{}", "darwin")).toBeNull()
		expect(fileProviderAuth("not json", "win32")).toBeNull()
	})

	it("carries the platform's thumbnail memory budget: 12 MiB for the macOS extension, 256 MiB for the Windows helper", () => {
		expect(THUMBNAIL_MEM_BUDGET_BYTES).toBe(12 * 1024 * 1024)
		expect(WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES).toBe(268435456)
		expect(thumbnailMemBudgetBytes("darwin")).toBe(THUMBNAIL_MEM_BUDGET_BYTES)
		expect(thumbnailMemBudgetBytes("win32")).toBe(WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES)

		const mac = JSON.parse(fileProviderAuth(blob(123n), "darwin")?.json ?? "") as Record<string, unknown>
		const windows = JSON.parse(fileProviderAuth(blob(123n), "win32")?.json ?? "") as Record<string, unknown>

		expect(mac["thumbnailMemBudget"]).toBe(THUMBNAIL_MEM_BUDGET_BYTES)
		expect(windows["thumbnailMemBudget"]).toBe(WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES)
		expect({ ...windows, thumbnailMemBudget: THUMBNAIL_MEM_BUDGET_BYTES }).toEqual(mac)
	})

	it("pushes the platform's budget from the service", async () => {
		const mac = setup()
		const windows = setup({ windows: true })

		await mac.service.enable()
		await windows.service.enable()

		expect(mac.pushed.map(json => (JSON.parse(json) as Record<string, unknown>)["thumbnailMemBudget"])).toEqual([
			THUMBNAIL_MEM_BUDGET_BYTES
		])
		expect(windows.pushed.map(json => (JSON.parse(json) as Record<string, unknown>)["thumbnailMemBudget"])).toEqual([
			WINDOWS_THUMBNAIL_MEM_BUDGET_BYTES
		])
	})
})

describe("file provider service", () => {
	const domain = domainIdentifier("7")

	it("adds the domain and pushes the session on enable, and persists the switch", async () => {
		const { service, calls, pushed, files } = setup()

		await expect(service.enable()).resolves.toEqual({
			ok: true,
			value: { supported: true, enabled: true, lockBlocked: false, userEnabled: true, translocated: false }
		})
		expect(calls).toEqual([`add ${domain}`, `push ${domain}`])
		expect(pushed).toHaveLength(1)
		expect(files("7").data?.toString()).toBe(JSON.stringify({ version: 1, enabled: true }))
	})

	it("refuses to enable while a PIN is set, where unsupported, when translocated, and without a session", async () => {
		await expect(setup({ pin: true }).service.enable()).resolves.toEqual({ ok: false, error: { code: "appLocked" } })
		await expect(setup({ supported: false }).service.enable()).resolves.toEqual({ ok: false, error: { code: "unsupported" } })
		await expect(setup({ session: { status: "unreadable" } }).service.enable()).resolves.toEqual({
			ok: false,
			error: { code: "noSession" }
		})

		const translocated = setup({ translocated: true })

		await expect(translocated.service.enable()).resolves.toEqual({ ok: false, error: { code: "translocated" } })
		expect(translocated.state.loads).toBe(0)
		await expect(translocated.service.state()).resolves.toMatchObject({ enabled: false, translocated: true })
	})

	it("keeps it off for the run when macOS refuses the domain as translocated", async () => {
		const { service, fail, failure, files } = setup()

		fail.add("addDomain")
		failure.domain = "NSFileProviderErrorDomain"
		failure.code = -2002

		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "translocated" } })
		expect(files("7").data).toBeNull()
		await expect(service.state()).resolves.toMatchObject({ enabled: false, translocated: true })

		fail.delete("addDomain")
		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "translocated" } })
	})

	it("answers a domain macOS added switched off, and the switch once the user turned it on", async () => {
		const { service, added, domains } = setup()

		added.userEnabled = false

		await expect(service.enable()).resolves.toMatchObject({ ok: true, value: { enabled: true, userEnabled: false } })

		domains.set(domain, { identifier: domain, displayName: "user@example.com", userEnabled: true })
		await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
	})

	it("clears the session before removing the domain on disable", async () => {
		const { service, calls, files, infos } = setup()

		await service.enable()
		calls.length = 0
		infos.length = 0

		const state = await service.disable()

		expect(calls).toEqual([`clear ${domain}`, `remove ${domain}`])
		expect(infos.slice(0, 2)).toEqual(["file provider: session cleared", "file provider: domain removed"])
		expect(state).toMatchObject({ ok: true, value: { enabled: false } })
		expect(files("7").data).toBeNull()
	})

	it("removes the domain when the clear fails, and clears on the next registration", async () => {
		const { service, calls, fail, clearOwed, infos } = setup()

		await service.enable()
		fail.add("clearAuth")
		await service.signedOut("7")

		expect(calls.slice(-2)).toEqual([`clear ${domain}`, `remove ${domain}`])
		expect(infos).not.toContain("file provider: session cleared")
		expect(clearOwed.data).not.toBeNull()

		fail.delete("clearAuth")
		calls.length = 0
		await service.enable()

		expect(calls).toEqual([`add ${domain}`, `clear ${domain}`, `push ${domain}`])
		expect(clearOwed.data).toBeNull()
	})

	it("owes a domain removal that failed at sign-out and finishes it at the next launch", async () => {
		const { service, calls, fail, removeOwed, files } = setup()

		await service.enable()
		fail.add("removeDomain")
		await service.signedOut("7")

		expect(files("7").data).toBeNull()
		expect(JSON.parse(removeOwed.data?.toString() ?? "null")).toEqual([domain])

		fail.delete("removeDomain")
		calls.length = 0
		await service.launch()

		expect(calls).toEqual([`clear ${domain}`, `remove ${domain}`])
		expect(removeOwed.data).toBeNull()
	})

	it("drops an owed removal whose domain is no longer listed, and keeps one still listed", async () => {
		const { service, calls, fail, domains, removeOwed } = setup()
		const other = domainIdentifier("8")

		domains.set(other, { identifier: other, displayName: "other@example.com", userEnabled: true })
		await removeOwed.write(Buffer.from(JSON.stringify([domain, other])))
		fail.add("removeDomain")
		await service.launch()

		expect(calls).toEqual([`clear ${domain}`, `remove ${domain}`, `clear ${other}`, `remove ${other}`])
		expect(JSON.parse(removeOwed.data?.toString() ?? "null")).toEqual([other])
	})

	it("drops an owed removal of the domain it registers again, so a later launch never removes it in use", async () => {
		const { service, calls, fail, domains, removeOwed } = setup()

		domains.set(domain, { identifier: domain, displayName: "user@example.com", userEnabled: true })
		await removeOwed.write(Buffer.from(JSON.stringify([domain])))
		fail.add("removeDomain")

		await expect(service.enable()).resolves.toMatchObject({ ok: true, value: { enabled: true } })
		expect(removeOwed.data).toBeNull()

		fail.delete("removeDomain")
		calls.length = 0
		await service.launch()

		expect(calls).not.toContain(`remove ${domain}`)
		expect(domains.has(domain)).toBe(true)
	})

	it("treats the addon's no manager for the domain as removed", async () => {
		const { service, fail, failure, domains, removeOwed } = setup()

		domains.set(domain, { identifier: domain, displayName: "user@example.com", userEnabled: true })
		await removeOwed.write(Buffer.from(JSON.stringify([domain])))
		fail.add("removeDomain")
		Object.assign(failure, { code: 2 })
		await service.launch()

		expect(removeOwed.data).toBeNull()
	})

	it("owes no removal when the addon cannot be loaded", async () => {
		const { service, state, removeOwed, files } = setup()

		await service.enable()
		state.addonMissing = true
		await service.signedOut("7")

		expect(files("7").data).toBeNull()
		expect(removeOwed.data).toBeNull()
	})

	it("never loads the addon for a user who has it off", async () => {
		const { service, state } = setup()

		await service.launch()
		await service.sessionChanged(blob(7n))
		await service.signedOut("7")
		await service.pinChanged()

		expect(state.loads).toBe(0)
	})

	it("registers again at launch and pushes every new session while on", async () => {
		const { service, calls } = setup()

		await service.enable()
		calls.length = 0
		await service.launch()
		await service.sessionChanged(blob(7n, "new@example.com"))

		expect(calls).toEqual([`add ${domain}`, `push ${domain}`, `add ${domain}`, `push ${domain}`])
	})

	it("does nothing at launch with an unreadable vault", async () => {
		const { service, calls, state } = setup()

		await service.enable()
		calls.length = 0
		state.session = { status: "unreadable" }
		await service.launch()

		expect(calls).toEqual([])
	})

	it("switches off at launch and on a PIN when a PIN is set", async () => {
		const { service, calls, state, files } = setup()

		await service.enable()
		calls.length = 0
		state.pin = true
		await service.pinChanged()

		expect(calls).toEqual([`clear ${domain}`, `remove ${domain}`])
		expect(files("7").data).toBeNull()

		const second = setup()

		await second.service.enable()
		second.calls.length = 0
		second.state.pin = true
		await second.service.launch()

		expect(second.calls).toEqual([`clear ${domain}`, `remove ${domain}`])
	})

	it("tears down the registered user's domain on a sign-out with no known user", async () => {
		const { service, calls, state } = setup()

		await service.enable()
		calls.length = 0
		state.session = { status: "absent" }
		await service.signedOut(null)

		expect(calls).toEqual([`clear ${domain}`, `remove ${domain}`])
	})

	it("does nothing on a sign-out with no known user when this run registered nothing", async () => {
		const { service, calls, fail, files, state } = setup()

		await files("7").write(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
		fail.add("addDomain")
		await service.launch()
		fail.delete("addDomain")
		calls.length = 0
		state.session = { status: "absent" }
		await service.signedOut(null)

		expect(calls).toEqual([])
		expect(files("7").data).not.toBeNull()
	})

	it("keeps the switch on when the addon cannot be loaded to enable it, for the next launch", async () => {
		const { service, files, state } = setup()

		state.loadError = new Error("dlopen failed")

		await expect(service.enable()).resolves.toMatchObject({ ok: false })
		expect(files("7").data).not.toBeNull()
	})

	it("switches off when the addon cannot be loaded to disable it", async () => {
		const { service, files, state } = setup()

		await service.enable()
		state.loadError = new Error("dlopen failed")

		await expect(service.disable()).resolves.toMatchObject({ ok: false })
		expect(files("7").data).toBeNull()
	})

	it("counts an unreadable switch as off for the rest of the run", async () => {
		const file = memoryFile(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
		const read = file.read
		const warnings: string[] = []
		const store = createFileProviderStore(
			() => file,
			message => warnings.push(message)
		)

		file.read = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))
		await expect(store.enabled("7")).resolves.toBe(false)
		file.read = read
		await expect(store.enabled("7")).resolves.toBe(false)
		expect(warnings).toEqual(["file provider: store unreadable: EBUSY"])
	})

	it("switches the previous user off when another one's session arrives", async () => {
		const { service, calls, files } = setup()

		await service.enable()
		calls.length = 0
		await service.sessionChanged(blob(8n))

		expect(calls).toEqual([`clear ${domain}`, `remove ${domain}`])
		expect(files("7").data).toBeNull()
	})

	it("keeps the switch off when the domain removal fails, and reports the failure", async () => {
		const { service, fail, files } = setup()

		await service.enable()
		fail.add("removeDomain")

		await expect(service.disable()).resolves.toEqual({ ok: false, error: { code: "unknown", message: "FilenFileProvider 3" } })
		expect(files("7").data).toBeNull()
	})

	it("reports what macOS says about the domain", async () => {
		const { service, domains } = setup()

		await service.enable()
		domains.set(domain, { identifier: domain, displayName: "user@example.com", userEnabled: false })

		await expect(service.state()).resolves.toEqual({
			supported: true,
			enabled: true,
			lockBlocked: false,
			userEnabled: false,
			translocated: false
		})
		await expect(setup({ supported: false, translocated: true }).service.state()).resolves.toEqual({
			supported: false,
			enabled: false,
			lockBlocked: false,
			userEnabled: null,
			translocated: false
		})
	})

	it("answers a state macOS cannot list the domains for as on but not registered", async () => {
		const { service, fail, failure, warnings } = setup()

		await service.enable()
		fail.add("listDomains")
		Object.assign(failure, { domain: "NSFileProviderErrorDomain", code: -2001 })

		await expect(service.state()).resolves.toEqual({
			supported: true,
			enabled: true,
			lockBlocked: false,
			userEnabled: null,
			translocated: false
		})
		expect(warnings).toContain("file provider: domains not listed: NSFileProviderErrorDomain -2001")

		failure.code = -2002
		await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: null, translocated: true })
		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "translocated" } })

		Object.assign(failure, { domain: "FilenFileProvider", code: 5 })
		await expect(service.state()).rejects.toThrow("failed")
	})

	it("leaves a stored switch alone in a build without the extension", async () => {
		const { service, calls, state, files } = setup()

		await service.enable()
		calls.length = 0
		state.loads = 0
		state.supported = false

		await service.launch()
		await service.sessionChanged(blob(7n))
		await expect(service.state()).resolves.toMatchObject({ supported: false, enabled: false })
		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "unsupported" } })

		expect(calls).toEqual([])
		expect(state.loads).toBe(0)
		expect(files("7").data?.toString()).toBe(JSON.stringify({ version: 1, enabled: true }))
	})

	it("opens the user's directory in Finder", async () => {
		const { service, state } = setup()

		await service.enable()

		await expect(service.reveal()).resolves.toEqual({ ok: true, value: null })
		expect(state.opened).toEqual(["/Users/a/Library/CloudStorage/Filen-user@example.com"])
	})

	it("answers notFound while off, before macOS made the directory, and when Finder cannot open it", async () => {
		const { service, state } = setup()

		await expect(service.reveal()).resolves.toEqual({ ok: false, error: { code: "notFound" } })
		expect(state.loads).toBe(0)

		await service.enable()
		state.cloudStorage = ["iCloud Drive"]
		await expect(service.reveal()).resolves.toEqual({ ok: false, error: { code: "notFound" } })

		state.cloudStorage = ["Filen-user@example.com"]
		state.openFailure = "Failed to open path"
		await expect(service.reveal()).resolves.toEqual({ ok: false, error: { code: "notFound" } })
		expect(state.opened).toHaveLength(1)
	})

	it("opens the Filen directory on Windows, not Finder's, and answers notFound while it is not there", async () => {
		const { service, state } = setup({ windows: true })

		await service.enable()
		await expect(service.reveal()).resolves.toEqual({ ok: true, value: null })
		expect(state.opened).toEqual(["C:\\Users\\a\\Filen"])

		state.windowsRoot = null
		await expect(service.reveal()).resolves.toEqual({ ok: false, error: { code: "notFound" } })
		expect(state.opened).toHaveLength(1)
	})

	it("opens System Settings only where supported", async () => {
		const supported = setup()
		const unsupported = setup({ supported: false })

		await supported.service.openSettings()
		await unsupported.service.openSettings()

		expect(supported.state.settingsOpened).toBe(1)
		expect(unsupported.state.settingsOpened).toBe(0)
	})
})

describe("files not uploaded yet when the domain goes (macOS)", () => {
	const domain = domainIdentifier("7")
	const KEPT = "/Users/a/Library/CloudStorage/Filen-user@example.com (12-23-26 10:00)"

	it("tells where they are on a disable, a sign-out, a PIN and a launch with one", async () => {
		const ways: ((service: FileProviderService) => Promise<unknown>)[] = [
			service => service.disable(),
			service => service.signedOut("7"),
			service => service.pinChanged()
		]

		for (const switchOff of ways) {
			const { service, mac, kept } = setup()

			await service.enable()
			mac.kept = KEPT
			await switchOff(service)

			expect(kept).toEqual([KEPT])
		}

		const locked = setup({ pin: true })

		await locked.files("7").write(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
		locked.mac.kept = KEPT
		await locked.service.launch()

		expect(locked.kept).toEqual([KEPT])
	})

	it("tells where the previous account's are when another one's session arrives", async () => {
		const { service, mac, kept, calls } = setup()

		await service.enable()
		mac.kept = KEPT
		await service.sessionChanged(blob(8n, "other@example.com"))

		expect(calls).toContain(`remove ${domain}`)
		expect(kept).toEqual([KEPT])
	})

	it("tells where they are once a removal that failed goes at the next launch", async () => {
		const { service, mac, kept, fail, removeOwed } = setup()

		await service.enable()
		mac.kept = KEPT
		fail.add("removeDomain")
		await service.signedOut("7")
		expect(kept).toEqual([])

		fail.delete("removeDomain")
		await service.launch()

		expect(removeOwed.data).toBeNull()
		expect(kept).toEqual([KEPT])
	})

	it("tells nothing when the system names no path", async () => {
		for (const answer of [undefined, null]) {
			const { service, mac, kept } = setup()

			await service.enable()
			mac.kept = answer
			await expect(service.disable()).resolves.toMatchObject({ ok: true })

			expect(kept).toEqual([])
		}
	})

	it("asks before a disable while items are pending, and leaves everything as it is on Wait", async () => {
		const confirmOff = vi.fn(() => Promise.resolve(false))
		const { service, mac, calls, files } = setup({ confirmOff })

		await service.enable()
		mac.pending = 3

		await expect(service.disable()).resolves.toMatchObject({ ok: true, value: { enabled: true, userEnabled: true } })
		expect(confirmOff).toHaveBeenCalledExactlyOnceWith("turnOff", 3)
		expect(calls).toEqual([`add ${domain}`, `push ${domain}`, `pending ${domain}`])
		expect(files("7").data?.toString()).toBe(JSON.stringify({ version: 1, enabled: true }))

		confirmOff.mockResolvedValue(true)
		await expect(service.disable()).resolves.toMatchObject({ ok: true, value: { enabled: false } })
		expect(calls.slice(-2)).toEqual([`clear ${domain}`, `remove ${domain}`])
	})

	it("asks a sign-out and a PIN only while items are pending or may be", async () => {
		const confirmOff = vi.fn(() => Promise.resolve(false))
		const { service, mac, fail, failure } = setup({ confirmOff })

		await service.enable()
		await expect(service.confirmOff("signOut")).resolves.toBe(true)
		expect(confirmOff).not.toHaveBeenCalled()

		mac.pending = null
		await expect(service.confirmOff("signOut")).resolves.toBe(false)
		expect(confirmOff).toHaveBeenLastCalledWith("signOut", null)

		fail.add("pendingItems")
		await expect(service.confirmOff("setPin")).resolves.toBe(false)
		expect(confirmOff).toHaveBeenLastCalledWith("setPin", null)

		// The system asks to try again later: there may be some.
		failure.domain = "NSFileProviderErrorDomain"
		failure.code = -2012
		await expect(service.confirmOff("setPin")).resolves.toBe(false)
		expect(confirmOff).toHaveBeenCalledTimes(3)
	})

	it("asks as not known once macOS does not answer in time, for its domains or for what is pending", async () => {
		for (const method of ["listDomains", "pendingItems"] as const) {
			const confirmOff = vi.fn(() => Promise.resolve(true))
			const { service, blocked, calls } = setup({ confirmOff })

			await service.enable()
			blocked.set(method, new Promise(() => undefined))
			vi.useFakeTimers()

			try {
				const confirmed = service.confirmOff("signOut")

				await vi.advanceTimersByTimeAsync(PENDING_ITEMS_TIMEOUT_MS - 1)
				expect(confirmOff).not.toHaveBeenCalled()
				await vi.advanceTimersByTimeAsync(1)

				expect(confirmOff, method).toHaveBeenCalledExactlyOnceWith("signOut", null)
				await expect(confirmed).resolves.toBe(true)
				expect(vi.getTimerCount()).toBe(0)
				expect(calls).not.toContain(`remove ${domain}`)
			} finally {
				vi.useRealTimers()
			}
		}
	})

	it("never asks where macOS serves no domain, so nothing can wait in it", async () => {
		const actions = [
			(service: FileProviderService) => service.confirmOff("signOut"),
			(service: FileProviderService) => service.confirmOff("setPin"),
			async (service: FileProviderService) => (await service.disable()).ok
		]
		const answers = [
			["FilenFileProvider", 2],
			["NSFileProviderErrorDomain", -2001],
			["NSFileProviderErrorDomain", -2002],
			["NSFileProviderErrorDomain", -2011],
			["NSFileProviderErrorDomain", -2013],
			["NSFileProviderErrorDomain", -2014]
		] as const

		for (const act of actions) {
			for (const [errorDomain, code] of answers) {
				for (const method of ["listDomains", "pendingItems"] as const) {
					const confirmOff = vi.fn(() => Promise.resolve(false))
					const { service, fail, failure } = setup({ confirmOff })

					await service.enable()
					failure.domain = errorDomain
					failure.code = code
					fail.add(method)

					await expect(act(service)).resolves.toBe(true)
					expect(confirmOff, `${method} ${errorDomain} ${String(code)}`).not.toHaveBeenCalled()
				}
			}
		}
	})

	it("never asks for a domain that was not registered or is switched off in System Settings", async () => {
		const confirmOff = vi.fn(() => Promise.resolve(false))
		const refused = setup({ confirmOff })

		refused.mac.pending = null
		refused.fail.add("addDomain")
		await expect(refused.service.enable()).resolves.toMatchObject({ ok: false })
		await expect(refused.service.confirmOff("signOut")).resolves.toBe(true)
		await refused.service.disable()

		const disabled = setup({ confirmOff })

		disabled.mac.pending = null
		disabled.added.userEnabled = false
		disabled.state.online = false
		await disabled.service.enable()
		await expect(disabled.service.confirmOff("setPin")).resolves.toBe(true)
		await expect(disabled.service.disable()).resolves.toMatchObject({ ok: true, value: { enabled: false } })

		expect(confirmOff).not.toHaveBeenCalled()
	})

	it("asks offline with nothing listed, as macOS lists no new file", async () => {
		const confirmOff = vi.fn(() => Promise.resolve(false))
		const { service, mac, state } = setup({ confirmOff })

		await service.enable()
		state.online = false
		await expect(service.confirmOff("signOut")).resolves.toBe(false)
		expect(confirmOff).toHaveBeenLastCalledWith("signOut", null)

		mac.pending = 2
		await expect(service.confirmOff("signOut")).resolves.toBe(false)
		expect(confirmOff).toHaveBeenLastCalledWith("signOut", 2)
	})

	it("neither asks nor loads the addon for a user who has it off", async () => {
		const confirmOff = vi.fn(() => Promise.resolve(false))
		const { service, state } = setup({ confirmOff })

		await expect(service.confirmOff("signOut")).resolves.toBe(true)
		await expect(service.confirmOff("setPin")).resolves.toBe(true)
		expect(state.loads).toBe(0)
		expect(confirmOff).not.toHaveBeenCalled()
	})

	it("never asks a sign-out under way, which a revoked session starts, and lets it through while a disable asks", async () => {
		const answer = Promise.withResolvers<boolean>()
		const confirmOff = vi.fn(() => answer.promise)
		const { service, mac, kept } = setup({ confirmOff })

		await service.enable()
		mac.pending = 1
		mac.kept = KEPT

		const disabled = service.disable()

		await vi.waitFor(() => {
			expect(confirmOff).toHaveBeenCalledOnce()
		})
		await expect(service.state()).resolves.toMatchObject({ enabled: true })
		await service.signedOut("7")

		expect(kept).toEqual([KEPT])
		expect(confirmOff).toHaveBeenCalledOnce()

		answer.resolve(false)
		await expect(disabled).resolves.toMatchObject({ ok: true, value: { enabled: false } })
	})
})

describe("where macOS keeps the files", () => {
	it("holds some unless it is empty or was never made", async () => {
		const missing = Object.assign(new Error("no"), { code: "ENOENT" })
		const refused = Object.assign(new Error("no"), { code: "EPERM" })

		await expect(holdsKeptFiles("/kept", () => Promise.resolve(["a.txt"]))).resolves.toBe(true)
		await expect(holdsKeptFiles("/kept", () => Promise.resolve([]))).resolves.toBe(false)
		await expect(holdsKeptFiles("/kept", () => Promise.resolve([".DS_Store"]))).resolves.toBe(false)
		await expect(holdsKeptFiles("/kept", () => Promise.reject(missing))).resolves.toBe(false)
		await expect(holdsKeptFiles("/kept", () => Promise.reject(refused))).resolves.toBe(true)
	})

	it("is told below the home directory's ~", () => {
		expect(shortenHome("/Users/a/Library/CloudStorage/x", "/Users/a")).toBe("~/Library/CloudStorage/x")
		expect(shortenHome("/Users/ab/x", "/Users/a")).toBe("/Users/ab/x")
	})
})

describe("file provider service with the domain removed first (Windows)", () => {
	const domain = domainIdentifier("7")

	it("removes the domain before clearing the session on disable, sign-out and a PIN", async () => {
		for (const end of ["disable", "signedOut", "pinChanged"] as const) {
			const { service, calls, files, infos, state } = setup({ windows: true })

			await service.enable()
			calls.length = 0
			infos.length = 0

			if (end === "disable") {
				await expect(service.disable()).resolves.toMatchObject({ ok: true, value: { enabled: false } })
			} else if (end === "signedOut") {
				await service.signedOut("7")
			} else {
				state.pin = true
				await service.pinChanged()
			}

			expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
			expect(infos.slice(0, 2)).toEqual(["file provider: domain removed", "file provider: session cleared"])
			expect(files("7").data).toBeNull()
		}
	})

	it("tears down the vault user's root on a sign-out with no known user when this run registered nothing", async () => {
		const { service, calls, fail, files, state } = setup({ windows: true })

		await files("7").write(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
		fail.add("addDomain")
		await service.launch()
		fail.delete("addDomain")
		calls.length = 0
		state.session = { status: "absent" }
		await service.signedOut(null)

		expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
		expect(files("7").data).toBeNull()
	})

	it("reads an unreadable switch again", async () => {
		const file = memoryFile(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
		const read = file.read
		const store = createFileProviderStore(
			() => file,
			() => undefined,
			{ rereadUnreadable: true }
		)

		file.read = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))
		await expect(store.status("7")).resolves.toBe("unreadable")
		await expect(store.enabled("7")).resolves.toBe(false)
		file.read = read
		await expect(store.status("7")).resolves.toBe("on")
		await expect(store.enabled("7")).resolves.toBe(true)
	})

	it("starts a stopped helper over before enabling, disabling, a sign-out and a PIN", async () => {
		const { service, told, state, fail } = setup({ windows: true })

		fail.add("addDomain")
		await service.launch()
		expect(told.startOver).toBe(0)
		await service.enable()
		expect(told.startOver).toBe(1)
		fail.delete("addDomain")
		await service.enable()
		await service.disable()
		expect(told.startOver).toBe(3)
		await service.enable()
		await service.signedOut("7")
		expect(told.startOver).toBe(5)
		await service.enable()
		state.pin = true
		await service.pinChanged()
		expect(told.startOver).toBe(7)
	})

	describe("a removal that fails for another reason than changed files", () => {
		afterEach(() => {
			vi.useRealTimers()
		})

		const failures: { code: string; kind: CloudFilesErrorKind; answer: { code: string; message?: string } }[] = [
			{ code: "os", kind: "reply", answer: { code: "unknown", message: "FilenCloudFiles os" } },
			{ code: "timeout", kind: "local", answer: { code: "timeout" } },
			{ code: "helperUnavailable", kind: "local", answer: { code: "helperUnavailable" } },
			{ code: "shuttingDown", kind: "reply", answer: { code: "helperUnavailable" } }
		]

		it("keeps the domain and the session on a disable, goes off, shows it held and tries it again", async () => {
			for (const failure of failures) {
				vi.useFakeTimers()

				const { service, calls, fail, files, clearOwed, warnings, cloud, told, holds } = setup({ windows: true })

				await service.enable()
				calls.length = 0
				fail.add("removeDomain")
				cloud.code = failure.code
				cloud.kind = failure.kind

				await expect(service.disable()).resolves.toEqual({ ok: false, error: failure.answer })
				expect(calls).toEqual([`remove ${domain}`])
				expect(holds).toEqual([])
				expect(clearOwed.data).toBeNull()
				expect(files("7").data).toBeNull()
				expect(told.held).toBe(0)
				expect(warnings).toContain(
					`file provider: domain removal held (FilenCloudFiles ${failure.code}); the domain and the session stay`
				)
				await expect(service.state()).resolves.toMatchObject({ enabled: false, held: true })

				fail.delete("removeDomain")
				await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
				expect(calls).toEqual([`remove ${domain}`, `remove ${domain}`, `clear ${domain}`])
				await expect(service.state()).resolves.not.toHaveProperty("held")
				vi.useRealTimers()
			}
		})

		it("keeps the domain on a sign-out or an app lock but clears the session at once, tells the user and tries it again", async () => {
			for (const failure of failures) {
				for (const end of ["signedOut", "pinChanged"] as const) {
					vi.useFakeTimers()

					const { service, calls, fail, files, clearOwed, cloud, told, state, infos, holds } = setup({ windows: true })

					await service.enable()
					calls.length = 0
					fail.add("removeDomain")
					cloud.code = failure.code
					cloud.kind = failure.kind

					if (end === "signedOut") {
						await service.signedOut("7")
					} else {
						state.pin = true
						await service.pinChanged()
					}

					// Held, and its session gone at once: the root serves none of 7's files while 7 is signed out or locked.
					expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
					expect(holds).toEqual([domain])
					expect(infos).toContain("file provider: held root's session cleared")
					expect(clearOwed.data).toBeNull()
					expect(files("7").data).toBeNull()
					expect(told.held).toBe(1)

					fail.delete("removeDomain")
					await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
					expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`, `remove ${domain}`, `clear ${domain}`])
					vi.useRealTimers()
				}
			}
		})

		it("tries a disable's held root again once the user signs out, holding it, and clears the session when that fails too", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, cloud, infos, holds, told } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			cloud.code = "os"
			await service.disable()
			// A disable while signed in never holds the root.
			expect(holds).toEqual([])
			calls.length = 0
			await service.signedOut("7")

			expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
			expect(holds).toEqual([domain])
			expect(infos).toContain("file provider: held root's session cleared")
			expect(told.held).toBe(1)

			fail.delete("removeDomain")
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`, `remove ${domain}`, `clear ${domain}`])
			expect(holds).toEqual([domain, domain])
		})

		it("goes at once when a disable's held root can be removed by the time the user signs out", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, cloud, told } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			cloud.code = "timeout"
			cloud.kind = "local"
			await service.disable()
			fail.delete("removeDomain")
			calls.length = 0
			await service.signedOut("7")

			expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
			expect(told.held).toBe(0)
			await expect(service.state()).resolves.not.toHaveProperty("held")
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MAX_MS)
			expect(calls).toHaveLength(2)
		})

		it("clears a session that did not go before the held root is tried again", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, cloud } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			fail.add("clearAuth")
			cloud.code = "timeout"
			cloud.kind = "local"
			await service.signedOut("7")
			expect(calls.slice(-2)).toEqual([`remove ${domain}`, `clear ${domain}`])
			calls.length = 0

			// Not cleared yet: the root is not tried with the session still there.
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			expect(calls).toEqual([`clear ${domain}`])

			fail.delete("clearAuth")
			fail.delete("removeDomain")
			await vi.advanceTimersByTimeAsync(heldRetryDelay(1))
			expect(calls).toEqual([`clear ${domain}`, `clear ${domain}`, `remove ${domain}`, `clear ${domain}`])
		})

		it("waits longer after each try, never starts the helper over itself, and waits while the helper is missing", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, cloud, told } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			cloud.code = "helperUnavailable"
			cloud.kind = "local"
			await service.signedOut("7")

			const started = told.startOver

			calls.length = 0

			for (const tries of [0, 1, 2, 3, 4, 5]) {
				await vi.advanceTimersByTimeAsync(heldRetryDelay(tries) - 1)
				expect(calls).toHaveLength(tries)
				await vi.advanceTimersByTimeAsync(1)
				expect(calls).toHaveLength(tries + 1)
			}

			expect(heldRetryDelay(5)).toBe(HELD_SWITCH_OFF_RETRY_MAX_MS)
			expect(told.startOver).toBe(started)

			// Missing: nothing is asked of it until it is back.
			told.helperMissing = true
			calls.length = 0
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MAX_MS * 3)
			expect(calls).toEqual([])
			told.helperMissing = false
			fail.delete("removeDomain")
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MAX_MS)
			expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
		})

		it("drops a try that fired while the user turned it on again", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, cloud, removeOwed, files } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			cloud.code = "os"
			await service.disable()
			fail.delete("removeDomain")

			// The enable waits in its register when the held try fires, which queues behind it.
			let open = (): void => undefined
			const gate = new Promise<void>(resolve => {
				open = resolve
			})
			const read = removeOwed.read

			removeOwed.read = async () => {
				await gate

				return read()
			}
			calls.length = 0

			const enabled = service.enable()

			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			removeOwed.read = read
			open()
			await expect(enabled).resolves.toMatchObject({ ok: true, value: { enabled: true, userEnabled: true } })
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MAX_MS)

			expect(calls).toEqual([`add ${domain}`, `push ${domain}`])
			expect(files("7").data).not.toBeNull()
			await expect(service.state()).resolves.not.toHaveProperty("held")
		})

		it("answers the page's state while a held try waits on the helper", async () => {
			vi.useFakeTimers()

			const { service, fail, cloud, blocked, told } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			cloud.code = "os"
			await service.signedOut("7")
			await expect(service.state()).resolves.toMatchObject({ enabled: false, held: true })

			let finish = (): void => undefined

			blocked.set(
				"removeDomain",
				new Promise(resolve => {
					finish = resolve
				})
			)
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			await expect(service.state()).resolves.toMatchObject({ enabled: false, held: true })
			await expect(service.state()).resolves.not.toHaveProperty("rootHeld")
			// The helper holds the root since the last state read: told without waiting for the try.
			told.heldRoots = ["7"]
			await expect(service.state()).resolves.toMatchObject({ enabled: false, held: true, rootHeld: true })
			told.heldRoots = []

			fail.delete("removeDomain")
			finish()
			await vi.advanceTimersByTimeAsync(0)
			await expect(service.state()).resolves.not.toHaveProperty("held")
		})
	})

	it("writes the switch off before a sign-out's or an app lock's teardown, so one cut short leaves it off", async () => {
		for (const end of ["signedOut", "pinChanged"] as const) {
			const { service, calls, files, blocked, state } = setup({ windows: true })
			let finish = (): void => undefined

			await service.enable()
			calls.length = 0
			blocked.set(
				"removeDomain",
				new Promise(resolve => {
					finish = resolve
				})
			)

			let done: Promise<void>

			if (end === "signedOut") {
				done = service.signedOut("7")
			} else {
				state.pin = true
				done = service.pinChanged()
			}

			await vi.waitFor(() => {
				expect(calls).toEqual([`remove ${domain}`])
			})
			expect(files("7").data).toBeNull()
			finish()
			await done
			expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
		}
	})

	it("keeps the domain, the session and the switch when a disable would lose changed files, and refuses it", async () => {
		const { service, calls, fail, files, clearOwed, warnings, told } = setup({ windows: true })

		await service.enable()
		calls.length = 0
		fail.add("removeDomain")

		await expect(service.disable()).resolves.toEqual({ ok: false, error: { code: "unsyncedChanges" } })
		expect(calls).toEqual([`remove ${domain}`])
		expect(clearOwed.data).toBeNull()
		expect(files("7").data).not.toBeNull()
		await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
		expect(told.held).toBe(0)
		expect(warnings).toContain("file provider: domain removal held (FilenCloudFiles unsyncedChanges); the domain and the session stay")
	})

	describe("a sign-out or an app lock that would lose changed files", () => {
		afterEach(() => {
			vi.useRealTimers()
		})

		it("goes off without clearing the session, tells the user, and is tried again until the domain goes", async () => {
			for (const end of ["signedOut", "pinChanged"] as const) {
				vi.useFakeTimers()

				const { service, calls, fail, files, clearOwed, told, infos, state, holds } = setup({ windows: true })

				await service.enable()
				calls.length = 0
				fail.add("removeDomain")

				if (end === "signedOut") {
					await service.signedOut("7")
				} else {
					state.pin = true
					await service.pinChanged()
				}

				// Held in the helper, its session kept there for the changed files only it can still fetch.
				expect(calls).toEqual([`remove ${domain}`])
				expect(holds).toEqual([domain])
				expect(clearOwed.data).toBeNull()
				expect(files("7").data).toBeNull()
				expect(told.held).toBe(1)

				// Still offline: held again, and tried again later.
				await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
				expect(calls).toEqual([`remove ${domain}`, `remove ${domain}`])

				// Each try that fails doubles the wait.
				fail.delete("removeDomain")
				await vi.advanceTimersByTimeAsync(heldRetryDelay(1) - 1)
				expect(calls).toEqual([`remove ${domain}`, `remove ${domain}`])
				await vi.advanceTimersByTimeAsync(1)
				expect(calls).toEqual([`remove ${domain}`, `remove ${domain}`, `remove ${domain}`, `clear ${domain}`])
				expect(infos).toContain("file provider: held switch-off done")
				expect(told.held).toBe(1)

				await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS * 3)
				expect(calls).toHaveLength(4)
				vi.useRealTimers()
			}
		})

		it("is not tried again once the same user turns it on again", async () => {
			vi.useFakeTimers()

			const { service, calls, fail } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			await service.signedOut("7")
			fail.delete("removeDomain")
			await service.enable()
			calls.length = 0
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS * 2)

			expect(calls).toEqual([])
		})
	})

	it("owes a failed clear to the next registration, which pays it after adding the domain", async () => {
		const { service, calls, fail, clearOwed } = setup({ windows: true })

		await service.enable()
		fail.add("clearAuth")
		calls.length = 0
		await service.signedOut("7")

		expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
		expect(clearOwed.data).not.toBeNull()

		fail.delete("clearAuth")
		calls.length = 0
		await service.enable()

		expect(calls).toEqual([`add ${domain}`, `clear ${domain}`, `push ${domain}`])
		expect(clearOwed.data).toBeNull()
	})

	describe("another user's root held", () => {
		afterEach(() => {
			vi.useRealTimers()
		})

		it("refuses the next user's register as rootInUse and keeps trying the held removal", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, files, told, state } = setup({ windows: true })
			const other = domainIdentifier("8")

			await service.enable()
			fail.add("removeDomain")
			await service.signedOut("7")
			expect(told.held).toBe(1)

			// User 8, who had it on, signs in: 7's root is still there, which the helper would refuse 8's register for.
			await files("8").write(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
			state.session = { status: "present", blob: blob(8n) }
			calls.length = 0
			await service.sessionChanged(blob(8n))
			await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "rootInUse" } })
			expect(calls).toEqual([])
			expect(told.held).toBe(1)
			await expect(service.state()).resolves.toMatchObject({ held: true })

			// Tried again later: still held, then gone, after which 8, who has it on, registers.
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			expect(calls).toEqual([`remove ${domain}`])
			fail.delete("removeDomain")
			await vi.advanceTimersByTimeAsync(heldRetryDelay(1))
			expect(calls).toEqual([`remove ${domain}`, `remove ${domain}`, `clear ${domain}`, `add ${other}`, `push ${other}`])
			await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
			await expect(service.state()).resolves.not.toHaveProperty("held")
		})

		it("holds the previous account's root across an account change, then registers the new account's", async () => {
			for (const failure of [
				{ code: "unsyncedChanges", kind: "reply" },
				{ code: "os", kind: "reply" },
				{ code: "timeout", kind: "local" }
			] as const) {
				vi.useFakeTimers()

				const { service, calls, fail, files, told, state, cloud } = setup({ windows: true })
				const other = domainIdentifier("8")

				await service.enable()
				await files("8").write(Buffer.from(JSON.stringify({ version: 1, enabled: true })))
				fail.add("removeDomain")
				cloud.code = failure.code
				cloud.kind = failure.kind
				calls.length = 0

				// Another account signs in without a sign-out: 7's root cannot go yet, so 8's register is refused.
				state.session = { status: "present", blob: blob(8n) }
				await service.sessionChanged(blob(8n))

				// 7's session stays only for changed files it alone can still fetch; else it goes at once, as 8 uses the PC.
				const cleared = failure.code === "unsyncedChanges" ? [] : [`clear ${domain}`]

				expect(calls).toEqual([`remove ${domain}`, ...cleared])
				expect(told.held).toBe(1)
				expect(files("7").data).toBeNull()
				expect(files("8").data).not.toBeNull()
				await expect(service.state()).resolves.toMatchObject({ enabled: true, held: true, failure: "rootInUse" })

				// Tried again for 7, never with 8's session.
				await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
				expect(calls).toEqual([`remove ${domain}`, ...cleared, `remove ${domain}`])
				fail.delete("removeDomain")
				await vi.advanceTimersByTimeAsync(heldRetryDelay(1))
				expect(calls).toEqual([
					`remove ${domain}`,
					...cleared,
					`remove ${domain}`,
					`remove ${domain}`,
					`clear ${domain}`,
					`add ${other}`,
					`push ${other}`
				])
				await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true })
				await expect(service.state()).resolves.not.toHaveProperty("held")
				await expect(service.state()).resolves.not.toHaveProperty("failure")
				expect(told.held).toBe(1)
				vi.useRealTimers()
			}
		})

		it("tries a root the launch's sweep or a register could not unregister again later, with its session for changed files it can still fetch", async () => {
			vi.useFakeTimers()

			const { service, calls, told, state } = setup({ windows: true })

			state.session = { status: "absent" }
			told.unsettled = [{ userId: "9", error: new CloudFilesError("unsyncedChanges", "reply") }]
			await service.launch()
			await expect(service.state()).resolves.toMatchObject({ held: true })
			expect(calls).toEqual([])

			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			expect(calls).toEqual([`remove ${domainIdentifier("9")}`, `clear ${domainIdentifier("9")}`])
			told.unsettled = []
			await expect(service.state()).resolves.not.toHaveProperty("held")
			expect(told.held).toBe(0)

			// A register refused for it arms the retry too.
			told.unsettled = [{ userId: "9", error: new CloudFilesError("unsyncedChanges", "reply") }]
			state.session = { status: "present", blob: blob(7n) }
			await service.enable()
			await expect(service.state()).resolves.toMatchObject({ held: true })
		})

		it.each([
			["a timeout", new CloudFilesError("timeout", "local")],
			["a file open in another program", replyError("os", `preparing the root failed: a.txt${OPEN_IN_ANOTHER_PROGRAM}`)],
			["an io error", new CloudFilesError("io", "reply")]
		])("clears the session at once of a root the launch's sweep could not unregister for %s", async (_, error) => {
			vi.useFakeTimers()

			const { service, calls, told, state } = setup({ windows: true })

			state.session = { status: "absent" }
			told.unsettled = [{ userId: "9", error }]
			await service.launch()
			expect(calls).toEqual([`clear ${domainIdentifier("9")}`])
			await expect(service.state()).resolves.toMatchObject({ held: true })

			// Tried again without clearing it twice.
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
			expect(calls).toEqual([`clear ${domainIdentifier("9")}`, `remove ${domainIdentifier("9")}`, `clear ${domainIdentifier("9")}`])
		})
	})

	it("reports a root the helper holds as held, whatever this run remembers, and never on macOS", async () => {
		const { service, told } = setup({ windows: true })

		await expect(service.state()).resolves.not.toHaveProperty("held")
		told.heldRoots = ["7"]
		await expect(service.state()).resolves.toMatchObject({ enabled: false, held: true, rootHeld: true })
		told.heldRoots = []
		await expect(service.state()).resolves.not.toHaveProperty("rootHeld")
		// Another user's root: held, but not the vault user's to tell of.
		told.heldRoots = ["9"]
		await expect(service.state()).resolves.toMatchObject({ enabled: false, held: true })
		await expect(service.state()).resolves.not.toHaveProperty("rootHeld")
	})

	describe("removing a held root anyway", () => {
		afterEach(() => {
			vi.useRealTimers()
		})

		const abandoned: DesktopFileProviderAbandoned = {
			keptIn: "C:\\Users\\a\\Filen (not synced 2026-11-27)",
			kept: 2,
			incomplete: 1,
			manifest: "C:\\Users\\a\\Filen (not synced 2026-11-27)\\Incomplete files.txt",
			dropped: 3,
			pendingOperations: 2
		}

		it("answers what it kept of the signed-in user's root, goes off and stops the retries", async () => {
			vi.useFakeTimers()

			const { service, calls, fail, files, told } = setup({ windows: true })
			const asked: string[] = []

			await service.enable()
			fail.add("removeDomain")
			await service.pinChanged()
			told.heldRoots = ["7"]
			fail.delete("removeDomain")
			calls.length = 0
			told.abandon = userId => {
				asked.push(userId)
				told.heldRoots = []

				return Promise.resolve(abandoned)
			}

			await expect(service.abandon()).resolves.toEqual({ ok: true, value: abandoned })
			expect(asked).toEqual(["7"])
			expect(calls).toEqual([])
			expect(files("7").data).toBeNull()
			await expect(service.state()).resolves.not.toHaveProperty("held")
			await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS * 4)
			expect(calls).toEqual([])
		})

		it("is done though the switch cannot be written off after the root went", async () => {
			const { service, fail, files, told, warnings, state } = setup({ windows: true })

			await service.enable()
			fail.add("removeDomain")
			await service.pinChanged()
			// Switched on again while the helper still holds it (its sign-in did not lift the hold).
			state.pin = false
			await service.enable()
			told.heldRoots = ["7"]
			told.abandon = () => {
				told.heldRoots = []
				files("7").remove = () => Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))

				return Promise.resolve(abandoned)
			}

			await expect(service.abandon()).resolves.toEqual({ ok: true, value: abandoned })
			expect(warnings.some(message => message.startsWith("file provider: switch not written off after the held root went"))).toBe(
				true
			)
		})

		it("asks only for the signed-in user's root, and refuses without a session", async () => {
			const { service, fail, told, state } = setup({ windows: true })
			const asked: string[] = []

			await service.enable()
			fail.add("removeDomain")
			await service.signedOut("7")
			told.heldRoots = ["7"]
			told.abandon = userId => {
				asked.push(userId)

				return Promise.reject(new CloudFilesError("notHeld", "local"))
			}

			// Another account signed in: 7's root is not theirs to give up.
			state.session = { status: "present", blob: blob(8n) }
			await expect(service.abandon()).resolves.toEqual({ ok: false, error: { code: "notHeld" } })
			expect(asked).toEqual(["8"])

			state.session = { status: "absent" }
			await expect(service.abandon()).resolves.toEqual({ ok: false, error: { code: "noSession" } })
			expect(asked).toEqual(["8"])
		})

		it("keeps the root held and its retry armed when the helper refuses, telling why", async () => {
			vi.useFakeTimers()

			const refusals: [CloudFilesError, { code: string; message?: string }][] = [
				[new CloudFilesError("notHeld", "reply", "the root is not held; an unregister with hold holds it"), { code: "notHeld" }],
				[new CloudFilesError("notHeld", "local"), { code: "notHeld" }],
				[replyError("os", `preparing the root failed: a.txt${OPEN_IN_ANOTHER_PROGRAM}`), { code: "fileInUse" }],
				[new CloudFilesError("shuttingDown", "reply", "the helper is stopping"), { code: "helperUnavailable" }],
				[new CloudFilesError("helperOutdated", "local"), { code: "extensionMissing" }],
				[new CloudFilesError("changedWhileSaved", "local"), { code: "unknown", message: "FilenCloudFiles changedWhileSaved" }],
				[
					new CloudFilesError("os", "reply", "preparing the root failed: a.txt could not be saved"),
					{ code: "unknown", message: "FilenCloudFiles os" }
				]
			]

			for (const [refusal, answer] of refusals) {
				const { service, calls, fail, told } = setup({ windows: true })

				await service.enable()
				fail.add("removeDomain")
				await service.pinChanged()
				told.heldRoots = ["7"]
				told.abandon = () => Promise.reject(refusal)
				calls.length = 0

				await expect(service.abandon()).resolves.toEqual({ ok: false, error: answer })
				await expect(service.state()).resolves.toMatchObject({ held: true, rootHeld: true })
				fail.delete("removeDomain")
				await vi.advanceTimersByTimeAsync(HELD_SWITCH_OFF_RETRY_MS)
				expect(calls).toEqual([`remove ${domain}`, `clear ${domain}`])
			}
		})

		it("is refused on macOS without asking anything, and while the helper is missing", async () => {
			const mac = setup()

			await expect(mac.service.abandon()).resolves.toEqual({ ok: false, error: { code: "unsupported" } })
			expect(mac.state.loads).toBe(0)

			const { service, told } = setup({ windows: true })

			told.helperMissing = true
			await expect(service.abandon()).resolves.toEqual({ ok: false, error: { code: "extensionMissing" } })
			expect(told.abandoned).toBe(0)
		})
	})

	it("answers a helper that cannot list its roots as on but not registered", async () => {
		const { service, fail, cloud, warnings } = setup({ windows: true })

		await service.enable()
		fail.add("listDomains")
		cloud.code = "helperUnavailable"
		cloud.kind = "local"

		await expect(service.state()).resolves.toEqual({
			supported: true,
			enabled: true,
			lockBlocked: false,
			userEnabled: null,
			translocated: false,
			failure: "helperUnavailable"
		})
		expect(warnings).toContain("file provider: domains not listed: FilenCloudFiles helperUnavailable")
	})

	it("tells why the root is not served: the launch's register that failed, until a register goes", async () => {
		const { service, fail, cloud } = setup({ windows: true })

		await service.enable()
		await expect(service.state()).resolves.not.toHaveProperty("failure")
		fail.add("addDomain")
		cloud.code = "notNtfs"
		await service.launch()
		await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: true, failure: "notNtfs" })

		fail.delete("addDomain")
		await service.launch()
		await expect(service.state()).resolves.not.toHaveProperty("failure")

		// Off, nothing is told.
		fail.add("addDomain")
		await service.launch()
		await service.disable()
		await expect(service.state()).resolves.not.toHaveProperty("failure")
	})

	it("tells a missing helper even while off, and refuses enabling without starting it", async () => {
		const { service, told, calls, files } = setup({ windows: true })

		told.helperMissing = true
		await expect(service.state()).resolves.toMatchObject({ supported: true, enabled: false, failure: "extensionMissing" })
		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "extensionMissing" } })
		expect(calls).toEqual([])
		expect(files("7").data).toBeNull()
	})

	it("removes an owed domain before clearing its session", async () => {
		const { service, calls, removeOwed } = setup({ windows: true })

		await removeOwed.write(Buffer.from(JSON.stringify([domainIdentifier("7")])))
		await service.launch()
		expect(calls).toEqual([`remove ${domainIdentifier("7")}`, `clear ${domainIdentifier("7")}`])
		expect(removeOwed.data).toBeNull()
	})

	it("reports an elevated run once the helper refused it, refuses enabling for the run and keeps the switch on", async () => {
		const { service, fail, cloud, files, calls } = setup({ windows: true })

		expect(await service.state()).not.toHaveProperty("elevated")
		fail.add("addDomain")
		cloud.code = "elevated"
		cloud.kind = "fatal"

		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "elevated" } })
		expect(files("7").data).not.toBeNull()
		await expect(service.state()).resolves.toMatchObject({ enabled: true, userEnabled: null, elevated: true })

		calls.length = 0
		await expect(service.enable()).resolves.toEqual({ ok: false, error: { code: "elevated" } })
		expect(calls).toEqual([])
	})

	it("reports a root served without File Explorer's entries while it is registered, on Windows only", async () => {
		const { service, told } = setup({ windows: true })

		told.unbranded = true
		await expect(service.state()).resolves.not.toHaveProperty("unbranded")
		await expect(service.enable()).resolves.toMatchObject({ ok: true, value: { userEnabled: true, unbranded: true } })
		told.unbranded = false
		await expect(service.state()).resolves.not.toHaveProperty("unbranded")

		// macOS's service has no Windows dependency, so never the field.
		const mac = setup()

		await expect(mac.service.enable()).resolves.toMatchObject({ ok: true })
		await expect(mac.service.state()).resolves.toEqual({
			supported: true,
			enabled: true,
			lockBlocked: false,
			userEnabled: true,
			translocated: false
		})
	})

	it("reports an elevated run the launch's registration met", async () => {
		const { service, fail, cloud, files } = setup({ windows: true })

		await service.enable()
		fail.add("addDomain")
		cloud.code = "elevated"
		cloud.kind = "fatal"
		await service.launch()

		expect(files("7").data).not.toBeNull()
		await expect(service.state()).resolves.toMatchObject({ elevated: true })
	})

	it("reports a helper code without a meaning of its own as unknown, with its code for the log", async () => {
		const { service, fail, cloud } = setup({ windows: true })

		fail.add("addDomain")
		cloud.code = "dataDirNotEmpty"

		await expect(service.enable()).resolves.toEqual({
			ok: false,
			error: { code: "unknown", message: "FilenCloudFiles dataDirNotEmpty" }
		})
	})
})

describe("fileProviderErrorCode", () => {
	function nsError(domain: string, code: number): Error {
		return Object.assign(new Error("failed"), { domain, code })
	}

	it("maps the system's errors by domain and code", () => {
		expect(fileProviderErrorCode(nsError("NSFileProviderErrorDomain", -2002))).toBe("translocated")
		expect(fileProviderErrorCode(nsError("NSFileProviderErrorDomain", -2001))).toBe("extensionMissing")
		expect(fileProviderErrorCode(nsError("NSFileProviderErrorDomain", -2014))).toBe("extensionMissing")
		expect(fileProviderErrorCode(nsError("NSFileProviderErrorDomain", -1000))).toBe("unknown")
		expect(fileProviderErrorCode(nsError("FilenFileProvider", 4))).toBe("timeout")
		expect(fileProviderErrorCode(nsError("FilenFileProvider", 3))).toBe("unknown")
		expect(fileProviderErrorCode(nsError("NSCocoaErrorDomain", -2002))).toBe("unknown")
	})

	it("maps the Cloud Files helper's codes", () => {
		const cases: [string, "reply" | "fatal" | "local", string][] = [
			["notNtfs", "reply", "notNtfs"],
			["rootInvalid", "reply", "rootInvalid"],
			["rootNotEmpty", "reply", "rootNotEmpty"],
			["rootInUse", "reply", "rootInUse"],
			["rootOverlap", "reply", "rootOverlap"],
			["alreadyRegistered", "reply", "rootInUse"],
			["unsyncedChanges", "reply", "unsyncedChanges"],
			["payloadInvalid", "reply", "noSession"],
			["ownerMismatch", "reply", "noSession"],
			["sessionRejected", "reply", "signInFailed"],
			["credentialStore", "reply", "credentialStore"],
			["shuttingDown", "reply", "helperUnavailable"],
			["notRegistered", "reply", "helperUnavailable"],
			["invalidJson", "reply", "unknown"],
			["invalidMessage", "reply", "unknown"],
			["unknownMessage", "reply", "unknown"],
			["lineTooLong", "reply", "unknown"],
			["invalidUtf8", "reply", "unknown"],
			["dataDirInvalid", "reply", "unknown"],
			["dataDirNotEmpty", "reply", "unknown"],
			["io", "reply", "unknown"],
			["os", "reply", "unknown"],
			["internal", "reply", "unknown"],
			["somethingNew", "reply", "unknown"],
			["usage", "fatal", "extensionMissing"],
			["elevated", "fatal", "elevated"],
			["unsupported", "fatal", "unsupported"],
			["alreadyRunning", "fatal", "helperUnavailable"],
			["stateDirInvalid", "fatal", "helperUnavailable"],
			["notWindows", "fatal", "extensionMissing"],
			["runtimeFailed", "fatal", "helperUnavailable"],
			["timeout", "local", "timeout"],
			["helperUnavailable", "local", "helperUnavailable"],
			["protocolMismatch", "local", "extensionMissing"],
			["extensionMissing", "local", "extensionMissing"],
			["rootOverlap", "local", "rootOverlap"],
			["payloadTooLarge", "local", "unknown"],
			["invalidArgument", "local", "unknown"]
		]

		for (const [code, kind, mapped] of cases) {
			expect([code, kind, fileProviderErrorCode(new CloudFilesError(code, kind))]).toEqual([code, kind, mapped])
		}
	})

	it("maps the helper's refusal for a file open in another program, and no other os refusal, to fileInUse", () => {
		// filen-cloud-files' helper/unregister (Unguarded::message, and its tests' assert_held_open), verbatim.
		const helper =
			"preparing the root failed: d\\edited.txt is open in another program; nothing was unregistered, and it may be tried again once that program closed it"

		expect(fileProviderErrorCode(replyError("os", helper))).toBe("fileInUse")
		expect(
			fileProviderErrorCode(
				replyError("os", "preparing the root failed: d\\edited.txt was written to after it was saved; nothing was unregistered")
			)
		).toBe("unknown")
		// Only the helper's os refusal says it.
		expect(fileProviderErrorCode(replyError("io", helper))).toBe("unknown")
		expect(fileProviderErrorCode(new CloudFilesError("os", "local", helper))).toBe("unknown")
	})

	// Skipped, and so reported, where the filen-rs submodule is not checked out, as the golden lines' comparison is.
	it.skipIf(!existsSync(HELPER_UNREGISTER))("matches the words the helper in the filen-rs submodule writes", () => {
		// Rust's string continuations (a backslash ending the line) drop the line break and the next line's indent.
		const source = readFileSync(HELPER_UNREGISTER, "utf8").replace(/\\\n\s*/g, "")

		expect(source).toContain(`"{path}${OPEN_IN_ANOTHER_PROGRAM}"`)
	})

	it("tells a file open in another program apart by the helper's own words, which redaction may rewrite", () => {
		// A last component redact() takes for an Authorization value or a secret flag eats the " is" after it.
		for (const path of ["d\\Basic", "d\\Bearer", "d\\--token", "d\\notes--api-key"]) {
			const error = replyError(
				"os",
				`preparing the root failed: ${path} is open in another program; nothing was unregistered, and it may be tried again once that program closed it`
			)

			expect([path, error.message.includes(OPEN_IN_ANOTHER_PROGRAM)]).toEqual([path, false])
			expect([path, fileProviderErrorCode(error)]).toEqual([path, "fileInUse"])
		}
	})

	it("maps main's own refusals, and anything else to unknown", () => {
		expect(fileProviderErrorCode(Object.assign(new Error("app lock set"), { code: "app lock set" }))).toBe("appLocked")
		expect(fileProviderErrorCode(Object.assign(new Error("x"), { code: "EACCES" }))).toBe("unknown")
		expect(fileProviderErrorCode("thrown string")).toBe("unknown")
	})
})

describe("fileProviderDirectory", () => {
	it("finds the release build's directory first, then any Filen build's", () => {
		expect(fileProviderDirectory(["Filen Dev-a@b.c", "Filen-a@b.c"], "a@b.c")).toBe("Filen-a@b.c")
		expect(fileProviderDirectory(["iCloud Drive", "Filen Dev-a@b.c"], "a@b.c")).toBe("Filen Dev-a@b.c")
	})

	it("never takes another account's directory or another provider's", () => {
		expect(fileProviderDirectory(["Filen-other@b.c", "Dropbox-a@b.c"], "a@b.c")).toBeNull()
		expect(fileProviderDirectory([], "a@b.c")).toBeNull()
	})

	it("never takes the dated directory a removed domain's files were kept in", () => {
		const kept = "Filen-user@example.com (12-23-26 10:00)"

		expect(fileProviderDirectory([kept], "user@example.com")).toBeNull()
		expect(fileProviderDirectory([kept, "Filen-user@example.com"], "user@example.com")).toBe("Filen-user@example.com")
	})

	it("compares names in NFC", () => {
		expect(fileProviderDirectory(["Filen-jose\u0301@b.c"], "jos\u00e9@b.c")).toBe("Filen-jose\u0301@b.c")
	})
})

describe("runsTranslocated", () => {
	it("is true for a packaged app run from a translocated copy or a disk image", () => {
		const app = "/Contents/Resources/app.asar"

		expect(
			runsTranslocated({
				packaged: true,
				inApplications: false,
				appPath: `/private/var/folders/x/AppTranslocation/y/d/Filen.app${app}`
			})
		).toBe(true)
		expect(runsTranslocated({ packaged: true, inApplications: false, appPath: `/Volumes/Filen/Filen.app${app}` })).toBe(true)
	})

	it("is false in Applications, elsewhere on disk, and for development runs", () => {
		const app = "/Contents/Resources/app.asar"

		expect(runsTranslocated({ packaged: true, inApplications: true, appPath: `/Applications/Filen.app${app}` })).toBe(false)
		expect(runsTranslocated({ packaged: true, inApplications: false, appPath: `/Users/a/Desktop/Filen.app${app}` })).toBe(false)
		expect(runsTranslocated({ packaged: false, inApplications: false, appPath: "/Volumes/Code/filen-desktop" })).toBe(false)
	})
})

describe("file provider ipc", () => {
	function ipc() {
		const { ipc: main, handlers } = fakeIpc()

		return { main, handlers }
	}

	function event(url: string): IpcEvent {
		return { senderFrame: { url }, sender: { id: 1, send: () => undefined, isDestroyed: () => false } }
	}

	it("answers the app's own page only, with no arguments", async () => {
		const { main, handlers } = ipc()
		const { service } = setup()

		registerFileProviderIpc(main, service, url => url === "filen://app/")

		const state = handlers.get(fileProviderChannel("state"))

		expect(state).toBeDefined()
		await expect(Promise.resolve(state?.(event("filen://app/")))).resolves.toMatchObject({ supported: true })
		expect(() => state?.(event("https://example.com/"))).toThrow("untrusted sender")
		expect(() => state?.(event("filen://app/"), "extra")).toThrow("invalid file provider payload")
	})

	it("registers abandon with the same checks, refusing it while nothing is held and on macOS", async () => {
		const windows = setup({ windows: true })
		const mac = setup()

		for (const { service } of [windows, mac]) {
			const { main, handlers } = ipc()

			registerFileProviderIpc(main, service, url => url === "filen://app/")

			const abandon = handlers.get(fileProviderChannel("abandon"))

			expect(() => abandon?.(event("https://example.com/"))).toThrow("untrusted sender")
			expect(() => abandon?.(event("filen://app/"), "7")).toThrow("invalid file provider payload")

			const answer = await Promise.resolve(abandon?.(event("filen://app/")))

			expect(answer).toEqual(
				service === windows.service ? { ok: false, error: { code: "notHeld" } } : { ok: false, error: { code: "unsupported" } }
			)
		}

		expect(windows.told.abandoned).toBe(1)
	})

	it("registers reveal and openSettings with the same checks", async () => {
		const { main, handlers } = ipc()
		const { service, state } = setup()

		registerFileProviderIpc(main, service, url => url === "filen://app/")

		const reveal = handlers.get(fileProviderChannel("reveal"))
		const openSettings = handlers.get(fileProviderChannel("openSettings"))

		await expect(Promise.resolve(reveal?.(event("filen://app/")))).resolves.toEqual({ ok: false, error: { code: "notFound" } })
		await Promise.resolve(openSettings?.(event("filen://app/")))
		expect(state.settingsOpened).toBe(1)
		expect(() => openSettings?.(event("https://example.com/"))).toThrow("untrusted sender")
		expect(() => reveal?.(event("filen://app/"), "/etc")).toThrow("invalid file provider payload")
	})
})
