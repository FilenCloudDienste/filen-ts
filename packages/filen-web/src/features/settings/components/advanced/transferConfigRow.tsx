import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { saveSetting } from "@/lib/saveSetting"
import { useTransferPreferencesQuery } from "@/features/settings/queries/preferences"
import {
	buildJsClientConfig,
	rememberAppliedTransferConfig,
	setTransferPreferences,
	transferSettingsValueOf,
	withTransferChange,
	type TransferPreferences
} from "@/features/settings/lib/transferConfig"
import { forgetSwClientHandoff } from "@/features/drive/lib/saveDownload"
import { sdkApi } from "@/lib/sdk/client"
import { TransferSettingsCard } from "@/features/settings/components/transfers/transferSettingsCard"

// Advanced → Transfers: this page's own client (and the service worker's, at its next handoff), bound to the stored
// preferences and applied at once (see transferConfig.ts): speed, files at once, the bandwidth limits and the custom
// count of parallel pieces.
function TransferConfigRow() {
	const { t } = useTranslation("settings")
	const query = useTransferPreferencesQuery()
	const prefs = query.data

	// Applied only once stored, so the running client never differs from what the next load builds.
	async function apply(next: TransferPreferences): Promise<void> {
		if (!(await saveSetting(() => setTransferPreferences(next)))) {
			return
		}

		void query.refetch()

		const config = buildJsClientConfig(next)

		try {
			await sdkApi.applyTransferConfig(config)
		} catch {
			toast.error(t("settingsAdvancedTransferApplyFailed"))

			return
		}

		// Only a config the client runs is handed to the service worker's and thumbnail worker's clients.
		rememberAppliedTransferConfig(config, next.preset)
		forgetSwClientHandoff()
	}

	return (
		<TransferSettingsCard
			value={prefs === undefined ? undefined : transferSettingsValueOf(prefs)}
			idPrefix="advanced-transfer"
			filesAtOnceHelpId="filesAtOnce"
			piecesHelpId="transferChunks"
			disabled={query.isFetching}
			onChange={change => {
				// The card's controls only render once prefs loaded.
				if (prefs !== undefined) {
					void apply(withTransferChange(prefs, change))
				}
			}}
		/>
	)
}

export { TransferConfigRow }
