// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ComponentType } from "react"
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react"
import { focusManager, onlineManager } from "@tanstack/react-query"
import type { File, FileMeta, SocketEvent, UserInfo, UserPersonalUpdateInfo, UuidStr } from "@filen/sdk-rs"

const {
	getUserInfo,
	setNickname,
	updatePersonalInfo,
	setVersioningEnabled,
	setLoginAlertsEnabled,
	exportMasterKeys,
	deleteAllVersions,
	deleteAllItems
} = vi.hoisted(() => ({
	getUserInfo: vi.fn<() => Promise<UserInfo>>(),
	setNickname: vi.fn<(nickname?: string | null) => Promise<void>>(),
	updatePersonalInfo: vi.fn<(info: UserPersonalUpdateInfo) => Promise<void>>(),
	setVersioningEnabled: vi.fn<(enabled: boolean) => Promise<void>>(),
	setLoginAlertsEnabled: vi.fn<(enabled: boolean) => Promise<void>>(),
	exportMasterKeys: vi.fn<() => Promise<string>>(),
	deleteAllVersions: vi.fn<() => Promise<void>>(),
	deleteAllItems: vi.fn<() => Promise<void>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		getUserInfo,
		setNickname,
		updatePersonalInfo,
		setVersioningEnabled,
		setLoginAlertsEnabled,
		exportMasterKeys,
		deleteAllVersions,
		deleteAllItems
	}
}))

vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }))

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: vi.fn() } }))
vi.mock("@/features/settings/lib/downloadTextFile", () => ({ downloadTextFile: vi.fn() }))

import "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import { auth as EN_AUTH } from "@/locales/en/auth"
import { common as EN_COMMON } from "@/locales/en/common"
import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import {
	ACCOUNT_QUERY_KEY,
	ACCOUNT_STALE_TIME,
	accountQueryUpdate,
	markAccountStale,
	useAccountQuery,
	type AccountQuerySuccess
} from "@/queries/account"
import { NicknameRow } from "@/features/settings/components/account/nicknameRow"
import { PersonalInfoRow } from "@/features/settings/components/account/personalInfoRow"
import { AccountPreferencesRows } from "@/features/settings/components/account/accountPreferencesRows"
import { DeleteAllVersionsRow } from "@/features/settings/components/account/deleteAllVersionsRow"
import { DeleteAllItemsRow } from "@/features/settings/components/account/deleteAllItemsRow"
import { ExportMasterKeysRow } from "@/features/settings/components/security/exportMasterKeys"
import { handleDriveEvent } from "@/features/drive/lib/socketHandlers"
import { addAccountStorageUsed } from "@/features/drive/lib/quota"

const EMPTY_PERSONAL: UserPersonalUpdateInfo = {
	city: undefined,
	companyName: undefined,
	country: undefined,
	firstName: undefined,
	lastName: undefined,
	postalCode: undefined,
	street: undefined,
	streetNumber: undefined,
	vatId: undefined
}

const ACCOUNT: UserInfo = {
	id: 1n,
	email: "user@example.com",
	isPremium: false,
	storageUsed: 10n,
	maxStorage: 100n,
	avatarUrl: undefined,
	rootDirUuid: "root-0000-0000-0000-000000000000",
	twoFactorEnabled: false,
	twoFactorKey: undefined,
	unfinishedFiles: 0n,
	unfinishedStorage: 0n,
	versionedFiles: 0n,
	versionedStorage: 0n,
	versioningEnabled: false,
	loginAlertsEnabled: false,
	affBalance: 0,
	affCount: 0n,
	affEarnings: 0,
	affId: "",
	affRate: 0,
	personal: { ...EMPTY_PERSONAL, city: "Old City" },
	plans: [],
	refId: "",
	refLimit: 0n,
	refStorage: 0n,
	referCount: 0n,
	referStorage: 0n,
	nickName: "old",
	displayName: "old",
	appearOffline: false,
	subs: [],
	subsInvoices: [],
	didExportMasterKeys: false
}

const wrapper = queryClientWrapper(queryClient)

function mountAccount() {
	return renderHook(() => useAccountQuery(), { wrapper })
}

async function drain(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 20; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
	await waitFor(() => {
		expect(queryClient.isFetching()).toBe(0)
	})
}

function reads(): number {
	return getUserInfo.mock.calls.length
}

function cached(): UserInfo | undefined {
	return queryClient.getQueryData<UserInfo>(ACCOUNT_QUERY_KEY)
}

function isInvalidated(): boolean {
	return queryClient.getQueryCache().find({ queryKey: ACCOUNT_QUERY_KEY, exact: true })?.state.isInvalidated ?? false
}

function focus(): void {
	act(() => {
		focusManager.setFocused(false)
		focusManager.setFocused(true)
	})
}

// The settings route's own shape: one page-level useAccountQuery gating the row on success.
function renderRow(row: ComponentType<{ accountQuery: AccountQuerySuccess }>) {
	function Page() {
		const accountQuery = useAccountQuery()

		return accountQuery.status === "success" ? createElement(row, { accountQuery }) : null
	}

	return render(createElement(Page), { wrapper })
}

beforeEach(() => {
	queryClient.clear()
	getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT }))
	setNickname.mockResolvedValue(undefined)
	updatePersonalInfo.mockResolvedValue(undefined)
	setVersioningEnabled.mockResolvedValue(undefined)
	setLoginAlertsEnabled.mockResolvedValue(undefined)
	exportMasterKeys.mockResolvedValue("keys")
	deleteAllVersions.mockResolvedValue(undefined)
	deleteAllItems.mockResolvedValue(undefined)
})

afterEach(() => {
	focusManager.setFocused(undefined)
	onlineManager.setOnline(true)
})

describe("account request counts", () => {
	it("tab switches and focus inside the window reuse the account; focus past it reads again", async () => {
		// The shell's always-mounted meter/rail next to the one settings tab mounted at a time.
		mountAccount()
		await drain()

		expect(reads()).toBe(1)

		for (let i = 0; i < 3; i++) {
			mountAccount().unmount()
		}
		mountAccount()
		await drain()
		focus()
		focus()
		await drain()

		expect(reads()).toBe(1)

		const now = Date.now()
		vi.spyOn(Date, "now").mockReturnValue(now + ACCOUNT_STALE_TIME + 1)
		focus()
		await drain()

		expect(reads()).toBe(2)
	})

	it("a network reconnect reads again inside the window", async () => {
		mountAccount()
		await drain()

		act(() => {
			onlineManager.setOnline(false)
			onlineManager.setOnline(true)
		})
		await drain()

		expect(reads()).toBe(2)
	})

	it("a storage write marks it stale without reading; the next focus reads once", async () => {
		mountAccount()
		await drain()

		markAccountStale()
		markAccountStale()
		await drain()

		expect(reads()).toBe(1)

		focus()
		await drain()
		focus()
		await drain()

		expect(reads()).toBe(2)
	})

	it("a mark during a read cancels it, so its possibly older answer can't clear the mark", async () => {
		mountAccount()
		await drain()

		const pending = Promise.withResolvers<UserInfo>()
		getUserInfo.mockImplementationOnce(() => pending.promise)
		void queryClient.invalidateQueries({ queryKey: ACCOUNT_QUERY_KEY })
		markAccountStale()
		pending.resolve({ ...ACCOUNT, storageUsed: 999n })
		await drain()

		expect(reads()).toBe(2)
		expect(cached()?.storageUsed).toBe(10n)
		expect(isInvalidated()).toBe(true)

		focus()
		await drain()

		expect(reads()).toBe(3)
	})

	it("a patch keeps a pending refresh pending", async () => {
		mountAccount()
		await drain()

		markAccountStale()
		accountQueryUpdate(prev => ({ ...prev, nickName: "patched" }))

		expect(cached()?.nickName).toBe("patched")
		expect(isInvalidated()).toBe(true)
	})

	it("per-file storage estimates during a batch read nothing; the next focus reads once", async () => {
		mountAccount()
		await drain()

		for (let i = 0; i < 3; i++) {
			markAccountStale()
			addAccountStorageUsed(1n)
		}
		await drain()

		expect(reads()).toBe(1)
		expect(cached()?.storageUsed).toBe(ACCOUNT.storageUsed + 3n)
		expect(isInvalidated()).toBe(true)

		focus()
		await drain()

		expect(reads()).toBe(2)
	})

	it("a storage estimate asked to read now reads the server's figure at once", async () => {
		mountAccount()
		await drain()

		markAccountStale()
		addAccountStorageUsed(1n, { readNow: true })
		await drain()

		expect(reads()).toBe(2)
		expect(cached()?.storageUsed).toBe(ACCOUNT.storageUsed)
		expect(isInvalidated()).toBe(false)
	})

	it("a patch with nothing cached conjures no account", () => {
		accountQueryUpdate(prev => ({ ...prev, nickName: "patched" }))

		expect(cached()).toBeUndefined()
	})
})

describe("account writes patch instead of reading back", () => {
	it("saving a nickname patches it in", async () => {
		renderRow(NicknameRow)
		await drain()

		fireEvent.change(screen.getByLabelText(EN_SETTINGS.settingsNicknameTitle), { target: { value: "  fresh  " } })
		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave }))
		await drain()

		expect(setNickname).toHaveBeenCalledExactlyOnceWith("fresh")
		expect(cached()?.nickName).toBe("fresh")
		expect(reads()).toBe(1)
	})

	it("clearing the nickname patches it out", async () => {
		renderRow(NicknameRow)
		await drain()

		fireEvent.change(screen.getByLabelText(EN_SETTINGS.settingsNicknameTitle), { target: { value: " " } })
		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave }))
		await drain()

		expect(setNickname).toHaveBeenCalledExactlyOnceWith(null)
		expect(cached()?.nickName).toBeUndefined()
		expect(reads()).toBe(1)
	})

	it("refuses a nickname the server would reject, with an inline error and Save off, and no request", async () => {
		renderRow(NicknameRow)
		await drain()

		fireEvent.change(screen.getByLabelText(EN_SETTINGS.settingsNicknameTitle), { target: { value: "jane.doe" } })

		expect(screen.getByText(EN_SETTINGS.settingsNicknameInvalidError)).toBeDefined()
		expect(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave })).toHaveProperty("disabled", true)

		fireEvent.change(screen.getByLabelText(EN_SETTINGS.settingsNicknameTitle), { target: { value: "jane doe" } })

		expect(screen.queryByText(EN_SETTINGS.settingsNicknameInvalidError)).toBeNull()
		expect(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave })).toHaveProperty("disabled", false)
		expect(setNickname).not.toHaveBeenCalled()
	})

	// A stored nickname may predate the rule: no red text before the field is edited.
	it("shows no error for an untouched stored nickname that breaks the rule", async () => {
		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, nickName: "x" }))
		renderRow(NicknameRow)
		await drain()

		expect(screen.queryByText(EN_SETTINGS.settingsNicknameInvalidError)).toBeNull()
	})

	it("a failed nickname save leaves the account untouched", async () => {
		setNickname.mockRejectedValue({ species: "plain", message: "boom", label: "boom" })
		renderRow(NicknameRow)
		await drain()

		fireEvent.change(screen.getByLabelText(EN_SETTINGS.settingsNicknameTitle), { target: { value: "fresh" } })
		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave }))
		await drain()

		expect(cached()?.nickName).toBe("old")
		expect(reads()).toBe(1)
	})

	it("an untouched nickname field follows a refetch, with Save off", async () => {
		renderRow(NicknameRow)
		await drain()

		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, nickName: "newer" }))
		markAccountStale()
		focus()
		await drain()

		expect(cached()?.nickName).toBe("newer")
		expect(screen.getByLabelText<HTMLInputElement>(EN_SETTINGS.settingsNicknameTitle).value).toBe("newer")
		expect(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave })).toHaveProperty("disabled", true)
	})

	it.each(["draft", ""])("a nickname edited to %j survives a refetch", async draft => {
		renderRow(NicknameRow)
		await drain()

		fireEvent.change(screen.getByLabelText(EN_SETTINGS.settingsNicknameTitle), { target: { value: draft } })
		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, nickName: "newer" }))
		markAccountStale()
		focus()
		await drain()

		expect(cached()?.nickName).toBe("newer")
		expect(screen.getByLabelText<HTMLInputElement>(EN_SETTINGS.settingsNicknameTitle).value).toBe(draft)
		expect(screen.getByRole("button", { name: EN_SETTINGS.settingsNicknameSave })).toHaveProperty("disabled", false)
	})

	// The server only queues these deletions, so its figures stay the old ones for a while.
	it("deleting all versions patches their storage out without a read", async () => {
		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, versionedFiles: 4n, versionedStorage: 3n }))
		renderRow(DeleteAllVersionsRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsDeleteAllVersionsSubmit }))
		const dialog = await screen.findByRole("alertdialog")
		fireEvent.change(within(dialog).getByLabelText(EN_COMMON.confirmationPhrase), {
			target: { value: EN_SETTINGS.settingsDeleteAllVersionsTypedConfirmPhrase }
		})
		fireEvent.click(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsDeleteAllVersionsSubmit }))
		await drain()

		expect(deleteAllVersions).toHaveBeenCalledOnce()
		expect(cached()).toMatchObject({ storageUsed: 7n, versionedFiles: 0n, versionedStorage: 0n })
		expect(reads()).toBe(1)
	})

	it("deleting everything patches all usage to zero without a read", async () => {
		getUserInfo.mockImplementation(() =>
			Promise.resolve({ ...ACCOUNT, versionedFiles: 4n, versionedStorage: 3n, unfinishedFiles: 2n, unfinishedStorage: 1n })
		)
		renderRow(DeleteAllItemsRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsDeleteAllItemsSubmit }))
		const dialog = await screen.findByRole("alertdialog")
		fireEvent.change(within(dialog).getByLabelText(EN_COMMON.confirmationPhrase), {
			target: { value: EN_SETTINGS.settingsDeleteAllItemsTypedConfirmPhrase }
		})
		fireEvent.click(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsDeleteAllItemsSubmit }))
		await drain()

		expect(deleteAllItems).toHaveBeenCalledOnce()
		expect(cached()).toMatchObject({
			storageUsed: 0n,
			versionedFiles: 0n,
			versionedStorage: 0n,
			unfinishedFiles: 0n,
			unfinishedStorage: 0n
		})
		expect(reads()).toBe(1)
	})

	// The server replaces the whole record, so a field saved blank is cleared in the cache and the form.
	it("saving personal info patches the record it sent, a blank field cleared, without a read", async () => {
		renderRow(PersonalInfoRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsPersonalEditAction }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsPersonalFirstName), { target: { value: " Ada " } })
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsPersonalCity), { target: { value: "" } })
		fireEvent.click(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsPersonalSave }))
		await drain()

		expect(updatePersonalInfo).toHaveBeenCalledExactlyOnceWith({ ...EMPTY_PERSONAL, firstName: "Ada" })
		expect(cached()?.personal).toEqual({ ...EMPTY_PERSONAL, firstName: "Ada" })
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsPersonalEditAction }))
		const reopened = await screen.findByRole("dialog")
		expect(within(reopened).getByLabelText<HTMLInputElement>(EN_SETTINGS.settingsPersonalCity).value).toBe("")
		expect(within(reopened).getByLabelText<HTMLInputElement>(EN_SETTINGS.settingsPersonalFirstName).value).toBe("Ada")
		expect(within(reopened).getByRole("button", { name: EN_SETTINGS.settingsPersonalSave })).toHaveProperty("disabled", true)
		expect(reads()).toBe(1)
	})

	it("keeps Save off with an inline error while a VAT ID has no country", async () => {
		renderRow(PersonalInfoRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsPersonalEditAction }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsPersonalVatId), { target: { value: "DE123" } })

		expect(within(dialog).getByText(EN_SETTINGS.settingsPersonalVatIdNeedsCountryError)).toBeDefined()
		expect(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsPersonalSave })).toHaveProperty("disabled", true)
	})

	// The server stores its own normalized VAT ID: the save marks the account stale instead of trusting the sent one.
	it("saving a VAT ID marks the account stale without reading it now", async () => {
		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, personal: { ...EMPTY_PERSONAL, country: "Germany" } }))
		renderRow(PersonalInfoRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsPersonalEditAction }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsPersonalVatId), { target: { value: "de 123" } })
		fireEvent.click(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsPersonalSave }))
		await drain()

		expect(updatePersonalInfo).toHaveBeenCalledExactlyOnceWith({ ...EMPTY_PERSONAL, country: "Germany", vatId: "de 123" })
		expect(queryClient.getQueryState(ACCOUNT_QUERY_KEY)?.isInvalidated).toBe(true)
		expect(reads()).toBe(1)
	})

	it("dismissing the personal info dialog drops the unsaved edit", async () => {
		renderRow(PersonalInfoRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsPersonalEditAction }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsPersonalCity), { target: { value: "Draft City" } })
		fireEvent.click(within(dialog).getByRole("button", { name: EN_COMMON.cancel }))
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsPersonalEditAction }))
		const reopened = await screen.findByRole("dialog")
		expect(within(reopened).getByLabelText<HTMLInputElement>(EN_SETTINGS.settingsPersonalCity).value).toBe("Old City")
		expect(updatePersonalInfo).not.toHaveBeenCalled()
	})

	it("flipping versioning and login alerts patches each flag", async () => {
		renderRow(AccountPreferencesRows)
		await drain()

		fireEvent.click(screen.getByRole("switch", { name: EN_SETTINGS.settingsVersioningTitle }))
		await drain()
		fireEvent.click(screen.getByRole("switch", { name: EN_SETTINGS.settingsLoginAlertsTitle }))
		await drain()

		expect(setVersioningEnabled).toHaveBeenCalledExactlyOnceWith(true)
		expect(setLoginAlertsEnabled).toHaveBeenCalledExactlyOnceWith(true)
		expect(cached()).toMatchObject({ versioningEnabled: true, loginAlertsEnabled: true })
		expect(reads()).toBe(1)
	})

	it("a failed toggle leaves the flag untouched", async () => {
		setVersioningEnabled.mockRejectedValue({ species: "plain", message: "boom", label: "boom" })
		renderRow(AccountPreferencesRows)
		await drain()

		fireEvent.click(screen.getByRole("switch", { name: EN_SETTINGS.settingsVersioningTitle }))
		await drain()

		expect(cached()?.versioningEnabled).toBe(false)
		expect(reads()).toBe(1)
	})

	it("exporting the master keys patches the exported flag", async () => {
		renderRow(ExportMasterKeysRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_AUTH.exportMasterKeysAction }))
		const dialog = await screen.findByRole("alertdialog")
		fireEvent.click(within(dialog).getByRole("button", { name: EN_AUTH.exportMasterKeysAction }))
		await drain()

		expect(exportMasterKeys).toHaveBeenCalledOnce()
		expect(cached()?.didExportMasterKeys).toBe(true)
		expect(toastSuccess).toHaveBeenCalledWith(EN_SETTINGS.settingsMasterKeysExportedSuccess)
		expect(reads()).toBe(1)
	})
})

type DriveInner = Extract<SocketEvent, { type: "drive" }>["inner"]

const FILE_UUID = "file-0000-0000-0000-000000000000" as UuidStr
const PARENT_UUID = "parent-0000-0000-0000-000000000000" as UuidStr

const FILE: File = {
	uuid: FILE_UUID,
	stableUUID: undefined,
	parent: PARENT_UUID,
	size: 1_024n,
	favorited: false,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 1_700_000_000_000n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: {
		type: "decoded",
		data: { name: "report.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
	}
}

const RENAMED: FileMeta = {
	type: "decoded",
	data: { name: "renamed.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
}

const STORAGE_EVENTS: DriveInner[] = [
	{ type: "fileNew", file: FILE },
	{ type: "fileArchived", uuid: FILE_UUID, stableUUID: FILE_UUID, newUUID: undefined },
	{ type: "fileArchiveRestored", currentUuid: FILE_UUID, file: FILE },
	{ type: "fileDeletedPermanent", uuid: FILE_UUID, stableUUID: FILE_UUID, versioned: true },
	{ type: "folderDeletedPermanent", uuid: PARENT_UUID },
	{ type: "trashEmpty" },
	{ type: "deleteAll" },
	{ type: "deleteVersioned" }
]

const OTHER_EVENTS: DriveInner[] = [
	{ type: "fileMetadataChanged", uuid: FILE_UUID, metadata: RENAMED },
	{ type: "itemFavorite", item: { type: "file", ...FILE, favorited: true } },
	{ type: "fileMove", file: FILE },
	{ type: "fileTrash", uuid: FILE_UUID, stableUUID: FILE_UUID, newUUID: undefined }
]

// The socket echoes this tab's writes too, and reports every other device's.
describe("drive events and the account", () => {
	it.each(STORAGE_EVENTS.map(inner => [inner.type, inner] as const))("%s marks it stale; the next focus reads once", async (_, inner) => {
		mountAccount()
		await drain()

		handleDriveEvent({ type: "drive", inner, driveMessageId: 0n })
		await drain()

		expect(reads()).toBe(1)
		expect(isInvalidated()).toBe(true)

		focus()
		await drain()
		focus()
		await drain()

		expect(reads()).toBe(2)
	})

	it.each(OTHER_EVENTS.map(inner => [inner.type, inner] as const))("%s leaves it fresh", async (_, inner) => {
		mountAccount()
		await drain()

		handleDriveEvent({ type: "drive", inner, driveMessageId: 0n })
		focus()
		await drain()

		expect(reads()).toBe(1)
		expect(isInvalidated()).toBe(false)
	})
})

// Read-this-session is module state, so these tests run against a fresh copy of the account module.
describe("account first read of the session", () => {
	it("a restored account is read on its first mount, then reused", async () => {
		vi.resetModules()
		const fresh = await import("@/queries/account")
		const { queryClient: freshClient } = await import("@/queries/client")
		freshClient.clear()
		freshClient.setQueryData(fresh.ACCOUNT_QUERY_KEY, { ...ACCOUNT }, { updatedAt: Date.now() })

		const freshWrapper = queryClientWrapper(freshClient)
		const first = renderHook(() => fresh.useAccountQuery(), { wrapper: freshWrapper })
		await waitFor(() => {
			expect(reads()).toBe(1)
		})
		await waitFor(() => {
			expect(freshClient.isFetching()).toBe(0)
		})

		first.unmount()
		renderHook(() => fresh.useAccountQuery(), { wrapper: freshWrapper })
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(reads()).toBe(1)
	})
})
