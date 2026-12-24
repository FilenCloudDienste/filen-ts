import { useIncomingShare, type ResolvedSharePayload } from "expo-sharing"
import { useTranslation } from "react-i18next"
import { ScreenBody } from "@/components/ui/safeAreaView"
import ListEmpty from "@/components/ui/listEmpty"
import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import SettingsHeader from "@/components/ui/settingsHeader"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { useNavigation, useFocusEffect } from "expo-router"
import VirtualList from "@/components/ui/virtualList"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import * as FileSystem from "expo-file-system"
import transfers from "@/features/transfers/transfers"
import { run, formatBytes } from "@filen/shared"
import alerts from "@/lib/alerts"
import { uploadQuotaRefusal } from "@/features/transfers/quota"
import useIsOnline from "@/hooks/useIsOnline"
import { selectDriveDirectory } from "@/features/drive/driveSelectSession"
import { planUploadNames, type PlannedUploadNames } from "@/features/drive/nameConflicts"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { newTmpFile } from "@/lib/tmp"
import { isEqual } from "es-toolkit"
import useIncomingShareStore from "@/features/incomingShare/store/useIncomingShare.store"
import Image from "@/components/ui/image"
import { getPreviewType } from "@/lib/previewType"
import { FileIcon } from "@/components/itemIcons"
import ListRow from "@/components/ui/listRow"
import Text from "@/components/ui/text"
import Ionicons from "@expo/vector-icons/Ionicons"
import logger from "@/lib/logger"
import { uploadNameOrOwn } from "@/lib/uploadNames"
import { isIncomingShareLoading, incomingShareAction, isStagedShareFile } from "@/features/incomingShare/utils"

type UploadableSharePayload = ResolvedSharePayload & {
	contentUri: string
	originalName: string
}

function Payload({ payload }: { payload: UploadableSharePayload }) {
	const previewType = getPreviewType(payload.originalName)

	return (
		<ListRow
			separator={true}
			density="relaxed"
			leading={
				previewType === "image" ? (
					<Image
						className="bg-transparent"
						source={{
							uri: payload.contentUri
						}}
						style={{
							width: 32,
							height: 32
						}}
						contentFit="contain"
						cachePolicy="none"
						recyclingKey={`thumbnail-${payload.contentUri}`}
					/>
				) : (
					<FileIcon
						name={payload.originalName}
						width={32}
						height={32}
					/>
				)
			}
			title={payload.originalName}
			subtitle={typeof payload.contentSize === "number" ? formatBytes(payload.contentSize) : undefined}
		/>
	)
}

/**
 * Stands in for the confirm button while offline (#104).
 *
 * The button is hidden rather than disabled — the upload genuinely cannot start — which left this
 * screen with no action and nothing explaining why. Nor is there another signal to fall back on:
 * the global offline banner is gated to UNAUTHED surfaces, and the floating bar's offline chip only
 * mounts on the tabs, so a share opened straight from the OS share sheet has neither.
 *
 * Rendered through the list's header slot rather than as a sibling above it, because the header is
 * transparent on iOS: a sibling would sit behind it, while the list already insets its own content.
 */
function OfflineNotice() {
	const { t } = useTranslation()
	const textWarning = useResolveClassNames("text-warning")

	return (
		<ListRow
			separator={true}
			density="relaxed"
			leading={
				<Ionicons
					name="cloud-offline-outline"
					size={32}
					color={textWarning.color as string}
				/>
			}
			title={
				<Text
					className="text-warning"
					numberOfLines={1}
				>
					{t("youre_offline")}
				</Text>
			}
			subtitle={t("shares_offline_description")}
		/>
	)
}

function IncomingShare() {
	const { t } = useTranslation()
	const insets = useSafeAreaInsets()
	const { resolvedSharedPayloads, sharedPayloads, isResolving, error } = useIncomingShare()
	const textBlue500 = useResolveClassNames("text-blue-500")
	const navigation = useNavigation()
	const currentPayloadsRef = useRef<ResolvedSharePayload[]>([])
	// Bumped whenever a NEW share batch replaces the current one — handleUpload snapshots it to
	// detect a mid-flight supersede (its closure batch is then no longer the current one).
	const shareGenerationRef = useRef(0)
	// The generation of the batch being uploaded: a batch that replaced it can be uploaded meanwhile.
	const uploadingGenerationRef = useRef<number | null>(null)
	// Changes as soon as a new share arrives, before its files are resolved and the generation moves on.
	const latestSharedPayloadsRef = useRef(sharedPayloads)
	const isOnline = useIsOnline()

	const payloads = resolvedSharedPayloads.filter(
		(payload): payload is UploadableSharePayload => isStagedShareFile(payload.contentUri) && Boolean(payload.originalName)
	)

	// One decision drives both the confirm button and the offline notice — see incomingShareAction.
	const action = incomingShareAction({
		hasPayloads: payloads.length > 0,
		isOnline
	})

	// Marks the first completed resolution attempt (isResolving true -> false transition). The
	// hook only flips isResolving in a post-commit effect, so the sync-parsed sharedPayloads
	// list carries the "something was shared, resolution is coming" signal for the first frames.
	const wasResolvingRef = useRef(false)
	const [hasResolvedOnce, setHasResolvedOnce] = useState(false)

	useEffect(() => {
		if (isResolving) {
			wasResolvingRef.current = true
		} else if (wasResolvingRef.current) {
			setHasResolvedOnce(true)
		}
	}, [isResolving])

	// Spin only while resolution is running or genuinely pending — a completed-but-empty
	// resolution (or an empty sync parse) renders the empty state instead of spinning forever.
	const isLoadingPayloads = isIncomingShareLoading({
		isResolving,
		hasError: error !== null,
		sharedCount: sharedPayloads.length,
		resolvedCount: resolvedSharedPayloads.length,
		hasResolvedOnce
	})

	useEffect(() => {
		latestSharedPayloadsRef.current = sharedPayloads
	}, [sharedPayloads])

	useEffect(() => {
		useIncomingShareStore.getState().setScreenMounted(true)

		return () => {
			useIncomingShareStore.getState().setScreenMounted(false)
		}
	}, [])

	const clear = useCallback(async (paylodsToClear: ResolvedSharePayload[]) => {
		await run(() => {
			for (const payload of paylodsToClear) {
				// A web link's address is not a file, and a throw here would leave the rest staged.
				if (!isStagedShareFile(payload.contentUri)) {
					continue
				}

				const file = new FileSystem.File(payload.contentUri)

				if (file.exists) {
					file.delete()
				}
			}
		})
	}, [])

	useEffect(() => {
		if (!isResolving && !error && !isEqual(currentPayloadsRef.current, resolvedSharedPayloads)) {
			// While an upload flow is mid-flight (destination picker open / staging copies), its
			// batch's source files must survive — deleting them here made the later file.copy()
			// throw and failed the whole upload. handleUpload owns that batch's cleanup (its
			// per-file defers plus the generation check in its finally).
			if (uploadingGenerationRef.current !== shareGenerationRef.current) {
				clear(currentPayloadsRef.current)
			}

			shareGenerationRef.current += 1
			currentPayloadsRef.current = resolvedSharedPayloads
		}
	}, [resolvedSharedPayloads, clear, isResolving, error])

	useEffect(() => {
		const unsubscribe = navigation.addListener("removed", () => {
			clear(currentPayloadsRef.current)
		})

		// "removed" is delivered after this screen's effect cleanup has run, so unsubscribing at once would
		// drop it.
		return () => {
			queueMicrotask(unsubscribe)
		}
	}, [navigation, clear])

	const handleUpload = useCallback(async () => {
		const batch = payloads
		const generation = shareGenerationRef.current

		if (uploadingGenerationRef.current === generation) {
			return
		}

		uploadingGenerationRef.current = generation

		let names: PlannedUploadNames | null = null

		try {
			const selectResult = await run(async () => {
				return await selectDriveDirectory()
			})

			if (!selectResult.success) {
				logger.error("incomingShare", "failed to open directory picker", { error: selectResult.error })
				alerts.error(selectResult.error)

				return
			}

			const remoteDir = selectResult.data

			if (!remoteDir) {
				return
			}

			// Names the directory holds are asked about before anything is staged, so a dismissed prompt leaves the share as
			// it is. A name the SDK refuses uploads encoded; the OS's junk is left out.
			const uploadable = batch.flatMap(payload => {
				const name = uploadNameOrOwn(payload.originalName)

				return name === null ? [] : [{ payload, name }]
			})
			const planned = await planUploadNames({ parent: remoteDir, names: uploadable.map(({ name }) => name), behindLoader: true })

			names = planned

			if (planned === null) {
				return
			}

			const sending = uploadable.filter((_, index) => !planned.skipped.has(index))

			const assetsResult = await runWithLoading(async defer => {
				// Both share extensions name a staged source by display name only, so same-named items share one
				// file: those copy, and a unique one moves (a same-volume rename) instead of duplicating its bytes.
				const sourceCounts = new Map<string, number>()

				for (const { payload } of sending) {
					sourceCounts.set(payload.contentUri, (sourceCounts.get(payload.contentUri) ?? 0) + 1)
				}

				// Settled one by one: a file that can't be read fails alone, and no source goes while a copy still reads it.
				return await Promise.allSettled(
					sending.map(async ({ payload, name }) => {
						const file = new FileSystem.File(payload.contentUri)

						// A fresh handle: move() rebinds `file` to the tmp path.
						defer(() => {
							const source = new FileSystem.File(payload.contentUri)

							if (source.exists) {
								source.delete()
							}
						})

						const tmpFile = newTmpFile()

						if (tmpFile.exists) {
							tmpFile.delete()
						}

						try {
							if ((sourceCounts.get(payload.contentUri) ?? 0) > 1) {
								await file.copy(tmpFile)
							} else {
								await file.move(tmpFile)
							}
						} catch (e) {
							if (tmpFile.exists) {
								tmpFile.delete()
							}

							throw e
						}

						return {
							name,
							file: tmpFile
						}
					})
				)
			})

			if (!assetsResult.success) {
				logger.error("incomingShare", "failed to stage share payloads in tmp dir", {
					error: assetsResult.error,
					payloadCount: sending.length
				})
				alerts.error(assetsResult.error)

				return
			}

			const assets = assetsResult.data.flatMap(staged => (staged.status === "fulfilled" ? [staged.value] : []))

			clear(batch)

			// Closed even when nothing was staged: the sources are gone, so there is nothing left to retry. A share that
			// arrived meanwhile keeps the screen open for its own batch.
			if (latestSharedPayloadsRef.current === sharedPayloads) {
				navigation.getParent()?.goBack()
			}

			for (const staged of assetsResult.data) {
				if (staged.status === "rejected") {
					logger.error("incomingShare", "failed to stage a shared file in tmp dir", {
						error: staged.reason,
						payloadCount: sending.length
					})
					alerts.error(staged.reason)
				}
			}

			if (assets.length === 0) {
				return
			}

			// Refused before any transfer row exists, shown like a failed upload; the tmp copies go.
			const refusal = await uploadQuotaRefusal(assets.map(asset => asset.file.size))

			if (refusal) {
				for (const asset of assets) {
					if (asset.file.exists) {
						asset.file.delete()
					}
				}

				alerts.error(refusal)

				return
			}

			// One scope per file: a failure leaves the others their files, and their names stay claimed until all have settled.
			const results = await Promise.all(
				assets.map(
					async asset =>
						await run(async defer => {
							defer(() => {
								if (asset.file.exists) {
									asset.file.delete()
								}
							})

							return await transfers.upload({
								localFileOrDir: asset.file,
								parent: remoteDir,
								name: planned.settle(asset.name)
							})
						})
				)
			)

			for (const result of results) {
				if (!result.success) {
					logger.error("incomingShare", "upload of a shared file failed", { error: result.error, assetCount: assets.length })
					alerts.error(result.error)
				}
			}
		} finally {
			if (uploadingGenerationRef.current === generation) {
				uploadingGenerationRef.current = null
			}

			names?.release()

			// A new batch replaced this one mid-flight: nothing references this batch's source
			// files anymore (the swap effect deliberately skipped deleting them) — clean them up
			// on every exit path, including a cancelled destination pick.
			if (shareGenerationRef.current !== generation) {
				clear(batch)
			}
		}
	}, [payloads, sharedPayloads, navigation, clear])

	useFocusEffect(
		useCallback(() => {
			useIncomingShareStore.getState().setProcess(false)

			return () => {
				useIncomingShareStore.getState().setProcess(false)
			}
		}, [])
	)

	return (
		<Fragment>
			<SettingsHeader
				title={t("saved_shares")}
				icon="close"
				onDismiss={() => {
					navigation.getParent()?.goBack()
				}}
				rightItems={
					action === "confirm"
						? [
								{
									type: "button",
									icon: {
										name: "checkmark-outline",
										color: textBlue500.color,
										size: 20
									},
									props: {
										accessibilityLabel: t("upload"),
										onPress: handleUpload
									}
								}
							]
						: undefined
				}
			/>
			<ScreenBody>
				<VirtualList
					data={payloads}
					loading={isLoadingPayloads}
					headerComponent={action === "offlineNotice" ? () => <OfflineNotice /> : undefined}
					contentContainerStyle={{
						paddingBottom: insets.bottom
					}}
					emptyComponent={() =>
						error ? (
							<ListEmpty
								icon="warning-outline"
								title={t("error_resolving_shares")}
								description={t("error_resolving_shares_description")}
							/>
						) : (
							<ListEmpty
								icon="document-outline"
								title={t("no_resolved_shares")}
								description={t("no_resolved_shares_description")}
							/>
						)
					}
					renderItem={({ item: payload }) => {
						return <Payload payload={payload} />
					}}
					keyExtractor={payload => payload.contentUri}
				/>
			</ScreenBody>
		</Fragment>
	)
}

export default IncomingShare
