import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockAtomicWrite } = vi.hoisted(() => ({
	mockAtomicWrite: vi.fn()
}))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// fsAtomic pulls in expo-crypto and the tmp helpers; the mock keeps its contract: the destination ends up holding
// exactly the payload.
vi.mock("@/lib/fsAtomic", () => ({
	atomicWrite: mockAtomicWrite
}))

// fileProvider is imported only for AUTH_FILE; its native and auth dependencies stay out of the test.
vi.mock("@/lib/auth", () => ({ default: {} }))
vi.mock("@/lib/secureStore", () => ({ default: {} }))
vi.mock("@/features/settings/biometric", () => ({ BIOMETRIC_SECURE_STORE_KEY: "biometric" }))
vi.mock("@/features/settings/authFileKey", () => ({}))
vi.mock("@/modules/file-provider-domain", () => ({}))

import { fs } from "@/tests/mocks/expoFileSystem"
import { TransferSidecar, TRANSFERS_FILE, parseTransfersFile } from "@/features/settings/transferSidecar"
import { AUTH_FILE } from "@/features/settings/fileProvider"

function writeThrough(file: { exists: boolean; delete: () => void; create: () => void; writeSync: (data: string) => void }, data: string) {
	if (file.exists) {
		file.delete()
	}

	file.create()
	file.writeSync(data)

	return file
}

function fileContents(): unknown {
	return TRANSFERS_FILE.exists ? JSON.parse(TRANSFERS_FILE.textSync()) : null
}

describe("transferSidecar", () => {
	beforeEach(() => {
		fs.clear()
		mockAtomicWrite.mockReset()
		mockAtomicWrite.mockImplementation(writeThrough)
	})

	it("sits beside auth.json, where the providers look", () => {
		expect(TRANSFERS_FILE.parentDirectory.uri).toBe(AUTH_FILE.parentDirectory.uri)
		expect(TRANSFERS_FILE.name).toBe("transfers.json")
	})

	it("writes {maxConcurrentFiles} and skips a write when the file already holds the value", () => {
		const sidecar = new TransferSidecar()

		sidecar.write(3)

		expect(fileContents()).toEqual({ maxConcurrentFiles: 3 })

		sidecar.write(3)

		expect(mockAtomicWrite).toHaveBeenCalledTimes(1)

		sidecar.write(0)

		expect(fileContents()).toEqual({ maxConcurrentFiles: 0 })
		expect(mockAtomicWrite).toHaveBeenCalledTimes(2)
	})

	it("reads an existing file once and does not rewrite the same value in a new process", () => {
		writeThrough(TRANSFERS_FILE, JSON.stringify({ maxConcurrentFiles: 5 }))

		const sidecar = new TransferSidecar()

		sidecar.write(5)
		sidecar.write(5)

		expect(mockAtomicWrite).not.toHaveBeenCalled()
	})

	it("rewrites an unusable file", () => {
		writeThrough(TRANSFERS_FILE, "{not json")

		new TransferSidecar().write(3)

		expect(fileContents()).toEqual({ maxConcurrentFiles: 3 })
	})

	it("retries after a failed write instead of assuming it landed", () => {
		const sidecar = new TransferSidecar()

		mockAtomicWrite.mockImplementationOnce(() => {
			throw new Error("disk full")
		})

		expect(() => sidecar.write(2)).not.toThrow()
		expect(TRANSFERS_FILE.exists).toBe(false)

		sidecar.write(2)

		expect(fileContents()).toEqual({ maxConcurrentFiles: 2 })
	})

	it("deletes the file on clear (logout), and writes again afterwards", async () => {
		const sidecar = new TransferSidecar()

		sidecar.write(1)
		await sidecar.clear()

		expect(TRANSFERS_FILE.exists).toBe(false)

		await sidecar.clear()

		sidecar.write(1)

		expect(fileContents()).toEqual({ maxConcurrentFiles: 1 })
	})

	it("parses only whole non-negative caps", () => {
		expect(parseTransfersFile('{"maxConcurrentFiles":0}')).toBe(0)
		expect(parseTransfersFile('{"maxConcurrentFiles":10}')).toBe(10)
		expect(parseTransfersFile('{"maxConcurrentFiles":-1}')).toBeNull()
		expect(parseTransfersFile('{"maxConcurrentFiles":1.5}')).toBeNull()
		expect(parseTransfersFile('{"maxConcurrentFiles":"3"}')).toBeNull()
		expect(parseTransfersFile("null")).toBeNull()
		expect(parseTransfersFile("")).toBeNull()
	})
})
