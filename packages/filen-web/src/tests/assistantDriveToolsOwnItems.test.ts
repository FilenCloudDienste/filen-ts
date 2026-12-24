// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { RegisteredRouter } from "@tanstack/react-router"
import type { Dir, File, SharedRootDir, UserInfo } from "@filen/sdk-rs"
import { assistantToolByName, parseToolInput, type AssistantToolFailure } from "@filen/shared/assistant"
import { testUuid } from "@/tests/support/uuid"

const sdk = vi.hoisted(() => ({
	listDirectory: vi.fn(),
	listSharedOutRoot: vi.fn(),
	getDirectory: vi.fn(),
	getFile: vi.fn(),
	getItemInfo: vi.fn(),
	getItemPath: vi.fn(),
	getDirSize: vi.fn(),
	moveDirectory: vi.fn(),
	renameDirectory: vi.fn(),
	setFavorited: vi.fn(),
	downloadFileBytes: vi.fn(),
	cancelPreviewDownload: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() }) }))

import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { CONTACTS_QUERY_KEY } from "@/features/contacts/queries/contacts"
import { discardListingPatches, driveListingQueryKey } from "@/features/drive/queries/drive"
import { patchMovedItem } from "@/features/drive/lib/actions"
import { handleDriveEvent } from "@/features/drive/lib/socketHandlers"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { clearPreviewCache } from "@/features/preview/lib/previewCache"
import { textDocumentReader } from "@/features/preview/lib/documentReaders"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { setAssistantRouter } from "@/features/assistant/tools/navigation"
import { createAssistantToolExecutor } from "@/features/assistant/tools/executor"
import { TEXT_FILE_MAX_BYTES, TEXT_FILE_MAX_CHARS } from "@/features/assistant/tools/drive"
import type { AssistantToolExecution, ToolExecutor } from "@/features/assistant/runtime/executor"
import { clearActiveDocument, publishActiveDocument, type ActiveDocumentKind } from "@/lib/activeDocument"

const ROOT = testUuid("root")

function rawDir(uuid: string, name: string, parent: string, favorited = false): Dir {
	return {
		uuid,
		parent,
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited,
		meta: { type: "decoded", data: { name } }
	} as Dir
}

function rawFile(name: string, mime: string, size = 64n): File {
	return {
		uuid: testUuid(name),
		stableUUID: undefined,
		parent: ROOT,
		size,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime, modified: 1_700_000_000_000n, size, key: "key", version: 2 } }
	}
}

const router = {
	state: { location: { pathname: "/drive" } },
	subscribe: vi.fn(() => () => undefined),
	navigate: vi.fn((options: { to: string; params?: Record<string, string> }) => {
		router.state.location.pathname = options.to.replace("$", options.params?.["_splat"] ?? "")

		return Promise.resolve()
	})
}

let executor: ToolExecutor

type CallOutcome = AssistantToolExecution | AssistantToolFailure

async function call(name: string, args: Record<string, unknown>, confirmed = false): Promise<CallOutcome> {
	const tool = assistantToolByName(name)

	if (tool === undefined || !parseToolInput(tool, args).ok) {
		throw new Error(`bad test call ${name}`)
	}

	const checked = await executor.check({ callId: "call", tool, args })

	return checked.ok
		? executor.execute({ callId: "call", tool, args: checked.args, confirmed, signal: new AbortController().signal })
		: checked
}

function json(outcome: CallOutcome): Record<string, unknown> {
	return outcome.result as Record<string, unknown>
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	discardListingPatches()
	clearPreviewCache()
	queryClient.setQueryData<Partial<UserInfo>>(ACCOUNT_QUERY_KEY, { id: 1n, rootDirUuid: ROOT })
	queryClient.setQueryData(CONTACTS_QUERY_KEY, { contacts: [], blocked: [] })
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
	router.state.location.pathname = "/drive"
	setAssistantRouter(router as unknown as RegisteredRouter)
	executor = createAssistantToolExecutor()
})

describe("a file open in a viewer", () => {
	const token = Symbol("viewer")

	function open(item: DriveItem, kind: ActiveDocumentKind, text: string): void {
		const reader = textDocumentReader(() => text)

		publishActiveDocument({ token, item, kind, position: {}, selection: null, editable: true, reader })
	}

	async function openHandle(): Promise<string> {
		return /open document: .*?\(handle (f\d+)\)/.exec((await executor.context()).description)?.[1] ?? ""
	}

	beforeEach(() => {
		sdk.downloadFileBytes.mockResolvedValue(new TextEncoder().encode("saved"))
	})

	afterEach(() => {
		clearActiveDocument(token)
	})

	it.each([
		["a text file", rawFile("notes.md", "text/markdown"), "text"],
		["a CSV", rawFile("table.csv", "text/csv"), "sheet"],
		["a file opened as text", rawFile("settings.dat", "application/octet-stream"), "text"]
	] as const)("reads %s as the editor holds it, downloading nothing", async (_label, raw, kind) => {
		open(narrowItem(raw), kind, "saved plus unsaved")

		expect(await call("read_text_file", { handle: await openHandle() })).toMatchObject({
			ok: true,
			result: { content: "saved plus unsaved" }
		})
		expect(sdk.downloadFileBytes).not.toHaveBeenCalled()
	})

	it("cuts a long text as the saved file is cut", async () => {
		open(narrowItem(rawFile("notes.md", "text/markdown")), "text", "a".repeat(TEXT_FILE_MAX_CHARS + 1))

		const { content, truncated } = json(await call("read_text_file", { handle: await openHandle() }))

		expect(content).toBe("a".repeat(TEXT_FILE_MAX_CHARS))
		expect(truncated).toBe(true)
	})

	it("leaves a file too large for it to read_document", async () => {
		open(narrowItem(rawFile("huge.dat", "application/octet-stream", TEXT_FILE_MAX_BYTES + 1n)), "text", "huge")

		const handle = await openHandle()

		expect(await call("read_text_file", { handle })).toMatchObject({
			ok: false,
			error: expect.stringContaining("read_document") as string
		})
		expect(await call("read_document", { handle })).toMatchObject({ ok: true })
	})

	it("leaves an open workbook to read_document", async () => {
		open(narrowItem(rawFile("book.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")), "sheet", "cells")

		expect(await call("read_text_file", { handle: await openHandle() })).toMatchObject({
			ok: false,
			invalid: true,
			error: expect.stringContaining("read_document") as string
		})
	})

	it("reads another file from its saved bytes", async () => {
		const saved = rawFile("readme.md", "text/markdown")

		open(narrowItem(rawFile("notes.md", "text/markdown")), "text", "unsaved")
		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: null }), [narrowItem(saved)])
		sdk.listDirectory.mockResolvedValue({ dirs: [], files: [saved] })

		expect(await call("read_text_file", { handle: "/readme.md" })).toMatchObject({ ok: true, result: { content: "saved" } })
	})
})

describe("an item found in Shared by me, which names no parent", () => {
	const projects = rawDir(testUuid("projects"), "Projects", ROOT)
	const report = rawDir(testUuid("report"), "Report", projects.uuid, true)
	const drafts = rawDir(testUuid("drafts"), "Drafts", ROOT)

	function sharedOut(raw: Dir): SharedRootDir {
		return {
			inner: { uuid: raw.uuid, color: raw.color, timestamp: raw.timestamp, meta: raw.meta },
			sharingRole: { type: "receiver", email: "anna@example.com", id: 2n },
			writeAccess: false
		}
	}

	// The SDK's walk, which refuses a chain that starts at the item itself.
	function walk(item: Dir | File): Promise<{ path: string; ancestors: Dir[] }> {
		return item.parent === item.uuid
			? Promise.reject(new Error("Cycle detected in parent chain"))
			: Promise.resolve({ path: "/", ancestors: item.parent === projects.uuid ? [projects] : [] })
	}

	async function sharedHandle(): Promise<string> {
		const items = json(await call("list_section", { section: "shared_by_me" }))["items"] as { handle: string }[]

		return items[0]?.handle ?? ""
	}

	beforeEach(() => {
		sdk.listSharedOutRoot.mockResolvedValue({ dirs: [sharedOut(report)], files: [] })
		sdk.listDirectory.mockResolvedValue({ dirs: [], files: [] })
		sdk.getDirectory.mockResolvedValue(report)
		sdk.getDirSize.mockResolvedValue({ size: 1n, files: 1n, dirs: 0n })
		sdk.getItemPath.mockImplementation(walk)
		sdk.getItemInfo.mockImplementation((item: Dir) => walk(item).catch(() => ({ path: null, ancestors: [] })))
		sdk.moveDirectory.mockImplementation((item: Dir, parent: string) => Promise.resolve({ ...item, parent }))
	})

	it("says where it is and whether it is a favorite, looking the item up once", async () => {
		const handle = await sharedHandle()

		expect(json(await call("get_item_info", { handle }))).toMatchObject({ path: "/Projects/Report", favorite: true })
		expect(json(await call("list_directory", { handle }))["directory"]).toMatchObject({ path: "/Projects/Report" })
		expect(sdk.getDirectory).toHaveBeenCalledOnce()
	})

	it("opens the directory where it is", async () => {
		expect(await call("reveal_item", { handle: await sharedHandle() })).toMatchObject({ ok: true, result: { opened: "Report" } })
		expect(router.state.location.pathname).toBe(`/drive/${projects.uuid}/${report.uuid}`)
	})

	it("takes a directory moved into it", async () => {
		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: null }), [narrowItem(drafts)])
		sdk.listDirectory.mockImplementation((target: { kind: string }) =>
			Promise.resolve({ dirs: target.kind === "root" ? [drafts] : [], files: [] })
		)

		const destination = await sharedHandle()

		expect(await call("move_items", { handles: ["/Drafts"], destination }, true)).toMatchObject({
			ok: true,
			result: { moved: ["Drafts"], to: "/Projects/Report" }
		})
	})

	const renamed = { ...report, meta: { type: "decoded", data: { name: "Report 2024" } } } as Dir

	it("shows the new name after a rename, looking it up once more", async () => {
		const handle = await sharedHandle()

		await call("get_item_info", { handle })
		sdk.renameDirectory.mockResolvedValue(renamed)
		sdk.getDirectory.mockResolvedValue(renamed)

		expect(await call("rename_item", { handle, new_name: "Report 2024" }, true)).toMatchObject({ ok: true })
		expect(json(await call("get_item_info", { handle }))).toMatchObject({ name: "Report 2024", path: "/Projects/Report 2024" })
		expect(await call("reveal_item", { handle })).toMatchObject({ ok: true, result: { opened: "Report 2024" } })
		expect(sdk.getDirectory).toHaveBeenCalledTimes(2)
	})

	it("shows that it is no favorite any more", async () => {
		const handle = await sharedHandle()

		await call("get_item_info", { handle })
		sdk.setFavorited.mockResolvedValue({ ...report, favorited: false })
		sdk.getDirectory.mockResolvedValue({ ...report, favorited: false })

		expect(await call("set_favorite", { handles: [handle], favorite: false }, true)).toMatchObject({ ok: true })
		expect(json(await call("get_item_info", { handle }))).toMatchObject({ favorite: false })
	})

	it("shows where it was moved", async () => {
		const handle = await sharedHandle()

		await call("get_item_info", { handle })
		sdk.getDirectory.mockResolvedValue({ ...report, parent: drafts.uuid })
		sdk.getItemInfo.mockResolvedValue({ path: "/", ancestors: [drafts] })
		patchMovedItem(narrowItem({ ...report, parent: drafts.uuid }), ROOT)

		expect(json(await call("get_item_info", { handle }))).toMatchObject({ path: "/Drafts/Report" })
	})

	function renameFromAnotherDevice(to: Dir): void {
		handleDriveEvent({
			type: "drive",
			inner: { type: "folderMetadataChanged", uuid: to.uuid, meta: to.meta }
		} as unknown as Parameters<typeof handleDriveEvent>[0])
	}

	it("shows a rename that arrived from another device since the lookup", async () => {
		const handle = await sharedHandle()

		await call("get_item_info", { handle })

		sdk.getDirectory.mockResolvedValue(renamed)
		renameFromAnotherDevice(renamed)

		expect(json(await call("get_item_info", { handle }))).toMatchObject({ name: "Report 2024", path: "/Projects/Report 2024" })
	})

	it("looks the item up again when it changes during the lookup", async () => {
		const handle = await sharedHandle()

		sdk.getDirectory.mockImplementationOnce(async () => {
			await Promise.resolve()
			renameFromAnotherDevice(renamed)

			return report
		})
		sdk.getDirectory.mockResolvedValue(renamed)

		expect(json(await call("get_item_info", { handle }))).toMatchObject({ name: "Report 2024", path: "/Projects/Report 2024" })
		expect(sdk.getDirectory).toHaveBeenCalledTimes(2)
	})

	it("lists it, and moves into it, under where it is now", async () => {
		const rows = [projects, drafts]

		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: null }), rows.map(narrowItem))
		sdk.listDirectory.mockImplementation((target: { kind: string }) =>
			Promise.resolve({ dirs: target.kind === "root" ? rows : [], files: [] })
		)

		const handle = await sharedHandle()

		expect(json(await call("list_directory", { handle }))["directory"]).toMatchObject({ path: "/Projects/Report" })

		const work = rawDir(projects.uuid, "Work", ROOT)

		sdk.getItemInfo.mockResolvedValue({ path: "/", ancestors: [work] })
		renameFromAnotherDevice(work)
		expect(json(await call("list_directory", { handle }))["directory"]).toMatchObject({ path: "/Work/Report" })

		sdk.getDirectory.mockResolvedValue({ ...report, parent: ROOT })
		sdk.getItemInfo.mockResolvedValue({ path: "/", ancestors: [] })
		patchMovedItem(narrowItem({ ...report, parent: ROOT }), projects.uuid)
		expect(await call("move_items", { handles: ["/Drafts"], destination: handle }, true)).toMatchObject({
			ok: true,
			result: { to: "/Report" }
		})
	})

	it("recovers once a failed lookup answers, for an item in the drive root too", async () => {
		sdk.getDirectory.mockRejectedValue(new Error("offline"))

		const handle = await sharedHandle()

		expect(json(await call("get_item_info", { handle }))).not.toHaveProperty("path")

		sdk.getDirectory.mockResolvedValue({ ...report, parent: ROOT })

		expect(json(await call("get_item_info", { handle }))).toMatchObject({ path: "/Report" })
	})

	it.each([
		["gone", undefined],
		["in the trash", { ...report, parent: "trash" }]
	])("has no location once it is %s", async (_label, own) => {
		sdk.getDirectory.mockResolvedValue(own)

		const handle = await sharedHandle()

		expect(json(await call("get_item_info", { handle }))).not.toHaveProperty("path")
		expect(await call("reveal_item", { handle })).toMatchObject({ ok: false })
	})
})
