import { onlineManager } from "@tanstack/react-query"
import { router, goBackIfPossible } from "@/lib/router"
import auth from "@/lib/auth"
import alerts from "@/lib/alerts"
import cache from "@/lib/cache"
import logger from "@/lib/logger"
import { t } from "@/lib/i18n"
import { classifyParentLookup, run } from "@filen/shared"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { isUnlockedForeground, onUnlockedForegroundChange, whenUnlockedForeground } from "@/lib/unlockedForeground"
import { chatDisplayName, driveItemDisplayName, noteDisplayTitle } from "@/lib/decryption"
import { isTrashParent, unwrapDirMeta, unwrapParentUuid, unwrappedDirIntoDriveItem } from "@/lib/sdkUnwrap"
import { chatsQueryFetch, chatsQueryGet } from "@/features/chats/queries/useChats.query"
import { notesQueryFetch, notesQueryGet } from "@/features/notes/queries/useNotesQuery"
import homeScreenShortcuts from "@/features/homeScreen/homeScreenShortcuts"
import { targetPathname, type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"
import useAppStore from "@/stores/useApp.store"
import { reachPathname } from "@/features/homeScreen/homeScreenNavigation"
import { type Chat, type DriveItem, type Note } from "@/types"

// null: an item whose name could not be decrypted.
type FoundItem = { name: string | null }

function foundNote(list: Note[] | undefined, uuid: string): FoundItem | null {
	const note = list?.find(n => n.uuid === uuid)

	return note ? { name: note.undecryptable ? null : noteDisplayTitle(note) } : null
}

function foundChat(list: Chat[] | undefined, uuid: string, userId: bigint): FoundItem | null {
	const chat = list?.find(c => c.uuid === uuid)

	return chat ? { name: chat.undecryptable ? null : chatDisplayName(chat, userId, t("just_you")) } : null
}

function foundDirectory(item: DriveItem): FoundItem {
	return { name: item.data.undecryptable ? null : driveItemDisplayName(item) }
}

function findCached({ kind, uuid }: HomeScreenTarget, userId: bigint): FoundItem | null {
	switch (kind) {
		case "note": {
			return foundNote(notesQueryGet(), uuid)
		}

		case "chat": {
			return foundChat(chatsQueryGet(), uuid, userId)
		}

		case "directory": {
			const item = cache.uuidToAnyDriveItem.get(uuid)
			const dir = cache.getNormalDir(uuid)

			// The trash listing caches its directories too.
			if (!item || !dir || isTrashParent(dir.parent)) {
				return null
			}

			return foundDirectory(item)
		}
	}
}

async function findRemote({ kind, uuid }: HomeScreenTarget, userId: bigint): Promise<FoundItem | null> {
	switch (kind) {
		case "note": {
			return foundNote(await notesQueryFetch(), uuid)
		}

		case "chat": {
			return foundChat(await chatsQueryFetch(), uuid, userId)
		}

		case "directory": {
			const { authedSdkClient } = await auth.getSdkClients()
			const dir = await authedSdkClient.getDirOptional(uuid)

			if (!dir || isTrashParent(dir.parent)) {
				return null
			}

			// The server keeps resolving what is inside a trashed directory as alive, under its normal parent, so
			// only that parent's own parent shows it. One level, as in offlineSync: deeper inside, it counts as present.
			const parentUuid = unwrapParentUuid(dir.parent)

			if (
				parentUuid &&
				parentUuid !== authedSdkClient.root().uuid &&
				classifyParentLookup(await authedSdkClient.getDirOptional(parentUuid), false) === "trashContained"
			) {
				return null
			}

			const item = unwrappedDirIntoDriveItem(unwrapDirMeta(dir))

			// So the listing about to open does not look the directory up again.
			cache.cacheNewNormalDir(dir, item)

			return foundDirectory(item)
		}
	}
}

// The store learns a pushed pathname a moment after the push: waited for, so what follows sees where the push landed.
const PUSH_TIMEOUT_MS = 10_000

let latestOpen = 0

type OpenParams = {
	target: HomeScreenTarget
	// When the tap's time to open runs out (a Date.now() value): see TAP_TTL_MS.
	expiresAt: number
	userId: bigint
	leaveToTabs: (tab?: "drive") => Promise<boolean>
}

/**
 * Opens what a tapped shortcut points at, or says that it is gone. `leaveToTabs` closes whatever is open above
 * the tabs, switches to the given tab, and resolves to whether it could: a target then always opens over the
 * tabs, so it is never stacked on another copy of itself and a directory never brings a second tab bar.
 */
export async function openHomeScreenTarget(params: OpenParams): Promise<void> {
	// Whether the app was left (sent to the background or locked) since the tap was taken.
	let left = false
	const stopWatching = onUnlockedForegroundChange(() => {
		if (!isUnlockedForeground()) {
			left = true
		}
	})

	try {
		await openTarget(params, () => left)
	} finally {
		stopWatching()
	}
}

async function openTarget({ target, expiresAt, userId, leaveToTabs }: OpenParams, wasLeft: () => boolean): Promise<void> {
	const open = ++latestOpen
	const pathname = targetPathname(target)
	// Every wait ends with the app unlocked and in front, and only the last tapped shortcut goes on. Once the app
	// was left, the open goes on only within the tap's time, like a tap that waited for an unlock: coming back
	// later, from the normal launcher icon, is not a request to open it.
	const stillWanted = async (): Promise<boolean> => {
		await whenUnlockedForeground()

		return open === latestOpen && (!wasLeft() || Date.now() <= expiresAt)
	}

	// Resolves to whether the item is now in front.
	const show = async (item: FoundItem): Promise<boolean> => {
		if (useAppStore.getState().pathname !== pathname) {
			// Pushed from another tab, a directory would replace the drive tab's current one instead.
			if (!(await leaveToTabs(target.kind === "directory" ? "drive" : undefined)) || !(await stillWanted())) {
				return false
			}

			// Leaving may have landed on it: a directory under what was open.
			if (
				!(await reachPathname(
					current => current === pathname,
					() => router.push(pathname),
					PUSH_TIMEOUT_MS
				))
			) {
				return false
			}
		}

		void homeScreenShortcuts.refreshLabel(target, item.name)

		return true
	}

	const cached = findCached(target, userId)
	const isOnline = onlineManager.isOnline()
	const shownCached = cached ? await show(cached) : false

	if (!isOnline) {
		if (!cached) {
			alerts.error(t("home_screen_item_offline"))
		}

		return
	}

	const found = await (cached ? run : runWithLoading)(() => findRemote(target, userId))

	if (!found.success) {
		logger.warn("homeScreen", "looking up a shortcut's item failed", { error: found.error, kind: target.kind })

		// The query cache reports a failed list read itself.
		if (!cached && target.kind === "directory" && (await stillWanted())) {
			alerts.error(found.error)
		}

		return
	}

	if (!(await stillWanted())) {
		return
	}

	if (found.data) {
		if (!cached) {
			await show(found.data)
		} else if (shownCached && found.data.name !== cached.name) {
			// Renamed since the cache was filled.
			void homeScreenShortcuts.refreshLabel(target, found.data.name)
		}

		return
	}

	// The note screen closes itself once its note leaves the list.
	if (target.kind !== "note" && useAppStore.getState().pathname === pathname) {
		goBackIfPossible()
	}

	alerts.error(t("home_screen_item_gone"))
}
