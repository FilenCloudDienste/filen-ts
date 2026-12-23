import { beforeEach, describe, expect, it, vi } from "vitest"
import type { File } from "@filen/sdk-rs"
import { USER_DICTIONARY_FILE_NAME, addUserWord, emptyUserDictionary, serializeUserDictionary } from "@filen/spellcheck"
import { driveFile } from "@/tests/support/videoDrive"

// A document's checks and the user dictionary: the first one waits for the words, later ones neither wait for the
// file nor read it ahead of the store's own schedule.
const OFFICE = "00000000-0000-4000-8000-0000000000f1"

const { listDirectory, downloadFileBytes, hostCheck } = vi.hoisted(() => ({
	listDirectory: vi.fn<() => Promise<{ files: File[] }>>(),
	downloadFileBytes: vi.fn<() => Promise<Uint8Array>>(),
	hostCheck: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listDirectory, downloadFileBytes } }))
vi.mock("@/lib/sdk/socket", () => ({ registerSocketHandler: () => () => undefined }))
vi.mock("@/lib/dotFilen", () => ({
	dotFilenSubdirUuid: () => OFFICE,
	findDotFilenSubdir: () => Promise.resolve(OFFICE),
	getDotFilenSubdir: () => Promise.resolve(OFFICE),
	noteDotFilenFile: () => undefined,
	onDotFilenSubdirForgotten: () => () => undefined
}))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild: () => undefined }))
vi.mock("@/features/spellcheck/workers/spellcheck.worker.ts?worker", () => ({ default: vi.fn() }))
vi.mock("@filen/spellcheck/host", () => ({
	SpellcheckHost: class {
		setUserWords = vi.fn()
		check = hostCheck
	}
}))

const text = serializeUserDictionary(addUserWord(emptyUserDictionary(), "zorp", 5))

// Each test is a new page: nothing followed yet.
async function newPage() {
	vi.resetModules()

	const { documentSpellingChecker } = await import("@/features/spellcheck/lib/spellcheck")
	const { userDictionary } = await import("@/features/spellcheck/lib/userDictionary")

	return { check: (word: string) => documentSpellingChecker.check("en-US", [word]), userDictionary }
}

beforeEach(() => {
	listDirectory.mockReset()
	listDirectory.mockResolvedValue({
		files: [
			driveFile(OFFICE, USER_DICTIONARY_FILE_NAME, { uuid: "00000000-0000-4000-8000-000000000001", timestamp: 1, size: text.length })
		]
	})
	downloadFileBytes.mockReset()
	downloadFileBytes.mockImplementation(() => Promise.resolve(new TextEncoder().encode(text)))
})

function offline(): Promise<never> {
	return new Promise((_, reject) => setTimeout(reject, 1_400, new Error("offline")))
}

describe("the user's words while checking a document", () => {
	it("are read before the first verdict and not awaited again while the file can't be read", async () => {
		const { check, userDictionary } = await newPage()

		await check("one")
		expect(userDictionary.words()).toEqual(["zorp"])
		expect(listDirectory).toHaveBeenCalledTimes(1)

		vi.useFakeTimers()

		try {
			listDirectory.mockImplementation(offline)
			userDictionary.markStale()

			// A new word every two seconds for 14 s. Reads: after 0.5 s, then 5 s after that one failed (at 6.9 s).
			for (let i = 0; i < 7; i++) {
				const settled = vi.fn()

				void check(`word${String(i)}`).then(settled)
				await vi.advanceTimersByTimeAsync(1)
				expect(settled).toHaveBeenCalledTimes(1)
				await vi.advanceTimersByTimeAsync(1_999)
			}

			expect(listDirectory).toHaveBeenCalledTimes(3)
		} finally {
			vi.useRealTimers()
		}
	})

	it("are read by the first check when an earlier read failed or went stale while nobody listened", async () => {
		const failed = await newPage()

		listDirectory.mockRejectedValueOnce(new Error("offline"))
		await expect(failed.userDictionary.load()).rejects.toThrow("offline")
		await failed.check("one")
		expect(failed.userDictionary.words()).toEqual(["zorp"])

		const stale = await newPage()

		await stale.userDictionary.load()
		stale.userDictionary.markStale()
		listDirectory.mockClear()
		await stale.check("one")
		expect(listDirectory).toHaveBeenCalledTimes(1)
	})
})
