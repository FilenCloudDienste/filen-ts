import type { Dir, ParentUuid } from "@filen/sdk-rs"
import { describe, expect, it, vi } from "vitest"
import { remoteRootGone, remoteRootRefusal } from "../native/rootCheck.ts"
import { fakeSdk, REMOTE_ROOT, sdkError } from "./nativeFakes.ts"

const ACCOUNT_ROOT = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b"

function dirWith(parent: ParentUuid): Dir {
	return {
		uuid: REMOTE_ROOT,
		parent,
		color: { tag: "Default" },
		timestamp: 3n,
		favorited: false,
		meta: { tag: "Encrypted", inner: ["x"] }
	} as Dir
}

function client(result: () => Promise<Dir | undefined>) {
	return { getDirOptional: vi.fn(result), root: () => ({ uuid: ACCOUNT_ROOT }) }
}

describe("remoteRootGone", () => {
	it("reads a root that is gone or in the trash as gone, one elsewhere as present, and a failed check as unknown", async () => {
		expect(
			await remoteRootGone(
				client(() => Promise.resolve(undefined)),
				REMOTE_ROOT
			)
		).toBe(true)
		expect(
			await remoteRootGone(
				client(() => Promise.resolve(dirWith({ tag: "Trash", inner: ["t"] }))),
				REMOTE_ROOT
			)
		).toBe(true)
		expect(
			await remoteRootGone(
				client(() => Promise.resolve(dirWith({ tag: "Uuid", inner: ["p"] }))),
				REMOTE_ROOT
			)
		).toBe(false)
		expect(
			await remoteRootGone(
				client(() => Promise.reject(sdkError(fakeSdk.ErrorKind.Reqwest))),
				REMOTE_ROOT
			)
		).toBeNull()
	})

	it("asks for the root by its uuid", async () => {
		const checked = client(() => Promise.resolve(undefined))

		await remoteRootGone(checked, REMOTE_ROOT)
		expect(checked.getDirOptional).toHaveBeenCalledWith(REMOTE_ROOT)
	})

	it("never reads a whole-drive pair's root as gone, nor asks for it", async () => {
		const checked = client(() => Promise.resolve(undefined))

		expect(await remoteRootGone(checked, ACCOUNT_ROOT)).toBe(false)
		expect(await remoteRootGone(checked, ACCOUNT_ROOT.toUpperCase())).toBe(false)
		expect(checked.getDirOptional).not.toHaveBeenCalled()
	})
})

// A tree: ACCOUNT_ROOT > A > B > C, and T in the trash.
const A = "a0000000-0000-0000-0000-000000000000"
const B = "b0000000-0000-0000-0000-000000000000"
const C = "c0000000-0000-0000-0000-000000000000"
const T = "d0000000-0000-0000-0000-000000000000"

function tree() {
	const parents = new Map<string, ParentUuid>([
		[A, { tag: "Uuid", inner: [ACCOUNT_ROOT] }],
		[B, { tag: "Uuid", inner: [A] }],
		[C, { tag: "Uuid", inner: [B] }],
		[T, { tag: "Trash", inner: ["t"] }]
	])

	return {
		getDirOptional: vi.fn((uuid: string) => {
			const parent = parents.get(uuid)

			return Promise.resolve(parent === undefined ? undefined : { ...dirWith(parent), uuid })
		}),
		root: () => ({ uuid: ACCOUNT_ROOT })
	}
}

describe("remoteRootRefusal", () => {
	const treeClient = tree

	it("refuses what the engine's add would: a directory gone or trashed, or one another pair's has, holds or sits in", async () => {
		expect(await remoteRootRefusal(treeClient(), REMOTE_ROOT, [])).toBe("remoteRootMissing")
		expect(await remoteRootRefusal(treeClient(), T, [])).toBe("remoteRootMissing")
		expect(await remoteRootRefusal(treeClient(), B, [B.toUpperCase()])).toBe("remoteRootInUse")
		expect(await remoteRootRefusal(treeClient(), C, [A])).toBe("remoteRootNested")
		expect(await remoteRootRefusal(treeClient(), B, [ACCOUNT_ROOT])).toBe("remoteRootNested")
		expect(await remoteRootRefusal(treeClient(), A, [C])).toBe("remoteRootContains")
		expect(await remoteRootRefusal(treeClient(), ACCOUNT_ROOT, [C])).toBe("remoteRootContains")
	})

	it("passes a free directory, passing over another pair's root that is gone", async () => {
		expect(await remoteRootRefusal(treeClient(), B, [])).toBeNull()
		expect(await remoteRootRefusal(treeClient(), B, [REMOTE_ROOT])).toBeNull()
		expect(await remoteRootRefusal(treeClient(), C, [T])).toBeNull()
	})

	it("asks nothing more of the server than the walk needs, and lets a failed read through as a failure", async () => {
		const free = treeClient()

		await remoteRootRefusal(free, C, [])
		expect(free.getDirOptional).toHaveBeenCalledTimes(1)

		await expect(
			remoteRootRefusal(
				{ getDirOptional: vi.fn(() => Promise.reject(sdkError(fakeSdk.ErrorKind.Reqwest))), root: () => ({ uuid: ACCOUNT_ROOT }) },
				C,
				[]
			)
		).rejects.toBeDefined()
	})
})
