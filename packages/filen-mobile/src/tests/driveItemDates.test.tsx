// @vitest-environment happy-dom

import { vi, describe, it, expect, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { type ReactNode } from "react"

vi.mock("expo-localization", () => ({ getLocales: () => [{ languageTag: "en-US" }] }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@filen/sdk-rs", () => ({
	PasswordState: {},
	AnyLinkedDir: {},
	DirMeta_Tags: { Decoded: "Decoded" },
	MaybeEncryptedUniffi_Tags: {},
	DirColor: { Default: class {} }
}))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/alerts", () => ({ default: {} }))
vi.mock("@/lib/cache", () => ({ default: {} }))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "", cannotDecryptPlaceholder: () => "" }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock("@/components/ui/pressables", () => ({
	PressableScale: ({ children }: { children?: ReactNode }) => <div>{children}</div>
}))
vi.mock("@/components/itemIcons", () => ({ FileIcon: () => null, DirectoryIcon: () => null }))
vi.mock("@/features/drive/drive", () => ({ default: {} }))
vi.mock("@/features/drive/linkedFilePreview", () => ({ openLinkedFilePreview: () => undefined }))
vi.mock("@/lib/previewType", () => ({ getDriveItemPreviewType: () => "image" }))
vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({ default: () => ({ data: undefined }) }))
vi.mock("@/features/offline/hooks/useIsItemStoredOffline", () => ({ default: () => false }))

import { Information } from "@/features/drive/components/information"
import DateComponent from "@/features/drive/components/item/date"
import { InternalAttachment } from "@/features/chats/components/chat/message/internalAttachment"
import type { InternalLinkData } from "@/features/chats/utils"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import type { DriveItem } from "@/types"

// Below 10^10 ms: the range in which a bare number reads as seconds.
const EARLY_1970 = new Date(1970, 1, 3, 12).getTime()

const item = {
	type: "file",
	data: {
		uuid: "f1",
		size: 1n,
		timestamp: BigInt(new Date(2025, 4, 6, 12).getTime()),
		decryptedMeta: { name: "scan.jpg", mime: "image/jpeg", created: BigInt(EARLY_1970), modified: BigInt(EARLY_1970) }
	}
} as unknown as DriveItem

afterEach(() => {
	cleanup()
})

describe("drive item dates in early 1970", () => {
	it("shows the row date as milliseconds", () => {
		const { container } = render(<DateComponent info={{ item } as ListRenderItemInfo<DriveItem>} />)

		expect(container.textContent).toBe("02/03/1970, 12:00:00 PM")
	})

	it("shows the created and modified rows as milliseconds", () => {
		const { getAllByText, getByText } = render(<Information item={item} />)

		expect(getAllByText("02/03/1970, 12:00:00 PM")).toHaveLength(2)
		expect(getByText("05/06/2025, 12:00:00 PM")).toBeTruthy()
	})

	it("shows the date of a directory link in a chat as milliseconds", () => {
		const data = {
			type: "directory",
			info: {
				root: {
					inner: {
						uuid: "d1",
						timestamp: BigInt(new Date(2025, 4, 6, 12).getTime()),
						meta: { tag: "Decoded", inner: [{ name: "Scans", created: BigInt(EARLY_1970) }] }
					}
				}
			}
		} as unknown as InternalLinkData
		const { getByText } = render(
			<InternalAttachment
				data={data}
				maxWidth={200}
				fromSelf={false}
			/>
		)

		expect(getByText("02/03/1970, 12:00:00 PM")).toBeTruthy()
	})
})
