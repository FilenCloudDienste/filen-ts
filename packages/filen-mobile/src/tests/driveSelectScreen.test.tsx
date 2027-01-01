// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import type { DriveItem } from "@/types"

const h = vi.hoisted(() => ({ drivePath: {} as Record<string, unknown> }))

vi.mock("@/features/drive/components", () => ({ default: () => null }))
vi.mock("@/components/driveSelectToolbar", () => ({ default: () => null }))
vi.mock("@/lib/cache", () => ({ default: { rootUuid: "root" } }))
vi.mock("@/lib/events", () => ({ default: { emit: vi.fn() } }))
vi.mock("@/hooks/useDrivePath", () => ({ default: () => h.drivePath }))

import DriveSelect from "@/features/drive/screens/driveSelect"
import useDriveSelectStore from "@/features/drive/store/useDriveSelect.store"

const ticked = { type: "directory", data: { uuid: "ticked" } } as unknown as DriveItem

function openAt(uuid: string, options: Record<string, unknown>): DriveItem[] | undefined {
	useDriveSelectStore.getState().openSession("s", [], [ticked])
	h.drivePath = { type: "drive", uuid, selectOptions: { id: "s", items: [], ...options } }
	render(<DriveSelect />)

	return useDriveSelectStore.getState().sessions["s"]?.selectedItems
}

const ONE_DIRECTORY = { intention: "select", type: "single", directories: true, files: false }

beforeEach(() => {
	useDriveSelectStore.setState({ sessions: {} })
})

afterEach(cleanup)

// The button picks the ticked directory, else the one shown: a tick left on the screen below would win unseen.
describe("DriveSelect, picking one directory", () => {
	it("drops the tick when another directory is opened", () => {
		expect(openAt("inner", ONE_DIRECTORY)).toEqual([])
	})

	it("keeps it on the first screen", () => {
		expect(openAt("root", ONE_DIRECTORY)).toEqual([ticked])
	})

	it.each([
		["several", { ...ONE_DIRECTORY, type: "multiple" }],
		["a file", { ...ONE_DIRECTORY, directories: false, files: true }]
	])("keeps the ticks of a pick of %s, which goes on through directories", (_what, options) => {
		expect(openAt("inner", options)).toEqual([ticked])
	})
})
