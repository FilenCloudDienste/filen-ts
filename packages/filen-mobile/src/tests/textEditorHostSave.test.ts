// @vitest-environment happy-dom

// How a save of a previewed file is settled by what the editor's page answers, or by its renderer dying.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { createElement } from "react"
import { act, cleanup, render } from "@testing-library/react"

const h = vi.hoisted(() => ({
	domProps: {} as {
		readOnly?: boolean
		dom?: Record<string, () => void>
		writeChunk?: (chunk: string) => Promise<void>
	},
	onMessage: null as ((message: unknown) => void) | null,
	posted: [] as { type: string; data: { requestId: string } }[]
}))

vi.mock("react-native-safe-area-context", async () => (await import("@/tests/mocks/textEditorHost")).safeAreaContext)

vi.mock("@/components/textEditor/dom", () => ({
	default: (props: typeof h.domProps) => {
		h.domProps = props

		return null
	}
}))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("expo-router", () => ({
	useNavigation: () => ({
		addListener: () => () => {}
	})
}))

vi.mock("@/components/textEditor/richText/dom", () => ({
	default: () => null
}))

vi.mock("@/components/textEditor/initialValueCodec", async () => (await import("@/tests/mocks/textEditorHost")).initialValueCodec)

vi.mock("@/components/textEditor/markdownPreviewButton", async () => (await import("@/tests/mocks/textEditorHost")).markdownPreviewButton)

vi.mock("@/components/ui/view", async () => (await import("@/tests/mocks/textEditorHost")).uiView)

vi.mock("uniwind", async () => (await import("@/tests/mocks/textEditorHost")).uniwind)

vi.mock("@/lib/secureStore", async () => (await import("@/tests/mocks/textEditorHost")).secureStore)

vi.mock("@/stores/useRichtext.store", async () => (await import("@/tests/mocks/textEditorHost")).richtextStore)

vi.mock("@/stores/useTextEditor.store", async () => (await import("@/tests/mocks/textEditorHost")).textEditorStore)

vi.mock("@/hooks/useDomEvents/useNativeDomEvents", () => ({
	useNativeDomEvents: ({ onMessage }: { onMessage: (message: unknown) => void }) => {
		h.onMessage = onMessage

		return {
			onDomMessage: () => {},
			postMessage: (message: (typeof h.posted)[number]) => {
				h.posted.push(message)
			}
		}
	}
}))

vi.mock("@/hooks/useOpenExternalLink", async () => (await import("@/tests/mocks/textEditorHost")).useOpenExternalLink)

vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

import { TextEditor } from "@/components/textEditor"
import type { File } from "expo-file-system"
import { bytesToBase64 } from "@/lib/rangeTransfer"

const saveHandleRef: { current: (() => Promise<File | null>) | null } = { current: null }
const onRendererDied = vi.fn()

function startSave(): { saving: Promise<File | null>; requestId: string } {
	const saving = saveHandleRef.current?.()
	const requestId = h.posted.find(message => message.type === "writeDocument")?.data.requestId

	if (saving === undefined || requestId === undefined) {
		throw new Error("no save was started")
	}

	return { saving, requestId }
}

beforeEach(() => {
	h.posted = []
	onRendererDied.mockClear()
	render(
		createElement(TextEditor, {
			type: "text",
			readRange: async () => "",
			fileSize: 10,
			saveHandleRef,
			onRendererDied
		})
	)
})

afterEach(cleanup)

describe("saving a previewed text file", () => {
	it("hands back the file the page wrote", async () => {
		const { saving, requestId } = startSave()

		await h.domProps.writeChunk?.(bytesToBase64(new TextEncoder().encode("hi")))
		h.onMessage?.({ type: "documentWritten", data: { requestId } })

		expect((await saving)?.exists).toBe(true)
	})

	it("fails with a message of its own when the encoding cannot hold a character", async () => {
		const { saving, requestId } = startSave()

		h.onMessage?.({
			type: "documentWriteFailed",
			data: { requestId, unencodable: { line: 2, column: 1, char: "\u4e2d" } }
		})

		await expect(saving).rejects.toThrow("text_file_character_not_supported")
	})

	it("offers no save once the page says the file cannot be written back as it was", () => {
		act(() => h.onMessage?.({ type: "documentLoaded", data: { editable: false } }))

		expect(saveHandleRef.current).toBeNull()
		expect(h.domProps.readOnly).toBe(true)
	})
})

describe("a dead renderer", () => {
	it.each(["onContentProcessDidTerminate", "onRenderProcessGone"])(
		"settles the save in flight and any later one at once: %s",
		async event => {
			const { saving } = startSave()

			h.domProps.dom?.[event]?.()

			expect(await saving).toBeNull()
			expect(await saveHandleRef.current?.()).toBeNull()
			expect(onRendererDied).toHaveBeenCalledExactlyOnceWith({ written: false })
		}
	)

	it("tells that the document was saved before", async () => {
		const { saving, requestId } = startSave()

		h.onMessage?.({ type: "documentWritten", data: { requestId } })
		await saving
		h.domProps.dom?.["onContentProcessDidTerminate"]?.()

		expect(onRendererDied).toHaveBeenCalledWith({ written: true })
	})
})
