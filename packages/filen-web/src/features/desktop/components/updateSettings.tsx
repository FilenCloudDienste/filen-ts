import { type ReactNode, useState } from "react"
import { useTranslation } from "react-i18next"
import type { DesktopUpdateState } from "@filen/shared/desktop"
import { SettingsGroup, SettingsRow } from "@/features/settings/components/settingsLayout"
import { useDesktopUpdateState } from "@/features/desktop/lib/updateState"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { desktopBridge } from "@/lib/desktop"
import { formatRelativeTime } from "@/lib/relativeTime"
import { useNowMinute } from "@/lib/useNowMinute"
import { log } from "@/lib/log"

// The row's one state, the first that matches. Before main's first report it reads as no check yet.
type UpdateRowState =
	| { kind: "unavailable" }
	| { kind: "ready"; version: string }
	| { kind: "downloading"; version: string; percent: number }
	| { kind: "checking" }
	| { kind: "upToDate"; at: number }
	| { kind: "downloadFailed" }
	| { kind: "prepareFailed" }
	| { kind: "checkFailed" }
	| { kind: "idle" }

function rowState(state: DesktopUpdateState | null): UpdateRowState {
	if (state === null) {
		return { kind: "idle" }
	}

	if (!state.available) {
		return { kind: "unavailable" }
	}

	if (state.ready !== null) {
		return { kind: "ready", version: state.ready }
	}

	if (state.downloading !== null) {
		return { kind: "downloading", ...state.downloading }
	}

	if (state.checking) {
		return { kind: "checking" }
	}

	// The check reached the feed, but the update it found never arrived or could not be prepared: never read as up to
	// date.
	if (state.failure !== null) {
		return { kind: state.failure === "download" ? "downloadFailed" : "prepareFailed" }
	}

	if (state.lastCheck !== null) {
		return state.lastCheck.ok ? { kind: "upToDate", at: state.lastCheck.at } : { kind: "checkFailed" }
	}

	return { kind: "idle" }
}

// "Checked 5 minutes ago": its own component, so the minute tick runs only while this line shows.
function UpToDate({ at }: { at: number }) {
	const { t } = useTranslation("desktop")
	const { t: tCommon } = useTranslation("common")
	const now = useNowMinute()

	return t("settingsUpdatesUpToDate", { time: formatRelativeTime(at, tCommon, now, { inline: true }) })
}

// Settings > Desktop > Updates: the installed version, what the updater does now and the one action that fits it. A
// waiting update installs only on Restart now (or the tray's item) or on the next quit, never by itself.
export function UpdateSettings() {
	const { t } = useTranslation("desktop")
	const state = rowState(useDesktopUpdateState())
	// Between the click and main's "checking": one ask per click.
	const [asking, setAsking] = useState(false)
	const bridge = desktopBridge()

	if (bridge === undefined) {
		return null
	}

	const app = bridge.app

	function checkNow(): void {
		setAsking(true)
		app.checkForUpdates()
			.catch((error: unknown) => {
				log.error("desktop", "update check failed", error)
			})
			.finally(() => {
				setAsking(false)
			})
	}

	let description: ReactNode
	let action: ReactNode = null

	const checkButton = (busy: boolean) => (
		<Button
			type="button"
			variant="outline"
			disabled={busy}
			onClick={checkNow}
		>
			{busy && <Spinner data-icon="inline-start" />}
			{t("settingsUpdatesCheckNow")}
		</Button>
	)

	switch (state.kind) {
		case "unavailable": {
			description = t("settingsUpdatesUnavailable")

			break
		}

		case "ready": {
			description = t("settingsUpdatesReady", { version: state.version })
			action = (
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						app.installUpdate()
					}}
				>
					{t("settingsUpdatesRestartNow")}
				</Button>
			)

			break
		}

		case "downloading": {
			description = t("settingsUpdatesDownloadingStatus", { version: state.version })
			action = (
				<Button
					type="button"
					variant="outline"
					disabled
				>
					{t("settingsUpdatesDownloadingButton", { percent: state.percent })}
				</Button>
			)

			break
		}

		case "checking": {
			description = t("settingsUpdatesChecking")
			action = checkButton(true)

			break
		}

		case "upToDate": {
			description = <UpToDate at={state.at} />
			action = checkButton(asking)

			break
		}

		case "downloadFailed": {
			description = t("settingsUpdatesDownloadFailed")
			action = checkButton(asking)

			break
		}

		case "prepareFailed": {
			description = t("settingsUpdatesPrepareFailed")
			action = checkButton(asking)

			break
		}

		case "checkFailed": {
			description = t("settingsUpdatesCheckFailed")
			action = checkButton(asking)

			break
		}

		case "idle": {
			description = t("settingsUpdatesAuto")
			action = checkButton(asking)

			break
		}
	}

	return (
		<SettingsGroup title={t("settingsUpdatesTitle")}>
			<SettingsRow
				label={t("settingsUpdatesVersion", { version: app.version })}
				helpId="checkForUpdates"
				description={description}
			>
				{action}
			</SettingsRow>
		</SettingsGroup>
	)
}
