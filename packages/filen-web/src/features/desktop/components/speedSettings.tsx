import { useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { SettingsGroup } from "@/features/settings/components/settingsLayout"
import { TransferSettingsCard } from "@/features/settings/components/transfers/transferSettingsCard"
import type { TransferSettingsChange } from "@/features/settings/lib/transferSettings"
import { setDesktopPref, useDesktopPrefs } from "@/features/desktop/lib/prefs"
import {
	applyDesktopPageTransferConfig,
	desktopTransferPatch,
	desktopTransferSettingsValue,
	type DesktopTransferCard
} from "@/features/desktop/lib/transferPrefs"
import type { SettingsKey } from "@/lib/i18n"

const CARDS: readonly { card: DesktopTransferCard; title: SettingsKey }[] = [
	{ card: "transfers", title: "settingsDesktopSpeedTransfers" },
	{ card: "sync", title: "settingsDesktopSpeedSync" }
]

// Settings > Desktop: Transfers (the drive's uploads and downloads: this page's client and the native host's transfers
// client) and Sync (the host's sync client), each a Transfers card of its own (the network drive runs on rclone's own
// transfers, which neither limits). Main stores a change and the running host applies it at once; a Transfers change is
// then set on this page's client too. The prefs are loaded by the Desktop page.
export function SpeedSettings() {
	const { t } = useTranslation("settings")
	const prefs = useDesktopPrefs(state => state.prefs)
	const [pending, setPending] = useState(false)

	// Resolves to whether main stored the change.
	async function change(card: DesktopTransferCard, next: TransferSettingsChange): Promise<boolean> {
		// The card's controls only render once the prefs loaded.
		if (prefs === null) {
			return false
		}

		setPending(true)

		try {
			await setDesktopPref(desktopTransferPatch(prefs, card, next))
		} catch {
			toast.error(t("settingsDesktopSaveFailed"))
			setPending(false)

			return false
		}

		setPending(false)

		const stored = useDesktopPrefs.getState().prefs

		if (card === "transfers" && stored !== null) {
			try {
				await applyDesktopPageTransferConfig(stored)
			} catch {
				toast.error(t("settingsAdvancedTransferApplyFailed"))
			}
		}

		return true
	}

	return (
		<>
			{CARDS.map(({ card, title }) => (
				<SettingsGroup
					key={card}
					title={t(title)}
				>
					<TransferSettingsCard
						value={prefs === null ? undefined : desktopTransferSettingsValue(prefs, card)}
						idPrefix={`desktop-speed-${card}`}
						disabled={pending}
						onChange={next => change(card, next)}
					/>
				</SettingsGroup>
			))}
		</>
	)
}
