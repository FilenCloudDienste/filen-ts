// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

const { native, startUploads, startDirectoryUpload } = vi.hoisted(() => ({
	native: {
		available: vi.fn(() => true)
	},
	startUploads: vi.fn(),
	startDirectoryUpload: vi.fn()
}))

vi.mock("@/features/transfers/lib/nativeHost", () => ({ nativeTransfersAvailable: native.available }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/features/drive/lib/upload", () => ({ startUploads }))
vi.mock("@/features/drive/lib/uploadDirectory", () => ({ startDirectoryUpload }))
vi.mock("@/features/drive/queries/drive", () => ({ driveListingQueryUpdate: vi.fn() }))

import "@/lib/i18n"
import { useUploadMenuActions } from "@/features/drive/hooks/useUploadMenuActions"

function Harness() {
	const actions = useUploadMenuActions({ parentUuid: "parent", disabled: false, openPreview: vi.fn(), hiddenNotice: false })

	return (
		<>
			{actions.host}
			<button
				type="button"
				onClick={actions.pickFiles}
			>
				files
			</button>
			<button
				type="button"
				onClick={actions.pickDirectory}
			>
				directory
			</button>
			<span>{actions.busy ? "busy" : "idle"}</span>
		</>
	)
}

let click: MockInstance<() => void>

beforeEach(() => {
	vi.clearAllMocks()
	native.available.mockReturnValue(true)
	click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined)
})

afterEach(() => {
	click.mockRestore()
	cleanup()
})

describe("upload menu pickers on desktop", () => {
	it("opens the page's file input and stays busy until the pick arrives", () => {
		render(<Harness />)
		fireEvent.click(screen.getByRole("button", { name: "files" }))

		expect(click).toHaveBeenCalledTimes(1)
		expect(screen.getByText("busy")).toBeTruthy()

		fireEvent.change(screen.getByTestId("drive-upload-files-input"), { target: { files: [new File(["x"], "a.txt")] } })

		expect(screen.getByText("idle")).toBeTruthy()
	})

	it("uploads picked files on desktop through startUploads", () => {
		const a = new File(["x"], "a.txt")
		const b = new File(["y"], "b.heic")
		render(<Harness />)

		fireEvent.change(screen.getByTestId("drive-upload-files-input"), { target: { files: [a, b] } })

		expect(startUploads).toHaveBeenCalledExactlyOnceWith([a, b], "parent")
	})

	it("uploads a picked directory on desktop through the page's walk", () => {
		const a = new File(["x"], "a.txt")
		render(<Harness />)
		fireEvent.click(screen.getByRole("button", { name: "directory" }))

		expect(click).toHaveBeenCalledTimes(1)

		fireEvent.change(screen.getByTestId("drive-upload-directory-input"), { target: { files: [a] } })

		expect(startDirectoryUpload).toHaveBeenCalledExactlyOnceWith({ kind: "files", files: [a] }, "parent")
	})

	it("in a browser the inputs upload through the same path", () => {
		native.available.mockReturnValue(false)
		render(<Harness />)
		fireEvent.click(screen.getByRole("button", { name: "files" }))

		const file = new File(["x"], "a.txt")

		fireEvent.change(screen.getByTestId("drive-upload-files-input"), { target: { files: [file] } })

		expect(click).toHaveBeenCalledOnce()
		expect(startUploads).toHaveBeenCalledWith([file], "parent")
	})
})
