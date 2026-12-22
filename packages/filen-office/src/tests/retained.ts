import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { writeHeapSnapshot } from "node:v8"
import { expect } from "vitest"

// Retention checks that fail where they cannot be reproduced leave a heap snapshot of the moment they failed, in
// FILEN_OFFICE_HEAP_SNAPSHOT_DIR (CI uploads it); nothing is written when the variable is unset or the check passes.

// Writes a heap snapshot named after the running test when `retained` and the directory is set.
export function snapshotIfRetained(retained: boolean): void {
	const dir = process.env["FILEN_OFFICE_HEAP_SNAPSHOT_DIR"]

	if (!retained || dir === undefined || dir === "") return

	const test = (expect.getState().currentTestName ?? "test").replace(/[^\w.-]+/g, "_").slice(0, 160)

	mkdirSync(dir, { recursive: true })
	writeHeapSnapshot(join(dir, `${test}-${String(process.pid)}-${String(Date.now())}.heapsnapshot`))
}

// Expects `ref`'s target collected, with a heap snapshot first when it is not.
export function expectCollected(ref: WeakRef<object>): void {
	snapshotIfRetained(ref.deref() !== undefined)
	expect(ref.deref()).toBeUndefined()
}
