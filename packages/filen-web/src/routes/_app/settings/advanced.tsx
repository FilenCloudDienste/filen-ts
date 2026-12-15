import { createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { SlidersHorizontalIcon } from "lucide-react"
import { TransferConfigRow } from "@/features/settings/components/advanced/transferConfigRow"
import { ArchiveMemoryRow } from "@/features/settings/components/advanced/archiveMemoryRow"
import { UploadsRow } from "@/features/settings/components/advanced/uploadsRow"
import { LogsBlock } from "@/features/settings/components/advanced/logsBlock"
import { AboutRows } from "@/features/settings/components/advanced/aboutRows"
import { VersionRow } from "@/features/settings/components/advanced/versionRow"
import { ThirdPartyNoticesRow } from "@/features/settings/components/advanced/thirdPartyNoticesRow"
import { DotFilenRow } from "@/features/settings/components/advanced/dotFilenRow"
import { AnalyticsRow } from "@/features/settings/components/advanced/analyticsRow"
import { StorageCaches } from "@/features/settings/components/storage/storageCaches"
import { OfflineItems } from "@/features/settings/components/storage/offlineItems"
import { SettingsGroup, SettingsPage } from "@/features/settings/components/settingsLayout"
import { routeHead } from "@/lib/head/routeHead"
import { LOG_RING_MAX } from "@/lib/log"
import { i18n } from "@/lib/i18n"
import { isDesktopApp } from "@/lib/desktop"

// The bridge never appears or disappears mid-session.
const IS_DESKTOP = isDesktopApp()

export const Route = createFileRoute("/_app/settings/advanced")({
	head: routeHead({ title: () => [i18n.t("settings:settingsSectionAdvanced"), i18n.t("common:settings")] }),
	component: AdvancedPage
})

function AdvancedPage() {
	const { t } = useTranslation("settings")

	return (
		<SettingsPage
			icon={SlidersHorizontalIcon}
			title={t("settingsSectionAdvanced")}
		>
			{/* The desktop app sets its transfers under Settings › Desktop. */}
			{IS_DESKTOP ? null : (
				<SettingsGroup
					title={t("settingsAdvancedTransferTitle")}
					helpId="transfers"
					description={t("settingsAdvancedTransferDescription")}
				>
					<TransferConfigRow />
				</SettingsGroup>
			)}
			<SettingsGroup
				title={t("settingsAdvancedArchiveTitle")}
				description={t("settingsAdvancedArchiveDescription")}
			>
				<ArchiveMemoryRow />
			</SettingsGroup>
			<SettingsGroup
				title={t("settingsAdvancedUploadsTitle")}
				description={t("settingsAdvancedUploadsDescription")}
			>
				<UploadsRow />
			</SettingsGroup>
			<SettingsGroup
				title={t("settingsAdvancedDriveTitle")}
				description={t("settingsAdvancedDriveDescription")}
			>
				<DotFilenRow />
			</SettingsGroup>
			{/* Analytics exist on the web only. */}
			{IS_DESKTOP ? null : (
				<SettingsGroup title={t("settingsPrivacyTitle")}>
					<AnalyticsRow />
				</SettingsGroup>
			)}
			<StorageCaches />
			<OfflineItems />
			<SettingsGroup
				title={t("settingsLogsTitle")}
				helpId="logs"
				description={t("settingsLogsDescription", { count: LOG_RING_MAX })}
			>
				<LogsBlock />
			</SettingsGroup>
			<SettingsGroup title={t("settingsAboutTitle")}>
				<VersionRow />
				<AboutRows />
				<ThirdPartyNoticesRow />
			</SettingsGroup>
		</SettingsPage>
	)
}
