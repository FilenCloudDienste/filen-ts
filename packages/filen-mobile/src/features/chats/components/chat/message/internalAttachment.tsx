import { DirColor, MaybeEncryptedUniffi_Tags, DirMeta_Tags } from "@filen/sdk-rs"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import { cn, formatBytes, run } from "@filen/shared"
import { Fragment } from "react"
import { simpleDate } from "@/lib/time"
import { FileIcon, DirectoryIcon } from "@/components/itemIcons"
import { PressableScale } from "@/components/ui/pressables"
import alerts from "@/lib/alerts"
import drive from "@/features/drive/drive"
import { openLinkedFilePreview } from "@/features/drive/linkedFilePreview"
import { cannotDecryptPlaceholder } from "@/lib/decryption"
import { t as i18nT } from "@/lib/i18n"
import { type InternalLinkData } from "@/features/chats/utils"
import logger from "@/lib/logger"

export const InternalAttachment = ({ data, maxWidth, fromSelf }: { data: InternalLinkData; maxWidth: number; fromSelf: boolean }) => {
	// The own card is blue in both themes, so its text is a fixed white (see regexed.tsx). 90% is the most
	// transparent white that keeps 4.5:1 on it.
	const nameClassName = fromSelf ? "text-white" : undefined
	const detailClassName = cn("text-xs", fromSelf ? "text-white/90" : "text-muted-foreground")

	return (
		<PressableScale
			className={cn(
				"items-center justify-center rounded-2xl overflow-hidden flex-row px-10 py-4 gap-4",
				fromSelf ? "bg-blue-600" : "bg-background-tertiary"
			)}
			style={{
				width: maxWidth
			}}
			onPress={async () => {
				if (data.type === "directory") {
					if (data.info.root.inner.meta.tag !== DirMeta_Tags.Decoded) {
						alerts.notice(i18nT("cannot_decrypt_toast"))

						return
					}

					const result = await run(async () => {
						return await drive.openLinkedDirectory({
							linkUuid: data.info.link.linkUuid,
							linkKey: data.info.link.linkKey,
							root: data.info.root
						})
					})

					if (!result.success) {
						logger.error("chats", "openLinkedDirectory failed", { error: result.error })
						alerts.error(result.error)

						return
					}

					return
				}

				if (data.file.name.tag !== MaybeEncryptedUniffi_Tags.Decrypted) {
					alerts.notice(i18nT("cannot_decrypt_toast"))

					return
				}

				if (data.previewType === "unknown") {
					const result = await run(async () => {
						return await drive.openLinkedFile({
							linkUuid: data.linkUuid,
							fileKey: data.fileKey
						})
					})

					if (!result.success) {
						logger.error("chats", "openLinkedFile failed", { error: result.error })
						alerts.error(result.error)

						return
					}

					return
				}

				openLinkedFilePreview(data.file)
			}}
		>
			{data.type === "directory" ? (
				<Fragment>
					<DirectoryIcon
						width={32}
						height={32}
						color={new DirColor.Default()}
					/>
					<View className="flex-col w-full h-auto bg-transparent">
						<Text
							className={nameClassName}
							numberOfLines={1}
							ellipsizeMode="middle"
						>
							{data.info.root.inner.meta.tag === DirMeta_Tags.Decoded
								? data.info.root.inner.meta.inner[0].name
								: cannotDecryptPlaceholder(data.info.root.inner.uuid)}
						</Text>
						<Text className={detailClassName}>
							{simpleDate(
								// A Date, since simpleDate reads small numbers as seconds.
								new Date(
									Number(
										data.info.root.inner.meta.tag === DirMeta_Tags.Decoded && data.info.root.inner.meta.inner[0].created
											? data.info.root.inner.meta.inner[0].created
											: data.info.root.inner.timestamp
									)
								)
							)}
						</Text>
					</View>
				</Fragment>
			) : (
				<Fragment>
					<FileIcon
						width={32}
						height={32}
						name={data.file.name.tag === MaybeEncryptedUniffi_Tags.Decrypted ? data.file.name.inner[0] : data.file.uuid}
						mime={data.file.mime.tag === MaybeEncryptedUniffi_Tags.Decrypted ? data.file.mime.inner[0] : undefined}
					/>
					<View className="flex-col w-full h-auto bg-transparent">
						<Text
							className={nameClassName}
							numberOfLines={1}
							ellipsizeMode="middle"
						>
							{data.file.name.tag === MaybeEncryptedUniffi_Tags.Decrypted
								? data.file.name.inner[0]
								: cannotDecryptPlaceholder(data.file.uuid)}
						</Text>
						<Text className={detailClassName}>{formatBytes(Number(data.file.size))}</Text>
					</View>
				</Fragment>
			)}
		</PressableScale>
	)
}

export default InternalAttachment
