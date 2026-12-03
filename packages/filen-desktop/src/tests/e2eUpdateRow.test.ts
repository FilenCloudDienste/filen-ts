import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { BUSY_DIR, busyMissing, busyPhaseOf, writeBusyTree } from "../../scripts/ci/e2e/chains/updateRowCheck.ts"
import { localSnapshot, type Snapshot, type SnapshotNode } from "../../scripts/ci/e2e/snapshot.ts"

const file = (sha256: string, size = 4096): SnapshotNode => ({ kind: "file", size, sha256, identity: "1@1" })
const dir: SnapshotNode = { kind: "dir", size: 0, sha256: null, identity: null }

describe("P18 busy pull", () => {
	const dirs: string[] = []

	afterEach(() => {
		for (const created of dirs.splice(0)) {
			rmSync(created, { recursive: true, force: true })
		}
	})

	it("writes every busy file inside one directory, so one cloud move brings them all in", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "filen-e2e-p18-"))

		dirs.push(root)
		writeBusyTree(root)

		const snapshot = await localSnapshot(root)
		const files = [...snapshot].filter(([, node]) => node.kind === "file")

		expect([...snapshot.keys()].every(relPath => relPath === BUSY_DIR || relPath.startsWith(`${BUSY_DIR}/`))).toBe(true)
		expect(files).toHaveLength(1001)
		expect(files.filter(([, node]) => node.size === 4096)).toHaveLength(1000)
		expect(files.filter(([, node]) => node.size === 50 * 1024 * 1024)).toHaveLength(1)
	})

	it("busyMissing names the staged files the pair lacks or holds with other bytes", () => {
		const expected: Snapshot = new Map([
			[BUSY_DIR, dir],
			[`${BUSY_DIR}/0000.bin`, file("a")],
			[`${BUSY_DIR}/0001.bin`, file("b")],
			[`${BUSY_DIR}/0002.bin`, file("c")],
			[`${BUSY_DIR}/large.bin`, file("d", 10)]
		])
		const local: Snapshot = new Map([
			["media", dir],
			["media/blob.bin", file("z")],
			[`${BUSY_DIR}/0000.bin`, file("a")],
			[`${BUSY_DIR}/0001.bin`, file("other")],
			[`${BUSY_DIR}/large.bin`, file("d", 4)]
		])

		expect(busyMissing(expected, local)).toEqual([`${BUSY_DIR}/0001.bin`, `${BUSY_DIR}/0002.bin`, `${BUSY_DIR}/large.bin`])
		expect(
			busyMissing(
				expected,
				new Map([
					...local,
					[`${BUSY_DIR}/0001.bin`, file("b")],
					[`${BUSY_DIR}/0002.bin`, file("c")],
					[`${BUSY_DIR}/large.bin`, file("d", 10)]
				])
			)
		).toEqual([])
	})

	it("busyMissing counts a directory where a file belongs as missing", () => {
		const expected: Snapshot = new Map([[`${BUSY_DIR}/0000.bin`, file("a")]])

		expect(busyMissing(expected, new Map([[`${BUSY_DIR}/0000.bin`, dir]]))).toEqual([`${BUSY_DIR}/0000.bin`])
	})

	it("busyPhaseOf takes a pass syncing or waiting for the cloud, nothing else", () => {
		expect(busyPhaseOf(["idle", "syncing"])).toBe("syncing")
		expect(busyPhaseOf(["waitingForCloud", "idle"])).toBe("waitingForCloud")
		expect(busyPhaseOf(["idle", "indexing", "paused", "offline", "error"])).toBeUndefined()
		expect(busyPhaseOf([])).toBeUndefined()
	})
})
