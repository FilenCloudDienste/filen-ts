import type { Dir, ParentUuid } from "@filen/sdk-rs"
import { describe, expect, it, vi } from "vitest"
import { remoteRootGone } from "../native/rootCheck.ts"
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
