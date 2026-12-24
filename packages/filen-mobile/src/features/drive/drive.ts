import auth from "@/lib/auth"
import { ErrorKind, type LinkedRootDir, DirMeta_Tags } from "@filen/sdk-rs"
import { linkedRootOf } from "@/features/drive/utils"
import { cacheLinkedListing } from "@/features/drive/linkedListing"
import { linkedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import { unwrapSdkError } from "@/lib/sdkErrors"
import { inputPrompt } from "@/lib/promptFlow"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import alerts from "@/lib/alerts"
import { router } from "@/lib/router"
import { serializeRouteParam } from "@/lib/serializer"
import type { Linked } from "@/hooks/useDrivePath"
import i18n from "@/lib/i18n"
import { enablePublicLink, disablePublicLink, updatePublicLink } from "@/features/drive/drivePublicLink"
import { deletePermanently, trash, restore, emptyTrash, restoreFileVersion, deleteVersion } from "@/features/drive/driveTrash"
import { createDirectory, move } from "@/features/drive/driveDirectory"
import { favorite, rename, setDirColor } from "@/features/drive/driveMetadata"
import { shareWithFilenUser, removeShare } from "@/features/drive/driveShare"
import { beginOutsideRead } from "@/queries/socketSession"
import { driveItemsQuerySeedLinkedRoot } from "@/features/drive/queries/useDriveItems.query"
import logger from "@/lib/logger"
import cache from "@/lib/cache"

// Shared failure path of the link openers: a password-protected link opened without a password
// prompts once and retries with it; a wrong entered password or any other error alerts.
async function handleLinkOpenError({
	error,
	linkUuid,
	password,
	kind,
	retry
}: {
	error: unknown
	linkUuid: string
	password: string | undefined
	kind: "file" | "directory"
	retry: (password: string) => Promise<void>
}): Promise<void> {
	const operation = kind === "file" ? "openLinkedFile" : "openLinkedDirectory"

	if (unwrapSdkError(error)?.kind() === ErrorKind.WrongPassword) {
		if (password) {
			alerts.error(i18n.t("wrong_password"))

			return
		}

		const enteredPassword = await inputPrompt(
			{
				title: i18n.t("password_required"),
				message: kind === "file" ? i18n.t("enter_public_link_file_password") : i18n.t("enter_public_link_directory_password"),
				cancelText: i18n.t("cancel"),
				okText: i18n.t("submit"),
				inputType: "secure-text"
			},
			{ tag: "drive-link", message: `${operation} password prompt failed` },
			{ allowEmpty: true }
		)

		if (enteredPassword !== null) {
			await retry(enteredPassword)
		}

		return
	}

	logger.error("drive-link", `${operation} failed`, { linkUuid, error })
	alerts.error(error)
}

const drive = {
	favorite,
	shareWithFilenUser,
	rename,
	deletePermanently,
	trash,
	setDirColor,
	restoreFileVersion,
	emptyTrash,
	deleteVersion,
	restore,
	removeShare,
	createDirectory,
	move,
	enablePublicLink,
	disablePublicLink,
	updatePublicLink,

	async openLinkedDirectory({
		linkUuid,
		linkKey,
		root,
		password
	}: {
		linkUuid: string
		linkKey: string
		root: LinkedRootDir
		password?: string
	}) {
		const { authedSdkClient } = await auth.getSdkClients()

		const result = await runWithLoading(async () => {
			const read = beginOutsideRead()
			const info = await authedSdkClient.getDirPublicLinkInfo(linkUuid, linkKey)
			const linkedRoot = linkedRootOf(info, password)
			const listing = await authedSdkClient.listLinkedDir(linkedRoot.dir, linkedRoot.meta, undefined)

			return {
				linkedRoot,
				listing,
				read
			}
		})

		if (!result.success) {
			await handleLinkOpenError({
				error: result.error,
				linkUuid,
				password,
				kind: "directory",
				retry: enteredPassword =>
					this.openLinkedDirectory({
						linkUuid,
						linkKey,
						root,
						password: enteredPassword
					})
			})

			return
		}

		const { linkedRoot, listing, read } = result.data
		const linked = {
			uuid: linkUuid,
			key: linkKey,
			rootName: root.inner.meta.tag === DirMeta_Tags.Decoded ? root.inner.meta.inner[0].name : root.inner.uuid,
			password
		} satisfies Linked

		// The link screen decides Save to Cloud Drive from the root in its first render, and nothing re-renders it when a
		// later read caches the root.
		cache.linkedRootByLinkUuid.set(linkUuid, linkedRoot)

		// The screen opens on this listing instead of reading it once more, its subdirectories' link contexts cached.
		driveItemsQuerySeedLinkedRoot(linked, cacheLinkedListing({ ...listing, meta: linkedRoot.meta }), read)

		router.push({
			pathname: "/linkedDir/[uuid]",
			params: {
				linked: serializeRouteParam(linked)
			}
		})
	},

	async openLinkedFile({ linkUuid, fileKey, password }: { linkUuid: string; fileKey: string; password?: string }) {
		const { authedSdkClient } = await auth.getSdkClients()

		const result = await runWithLoading(async () => {
			return authedSdkClient.getLinkedFile(linkUuid, fileKey, password)
		})

		if (!result.success) {
			await handleLinkOpenError({
				error: result.error,
				linkUuid,
				password,
				kind: "file",
				retry: enteredPassword =>
					this.openLinkedFile({
						linkUuid,
						fileKey,
						password: enteredPassword
					})
			})

			return
		}

		cache.linkedFileByUuid.set(result.data.uuid, result.data)

		router.push({
			pathname: "/linkedFile",
			params: {
				item: serializeRouteParam(linkedFileIntoDriveItem(result.data))
			}
		})
	},

	// cache.rootUuid is set at boot for every authed session; the SDK is only the fallback.
	async getRootUuid(): Promise<string> {
		if (cache.rootUuid !== null) {
			return cache.rootUuid
		}

		const { authedSdkClient } = await auth.getSdkClients()

		return authedSdkClient.root().uuid
	}
}

export default drive
