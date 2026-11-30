// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

const { startUploads, startDirectoryUpload } = vi.hoisted(() => ({
	startUploads: vi.fn(),
	startDirectoryUpload: vi.fn()
}))

vi.mock("@/features/transfers/lib/nativeHost", () => ({ nativeTransfersAvailable: () => true }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/features/drive/lib/upload", () => ({ startUploads }))
vi.mock("@/features/drive/lib/uploadDirectory", () => ({ startDirectoryUpload }))
vi.mock("@/features/drive/components/newDirectory", () => ({ NewDirectoryDialog: () => null }))
vi.mock("@/features/drive/queries/drive", () => ({ driveListingQueryUpdate: vi.fn() }))

import "@/lib/i18n"
import { useDirectoryDestination } from "@/features/drive/hooks/useDirectoryDestination"

// Buttons for the menu items a row's or the listing's own menu offers, each aimed at one directory.
function Harness() {
	const destination = useDirectoryDestination({ disabled: false, openPreview: vi.fn(), hiddenNotice: false, testIdPrefix: "test" })

	return (
		<>
			{destination.host}
			<button
				type="button"
				onClick={() => {
					destination.actionsFor("dir-a").pickFiles()
				}}
			>
				files into dir-a
			</button>
			<button
				type="button"
				onClick={() => {
					destination.actionsFor("dir-b").pickDirectory()
				}}
			>
				directory into dir-b
			</button>
		</>
	)
}

let inputClick: MockInstance<() => void>

beforeEach(() => {
	vi.clearAllMocks()
	inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined)
})

afterEach(() => {
	inputClick.mockRestore()
	cleanup()
})

describe("useDirectoryDestination on desktop", () => {
	it("uploads into the directory the action was taken on, not the previous target", () => {
		const a = new File(["x"], "a.txt")
		render(<Harness />)

		fireEvent.click(screen.getByRole("button", { name: "files into dir-a" }))

		expect(inputClick).toHaveBeenCalledTimes(1)

		fireEvent.change(screen.getByTestId("test-files-input"), { target: { files: [a] } })

		expect(startUploads).toHaveBeenLastCalledWith([a], "dir-a")

		fireEvent.click(screen.getByRole("button", { name: "directory into dir-b" }))

		fireEvent.change(screen.getByTestId("test-directory-input"), { target: { files: [a] } })

		expect(startDirectoryUpload).toHaveBeenLastCalledWith({ kind: "files", files: [a] }, "dir-b")
	})
})
