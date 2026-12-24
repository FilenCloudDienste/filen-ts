import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { Dir, File, GetItemPathResult } from "@filen/sdk-rs"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"

// The real sdk client module imports a Vite `?worker`, unresolvable under node vitest — reveal.ts
// pulls it in transitively through queries/drive. Every resolver case below injects its own
// fetchPath; only the defaultRevealDeps case reaches this stub.
const { getItemPath } = vi.hoisted(() => ({ getItemPath: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getItemPath } }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError, info: vi.fn() } }))

import { useDriveStore } from "@/features/drive/store/useDriveStore"
import {
	defaultRevealDeps,
	resolveContainingDirectoryTarget,
	runOpenContainingDirectory,
	type RevealDeps
} from "@/features/drive/lib/reveal"
import { testUuid } from "@/tests/support/uuid"
import "@/lib/i18n"

function ancestor(uuid: string): Dir {
	return {
		uuid,
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: uuid } }
	} as Dir
}

function hitItem(): DriveItem {
	const file: File = {
		uuid: testUuid("hit"),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "notes.txt", mime: "text/plain", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		}
	}

	return narrowItem(file)
}

function deps(fetchPath: RevealDeps["fetchPath"]): RevealDeps {
	return { fetchPath }
}

function pathResult(ancestorUuids: string[]): GetItemPathResult {
	return { path: ancestorUuids.join("/"), ancestors: ancestorUuids.map(ancestor) }
}

beforeEach(() => {
	vi.clearAllMocks()
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
})

describe("resolveContainingDirectoryTarget", () => {
	it("builds the FULL ancestor splat, not a one-segment parent uuid", async () => {
		const outcome = await resolveContainingDirectoryTarget(
			deps(() => Promise.resolve(pathResult(["a", "b", "c"]))),
			hitItem()
		)

		expect(outcome).toEqual({ status: "success", target: { to: "/drive/$", params: { _splat: "a/b/c" } } })
	})

	it("a rejected path walk returns an error outcome, not a root target", async () => {
		const outcome = await resolveContainingDirectoryTarget(
			deps(() => Promise.reject(new Error("walk failed"))),
			hitItem()
		)

		expect(outcome.status).toBe("error")
		expect(outcome).not.toHaveProperty("target")
	})

	it("carries the rejection through as an ErrorDTO errorLabel can render", async () => {
		const outcome = await resolveContainingDirectoryTarget(
			deps(() => Promise.reject(new Error("walk failed"))),
			hitItem()
		)

		expect(outcome.status === "error" && outcome.dto.label).toBe("walk failed")
	})

	it("a successful walk with an EMPTY ancestor chain resolves the root splat", async () => {
		const outcome = await resolveContainingDirectoryTarget(
			deps(() => Promise.resolve(pathResult([]))),
			hitItem()
		)

		expect(outcome).toEqual({ status: "success", target: { to: "/drive/$", params: { _splat: "" } } })
	})

	it("asks for the path by the item's own uuid", async () => {
		const fetchPath = vi.fn(() => Promise.resolve(pathResult(["a"])))
		const item = hitItem()

		await resolveContainingDirectoryTarget(deps(fetchPath), item)

		expect(fetchPath).toHaveBeenCalledExactlyOnceWith(item)
	})
})

describe("defaultRevealDeps", () => {
	it("re-walks the chain on every reveal — a move keeps the uuid, so a cached path would land the user where the item used to be", async () => {
		getItemPath.mockResolvedValueOnce(pathResult(["a"])).mockResolvedValueOnce(pathResult(["b"]))

		const item = hitItem()

		await expect(defaultRevealDeps.fetchPath(item)).resolves.toEqual(pathResult(["a"]))
		await expect(defaultRevealDeps.fetchPath(item)).resolves.toEqual(pathResult(["b"]))
		expect(getItemPath).toHaveBeenCalledTimes(2)
	})
})

describe("runOpenContainingDirectory", () => {
	it("arms the reveal for the destination splat and navigates there", async () => {
		const navigate = vi.fn()
		const item = hitItem()

		const target = await runOpenContainingDirectory(
			deps(() => Promise.resolve(pathResult(["a", "b"]))),
			item,
			navigate
		)

		expect(target).toEqual({ to: "/drive/$", params: { _splat: "a/b" } })
		expect(useDriveStore.getState().pendingReveal).toEqual({ variant: "drive", uuid: item.data.uuid, splat: "a/b" })
		expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/drive/$", params: { _splat: "a/b" } })
		expect(toastError).not.toHaveBeenCalled()
	})

	it("a failed walk toasts, arms NO reveal and never navigates", async () => {
		const navigate = vi.fn()

		const target = await runOpenContainingDirectory(
			deps(() => Promise.reject(new Error("walk failed"))),
			hitItem(),
			navigate
		)

		expect(target).toBeNull()
		expect(useDriveStore.getState().pendingReveal).toBeNull()
		expect(navigate).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledExactlyOnceWith("walk failed")
	})

	it("offline, refuses with the offline toast and walks nothing", async () => {
		const navigate = vi.fn()
		const fetchPath = vi.fn(() => Promise.resolve(pathResult(["a"])))

		onlineManager.setOnline(false)

		try {
			expect(await runOpenContainingDirectory(deps(fetchPath), hitItem(), navigate)).toBeNull()
		} finally {
			onlineManager.setOnline(true)
		}

		expect(fetchPath).not.toHaveBeenCalled()
		expect(navigate).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledExactlyOnceWith("Unavailable while offline")
	})
})
