import { useTranslation } from "react-i18next"
import { setAnalyticsConsent, useAnalyticsConsent } from "@/lib/analytics"
import { PreferenceToggleRow } from "@/features/settings/components/settingRows"

// Advanced → privacy, web only: the consent card's choice, changeable any time. Undecided reads off. Turning it off stops
// page views at once.
function AnalyticsRow() {
	const { t } = useTranslation("settings")
	const consent = useAnalyticsConsent()

	return (
		<PreferenceToggleRow
			title={t("settingsAnalytics")}
			helpId="analytics"
			description={t("settingsAnalyticsDescription")}
			checked={consent === "full"}
			disabled={false}
			onCheckedChange={checked => {
				setAnalyticsConsent(checked ? "full" : "needed")
			}}
		/>
	)
}

export { AnalyticsRow }
