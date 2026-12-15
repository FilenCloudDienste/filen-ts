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

	// Applied only once stored, so the running client never differs from what the next load builds. Resolves to whether
	// the preferences were stored (a client that cannot apply them yet still runs them from the next load).
	async function apply(next: TransferPreferences): Promise<boolean> {
		if (!(await saveSetting(() => setTransferPreferences(next)))) {
			return false
		}

		void query.refetch()

		const config = buildJsClientConfig(next)

		try {
			await sdkApi.applyTransferConfig(config)
		} catch {
			toast.error(t("settingsAdvancedTransferApplyFailed"))

			return true
		}

		// Only a config the client runs is handed to the service worker's and thumbnail worker's clients.
		rememberAppliedTransferConfig(config, next.preset)
		forgetSwClientHandoff()

		return true
	}

	return (
		<TransferSettingsCard
			value={prefs === undefined ? undefined : transferSettingsValueOf(prefs)}
			idPrefix="advanced-transfer"
			filesAtOnceHelpId="filesAtOnce"
			piecesHelpId="transferChunks"
			disabled={query.isFetching}
			onChange={change =>
				// The card's controls only render once prefs loaded.
				prefs === undefined ? Promise.resolve(false) : apply(withTransferChange(prefs, change))
			}
		/>
	)
}

export { TransferConfigRow }
