import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import { inflateSync } from "node:zlib"
import path from "node:path"
import type { ChildProcess } from "node:child_process"
import type { DesktopSyncActivity, DesktopSyncPair, DesktopSyncPhase, DesktopSyncPlan } from "@filen/shared/desktop"
import type { Page } from "playwright-core"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	arrivalActivity,
	EMPTY_FILE,
	fixtureTree,
	LEGACY_CONFLICTS,
	LEGACY_DELETIONS,
	LEGACY_DELTAS,
	LEGACY_EDITS,
	LEGACY_LOCAL_TRASH,
	legacyEmptyFills,
	legacyLocalTree,
	LEGACY_PAIRS,
	legacySideTree,
	restoredProblems,
	seededBytes,
	treeSnapshot,
	writeTree
} from "../../scripts/ci/e2e/fixtures.ts"
import { parseAbout } from "../../scripts/ci/e2e/cloud.ts"
import { createFindings } from "../../scripts/ci/e2e/findings.ts"
import { appImagePrefixes, appImageTree, type ProcessEntry, xwdToPng } from "../../scripts/ci/e2e/linux.ts"
import { describeSample, pfStateKills, sampleOf, windowsFirewallRules } from "../../scripts/ci/e2e/offlineBlock.ts"
import { describeStored, LEGACY_SDK_CONFIG_SHAPE, legacySeed, SESSION_SHAPE, sessionEnvelope } from "../../scripts/ci/e2e/seed.ts"
import {
	cacheKey,
	CACHE_DIR_ENV,
	canonicalClient,
	harnessSession,
	openRecord,
	readCached,
	readHandOff,
	remoteOf,
	runKey,
	sealRecord,
	secretsOf,
	SESSION_DIR_ENV,
	SESSION_KEY_ENV,
	writeCached,
	writeHandOff
} from "../../scripts/ci/e2e/session.ts"
import { LEGACY_KEYS, legacySession } from "../../src/main/legacyData.ts"
import { diffSnapshots, localSnapshot } from "../../scripts/ci/e2e/snapshot.ts"
import { isChromiumChild } from "../../scripts/ci/targets.ts"
import { chooserRetries, MAC_CHOOSER_TIMEOUT_MS, PANEL_WAIT_S } from "../../scripts/ci/e2e/mac.ts"
import { CHOOSER_BUDGET_MS, type DesktopOs } from "../../scripts/ci/e2e/os.ts"
import { underReminder } from "../../scripts/ci/e2e/app.ts"
import { chooseThrough } from "../../scripts/ci/e2e/extraPair.ts"
import { activityTrail, planProblem, quitInstance, unaskedEnd } from "../../scripts/ci/e2e/chains/common.ts"
import type { Exit } from "../../scripts/ci/e2e/launch.ts"
import { TEST_FEED_ENV, TEST_UPDATE_INSTALL_ENV, updateLaunchEnv, type UpdateHooks } from "../../scripts/ci/e2e/update.ts"
import { taskDialogButtonId } from "../../scripts/ci/e2e/windows.ts"
import { BUSY_CONFIRM_CANCEL, BUSY_CONFIRM_PROCEED } from "../../src/main/confirmDialogs.ts"

const dirs: string[] = []

function tempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-test-"))

	dirs.push(dir)

	return dir
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("e2e fixtures and snapshots", () => {
	it("writes a deterministic tree that its own snapshot describes", async () => {
		const root = tempDir()
		const tree = fixtureTree("seed", true)

		expect(seededBytes("seed", 100)).toEqual(seededBytes("seed", 100))
		expect(seededBytes("seed", 100)).not.toEqual(seededBytes("other", 100))
		writeTree(root, tree)

		const snapshot = await localSnapshot(root)

		expect(diffSnapshots(treeSnapshot(tree), snapshot, { identity: false })).toEqual([])
		expect(snapshot.get("empty-dir")?.kind).toBe("dir")
		expect(snapshot.get("docs/empty.txt")?.size).toBe(0)
		expect(snapshot.get("media/blob.bin")?.size).toBe(1.5 * 1024 * 1024)
		expect(snapshot.has(".dotdir/inside.txt")).toBe(true)
		expect(fixtureTree("seed", false).files.has(".hidden.txt")).toBe(false)
	})

	it("names every difference, identities only when asked, and skips allowed paths", async () => {
		const root = tempDir()

		writeTree(root, fixtureTree("seed", false))

		const before = await localSnapshot(root)

		// Same bytes, rewritten: only an identity check sees it.
		writeFileSync(path.join(root, "space name.txt"), Buffer.from(fixtureTree("seed", false).files.get("space name.txt") ?? ""))
		writeFileSync(path.join(root, "docs", "notes.txt"), "changed")
		writeFileSync(path.join(root, "extra.txt"), "x")
		rmSync(path.join(root, "empty-dir"), { recursive: true })

		const after = await localSnapshot(root)

		expect(diffSnapshots(before, after, { identity: false }).sort()).toEqual([
			`docs/notes.txt: content changed (${String(before.get("docs/notes.txt")?.size)} -> 7 bytes)`,
			"missing empty-dir",
			"unexpected extra.txt"
		])
		expect(diffSnapshots(before, after, { identity: true })).toContain("space name.txt: rewritten (identity changed)")
		expect(diffSnapshots(before, after, { identity: false, allowed: ["docs/notes.txt", "empty-dir", "extra.txt"] })).toEqual([])
		expect(diffSnapshots(before, new Map(), { identity: false, allowed: ["docs", "media", "nested"] }).sort()).toEqual([
			"missing empty-dir",
			"missing space name.txt",
			"missing Ünïcødé ✓ name.txt".normalize("NFC")
		])
	})

	it("skips what the caller leaves out", async () => {
		const root = tempDir()

		writeTree(root, {
			files: new Map([
				["bin/x", Buffer.from("x")],
				["a", Buffer.from("a")]
			]),
			emptyDirs: []
		})

		expect([...(await localSnapshot(root, { skip: relPath => relPath === "bin" })).keys()]).toEqual(["a"])
	})
})

describe("e2e harness session", () => {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
	const client = {
		email: "e2e@example.invalid",
		userId: 1n,
		rootUuid: "00000000-0000-0000-0000-000000000001",
		authInfo: "key-one|key-two",
		privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
		apiKey: "api-key",
		authVersion: 2
	}

	it("maps the stringified client as sdk-rs gives it to rclone", () => {
		const remote = remoteOf(client)

		expect(remote.masterKeys).toEqual(["key-one", "key-two"])
		expect(remote.publicKey).toBe(publicKey.export({ type: "pkcs1", format: "der" }).toString("base64"))
		expect(remote.rootUuid).toBe(client.rootUuid)
		expect(secretsOf(remote)).toEqual(["api-key", "key-one", "key-two", remote.privateKey, remote.publicKey])
	})

	const secret = "an organization secret of at least 32 characters"
	const record = { client, mintedAt: 1_700_000_000_000 }

	// Runs `body` with the given environment, restoring every variable it names afterwards.
	const withEnv = (env: Record<string, string>, body: () => void): void => {
		const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))

		Object.assign(process.env, env)

		try {
			body()
		} finally {
			for (const [name, value] of Object.entries(before)) {
				if (value === undefined) {
					delete process.env[name]
				} else {
					process.env[name] = value
				}
			}
		}
	}

	it("seals a record for its slot under a key from the secret, and for the run's hand-off under the run as salt", () => {
		const sealed = sealRecord(record, cacheKey(secret), "test")

		expect(sealed).not.toContain("api-key")
		expect(openRecord(sealed, cacheKey(secret), "test")).toEqual(record)
		expect(() => openRecord(sealed, cacheKey(secret), "quota")).toThrow()
		expect(() => openRecord(sealed, cacheKey(`${secret}!`), "test")).toThrow()
		expect(() => openRecord(sealed, runKey(secret, "123"), "test")).toThrow()
		expect(openRecord(sealRecord(record, runKey(secret, "123"), "test"), runKey(secret, "123"), "test")).toEqual(record)
		expect(() => openRecord(sealRecord(record, runKey(secret, "123"), "test"), runKey(secret, "124"), "test")).toThrow()
		expect(() => openRecord(`${sealed}.x`, cacheKey(secret), "test")).toThrow(/malformed/)
	})

	it("hands the sealed session over as a file, never through the environment", () => {
		const dir = path.join(tempDir(), "session")

		withEnv({ [SESSION_DIR_ENV]: dir, [SESSION_KEY_ENV]: secret, GITHUB_RUN_ID: "123" }, () => {
			expect(writeHandOff("test", record, secret)).toBe(path.join(dir, "test.sealed"))
			expect(Object.values(process.env).some(value => value?.includes(readHandOff("test")))).toBe(false)
			expect(harnessSession("test")).toEqual({ client, remote: remoteOf(client) })
			expect(process.env[SESSION_KEY_ENV]).toBeUndefined()
			expect(() => readHandOff("quota")).toThrow(/holds no sealed quota session/)
		})
	})

	it("takes a cached copy that does not open as a miss", () => {
		const dir = path.join(tempDir(), "cache")

		withEnv({ [CACHE_DIR_ENV]: dir }, () => {
			expect(readCached("test", secret)).toBeNull()
			writeCached("test", record, secret)
			expect(readCached("test", secret)).toEqual(record)
			expect(readCached("test", `${secret}!`)).toBeNull()
			writeFileSync(path.join(dir, "quota.sealed"), "not.sealed.text")
			expect(readCached("quota", secret)).toBeNull()
		})
	})

	it("keeps the stringified client's fields in sdk-rs's order and drops unset limits", () => {
		const { authVersion, apiKey, ...rest } = client
		const shuffled = { authVersion, apiKey, maxIoMemoryUsage: null, ...rest } as unknown as typeof client

		expect(Object.keys(canonicalClient(shuffled))).toEqual(Object.keys(client))
		expect(canonicalClient({ ...client, maxParallelRequests: 4 }).maxParallelRequests).toBe(4)
	})
})

describe("e2e sign-in seeds", () => {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
	const client = {
		email: "e2e@example.invalid",
		userId: 123n,
		rootUuid: "00000000-0000-0000-0000-000000000001",
		authInfo: "key-one|key-two",
		privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
		apiKey: "a".repeat(64),
		authVersion: 2
	}
	// What 3.0.55's signed-out start stores (filen-web 0.2.3 setup() for a fresh install): @filen/sdk 0.4.2's
	// ANONYMOUS_SDK_CONFIG with connectToSocket and metadataCache on, and DEFAULT_DESKTOP_CONFIG around a copy.
	const anonymousSdk = {
		email: "anonymous@filen.io",
		password: "anonymous",
		masterKeys: ["anonymous"],
		connectToSocket: true,
		metadataCache: true,
		twoFactorCode: "XXXXXX",
		publicKey: "anonymous",
		privateKey: "anonymous",
		apiKey: "anonymous",
		authVersion: 3,
		baseFolderUUID: "anonymous",
		userId: 1,
		tmpPath: "/tmp"
	}
	const anonymous = {
		sdkConfig: anonymousSdk,
		desktopConfig: {
			sdkConfig: anonymousSdk,
			webdavConfig: { enabled: false, username: "admin", password: "admin", hostname: "127.0.0.1", port: 1900 },
			s3Config: { enabled: false },
			networkDriveConfig: { enabled: false, mountPoint: "/tmp/filen" },
			syncConfig: { enabled: true, syncPairs: [], dbPath: "" }
		}
	}

	it("seeds 4.x with the envelope persistSession stores, in a real sign-in's shape", () => {
		const envelope = sessionEnvelope({ ...client, maxParallelRequests: undefined } as typeof client)

		expect(envelope).toBe(
			`{"email":"e2e@example.invalid","userId":"$bigint:123n","rootUuid":"${client.rootUuid}","authInfo":"key-one|key-two","privateKey":"${client.privateKey}","apiKey":"${client.apiKey}","authVersion":2}`
		)
		expect(describeStored(envelope, client.apiKey)).toEqual({ shape: [...SESSION_SHAPE], sameKey: true })
		expect(describeStored(envelope, "b".repeat(64)).sameKey).toBe(false)
	})

	it("seeds 3.0.55 with what its login stores, in a real sign-in's shape, which 4.x then migrates", () => {
		const seed = legacySeed(client, anonymous)
		const sdkConfig = JSON.parse(seed.sdkConfig) as Record<string, unknown>
		const desktopConfig = JSON.parse(seed.desktopConfig) as Record<string, unknown>

		expect(describeStored(seed.sdkConfig, client.apiKey)).toEqual({ shape: [...LEGACY_SDK_CONFIG_SHAPE], sameKey: true })
		expect(sdkConfig).toEqual({
			email: client.email,
			password: "redacted",
			masterKeys: ["key-one", "key-two"],
			connectToSocket: true,
			metadataCache: true,
			twoFactorCode: "redacted",
			publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
			privateKey: client.privateKey,
			apiKey: client.apiKey,
			authVersion: 2,
			baseFolderUUID: client.rootUuid,
			userId: 123,
			tmpPath: "/tmp"
		})
		// desktopConfig: the defaults as stored, the account in place of the anonymous config.
		expect(Object.keys(desktopConfig)).toEqual(Object.keys(anonymous.desktopConfig))
		expect(desktopConfig).toEqual({ ...anonymous.desktopConfig, sdkConfig })

		// 4.x imports it as the session a 4.x sign-in stores (its own key order).
		const migrated = legacySession({
			[LEGACY_KEYS.authed]: "true",
			[LEGACY_KEYS.sdkConfig]: seed.sdkConfig,
			[LEGACY_KEYS.desktopConfig]: seed.desktopConfig
		})

		expect(migrated.ok && JSON.parse(migrated.blob)).toEqual(JSON.parse(sessionEnvelope(client)))
	})

	it("describes a stored value by keys and types only", () => {
		const described = describeStored(JSON.stringify({ apiKey: "x", list: ["a", 1], none: null, nested: { a: 1 } }), "x")

		expect(described).toEqual({ shape: ["apiKey: string", "list: string|number[]", "none: null", "nested: object"], sameKey: true })
		expect(describeStored("[1]", "x")).toEqual({ shape: [], sameKey: false })
	})
})

describe("e2e screen dumps", () => {
	it("turns a 32-bit X window dump into an RGB PNG", () => {
		// A 2x1 LSBFirst dump: header fields as big-endian words, no colormap, pixels B, G, R, pad.
		const header = Buffer.alloc(100)
		const fields: Record<number, number> = { 0: 100, 4: 2, 5: 1, 7: 0, 11: 32, 12: 8, 19: 0 }

		for (const [index, value] of Object.entries(fields)) {
			header.writeUInt32BE(value, Number(index) * 4)
		}

		const png = xwdToPng(Buffer.concat([header, Buffer.from([3, 2, 1, 0, 30, 20, 10, 0])]))
		const idat = png.indexOf("IDAT")

		expect(png.subarray(1, 4).toString("latin1")).toBe("PNG")
		expect(png.readUInt32BE(16)).toBe(2)
		expect(png.readUInt32BE(20)).toBe(1)
		expect([...inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)))]).toEqual([0, 1, 2, 3, 10, 20, 30])
	})
})

describe("e2e quit of the launched instance", () => {
	const target = (pids: number[]) => {
		let left = pids

		return {
			executable: "/opt/Filen/filen",
			mainProcesses: async () => left.map(pid => ({ pid, path: "/opt/Filen/filen" })),
			gone: () => {
				left = []
			}
		}
	}
	// A launched child with `pid`, exiting with `exit` once quit (or already, with `already`).
	const launched = (pid: number, exit: Exit, already = false) => {
		let exited: (value: Exit) => void = () => undefined
		const promise = already ? Promise.resolve(exit) : new Promise<Exit>(resolve => (exited = resolve))

		return {
			launched: { child: { pid } as ChildProcess, debugPort: 0, inspectPort: null, exited: promise },
			exit: () => exited(exit)
		}
	}
	const quitting = (app: ReturnType<typeof target>, onQuit: () => void = () => undefined) => ({
		crashReport: () => Promise.resolve(null),
		requestQuit: () => {
			app.gone()
			onQuit()

			return Promise.resolve()
		}
	})
	const attach = () => undefined
	const output = () => ""

	it("tells how an instance nobody quit ended, with its crash report, and nothing of one that runs or exited with 0", async () => {
		const os = { crashReport: (_executable: string, pid: number) => Promise.resolve(`Filen.exe.${String(pid)}.dmp: 9 bytes`) }
		const crashed = launched(4242, { code: 0xc000041d, signal: null }, true)

		expect(await unaskedEnd(os, target([]), crashed.launched)).toBe("exit code 3221226525 (0xC000041D); Filen.exe.4242.dmp: 9 bytes")
		expect(await unaskedEnd({ crashReport: () => Promise.resolve(null) }, target([]), crashed.launched)).toBe(
			"exit code 3221226525 (0xC000041D); no crash report"
		)
		expect(await unaskedEnd(os, target([]), launched(4242, { code: 0, signal: null }, true).launched)).toBeNull()
		expect(await unaskedEnd(os, target([4242]), launched(4242, { code: 1, signal: null }).launched)).toBeNull()
		expect(await unaskedEnd(os, target([]), null)).toBeNull()
	})

	it("fails when a launched child that is no main process (an AppImage runtime, a wrapper) exits non-zero", async () => {
		const app = target([4250])
		const child = launched(4242, { code: 1, signal: null })

		await expect(quitInstance(quitting(app, child.exit), app, child.launched, "N", attach, output, 50, 1)).rejects.toThrow(
			/N did not quit gracefully: \{"code":1,"signal":null\}/
		)
	})

	it("passes when that child exits with 0", async () => {
		const app = target([4250])
		const child = launched(4242, { code: 0, signal: null })

		await expect(quitInstance(quitting(app, child.exit), app, child.launched, "N", attach, output, 50, 1)).resolves.toBeUndefined()
	})

	it("fails when the app had already died, signalled, and no main process is left", async () => {
		const app = target([])
		const child = launched(4242, { code: null, signal: "SIGSEGV" }, true)
		const reported: number[] = []
		const os = {
			crashReport: (_executable: string, pid: number) => {
				reported.push(pid)

				return Promise.resolve(null)
			},
			requestQuit: () => Promise.resolve()
		}

		await expect(quitInstance(os, app, child.launched, "N", attach, output, 50, 1)).rejects.toThrow(
			/N had already exited, not gracefully: \{"code":null,"signal":"SIGSEGV"\}/
		)
		expect(reported).toEqual([4242])
	})

	it("passes with a stale launched child that exited cleanly long ago (the running app started by the updater)", async () => {
		const app = target([4300])
		const child = launched(4242, { code: 0, signal: null }, true)

		await expect(quitInstance(quitting(app), app, child.launched, "N", attach, output, 50, 1)).resolves.toBeUndefined()
	})

	it("answers the busy quit prompt that holds a window close (Windows) and notes it", async () => {
		const app = target([4242])
		const child = launched(4242, { code: 0, signal: null })
		const notes: string[] = []
		// The close is asked; main blocks on its prompt until Quit is pressed.
		const os = { crashReport: () => Promise.resolve(null), requestQuit: () => Promise.resolve() }
		const prompt = {
			probeMs: 5,
			answer: (pids: readonly number[]) => {
				app.gone()
				child.exit()

				return Promise.resolve(`clicked 'Quit' on ${pids.join(", ")}`)
			},
			note: (text: string) => notes.push(text)
		}

		await expect(quitInstance(os, app, child.launched, "N", attach, output, 50, 1, prompt)).resolves.toBeUndefined()
		expect(notes).toEqual(["clicked 'Quit' on 4242"])
	})

	it("looks for no prompt when the quit ends within the probe", async () => {
		const app = target([4242])
		const child = launched(4242, { code: 0, signal: null })
		const answer = vi.fn(() => Promise.resolve(""))

		await expect(
			quitInstance(quitting(app, child.exit), app, child.launched, "N", attach, output, 50, 1, {
				probeMs: 1000,
				answer,
				note: () => undefined
			})
		).resolves.toBeUndefined()
		expect(answer).not.toHaveBeenCalled()
	})

	it("still fails a quit no prompt held, saying no prompt was found", async () => {
		const app = target([4242])
		const child = launched(4242, { code: 0, signal: null })
		const notes: string[] = []
		const os = { crashReport: () => Promise.resolve(null), requestQuit: () => Promise.resolve() }

		await expect(
			quitInstance(os, app, child.launched, "N", attach, output, 20, 1, {
				probeMs: 5,
				answer: () => Promise.reject(new Error("no message box")),
				note: (text: string) => notes.push(text)
			})
		).rejects.toThrow(/N did not quit gracefully: null/)
		expect(notes).toEqual(["no quit prompt answered: no message box"])
	})

	it("passes with nothing running and a child that exited cleanly", async () => {
		const app = target([])
		const child = launched(4242, { code: 0, signal: null }, true)

		await expect(quitInstance(quitting(app), app, child.launched, "N", attach, output, 50, 1)).resolves.toBeUndefined()
	})
})

describe("e2e plan of a quiet pair", () => {
	const plan = (summary: Partial<DesktopSyncPlan["summary"]> = {}): DesktopSyncPlan => ({
		planId: "plan-1",
		summary: {
			actions: 0,
			uploadBytes: 0,
			downloadBytes: 0,
			heldDeletions: 0,
			heldReason: null,
			conflicts: 0,
			unsyncable: 0,
			skippedSymlinks: 0,
			ignored: 0,
			refused: null,
			...summary
		}
	})

	it("fails a pair whose plan stays null (the cloud side not read), releasing nothing", async () => {
		const release = vi.fn(() => Promise.resolve())

		await expect(planProblem("two-way", () => Promise.resolve(null), release, 0, 20, 1)).resolves.toBe(
			"two-way: no plan (the cloud side not read)"
		)
		expect(release).not.toHaveBeenCalled()
	})

	it("waits out a null answer and releases the plan that came", async () => {
		const answers = [null, null, plan()]
		const release = vi.fn(() => Promise.resolve())

		await expect(planProblem("two-way", () => Promise.resolve(answers.shift() ?? null), release, 0, 1000, 1)).resolves.toBeNull()
		expect(release).toHaveBeenCalledExactlyOnceWith("plan-1")
	})

	// N's log lines as the native host writes them, stamped now.
	const nativeAt = () => new Date().toISOString()
	const grantLine = (idle: string) =>
		`native: ${nativeAt()}  INFO acquire_lock{resource="drive-write"}: filen_sdk_rs::sync::lock: close time.busy=25.0µs time.idle=${idle}`
	const runningLine = (ms: number) =>
		`native: ${nativeAt()}  WARN filen_sdk_rs::obs: operation still running op_target=filen_sdk_rs::sync::lock op_name="acquire_lock" op_fields= elapsed_ms=${String(ms)}`

	it("keeps waiting for a plan while N waits for drive-write, within a cap", async () => {
		const answers = [null, null, null, plan()]
		const release = vi.fn(() => Promise.resolve())
		const report = runningLine(43_000)

		await expect(
			planProblem(
				"two-way",
				() => Promise.resolve(answers.shift() ?? null),
				release,
				0,
				5,
				10,
				() => report,
				1000
			)
		).resolves.toBeNull()
		expect(release).toHaveBeenCalledExactlyOnceWith("plan-1")
		await expect(
			planProblem(
				"two-way",
				() => Promise.resolve(null),
				release,
				0,
				5,
				1,
				() => report,
				20
			)
		).resolves.toMatch(/^two-way: no plan \(the cloud side not read; N still waiting for drive-write after \d+ s\)$/)
	})

	it("times the plan from N's drive-write grant that landed during a blocked read, past the first deadline", async () => {
		// The host blocks each read until the cloud listing converges; N got the lock near the end of the second read,
		// which returned past the timeout with N no longer waiting.
		const output: string[] = []
		const reads: (() => Promise<DesktopSyncPlan | null>)[] = [
			async () => {
				await new Promise(resolve => setTimeout(resolve, 60))
				output.push(runningLine(43_000))

				return null
			},
			async () => {
				await new Promise(resolve => setTimeout(resolve, 110))
				output.push(grantLine("119s"))
				await new Promise(resolve => setTimeout(resolve, 10))

				return null
			},
			() => Promise.resolve(plan())
		]
		const release = vi.fn(() => Promise.resolve())

		await expect(
			planProblem(
				"two-way",
				() => (reads.shift() ?? (() => Promise.resolve(null)))(),
				release,
				0,
				100,
				1,
				() => output.join("\n"),
				1000
			)
		).resolves.toBeNull()
		expect(release).toHaveBeenCalledExactlyOnceWith("plan-1")
	})

	it("gives a plan only the timeout when N's log shows no wait and no grant since the first read", async () => {
		// A grant before the first read (the launch's pass) times nothing.
		const before = grantLine("2.0s")

		await new Promise(resolve => setTimeout(resolve, 5))
		await expect(
			planProblem(
				"two-way",
				() => Promise.resolve(null),
				vi.fn(),
				0,
				20,
				1,
				() => before,
				1000
			)
		).resolves.toBe("two-way: no plan (the cloud side not read)")
	})

	it("names a plan with work left or other conflicts than held", async () => {
		const release = () => Promise.resolve()

		await expect(planProblem("two-way", () => Promise.resolve(plan({ actions: 1 })), release, 0, 20, 1)).resolves.toMatch(
			/^two-way: plan /
		)
		await expect(planProblem("two-way", () => Promise.resolve(plan({ conflicts: 2 })), release, 2, 20, 1)).resolves.toBeNull()
	})
})

describe("e2e activity trail", () => {
	const entry = (seq: number): DesktopSyncActivity => ({ seq, pairId: "p", at: seq, kind: "uploaded", relPath: `f${String(seq)}` })
	// A ring of `limit` entries holding seq `from` to `to`, newest first.
	const ring = (from: number, to: number, limit: number) =>
		Array.from({ length: to - from + 1 }, (_, index) => entry(to - index)).slice(0, limit)

	it("gathers every entry since its start across reads that overlap", async () => {
		const reads = [ring(0, 3, 4), ring(2, 5, 4), ring(5, 8, 4)]
		const trail = await activityTrail(limit => Promise.resolve(reads.shift()?.slice(0, limit) ?? []), 4)

		await trail.read()
		await trail.read()
		expect(trail.entries().map(item => item.seq)).toEqual([8, 7, 6, 5, 4])
		expect(trail.gaps()).toEqual([])
	})

	it("names the gap when the ring overran between two reads", async () => {
		const reads = [ring(0, 3, 4), ring(6, 9, 4)]
		const trail = await activityTrail(() => Promise.resolve(reads.shift() ?? []), 4)

		await trail.read()
		expect(trail.gaps()).toEqual(["activity lost between seq 3 and 6 (the ring overran between two reads)"])
	})

	it("loses nothing while the ring is not full", async () => {
		const reads = [[], ring(10, 12, 4)]
		const trail = await activityTrail(() => Promise.resolve(reads.shift() ?? []), 4)

		await trail.read()
		expect(trail.entries().map(item => item.seq)).toEqual([12, 11, 10])
		expect(trail.gaps()).toEqual([])
	})

	it("keeps a failed read as a gap", async () => {
		let calls = 0
		const trail = await activityTrail(() => (calls++ === 0 ? Promise.resolve([]) : Promise.reject(new Error("page gone"))), 4)

		await trail.read()
		expect(trail.gaps()).toEqual(["an activity read failed: page gone"])
	})

	it("keeps a reader that throws before returning a promise as a gap, at the start and later", async () => {
		const reader = (): Promise<DesktopSyncActivity[]> => {
			throw new Error("no renderer")
		}
		const trail = await activityTrail(reader, 4)

		await expect(trail.read()).resolves.toBeUndefined()
		expect(trail.gaps()).toEqual(["an activity read failed: no renderer", "an activity read failed: no renderer"])
		expect(trail.entries()).toEqual([])
	})
})

describe("e2e main process detection", () => {
	it("tells a retitled Chromium child from the main process", () => {
		// The main process: its own NUL-separated arguments.
		expect(isChromiumChild("/opt/Filen/Filen\0--remote-debugging-port=40063\0")).toBe(false)
		// A child that kept its arguments.
		expect(isChromiumChild("/opt/Filen/Filen\0--type=zygote\0--no-zygote-sandbox\0")).toBe(true)
		// A child after setproctitle: one space-joined title, padded with NULs.
		expect(isChromiumChild("/opt/Filen/Filen --type=gpu-process --enable-crash-reporter\0\0\0")).toBe(true)
		expect(isChromiumChild("/opt/Filen/Filen --type=utility --utility-sub-type=node.mojom.NodeService\0")).toBe(true)
	})
})

describe("e2e AppImage processes", () => {
	const executable = "/home/runner/Applications/Filen_linux_x86_64.AppImage"
	const prefixes = appImagePrefixes("/tmp")

	it("looks for the extracted and the mounted app under $TMPDIR and /tmp", () => {
		expect(appImagePrefixes("/tmp")).toEqual(["/tmp/appimage_extracted_", "/tmp/.mount_"])
		expect(appImagePrefixes("/run/user/1001")).toEqual([
			"/run/user/1001/appimage_extracted_",
			"/run/user/1001/.mount_",
			"/tmp/appimage_extracted_",
			"/tmp/.mount_"
		])
	})

	it("takes the runtime, everything below it and whatever runs from its extracted copy", () => {
		const extracted = "/tmp/appimage_extracted_0f3a/Filen"
		const entries: ProcessEntry[] = [
			{ pid: 10, ppid: 1, exe: "/usr/bin/bash", argv0: "/usr/bin/bash" },
			// sudo -g starts the runtime; its exe is unreadable then.
			{ pid: 20, ppid: 10, exe: "/usr/bin/sudo", argv0: "/usr/bin/sudo" },
			{ pid: 21, ppid: 20, exe: null, argv0: executable },
			{ pid: 22, ppid: 21, exe: null, argv0: extracted },
			{ pid: 23, ppid: 22, exe: null, argv0: extracted },
			{ pid: 24, ppid: 22, exe: null, argv0: "/tmp/appimage_extracted_0f3a/resources/rclone/rclone" },
			// Reparented to init once its parent died: found by its prefix.
			{ pid: 30, ppid: 1, exe: "/tmp/appimage_extracted_0f3a/resources/rclone/rclone", argv0: "rclone" },
			// The deb's app and another AppImage are not this one.
			{ pid: 40, ppid: 1, exe: "/opt/Filen/Filen", argv0: "/opt/Filen/Filen" },
			{ pid: 41, ppid: 1, exe: "/home/runner/Other.AppImage", argv0: "/home/runner/Other.AppImage" }
		]

		expect(appImageTree(entries, executable, prefixes)).toEqual([
			`21 ${executable}`,
			`22 ${extracted}`,
			`23 ${extracted}`,
			"24 /tmp/appimage_extracted_0f3a/resources/rclone/rclone",
			"30 /tmp/appimage_extracted_0f3a/resources/rclone/rclone"
		])
	})

	it("knows the runtime after an update replaced its file, and the app exec'd from a FUSE mount", () => {
		const entries: ProcessEntry[] = [
			{ pid: 5, ppid: 1, exe: `${executable} (deleted)`, argv0: executable },
			{ pid: 6, ppid: 5, exe: "/usr/bin/fusermount3", argv0: "fusermount3" },
			{ pid: 7, ppid: 1, exe: "/tmp/.mount_FilenAb12/Filen", argv0: "/tmp/.mount_FilenAb12/Filen" },
			// Readable exe elsewhere with the AppImage as argv0: not the runtime.
			{ pid: 8, ppid: 1, exe: "/usr/bin/sleep", argv0: executable }
		]

		expect(appImageTree(entries, executable, prefixes)).toEqual([
			`5 ${executable} (deleted)`,
			"6 /usr/bin/fusermount3",
			"7 /tmp/.mount_FilenAb12/Filen"
		])
		expect(appImageTree([], executable, prefixes)).toEqual([])
	})
})

describe("e2e offline block", () => {
	it("blocks Filen.exe and the bundled rclone.exe on Windows", () => {
		expect(windowsFirewallRules("C:\\Program Files\\Filen\\Filen.exe")).toEqual([
			{ name: "filen-e2e-offline", program: "C:\\Program Files\\Filen\\Filen.exe" },
			{ name: "filen-e2e-offline-rclone", program: "C:\\Program Files\\Filen\\resources\\rclone\\rclone.exe" }
		])
	})

	it("kills pf states to each remote in its own address family", () => {
		expect(pfStateKills(["104.18.2.3", "2606:4700::6812:203"])).toEqual([
			["-k", "0.0.0.0/0", "-k", "104.18.2.3"],
			["-k", "::/0", "-k", "2606:4700::6812:203"]
		])
		expect(pfStateKills([])).toEqual([])
	})

	it("counts pairs waiting for the cloud apart from offline and error ones", () => {
		const pair = (id: string, phase: DesktopSyncPhase, lastError: string | null = null): DesktopSyncPair => ({
			id,
			name: `pair-${id}`,
			localRoot: `/local/${id}`,
			remoteRoot: id,
			mode: "twoWay",
			paused: false,
			phase,
			progress: null,
			transfers: [],
			lastSyncedAt: null,
			retrying: false,
			retryId: 0,
			retryOutcome: null,
			problemsRevision: null,
			lastError,
			issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
			degraded: { local: null, remote: null },
			stage: phase === "waitingForCloud" ? { kind: "waitingForCloud" } : null,
			halted: phase === "offline" ? "offline" : null,
			refused: null,
			review: null,
			notices: [],
			rootProblem: null,
			holds: [],
			info: []
		})
		const sample = sampleOf(
			[pair("a", "waitingForCloud"), pair("b", "waitingForCloud"), pair("c", "offline"), pair("d", "error", "boom")],
			"Computer, Sync, needs attention",
			1000
		)

		expect(sample).toEqual({
			at: 1000,
			phases: "pair-a:waitingForCloud, pair-b:waitingForCloud, pair-c:offline, pair-d:error(lastError)",
			offline: 1,
			waiting: 2,
			errors: 1,
			pairs: 4,
			lastErrors: 1,
			rail: "Computer, Sync, needs attention",
			syncAttention: true
		})
		expect(describeSample(sample)).toBe(
			'pair-a:waitingForCloud, pair-b:waitingForCloud, pair-c:offline, pair-d:error(lastError); 2 of 4 waiting for the cloud; rail "Computer, Sync, needs attention"'
		)
		expect(sampleOf([pair("a", "idle")], "Computer", 0)).toMatchObject({ waiting: 0, offline: 0, syncAttention: false })
	})
})

describe("e2e findings", () => {
	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it("records a known bug that still reproduces without failing the run", async () => {
		vi.stubEnv("GITHUB_STEP_SUMMARY", "")

		const artifacts = tempDir()
		const findings = createFindings("known", artifacts)

		expect(
			await findings.known("a pair survives a rename", "filen-rs#1", () => {
				throw new Error("the pair is gone")
			})
		).toBe(true)
		expect(() => findings.finish()).not.toThrow()
		expect(JSON.parse(readFileSync(path.join(artifacts, "known-findings.json"), "utf8"))).toEqual([
			{ check: "a pair survives a rename", ok: true, info: false, known: true, detail: "filen-rs#1: the pair is gone" }
		])
	})

	it("fails the run once a known bug no longer reproduces, the detail redacted", async () => {
		vi.stubEnv("GITHUB_STEP_SUMMARY", "")

		const artifacts = tempDir()
		const findings = createFindings("fixed", artifacts, text => text.replace("secret", "***"))

		expect(await findings.known("a pair survives a rename", "filen-rs#1", async () => "kept the secret pair")).toBe(false)
		expect(() => findings.finish()).toThrow(/1 check\(s\) failed: a pair survives a rename/)
		expect(JSON.parse(readFileSync(path.join(artifacts, "fixed-findings.json"), "utf8"))).toEqual([
			{
				check: "a pair survives a rename",
				ok: false,
				info: false,
				known: false,
				detail: "known bug no longer reproduces, drop the entry (filen-rs#1): kept the *** pair"
			}
		])
	})

	it("annotates a failing check and adds it to the job summary when it fails, not at the end", async () => {
		const artifacts = tempDir()
		const summary = path.join(artifacts, "summary.md")
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined)

		writeFileSync(summary, "")
		vi.stubEnv("GITHUB_STEP_SUMMARY", summary)

		const findings = createFindings("chain P, x: y", artifacts, text => text.replace("secret", "***"))

		await findings.check("P4 the file uploads", () => {
			throw new Error("50% of the secret done\nthen stalled")
		})
		await findings.check("P5 it stays", () => "kept")
		findings.info("P6 note", "information")

		const annotations = log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith("::"))

		log.mockRestore()

		expect(annotations).toEqual(["::error title=chain P%2C x%3A y::P4 the file uploads: 50%25 of the *** done%0Athen stalled"])
		expect(readFileSync(summary, "utf8")).toBe("- **FAIL** chain P, x: y: P4 the file uploads: 50% of the *** done then stalled\n")
	})
})

describe("e2e cloud usage", () => {
	it("reads rclone about's figures and leaves out what the backend does not give", () => {
		expect(parseAbout('{"total":21495808,"used":1048576,"free":20447232}')).toEqual({
			total: 21495808,
			used: 1048576,
			free: 20447232,
			trashed: null
		})
		expect(parseAbout('{"used":5,"trashed":2,"other":"x"}')).toEqual({ total: null, used: 5, free: null, trashed: 2 })
		expect(() => parseAbout("not json")).toThrow()
	})
})

describe("chain L fixtures", () => {
	it("covers every old mode once, with both switches mixed", () => {
		expect(LEGACY_PAIRS.map(pair => pair.legacyMode).sort()).toEqual([
			"cloudBackup",
			"cloudToLocal",
			"localBackup",
			"localToCloud",
			"twoWay"
		])
		expect(new Set(LEGACY_PAIRS.map(pair => pair.excludeDotFiles)).size).toBe(2)
		expect(new Set(LEGACY_PAIRS.map(pair => pair.localTrashDisabled)).size).toBe(2)
	})

	it("keeps dot entries on the seeded side only when they are excluded", () => {
		const twoWay = LEGACY_PAIRS.find(pair => pair.name === "e2e-twoway")
		const l2c = LEGACY_PAIRS.find(pair => pair.name === "e2e-l2c")

		expect(twoWay && legacySideTree(twoWay, "local").files.has(".hidden.txt")).toBe(true)
		expect(twoWay && legacySideTree(twoWay, "cloud").files.has(".hidden.txt")).toBe(false)
		expect(l2c && legacySideTree(l2c, "cloud").files.has(".hidden.txt")).toBe(true)
	})

	it("expects the empty file missing on the unseeded side only from a client that leaves 0-byte files out", () => {
		for (const pair of LEGACY_PAIRS) {
			const other = pair.seed === "local" ? "cloud" : "local"

			expect(fixtureTree("x", false).files.get(EMPTY_FILE)?.length).toBe(0)
			expect(legacySideTree(pair, pair.seed, false).files.has(EMPTY_FILE)).toBe(true)
			expect(legacySideTree(pair, other, false).files.has(EMPTY_FILE)).toBe(false)
			expect(legacySideTree(pair, other).files.has(EMPTY_FILE)).toBe(true)
			expect(legacyLocalTree(pair, false).files.has(EMPTY_FILE)).toBe(pair.seed === "local")
			// Nothing else differs.
			expect([...legacySideTree(pair, other, false).files.keys(), EMPTY_FILE].sort()).toEqual(
				[...legacySideTree(pair, other).files.keys()].sort()
			)
		}
	})

	it("has N fill in each pair's empty file on its unseeded side, by an upload or a download, only where the client left it out", () => {
		expect(legacyEmptyFills(true)).toEqual([])
		expect(legacyEmptyFills(false).map(fill => `${fill.side} ${fill.pair}/${fill.path} ${fill.change}`)).toEqual([
			"cloud e2e-twoway/docs/empty.txt filled",
			"cloud e2e-l2c/docs/empty.txt filled",
			"local e2e-c2l/docs/empty.txt filled",
			"cloud e2e-lbak/docs/empty.txt filled",
			"local e2e-cbak/docs/empty.txt filled"
		])
		expect(legacyEmptyFills(false).map(arrivalActivity)).toEqual([
			"e2e-twoway:uploaded:docs/empty.txt",
			"e2e-l2c:uploaded:docs/empty.txt",
			"e2e-c2l:downloaded:docs/empty.txt",
			"e2e-lbak:uploaded:docs/empty.txt",
			"e2e-cbak:downloaded:docs/empty.txt"
		])
	})

	it("expects 3.x's local trash directory, empty, in the pairs it filled by downloads, whatever their trash switch", () => {
		const withTrash = LEGACY_PAIRS.filter(pair => legacyLocalTree(pair).emptyDirs.includes(LEGACY_LOCAL_TRASH)).map(pair => pair.name)

		expect(withTrash).toEqual(["e2e-c2l", "e2e-cbak"])
		expect(LEGACY_PAIRS.filter(pair => withTrash.includes(pair.name)).map(pair => pair.localTrashDisabled)).toEqual([true, false])
	})

	it("allows a rule file where dot files were excluded (uploaded only by a pair that pushes), the cloud edit, the old trash moved to the bin, the two deletions undone, and one held conflict", () => {
		expect(LEGACY_DELTAS.map(delta => `${delta.side} ${delta.pair}/${delta.path} ${delta.change}`).sort()).toEqual([
			"cloud e2e-twoway/.filenignore rules",
			"cloud e2e-twoway/space name.txt restored",
			"local e2e-c2l/.filen.trash.local binned",
			"local e2e-c2l/.filenignore rules",
			"local e2e-c2l/media/blob.bin edit",
			"local e2e-cbak/.filen.trash.local binned",
			"local e2e-cbak/.filenignore rules",
			"local e2e-twoway/.filenignore rules",
			"local e2e-twoway/nested/a/b/c.txt restored"
		])
		expect(LEGACY_CONFLICTS).toEqual({ "e2e-twoway": ["docs/notes.txt"] })
		expect(LEGACY_DELTAS.filter(delta => delta.change === "restored").map(arrivalActivity)).toEqual([
			"e2e-twoway:downloaded:nested/a/b/c.txt",
			"e2e-twoway:uploaded:space name.txt"
		])
	})

	it("deletes two distinct, non-empty files on both sides of the two-way pair, apart from the edits and every 0-byte special case", () => {
		const twoWay = LEGACY_PAIRS.find(pair => pair.name === "e2e-twoway")
		const paths = Object.values(LEGACY_DELETIONS).map(item => item.path)

		expect(twoWay?.mode).toBe("twoWay")
		expect(new Set(paths).size).toBe(2)

		for (const item of Object.values(LEGACY_DELETIONS)) {
			expect(item.pair).toBe("e2e-twoway")
			expect(item.path).not.toBe(EMPTY_FILE)
			expect(Object.values(LEGACY_EDITS).map(edit => `${edit.pair}/${edit.path}`)).not.toContain(`${item.pair}/${item.path}`)

			for (const syncsEmptyFiles of [true, false]) {
				for (const side of ["local", "cloud"] as const) {
					expect(twoWay && legacySideTree(twoWay, side, syncsEmptyFiles).files.get(item.path)?.length).toBeGreaterThan(0)
				}
			}
		}
	})

	it("finds the deleted files back on both sides only with their original bytes", () => {
		const twoWay = LEGACY_PAIRS.find(pair => pair.name === "e2e-twoway")
		const tree = twoWay === undefined ? new Map() : treeSnapshot(legacySideTree(twoWay, "local"))
		const cloud = new Map([...tree].map(([relPath, node]) => [`e2e-twoway/${relPath}`, node]))
		const local = new Map([["e2e-twoway", tree]])

		expect(restoredProblems(local, cloud)).toEqual([])

		const missing = new Map(tree)
		const changed = new Map(cloud)
		const spaced = "e2e-twoway/space name.txt"

		missing.delete("nested/a/b/c.txt")
		changed.set(spaced, { kind: "file", size: 1, sha256: "0".repeat(64), identity: null })

		expect(restoredProblems(new Map([["e2e-twoway", missing]]), changed)).toEqual([
			"disk e2e-twoway/nested/a/b/c.txt: missing",
			"cloud e2e-twoway/space name.txt: not its original bytes"
		])
		expect(restoredProblems(new Map(), new Map())).toEqual([
			"disk e2e-twoway/nested/a/b/c.txt: missing",
			"cloud e2e-twoway/nested/a/b/c.txt: missing",
			"disk e2e-twoway/space name.txt: missing",
			"cloud e2e-twoway/space name.txt: missing"
		])
	})
})

describe("the macOS folder chooser", () => {
	const noPanel = "787:833: execution error: no open panel on Filen's windows within 30 s (-2700)"

	it("waits once more for a panel that never came up or a script that hung, and for nothing else", () => {
		expect(chooserRetries(1, false, noPanel)).toBe(true)
		expect(chooserRetries(2, false, noPanel)).toBe(false)
		expect(chooserRetries(1, true, "timed out")).toBe(true)
		expect(chooserRetries(2, true, "timed out")).toBe(false)
		expect(chooserRetries(1, false, "execution error: the panel stayed open after the path and Open; cancelled")).toBe(false)
		expect(chooserRetries(1, false, "execution error: Not authorized to send Apple events to System Events. (-1743)")).toBe(false)
	})

	it("names the panel's real wait, and retries on it whatever its length", () => {
		expect(chooserRetries(1, false, "execution error: no open panel on Filen's windows within 30 s (-2700)")).toBe(true)
	})

	it("waits for the panel by wall clock, with a minute on top for the rest of the script", () => {
		expect(MAC_CHOOSER_TIMEOUT_MS).toBeGreaterThanOrEqual((PANEL_WAIT_S + 60) * 1000)
	})

	it("gives the app's call the time of both waits", () => {
		expect(CHOOSER_BUDGET_MS).toBeGreaterThanOrEqual(4 * 60 * 1000)

		if (process.platform === "darwin") {
			expect(CHOOSER_BUDGET_MS).toBeGreaterThan(2 * MAC_CHOOSER_TIMEOUT_MS)
		}
	})
})

describe("the folder chooser raced against the app's call", () => {
	const ok = { status: "ok", id: "root-1", path: "/tmp/pair", name: "pair", warnings: [] }

	// A page whose chooseLocalDirectory answers with `answer` after `answerMs`, and an OS whose driver finishes after
	// `driverMs` (or fails with `driverError`); screen dumps recorded.
	function harness(answer: unknown, answerMs: number, driverMs: number, driverError?: string) {
		const dumps: string[] = []
		const page = {
			evaluate: () =>
				new Promise(resolve =>
					setTimeout(() => {
						resolve(JSON.stringify({ value: answer }))
					}, answerMs)
				)
		}
		const desktopOs = {
			chooseDirectory: () =>
				new Promise<void>((resolve, reject) =>
					setTimeout(() => {
						if (driverError === undefined) {
							resolve()
						} else {
							reject(new Error(driverError))
						}
					}, driverMs)
				),
			screenDump: (file: string) => {
				dumps.push(path.basename(file))

				return Promise.resolve()
			}
		}

		return {
			dumps,
			chain: { page: () => page as unknown as Page, os: desktopOs as unknown as DesktopOs }
		}
	}

	it("returns the chosen directory once the driver is done, even when the app answered first", async () => {
		const { chain } = harness(ok, 1, 20)

		await expect(chooseThrough(chain, "/tmp/pair", "/tmp/evidence")).resolves.toEqual(ok)
	})

	it("fails at once when the call answers without a directory while the driver still waits for its dialog", async () => {
		const { chain, dumps } = harness({ status: "canceled" }, 1, 2000)
		const started = Date.now()

		await expect(chooseThrough(chain, "/tmp/pair", "/tmp/evidence")).rejects.toThrow(
			'chooseLocalDirectory answered while the chooser still waited for its dialog: {"status":"canceled"}'
		)
		expect(Date.now() - started).toBeLessThan(1000)
		expect(dumps).toEqual(["evidence-answered-early.png"])
	})

	it("fails with the driver's error when the driver fails first", async () => {
		const { chain } = harness(ok, 1000, 1, "the open panel: no open panel on Filen's windows within 30 s")

		await expect(chooseThrough(chain, "/tmp/pair", "/tmp/evidence")).rejects.toThrow("no open panel")
	})

	it("fails on an answer other than ok that came after the driver", async () => {
		const refused = { status: "refused", path: "/tmp/pair", problem: "notADirectory" }
		const { chain } = harness(refused, 20, 1)

		await expect(chooseThrough(chain, "/tmp/pair", "/tmp/evidence")).rejects.toThrow(`chooseLocalDirectory: ${JSON.stringify(refused)}`)
	})
})

describe("e2e master-key reminder handler", () => {
	// A page whose reminder shows while `run` runs: the handler is invoked as Playwright invokes it, from an event, and
	// the click on "Remind me later" either lands or times out.
	function reminderPage(click: () => Promise<void>) {
		const handlers: ((dialog: unknown) => Promise<void>)[] = []
		const locator = { filter: () => locator }
		const dialog = {
			getByRole: () => ({ click }),
			evaluate: () => Promise.resolve(true),
			innerText: () => Promise.resolve("Back up your master keys\nExport now\nRemind me later")
		}
		const page = {
			locator: () => locator,
			addLocatorHandler: (_locator: unknown, handler: (dialog: unknown) => Promise<void>) => {
				handlers.push(handler)

				return Promise.resolve()
			},
			removeLocatorHandler: () => {
				handlers.length = 0

				return Promise.resolve()
			}
		}

		return { page: page as unknown as Page, trigger: () => Promise.all(handlers.map(handler => handler(dialog))) }
	}

	it("counts each reminder put off", async () => {
		const { page, trigger } = reminderPage(() => Promise.resolve())

		await expect(underReminder(page, async () => (await trigger(), await trigger(), "done"))).resolves.toEqual({
			value: "done",
			putOff: 2
		})
	})

	it("never rejects when the reminder cannot be put off, and says what the dialog held", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined)
		const { page, trigger } = reminderPage(() => Promise.reject(new Error("locator.click: Timeout 30000ms exceeded.")))

		try {
			await expect(underReminder(page, async () => (await trigger(), "done"))).resolves.toEqual({ value: "done", putOff: 0 })
			expect(log).toHaveBeenCalledWith(
				'reminder not put off: locator.click: Timeout 30000ms exceeded.; inside aria-hidden: true; dialog: "Back up your master keys Export now Remind me later"'
			)
		} finally {
			log.mockRestore()
		}
	})
})

describe("e2e update launch", () => {
	it("updateLaunch env reaches the update launch", async () => {
		const hooks: Pick<UpdateHooks, "updateLaunch"> = {
			updateLaunch: () => Promise.resolve({ args: [], env: { [TEST_UPDATE_INSTALL_ENV]: "quit" }, started: () => Promise.resolve() })
		}
		const launch = await hooks.updateLaunch?.("http://127.0.0.1:43210/")
		// An AppImage's launchEnv, which adds what the format needs.
		const launchEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, APPIMAGE_EXTRACT_AND_RUN: "1" })
		const env = launchEnv(updateLaunchEnv({ PATH: "/usr/bin", [TEST_FEED_ENV]: "http://127.0.0.1:43210/" }, launch?.env))

		expect(env).toEqual({
			PATH: "/usr/bin",
			[TEST_FEED_ENV]: "http://127.0.0.1:43210/",
			FILEN_DESKTOP_TEST_UPDATE_INSTALL: "quit",
			ELECTRON_ENABLE_LOGGING: "1",
			APPIMAGE_EXTRACT_AND_RUN: "1"
		})
	})

	it("keeps the scenario's env when the hook adds none", () => {
		expect(updateLaunchEnv({ [TEST_FEED_ENV]: "http://127.0.0.1:1/" }, undefined)).toEqual({
			[TEST_FEED_ENV]: "http://127.0.0.1:1/",
			ELECTRON_ENABLE_LOGGING: "1"
		})
	})
})

describe("e2e Windows task dialog button ids", () => {
	it("gives a label Electron shows as a common button that button's id, any other 100 + its index", () => {
		expect(taskDialogButtonId({ label: "Cancel", index: BUSY_CONFIRM_CANCEL })).toBe(2)
		expect(taskDialogButtonId({ label: "OK", index: 0 })).toBe(1)
		expect(taskDialogButtonId({ label: "Restart", index: BUSY_CONFIRM_PROCEED })).toBe(100)
		expect(taskDialogButtonId({ label: "Sign out anyway", index: 1 })).toBe(101)
	})
})
