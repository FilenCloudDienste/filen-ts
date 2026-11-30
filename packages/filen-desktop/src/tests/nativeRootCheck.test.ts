import type { Dir, ParentUuid } from "@filen/sdk-rs"
import { describe, expect, it, vi } from "vitest"
import { remoteRootGone } from "../native/rootCheck.ts"
import { fakeSdk, REMOTE_ROOT, sdkError } from "./nativeFakes.ts"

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

describe("remoteRootGone", () => {
	it("reads a root that is gone or in the trash as gone, one elsewhere as present, and a failed check as unknown", async () => {
		const client = (result: () => Promise<Dir | undefined>) => ({ getDirOptional: vi.fn(result) })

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
		const client = { getDirOptional: vi.fn(() => Promise.resolve(undefined)) }

		await remoteRootGone(client, REMOTE_ROOT)
		expect(client.getDirOptional).toHaveBeenCalledWith(REMOTE_ROOT)
	})
})
