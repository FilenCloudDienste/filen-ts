// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"

const { openReplaceRemoteRoot, api } = vi.hoisted(() => ({
	openReplaceRemoteRoot: vi.fn(),
	api: { removePair: vi.fn() }
}))

vi.mock("@/features/sync/lib/syncStore", () => ({ syncApi: () => api, openReplaceRemoteRoot }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/features/shell/lib/lastOpened", () => ({ forgetLastOpened: vi.fn() }))

const { RootDeletedCallout } = await import("@/features/sync/components/rootDeletedCallout")

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("RootDeletedCallout", () => {
	it("offers Remove sync and Choose another cloud directory for a deleted cloud directory", async () => {
		render(<RootDeletedCallout pair={{ id: "3", name: "Work", localRoot: "/Users/a/Work", mode: "twoWay" }} />)

		expect(screen.getByText(/^The cloud directory of this sync was deleted\./)).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Choose another cloud directory" }))

		expect(openReplaceRemoteRoot).toHaveBeenCalledWith({ pairId: "3", localPath: "/Users/a/Work", mode: "twoWay", name: "Work" })

		fireEvent.click(screen.getByRole("button", { name: "Remove sync" }))

		expect(await screen.findByRole("alertdialog", { name: "Remove Work?" })).toBeTruthy()
		expect(api.removePair).not.toHaveBeenCalled()
	})
})
