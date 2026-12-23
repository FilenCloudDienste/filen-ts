// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, render, screen } from "@testing-library/react"
import type { File } from "@filen/sdk-rs"
import { USER_DICTIONARY_FILE_NAME, addUserWord, emptyUserDictionary, serializeUserDictionary } from "@filen/spellcheck"
import { driveFile } from "@/tests/support/videoDrive"

// Settings → Office → Custom dictionary follows the store: a read it retries on its own replaces the failure.
const OFFICE = "00000000-0000-4000-8000-0000000000f1"

const { findDir, content } = vi.hoisted(() => ({
	findDir: vi.fn<() => Promise<string | null>>(),
	content: { text: "" }
}))

vi.mock("@/lib/sdk/socket", () => ({ registerSocketHandler: () => () => undefined }))
vi.mock("@/lib/dotFilen", () => ({
	dotFilenSubdirUuid: () => null,
	findDotFilenSubdir: findDir,
	getDotFilenSubdir: () => Promise.resolve(OFFICE),
	noteDotFilenFile: () => undefined,
	onDotFilenSubdirForgotten: () => () => undefined
}))
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		listDirectory: (): Promise<{ files: File[] }> =>
			Promise.resolve({
				files: [
					driveFile(OFFICE, USER_DICTIONARY_FILE_NAME, {
						uuid: "00000000-0000-4000-8000-000000000001",
						timestamp: 1,
						size: content.text.length
					})
				]
			}),
		downloadFileBytes: () => Promise.resolve(new TextEncoder().encode(content.text))
	}
}))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import "@/lib/i18n"
import { settings as EN } from "@/locales/en/settings"
import { userDictionary } from "@/features/spellcheck/lib/userDictionary"
import { DictionaryDialog } from "@/features/settings/components/office/dictionaryDialog"

function dialog(open: boolean) {
	return createElement(DictionaryDialog, { open, online: true, onOpenChange: () => undefined })
}

async function advance(ms: number): Promise<void> {
	await act(() => vi.advanceTimersByTimeAsync(ms))
}

beforeEach(() => {
	vi.useFakeTimers()
	userDictionary.reset()
	findDir.mockReset()
	findDir.mockResolvedValue(OFFICE)
	content.text = serializeUserDictionary(addUserWord(emptyUserDictionary(), "Filen", 1))
})

afterEach(() => {
	vi.useRealTimers()
})

describe("the custom dictionary dialog", () => {
	it("shows the words once a failed read was retried", async () => {
		findDir.mockRejectedValueOnce(new Error("offline"))
		render(dialog(true))
		await advance(100)
		expect(screen.getByText(EN.settingsOfficeDictionaryLoadFailed)).toBeTruthy()

		await advance(5_000)
		expect(screen.queryByText(EN.settingsOfficeDictionaryLoadFailed)).toBeNull()
		expect(screen.getByRole("searchbox", { name: EN.settingsOfficeDictionaryFilter })).toBeTruthy()
	})

	it("shows an empty dictionary once a failed read was retried", async () => {
		content.text = serializeUserDictionary(emptyUserDictionary())
		findDir.mockRejectedValueOnce(new Error("offline"))
		render(dialog(true))
		await advance(100)
		expect(screen.getByText(EN.settingsOfficeDictionaryLoadFailed)).toBeTruthy()

		await advance(5_000)
		expect(screen.queryByText(EN.settingsOfficeDictionaryLoadFailed)).toBeNull()
		expect(screen.getByText(EN.settingsOfficeDictionaryEmpty)).toBeTruthy()
	})

	it("reads again when reopened, without the earlier failure", async () => {
		findDir.mockRejectedValueOnce(new Error("offline"))

		const { rerender } = render(dialog(true))

		await advance(100)
		rerender(dialog(false))
		await advance(500)
		findDir.mockReturnValueOnce(new Promise(() => undefined))
		rerender(dialog(true))
		await advance(100)
		expect(findDir).toHaveBeenCalledTimes(2)
		expect(screen.getByRole("dialog")).toBeTruthy()
		expect(screen.queryByText(EN.settingsOfficeDictionaryLoadFailed)).toBeNull()
	})
})
