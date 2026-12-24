import { Fragment, useCallback, useLayoutEffect, useRef } from "react"
import SafeAreaView from "@/components/ui/safeAreaView"
import View from "@/components/ui/view"
import useDriveItemsQuery from "@/features/drive/queries/useDriveItems.query"
import useDriveListingGapRefetch from "@/features/drive/hooks/useDriveListingGapRefetch"
import { itemSorter } from "@/lib/sort"
import VirtualList, { type ListRenderItemInfo } from "@/components/ui/virtualList"
import ListEmpty, { LoadErrorEmpty } from "@/components/ui/listEmpty"
import { run } from "@filen/shared"
import alerts from "@/lib/alerts"
import useViewLayout from "@/hooks/useViewLayout"
import useDrivePath from "@/hooks/useDrivePath"
import useDidFocusOnce from "@/hooks/useDidFocusOnce"
import { useFocusEffect } from "expo-router"
import { router } from "@/lib/router"
import cameraUpload, { useCameraUploadConfig } from "@/features/cameraUpload/cameraUpload"
import { remoteListingPosition } from "@/features/cameraUpload/remoteListing"
import { useCameraUploadDestination } from "@/features/cameraUpload/queries/useCameraUploadDestination.query"
import Button from "@/components/ui/button"
import usePhotosStore from "@/features/photos/store/usePhotos.store"
import { usePhotosGridTiles, clampPhotosGridTiles } from "@/features/photos/photosGridTiles"
import useDriveStore from "@/features/drive/store/useDrive.store"
import { useTranslation } from "react-i18next"
import Header from "@/features/photos/components/photosHeader"
import Photo from "@/features/photos/components/photoItem"
import DateRange from "@/features/photos/components/dateRange"
import WaitingForPower from "@/features/photos/components/waitingForPower"
import { holdsAnyOf, isPhotoGridItem } from "@/features/photos/utils"
import { LazyWrapper } from "@/components/lazyWrapper"
import logger from "@/lib/logger"
import { useFileKindVerdicts } from "@/hooks/useFileKindVerdict"
import { type DriveItemFileExtracted } from "@/types"

const Photos = () => {
	const { t } = useTranslation()
	const { layout, onLayout } = useViewLayout()
	const { config } = useCameraUploadConfig()
	const drivePath = useDrivePath()
	const [photosGridTiles] = usePhotosGridTiles()
	const destination = useCameraUploadDestination(config.remoteDir)
	const didFocusOnce = useDidFocusOnce()

	useFocusEffect(
		useCallback(() => {
			useDriveStore.getState().clearSelectedItems()

			return () => {
				useDriveStore.getState().clearSelectedItems()
			}
		}, [])
	)

	// The listing is the whole camera upload tree in one read, so a tab that was never opened doesn't load it.
	const listingEnabled =
		didFocusOnce && drivePath.type !== null && config.enabled && config.remoteDir !== null && destination.usable
	const driveItemsQuery = useDriveItemsQuery(
		{
			path: drivePath
		},
		{
			enabled: listingEnabled
		}
	)

	useDriveListingGapRefetch(drivePath, listingEnabled)

	const size = !layout ? 0 : layout.width / clampPhotosGridTiles(photosGridTiles)

	// Configured (enabled + a destination set) but the destination dir is gone/trashed on the
	// server. Hold the empty state until the lookup settles (loading) so it does not flash on first
	// mount before the destination has been resolved.
	const destinationUnavailable = config.enabled && config.remoteDir !== null && !destination.loading && !destination.usable

	const listing = driveItemsQuery.data
	const verdicts = useFileKindVerdicts(changed => holdsAnyOf(listing, changed))
	// Sorted and filtered again only for a new listing or a content verdict that changes what one of its files is. No
	// hook may sit between the two, or the compiler caches neither.
	const sorted = listing ? itemSorter.sortItems(listing, "captureDesc") : []
	const items = sorted.filter(item => isPhotoGridItem(item, verdicts.get(item.data.uuid) ?? null))

	// A getter over a ref, as the cells read the list only at press time: renderItem then keeps its identity across
	// listing updates and FlashList skips the cells whose own item didn't change. The layout effect lands in the same
	// commit, before any press.
	const listItemsRef = useRef(items)

	useLayoutEffect(() => {
		listItemsRef.current = items
	}, [items])

	const getListItems = () => listItemsRef.current

	// Out of the conditional below, which the compiler caches as one block with everything the list depends on.
	const renderItem = (info: ListRenderItemInfo<DriveItemFileExtracted>) => (
		<Photo
			info={info}
			size={size}
			drivePath={drivePath}
			getListItems={getListItems}
		/>
	)

	return (
		<Fragment>
			<Header
				items={items}
				drivePath={drivePath}
			/>
			<SafeAreaView edges={["left", "right"]}>
				<View
					onLayout={onLayout}
					className="flex-1"
				>
					<LazyWrapper>
						{config.enabled && config.remoteDir && !destinationUnavailable && <DateRange items={items} />}
						<WaitingForPower
							active={config.enabled && config.remoteDir !== null && !destinationUnavailable && config.onlyWhileCharging}
						/>
						{config.enabled && config.remoteDir && destinationUnavailable ? (
							<ListEmpty
								icon="cloud-offline-outline"
								title={t("camera_upload_destination_unavailable")}
								description={t("camera_upload_destination_unavailable_description")}
								action={<Button onPress={() => router.push("/cameraUpload")}>{t("choose_new_directory")}</Button>}
							/>
						) : config.enabled && config.remoteDir ? (
							<VirtualList
								className="flex-1"
								contentContainerClassName="pb-40"
								itemWidth={size}
								keyExtractor={item => item.data.uuid}
								viewabilityConfig={{
									itemVisiblePercentThreshold: 99
								}}
								onViewableItemsChanged={info => {
									const firstVisibleIndex = info.viewableItems[0]?.index ?? null

									// None is reported for an emptied grid, but also while no photo is fully visible (tiles
									// taller than the screen): the last index then still stands.
									if (firstVisibleIndex === null) {
										return
									}

									usePhotosStore.getState().setFirstVisibleIndex(firstVisibleIndex)
								}}
								data={items}
								renderItem={renderItem}
								requiresOnline={true}
								onRefresh={async () => {
									const listingPosition = remoteListingPosition()
									const result = await run(async () => {
										await driveItemsQuery.refetch()
									})

									if (!result.success) {
										logger.error("photos", "photos list refetch failed", { error: result.error })
										alerts.error(result.error)
									}

									// The sync takes over the remote walk the refetch just made instead of repeating it.
									cameraUpload
										.sync({ manual: true, remoteListingSince: listingPosition })
										.catch(e => logger.warn("photos", "cameraUpload.sync failed on pull-to-refresh", { error: e }))
								}}
								loading={driveItemsQuery.status === "pending"}
								emptyComponent={() =>
									driveItemsQuery.isLoadingError ? (
										<LoadErrorEmpty
											title={t("could_not_load_photos")}
											onRetry={() => void driveItemsQuery.refetch()}
										/>
									) : (
										<ListEmpty
											icon="images-outline"
											title={t("no_photos")}
											description={t("no_photos_description")}
										/>
									)
								}
							/>
						) : (
							<ListEmpty
								icon="camera"
								title={t("camera_upload_disabled")}
								description={t("camera_upload_disabled_description")}
								action={<Button onPress={() => router.push("/cameraUpload")}>{t("enable_camera_upload")}</Button>}
							/>
						)}
					</LazyWrapper>
				</View>
			</SafeAreaView>
		</Fragment>
	)
}

export default Photos
