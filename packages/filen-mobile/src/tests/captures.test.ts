import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

import { fs } from "@/tests/mocks/expoFileSystem"
import { clearCaptures, deleteCaptureSession, keepCaptures, leftoverCaptureSessions, type Capture } from "@/lib/captures"
import { CAPTURES_DIRECTORY } from "@/lib/storageRoots"

function capture(name: string): Capture {
	const uri = `file:///cache/ImagePicker/${name}`

	fs.set(uri, new Uint8Array([1]))

	return { uri, name, mime: "image/jpeg", created: 1, modified: 2 }
}

beforeEach(() => {
	fs.clear()
})

describe("captures", () => {
	it("moves captures into the app's own directory and finds them again in a later process", async () => {
		const session = await keepCaptures("parent", [capture("a.jpg"), capture("b.heic")])

		expect(fs.has("file:///cache/ImagePicker/a.jpg")).toBe(false)
		expect(session.captures.every(({ uri }) => uri.startsWith(CAPTURES_DIRECTORY.uri) && fs.has(uri))).toBe(true)
		// The HEIC check reads the extension.
		expect(session.captures[1]?.uri.endsWith(".heic")).toBe(true)

		const [leftover] = leftoverCaptureSessions()

		expect(leftover).toMatchObject({ parentUuid: "parent", captures: session.captures })
	})

	it("offers only the files still there, and removes a session with none", async () => {
		const session = await keepCaptures("parent", [capture("a.jpg"), capture("b.jpg")])

		fs.delete(session.captures[0]?.uri ?? "")

		expect(leftoverCaptureSessions().map(({ captures }) => captures.map(({ name }) => name))).toEqual([["b.jpg"]])

		fs.delete(session.captures[1]?.uri ?? "")

		expect(leftoverCaptureSessions()).toEqual([])
		expect(fs.has(session.directory.uri)).toBe(false)
	})

	it("never deletes files whose index can't be read", async () => {
		const session = await keepCaptures("parent", [capture("a.jpg")])

		fs.set(`${session.directory.uri}/captures.json`, new TextEncoder().encode("{"))

		expect(leftoverCaptureSessions()).toEqual([])
		expect(fs.has(session.captures[0]?.uri ?? "")).toBe(true)
	})

	it("a capture that can't be moved stays usable where it is", async () => {
		const missing: Capture = { uri: "file:///cache/ImagePicker/gone.jpg", name: "gone.jpg", mime: undefined, created: 1, modified: 1 }
		const session = await keepCaptures("parent", [missing, capture("a.jpg")])

		expect(session.captures[0]).toEqual(missing)
		expect(session.captures[1]?.uri.startsWith(CAPTURES_DIRECTORY.uri)).toBe(true)
	})

	it("deletes a session, and everything at logout", async () => {
		const files = () => [...fs.values()].filter(entry => entry instanceof Uint8Array).length

		deleteCaptureSession(await keepCaptures("parent", [capture("a.jpg")]))

		expect(files()).toBe(0)

		await keepCaptures("parent", [capture("b.jpg")])
		await clearCaptures()

		expect(files()).toBe(0)
	})
})
