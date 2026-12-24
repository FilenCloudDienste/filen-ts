// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { QueryClient } from "@tanstack/react-query"
import "@/lib/i18n"

const { uploadDroppedFiles } = vi.hoisted(() => ({ uploadDroppedFiles: vi.fn() }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/features/drive/lib/uploadDrop", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/uploadDrop")>()),
	uploadDroppedFiles
}))

import { UploadDropzone } from "@/features/drive/components/uploadDropzone"

function renderZone() {
	render(createElement(UploadDropzone, { parentUuid: null, children: createElement("div", { "data-testid": "inside" }) }))

	return screen.getByTestId("inside")
}

function drag(type: "dragEnter" | "dragLeave" | "dragOver" | "drop", element: Element, types: string[]): Event {
	const event = createEvent[type](element, { dataTransfer: { types, dropEffect: "none", items: [], files: [] } })

	fireEvent(element, event)

	return event
}

afterEach(() => {
	cleanup()
})

describe("the listing's upload dropzone", () => {
	it("an OS file drop still reaches the upload dropzone", () => {
		const inside = renderZone()

		drag("dragEnter", inside, ["Files"])
		expect(drag("dragOver", inside, ["Files"]).defaultPrevented).toBe(true)
		drag("drop", inside, ["Files"])

		expect(uploadDroppedFiles).toHaveBeenCalledExactlyOnceWith(expect.anything(), null)
	})

	it("leaves any other HTML5 drag alone, so dropping text uploads nothing", () => {
		const inside = renderZone()

		drag("dragEnter", inside, ["text/plain"])
		expect(drag("dragOver", inside, ["text/plain"]).defaultPrevented).toBe(false)
		drag("drop", inside, ["text/plain"])

		expect(uploadDroppedFiles).not.toHaveBeenCalled()
	})
})

// What the listing shows: the hovered row is keyed by its item, so opening another directory replaces it.
function zone(rows: readonly string[], disabled = false) {
	return createElement(
		"div",
		null,
		createElement(UploadDropzone, {
			parentUuid: null,
			disabled,
			children: rows.map(row => createElement("div", { key: row, "data-testid": row }))
		}),
		createElement("div", { "data-testid": "outside" })
	)
}

const FILES = ["Files"]
const OVERLAY = "Drop files to upload"

describe("the upload overlay", () => {
	it("stays up while the drag crosses rows and goes when it leaves the last one", () => {
		render(zone(["a", "b"]))

		drag("dragEnter", screen.getByTestId("a"), FILES)
		drag("dragEnter", screen.getByTestId("b"), FILES)
		drag("dragLeave", screen.getByTestId("a"), FILES)
		expect(screen.queryByText(OVERLAY)).not.toBeNull()

		drag("dragLeave", screen.getByTestId("b"), FILES)
		expect(screen.queryByText(OVERLAY)).toBeNull()
	})

	it("goes when the drag leaves after the row it rested on was replaced", () => {
		const { rerender } = render(zone(["a"]))

		drag("dragEnter", screen.getByTestId("a"), FILES)
		rerender(zone(["b"]))
		drag("dragEnter", screen.getByTestId("b"), FILES)
		expect(screen.queryByText(OVERLAY)).not.toBeNull()

		drag("dragLeave", screen.getByTestId("b"), FILES)
		expect(screen.queryByText(OVERLAY)).toBeNull()
	})

	it("does not come back once a listing loaded that the drag left while it was loading", () => {
		const { rerender } = render(zone(["a"]))

		drag("dragEnter", screen.getByTestId("a"), FILES)
		rerender(zone(["loading"], true))
		expect(screen.queryByText(OVERLAY)).toBeNull()

		drag("dragEnter", screen.getByTestId("loading"), FILES)
		drag("dragLeave", screen.getByTestId("loading"), FILES)
		rerender(zone(["b"]))
		expect(screen.queryByText(OVERLAY)).toBeNull()
	})

	it("comes back over a listing that loaded under the drag", () => {
		const { rerender } = render(zone(["a"]))

		drag("dragEnter", screen.getByTestId("a"), FILES)
		rerender(zone(["loading"], true))
		drag("dragEnter", screen.getByTestId("loading"), FILES)
		rerender(zone(["b"]))
		expect(screen.queryByText(OVERLAY)).not.toBeNull()
	})

	it("goes when the drag moves straight from a replaced row to outside the zone", () => {
		const { rerender } = render(zone(["a"]))

		drag("dragEnter", screen.getByTestId("a"), FILES)
		rerender(zone(["b"]))
		drag("dragEnter", screen.getByTestId("outside"), FILES)
		expect(screen.queryByText(OVERLAY)).toBeNull()
	})

	it("lights the strip only while the drag is on it, also when it went away under the drag", () => {
		const { rerender } = render(zone(["a"]))

		function strip(): Element | null {
			return screen.queryByText(/^Drop here to upload/)?.parentElement ?? null
		}

		drag("dragEnter", screen.getByTestId("a"), FILES)
		expect(strip()?.classList.contains("bg-primary/15")).toBe(false)

		const stripElement = strip()

		if (stripElement === null) {
			throw new Error("no strip")
		}

		drag("dragEnter", stripElement, FILES)
		drag("dragLeave", screen.getByTestId("a"), FILES)
		expect(strip()?.classList.contains("bg-primary/15")).toBe(true)

		rerender(zone(["loading"], true))
		drag("dragEnter", screen.getByTestId("loading"), FILES)
		rerender(zone(["b"]))
		expect(strip()?.classList.contains("bg-primary/15")).toBe(false)
	})

	it("uploads a drop on the strip into the directory on screen", () => {
		render(zone(["a"]))

		drag("dragEnter", screen.getByTestId("a"), FILES)
		drag("drop", screen.getByText(/^Drop here to upload/), FILES)

		expect(uploadDroppedFiles).toHaveBeenCalledExactlyOnceWith(expect.anything(), null)
		expect(screen.queryByText(OVERLAY)).toBeNull()
	})
})
