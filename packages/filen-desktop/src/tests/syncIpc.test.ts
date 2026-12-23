import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesktopSyncHostState, DesktopSyncPlanSummary, DesktopSyncSurvey } from "@filen/shared/desktop"
import { CHANNELS, syncChannel, type SyncCall } from "../shared/channels.ts"
import type { NativeOp, NativeOpArgs, NativePairRuntime, NativePlanSummary } from "../shared/nativeProtocol.ts"
import { createActivityLog } from "../main/sync/activity.ts"
import type { IpcEvent } from "../main/pages.ts"
import { fakeIpc } from "./ipcFakes.ts"
import { registerSyncIpc } from "../main/sync/ipc.ts"
import { createRootTokens, ROOT_TOKEN_TTL_MS } from "../main/sync/localRoot.ts"
import { PREPARE_TIMEOUT_MS } from "../main/native/rpc.ts"
import { createSyncService, OVERVIEW_PUSH_INTERVAL_MS, type SyncServiceDeps } from "../main/sync/service.ts"
import { loadSyncStore, type ShellPair } from "../main/sync/store.ts"
import { memoryStore, Refusal, shellPair as baseShellPair } from "./syncFakes.ts"

const ACCOUNT_ROOT = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b"
const REMOTE = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
const OTHER_REMOTE = "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
const APP = "filen://app/"
// Neither version nor variant nibble of RFC 4122, as the SDK accepts from other clients.
const NIL_VERSION = "8d3e1a2b-0000-0000-0000-000000000000"

const SUMMARY: DesktopSyncPlanSummary = {
	actions: 3,
	uploadBytes: 10,
	downloadBytes: 0,
	heldDeletions: 0,
	heldReason: null,
	conflicts: 0,
	unsyncable: 0,
	skippedSymlinks: 0,
	ignored: 0,
	refused: null
}

const SURVEY: DesktopSyncSurvey = {
	complete: true,
	remoteUnverified: false,
	directories: 1,
	files: 2,
	bytes: 3,
	outsideDirectories: 0,
	otherDeviceDirectories: 0,
	loops: 0,
	unreadable: 0,
	collisions: 0,
	invalidNames: 0,
	ignored: 0,
	ruleErrors: 0
}
const REQUEST = "5f0c1b1e-7a52-4c0e-9d53-0a4b8f6f2c11"

function shellPair(overrides: Partial<ShellPair> = {}): ShellPair {
	return baseShellPair({ pairId: "7", name: "Work", localRoot: "/Users/u/Work", remoteRoot: REMOTE, createdAt: 1, ...overrides })
}

function runtimeOf(id: string, halted: NativePairRuntime["halted"]): NativePairRuntime {
	return {
		id,
		localRoot: "/Users/u/Work",
		remoteRoot: REMOTE,
		mode: "twoWay",
		paused: false,
		syncing: false,
		progress: null,
		transfers: [],
		lastSyncedAt: null,
		retrying: false,
		retryId: 0,
		retryOutcome: null,
		problemsRevision: null,
		lastError: null,
		issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
		degraded: { local: null, remote: null },
		stage: null,
		halted,
		refused: null
	}
}

type Answers = { [K in NativeOp]?: ((args: NativeOpArgs<K>) => unknown) | undefined }

function setup(options: { pairs?: ShellPair[]; answers?: Answers; senderUrl?: string; driveRoot?: string; legacy?: unknown } = {}) {
	let clock = 1_000
	let added = 6
	let prepared = 0
	const onHeld = vi.fn()
	const onPairs = vi.fn()
	const openPath = vi.fn((_directory: string) => Promise.resolve(""))
	const retire = vi.fn(() => Promise.resolve())
	const store = memoryStore(options.pairs)
	let host: DesktopSyncHostState = { state: "running" }
	const answers: Answers = {
		preparePair: () => ({ preparationId: String(++prepared), survey: SURVEY }),
		cancelPrepare: () => null,
		releasePreparation: () => null,
		confirmPair: () => ({ pairId: String(++added) }),
		addPair: () => ({ pairId: String(++added) }),
		awaitConverged: () => true,
		setMigratedGuard: () => null,
		pause: () => null,
		resume: () => null,
		removePair: () => null,
		checkReplacement: () => null,
		setMode: () => null,
		requestPass: () => null,
		releasePlan: () => null,
		evaluatePlan: () => ({
			status: "ok",
			planId: "plan-1",
			summary: { ...SUMMARY, passToken: null } satisfies NativePlanSummary,
			check: null
		}),
		...options.answers
	}
	const call = vi.fn(async (op: NativeOp, args: unknown, _userId?: string, _timeoutMs?: number) => {
		const answer = answers[op] as ((args: unknown) => unknown) | undefined

		const value = answer === undefined ? new Refusal("unknown") : await answer(args)

		return value instanceof Refusal ? { ok: false, error: { code: value.code } } : { ok: true, value }
	})
	const supervisor = {
		call: call as unknown as SyncServiceDeps["supervisor"]["call"],
		subscribe: vi.fn(),
		ensure: vi.fn(),
		retry: vi.fn(),
		user: vi.fn((): Promise<{ userId: string } | null> => Promise.resolve({ userId: "1" })),
		state: () => host
	}
	const tokens = createRootTokens(() => clock)
	const service = createSyncService({
		supervisor,
		storeFor: () => Promise.resolve(store),
		tokens,
		dialogs: {
			showOpenDialog: () => Promise.reject(new Error("unused")),
			rootContext: () =>
				Promise.resolve({
					platform: process.platform,
					home: "/nonexistent-home",
					appData: [],
					temporary: [],
					oneDrive: [],
					fileProviderRoots: []
				}),
			mountPoints: () => Promise.resolve([])
		},
		shell: { openPath },
		legacySync: {
			pending: () => Promise.resolve(options.legacy),
			consume: () => Promise.resolve(),
			ignorer: () => Promise.resolve(null),
			retire
		},
		driveRoot: () => Promise.resolve(options.driveRoot ?? null),
		onHeld,
		onPairs,
		now: () => clock,
		log: { info: vi.fn(), warn: vi.fn() }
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

	registerSyncIpc(ipc, service, url => url?.startsWith(APP) === true)

	return {
		service,
		openPath,
		store,
		tokens,
		onHeld,
		onPairs,
		retire,
		call,
		supervisor,
		sent,
		advance: (ms: number) => {
			clock += ms
		},
		invoke: async (name: SyncCall, ...args: unknown[]) => {
			const handler = handlers.get(syncChannel(name))

			if (handler === undefined) {
				throw new Error(`no handler for ${name}`)
			}

			return handler(event, ...args)
		},
		// The host's state, as the supervisor and its listeners see it.
		hostState: (state: DesktopSyncHostState) => {
			host = state
			service.hostChanged(state)
		},
		invokeFrom: async (pageId: number, name: SyncCall, ...args: unknown[]) =>
			handlers.get(syncChannel(name))?.({ ...event, sender: { ...event.sender, id: pageId } }, ...args),
		subscribe: (on: unknown) => listeners.get(CHANNELS.syncSubscribe)?.(event, on),
		// The host reports these engine pairs, halted as given.
		halt: (pairIds: string[], halted: NativePairRuntime["halted"] = "remoteRootDeleted") =>
			service.nativeEvent({ t: "overview", pairs: pairIds.map(id => runtimeOf(id, halted)) }, "1"),
		ops: () => call.mock.calls.map(([op]) => op),
		argsOf: (op: NativeOp) => call.mock.calls.filter(([name]) => name === op).map(([, args]) => args)
	}
}

let directory: string

// A round started by a timer reads the disk, which fake timers do not wait for.
async function until(check: () => boolean): Promise<void> {
	for (let turn = 0; turn < 10_000 && !check(); turn++) {
		await new Promise(resolve => setImmediate(resolve))
	}
}

beforeEach(async () => {
	// Real, as stored pair roots are (macOS tmpdir is under the /var link).
	directory = await realpath(await mkdtemp(path.join(tmpdir(), "filen-sync-ipc-")))
})

afterEach(async () => {
	vi.useRealTimers()
	await rm(directory, { recursive: true, force: true })
})

function newPair(localRootId: string, overrides: Record<string, unknown> = {}) {
	return { localRootId, remoteRoot: REMOTE, mode: "twoWay", name: "Work", ...overrides }
}

describe("registerSyncIpc", () => {
	it("rejects unknown/expired/spent root ids; a check does not spend one, its start does", async () => {
		const { invoke, tokens, advance, ops } = setup()

		expect(await invoke("preparePair", REQUEST, newPair("0".repeat(32)))).toEqual({ ok: false, error: { code: "rootExpired" } })

		const expired = tokens.issue(directory)

		advance(ROOT_TOKEN_TTL_MS)
		expect(await invoke("preparePair", REQUEST, newPair(expired))).toEqual({ ok: false, error: { code: "rootExpired" } })
		expect(ops()).toEqual([])

		const id = tokens.issue(directory)

		expect(await invoke("preparePair", REQUEST, newPair(id))).toMatchObject({ ok: true })
		await invoke("releasePreparation", "1")
		expect(await invoke("preparePair", REQUEST, newPair(id))).toMatchObject({ ok: true })
		expect(await invoke("confirmPair", "2")).toMatchObject({ ok: true })
		expect(await invoke("preparePair", REQUEST, newPair(id))).toEqual({ ok: false, error: { code: "rootExpired" } })
	})

	it("never takes a path from the page", async () => {
		const { invoke, ops } = setup()

		await expect(invoke("preparePair", REQUEST, newPair(directory))).rejects.toThrow("invalid sync payload")
		await expect(invoke("preparePair", REQUEST, { ...newPair("0".repeat(32)), localRoot: directory })).rejects.toThrow(
			"invalid sync payload"
		)
		await expect(invoke("preparePair", "request", newPair("0".repeat(32)))).rejects.toThrow("invalid sync payload")
		await expect(invoke("confirmPair", "1", directory)).rejects.toThrow("invalid sync payload")
		await expect(invoke("reveal", "7", "root", directory)).rejects.toThrow("invalid sync payload")
		await expect(invoke("resolveConflict", "7", "a\0b", "keepBoth")).rejects.toThrow("invalid sync payload")
		expect(ops()).toEqual([])
	})

	it("accepts the account root", async () => {
		const { invoke, tokens, argsOf } = setup()

		expect(await invoke("preparePair", REQUEST, newPair(tokens.issue(directory), { remoteRoot: ACCOUNT_ROOT }))).toMatchObject({
			ok: true
		})
		expect(argsOf("preparePair")).toEqual([{ requestId: REQUEST, localRoot: directory, remoteRoot: ACCOUNT_ROOT, mode: "twoWay" }])
	})

	it("takes a cloud directory uuid the SDK accepts that is not RFC 4122, never a malformed one", async () => {
		const { invoke, tokens, argsOf, ops } = setup({ pairs: [shellPair({ pairId: "3", localRoot: "/nonexistent-filen-root" })] })

		expect(await invoke("preparePair", REQUEST, newPair(tokens.issue(directory), { remoteRoot: NIL_VERSION }))).toMatchObject({
			ok: true
		})
		expect(argsOf("preparePair")).toEqual([{ requestId: REQUEST, localRoot: directory, remoteRoot: NIL_VERSION, mode: "twoWay" }])
		// Past the payload check: refused for its missing local directory, not as malformed.
		expect(await invoke("replaceRemoteRoot", "3", NIL_VERSION)).toMatchObject({ ok: false })
		await expect(
			invoke("preparePair", REQUEST, newPair(tokens.issue(directory), { remoteRoot: "8d3e1a2b-0000-0000-0000" }))
		).rejects.toThrow("invalid sync payload")
		await expect(invoke("replaceRemoteRoot", "3", "8d3e1a2b-0000-0000-0000-00000000000g")).rejects.toThrow("invalid sync payload")
		expect(ops()).toEqual(["preparePair"])
	})

	it("re-checks the root when the pair is checked", async () => {
		const { invoke, tokens, store } = setup({ pairs: [shellPair({ localRoot: directory })] })

		expect(await invoke("preparePair", REQUEST, newPair(tokens.issue(path.join(directory, "missing"))))).toEqual({
			ok: false,
			error: { code: "rootRefused", message: "notDirectory" }
		})
		expect(await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))).toEqual({
			ok: false,
			error: { code: "rootRefused", message: "insidePair" }
		})
		expect(store.get().pairs).toHaveLength(1)
	})

	it("a check adds nothing; confirming it adds the pair as it was checked and starts it, without a dry run", async () => {
		const { invoke, tokens, store, ops, call, argsOf } = setup()

		expect(await invoke("preparePair", REQUEST, newPair(tokens.issue(directory), { name: "  Photos " }))).toEqual({
			ok: true,
			value: { preparationId: "1", survey: SURVEY }
		})
		expect(call).toHaveBeenCalledExactlyOnceWith(
			"preparePair",
			{ requestId: REQUEST, localRoot: directory, remoteRoot: REMOTE, mode: "twoWay" },
			"1",
			PREPARE_TIMEOUT_MS
		)
		expect(store.get().pairs).toEqual([])

		expect(await invoke("confirmPair", "1")).toEqual({ ok: true, value: { pairId: "7", started: true } })
		expect(argsOf("confirmPair")).toEqual([{ preparationId: "1" }])
		// Paused until it is recorded.
		expect(ops()).toEqual(["preparePair", "confirmPair", "pause", "releasePreparation", "resume"])
		expect(store.get().pairs).toEqual([
			expect.objectContaining({
				pairId: "7",
				name: "Photos",
				localRoot: directory,
				remoteRoot: REMOTE,
				paused: false,
				state: "active"
			})
		])
		expect(await invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "preparationExpired" } })
	})

	it("a confirmed pair that does not start stays listed, paused", async () => {
		const { invoke, tokens, store } = setup({ answers: { resume: undefined } })

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		expect(await invoke("confirmPair", "1")).toEqual({ ok: true, value: { pairId: "7", started: false } })
		expect(store.get().pairs).toEqual([expect.objectContaining({ pairId: "7", paused: true })])
	})

	it("a confirmed pair that cannot be paused is removed again", async () => {
		const { invoke, tokens, store, ops } = setup({ answers: { pause: undefined } })

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		expect(await invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "unknown" } })
		expect(ops()).toEqual(["preparePair", "confirmPair", "pause", "removePair", "releasePreparation"])
		expect(store.get().pairs).toEqual([])
	})

	it("a refused check or confirmation reaches the page as its code, and the check can be confirmed again", async () => {
		let refuse = true
		const { invoke, tokens, store } = setup({
			answers: { confirmPair: () => (refuse ? new Refusal("localRootMissing") : { pairId: "7" }) }
		})

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		expect(await invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "localRootMissing" } })
		expect(store.get().pairs).toEqual([])
		refuse = false
		expect(await invoke("confirmPair", "1")).toMatchObject({ ok: true })

		const refused = setup({ answers: { preparePair: () => new Refusal("remoteRootMissing") } })

		expect(await refused.invoke("preparePair", REQUEST, newPair(refused.tokens.issue(directory)))).toEqual({
			ok: false,
			error: { code: "remoteRootMissing" }
		})
		expect(await refused.invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "preparationExpired" } })
		expect(refused.ops()).toEqual(["preparePair"])
	})

	it("a check is its page's and its user's alone", async () => {
		const { invoke, invokeFrom, tokens, ops, supervisor } = setup()

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		expect(await invokeFrom(4, "confirmPair", "1")).toEqual({ ok: false, error: { code: "preparationExpired" } })
		expect(await invokeFrom(4, "preparationPage", "1", "loops", 0, 10)).toEqual({ ok: false, error: { code: "preparationExpired" } })
		await invokeFrom(4, "releasePreparation", "1")

		supervisor.user.mockResolvedValueOnce({ userId: "2" })
		expect(await invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "preparationExpired" } })
		expect(ops()).toEqual(["preparePair"])
	})

	it("a check longer than the chosen directory's id lives leaves the id usable", async () => {
		const { invoke, tokens, advance } = setup({
			answers: {
				preparePair: () => {
					advance(ROOT_TOKEN_TTL_MS * 2)

					return { preparationId: "1", survey: SURVEY }
				}
			}
		})
		const id = tokens.issue(directory)

		expect(await invoke("preparePair", REQUEST, newPair(id))).toMatchObject({ ok: true })
		advance(ROOT_TOKEN_TTL_MS * 2)
		await invoke("releasePreparation", "1")
		expect(await invoke("preparePair", REQUEST, newPair(id))).toMatchObject({ ok: true })
	})

	it("the host is kept while a checked pair waits, and one that stopped took it along", async () => {
		const { invoke, tokens, service, hostState, ops } = setup()
		const id = tokens.issue(directory)

		expect(service.preparing("1")).toBe(false)
		await invoke("preparePair", REQUEST, newPair(id))
		expect(service.preparing("1")).toBe(true)
		expect(service.preparing("2")).toBe(false)

		hostState({ state: "off" })
		expect(service.preparing("1")).toBe(false)
		expect(await invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "preparationExpired" } })
		// Nothing starts a host to release what is gone.
		await invoke("releasePreparation", "1")
		expect(ops()).toEqual(["preparePair"])
		expect(await invoke("preparePair", REQUEST, newPair(id))).toMatchObject({ ok: true })
	})

	it("a check that starts the host survives the start", async () => {
		const { invoke, tokens, hostState } = setup({
			answers: {
				preparePair: () => {
					hostState({ state: "starting" })
					hostState({ state: "running" })

					return { preparationId: "1", survey: SURVEY }
				}
			}
		})

		hostState({ state: "off" })
		expect(await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))).toMatchObject({ ok: true })
		expect(await invoke("confirmPair", "1")).toMatchObject({ ok: true })
	})

	it("progress reaches the page that asked; a check nobody waits for is canceled", async () => {
		let finish: (value: unknown) => void = () => undefined
		const { invoke, invokeFrom, tokens, service, sent, ops, argsOf, store } = setup({
			answers: {
				preparePair: () =>
					new Promise(resolve => {
						finish = resolve
					})
			}
		})
		const checking = invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))

		await vi.waitFor(() => {
			expect(ops()).toEqual(["preparePair"])
		})
		await service.nativeEvent({ t: "prepareProgress", requestId: REQUEST, entries: 5 }, "1")
		expect(sent).toEqual([[CHANNELS.syncPrepareProgress, { requestId: REQUEST, entries: 5 }]])

		await invokeFrom(4, "cancelPrepare", REQUEST)
		expect(ops()).toEqual(["preparePair"])
		await invoke("cancelPrepare", REQUEST)
		expect(argsOf("cancelPrepare")).toEqual([{ requestId: REQUEST }])

		// The host had not got the cancel, or finished before it did.
		await service.nativeEvent({ t: "prepareProgress", requestId: REQUEST, entries: 6 }, "1")
		expect(sent).toHaveLength(1)
		expect(argsOf("cancelPrepare")).toHaveLength(2)
		finish({ preparationId: "1", survey: SURVEY })
		expect(await checking).toEqual({ ok: false, error: { code: "canceled" } })
		expect(argsOf("releasePreparation")).toEqual([{ preparationId: "1" }])
		expect(service.preparing("1")).toBe(false)
		expect(store.get().pairs).toEqual([])
	})

	it("a page that goes cancels its check and releases its checked pair", async () => {
		let finish: (value: unknown) => void = () => undefined
		let hang = false
		const { invoke, tokens, service, ops, argsOf } = setup({
			answers: {
				preparePair: () =>
					hang
						? new Promise(resolve => {
								finish = resolve
							})
						: { preparationId: "1", survey: SURVEY }
			}
		})

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		hang = true

		const checking = invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))

		await vi.waitFor(() => {
			expect(ops()).toEqual(["preparePair", "preparePair"])
		})
		service.pageGone(4)
		expect(ops()).toHaveLength(2)
		service.pageGone(3)
		expect(argsOf("cancelPrepare")).toEqual([{ requestId: REQUEST }])
		expect(argsOf("releasePreparation")).toEqual([{ preparationId: "1" }])
		expect(service.preparing("1")).toBe(false)

		finish({ preparationId: "2", survey: SURVEY })
		expect(await checking).toEqual({ ok: false, error: { code: "canceled" } })
		expect(argsOf("releasePreparation")).toEqual([{ preparationId: "1" }, { preparationId: "2" }])
	})

	it("replaceRemoteRoot re-adds the pair paused on the new cloud directory with its directory, mode and name", async () => {
		const { invoke, ops, argsOf, store, supervisor, halt } = setup({
			pairs: [shellPair({ pairId: "3", localRoot: directory, mode: "localBackup", name: "Work" })]
		})

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({
			ok: true,
			value: { status: "added", pairId: "7" }
		})
		// The new cloud directory is checked first, and the old pair removed only once it passed.
		expect(ops()).toEqual(["checkReplacement", "removePair", "addPair", "pause"])
		expect(argsOf("checkReplacement")).toEqual([{ pairId: "3", remoteRoot: OTHER_REMOTE }])
		expect(argsOf("removePair")).toEqual([{ pairId: "3" }])
		expect(argsOf("addPair")).toEqual([{ localRoot: directory, remoteRoot: OTHER_REMOTE, mode: "localBackup" }])
		expect(store.get().pairs).toEqual([
			expect.objectContaining({
				pairId: "7",
				name: "Work",
				localRoot: directory,
				remoteRoot: OTHER_REMOTE,
				mode: "localBackup",
				paused: true
			})
		])
		expect(supervisor.ensure).toHaveBeenCalledWith("pair removed")
	})

	it("confirming checks the directory against the shell's rules again", async () => {
		const { invoke, tokens, store, ops } = setup()

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		await store.update(state => ({ ...state, pairs: [shellPair({ pairId: null, localRoot: directory, state: "waitingForRoot" })] }))
		expect(await invoke("confirmPair", "1")).toEqual({ ok: false, error: { code: "rootRefused", message: "insidePair" } })
		expect(ops()).toEqual(["preparePair"])
	})

	it("replaceRemoteRoot records the new pair before its directory is walked, held, and no round adds it too", async () => {
		const seen: ShellPair[][] = []
		const { invoke, service, store, ops, halt } = setup({
			pairs: [shellPair({ pairId: "3", localRoot: directory })],
			answers: {
				addPair: async () => {
					seen.push(store.get().pairs)
					await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")

					return { pairId: "7" }
				}
			}
		})

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: true, value: { status: "added", pairId: "7" } })
		expect(seen).toEqual([[expect.objectContaining({ pairId: null, remoteRoot: OTHER_REMOTE, state: "review", paused: true })]])
		expect(ops().filter(op => op === "addPair")).toHaveLength(1)
		expect(store.get().pairs).toEqual([expect.objectContaining({ pairId: "7", state: "active", review: null, paused: true })])
	})

	it("replaceRemoteRoot keeps the new pair's record when the host goes, and drops it when the engine refuses it", async () => {
		for (const [code, kept] of [
			["hostUnavailable", 1],
			["remoteRootMissing", 0]
		] as const) {
			const { invoke, store, halt } = setup({
				pairs: [shellPair({ pairId: "3", localRoot: directory })],
				answers: { addPair: () => new Refusal(code) }
			})

			await halt(["3"])
			expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({
				ok: true,
				value: { status: "removed", error: { code } }
			})
			expect(store.get().pairs).toHaveLength(kept)
		}
	})

	it("a pair removed while its replacement is added stays removed", async () => {
		const { invoke, store, argsOf, halt } = setup({
			pairs: [shellPair({ pairId: "3", localRoot: directory })],
			answers: {
				addPair: async () => {
					await invoke("removePair", `remote:${OTHER_REMOTE}`)

					return { pairId: "7" }
				}
			}
		})

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toMatchObject({ ok: true, value: { status: "removed" } })
		expect(argsOf("removePair")).toEqual([{ pairId: "3" }, { pairId: "7" }])
		expect(store.get().pairs).toEqual([])
	})

	it("a pair whose directory takes long to walk is canceled, then added beside the others, which go on", async () => {
		const other = path.join(directory, "other")
		const slowRoot = path.join(directory, "slow")

		await mkdir(other)
		await mkdir(slowRoot)

		let finish: (value: unknown) => void = () => undefined
		const { service, store, call, argsOf, invoke } = setup({
			pairs: [
				shellPair({ pairId: "1", localRoot: slowRoot, name: "Slow" }),
				shellPair({ pairId: "2", localRoot: other, remoteRoot: OTHER_REMOTE, name: "Other" })
			],
			answers: {
				addPair: args =>
					args.localRoot === other
						? { pairId: "9" }
						: call.mock.calls.filter(
									([op, given]) => op === "addPair" && (given as { localRoot: string }).localRoot === slowRoot
							  ).length === 1
							? new Refusal("timeout")
							: new Promise(resolve => {
									finish = resolve
								})
			}
		})

		// Resolves though the slow pair is still being walked.
		await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")
		await until(() => argsOf("addPair").length === 3)

		const slowCalls = call.mock.calls.filter(([op, args]) => op === "addPair" && (args as { localRoot: string }).localRoot === slowRoot)
		const requests = slowCalls.map(([, args]) => (args as { requestId: string }).requestId)

		expect(slowCalls.map(([, , , timeoutMs]) => timeoutMs)).toEqual([undefined, PREPARE_TIMEOUT_MS])
		expect(argsOf("cancelPrepare")).toEqual([{ requestId: requests[0] }])
		expect(store.get().pairs.find(pair => pair.name === "Other")).toMatchObject({ pairId: "9", paused: false, state: "active" })

		// Removing it stops the walk, and it does not come back.
		await invoke("removePair", `remote:${REMOTE}`)
		expect(argsOf("cancelPrepare").at(-1)).toEqual({ requestId: requests[1] })
		finish({ pairId: "8" })
		await until(() => argsOf("removePair").length === 1)
		expect(argsOf("removePair")).toEqual([{ pairId: "8" }])
		expect(store.get().pairs.map(pair => pair.name)).toEqual(["Other"])
		service.signedOut()
	})

	it("replaceRemoteRoot keeps the pair when its local directory is refused", async () => {
		const pair = shellPair({ pairId: "3", localRoot: path.join(directory, "missing") })
		const { invoke, ops, store, halt } = setup({ pairs: [pair] })

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({
			ok: false,
			error: { code: "rootRefused", message: "notDirectory" }
		})
		expect(ops()).toEqual([])
		expect(store.get().pairs).toEqual([pair])
	})

	it("replaceRemoteRoot keeps the pair when the new cloud directory is refused before the removal", async () => {
		const pair = shellPair({ pairId: "3", localRoot: directory })

		for (const code of ["remoteRootMissing", "remoteRootNested", "remoteRootContains", "remoteRootInUse", "timeout"] as const) {
			const { invoke, ops, store, halt } = setup({ pairs: [pair], answers: { checkReplacement: () => new Refusal(code) } })

			await halt(["3"])
			expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code } })
			expect(ops()).toEqual(["checkReplacement"])
			expect(store.get().pairs).toEqual([pair])
		}
	})

	it("replaceRemoteRoot says the old pair is gone when the engine refuses the new one after the removal", async () => {
		const { invoke, ops, store, halt } = setup({
			pairs: [shellPair({ pairId: "3", localRoot: directory })],
			answers: { pause: undefined }
		})

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({
			ok: true,
			value: { status: "removed", error: { code: "unknown" } }
		})
		expect(ops()).toEqual(["checkReplacement", "removePair", "addPair", "pause", "removePair"])
		expect(store.get().pairs).toEqual([])
	})

	it("replaceRemoteRoot keeps the pair when the engine refuses to remove it", async () => {
		const pair = shellPair({ pairId: "3", localRoot: directory })
		const { invoke, ops, store, halt } = setup({ pairs: [pair], answers: { removePair: undefined } })

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "unknown" } })
		expect(ops()).toEqual(["checkReplacement", "removePair"])
		expect(store.get().pairs).toEqual([pair])
	})

	it("replaceRemoteRoot offers a new cloud directory only to a pair halted on its deleted one", async () => {
		const pair = shellPair({ pairId: "3", localRoot: directory })
		const { invoke, ops, store, halt } = setup({ pairs: [pair] })

		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "pairNotFound" } })

		for (const halted of [null, "offline", "remoteStorageFull"] as const) {
			await halt(["3"], halted)
			expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "pairNotFound" } })
		}

		expect(ops()).toEqual([])
		expect(store.get().pairs).toEqual([pair])
	})

	it("replaceRemoteRoot refuses the cloud directory of a pair the engine does not hold yet", async () => {
		const pair = shellPair({ pairId: "3", localRoot: directory })
		const waiting = shellPair({
			pairId: null,
			localRoot: "/nonexistent-filen-root",
			remoteRoot: OTHER_REMOTE.toUpperCase(),
			state: "waitingForRoot"
		})
		const { invoke, ops, store, halt } = setup({ pairs: [pair, waiting] })

		await halt(["3"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "remoteRootInUse" } })
		expect(ops()).toEqual([])
		expect(store.get().pairs).toEqual([pair, waiting])
	})

	it("replaceRemoteRoot refuses an unknown pair and a malformed remote root", async () => {
		const { invoke, ops } = setup({ pairs: [shellPair({ pairId: "3", localRoot: directory })] })

		expect(await invoke("replaceRemoteRoot", "99", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "pairNotFound" } })
		await expect(invoke("replaceRemoteRoot", "3", "not-a-uuid")).rejects.toThrow("invalid sync payload")
		expect(ops()).toEqual([])
	})

	it("replaceRemoteRoot says the host is unavailable while it is down", async () => {
		const { invoke, ops, supervisor } = setup({ pairs: [shellPair({ pairId: "3", localRoot: directory })] })

		supervisor.user.mockResolvedValue(null)

		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "hostUnavailable" } })
		expect(ops()).toEqual([])
	})

	it("replaceRemoteRoot leaves a pair in review or preparing alone", async () => {
		const review = shellPair({ pairId: "3", localRoot: directory, state: "review" })
		const preparing = shellPair({ pairId: "4", localRoot: path.join(directory, "other"), state: "preparing" })
		const { invoke, ops, store } = setup({ pairs: [review, preparing] })

		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "pairNotFound" } })
		expect(await invoke("replaceRemoteRoot", "4", OTHER_REMOTE)).toEqual({ ok: false, error: { code: "pairNotFound" } })
		expect(ops()).toEqual([])
		expect(store.get().pairs).toEqual([review, preparing])
	})

	it("replaceRemoteRoot still refuses a directory another pair syncs", async () => {
		const pair = shellPair({ pairId: "3", localRoot: directory })
		const other = shellPair({ pairId: "4", localRoot: directory, remoteRoot: ACCOUNT_ROOT })
		const { invoke, ops, store, halt } = setup({ pairs: [pair, other] })

		await halt(["3", "4"])
		expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toEqual({
			ok: false,
			error: { code: "rootRefused", message: "insidePair" }
		})
		expect(ops()).toEqual([])
		expect(store.get().pairs).toEqual([pair, other])
	})

	it("setMode from backup requires backlog", async () => {
		const { invoke, ops, call, store } = setup({ pairs: [shellPair({ mode: "localBackup" })] })

		expect(await invoke("setMode", "7", "twoWay", null)).toEqual({ ok: false, error: { code: "modeConflict" } })
		expect(ops()).toEqual([])

		expect(await invoke("setMode", "7", "twoWay", "propagate")).toEqual({ ok: true, value: null })
		expect(call.mock.calls.map(([op, args]) => [op, args])).toEqual([
			["setMode", { pairId: "7", mode: "twoWay", backlog: "propagate" }],
			["requestPass", { pairId: "7" }]
		])
		expect(store.get().pairs[0]?.mode).toBe("twoWay")

		// Into a backup mode there is no backlog to decide.
		expect(await invoke("setMode", "7", "remoteBackup", "adoptDestination")).toEqual({ ok: true, value: null })
		expect(call.mock.calls.at(-2)?.[1]).toEqual({ pairId: "7", mode: "remoteBackup", backlog: null })
	})

	it("untrusted sender rejected", async () => {
		const { invoke, subscribe, supervisor, ops } = setup({ senderUrl: "https://example.com/" })

		await expect(invoke("overview")).rejects.toThrow("untrusted sender")
		await expect(invoke("removePair", "7")).rejects.toThrow("untrusted sender")
		subscribe(true)
		expect(supervisor.subscribe).not.toHaveBeenCalled()
		expect(ops()).toEqual([])
	})

	it("plans released on navigation", async () => {
		const { invoke, service, call } = setup({ pairs: [shellPair()] })

		await invoke("plan", "7")
		service.pageGone(4)
		expect(call).not.toHaveBeenCalledWith("releasePlan", expect.anything())

		service.pageGone(3)
		expect(call).toHaveBeenLastCalledWith("releasePlan", { planId: "plan-1" })
	})

	it("removes a pair the engine never held without asking it", async () => {
		const legacy = "11111111-2222-4333-8444-555555555555"
		const { invoke, store, ops, supervisor } = setup({
			pairs: [shellPair({ pairId: null, legacyUuid: legacy, state: "waitingForRoot" })]
		})

		expect(await invoke("pausePair", `legacy:${legacy}`)).toEqual({ ok: false, error: { code: "pairNotFound" } })
		expect(await invoke("removePair", `legacy:${legacy}`)).toEqual({ ok: true, value: null })
		expect(store.get().pairs).toEqual([])
		expect(ops()).toEqual([])
		expect(supervisor.ensure).toHaveBeenCalled()
	})

	it("a ready after a baseline reset re-adds the lost pairs paused through the guard", async () => {
		const { service, store, ops } = setup({ pairs: [shellPair({ localRoot: directory, name: "Mine" })] })

		await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")

		expect(ops()).toEqual(["addPair", "pause", "evaluatePlan", "releasePlan", "resume"])
		expect(store.get().pairs).toEqual([shellPair({ localRoot: directory, name: "Mine" })])
	})

	it("dismissing a refusal removes the pair; a notice the pair lacks does nothing", async () => {
		const legacy = "11111111-2222-4333-8444-555555555555"
		const { invoke, store } = setup({
			pairs: [shellPair(), shellPair({ pairId: null, legacyUuid: legacy, state: "unsupported", notices: ["refusedRemoteMissing"] })]
		})

		await invoke("dismissNotice", "7", "refusedRemoteMissing")
		await invoke("dismissNotice", `legacy:${legacy}`, "refusedRemoteMissing")

		expect(store.get().pairs).toEqual([shellPair()])
	})

	it("starts a migrated pair once its cloud directory is read, trying again in the background until then", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const legacy = "11111111-2222-4333-8444-555555555555"
		let read = false
		const { service, store, ops } = setup({
			pairs: [shellPair({ pairId: null, legacyUuid: legacy, localRoot: directory, state: "waitingForRoot" })],
			answers: { awaitConverged: () => read }
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(ops()).toEqual(["addPair", "pause", "awaitConverged"])
		expect(store.get().pairs[0]).toMatchObject({ pairId: "7", state: "preparing", paused: false })

		await vi.advanceTimersByTimeAsync(1000)
		expect(ops()).toEqual(["addPair", "pause", "awaitConverged", "awaitConverged"])

		read = true
		await vi.advanceTimersByTimeAsync(2000)
		expect(ops().slice(4)).toEqual(["awaitConverged", "evaluatePlan", "releasePlan", "setMigratedGuard", "resume"])
		expect(store.get().pairs[0]).toMatchObject({ pairId: "7", state: "active", paused: false })

		// Nothing waits any more.
		await vi.advanceTimersByTimeAsync(600_000)
		expect(ops()).toHaveLength(9)
	})

	it("starts migrated pairs one at a time, the next once the first one's first pass ended", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const second = `${directory}-b`

		await mkdir(second)

		try {
			const { service, store, argsOf } = setup({
				pairs: [
					shellPair({
						pairId: null,
						legacyUuid: "11111111-2222-4333-8444-555555555555",
						localRoot: directory,
						state: "waitingForRoot"
					}),
					shellPair({
						pairId: null,
						legacyUuid: "22222222-3333-4444-8555-666666666666",
						localRoot: second,
						remoteRoot: ACCOUNT_ROOT,
						state: "waitingForRoot"
					})
				]
			})

			await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
			expect(argsOf("resume")).toEqual([{ pairId: "7" }])
			expect(store.get().pairs.map(pair => pair.state)).toEqual(["active", "preparing"])

			await vi.advanceTimersByTimeAsync(600_000)
			expect(argsOf("resume")).toHaveLength(1)

			// Another pair's pass changes nothing.
			await service.nativeEvent({ t: "passEnded", pairId: "9" }, "1")
			await service.nativeEvent({ t: "passEnded", pairId: "7" }, "1")
			await vi.advanceTimersByTimeAsync(0)
			await until(() => argsOf("resume").length === 2)
			expect(argsOf("resume")).toEqual([{ pairId: "7" }, { pairId: "8" }])
		} finally {
			await rm(second, { recursive: true, force: true })
		}
	})

	it("starts the next pair when the first one's pass ends before its start returned", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const second = `${directory}-b`

		await mkdir(second)

		try {
			let service: ReturnType<typeof setup>["service"] | null = null
			const setupResult = setup({
				pairs: [
					shellPair({
						pairId: null,
						legacyUuid: "11111111-2222-4333-8444-555555555555",
						localRoot: directory,
						state: "waitingForRoot"
					}),
					shellPair({
						pairId: null,
						legacyUuid: "22222222-3333-4444-8555-666666666666",
						localRoot: second,
						remoteRoot: ACCOUNT_ROOT,
						state: "waitingForRoot"
					})
				],
				answers: {
					resume: ({ pairId }) => {
						// An empty pair: its whole pass is over before the start is recorded.
						void service?.nativeEvent({ t: "passEnded", pairId }, "1")

						return null
					}
				}
			})

			service = setupResult.service
			await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
			await vi.advanceTimersByTimeAsync(0)
			await until(() => setupResult.argsOf("resume").length === 2)
			expect(setupResult.argsOf("resume")).toEqual([{ pairId: "7" }, { pairId: "8" }])
			expect(setupResult.store.get().pairs.map(pair => pair.state)).toEqual(["active", "active"])
		} finally {
			await rm(second, { recursive: true, force: true })
		}
	})

	it("adds a pair whose directory appears later without a restart", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const late = path.join(directory, "drive")
		const { service, store } = setup({
			pairs: [
				shellPair({ pairId: null, legacyUuid: "11111111-2222-4333-8444-555555555555", localRoot: late, state: "waitingForRoot" })
			]
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(store.get().pairs[0]?.state).toBe("waitingForRoot")

		await mkdir(late)
		await vi.advanceTimersByTimeAsync(2000)
		await until(() => store.get().pairs[0]?.state === "active")
		expect(store.get().pairs[0]).toMatchObject({ pairId: "7", state: "active" })
	})

	it("holds a pair of the whole drive until the user starts it anyway, telling the tray", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const legacy = "11111111-2222-4333-8444-555555555555"
		const { service, store, invoke, ops, onHeld } = setup({
			pairs: [shellPair({ pairId: null, legacyUuid: legacy, localRoot: directory, state: "waitingForRoot" })],
			driveRoot: REMOTE
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		await vi.advanceTimersByTimeAsync(600_000)
		expect(ops()).toEqual([])
		expect(store.get().pairs[0]).toMatchObject({ state: "preparing", holds: ["driveRoot"] })
		expect(onHeld).toHaveBeenLastCalledWith(true)

		expect(await invoke("holdAction", `legacy:${legacy}`, "startAnyway")).toEqual({ ok: true, value: null })
		await vi.advanceTimersByTimeAsync(0)
		await until(() => ops().includes("resume"))
		expect(ops()).toContain("resume")
		expect(store.get().pairs[0]).toMatchObject({ state: "active", holds: [], wholeDriveConfirmed: true })
		expect(onHeld).toHaveBeenLastCalledWith(false)
	})

	it("tells the tray of a pair whose directory is missing once its round is over, once however often it is tried, until it is back", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const late = path.join(directory, "drive")
		const { service, store, onHeld } = setup({
			pairs: [
				shellPair({ pairId: null, legacyUuid: "11111111-2222-4333-8444-555555555555", localRoot: late, state: "waitingForRoot" })
			]
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(onHeld.mock.calls).toEqual([[true]])

		await vi.advanceTimersByTimeAsync(60_000)
		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(onHeld.mock.calls).toEqual([[true]])

		await mkdir(late)
		await vi.advanceTimersByTimeAsync(2000)
		await until(() => store.get().pairs[0]?.state === "active")
		await until(() => onHeld.mock.calls.length > 1)
		expect(onHeld.mock.calls).toEqual([[true], [false]])
	})

	it("tells the tray of a pair its first run left in review, until the user starts it", async () => {
		for (const pair of [
			shellPair({ pairId: null, legacyUuid: "11111111-2222-4333-8444-555555555555", localRoot: directory, state: "waitingForRoot" }),
			shellPair({ pairId: null, localRoot: directory })
		]) {
			const { service, store, invoke, onHeld } = setup({
				pairs: [pair],
				answers: {
					evaluatePlan: () => ({
						status: "ok",
						planId: "plan-1",
						summary: { ...SUMMARY, heldDeletions: 500, passToken: null } satisfies NativePlanSummary,
						check: null
					})
				}
			})

			await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")
			expect(store.get().pairs[0]).toMatchObject({ pairId: "7", state: "review" })
			expect(onHeld.mock.calls).toEqual([[true]])

			await invoke("startPair", "7")
			expect(onHeld.mock.calls).toEqual([[true], [false]])
		}
	})

	it("tells the tray of a pair whose cloud directory could not be planned, and clears it with the pair", async () => {
		const { service, invoke, onHeld } = setup({
			pairs: [shellPair({ localRoot: directory })],
			answers: { evaluatePlan: () => ({ status: "unconverged" }) }
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")
		expect(onHeld.mock.calls).toEqual([[true]])
		await invoke("removePair", "7")
		expect(onHeld.mock.calls).toEqual([[true], [false]])
	})

	it("never tells the tray of a pair that starts by itself, nor of one that is still being added", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const migrated = { pairId: null, legacyUuid: "11111111-2222-4333-8444-555555555555", localRoot: directory } as const
		const imported = {
			enabled: true,
			syncPairs: [
				{
					uuid: "11111111-2222-4333-8444-555555555555",
					name: "Work",
					localPath: directory,
					remoteParentUUID: REMOTE,
					mode: "twoWay",
					excludeDotFiles: false,
					paused: false
				}
			]
		}

		for (const options of [
			{ pairs: [shellPair({ ...migrated, state: "waitingForRoot" })] },
			{ pairs: [shellPair({ localRoot: directory })] },
			{ legacy: imported }
		]) {
			let answer: Refusal | null = new Refusal("unknown")
			const { service, store, onHeld } = setup({
				...options,
				answers: { userIgnore: () => "", setUserIgnore: () => null, addPair: () => answer ?? { pairId: "7" } }
			})

			await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")
			expect(store.get().pairs[0]?.pairId).toBe(null)
			answer = null
			await vi.advanceTimersByTimeAsync(2000)
			await until(() => store.get().pairs.some(pair => pair.state === "active" && pair.pairId === "7"))
			service.signedOut()
			expect(onHeld).not.toHaveBeenCalled()
		}
	})

	it("tells the tray nothing of a slow pair while it is added beside the rounds, then what became of it", async () => {
		let finish: (value: unknown) => void = () => undefined
		let adds = 0
		const { service, store, onHeld, argsOf } = setup({
			pairs: [shellPair({ localRoot: directory })],
			answers: {
				addPair: () =>
					++adds === 1
						? new Refusal("timeout")
						: new Promise(resolve => {
								finish = resolve
							}),
				evaluatePlan: () => ({ status: "unconverged" })
			}
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")
		await until(() => argsOf("addPair").length === 2)
		expect(store.get().pairs[0]).toMatchObject({ pairId: null, state: "review" })
		expect(onHeld).not.toHaveBeenCalled()

		finish({ pairId: "8" })
		await vi.waitFor(() => {
			expect(onHeld.mock.calls).toEqual([[true]])
		})
		expect(store.get().pairs[0]).toMatchObject({ pairId: "8", state: "review" })
		service.signedOut()
	})

	it("tells the tray nothing of a replacement while its directory is walked, and adds one that failed in the next round", async () => {
		// With and without a round beside it.
		for (const ready of [true, false]) {
			let adds = 0
			const { invoke, service, store, onHeld, halt } = setup({
				pairs: [shellPair({ pairId: "3", localRoot: directory })],
				answers: {
					addPair: async () => {
						if (++adds > 1) {
							return { pairId: "9" }
						}

						if (ready) {
							await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
						}

						return new Refusal("timeout")
					}
				}
			})

			await halt(["3"])
			expect(await invoke("replaceRemoteRoot", "3", OTHER_REMOTE)).toMatchObject({ ok: true, value: { status: "removed" } })
			await vi.waitFor(() => {
				expect(store.get().pairs).toEqual([expect.objectContaining({ pairId: "9", state: "active", paused: true })])
			})
			expect(onHeld).not.toHaveBeenCalled()
			service.signedOut()
		}
	})

	it("a sign-out clears the tray, and late work of the signed-out user never sets it again", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		let added: (value: unknown) => void = () => undefined
		const pair = shellPair({ pairId: null, legacyUuid: "11111111-2222-4333-8444-555555555555", localRoot: directory })
		const held = setup({ pairs: [{ ...pair, state: "waitingForRoot" }], driveRoot: REMOTE })

		await held.service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(held.onHeld.mock.calls).toEqual([[true]])
		expect(held.onPairs).toHaveBeenLastCalledWith("stopped")
		held.service.signedOut()
		expect(held.onHeld.mock.calls).toEqual([[true], [false]])
		expect(held.onPairs).toHaveBeenLastCalledWith(null)

		const late = setup({
			pairs: [
				{ ...pair, state: "waitingForRoot" },
				shellPair({ pairId: "3", holds: ["ruleFileUnwritable"], remoteRoot: ACCOUNT_ROOT })
			],
			answers: {
				addPair: () =>
					new Promise(resolve => {
						added = resolve
					})
			}
		})
		const known = { id: "3", localRoot: "/Users/u/Work", remoteRoot: ACCOUNT_ROOT, mode: "twoWay", paused: false } as const
		const ready = late.service.nativeEvent({ t: "ready", pairs: [{ ...known, firstPassCompleted: true }], reset: false }, "1")

		await until(() => late.argsOf("addPair").length === 1)
		expect(late.onHeld).toHaveBeenLastCalledWith(true)

		// Queued behind the first one's round.
		const queued = late.service.nativeEvent({ t: "ready", pairs: [{ ...known, firstPassCompleted: true }], reset: false }, "1")

		late.service.signedOut()
		late.onHeld.mockClear()
		late.onPairs.mockClear()
		late.supervisor.user.mockResolvedValue(null)
		added(new Refusal("hostUnavailable"))
		await ready
		await queued
		expect(late.onHeld).not.toHaveBeenCalled()
		expect(late.onPairs).not.toHaveBeenCalled()

		// Sent by the host before it was told to stop, delivered after the sign-out, the next user signed in or not.
		for (const user of [null, { userId: "2" }]) {
			late.supervisor.user.mockResolvedValue(user)
			await late.service.nativeEvent({ t: "ready", pairs: [{ ...known, firstPassCompleted: true }], reset: false }, "1")
			expect(late.onHeld).not.toHaveBeenCalled()
			expect(late.onPairs).not.toHaveBeenCalled()
		}
	})

	it("tells the tray whether there are pairs and any runs, as they are added, paused, resumed and removed", async () => {
		const { service, invoke, tokens, onPairs } = setup()

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(onPairs.mock.calls).toEqual([["none"]])

		await invoke("preparePair", REQUEST, newPair(tokens.issue(directory)))
		await invoke("confirmPair", "1")
		expect(onPairs).toHaveBeenLastCalledWith("running")
		await invoke("pausePair", "7")
		expect(onPairs).toHaveBeenLastCalledWith("stopped")
		await invoke("resumePair", "7")
		expect(onPairs).toHaveBeenLastCalledWith("running")
		await invoke("removePair", "7")
		expect(onPairs).toHaveBeenLastCalledWith("none")
	})

	it("tells the tray that no pair runs while the engine could not be given the only one again", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		let answer: Refusal | null = new Refusal("unknown")
		const { service, store, onPairs } = setup({
			pairs: [shellPair({ localRoot: directory })],
			answers: { addPair: () => answer ?? { pairId: "7" } }
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: true }, "1")
		expect(store.get().pairs[0]).toMatchObject({ pairId: null, state: "active", paused: false })
		expect(onPairs).toHaveBeenLastCalledWith("stopped")

		answer = null
		await vi.advanceTimersByTimeAsync(2000)
		await until(() => store.get().pairs[0]?.state === "active" && store.get().pairs[0]?.pairId === "7")
		expect(onPairs).toHaveBeenLastCalledWith("running")
		service.signedOut()
	})

	it("reads the pairs of a host that failed before it was ready, the ones still to be imported included", async () => {
		const syncPairs = [
			{ uuid: "11111111-2222-4333-8444-555555555555", name: "Work", localPath: directory, remoteParentUUID: REMOTE, mode: "twoWay" }
		]

		const cases: [Parameters<typeof setup>[0], string][] = [
			[{}, "none"],
			[{ pairs: [shellPair()] }, "running"],
			[{ legacy: { enabled: true, syncPairs } }, "stopped"],
			[{ legacy: { enabled: true, syncPairs: [] } }, "none"]
		]

		for (const [options, told] of cases) {
			const { hostState, onPairs } = setup(options)

			hostState({ state: "failed", reason: "addonMissing" })
			await vi.waitFor(() => {
				expect(onPairs.mock.calls).toEqual([[told]])
			})
		}
	})

	it("does not start a pair of the whole drive another pair now overlaps, telling why instead", async () => {
		const legacy = "11111111-2222-4333-8444-555555555555"
		const { service, store, invoke, ops } = setup({
			pairs: [shellPair({ pairId: null, legacyUuid: legacy, localRoot: directory, state: "preparing", holds: ["driveRoot"] })],
			driveRoot: REMOTE
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		// Added after the hold was shown, before the user answers it.
		await store.update(state => ({
			...state,
			pairs: [...state.pairs, shellPair({ pairId: "8", remoteRoot: ACCOUNT_ROOT, paused: true })]
		}))

		expect(await invoke("holdAction", `legacy:${legacy}`, "startAnyway")).toEqual({ ok: true, value: null })
		expect(store.get().pairs[0]).toMatchObject({
			state: "unsupported",
			holds: [],
			notices: ["refusedWholeDrive"],
			wholeDriveConfirmed: false
		})
		expect(ops()).not.toContain("addPair")
	})

	it("starts a migrated pair from its review on the guard it would have started on", async () => {
		const { invoke, ops, store } = setup({
			pairs: [
				shellPair({ paused: true, state: "review", review: { reason: "migrated", findings: ["heldDeletions"], summary: null } }),
				shellPair({ pairId: "8", remoteRoot: ACCOUNT_ROOT, paused: true })
			]
		})

		await invoke("startPair", "7")
		await invoke("resumePair", "8")

		expect(ops()).toEqual(["setMigratedGuard", "resume", "resume"])
		expect(store.get().pairs[0]).toMatchObject({ state: "active", paused: false, review: null })
	})

	it("leaves a preparing migrated pair to its round: no engine resume and no sync now from the page", async () => {
		const { invoke, ops, store, supervisor } = setup({
			pairs: [
				shellPair({ paused: true, state: "preparing", legacyRules: ["*.tmp"] }),
				shellPair({ pairId: "8", remoteRoot: ACCOUNT_ROOT, paused: true, state: "preparing", legacyRules: ["*.tmp"] })
			]
		})

		expect(await invoke("startPair", "7")).toEqual({ ok: true, value: null })
		expect(await invoke("resumePair", "8")).toEqual({ ok: true, value: null })
		expect(await invoke("syncNow", "7")).toMatchObject({ ok: false, error: { code: "pairNotFound" } })

		expect(ops()).toEqual([])
		expect(store.get().pairs.map(pair => [pair.state, pair.paused, pair.legacyRules])).toEqual([
			["preparing", false, ["*.tmp"]],
			["preparing", false, ["*.tmp"]]
		])
		expect(supervisor.ensure).toHaveBeenCalledWith("pair resumed")
	})

	it("adopts a pair store that failed its startup read once it reads, or sets it aside, before the first update", async () => {
		const stored = { version: 1, pairs: [shellPair()], legacyApplied: true, importNote: null }
		const eio = () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))
		let failures = 1
		let data: Buffer | null = Buffer.from(JSON.stringify(stored))
		const setAside = vi.fn(() => Promise.resolve())
		const file = {
			read: () => (failures-- > 0 ? eio() : Promise.resolve(data)),
			write: (next: Buffer) => {
				data = next

				return Promise.resolve()
			},
			remove: () => Promise.resolve(),
			setAside
		}
		const store = await loadSyncStore(file, vi.fn())

		expect(store.hasPairs()).toBe(false)
		await store.update(state => ({ ...state, pairs: state.pairs.map(pair => ({ ...pair, name: "Renamed" })) }))
		expect(store.get()).toMatchObject({ legacyApplied: true, pairs: [{ pairId: "7", name: "Renamed" }] })
		expect(setAside).not.toHaveBeenCalled()

		failures = Infinity

		const unreadable = await loadSyncStore(file, vi.fn())

		await unreadable.update(state => ({ ...state, legacyApplied: true }))
		await unreadable.update(state => state)
		expect(setAside).toHaveBeenCalledOnce()
		expect(unreadable.get()).toMatchObject({ pairs: [], legacyApplied: true })
	})

	it("keeps the previous app's sync state aside once its pairs are imported, trying again on the next start", async () => {
		const fresh = setup()

		await fresh.service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(fresh.retire).not.toHaveBeenCalled()

		const imported = setup()

		await imported.store.update(state => ({ ...state, legacyApplied: true }))
		imported.retire.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }))
		await imported.service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		await imported.service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		expect(imported.retire).toHaveBeenCalledTimes(2)
	})

	it("dismisses an info notice and the import note for good", async () => {
		const { invoke, store } = setup({ pairs: [shellPair({ info: ["localTrashNowOn"] })] })

		await store.update(state => ({ ...state, importNote: { dropped: 1, merged: 2 } }))
		expect(await invoke("overview")).toMatchObject({ importNote: { dropped: 1, merged: 2 }, pairs: [{ info: ["localTrashNowOn"] }] })

		await invoke("dismissInfo", "7", "localTrashNowOn")
		await invoke("dismissImportNote")
		expect(store.get()).toMatchObject({ importNote: null, pairs: [{ info: [] }] })
	})

	it("lists a pair's problems without the verbatim prefix of Windows paths", async () => {
		const { invoke, argsOf } = setup({
			pairs: [shellPair()],
			answers: {
				problems: () => ({
					total: 1,
					more: false,
					revision: "2",
					entries: [
						{
							key: "k",
							relPath: "\\\\?\\C:\\link",
							cause: "linkUnusable",
							detail: "loops back onto \\\\?\\C:\\Users",
							retryPending: false
						}
					]
				})
			}
		})

		expect(await invoke("problems", "7", 0, 50)).toEqual({
			ok: true,
			value: {
				total: 1,
				more: false,
				revision: "2",
				entries: [
					{ key: "k", relPath: "C:\\link", cause: "linkUnusable", detail: "loops back onto C:\\Users", retryPending: false }
				]
			}
		})
		expect(argsOf("problems")).toEqual([{ pairId: "7", offset: 0, limit: 50 }])

		// The engine's whole page in one read, for Copy; past that the page asks for more than there can be.
		await invoke("problems", "7", 0, 1000)
		expect(argsOf("problems").at(-1)).toEqual({ pairId: "7", offset: 0, limit: 1000 })
		await expect(invoke("problems", "7", 0, 1001)).rejects.toThrow("invalid sync payload")
	})

	it("retries every failed path of a pair, and lists its unsyncable paths and skipped symlinks from the last pass", async () => {
		const { invoke, argsOf } = setup({
			pairs: [shellPair()],
			answers: {
				retryAll: () => null,
				unsyncablePaths: () => null,
				skippedSymlinks: () => ({ total: 1, entries: [{ relPath: "link", target: "real" }] })
			}
		})

		expect(await invoke("retryAll", "7")).toEqual({ ok: true, value: null })
		expect(await invoke("unsyncablePaths", "7", 0, 50)).toEqual({ ok: true, value: null })
		expect(argsOf("unsyncablePaths")).toEqual([{ pairId: "7", offset: 0, limit: 50 }])
		expect(await invoke("skippedSymlinks", "7", 50, 50)).toEqual({
			ok: true,
			value: { total: 1, entries: [{ relPath: "link", target: "real" }] }
		})
		expect(argsOf("skippedSymlinks")).toEqual([{ pairId: "7", offset: 50, limit: 50 }])
	})

	it("resolves the conflicts listed up front in batches, never retrying a failed path or taking a later one", async () => {
		const listed = Array.from({ length: 40 }, (_, index) => ({
			relPath: `p${String(index).padStart(2, "0")}`,
			local: null,
			remote: null
		}))
		const pages = [{ total: 40, entries: listed.slice(0, 30) }]
		const { invoke, argsOf } = setup({
			pairs: [shellPair()],
			answers: {
				conflicts: () => pages.shift() ?? { total: 0, entries: [] },
				resolveConflicts: (args: unknown) => {
					const { relPaths } = args as { relPaths: string[] }

					return { resolved: relPaths.length - (relPaths.includes("p03") ? 1 : 0), failed: relPaths.includes("p03") ? 1 : 0 }
				}
			}
		})

		expect(await invoke("resolveConflicts", "7", "keepBoth", 30)).toEqual({ ok: true, value: { resolved: 29, failed: 1 } })
		expect(argsOf("conflicts")).toEqual([{ pairId: "7", offset: 0, limit: 30 }])
		expect(argsOf("resolveConflicts")).toEqual([
			{ pairId: "7", resolution: "keepBoth", relPaths: listed.slice(0, 25).map(entry => entry.relPath) },
			{ pairId: "7", resolution: "keepBoth", relPaths: listed.slice(25, 30).map(entry => entry.relPath) }
		])

		// A list shifted between pages yields each path once; an empty page ends it short of the count.
		pages.push({ total: 3, entries: listed.slice(0, 2) }, { total: 3, entries: listed.slice(1, 3) }, { total: 3, entries: [] })
		expect(await invoke("resolveConflicts", "7", "keepLocal", 10)).toEqual({ ok: true, value: { resolved: 3, failed: 0 } })
		expect(argsOf("conflicts").slice(1)).toEqual([
			{ pairId: "7", offset: 0, limit: 10 },
			{ pairId: "7", offset: 2, limit: 8 },
			{ pairId: "7", offset: 4, limit: 7 }
		])
		expect(argsOf("resolveConflicts")[2]).toEqual({ pairId: "7", resolution: "keepLocal", relPaths: ["p00", "p01", "p02"] })

		expect(await invoke("resolveConflicts", "7", "keepLocal", 3)).toEqual({ ok: true, value: { resolved: 0, failed: 0 } })
		expect(argsOf("resolveConflicts")).toHaveLength(3)
		await expect(invoke("resolveConflicts", "7", "keepEither", 3)).rejects.toThrow("invalid sync payload")
	})

	it("keeps waiting for a slow cloud listing, at most five minutes apart, never giving up", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const legacy = "11111111-2222-4333-8444-555555555555"
		const { service, store, ops } = setup({
			pairs: [shellPair({ pairId: null, legacyUuid: legacy, localRoot: directory, state: "waitingForRoot" })],
			answers: { awaitConverged: () => false }
		})
		const reads = () => ops().filter(op => op === "awaitConverged").length

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)

		// A day: the first minutes back off, then one round every five minutes.
		expect(reads()).toBeGreaterThan(280)
		expect(store.get().pairs[0]).toMatchObject({ state: "preparing", holds: ["cloudListingSlow"] })

		const before = reads()

		await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
		expect(reads()).toBe(before + 1)
	})

	it("stops trying migrated pairs again when the host stops", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		const legacy = "11111111-2222-4333-8444-555555555555"
		const { service, ops } = setup({
			pairs: [shellPair({ pairId: null, legacyUuid: legacy, localRoot: directory, state: "waitingForRoot" })],
			answers: { awaitConverged: () => false }
		})

		await service.nativeEvent({ t: "ready", pairs: [], reset: false }, "1")
		service.hostChanged({ state: "off" })
		await vi.advanceTimersByTimeAsync(600_000)
		expect(ops()).toEqual(["addPair", "pause", "awaitConverged"])
	})

	it("reveals the root or the bin only", async () => {
		const { invoke, service } = setup({ pairs: [shellPair()] })

		expect(await invoke("reveal", "7", "bin")).toEqual({ ok: true, value: null })
		expect(await service.reveal("8", "root")).toEqual({ ok: false, error: { code: "pairNotFound" } })
		await expect(invoke("reveal", "7", "empty")).rejects.toThrow("invalid sync payload")
	})

	it("says why a root or bin did not open: missing root, bin not created yet, or neither", async () => {
		const gone = path.join(directory, "gone")
		const { invoke, openPath } = setup({
			pairs: [shellPair({ localRoot: directory }), shellPair({ pairId: "8", localRoot: gone })]
		})
		const bin = path.join(directory, ".filen-sync-trash")

		openPath.mockResolvedValue("Failed to open path")

		expect(await invoke("reveal", "8", "root")).toEqual({ ok: false, error: { code: "localRootMissing" } })
		expect(await invoke("reveal", "8", "bin")).toEqual({ ok: false, error: { code: "localRootMissing" } })
		expect(await invoke("reveal", "7", "root")).toEqual({ ok: false, error: { code: "unknown" } })
		expect(await invoke("reveal", "7", "bin")).toEqual({ ok: false, error: { code: "binMissing" } })
		// The engine marks only the bins it creates itself.
		await expect(stat(bin)).rejects.toThrow("ENOENT")

		await mkdir(bin)
		expect(await invoke("reveal", "7", "bin")).toEqual({ ok: false, error: { code: "unknown" } })
	})

	it("shows engine text with verbatim paths as Windows spells them (activity, unsyncable details)", async () => {
		const { service, invoke, sent, subscribe } = setup({
			pairs: [shellPair()],
			answers: {
				unsyncablePaths: () => ({
					total: 1,
					entries: [{ relPath: "a", reason: "repeatedFailure", detail: "denied: \\\\?\\UNC\\server\\share\\a" }]
				})
			}
		})

		subscribe(true)
		await service.nativeEvent(
			{ t: "activity", entries: [{ pairId: "7", at: 1, kind: "failed", relPath: "a", detail: "denied: \\\\?\\C:\\x\\a" }] },
			"1"
		)

		expect(JSON.stringify(sent)).toContain("denied: C:\\\\x\\\\a")
		expect(await invoke("unsyncablePaths", "7", 0, 10)).toEqual({
			ok: true,
			value: { total: 1, entries: [{ relPath: "a", reason: "repeatedFailure", detail: "denied: \\\\server\\share\\a" }] }
		})
	})

	it("reveals a root the engine spells verbatim as a plain path", async () => {
		const { invoke, openPath } = setup({ pairs: [shellPair({ localRoot: "\\\\?\\C:\\Users\\u\\Work" })] })

		expect(await invoke("reveal", "7", "root")).toEqual({ ok: true, value: null })
		expect(await invoke("reveal", "7", "bin")).toEqual({ ok: true, value: null })
		expect(openPath.mock.calls[0]?.[0]).toBe("C:\\Users\\u\\Work")
		expect(openPath.mock.calls[1]?.[0]?.startsWith("C:\\Users\\u\\Work")).toBe(true)
		expect(openPath.mock.calls.some(([directory]) => directory.startsWith("\\\\?\\"))).toBe(false)
	})

	it("pushes the overview to subscribed pages at most four times a second", async () => {
		vi.useFakeTimers()

		const { subscribe, service, sent, supervisor } = setup({ pairs: [shellPair()] })

		subscribe(true)
		expect(supervisor.subscribe).toHaveBeenLastCalledWith(true)
		await vi.advanceTimersByTimeAsync(0)
		expect(sent).toHaveLength(1)

		for (let i = 0; i < 10; i++) {
			await service.nativeEvent({ t: "overview", pairs: [] }, "1")
		}

		await vi.advanceTimersByTimeAsync(OVERVIEW_PUSH_INTERVAL_MS)
		expect(sent.filter(([channel]) => channel === CHANNELS.syncOverview)).toHaveLength(2)

		subscribe(false)
		expect(supervisor.subscribe).toHaveBeenLastCalledWith(false)
		await service.nativeEvent({ t: "overview", pairs: [] }, "1")
		await vi.advanceTimersByTimeAsync(OVERVIEW_PUSH_INTERVAL_MS)
		expect(sent).toHaveLength(2)
	})

	it("tells the pages of a retry before it answers, not a throttle's wait later", async () => {
		vi.useFakeTimers()

		// The host posts the retry's state before it answers, as its feed does.
		const context = setup({
			pairs: [shellPair()],
			answers: {
				retryAll: async () => {
					await context.service.nativeEvent({ t: "overview", pairs: [{ ...runtimeOf("7", null), retrying: true }] }, "1")

					return null
				}
			}
		})
		const overviews = () => context.sent.filter(([channel]) => channel === CHANNELS.syncOverview)

		context.subscribe(true)
		await vi.advanceTimersByTimeAsync(0)
		expect(overviews()).toHaveLength(1)

		expect(await context.invoke("retryAll", "7")).toEqual({ ok: true, value: null })
		expect(overviews()).toHaveLength(2)
		expect(overviews()[1]?.[1]).toMatchObject({ pairs: [{ id: "7", retrying: true }] })
	})

	it("numbers activity and keeps it per pair", async () => {
		const { invoke, service, subscribe, sent } = setup()

		subscribe(true)
		await service.nativeEvent(
			{
				t: "activity",
				entries: [
					{ pairId: "7", at: 1, kind: "uploaded", relPath: "a" },
					{ pairId: "8", at: 2, kind: "downloaded", relPath: "b" },
					{ pairId: "7", at: 3, kind: "passCompleted" }
				]
			},
			"1"
		)

		expect(await invoke("activity", "7", 10)).toEqual([
			{ seq: 2, pairId: "7", at: 3, kind: "passCompleted" },
			{ seq: 0, pairId: "7", at: 1, kind: "uploaded", relPath: "a" }
		])
		expect(sent.find(([channel]) => channel === CHANNELS.syncActivity)?.[1]).toHaveLength(3)
		await expect(invoke("activity", "7", 201)).rejects.toThrow("invalid sync payload")
	})
})

describe("createActivityLog", () => {
	it("keeps the latest entries per pair", () => {
		const log = createActivityLog(2)

		log.append([1, 2, 3].map(at => ({ pairId: "1", at, kind: "uploaded" as const })))

		expect(log.list("1", 10).map(entry => entry.at)).toEqual([3, 2])
	})
})
