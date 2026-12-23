import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { atomicFile } from "../main/atomicFile.ts"
import {
	createSignOut,
	deleteProfileStorage,
	FILE_PROVIDER_WAIT_MS,
	PROFILE_ENTRIES,
	type ProfileOutcome,
	type ProfileWipeDeps,
	removeTree,
	type SignOutSteps,
	wipeProfileBeforeReady,
	type WipePart
} from "../main/signOut.ts"

const USER = "123456"
const OTHER = "777"

let userData: string

beforeEach(async () => {
	userData = await realpath(await mkdtemp(path.join(tmpdir(), "filen-sign-out-")))
})

afterEach(async () => {
	await rm(userData, { recursive: true, force: true })
})

function at(...parts: string[]): string {
	return path.join(userData, ...parts)
}

// What CI found after a sign-out, for `userId`.
async function seed(userId: string): Promise<void> {
	await mkdir(at("sync-engine", userId), { recursive: true })

	for (const name of ["baseline.db", "cache.db", "cache.db-wal", "cache.db-shm", "shell.json"]) {
		await writeFile(at("sync-engine", userId, name), "data")
	}

	for (const dir of ["cache", "state"]) {
		await mkdir(at("mounts", userId, dir), { recursive: true })
		await writeFile(at("mounts", userId, dir, "item"), "data")
	}

	await writeFile(at("mounts", userId, "credentials.bin"), "secret")
	await writeFile(at("mounts", userId, "mounts.json"), "{}")
	await mkdir(at("offline", userId, "files"), { recursive: true })
	await writeFile(at("offline", userId, "offline.db"), "data")
	await writeFile(at("offline", userId, "files", "uuid"), "plaintext")
	await writeFile(at("offline", userId, "status.json"), "{}")
}

function busy(): Error {
	return Object.assign(new Error("resource busy or locked"), { code: "EBUSY" })
}

function setup(
	options: {
		mountsGo?: boolean
		failing?: Set<string>
		profile?: ProfileOutcome
		fileProviderWaitMs?: number
		// The user the vault holds; "unreadable" rejects.
		signedIn?: string | null | "unreadable"
	} = {}
) {
	const order: string[] = []
	const failing = options.failing ?? new Set<string>()
	const lockFile = at("lock.vault")
	const forgotten: [string, WipePart[]][] = []
	const steps = {
		fileProvider: vi.fn((_userId: string | null) => {
			order.push("fileProvider")

			return Promise.resolve()
		}),
		mounts: vi.fn((_userId: string) => {
			order.push("mounts")

			return Promise.resolve(options.mountsGo ?? true)
		}),
		// Exits a moment later, as a host closing its engine does.
		stopHost: vi.fn(
			() =>
				new Promise<void>(resolve => {
					setTimeout(() => {
						order.push("host exited")
						resolve()
					}, 20)
				})
		),
		forget: vi.fn((userId: string, parts: readonly WipePart[]) => {
			order.push("forget")
			forgotten.push([userId, [...parts]])
		}),
		discardStash: vi.fn(async () => {
			order.push("discardStash")

			if (failing.has(at("migration.stash"))) {
				throw busy()
			}

			await rm(at("migration.stash"), { force: true })
		}),
		resetLock: vi.fn(async () => {
			order.push("resetLock")

			if (failing.has(lockFile)) {
				throw busy()
			}

			await rm(lockFile, { force: true })
		}),
		clearAssistant: vi.fn(async () => {
			order.push("clearAssistant")

			if (failing.has(at("assistant"))) {
				throw busy()
			}

			await removeTree(at("assistant"))
		}),
		clearLogs: vi.fn(async () => {
			order.push("clearLogs")

			if (failing.has(at("logs"))) {
				throw busy()
			}

			await removeTree(at("logs"))
		})
	} satisfies SignOutSteps
	const log = { info: vi.fn(), warn: vi.fn() }
	const remove = vi.fn((target: string) => {
		order.push(`remove ${path.relative(userData, target)}`)

		return failing.has(target) ? Promise.reject(busy()) : removeTree(target)
	})
	const signOut = createSignOut({
		steps,
		syncRoot: at("sync-engine"),
		mountsRoot: at("mounts"),
		offlineRoot: at("offline"),
		signedInUser: () =>
			options.signedIn === "unreadable" ? Promise.reject(new Error("unreadable")) : Promise.resolve(options.signedIn ?? null),
		lockFile,
		marker: atomicFile(at("signOut.pending")),
		remove,
		profile: () => options.profile ?? { result: "not-due" },
		...(options.fileProviderWaitMs === undefined ? {} : { fileProviderWaitMs: options.fileProviderWaitMs }),
		log
	})
	const logged = () => [...log.info.mock.calls, ...log.warn.mock.calls].flat().join("\n")

	return { signOut, steps, log, logged, order, forgotten, failing, remove, lockFile }
}

// The marker as written: what is still pending.
async function marker(): Promise<unknown> {
	return existsSync(at("signOut.pending")) ? JSON.parse(await readFile(at("signOut.pending"), "utf8")) : null
}

function pendingOf(fields: {
	users?: Record<string, string[]>
	stash?: boolean
	lock?: boolean
	assistant?: boolean
	logs?: boolean
	profile?: boolean
	offline?: boolean
}) {
	return { version: 1, users: {}, stash: false, lock: false, assistant: false, logs: false, profile: false, offline: false, ...fields }
}

describe("sign-out", () => {
	beforeEach(async () => {
		await seed(USER)
		await seed(OTHER)
		await writeFile(at("lock.vault"), "pin")
		await writeFile(at("migration.stash"), "stash")
		await mkdir(at("logs"))
		await writeFile(at("logs", "main.log"), "line")
		await writeFile(at("logs", "rclone.log"), "line")
	})

	it("deletes the user's directories, the stash, the app lock and the logs, nothing of another user's, and leaves the profile for the next launch", async () => {
		const { signOut, logged } = setup()

		await signOut.signOut(USER)

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(existsSync(at("mounts", USER))).toBe(false)
		expect(existsSync(at("migration.stash"))).toBe(false)
		expect(existsSync(at("lock.vault"))).toBe(false)
		expect(existsSync(at("logs"))).toBe(false)
		expect(await marker()).toEqual(pendingOf({ profile: true }))
		expect(existsSync(at("sync-engine", OTHER, "baseline.db"))).toBe(true)
		expect(existsSync(at("mounts", OTHER, "credentials.bin"))).toBe(true)
		expect(existsSync(at("mounts", OTHER, "cache", "item"))).toBe(true)
		expect(logged()).not.toContain(USER)
	})

	it("deletes only once the host exited, after rclone and the stores; the lock, then the logs last", async () => {
		const { signOut, order, forgotten } = setup()

		await signOut.signOut(USER)

		expect(order).toEqual([
			"fileProvider",
			"mounts",
			"host exited",
			"forget",
			`remove ${path.join("sync-engine", USER)}`,
			`remove ${path.join("mounts", USER)}`,
			`remove ${path.join("offline", USER)}`,
			"discardStash",
			"resetLock",
			"clearAssistant",
			"clearLogs"
		])
		expect(forgotten).toEqual([[USER, ["sync", "mounts", "offline"]]])
	})

	it("waits for the file provider's teardown however long it takes", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const { signOut, steps, order, log } = setup()
			let finish = (): void => undefined

			steps.fileProvider.mockImplementation(() => {
				order.push("fileProvider")

				return new Promise<void>(resolve => {
					finish = resolve
				})
			})

			const done = signOut.signOut(USER)

			await vi.advanceTimersByTimeAsync(FILE_PROVIDER_WAIT_MS * 10)
			expect(order).toEqual(["fileProvider"])
			finish()
			await vi.advanceTimersByTimeAsync(20)
			await done

			expect(order.slice(0, 3)).toEqual(["fileProvider", "mounts", "host exited"])
			expect(log.warn).not.toHaveBeenCalledWith("sign-out: the file provider is still tearing down; the wipe goes on")
		} finally {
			vi.useRealTimers()
		}
	})

	it("goes on with the wipe on Windows once the file provider's teardown has taken too long, and leaves it running", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const { signOut, steps, order, log } = setup({ fileProviderWaitMs: FILE_PROVIDER_WAIT_MS })
			let finish = (): void => undefined

			steps.fileProvider.mockImplementation(() => {
				order.push("fileProvider")

				return new Promise<void>(resolve => {
					finish = resolve
				})
			})

			const done = signOut.signOut(USER)

			await vi.advanceTimersByTimeAsync(FILE_PROVIDER_WAIT_MS - 1)
			expect(order).toEqual(["fileProvider"])
			await vi.advanceTimersByTimeAsync(1)
			// The host's exit.
			await vi.advanceTimersByTimeAsync(20)
			await done
			finish()

			expect(order.slice(0, 3)).toEqual(["fileProvider", "mounts", "host exited"])
			expect(existsSync(at("sync-engine", USER))).toBe(false)
			expect(log.warn).toHaveBeenCalledWith("sign-out: the file provider is still tearing down; the wipe goes on")
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps the whole mounts directory while its cache may hold uploads", async () => {
		const { signOut, order, forgotten, log } = setup({ mountsGo: false })

		await signOut.signOut(USER)

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(existsSync(at("mounts", USER, "cache", "item"))).toBe(true)
		expect(existsSync(at("mounts", USER, "state", "item"))).toBe(true)
		expect(existsSync(at("mounts", USER, "mounts.json"))).toBe(true)
		expect(existsSync(at("lock.vault"))).toBe(false)
		expect(order).not.toContain(`remove ${path.join("mounts", USER)}`)
		expect(forgotten).toEqual([[USER, ["sync", "offline"]]])
		expect(log.info).toHaveBeenCalledWith("sign-out: network drive data kept for the uploads its cache may hold")

		// Not listed for the next start either.
		const next = setup()

		await next.signOut.resume()
		expect(existsSync(at("mounts", USER, "cache", "item"))).toBe(true)
	})

	it("counts a failed mounts step as uploads kept", async () => {
		const { signOut, steps } = setup()

		steps.mounts.mockRejectedValueOnce(new Error("gone"))
		await signOut.signOut(USER)

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(existsSync(at("mounts", USER, "cache", "item"))).toBe(true)
	})

	it("without a known user deletes what is nobody's: the stash, the app lock, the logs and the profile", async () => {
		const { signOut, steps, order } = setup()

		await signOut.signOut(null)

		expect(steps.mounts).not.toHaveBeenCalled()
		expect(order).toEqual(["fileProvider", "host exited", "remove offline", "discardStash", "resetLock", "clearAssistant", "clearLogs"])
		expect(existsSync(at("lock.vault"))).toBe(false)
		expect(await marker()).toEqual(pendingOf({ profile: true }))
		expect(existsSync(at("sync-engine", USER, "baseline.db"))).toBe(true)
		expect(existsSync(at("mounts", USER, "credentials.bin"))).toBe(true)
	})

	it("never joins anything but a plain user id to a path", async () => {
		const { signOut, remove } = setup()

		await signOut.signOut("../mounts")

		// Treated as an unknown user: only the whole offline root goes.
		expect(remove).toHaveBeenCalledExactlyOnceWith(at("offline"))
		expect(existsSync(at("mounts", USER))).toBe(true)
	})

	it("retries on the next start what could not be deleted, by step and code, the logs last", async () => {
		const failing = new Set([at("sync-engine", USER), at("lock.vault"), at("migration.stash"), at("logs")])
		const first = setup({ failing })

		await first.signOut.signOut(USER)

		expect(existsSync(at("sync-engine", USER, "baseline.db"))).toBe(true)
		expect(existsSync(at("mounts", USER))).toBe(false)
		expect(existsSync(at("lock.vault"))).toBe(true)
		expect(first.log.warn).toHaveBeenCalledWith("sign-out: sync data not deleted on sign-out, tried again next start: EBUSY")
		expect(first.log.warn).toHaveBeenCalledWith("sign-out: app lock not deleted on sign-out, tried again next start: EBUSY")
		expect(first.log.warn).toHaveBeenCalledWith("sign-out: old client's stash not deleted on sign-out, tried again next start: EBUSY")
		expect(await marker()).toEqual(pendingOf({ users: { [USER]: ["sync"] }, stash: true, lock: true, logs: true, profile: true }))

		const next = setup({ profile: { result: "deleted" } })

		await next.signOut.resume()

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(existsSync(at("lock.vault"))).toBe(false)
		expect(existsSync(at("migration.stash"))).toBe(false)
		expect(existsSync(at("logs"))).toBe(false)
		expect(await marker()).toBeNull()
		expect(existsSync(at("sync-engine", OTHER, "baseline.db"))).toBe(true)
		expect(next.order.at(-1)).toBe("clearLogs")
		// Before the app lock is loaded: its file directly.
		expect(next.steps.resetLock).not.toHaveBeenCalled()
		expect(next.log.info).toHaveBeenCalledWith("sign-out: sync data left by a sign-out deleted")
		expect(next.log.info).toHaveBeenCalledWith("sign-out: browser profile deleted")
		expect(next.logged()).not.toContain(USER)
	})

	it("finishes on the next start a sign-out cut short after it listed its work", async () => {
		await writeFile(
			at("signOut.pending"),
			JSON.stringify(pendingOf({ users: { [USER]: ["sync", "mounts"] }, stash: true, lock: true, logs: true, profile: true }))
		)

		const { signOut, steps } = setup({ profile: { result: "deleted" } })

		await signOut.resume()

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(existsSync(at("mounts", USER))).toBe(false)
		expect(existsSync(at("lock.vault"))).toBe(false)
		expect(existsSync(at("migration.stash"))).toBe(false)
		expect(existsSync(at("logs"))).toBe(false)
		expect(existsSync(at("mounts", OTHER, "credentials.bin"))).toBe(true)
		expect(steps.discardStash).toHaveBeenCalledOnce()
		expect(await marker()).toBeNull()
	})

	for (const step of ["fileProvider", "mounts", "stopHost"] as const) {
		// A session the server revoked never begins its sign-out.
		for (const begun of [true, false]) {
			it(`finishes on the next start a sign-out cut short in ${step}${begun ? "" : ", never begun"}, keeping the mounts directory`, async () => {
				const { signOut, steps, remove } = setup()

				steps[step].mockImplementation(() => new Promise<never>(() => undefined))

				if (begun) {
					await signOut.begin()
				}

				void signOut.signOut(USER)
				await vi.waitFor(() => {
					expect(steps[step]).toHaveBeenCalledOnce()
				})
				await vi.waitFor(async () => {
					expect(await marker()).toEqual(
						pendingOf({
							users: { [USER]: ["sync", "offline"] },
							stash: true,
							lock: true,
							assistant: true,
							logs: true,
							profile: true
						})
					)
				})
				expect(remove).not.toHaveBeenCalled()

				const next = setup({ profile: { result: "deleted" } })

				await next.signOut.resume()

				expect(existsSync(at("offline", USER))).toBe(false)
				expect(existsSync(at("sync-engine", USER))).toBe(false)
				expect(existsSync(at("lock.vault"))).toBe(false)
				expect(existsSync(at("migration.stash"))).toBe(false)
				expect(existsSync(at("logs"))).toBe(false)
				// Its cache may hold uploads.
				expect(existsSync(at("mounts", USER, "cache", "item"))).toBe(true)
				expect(existsSync(at("offline", OTHER, "files", "uuid"))).toBe(true)
				expect(existsSync(at("sync-engine", OTHER, "baseline.db"))).toBe(true)
				expect(await marker()).toBeNull()
			})
		}
	}

	for (const step of ["fileProvider", "stopHost"] as const) {
		it(`finishes on the next start an unknown user's sign-out cut short in ${step}`, async () => {
			const { signOut, steps } = setup()

			steps[step].mockImplementation(() => new Promise<never>(() => undefined))
			void signOut.signOut(null)
			await vi.waitFor(() => {
				expect(steps[step]).toHaveBeenCalledOnce()
			})
			await vi.waitFor(async () => {
				expect(await marker()).toEqual(
					pendingOf({ stash: true, lock: true, assistant: true, logs: true, profile: true, offline: true })
				)
			})

			const next = setup({ profile: { result: "deleted" } })

			await next.signOut.resume()

			expect(existsSync(at("offline"))).toBe(false)
			expect(existsSync(at("lock.vault"))).toBe(false)
			expect(existsSync(at("sync-engine", USER, "baseline.db"))).toBe(true)
			expect(existsSync(at("mounts", USER, "cache", "item"))).toBe(true)
			expect(await marker()).toBeNull()
		})
	}

	it("takes a mounts directory listed earlier off the list before its cache is checked again", async () => {
		const { signOut, steps } = setup({ failing: new Set([at("mounts", USER)]) })

		await signOut.signOut(USER)
		expect(await marker()).toEqual(pendingOf({ users: { [USER]: ["mounts"] }, profile: true }))

		steps.mounts.mockImplementation(() => new Promise<never>(() => undefined))
		void signOut.signOut(USER)
		await vi.waitFor(async () => {
			expect(await marker()).toMatchObject({ users: { [USER]: ["sync", "offline"] } })
		})

		await setup().signOut.resume()
		expect(existsSync(at("mounts", USER, "cache", "item"))).toBe(true)
	})

	it("reads a marker written before the stash, logs and profile were listed", async () => {
		await writeFile(at("signOut.pending"), JSON.stringify({ version: 1, users: { [USER]: ["sync"] }, lock: true }))

		const { signOut, steps } = setup()

		await signOut.resume()

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(existsSync(at("lock.vault"))).toBe(false)
		expect(steps.discardStash).not.toHaveBeenCalled()
		expect(steps.clearLogs).not.toHaveBeenCalled()
		expect(await marker()).toBeNull()
	})

	it("records the profile as the launch's early step left it", async () => {
		for (const [outcome, left] of [
			[{ result: "deleted" }, null],
			[{ result: "signed-in" }, null],
			[{ result: "failed", code: "EBUSY" }, pendingOf({ profile: true })],
			[{ result: "not-due" }, pendingOf({ profile: true })]
		] as const) {
			await writeFile(at("signOut.pending"), JSON.stringify(pendingOf({ profile: true })))

			const { signOut, log } = setup({ profile: outcome })

			await signOut.resume()
			expect(await marker()).toEqual(left)

			if (outcome.result === "failed") {
				expect(log.warn).toHaveBeenCalledWith("sign-out: browser profile not deleted, tried again next launch: EBUSY")
			}
		}
	})

	it("keeps a leftover in the marker while it still cannot be deleted", async () => {
		await writeFile(at("signOut.pending"), JSON.stringify(pendingOf({ users: { [USER]: ["mounts"] } })))

		const { signOut } = setup({ failing: new Set([at("mounts", USER)]) })

		await signOut.resume()

		expect(await marker()).toEqual(pendingOf({ users: { [USER]: ["mounts"] } }))
	})

	it("drops an invalid marker and ignores user ids that are no plain number", async () => {
		await writeFile(at("signOut.pending"), JSON.stringify(pendingOf({ users: { "..": ["sync"], [OTHER]: ["mounts"] } })))

		const first = setup()

		await first.signOut.resume()
		expect(first.remove).toHaveBeenCalledExactlyOnceWith(at("mounts", OTHER))
		expect(existsSync(at("sync-engine", USER))).toBe(true)

		await writeFile(at("signOut.pending"), "{")

		const second = setup()

		await second.signOut.resume()
		expect(second.remove).not.toHaveBeenCalled()
		expect(second.log.warn).toHaveBeenCalledWith("sign-out: wipe marker is invalid; dropped")
		expect(existsSync(at("signOut.pending"))).toBe(false)
	})

	it("starts with no marker without touching anything", async () => {
		const { signOut, remove, steps, log } = setup()

		await signOut.resume()

		expect(remove).not.toHaveBeenCalled()
		expect(steps.clearLogs).not.toHaveBeenCalled()
		expect(log.warn).not.toHaveBeenCalled()
		expect(existsSync(at("lock.vault"))).toBe(true)
		expect(existsSync(at("logs", "main.log"))).toBe(true)
	})

	it("hands the profile and the logs to a session signed in before the next launch, and deletes the user's leftovers first", async () => {
		const failing = new Set([at("sync-engine", USER), at("sync-engine", OTHER)])
		const { signOut, log } = setup({ failing })

		await signOut.signOut(OTHER)
		await signOut.signOut(USER)
		failing.delete(at("sync-engine", USER))
		await signOut.signedIn(USER)

		expect(existsSync(at("sync-engine", USER))).toBe(false)
		expect(log.info).toHaveBeenCalledWith("sign-out: browser profile kept, signed in again before a launch")
		// The other user's leftover stays listed; the profile is the new session's.
		expect(await marker()).toEqual(pendingOf({ users: { [OTHER]: ["sync"] } }))

		// What the new session writes survives the next start.
		await seed(USER)
		await mkdir(at("logs"), { recursive: true })
		await writeFile(at("logs", "main.log"), "new session")

		const next = setup({ profile: { result: "not-due" } })

		await next.signOut.resume()
		expect(existsSync(at("sync-engine", USER, "baseline.db"))).toBe(true)
		expect(existsSync(at("logs", "main.log"))).toBe(true)
		expect(existsSync(at("sync-engine", OTHER))).toBe(false)
	})

	it("gives a leftover that still cannot be deleted to the new session, but keeps a stash listed", async () => {
		const failing = new Set([at("sync-engine", USER), at("migration.stash")])
		const { signOut, log } = setup({ failing })

		await signOut.signOut(USER)
		await signOut.signedIn(USER)

		expect(log.warn).toHaveBeenCalledWith("sign-out: sync data not deleted before a sign-in, kept: EBUSY")
		// Nothing writes the stash again, so deleting it later can never take the new session's data.
		expect(await marker()).toEqual(pendingOf({ stash: true }))
	})

	it("lists the profile when a sign-out begins, deleting nothing, so one cut short there still loses it next launch", async () => {
		const { signOut, remove, steps } = setup()

		await signOut.begin()

		expect(await marker()).toEqual(pendingOf({ profile: true }))
		expect(remove).not.toHaveBeenCalled()
		expect(steps.stopHost).not.toHaveBeenCalled()
		expect(existsSync(at("lock.vault"))).toBe(true)

		// The sign-out then runs as ever; a sign-in afterwards keeps the profile for the new session.
		await signOut.signOut(USER)
		expect(await marker()).toEqual(pendingOf({ profile: true }))
		await signOut.signedIn(USER)
		expect(await marker()).toBeNull()
	})

	it("a sign-out deletes the user's offline directory after the host stopped", async () => {
		const { signOut, order, logged } = setup()

		await signOut.signOut(USER)

		expect(existsSync(at("offline", USER))).toBe(false)
		expect(order.indexOf(`remove ${path.join("offline", USER)}`)).toBeGreaterThan(order.indexOf("host exited"))
		expect(existsSync(at("offline", OTHER, "files", "uuid"))).toBe(true)
		expect(await marker()).toEqual(pendingOf({ profile: true }))
		expect(logged()).toContain("sign-out: offline items deleted")
	})

	it("a sign-out with an unknown user deletes the whole offline root", async () => {
		const { signOut, order, log } = setup()

		await signOut.signOut(null)

		expect(existsSync(at("offline"))).toBe(false)
		expect(order.indexOf("remove offline")).toBeGreaterThan(order.indexOf("host exited"))
		expect(existsSync(at("sync-engine", USER, "baseline.db"))).toBe(true)
		expect(await marker()).toEqual(pendingOf({ profile: true }))
		expect(log.info).toHaveBeenCalledWith("sign-out: an unknown user's offline items deleted")
	})

	it("an offline directory not deleted is retried on the next start", async () => {
		const first = setup({ failing: new Set([at("offline", USER)]) })

		await first.signOut.signOut(USER)

		expect(existsSync(at("offline", USER, "files", "uuid"))).toBe(true)
		expect(first.log.warn).toHaveBeenCalledWith("sign-out: offline items not deleted on sign-out, tried again next start: EBUSY")
		expect(await marker()).toEqual(pendingOf({ users: { [USER]: ["offline"] }, profile: true }))

		const next = setup({ profile: { result: "deleted" } })

		await next.signOut.resume()

		expect(existsSync(at("offline", USER))).toBe(false)
		expect(existsSync(at("offline", OTHER, "files", "uuid"))).toBe(true)
		expect(await marker()).toBeNull()
	})

	it("an unknown user's offline stores not deleted are retried before a sign-in, never the signed-in user's", async () => {
		const first = setup({ failing: new Set([at("offline")]) })

		await first.signOut.signOut(null)

		expect(existsSync(at("offline", USER, "files", "uuid"))).toBe(true)
		expect(first.log.warn).toHaveBeenCalledWith("sign-out: offline items not deleted on sign-out, tried again next start: EBUSY")
		expect(await marker()).toEqual(pendingOf({ profile: true, offline: true }))

		// The next start, USER signed in meanwhile: their store is never touched, the other one cannot go yet.
		const next = setup({ profile: { result: "deleted" }, signedIn: USER, failing: new Set([at("offline", OTHER)]) })

		await next.signOut.resume()
		expect(await marker()).toEqual(pendingOf({ offline: true }))

		// Still failing at USER's sign-in: kept listed, USER's own store untouched.
		await next.signOut.signedIn(USER)
		expect(next.remove).not.toHaveBeenCalledWith(at("offline", USER))
		expect(next.remove).not.toHaveBeenCalledWith(at("offline"))
		expect(await marker()).toEqual(pendingOf({ offline: true }))

		next.failing.delete(at("offline", OTHER))
		await next.signOut.signedIn(USER)
		expect(existsSync(at("offline", OTHER))).toBe(false)
		expect(existsSync(at("offline", USER, "files", "uuid"))).toBe(true)
		expect(await marker()).toBeNull()
	})

	it("a start keeps the signed-in user's offline store while it deletes an unknown user's", async () => {
		await writeFile(at("signOut.pending"), JSON.stringify(pendingOf({ offline: true })))

		const { signOut, remove } = setup({ signedIn: USER })

		await signOut.resume()

		expect(existsSync(at("offline", USER, "files", "uuid"))).toBe(true)
		expect(existsSync(at("offline", OTHER))).toBe(false)
		expect(remove).toHaveBeenCalledExactlyOnceWith(at("offline", OTHER))
		expect(await marker()).toBeNull()
	})

	it("a start with an unreadable vault keeps every offline store and the wipe listed", async () => {
		await writeFile(at("signOut.pending"), JSON.stringify(pendingOf({ offline: true })))

		const { signOut, remove, log } = setup({ signedIn: "unreadable" })

		await signOut.resume()

		expect(remove).not.toHaveBeenCalled()
		expect(existsSync(at("offline", USER, "files", "uuid"))).toBe(true)
		expect(existsSync(at("offline", OTHER, "files", "uuid"))).toBe(true)
		expect(log.warn).toHaveBeenCalledWith("sign-out: offline items not deleted after a sign-out, tried again next start: Error")
		expect(await marker()).toEqual(pendingOf({ offline: true }))
	})

	it("the marker accepts the offline part", async () => {
		await writeFile(at("signOut.pending"), JSON.stringify(pendingOf({ users: { [USER]: ["offline"] }, offline: false })))

		const { signOut, remove } = setup()

		await signOut.resume()

		expect(remove).toHaveBeenCalledExactlyOnceWith(at("offline", USER))
		expect(existsSync(at("offline", USER))).toBe(false)
		expect(existsSync(at("sync-engine", USER, "baseline.db"))).toBe(true)
		expect(await marker()).toBeNull()
	})

	it("forget is told about the offline part", async () => {
		const { signOut, forgotten } = setup({ failing: new Set([at("offline", USER)]) })

		await signOut.signOut(USER)
		expect(forgotten).toEqual([[USER, ["sync", "mounts", "offline"]]])

		await signOut.signedIn(USER)
		expect(forgotten.at(-1)).toEqual([USER, ["offline"]])
	})

	it("signs in with nothing pending without any file access", async () => {
		const { signOut, remove, steps } = setup()

		await signOut.signedIn(USER)

		expect(remove).not.toHaveBeenCalled()
		expect(steps.resetLock).not.toHaveBeenCalled()
		expect(steps.clearLogs).not.toHaveBeenCalled()
		expect(existsSync(at("signOut.pending"))).toBe(false)
	})
})

describe("the browser profile before ready", () => {
	function deps(text: string | null, overrides: Partial<ProfileWipeDeps> = {}) {
		return {
			readMarker: vi.fn(() => text),
			sessionStored: vi.fn(() => false),
			deleteProfile: vi.fn(() => {
				deleteProfileStorage(userData)
			}),
			...overrides
		} satisfies ProfileWipeDeps
	}

	// Every entry the list names, plus what must stay: the app's files and Chromium's own state.
	async function profile(): Promise<string[]> {
		for (const entry of PROFILE_ENTRIES) {
			await mkdir(path.dirname(at(entry)), { recursive: true })

			if (/Cookies|journal|wal|SharedStorage$/.test(entry)) {
				await writeFile(at(entry), "data")
			} else {
				await mkdir(at(entry), { recursive: true })
				await writeFile(at(entry, "data"), "data")
			}
		}

		const kept = ["prefs.json", "migration.json", "Local State", "Preferences", path.join("Network", "Network Persistent State")]

		for (const file of kept) {
			await writeFile(at(file), "{}")
		}

		await seed(OTHER)

		return [...kept, path.join("sync-engine", OTHER, "shell.json"), path.join("mounts", OTHER, "credentials.bin")]
	}

	const DUE = JSON.stringify(pendingOf({ profile: true }))

	it("deletes the storage, cookies and caches of a sign-out, keeping the app's files and Chromium's state", async () => {
		const kept = await profile()

		expect(wipeProfileBeforeReady(deps(DUE))).toEqual({ result: "deleted" })

		for (const entry of PROFILE_ENTRIES) {
			expect(existsSync(at(entry)), entry).toBe(false)
		}

		for (const file of kept) {
			expect(existsSync(at(file)), file).toBe(true)
		}
	})

	it("names localStorage, IndexedDB, OPFS, service workers with Cache Storage, cookies and the caches", () => {
		expect(PROFILE_ENTRIES).toEqual(
			expect.arrayContaining([
				"Local Storage",
				"Session Storage",
				"IndexedDB",
				"File System",
				"Service Worker",
				"Cookies",
				path.join("Network", "Cookies"),
				"Cache",
				"Code Cache",
				"GPUCache"
			])
		)
	})

	it("does nothing without a sign-out listed, nor with an unreadable or invalid marker", async () => {
		for (const text of [null, JSON.stringify(pendingOf({ lock: true })), "{"]) {
			const run = deps(text)

			expect(wipeProfileBeforeReady(run)).toEqual({ result: "not-due" })
			expect(run.deleteProfile).not.toHaveBeenCalled()
		}

		const unreadable = deps(null, {
			readMarker: () => {
				throw Object.assign(new Error("denied"), { code: "EACCES" })
			}
		})

		expect(wipeProfileBeforeReady(unreadable)).toEqual({ result: "not-due" })
		expect(unreadable.deleteProfile).not.toHaveBeenCalled()
	})

	it("keeps the profile of a session stored since the sign-out", () => {
		const run = deps(DUE, { sessionStored: () => true })

		expect(wipeProfileBeforeReady(run)).toEqual({ result: "signed-in" })
		expect(run.deleteProfile).not.toHaveBeenCalled()
	})

	it("reports a Windows-like EBUSY, so the next launch tries again", () => {
		const run = deps(DUE, {
			deleteProfile: () => {
				throw busy()
			}
		})

		expect(wipeProfileBeforeReady(run)).toEqual({ result: "failed", code: "EBUSY" })
	})

	it("tries every entry before it reports the first failure", () => {
		const tried: string[] = []

		expect(() => {
			deleteProfileStorage(userData, target => {
				tried.push(target)

				if (target === at("IndexedDB") || target === at("Cache")) {
					throw busy()
				}
			})
		}).toThrow("resource busy or locked")
		expect(tried).toEqual(PROFILE_ENTRIES.map(entry => at(entry)))
	})
})
