// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, waitFor } from "@testing-library/react"

const { uploadAvatar, toastSuccess, toastError } = vi.hoisted(() => ({
	uploadAvatar: vi.fn<(buffer: Uint8Array) => Promise<void>>(),
	toastSuccess: vi.fn(),
	toastError: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { uploadAvatar } }))
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }))

import "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import type { AccountQuerySuccess } from "@/queries/account"
import { AvatarPicker } from "@/features/settings/components/account/avatarPicker"
import { pngHeader } from "@/tests/imageHeaders"

const refetch = vi.fn(() => Promise.resolve())
const accountQuery = {
	data: { avatarUrl: undefined, nickName: "nick", email: "user@example.com" },
	refetch
} as unknown as AccountQuerySuccess

function pick(bytes: Uint8Array<ArrayBuffer>): void {
	const { container } = render(<AvatarPicker accountQuery={accountQuery} />)
	const input = container.querySelector("input[type=file]")

	if (input === null) {
		throw new Error("no file input")
	}

	fireEvent.change(input, { target: { files: [new File([bytes], "avatar.png", { type: "image/png" })] } })
}

describe("AvatarPicker", () => {
	it("refuses an image the server would refuse for its dimensions, without a request", async () => {
		pick(pngHeader(6016, 3384))

		await waitFor(() => {
			expect(toastError).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsAvatarInvalidDimensions)
		})
		expect(uploadAvatar).not.toHaveBeenCalled()
	})

	it("uploads an ordinary image's own bytes", async () => {
		const bytes = pngHeader(512, 512)
		uploadAvatar.mockResolvedValue(undefined)

		pick(bytes)

		await waitFor(() => {
			expect(toastSuccess).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsAvatarUploadSuccess)
		})
		expect(uploadAvatar).toHaveBeenCalledExactlyOnceWith(bytes)
		expect(toastError).not.toHaveBeenCalled()
	})
})
