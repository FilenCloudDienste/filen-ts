// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { Dir, GetItemPathResult } from "@filen/sdk-rs"
import "@/lib/i18n"

const { navigate, getDirectory, fetchPath, toastError } = vi.hoisted(() => ({
	navigate: vi.fn(),
	getDirectory: vi.fn<(uuid: string) => Promise<Dir | undefined>>(),
	fetchPath: vi.fn<() => Promise<GetItemPathResult>>(),
	toastError: vi.fn()
}))

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getDirectory } }))
vi.mock("@/lib/refuseOffline", () => ({ refuseOffline: () => false }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/features/drive/lib/reveal", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/reveal")>()),
	defaultRevealDeps: { fetchPath }
}))

import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { useEventItemActions } from "@/features/settings/hooks/useEventItemActions"
import { testUuid } from "@/tests/support/uuid"

const DOCS = testUuid("docs")
const DIR: Dir = {
	uuid: DOCS,
	parent: testUuid("home"),
	color: "default",
	timestamp: 0n,
	favorited: false,
	meta: { type: "decoded", data: { name: "Documents" } }
}
const requestReveal = vi.spyOn(useDriveStore.getState(), "requestReveal")

function renderActions() {
	return renderHook(() => useEventItemActions({ item: { type: "directory", uuid: DOCS }, rootUuid: undefined }))
}

type Actions = ReturnType<typeof useEventItemActions>

const ACTIONS: [string, (actions: Actions) => Promise<void>][] = [
	["showInDrive", actions => actions.showInDrive()],
	["openLocation", actions => actions.openLocation(DOCS)]
]

beforeEach(() => {
	getDirectory.mockResolvedValue(DIR)
	fetchPath.mockResolvedValue({ path: "", ancestors: [] })
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe.each(ACTIONS)("useEventItemActions %s", (_name, run) => {
	it("opens the drive while its view is shown", async () => {
		const { result } = renderActions()

		await act(() => run(result.current))

		expect(navigate).toHaveBeenCalledOnce()
	})

	it("does not leave the page once its view closed during the lookup", async () => {
		const lookup = Promise.withResolvers<Dir | undefined>()

		getDirectory.mockReturnValue(lookup.promise)

		const { result, unmount } = renderActions()
		let done: Promise<void> | undefined

		act(() => {
			done = run(result.current)
		})
		unmount()
		lookup.resolve(DIR)
		await done

		expect(navigate).not.toHaveBeenCalled()
		expect(requestReveal).not.toHaveBeenCalled()
		expect(toastError).not.toHaveBeenCalled()
	})

	it("does not leave the page once its view closed during the path read", async () => {
		const path = Promise.withResolvers<GetItemPathResult>()

		fetchPath.mockReturnValue(path.promise)

		const { result, unmount } = renderActions()
		let done: Promise<void> | undefined

		act(() => {
			done = run(result.current)
		})
		await vi.waitFor(() => {
			expect(fetchPath).toHaveBeenCalledOnce()
		})
		unmount()
		path.resolve({ path: "", ancestors: [] })
		await done

		expect(navigate).not.toHaveBeenCalled()
		expect(requestReveal).not.toHaveBeenCalled()
	})

	it("reports a failed lookup only while its view is shown", async () => {
		const failure = { species: "sdk", kind: "Reqwest", label: "connection reset", message: "connection reset" }

		getDirectory.mockRejectedValue(failure)

		const shown = renderActions()

		await act(() => run(shown.result.current))
		expect(toastError).toHaveBeenCalledOnce()
		shown.unmount()

		const lookup = Promise.withResolvers<Dir | undefined>()

		getDirectory.mockReturnValue(lookup.promise)

		const closed = renderActions()
		let done: Promise<void> | undefined

		act(() => {
			done = run(closed.result.current)
		})
		closed.unmount()
		lookup.reject(failure)
		await done

		expect(toastError).toHaveBeenCalledOnce()
	})
})

describe("useEventItemActions showInDrive", () => {
	it("skips the path read once its view closed during the lookup", async () => {
		const lookup = Promise.withResolvers<Dir | undefined>()

		getDirectory.mockReturnValue(lookup.promise)

		const { result, unmount } = renderActions()
		let done: Promise<void> | undefined

		act(() => {
			done = result.current.showInDrive()
		})
		unmount()
		lookup.resolve(DIR)
		await done

		expect(fetchPath).not.toHaveBeenCalled()
	})
})
