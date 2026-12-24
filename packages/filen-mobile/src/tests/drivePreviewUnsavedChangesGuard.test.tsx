// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

const m = vi.hoisted(() => ({
	store: {
		hasUnsavedEdits: true,
		saveEdits: null as null | (() => Promise<boolean>),
		setHasUnsavedEdits: vi.fn()
	},
	onLeave: null as null | ((event: { repeat: () => void }) => void),
	choose: vi.fn<() => Promise<string | null>>(),
	emit: vi.fn()
}))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/events", () => ({ default: { emit: m.emit } }))
vi.mock("@/lib/prompts", () => ({ default: { choose: m.choose } }))
vi.mock("@/stores/useDrivePreview.store", () => ({
	default: Object.assign((select: (state: typeof m.store) => unknown) => select(m.store), { getState: () => m.store })
}))
vi.mock("expo-router", () => ({
	usePreventRemove: (_prevented: boolean, onLeave: (event: { repeat: () => void }) => void) => {
		m.onLeave = onLeave
	}
}))

import UnsavedChangesGuard from "@/components/drivePreview/unsavedChangesGuard"
import alerts from "@/lib/alerts"
import { hasUnsavedEdits } from "@/lib/unsavedEdits"

async function leave(): Promise<ReturnType<typeof vi.fn>> {
	const repeat = vi.fn()

	render(<UnsavedChangesGuard />)

	await act(async () => {
		m.onLeave?.({ repeat })
	})

	return repeat
}

beforeEach(() => {
	vi.clearAllMocks()
	m.choose.mockReset().mockResolvedValue("save")
	m.store.saveEdits = async () => true
})

afterEach(() => {
	cleanup()
})

describe("leaving the preview with unsaved edits", () => {
	// What a home screen shortcut asks before it closes the preview.
	it("counts as unsaved edits while mounted", () => {
		const { unmount } = render(<UnsavedChangesGuard />)

		expect(hasUnsavedEdits()).toBe(true)

		unmount()

		expect(hasUnsavedEdits()).toBe(false)
	})

	it.each(["save", "discard"])("clears the flag and leaves on %s", async answer => {
		m.choose.mockResolvedValue(answer)

		const repeat = await leave()

		expect(m.store.setHasUnsavedEdits).toHaveBeenCalledWith(false)
		expect(repeat).toHaveBeenCalledOnce()
		expect(m.emit).not.toHaveBeenCalled()
	})

	// The preview's close button stays latched off until the event.
	it.each([
		["cancel", () => m.choose.mockResolvedValue(null), 0],
		["a prompt that throws", () => m.choose.mockRejectedValue(new Error("prompt")), 1],
		["a save that fails", () => (m.store.saveEdits = async () => false), 0],
		["a save that throws", () => (m.store.saveEdits = async () => Promise.reject(new Error("save"))), 1],
		["no editor to save from", () => (m.store.saveEdits = null), 0]
	])("stays and unlatches the preview after %s", async (_, arrange, errors) => {
		arrange()

		const repeat = await leave()

		expect(repeat).not.toHaveBeenCalled()
		expect(m.store.setHasUnsavedEdits).not.toHaveBeenCalled()
		expect(m.emit).toHaveBeenCalledExactlyOnceWith("drivePreviewDismissBlocked")
		expect(alerts.error).toHaveBeenCalledTimes(errors)
	})
})
