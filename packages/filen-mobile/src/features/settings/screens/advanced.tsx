import { useSafeAreaInsets } from "react-native-safe-area-context"
import { ScreenBody } from "@/components/ui/safeAreaView"
import { Group, type Button } from "@/components/ui/settingsGroup"
import { Fragment, useState, useEffect } from "react"
import { Platform, AppState } from "react-native"
import useDismissStack from "@/hooks/useDismissStack"
import { Image } from "expo-image"
import {
	run,
	formatBytes,
	TRANSFER_PERFORMANCE_PRESETS,
	MOBILE_CUSTOM_CONCURRENCY_MAX,
	FILES_AT_ONCE_OVERRIDES,
	FILES_AT_ONCE_MAX,
	TRANSFER_LIMIT_MBPS_MIN,
	TRANSFER_LIMIT_MBPS_MAX,
	mobileTransferValues,
	filesAtOnceOf,
	normalizeFilesAtOnce,
	isFilesAtOncePreset,
	parseFilesAtOnceInput,
	isTransferLimitPreset,
	transferLimitMbps,
	parseTransferLimitMbpsInput,
	transferLimitOptions,
	type TransferPerformancePreset,
	type TransferPerformanceChoice,
	type FilesAtOnceOverride
} from "@filen/shared"
import SettingsHeader from "@/components/ui/settingsHeader"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { shareTmpFile } from "@/lib/share"
import prompts from "@/lib/prompts"
import { confirmPrompt, inputPrompt } from "@/lib/promptFlow"
import alerts from "@/lib/alerts"
import thumbnails from "@/lib/thumbnails"
import fileCache from "@/lib/fileCache"
import rawPreviewCache from "@/lib/rawPreviewCache"
import audioCache from "@/features/audio/audioCache"
import sandboxCache from "@/lib/sandboxCache"
import offline from "@/features/offline/offline"
import offlineSync from "@/features/offline/offlineSync"
import diagnostics from "@/features/settings/diagnostics"
import useCacheSizesQuery, { invalidateCacheSizesQuery } from "@/features/settings/queries/useCacheSizes.query"
import { useTranslation } from "react-i18next"
import i18n from "@/lib/i18n"
import { CONVERT_HEIC_TO_JPG_ENABLED_SECURE_STORE_KEY, DEFAULT_CONVERT_HEIC_TO_JPG_ENABLED } from "@/lib/imageConversion"
import { sweepTmpDir } from "@/lib/tmp"
import { sweepStrayDownloadFiles } from "@/lib/fsUtils"
import useTransfersStore from "@/features/transfers/store/useTransfers.store"
import useOfflineStore from "@/features/offline/store/useOffline.store"
import useCameraUploadStore from "@/features/cameraUpload/store/useCameraUpload.store"
import { useSecureStore } from "@/lib/secureStore"
import { useShowDotFilen } from "@/features/drive/driveHiddenItems"
import foregroundService, {
	TRANSFERS_FOREGROUND_SERVICE_ENABLED_SECURE_STORE_KEY,
	DEFAULT_TRANSFERS_FOREGROUND_SERVICE_ENABLED,
	backgroundTransfersNotificationGap,
	type PermissionStatus
} from "@/features/transfers/foregroundService"
import logger from "@/lib/logger"
import auth from "@/lib/auth"
import { actionSheet } from "@/providers/actionSheet.provider"
import {
	transferLimitLabel,
	storedLimitToKbps,
	kbpsToStoredLimit,
	normalizeTransferChoice,
	normalizeCustomConcurrency,
	parseCustomConcurrency,
	useTransferPerformanceChoice,
	useCustomConcurrency,
	useUploadLimitKbps,
	useDownloadLimitKbps,
	useFilesAtOnce
} from "@/features/settings/transferConfig"
import { useCustomChoice, CustomNumberField } from "@/features/settings/components/customNumberField"
import View, { KeyboardAwareScrollView } from "@/components/ui/view"
import { PIP_ENABLED_SECURE_STORE_KEY, DEFAULT_PIP_ENABLED, HAPTICS_ENABLED_SECURE_STORE_KEY, DEFAULT_HAPTICS_ENABLED } from "@/constants"

const SIZE_LOADING_PLACEHOLDER = "…"

const mbpsUnit = (): string => "MB/s"

// Unlimited plus the listed limits; any other stored limit shows as Custom.
const LIMIT_PRESETS_KBPS = transferLimitOptions(0)

// Lines a Custom field's row up with the titles of the icon rows above it.
const FIELD_ROW_LEADING = <View className="bg-transparent w-[22px]" />

// The sweeps delete live .filendl partials and staging files if allowed to race a
// download/sync — gate on every store that can put one in flight. fileCache preview
// fills don't surface here; they are seconds-long and re-derivable, an accepted
// residual of the store-gated design.
function transfersOrSyncsActive(): boolean {
	return (
		useTransfersStore.getState().transfers.length > 0 || useOfflineStore.getState().syncing || useCameraUploadStore.getState().syncing
	)
}

function formatSize(value: number | undefined): string {
	if (typeof value !== "number") {
		return SIZE_LOADING_PLACEHOLDER
	}

	return formatBytes(value)
}

// Stale thumbnail file:// URIs may still be held in expo-image's caches after the underlying
// files are deleted — invalidate both layers so the next render fetches fresh bytes.
async function clearExpoImageCache(): Promise<void> {
	await Promise.all([
		Image.clearMemoryCache().catch(err => {
			logger.warn("settings", "Failed to clear expo-image memory cache", { error: err })

			return false
		}),
		Image.clearDiskCache().catch(err => {
			logger.warn("settings", "Failed to clear expo-image disk cache", { error: err })

			return false
		})
	])
}

async function confirmAndRun(options: {
	title: string
	message: string
	action: () => Promise<void>
	successMessage: string
}): Promise<void> {
	const confirmed = await confirmPrompt(
		{
			title: options.title,
			message: options.message,
			okText: i18n.t("clear"),
			cancelText: i18n.t("cancel"),
			destructive: true
		},
		{ tag: "settings", message: "clear cache confirmation prompt failed" }
	)

	if (!confirmed) {
		return
	}

	const result = await runWithLoading(async () => {
		await options.action()
	})

	if (!result.success) {
		logger.error("settings", "clear cache action failed", { error: result.error })
		alerts.error(result.error)

		return
	}

	alerts.normal(options.successMessage)

	await invalidateCacheSizesQuery()
}

function Advanced() {
	const dismiss = useDismissStack()
	const insets = useSafeAreaInsets()
	const { t } = useTranslation()

	const cacheSizesQuery = useCacheSizesQuery()
	const sizes = cacheSizesQuery.data

	const [foregroundServiceEnabled, setForegroundServiceEnabled] = useSecureStore<boolean>(
		TRANSFERS_FOREGROUND_SERVICE_ENABLED_SECURE_STORE_KEY,
		DEFAULT_TRANSFERS_FOREGROUND_SERVICE_ENABLED
	)

	const [notificationStatus, setNotificationStatus] = useState<PermissionStatus>("notDetermined")

	useEffect(() => {
		if (Platform.OS !== "android") {
			return
		}

		const refresh = () => {
			foregroundService
				.getStatus()
				.then(setNotificationStatus)
				.catch(error => {
					logger.warn("transfers-fgs", "notification status refresh failed", { error })
				})
		}

		refresh()

		// Re-check when returning to the app (e.g. after the user changed notifications in OS settings) so the
		// warning + open-settings affordance reflect a revoked or re-granted permission.
		const subscription = AppState.addEventListener("change", state => {
			if (state === "active") {
				refresh()
			}
		})

		return () => {
			subscription.remove()
		}
	}, [])

	const notificationGap = backgroundTransfersNotificationGap(foregroundServiceEnabled, notificationStatus)

	const [convertHeic, setConvertHeic] = useSecureStore<boolean>(
		CONVERT_HEIC_TO_JPG_ENABLED_SECURE_STORE_KEY,
		DEFAULT_CONVERT_HEIC_TO_JPG_ENABLED
	)

	const [pipEnabled, setPipEnabled] = useSecureStore<boolean>(PIP_ENABLED_SECURE_STORE_KEY, DEFAULT_PIP_ENABLED)

	const [hapticsEnabled, setHapticsEnabled] = useSecureStore<boolean>(HAPTICS_ENABLED_SECURE_STORE_KEY, DEFAULT_HAPTICS_ENABLED)

	const [showDotFilen, setShowDotFilen] = useShowDotFilen()

	const [transferChoiceRaw, setTransferChoice] = useTransferPerformanceChoice()
	const [customConcurrencyRaw, setCustomConcurrency] = useCustomConcurrency()
	const transferChoice = normalizeTransferChoice(transferChoiceRaw)
	const customConcurrency = normalizeCustomConcurrency(customConcurrencyRaw)
	const [uploadLimitKbps, setUploadLimitKbps] = useUploadLimitKbps()
	const [downloadLimitKbps, setDownloadLimitKbps] = useDownloadLimitKbps()

	const [filesAtOnceRaw, setFilesAtOnce] = useFilesAtOnce()
	const filesAtOnce = normalizeFilesAtOnce(filesAtOnceRaw)
	const filesAtOnceCustom = useCustomChoice(filesAtOnce, isFilesAtOncePreset)
	const uploadLimitCustom = useCustomChoice(storedLimitToKbps(uploadLimitKbps), isTransferLimitPreset)
	const downloadLimitCustom = useCustomChoice(storedLimitToKbps(downloadLimitKbps), isTransferLimitPreset)

	const presetLabels: Record<TransferPerformancePreset, string> = {
		slowConnection: t("transfer_preset_slow_connection"),
		batterySaver: t("transfer_preset_battery_saver"),
		balanced: t("transfer_preset_balanced"),
		performance: t("transfer_preset_performance"),
		maximum: t("transfer_preset_maximum")
	}

	const speedDescriptions: Record<TransferPerformanceChoice, string> = {
		slowConnection: t("transfer_speed_description_slow_connection"),
		batterySaver: t("transfer_speed_description_battery_saver"),
		balanced: t("transfer_speed_description_balanced"),
		performance: t("transfer_speed_description_performance"),
		maximum: t("transfer_speed_description_maximum"),
		custom: t("transfer_speed_description_custom")
	}

	const autoFilesAtOnce = filesAtOnceOf(transferChoice, undefined)
	const autoFilesAtOnceLabel =
		autoFilesAtOnce === 0 ? t("transfer_files_at_once_auto_no_limit") : t("transfer_files_at_once_auto", { value: autoFilesAtOnce })

	const filesAtOnceLabel = (override: FilesAtOnceOverride | undefined): string =>
		override === undefined ? autoFilesAtOnceLabel : String(override)

	const applyTransferChoice = (choice: TransferPerformanceChoice, custom: number): void => {
		setTransferChoice(choice)

		void auth.applyTransferPerformance(choice, custom, filesAtOnce)
	}

	const promptCustomConcurrency = async (): Promise<void> => {
		const input = await inputPrompt(
			{
				title: t("transfer_custom_concurrency_title"),
				message: t("transfer_custom_concurrency_message", { max: MOBILE_CUSTOM_CONCURRENCY_MAX }),
				defaultValue: String(mobileTransferValues(transferChoice, customConcurrency).concurrency),
				keyboardType: "number-pad",
				okText: t("save"),
				cancelText: t("cancel")
			},
			{
				tag: "settings",
				message: "custom transfer concurrency prompt failed"
			},
			{
				trim: true
			}
		)

		if (input === null) {
			return
		}

		const value = parseCustomConcurrency(input)

		if (value === null) {
			alerts.error(t("transfer_custom_concurrency_invalid", { max: MOBILE_CUSTOM_CONCURRENCY_MAX }))

			return
		}

		if (transferChoice === "custom" && value === customConcurrency) {
			return
		}

		setCustomConcurrency(value)
		applyTransferChoice("custom", value)
	}

	const currentLabel = (label: string, isCurrent: boolean): string => (isCurrent ? `${label} (${t("current")})` : label)

	const bandwidthLabel = (stored: number | null): string => transferLimitLabel(stored, t("transfer_limit_unlimited"))

	const applyUploadLimit = (kbps: number): void => {
		const next = kbpsToStoredLimit(kbps)

		if (next === uploadLimitKbps) {
			return
		}

		setUploadLimitKbps(next)

		void auth.applyBandwidthLimits(next, downloadLimitKbps)
	}

	const applyDownloadLimit = (kbps: number): void => {
		const next = kbpsToStoredLimit(kbps)

		if (next === downloadLimitKbps) {
			return
		}

		setDownloadLimitKbps(next)

		void auth.applyBandwidthLimits(uploadLimitKbps, next)
	}

	// A stored limit off the list shows as Custom and is never rewritten until another is picked or typed.
	const showBandwidthPicker = (current: number, custom: ReturnType<typeof useCustomChoice>, apply: (kbps: number) => void): void => {
		actionSheet.show({
			buttons: [
				...LIMIT_PRESETS_KBPS.map(kbps => ({
					title: currentLabel(bandwidthLabel(kbpsToStoredLimit(kbps)), kbps === current && !custom.active),
					onPress: () => {
						custom.close()
						apply(kbps)
					}
				})),
				{
					title: currentLabel(t("transfer_custom"), custom.active),
					onPress: () => {
						const remembered = custom.open()

						if (remembered !== undefined) {
							apply(remembered)
						}
					}
				}
			]
		})
	}

	// The same MB/s as shown keeps the stored KB/s, which an older build may have set off the tenths.
	const commitLimit = (current: number, custom: ReturnType<typeof useCustomChoice>, apply: (kbps: number) => void, kbps: number): void => {
		custom.committed(kbps)

		if (transferLimitMbps(kbps) !== transferLimitMbps(current)) {
			apply(kbps)
		}
	}

	const limitFieldRow = (
		key: string,
		title: string,
		current: number,
		custom: ReturnType<typeof useCustomChoice>,
		apply: (kbps: number) => void
	): Button[] =>
		custom.active
			? [
					{
						leading: FIELD_ROW_LEADING,
						title,
						subTitle: t("transfer_limit_custom_description", {
							min: TRANSFER_LIMIT_MBPS_MIN.toLocaleString(),
							max: TRANSFER_LIMIT_MBPS_MAX.toLocaleString()
						}),
						rightItem: {
							type: "custom",
							value: (
								<CustomNumberField
									key={key}
									label={title}
									unitFor={mbpsUnit}
									shown={custom.custom === undefined ? "" : String(transferLimitMbps(custom.custom))}
									placeholder={`${TRANSFER_LIMIT_MBPS_MIN}–${TRANSFER_LIMIT_MBPS_MAX}`}
									keyboardType="decimal-pad"
									focusRequest={custom.focusRequest}
									parse={parseTransferLimitMbpsInput}
									onValue={kbps => {
										commitLimit(current, custom, apply, kbps)
									}}
									onLeave={custom.left}
								/>
							)
						}
					}
				]
			: []

	const showSpeedPicker = (): void => {
		// Custom is shown on the row but never offered: it is set through Parallel pieces per file.
		actionSheet.show({
			buttons: TRANSFER_PERFORMANCE_PRESETS.map(preset => ({
				title: currentLabel(presetLabels[preset], preset === transferChoice),
				onPress: () => {
					if (preset === transferChoice) {
						return
					}

					applyTransferChoice(preset, customConcurrency)
				}
			}))
		})
	}

	const applyFilesAtOnce = (next: FilesAtOnceOverride | undefined): void => {
		if (next === filesAtOnce) {
			return
		}

		setFilesAtOnce(next ?? null)

		void auth.applyFilesAtOnce(transferChoice, next)
	}

	const showFilesAtOncePicker = (): void => {
		const options: (FilesAtOnceOverride | undefined)[] = [undefined, ...FILES_AT_ONCE_OVERRIDES]

		actionSheet.show({
			buttons: [
				...options.map(option => ({
					title: currentLabel(filesAtOnceLabel(option), option === filesAtOnce && !filesAtOnceCustom.active),
					onPress: () => {
						filesAtOnceCustom.close()
						applyFilesAtOnce(option)
					}
				})),
				{
					title: currentLabel(t("transfer_custom"), filesAtOnceCustom.active),
					onPress: () => {
						const remembered = filesAtOnceCustom.open()

						if (remembered !== undefined) {
							applyFilesAtOnce(remembered)
						}
					}
				}
			]
		})
	}

	const showPiecesPicker = (): void => {
		actionSheet.show({
			buttons: [
				{
					title: currentLabel(t("transfer_pieces_automatic"), transferChoice !== "custom"),
					onPress: () => {
						// Automatic goes back to Balanced; the custom count stays stored for the next Custom.
						if (transferChoice !== "custom") {
							return
						}

						applyTransferChoice("balanced", customConcurrency)
					}
				},
				{
					title: transferChoice === "custom" ? currentLabel(String(customConcurrency), true) : t("transfer_preset_custom"),
					onPress: () => {
						void promptCustomConcurrency()
					}
				}
			]
		})
	}

	const offlineSubtitle = (() => {
		if (!sizes) {
			return SIZE_LOADING_PLACEHOLDER
		}

		return `${formatBytes(sizes.offline.size)} · ${t("offline_files_count", {
			count: sizes.offline.files
		})}, ${t("offline_dirs_count", {
			count: sizes.offline.dirs
		})}`
	})()

	const exportLogs = async () => {
		const confirmed = await confirmPrompt(
			{
				title: t("export_logs"),
				message: t("export_logs_consent"),
				okText: t("export_logs_action"),
				cancelText: i18n.t("cancel"),
				destructive: false
			},
			{ tag: "settings", message: "export logs confirmation prompt failed" }
		)

		if (!confirmed) {
			return
		}

		// Prep (flush + zip) under the loading overlay...
		const result = await runWithLoading(async () => {
			return await diagnostics.prepareLogsExport()
		})

		if (!result.success) {
			logger.error("settings", "exportLogs prep failed", { error: result.error })
			alerts.error(result.error)

			return
		}

		if (result.data === "no-logs") {
			alerts.notice(t("export_logs_none"))

			return
		}

		// ...then open the share sheet OUTSIDE runWithLoading — the loading overlay must not cover the
		// native share sheet. shareTmpFile funnels through withSystemPresentation (privacy cover stays hidden).
		const shareResult = await shareTmpFile({
			uri: result.data.uri,
			name: result.data.name,
			mimeType: "application/zip",
			cleanup: result.data.cleanup
		})

		if (!shareResult.success) {
			logger.error("settings", "exportLogs share failed", { error: shareResult.error })
			alerts.error(shareResult.error)
		}
	}

	return (
		<Fragment>
			<SettingsHeader
				title={t("advanced")}
				icon="close"
				onDismiss={dismiss}
			/>
			<ScreenBody>
				{/* Keyboard-aware on both platforms (contentInset on iOS, a clipping view on Android edge-to-edge), so a
				Custom field is scrolled clear of the number pad. */}
				<KeyboardAwareScrollView
					className="bg-transparent flex-1"
					contentInsetAdjustmentBehavior="automatic"
					contentContainerClassName="px-4 gap-4"
					showsHorizontalScrollIndicator={false}
					contentContainerStyle={{
						paddingBottom: insets.bottom
					}}
					keyboardDismissMode="on-drag"
					bottomOffset={16}
				>
					<Group
						buttons={[
							{
								icon: "swap-horizontal-outline",
								title: t("convert_heic_to_jpg"),
								subTitle: t("convert_heic_to_jpg_description"),
								rightItem: {
									type: "switch",
									value: convertHeic,
									onValueChange: () => {
										setConvertHeic(prev => !prev)
									}
								}
							},
							{
								icon: "browsers-outline",
								title: t("picture_in_picture"),
								subTitle: t("picture_in_picture_description"),
								rightItem: {
									type: "switch",
									value: pipEnabled,
									onValueChange: () => {
										setPipEnabled(prev => !prev)
									}
								}
							},
							{
								icon: "pulse-outline",
								title: t("haptic_feedback"),
								subTitle: t("haptic_feedback_description"),
								rightItem: {
									type: "switch",
									value: hapticsEnabled,
									onValueChange: () => {
										setHapticsEnabled(prev => !prev)
									}
								}
							},
							{
								icon: "eye-outline",
								title: t("show_dot_filen"),
								subTitle: t("show_dot_filen_description"),
								rightItem: {
									type: "switch",
									value: showDotFilen,
									onValueChange: () => {
										setShowDotFilen(prev => !prev)
									}
								}
							}
						]}
					/>
					{Platform.OS === "android" ? (
						<Group
							buttons={[
								{
									icon: "notifications-outline",
									title: t("background_transfers"),
									subTitle: notificationGap
										? t("background_transfers_notifications_disabled")
										: t("background_transfers_description"),
									onPress: notificationGap
										? () => {
												void foregroundService.openSettings()
											}
										: undefined,
									rightItem: {
										type: "switch",
										value: foregroundServiceEnabled,
										onValueChange: () => {
											if (foregroundServiceEnabled) {
												setForegroundServiceEnabled(false)

												return
											}

											void run(async () => {
												const granted = await foregroundService.requestPermission()

												if (granted) {
													setForegroundServiceEnabled(true)

													return
												}

												const result = await prompts.alert({
													title: t("background_transfers"),
													message: t("background_transfers_notifications_required"),
													okText: t("open_settings"),
													cancelText: t("cancel")
												})

												if (!result.cancelled) {
													await foregroundService.openSettings()
												}
											})
										}
									}
								}
							]}
						/>
					) : null}
					<Group
						buttons={[
							{
								icon: "speedometer-outline",
								title: t("transfer_performance"),
								subTitle: speedDescriptions[transferChoice],
								rightItem: {
									type: "text",
									value: transferChoice === "custom" ? t("transfer_speed_custom") : presetLabels[transferChoice]
								},
								onPress: showSpeedPicker
							},
							{
								icon: "documents-outline",
								title: t("transfer_files_at_once"),
								subTitle: t("transfer_files_at_once_description"),
								rightItem: {
									type: "text",
									value: filesAtOnceLabel(filesAtOnce)
								},
								onPress: showFilesAtOncePicker
							},
							...(filesAtOnceCustom.active
								? [
										{
											leading: FIELD_ROW_LEADING,
											title: t("transfer_files_at_once_custom"),
											subTitle: t("transfer_files_at_once_custom_description", { max: FILES_AT_ONCE_MAX }),
											rightItem: {
												type: "custom",
												value: (
													<CustomNumberField
														key="filesAtOnce"
														label={t("transfer_files_at_once_custom")}
														unitFor={value => t("transfer_files_at_once_unit", { count: value ?? 0 })}
														shown={filesAtOnceCustom.custom === undefined ? "" : String(filesAtOnceCustom.custom)}
														placeholder={`1–${FILES_AT_ONCE_MAX}`}
														keyboardType="number-pad"
														focusRequest={filesAtOnceCustom.focusRequest}
														parse={parseFilesAtOnceInput}
														onValue={value => {
															filesAtOnceCustom.committed(value)
															applyFilesAtOnce(value)
														}}
														onLeave={filesAtOnceCustom.left}
													/>
												)
											}
										} satisfies Button
									]
								: []),
							{
								icon: "cloud-upload-outline",
								title: t("upload_limit"),
								subTitle: t("upload_limit_description"),
								rightItem: {
									type: "text",
									value: bandwidthLabel(uploadLimitKbps)
								},
								onPress: () => {
									showBandwidthPicker(storedLimitToKbps(uploadLimitKbps), uploadLimitCustom, applyUploadLimit)
								}
							},
							...limitFieldRow(
								"uploadLimit",
								t("upload_limit_custom"),
								storedLimitToKbps(uploadLimitKbps),
								uploadLimitCustom,
								applyUploadLimit
							),
							{
								icon: "cloud-download-outline",
								title: t("download_limit"),
								subTitle: t("download_limit_description"),
								rightItem: {
									type: "text",
									value: bandwidthLabel(downloadLimitKbps)
								},
								onPress: () => {
									showBandwidthPicker(storedLimitToKbps(downloadLimitKbps), downloadLimitCustom, applyDownloadLimit)
								}
							},
							...limitFieldRow(
								"downloadLimit",
								t("download_limit_custom"),
								storedLimitToKbps(downloadLimitKbps),
								downloadLimitCustom,
								applyDownloadLimit
							),
							{
								icon: "layers-outline",
								title: t("transfer_pieces_per_file"),
								subTitle: t("transfer_pieces_per_file_description"),
								rightItem: {
									type: "text",
									value: transferChoice === "custom" ? String(customConcurrency) : t("transfer_pieces_automatic")
								},
								onPress: showPiecesPicker
							}
						]}
					/>
					<Group
						buttons={[
							{
								icon: "image-outline",
								title: t("clear_image_thumbnails"),
								subTitle: formatSize(sizes?.thumbnails),
								onPress: () => {
									confirmAndRun({
										title: t("clear_image_thumbnails"),
										message: t("clear_image_thumbnails_description"),
										action: async () => {
											await thumbnails.clear()

											await clearExpoImageCache()
										},
										successMessage: t("image_thumbnails_cleared")
									})
								}
							},
							{
								icon: "film-outline",
								title: t("clear_preview_cache"),
								subTitle: formatSize(sizes ? sizes.fileCache + sizes.rawPreviews : undefined),
								onPress: () => {
									confirmAndRun({
										title: t("clear_preview_cache"),
										message: t("clear_preview_cache_description"),
										action: async () => {
											// The RAW previews are previews too — one action, one size.
											await Promise.all([fileCache.clear(), rawPreviewCache.clear()])

											await clearExpoImageCache()
										},
										successMessage: t("preview_cache_cleared")
									})
								}
							},
							{
								icon: "musical-notes-outline",
								title: t("clear_music_metadata"),
								subTitle: formatSize(sizes?.audioCache),
								onPress: () => {
									confirmAndRun({
										title: t("clear_music_metadata"),
										message: t("clear_music_metadata_description"),
										action: () => audioCache.clear(),
										successMessage: t("music_metadata_cleared")
									})
								}
							},
							{
								icon: "folder-open-outline",
								title: t("clear_sandbox_cache"),
								subTitle: formatSize(sizes?.sandbox),
								onPress: () => {
									confirmAndRun({
										title: t("clear_sandbox_cache"),
										message: t("clear_sandbox_cache_description"),
										action: async () => {
											await sandboxCache.clear()

											await clearExpoImageCache()
										},
										successMessage: t("sandbox_cache_cleared")
									})
								}
							},
							{
								icon: "trash-outline",
								title: t("clear_all_disk_caches"),
								subTitle: t("clear_all_disk_caches_description"),
								onPress: () => {
									confirmAndRun({
										title: t("clear_all_disk_caches"),
										message: t("clear_all_disk_caches_confirmation"),
										action: async () => {
											// Independent disk operations — run in parallel and surface a
											// partial failure only after each gets a chance to complete.
											const results = await Promise.allSettled([
												thumbnails.clear(),
												fileCache.clear(),
												rawPreviewCache.clear(),
												audioCache.clear(),
												sandboxCache.clear()
											])

											await clearExpoImageCache()

											const firstFailure = results.find(r => r.status === "rejected")

											if (firstFailure && firstFailure.status === "rejected") {
												throw firstFailure.reason
											}
										},
										successMessage: t("all_disk_caches_cleared")
									})
								}
							},
							{
								// Display-only: the SDK search index isn't user-clearable (clearing it
								// just forces a full re-sync) and is wiped on logout. No onPress.
								icon: "search-outline",
								title: t("search_index"),
								subTitle: formatSize(sizes?.sdkCache)
							}
						]}
					/>
					<Group
						buttons={[
							{
								icon: "sparkles-outline",
								title: t("clean_temporary_files"),
								subTitle: t("clean_temporary_files_description"),
								onPress: () => {
									if (transfersOrSyncsActive()) {
										alerts.notice(t("clean_temporary_files_unavailable"))

										return
									}

									confirmAndRun({
										title: t("clean_temporary_files"),
										message: t("clean_temporary_files_confirmation"),
										action: async () => {
											// Re-check after the confirm prompt — a transfer or sync may
											// have started while the dialog was open.
											if (transfersOrSyncsActive()) {
												throw new Error(i18n.t("clean_temporary_files_unavailable"))
											}

											sweepTmpDir()
											sweepStrayDownloadFiles()
										},
										successMessage: t("temporary_files_cleaned")
									})
								}
							}
						]}
					/>
					<Group
						buttons={[
							{
								icon: "cloud-offline-outline",
								iconColor: "#ef4444",
								title: t("clear_offline_files"),
								subTitle: offlineSubtitle,
								subTitleNumberOfLines: 1,
								onPress: () => {
									confirmAndRun({
										title: t("clear_offline_files"),
										message: t("clear_offline_files_confirmation"),
										action: async () => {
											// A running pass would go on with the entries it listed before the clear.
											offlineSync.cancel()

											await offline.clearAll()

											await clearExpoImageCache()
										},
										successMessage: t("offline_files_cleared")
									})
								}
							}
						]}
					/>
					<Group
						buttons={[
							{
								icon: "list-outline",
								title: t("view_logs"),
								subTitle: t("view_logs_description"),
								href: "/logViewer"
							},
							{
								icon: "document-text-outline",
								title: t("export_logs"),
								subTitle: t("export_logs_description"),
								onPress: () => {
									exportLogs()
								}
							}
						]}
					/>
				</KeyboardAwareScrollView>
			</ScreenBody>
		</Fragment>
	)
}

export default Advanced
