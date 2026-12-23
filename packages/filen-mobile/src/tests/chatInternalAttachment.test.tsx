// @vitest-environment happy-dom
import { vi, describe, it, expect, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@filen/sdk-rs", () => ({
	DirMeta_Tags: { Decoded: "Decoded" },
	MaybeEncryptedUniffi_Tags: { Decrypted: "Decrypted", Encrypted: "Encrypted" },
	DirColor: { Default: class {} }
}))
vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
	formatBytes: (bytes: number) => `${bytes} B`
}))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("div", null, children) }))
vi.mock("@/components/ui/text", () => ({
	default: ({ children, className }: { children?: ReactNode; className?: string }) => createElement("span", { className }, children)
}))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({ children, className }: { children?: ReactNode; className?: string }) =>
		createElement("div", { "data-testid": "card", className }, children)
}))
vi.mock("@/components/itemIcons", () => ({ FileIcon: () => null, DirectoryIcon: () => null }))
vi.mock("@/lib/time", () => ({ simpleDate: () => "date" }))
vi.mock("@/lib/alerts", () => ({ default: {} }))
vi.mock("@/lib/decryption", () => ({ cannotDecryptPlaceholder: (uuid: string) => uuid }))
vi.mock("@/features/drive/drive", () => ({ default: {} }))
vi.mock("@/features/drive/linkedFilePreview", () => ({ openLinkedFilePreview: vi.fn() }))

import { InternalAttachment } from "@/features/chats/components/chat/message/internalAttachment"
import { type InternalLinkData } from "@/features/chats/utils"

const FILE = {
	type: "file",
	previewType: "pdf",
	file: { uuid: "f1", name: { tag: "Decrypted", inner: ["report"] }, mime: { tag: "Encrypted" }, size: 5n }
} as unknown as InternalLinkData

const DIRECTORY = {
	type: "directory",
	info: { root: { inner: { uuid: "d1", timestamp: 1n, meta: { tag: "Decoded", inner: [{ name: "report" }] } } } }
} as unknown as InternalLinkData

afterEach(() => {
	cleanup()
})

describe.each([
	["file", FILE, "5 B"],
	["directory", DIRECTORY, "date"]
])("InternalAttachment for a %s", (_, data, detail) => {
	function classes(fromSelf: boolean) {
		const { getByTestId, getByText } = render(createElement(InternalAttachment, { data, maxWidth: 200, fromSelf }))

		return {
			card: getByTestId("card").className,
			name: getByText("report").className,
			detail: getByText(detail).className
		}
	}

	it("uses fixed white text on the blue card of an own message", () => {
		const own = classes(true)

		expect(own.card).toContain("bg-blue-600")
		expect(own.name).toBe("text-white")
		expect(own.detail).toBe("text-xs text-white/90")
	})

	it("keeps the theme colors on a received card", () => {
		const received = classes(false)

		expect(received.card).toContain("bg-background-tertiary")
		// Text itself defaults to text-foreground.
		expect(received.name).toBe("")
		expect(received.detail).toBe("text-xs text-muted-foreground")
	})
})
