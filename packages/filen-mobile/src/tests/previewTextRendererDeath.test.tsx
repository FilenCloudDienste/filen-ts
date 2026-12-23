// @vitest-environment happy-dom

// A previewed text file whose editor WebView died: opened again when nothing is lost by it, never offered for
// a save that would write the file as it was opened.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"

const h = vi.hoisted(() => ({
	mounts: 0,
	// The real range reader over this file, instead of a stub.
	uri: null as string | null,
	save: null as ((ok: boolean) => void) | null,
	editor: {} as {
		readRange?: RangeReader
		onDocumentStatus?: (status: string) => void
		onDocumentEditedChange?: (edited: boolean) => void
		onRendererDied?: (info: { written: boolean }) => void
	}
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-native", async () => ({
	...(await import("@/tests/mocks/reactNative")),
	ActivityIndicator: () => <i data-testid="loading" />
}))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))
vi.mock("@shopify/flash-list", async () => ({ useRecyclingState: (await import("react")).useState }))
vi.mock("react-native-safe-area-context", async () => (await import("@/tests/mocks/textEditorHost")).safeAreaContext)
vi.mock("uniwind", async () => (await import("@/tests/mocks/textEditorHost")).uniwind)
vi.mock("@/components/ui/view", async () => (await import("@/tests/mocks/textEditorHost")).uiView)
vi.mock("@/components/drivePreview/gallery", () => ({ galleryItemKey: () => "item" }))
vi.mock("@/components/drivePreview/galleryRenderName", () => ({
	galleryItemPreviewType: () => "text",
	galleryItemTypeExtension: () => "txt"
}))
vi.mock("@/stores/useDrivePreview.store", () => ({
	default: (selector: (state: Record<string, unknown>) => unknown) => selector({ headerHeight: 0, setContentScrolled: () => {} })
}))
vi.mock("@/components/drivePreview/useEditableSave", async () => {
	const { useState } = await import("react")

	return {
		default: () => {
			const [hasEdits, setHasEdits] = useState(false)

			// As the real one: the dirty flag is only cleared once the upload is through.
			const save = () =>
				new Promise<boolean>(resolve => {
					h.save = ok => {
						if (ok) {
							setHasEdits(false)
						}

						resolve(ok)
					}
				})

			return { hasEdits, setHasEdits, saveHandleRef: { current: null }, readOnly: false, save, isOnline: true }
		}
	}
})
vi.mock("@/components/drivePreview/previewSaveButton", () => ({
	default: ({ onPress }: { onPress: () => void }) => (
		<button
			data-testid="save"
			onClick={onPress}
		/>
	)
}))
vi.mock("@/components/drivePreview/previewStatus", () => ({ PreviewStatusMessage: ({ text }: { text: string }) => <p>{text}</p> }))
vi.mock("@/components/drivePreview/previewDocumentGate", async () => {
	const { default: useRangeSource } = await import("@/hooks/useRangeSource")

	return {
		default: ({ children }: { children: (source: unknown) => React.ReactNode }) => {
			const source = useRangeSource(h.uri, { maxBytes: 1024 })

			if (h.uri === null) {
				return children({ status: "ready", size: 1, readRange: async () => "" })
			}

			return source.status === "ready" ? children(source) : null
		}
	}
})
vi.mock("@/components/textEditor", async () => {
	const { useState } = await import("react")

	return {
		backgroundColors: { normal: {} },
		default: (props: typeof h.editor) => {
			useState(() => ++h.mounts)
			h.editor = props

			return null
		}
	}
})

import PreviewText from "@/components/drivePreview/previewText"
import { loadDocument } from "@/components/textEditor/documentFile"
import type { RangeReader } from "@/lib/rangeTransfer"
import { fs } from "@/tests/mocks/expoFileSystem"

function status(): string | null {
	return document.querySelector("p")?.textContent ?? (document.querySelector("[data-testid=loading]") ? "loading" : null)
}

function die(written = false): void {
	act(() => {
		h.editor.onRendererDied?.({ written })
	})
}

function startSave(): void {
	act(() => h.editor.onDocumentEditedChange?.(true))
	fireEvent.click(document.querySelector("[data-testid=save]") as Element)
}

async function settleSave(ok: boolean): Promise<void> {
	await act(async () => h.save?.(ok))
}

beforeEach(() => {
	h.mounts = 0
	h.uri = null
	h.save = null
	render(<PreviewText item={{ type: "drive" } as never} />)
	act(() => h.editor.onDocumentStatus?.("ready"))
})

afterEach(cleanup)

describe("a text preview whose renderer died", () => {
	it("opens the file again when nothing was edited", () => {
		die()

		expect(h.mounts).toBe(2)
		expect(status()).toBe("loading")
	})

	it("says so when unsaved edits went with it, and offers no save", () => {
		act(() => h.editor.onDocumentEditedChange?.(true))

		expect(document.querySelector("[data-testid=save]")).not.toBeNull()

		die()

		expect(document.querySelector("[data-testid=save]")).toBeNull()
		expect(status()).toBe("text_file_edits_lost")
		expect(h.mounts).toBe(1)
	})

	it("does not bring back the version from before a save", () => {
		die(true)

		expect(status()).toBe("preview_load_failed")
		expect(h.mounts).toBe(1)
	})

	it("stops opening a file that keeps killing the renderer", () => {
		for (let death = 0; death < 4; death++) {
			die()
		}

		expect(h.mounts).toBe(4)
		expect(status()).toBe("preview_load_failed")
	})

	it("does not call edits lost while a save is uploading them", async () => {
		startSave()
		die(true)

		expect(status()).toBe("loading")

		await settleSave(true)

		expect(status()).toBe("preview_load_failed")
		expect(document.querySelector("[data-testid=save]")).toBeNull()
	})

	it("says the edits are lost once the save that had them failed", async () => {
		startSave()
		die(true)
		await settleSave(false)

		expect(status()).toBe("text_file_edits_lost")
		expect(document.querySelector("[data-testid=save]")).toBeNull()
	})

	it("says the edits are lost when the renderer dies after a failed save", async () => {
		startSave()
		await settleSave(false)
		die(true)

		expect(status()).toBe("text_file_edits_lost")
	})

	it("can read a file that takes two passes on every remount", async () => {
		cleanup()

		// One accented character in windows-1252.
		const bytes = Uint8Array.of(0x63, 0x61, 0x66, 0xe9)

		h.uri = "file:///cache/legacy.txt"
		h.mounts = 0
		fs.set(h.uri, bytes)
		render(<PreviewText item={{ type: "drive" } as never} />)

		for (let mount = 1; mount <= 4; mount++) {
			await waitFor(() => expect(h.mounts).toBe(mount))

			const { readRange } = h.editor

			if (readRange === undefined) {
				throw new Error("no reader")
			}

			expect(await loadDocument(readRange, bytes.byteLength, { isCancelled: () => false, languageHint: "de" })).toMatchObject({
				text: "caf\u00e9"
			})

			die()
		}
	})
})
