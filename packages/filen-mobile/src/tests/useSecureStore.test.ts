// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockSecureStoreMap, mockEventEmitter, mockMmkvStore } = vi.hoisted(() => {
	process.env["EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY"] = "test-fallback-key-1234567890abcdef"

	class MockEventEmitter {
		private listeners = new Map<string, Set<Function>>()

		subscribe(event: string, handler: Function) {
			if (!this.listeners.has(event)) {
				this.listeners.set(event, new Set())
			}

			this.listeners.get(event)!.add(handler)

			return {
				remove: () => {
					this.listeners.get(event)?.delete(handler)
				}
			}
		}

		emit(event: string, ...args: unknown[]) {
			for (const handler of this.listeners.get(event) || []) {
				handler(...args)
			}
		}

		listenerCount(event: string): number {
			return this.listeners.get(event)?.size ?? 0
		}

		clear() {
			this.listeners.clear()
		}
	}

	return {
		mockSecureStoreMap: new Map<string, unknown>(),
		mockEventEmitter: new MockEventEmitter(),
		mockMmkvStore: new Map<string, string>()
	}
})

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("expo-secure-store", async () => await import("@/tests/mocks/expoSecureStore"))

vi.mock("react-native-mmkv", () => ({
	createMMKV: vi.fn(() => ({
		getString: (key: string) => mockMmkvStore.get(key),
		getBoolean: (key: string) => (mockMmkvStore.has(key) ? mockMmkvStore.get(key) === "true" : undefined),
		set: (key: string, value: string | boolean) => mockMmkvStore.set(key, String(value)),
		remove: (key: string) => mockMmkvStore.delete(key)
	}))
}))

vi.mock("react-native-quick-crypto", async () => await import("@/tests/mocks/reactNativeQuickCrypto"))

vi.mock("@/lib/cache", () => ({
	default: {
		secureStore: {
			get: (key: string) => mockSecureStoreMap.get(key),
			set: (key: string, value: unknown) => mockSecureStoreMap.set(key, value),
			delete: (key: string) => mockSecureStoreMap.delete(key),
			clear: () => mockSecureStoreMap.clear()
		}
	}
}))

vi.mock("@/lib/events", () => ({
	default: mockEventEmitter
}))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

// secureStore.ts imports normalizeFilePathForSdk from @/lib/paths (not @/lib/utils)
vi.mock("@/lib/paths", () => ({
	normalizeFilePathForSdk: (path: string) => path.trim().replace(/^file:\/+/, "/"),
	normalizeFilePathForExpo: (path: string) => `file://${path.trim().replace(/^file:\/+/, "/")}`
}))

import { renderHook, act, waitFor } from "@testing-library/react"
import secureStore, { useSecureStore, setSecureStoreValue, settledSecureStoreValue } from "@/lib/secureStore"
import { fs, File } from "@/tests/mocks/expoFileSystem"
import * as expoSecureStoreMock from "@/tests/mocks/expoSecureStore"

/** Re-initialise the singleton's private fields between tests */
async function resetSecureStore() {
	const s = secureStore as any

	s.readCache = null
	s.initDone = false
	s.encryptionKey = null
	s.available = null
	s.directoriesEnsured = false

	await secureStore.init()
}

/** Holds the next store file write open until release() and counts every one of them. */
function holdFirstFileWrite() {
	const originalWrite = File.prototype.write

	let release!: () => void
	const held = new Promise<void>(resolve => {
		release = resolve
	})

	let writes = 0

	const spy = vi.spyOn(File.prototype, "write").mockImplementation(async function (
		this: File,
		...args: Parameters<typeof originalWrite>
	) {
		writes++

		if (writes === 1) {
			await held
		}

		return originalWrite.apply(this, args)
	})

	return {
		release,
		writes: () => writes,
		restore: () => {
			release()
			spy.mockRestore()
		}
	}
}

/** Drops the in-memory copy, so the value comes from the file. */
async function readFromDisk<T>(key: string): Promise<T | null> {
	;(secureStore as any).readCache = null

	return await secureStore.get<T>(key)
}

beforeEach(async () => {
	fs.clear()
	mockSecureStoreMap.clear()
	mockMmkvStore.clear()
	mockEventEmitter.clear()
	vi.mocked(expoSecureStoreMock.isAvailableAsync).mockResolvedValue(true)
	vi.mocked(expoSecureStoreMock.getItemAsync).mockResolvedValue(null)
	vi.mocked(expoSecureStoreMock.setItemAsync).mockResolvedValue(undefined)

	await resetSecureStore()
})

// ─── SecureStore class ────────────────────────────────────────────────────────

describe("SecureStore", () => {
	describe("set / get round-trip (AES-256-GCM)", () => {
		it("persists a string value and reads it back correctly", async () => {
			await secureStore.set("myKey", "hello world")
			const value = await secureStore.get<string>("myKey")

			expect(value).toBe("hello world")
		})

		it("persists a nested object and reads it back correctly", async () => {
			const obj = { nested: { count: 42, flag: true } }

			await secureStore.set("objKey", obj)
			const value = await secureStore.get<typeof obj>("objKey")

			expect(value).toEqual(obj)
		})

		it("returns null for a key that was never written", async () => {
			const value = await secureStore.get<string>("nonExistent")

			expect(value).toBeNull()
		})

		it("overwrites an existing key", async () => {
			await secureStore.set("key", "first")
			await secureStore.set("key", "second")

			const value = await secureStore.get<string>("key")

			expect(value).toBe("second")
		})

		it("stores multiple keys independently", async () => {
			await secureStore.set("a", "alpha")
			await secureStore.set("b", "beta")

			const a = await secureStore.get<string>("a")
			const b = await secureStore.get<string>("b")

			expect(a).toBe("alpha")
			expect(b).toBe("beta")
		})

		it("round-trips ciphertext via a fresh readCache after a cold read", async () => {
			await secureStore.set("coldKey", "coldValue")

			// Evict the read cache so the next get must decrypt from disk
			const s = secureStore as any

			s.readCache = null

			const value = await secureStore.get<string>("coldKey")

			expect(value).toBe("coldValue")
		})
	})

	describe("SecureStore.remove", () => {
		it("removes a key so get returns null afterwards", async () => {
			await secureStore.set("toRemove", "goodbye")
			await secureStore.remove("toRemove")

			const value = await secureStore.get<string>("toRemove")

			expect(value).toBeNull()
		})

		it("leaves other keys intact after removing one", async () => {
			await secureStore.set("keep", "keepMe")
			await secureStore.set("drop", "dropMe")
			await secureStore.remove("drop")

			const keep = await secureStore.get<string>("keep")
			const drop = await secureStore.get<string>("drop")

			expect(keep).toBe("keepMe")
			expect(drop).toBeNull()
		})

		it("emits secureStoreRemove event with the removed key", async () => {
			await secureStore.set("eventKey", "value")

			const received: string[] = []

			mockEventEmitter.subscribe("secureStoreRemove", (payload: { key: string }) => {
				received.push(payload.key)
			})

			await secureStore.remove("eventKey")

			expect(received).toEqual(["eventKey"])
		})

		it("does not throw when removing a key that does not exist", async () => {
			await expect(secureStore.remove("missingKey")).resolves.toBeUndefined()
		})
	})

	describe("SecureStore.clear", () => {
		it("clears all stored keys so each returns null", async () => {
			await secureStore.set("x", "1")
			await secureStore.set("y", "2")
			await secureStore.clear()

			const x = await secureStore.get<string>("x")
			const y = await secureStore.get<string>("y")

			expect(x).toBeNull()
			expect(y).toBeNull()
		})

		it("clears the in-memory cache map (mockSecureStoreMap becomes empty)", async () => {
			await secureStore.set("z", "3")
			await secureStore.clear()

			expect(mockSecureStoreMap.size).toBe(0)
		})

		it("emits secureStoreClear event", async () => {
			let emitted = false

			mockEventEmitter.subscribe("secureStoreClear", () => {
				emitted = true
			})

			await secureStore.clear()

			expect(emitted).toBe(true)
		})

		it("allows new writes after clear", async () => {
			await secureStore.set("fresh", "new")
			await secureStore.clear()
			await secureStore.set("fresh", "reborn")

			const value = await secureStore.get<string>("fresh")

			expect(value).toBe("reborn")
		})
	})

	describe("SecureStore.subscribeKey", () => {
		it("delivers set for the watched key only", async () => {
			const changes: unknown[] = []
			const unsubscribe = secureStore.subscribeKey("watched", change => changes.push(change))

			await secureStore.set("other", 1)
			await secureStore.set("watched", 2)

			unsubscribe()

			expect(changes).toEqual([{ type: "set", value: 2 }])
		})

		it("delivers removed for a remove of the watched key and for a clear", async () => {
			await secureStore.set("watched", 1)
			await secureStore.set("other", 1)

			const changes: unknown[] = []
			const unsubscribe = secureStore.subscribeKey("watched", change => changes.push(change))

			await secureStore.remove("other")
			await secureStore.remove("watched")
			await secureStore.clear()

			unsubscribe()

			expect(changes).toEqual([{ type: "removed" }, { type: "removed" }])
		})

		it("the returned unsubscribe removes all three listeners", () => {
			const unsubscribe = secureStore.subscribeKey("watched", () => {})

			expect(mockEventEmitter.listenerCount("secureStoreChange")).toBe(1)
			expect(mockEventEmitter.listenerCount("secureStoreRemove")).toBe(1)
			expect(mockEventEmitter.listenerCount("secureStoreClear")).toBe(1)

			unsubscribe()

			expect(mockEventEmitter.listenerCount("secureStoreChange")).toBe(0)
			expect(mockEventEmitter.listenerCount("secureStoreRemove")).toBe(0)
			expect(mockEventEmitter.listenerCount("secureStoreClear")).toBe(0)
		})
	})

	describe("SecureStore.getEncryptionKey — MMKV fallback path", () => {
		it("generates and stores a new key in MMKV when expo-secure-store is unavailable", async () => {
			vi.mocked(expoSecureStoreMock.isAvailableAsync).mockResolvedValue(false)

			await resetSecureStore()

			// A key must be present in MMKV after init runs the MMKV path
			expect(mockMmkvStore.has("encryptionKeyAfu")).toBe(true)

			const storedKey = mockMmkvStore.get("encryptionKeyAfu")

			// 32 random bytes → 64-char hex string
			expect(typeof storedKey).toBe("string")
			expect(storedKey).toHaveLength(64)
		})

		it("reuses an existing MMKV key rather than generating a new one", async () => {
			const existingKey = "a".repeat(64)

			mockMmkvStore.set("encryptionKeyAfu", existingKey)
			vi.mocked(expoSecureStoreMock.isAvailableAsync).mockResolvedValue(false)

			await resetSecureStore()

			// Should not have overwritten the pre-existing key
			expect(mockMmkvStore.get("encryptionKeyAfu")).toBe(existingKey)
		})

		it("can write and read values when using the MMKV fallback encryption key", async () => {
			vi.mocked(expoSecureStoreMock.isAvailableAsync).mockResolvedValue(false)

			await resetSecureStore()

			await secureStore.set("fallbackKey", "fallbackValue")
			const value = await secureStore.get<string>("fallbackKey")

			expect(value).toBe("fallbackValue")
		})
	})

	describe("SecureStore.read — readCache fast path", () => {
		it("returns cached result on a second concurrent read without going to disk twice", async () => {
			await secureStore.set("cacheKey", "cacheValue")

			// Evict the read cache to force an initial disk read
			const s = secureStore as any

			s.readCache = null

			// Two concurrent reads — the second should hit the cache set by the first
			const [a, b] = await Promise.all([secureStore.get<string>("cacheKey"), secureStore.get<string>("cacheKey")])

			expect(a).toBe("cacheValue")
			expect(b).toBe("cacheValue")
		})
	})

	describe("SecureStore.write — atomic backup/restore on failure", () => {
		it("restores the backup file when tmpFile.move() throws before promotion", async () => {
			// Seed an existing store file
			await secureStore.set("beforeCrash", "safe")

			const s = secureStore as any

			s.readCache = null

			// Read the file bytes so we know what "safe" looks like on disk
			const storeUri = secureStore.secureStoreFile.uri
			const { fs: rawFs } = await import("@/tests/mocks/expoFileSystem")
			const originalBytes = rawFs.get(storeUri)

			expect(originalBytes).toBeDefined()

			// Intercept the FileSystem module to make the SECOND move() call (tmp→dest) throw
			// after the FIRST (dest→backup) has succeeded.
			const { File } = await import("@/tests/mocks/expoFileSystem")
			const originalMove = File.prototype.move

			let moveCallCount = 0

			File.prototype.move = function (...args: Parameters<typeof originalMove>) {
				moveCallCount++

				if (moveCallCount === 2) {
					// Restore the original method before throwing so cleanup code can use it
					File.prototype.move = originalMove

					throw new Error("simulated disk full")
				}

				return originalMove.apply(this, args)
			}

			// The write should throw
			await expect(secureStore.set("newKey", "newValue")).rejects.toThrow("simulated disk full")

			// Restore move() in all cases
			File.prototype.move = originalMove

			// The original file must still exist and have the original content
			const restoredBytes = rawFs.get(storeUri)

			expect(restoredBytes).toBeDefined()
			expect(restoredBytes).toEqual(originalBytes)
		})
	})

	describe("SecureStore.init — emits secureStoreChange for each persisted key", () => {
		it("emits secureStoreChange for every key stored on disk before init runs", async () => {
			// Write keys using an already-initialised instance
			await secureStore.set("initKeyA", "valueA")
			await secureStore.set("initKeyB", "valueB")

			// Preserve the encryption key so the re-init can decrypt the existing file
			const s = secureStore as any
			const preservedKey = s.encryptionKey

			// Collect events emitted by a fresh init (subscribe BEFORE clearing initDone)
			const received: Array<{ key: string; value: unknown }> = []

			mockEventEmitter.subscribe("secureStoreChange", (payload: { key: string; value: unknown }) => {
				received.push(payload)
			})

			// Reset init state but keep the encryption key so the encrypted file can be decrypted
			s.readCache = null
			s.initDone = false
			// Preserve encryptionKey so decrypt succeeds with the same key
			s.encryptionKey = preservedKey

			await secureStore.init()

			const keyMap = Object.fromEntries(received.map(e => [e.key, e.value]))

			expect(keyMap["initKeyA"]).toBe("valueA")
			expect(keyMap["initKeyB"]).toBe("valueB")
		})
	})
})

// ─── useSecureStore hook ──────────────────────────────────────────────────────

describe("useSecureStore", () => {
	describe("initial state", () => {
		it("returns initialValue when cache is empty", () => {
			const { result } = renderHook(() => useSecureStore("testKey", "default"))

			expect(result.current[0]).toBe("default")
		})

		it("returns cached value when cache has data", () => {
			mockSecureStoreMap.set("testKey", "cached")

			const { result } = renderHook(() => useSecureStore("testKey", "default"))

			expect(result.current[0]).toBe("cached")
		})
	})

	describe("retrieve() on mount hydrates state from disk", () => {
		it("updates hook state with value stored in SecureStore after mount", async () => {
			// Store a value before the hook mounts (disk, not just in-memory cache map)
			await secureStore.set("diskKey", "diskValue")

			// Ensure the cache map does NOT have the value so it must come from disk
			mockSecureStoreMap.delete("diskKey")

			const { result } = renderHook(() => useSecureStore("diskKey", "missing"))

			await waitFor(() => {
				expect(result.current[0]).toBe("diskValue")
			})
		})
	})

	describe("set", () => {
		it("updates state with a direct value", async () => {
			const { result } = renderHook(() => useSecureStore("testKey", "initial"))

			act(() => {
				result.current[1]("updated")
			})

			await waitFor(() => {
				expect(result.current[0]).toBe("updated")
			})
		})

		it("updates state with a function updater", async () => {
			const { result } = renderHook(() => useSecureStore("counter", 0))

			act(() => {
				result.current[1](prev => prev + 1)
			})

			await waitFor(() => {
				expect(result.current[0]).toBe(1)
			})
		})

		it("sequential function updaters see each other's values via lastValueRef", async () => {
			const { result } = renderHook(() => useSecureStore("counter", 0))

			act(() => {
				result.current[1](prev => prev + 1)
				result.current[1](prev => prev + 1)
				result.current[1](prev => prev + 1)
			})

			await waitFor(() => {
				expect(result.current[0]).toBe(3)
			})
		})

		it("persists value to secureStore", async () => {
			const { result } = renderHook(() => useSecureStore("testKey", "initial"))

			act(() => {
				result.current[1]("persisted")
			})

			await waitFor(async () => {
				const stored = await secureStore.get<string>("testKey")

				expect(stored).toBe("persisted")
			})
		})

		it("does not update state when setting the same value", async () => {
			mockSecureStoreMap.set("testKey", "same")

			const renderCount = { value: 0 }
			const { result } = renderHook(() => {
				renderCount.value++

				return useSecureStore("testKey", "same")
			})

			const countBefore = renderCount.value

			act(() => {
				result.current[1]("same")
			})

			expect(renderCount.value).toBe(countBefore)
		})
	})

	describe("event propagation", () => {
		it("updates state when secureStoreChange event fires for matching key", async () => {
			const { result } = renderHook(() => useSecureStore("testKey", "initial"))

			act(() => {
				mockEventEmitter.emit("secureStoreChange", { key: "testKey", value: "external" })
			})

			expect(result.current[0]).toBe("external")
		})

		it("ignores secureStoreChange events for different keys", () => {
			const { result } = renderHook(() => useSecureStore("testKey", "initial"))

			act(() => {
				mockEventEmitter.emit("secureStoreChange", { key: "otherKey", value: "nope" })
			})

			expect(result.current[0]).toBe("initial")
		})

		it("resets to initialValue on secureStoreRemove for matching key", () => {
			mockSecureStoreMap.set("testKey", "stored")

			const { result } = renderHook(() => useSecureStore("testKey", "default"))

			expect(result.current[0]).toBe("stored")

			act(() => {
				mockEventEmitter.emit("secureStoreRemove", { key: "testKey" })
			})

			expect(result.current[0]).toBe("default")
		})

		it("resets to initialValue on secureStoreClear", () => {
			mockSecureStoreMap.set("testKey", "stored")

			const { result } = renderHook(() => useSecureStore("testKey", "default"))

			expect(result.current[0]).toBe("stored")

			act(() => {
				mockEventEmitter.emit("secureStoreClear")
			})

			expect(result.current[0]).toBe("default")
		})

		it("propagates changes from secureStore.set to hook state", async () => {
			const { result } = renderHook(() => useSecureStore("testKey", "initial"))

			await act(async () => {
				await secureStore.set("testKey", "fromClass")
			})

			expect(result.current[0]).toBe("fromClass")
		})
	})

	describe("cleanup", () => {
		it("unsubscribes from events on unmount — listener is no longer called after unmount", () => {
			const { result, unmount } = renderHook(() => useSecureStore("testKey", "initial"))

			// Verify subscription is working before unmount
			act(() => {
				mockEventEmitter.emit("secureStoreChange", { key: "testKey", value: "beforeUnmount" })
			})

			expect(result.current[0]).toBe("beforeUnmount")

			// Count listeners before unmount
			const listenerCountBefore = mockEventEmitter.listenerCount("secureStoreChange")

			unmount()

			// The listener must have been removed — listener count drops
			const listenerCountAfter = mockEventEmitter.listenerCount("secureStoreChange")

			expect(listenerCountAfter).toBe(listenerCountBefore - 1)
		})

		it("unsubscribes from all three event types on unmount", () => {
			const countBefore = {
				secureStoreChange: mockEventEmitter.listenerCount("secureStoreChange"),
				secureStoreRemove: mockEventEmitter.listenerCount("secureStoreRemove"),
				secureStoreClear: mockEventEmitter.listenerCount("secureStoreClear")
			}

			const { unmount } = renderHook(() => useSecureStore("testKey", "initial"))

			// After mount, counts must have increased by 1 for each event type
			expect(mockEventEmitter.listenerCount("secureStoreChange")).toBe(countBefore.secureStoreChange + 1)
			expect(mockEventEmitter.listenerCount("secureStoreRemove")).toBe(countBefore.secureStoreRemove + 1)
			expect(mockEventEmitter.listenerCount("secureStoreClear")).toBe(countBefore.secureStoreClear + 1)

			unmount()

			// After unmount, counts must be back to what they were before mount
			expect(mockEventEmitter.listenerCount("secureStoreChange")).toBe(countBefore.secureStoreChange)
			expect(mockEventEmitter.listenerCount("secureStoreRemove")).toBe(countBefore.secureStoreRemove)
			expect(mockEventEmitter.listenerCount("secureStoreClear")).toBe(countBefore.secureStoreClear)
		})

		it("isLocalUpdateRef guard: external secureStoreChange is ignored while set() is in flight", async () => {
			const { result } = renderHook(() => useSecureStore("testKey", "initial"))

			// Start the async set but don't await it yet
			let resolveSet!: () => void
			const setBarrier = new Promise<void>(resolve => {
				resolveSet = resolve
			})

			// Intercept secureStore.set so we can pause it mid-flight
			const originalSet = secureStore.set.bind(secureStore)
			const setMock = vi.spyOn(secureStore, "set").mockImplementationOnce(async (key, value) => {
				await setBarrier
				await originalSet(key, value)
			})

			// Kick off the set — this will be paused at setBarrier
			act(() => {
				result.current[1]("localValue")
			})

			// While set() is paused, fire an external event for the same key
			act(() => {
				mockEventEmitter.emit("secureStoreChange", { key: "testKey", value: "externalValue" })
			})

			// Unblock the set
			resolveSet()

			await waitFor(() => {
				// The local value must win; the external event was suppressed by isLocalUpdateRef
				expect(result.current[0]).toBe("localValue")
			})

			setMock.mockRestore()
		})
	})

	describe("flush mutex — shared semaphore across hook instances", () => {
		it("serializes concurrent sets from two hook instances sharing the same key", async () => {
			const order: string[] = []

			const { result: hook1 } = renderHook(() => useSecureStore("sharedKey", ""))
			const { result: hook2 } = renderHook(() => useSecureStore("sharedKey", ""))

			// Both hooks fire a set at the same time; the mutex must serialize them.
			// We capture the persisted value after both finish — it must be one of the two inputs.
			await act(async () => {
				hook1.current[1]("fromHook1")
				hook2.current[1]("fromHook2")
			})

			await waitFor(async () => {
				const stored = await secureStore.get<string>("sharedKey")

				// The final value must be exactly one of the two; no corruption/mix.
				expect(["fromHook1", "fromHook2"]).toContain(stored)
				order.push(stored as string)
			})

			// Both hooks must reflect the same final value (shared state)
			expect(hook1.current[0]).toBe(hook2.current[0])
		})

		// Regression: two hook instances bound to the SAME key, each running a functional
		// set() that mutates a different field of the shared object. Under the old logic the loser's
		// merge base was its STALE optimistic lastValueRef (its self-echo suppression flag dropped the
		// winner's secureStoreChange echo), so the loser computed from the pre-winner base and silently
		// clobbered the winner's field. The functional set must re-read the freshest persisted value as
		// its merge base so the two writes compose instead of one overwriting the other.
		it("does not lose a concurrent cross-instance update: overlapping functional sets compose", async () => {
			type Config = { a: boolean; b: boolean }

			const initial: Config = { a: false, b: false }

			const { result: hook1 } = renderHook(() => useSecureStore<Config>("cu06Key", initial))
			const { result: hook2 } = renderHook(() => useSecureStore<Config>("cu06Key", initial))

			// Both instances fire overlapping functional sets in the same tick — instance 1 flips `a`,
			// instance 2 flips `b`. The shared per-key flush mutex serializes the writes (1 then 2);
			// the bug is that instance 2's merge base would be stale, dropping instance 1's `a: true`.
			await act(async () => {
				hook1.current[1](prev => ({ ...prev, a: true }))
				hook2.current[1](prev => ({ ...prev, b: true }))
			})

			await waitFor(async () => {
				const stored = await secureStore.get<Config>("cu06Key")

				// Both fields must survive — neither write may clobber the other.
				expect(stored).toEqual({ a: true, b: true })
			})

			// Both hooks must converge on the fully-merged value.
			expect(hook1.current[0]).toEqual({ a: true, b: true })
			expect(hook2.current[0]).toEqual({ a: true, b: true })
		})
	})

	describe("overlapping local sets", () => {
		it("shows a direct value at once while an earlier write is held open, and never goes back", async () => {
			const rendered: string[] = []
			const { result } = renderHook(() => {
				const [value, setValue] = useSecureStore("draft", "")

				rendered.push(value)

				return [value, setValue] as const
			})

			await act(async () => {
				await settledSecureStoreValue("draft")
			})

			const disk = holdFirstFileWrite()

			try {
				await act(async () => {
					result.current[1]("a")
				})

				await vi.waitFor(() => expect(disk.writes()).toBe(1))

				act(() => {
					result.current[1]("ab")
				})

				expect(result.current[0]).toBe("ab")

				// Two more turns of the queue: the echo of a middle write must not come back either.
				act(() => {
					setSecureStoreValue("draft", "external")
					result.current[1]("abc")
				})

				expect(result.current[0]).toBe("abc")

				await act(async () => {
					disk.release()

					await settledSecureStoreValue("draft")
				})
			} finally {
				disk.restore()
			}

			expect(rendered.filter((value, index) => value !== rendered[index - 1])).toEqual(["", "a", "ab", "abc"])
			expect(await readFromDisk("draft")).toBe("abc")
		})

		it("a mount-time read that finishes late does not replace a value set meanwhile", async () => {
			await secureStore.set("draft", "persisted")

			mockSecureStoreMap.delete("draft")

			const { result } = renderHook(() => useSecureStore("draft", ""))

			act(() => {
				result.current[1]("typed")
			})

			const rendered = [result.current[0]]

			await act(async () => {
				await settledSecureStoreValue("draft")
			})

			rendered.push(result.current[0])

			expect(rendered).toEqual(["typed", "typed"])
			expect(await readFromDisk("draft")).toBe("typed")
		})

		it("a functional update that runs after a later direct set does not replace it", async () => {
			const rendered: number[] = []
			const { result } = renderHook(() => {
				const [value, setValue] = useSecureStore("counter", 0)

				rendered.push(value)

				return [value, setValue] as const
			})

			await act(async () => {
				result.current[1](prev => prev + 1)
				result.current[1](10)

				await settledSecureStoreValue("counter")
			})

			expect(result.current[0]).toBe(10)
			expect(rendered).not.toContain(1)
			expect(await readFromDisk("counter")).toBe(10)
		})

		it("a functional update after a direct set builds on the direct value", async () => {
			const { result } = renderHook(() => useSecureStore("counter", 0))

			await act(async () => {
				result.current[1](10)
				result.current[1](prev => prev + 1)
				result.current[1](prev => prev + 1)

				await settledSecureStoreValue("counter")
			})

			expect(result.current[0]).toBe(12)
			expect(await readFromDisk("counter")).toBe(12)
		})

		it("a failed write keeps the shown value and lets later external changes through", async () => {
			const { result } = renderHook(() => useSecureStore("draft", ""))
			const setMock = vi.spyOn(secureStore, "set").mockRejectedValueOnce(new Error("disk full"))

			await act(async () => {
				result.current[1]("typed")

				await settledSecureStoreValue("draft")
			})

			setMock.mockRestore()

			expect(result.current[0]).toBe("typed")

			await act(async () => {
				await secureStore.set("draft", "external")
			})

			expect(result.current[0]).toBe("external")
		})

		it("writes only the newest of the direct values queued behind a running write", async () => {
			const { result } = renderHook(() => useSecureStore("draft", ""))

			await act(async () => {
				await settledSecureStoreValue("draft")
			})

			const disk = holdFirstFileWrite()

			try {
				await act(async () => {
					result.current[1]("1")
				})

				await vi.waitFor(() => expect(disk.writes()).toBe(1))

				act(() => {
					for (let i = 2; i <= 20; i++) {
						result.current[1](String(i))
					}
				})

				expect(result.current[0]).toBe("20")

				await act(async () => {
					disk.release()

					await settledSecureStoreValue("draft")
				})

				expect(disk.writes()).toBe(2)
			} finally {
				disk.restore()
			}

			expect(result.current[0]).toBe("20")
			expect(await readFromDisk("draft")).toBe("20")
		})

		it("keeps a direct write that something else on the key is queued behind", async () => {
			const { result: hook1 } = renderHook(() => useSecureStore("draft", ""))
			const { result: hook2 } = renderHook(() => useSecureStore("draft", ""))
			const written: unknown[] = []

			mockEventEmitter.subscribe("secureStoreChange", (payload: { value: unknown }) => {
				written.push(payload.value)
			})

			let settled: string | null = null

			await act(async () => {
				hook1.current[1]("a")
				hook2.current[1]("b")
				hook1.current[1]("c")
				setSecureStoreValue("draft", "d")
				hook1.current[1]("e")
				hook1.current[1](prev => `${prev}f`)
				hook1.current[1]("g")

				const read = settledSecureStoreValue<string>("draft")

				hook1.current[1]("h")

				settled = await read

				await settledSecureStoreValue("draft")
			})

			expect(written).toEqual(["a", "b", "c", "d", "e", "ef", "g", "h"])
			expect(settled).toBe("g")
			expect(hook1.current[0]).toBe("h")
			expect(hook2.current[0]).toBe("h")
		})
	})

	describe("setSecureStoreValue", () => {
		it("persists the value and delivers it to hook instances on the key", async () => {
			const { result } = renderHook(() => useSecureStore("writerKey", "initial"))

			await act(async () => {
				setSecureStoreValue("writerKey", "fromWriter")
			})

			await waitFor(() => {
				expect(result.current[0]).toBe("fromWriter")
			})

			expect(await secureStore.get<string>("writerKey")).toBe("fromWriter")
		})

		it("queues behind a hook set on the same key, so the later call wins", async () => {
			const { result: writer } = renderHook(() => useSecureStore("writerKey", ""))
			const { result: observer } = renderHook(() => useSecureStore("writerKey", ""))

			await act(async () => {
				writer.current[1]("fromHook")
				setSecureStoreValue("writerKey", "fromWriter")
			})

			await waitFor(async () => {
				expect(await secureStore.get<string>("writerKey")).toBe("fromWriter")
			})

			await waitFor(() => {
				expect(observer.current[0]).toBe("fromWriter")
			})
		})
	})
})
