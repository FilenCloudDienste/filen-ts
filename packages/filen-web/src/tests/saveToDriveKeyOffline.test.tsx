// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, render } from "@testing-library/react"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { AnyItemWithContext } from "@filen/sdk-rs"

// A public link's Save to Cloud Drive copies through the SDK: its key is off offline, so the palette leaves it out.

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/features/drive/components/moveTargetDialog", () => ({ MoveTargetDialog: () => null }))
vi.mock("@/features/transfers/lib/copyToast", () => ({ startLinkedCopyWithCard: vi.fn() }))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { SaveToDriveButton } from "@/features/publicLinks/components/saveToDrive"

registerAllActions()

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("SaveToDriveButton key offline", () => {
	it("links.saveToDrive is not offered by the palette while offline, and is again once online", () => {
		render(
			createElement(SaveToDriveButton, {
				item: {} as AnyItemWithContext,
				name: "Photos",
				glyph: "directory"
			})
		)

		expect(liveActionIds(null)).toContain("links.saveToDrive")

		act(() => {
			onlineManager.setOnline(false)
		})
		expect(liveActionIds(null)).not.toContain("links.saveToDrive")

		act(() => {
			onlineManager.setOnline(true)
		})
		expect(liveActionIds(null)).toContain("links.saveToDrive")
	})
})
