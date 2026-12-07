import { SettingsScrollView } from "@/components/ui/settingsScrollView"
import { ScreenBody } from "@/components/ui/safeAreaView"
import { Group } from "@/components/ui/settingsGroup"
import { Fragment } from "react"
import useDismissStack from "@/hooks/useDismissStack"
import SettingsHeader from "@/components/ui/settingsHeader"
import { useSecureStore } from "@/lib/secureStore"
import { OFFLINE_SYNC_WIFI_ONLY_SECURE_STORE_KEY, OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY } from "@/features/offline/offlineHelpers"
import { THUMBNAILS_DISABLED_SECURE_STORE_KEY, THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY } from "@/lib/thumbnailPolicy"
import { useTranslation } from "react-i18next"

function OfflineSettings() {
	const dismiss = useDismissStack()
	const { t } = useTranslation()
	const [wifiOnly, setWifiOnly] = useSecureStore<boolean>(OFFLINE_SYNC_WIFI_ONLY_SECURE_STORE_KEY, false)
	const [backgroundSync, setBackgroundSync] = useSecureStore<boolean>(OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY, false)

	const [noMobileDataThumbnails, setNoMobileDataThumbnails] = useSecureStore<boolean>(THUMBNAILS_NO_MOBILE_DATA_SECURE_STORE_KEY, false)
	const [thumbnailsDisabled, setThumbnailsDisabled] = useSecureStore<boolean>(THUMBNAILS_DISABLED_SECURE_STORE_KEY, false)

	return (
		<Fragment>
			<SettingsHeader
				title={t("offline")}
				icon="close"
				onDismiss={dismiss}
			/>
			<ScreenBody>
				<SettingsScrollView>
					<Group
						buttons={[
							{
								icon: "wifi-outline",
								title: t("sync_offline_on_wifi_only"),
								subTitle: t("sync_offline_on_wifi_only_description"),
								rightItem: {
									type: "switch",
									value: wifiOnly,
									onValueChange: () => {
										setWifiOnly(prev => !prev)
									}
								}
							},
							{
								icon: "cloud-download-outline",
								title: t("sync_offline_in_background"),
								subTitle: t("sync_offline_in_background_description"),
								rightItem: {
									type: "switch",
									value: backgroundSync,
									onValueChange: () => {
										setBackgroundSync(prev => !prev)
									}
								}
							}
						]}
					/>
					<Group
						buttons={[
							{
								icon: "cellular-outline",
								title: t("thumbnails_no_mobile_data"),
								subTitle: t("thumbnails_no_mobile_data_description"),
								// Nothing left to restrict while thumbnails are off altogether.
								disabled: thumbnailsDisabled,
								rightItem: {
									type: "switch",
									value: noMobileDataThumbnails,
									onValueChange: () => {
										setNoMobileDataThumbnails(prev => !prev)
									}
								}
							},
							{
								icon: "image-outline",
								title: t("thumbnails_disabled"),
								subTitle: t("thumbnails_disabled_description"),
								rightItem: {
									type: "switch",
									value: thumbnailsDisabled,
									onValueChange: () => {
										setThumbnailsDisabled(prev => !prev)
									}
								}
							}
						]}
					/>
				</SettingsScrollView>
			</ScreenBody>
		</Fragment>
	)
}

export default OfflineSettings
