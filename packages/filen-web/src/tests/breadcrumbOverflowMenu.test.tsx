// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { File, UuidStr } from "@filen/sdk-rs"

const { performMove, uploadDroppedFiles } = vi.hoisted(() => ({ performMove: vi.fn(), uploadDroppedFiles: vi.fn() }))

vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	return { queryClient: new QueryClient() }
})
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => vi.fn(),
	useLinkProps: (_options: unknown, ref: unknown) => ({ href: "#", ref })
}))
// Too narrow for the trail: every ancestor folds into the "…" menu.
vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 40, height: 20 }) }))
vi.mock("@/features/drive/queries/drive", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/queries/drive")>()),
	useDirectoryNamesQuery: () => ({ status: "success", data: NAMES })
}))
vi.mock("@/features/drive/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/actions")>()),
	currentRootUuid: () => "root-0000-0000-0000-000000000000"
}))
vi.mock("@/features/drive/lib/ownAncestry", () => ({ targetOwnParents: () => new Map() }))
vi.mock("@/features/drive/lib/dnd", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/dnd")>()),
	performMove
}))
vi.mock("@/features/transfers/lib/copyToast", () => ({ startCopyWithCard: vi.fn() }))
vi.mock("@/features/drive/lib/uploadDrop", () => ({ isFileDrag: () => true, uploadDroppedFiles }))

import { narrowItem } from "@/features/drive/lib/item"
import { clearDragPayload, setDragPayload } from "@/features/drive/lib/dnd"
import { TREE_HOVER_EXPAND_MS } from "@/features/drive/lib/springLoad"
import { Breadcrumb } from "@/features/drive/components/breadcrumb"
import { beginDrag, endDrag, FAKE_FRAMES_AND_TIMEOUTS, moveOver, pressEscape, releaseOver, stubHitTest } from "@/tests/support/pointerDrag"

const OUTER = "aaaaaaaa-0000-0000-0000-000000000000"
const CURRENT = "bbbbbbbb-0000-0000-0000-000000000000"
const NAMES = { [OUTER]: "Outer", [CURRENT]: "Current" }

const REPORT = narrowItem({
	uuid: "report-0000-0000-0000-000000000000" as UuidStr,
	stableUUID: undefined,
	parent: CURRENT as UuidStr,
	size: 1n,
	favorited: false,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 0n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: { type: "decoded", data: { name: "report.txt", mime: "text/plain", modified: 0n, size: 1n, key: "k", version: 2 } }
} satisfies File)

function trigger(): HTMLElement {
	return screen.getByRole("button", { name: "Show hidden directories" })
}

function isOpen(): boolean {
	return trigger().getAttribute("aria-expanded") === "true"
}

function rest(ms: number): void {
	act(() => {
		vi.advanceTimersByTime(ms)
	})
}

// A drag that rests on the "…" until its menu opens.
function springOpen(): void {
	beginDrag()
	moveOver(trigger())
	rest(TREE_HOVER_EXPAND_MS)
}

function openByClick(): void {
	fireEvent.click(trigger())
	rest(0)
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: [...FAKE_FRAMES_AND_TIMEOUTS] })
	stubHitTest()
	setDragPayload([REPORT])
	render(createElement(Breadcrumb, { variant: "drive", splat: `${OUTER}/${CURRENT}` }))
})

afterEach(() => {
	endDrag()
	clearDragPayload()
	cleanup()
	// The engine's click swallower leaves the window on a timeout.
	vi.runOnlyPendingTimers()
	vi.clearAllMocks()
	vi.useRealTimers()
})

describe("the breadcrumb's … menu under a drag", () => {
	it("opens under a resting drag, stays while the drag travels, and closes on a drop on an entry", () => {
		springOpen()
		expect(isOpen()).toBe(true)

		moveOver(null)
		rest(1000)
		expect(isOpen()).toBe(true)

		const entry = screen.getByRole("menuitem", { name: "Outer" })

		moveOver(entry)
		releaseOver(entry)

		expect(performMove).toHaveBeenCalledExactlyOnceWith([REPORT], { uuid: OUTER, name: "Outer" })
		expect(isOpen()).toBe(false)
	})

	it("closes when the drag that opened it is released elsewhere", () => {
		springOpen()
		moveOver(null)
		releaseOver(null)

		expect(performMove).not.toHaveBeenCalled()
		expect(isOpen()).toBe(false)
	})

	it("closes when Escape cancels the drag that opened it", () => {
		springOpen()
		moveOver(null)
		pressEscape()

		expect(isOpen()).toBe(false)
	})

	it("stays open after a drag that found it opened by a click", () => {
		openByClick()
		expect(isOpen()).toBe(true)

		springOpen()
		moveOver(null)
		releaseOver(null)

		expect(isOpen()).toBe(true)
	})

	it("closes on a drop of files from the system on an entry", () => {
		openByClick()

		const dataTransfer = { types: ["Files"], files: [], items: [], dropEffect: "none" }

		fireEvent.drop(screen.getByRole("menuitem", { name: "Outer" }), { dataTransfer })

		expect(uploadDroppedFiles).toHaveBeenCalledExactlyOnceWith(expect.anything(), OUTER)
		expect(isOpen()).toBe(false)
	})
})
