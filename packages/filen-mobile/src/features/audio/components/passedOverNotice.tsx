import { useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { type TFunction } from "i18next"
import alerts from "@/lib/alerts"
import events from "@/lib/events"
import useIsUnlockedForeground from "@/hooks/useIsUnlockedForeground"
import { mergePassedOver, type PassedOverTracks } from "@/features/audio/utils"

function noticeText(t: TFunction, { tracks, stopped }: PassedOverTracks): string {
	const [first] = tracks

	if (first && tracks.length === 1) {
		return stopped ? t("audio_track_unplayable", { name: first.name }) : t("audio_track_skipped", { name: first.name })
	}

	return stopped ? t("audio_tracks_unplayable", { count: tracks.length }) : t("audio_tracks_skipped", { count: tracks.length })
}

/** Tells which tracks the player passed over. In the background they add up to one notice for the return. */
const PassedOverNotice = () => {
	const { t } = useTranslation()
	const unlockedForeground = useIsUnlockedForeground()
	const pendingRef = useRef<PassedOverTracks | null>(null)

	useEffect(() => {
		const show = (): void => {
			const pending = pendingRef.current

			if (!pending || !unlockedForeground) {
				return
			}

			pendingRef.current = null

			alerts.notice(noticeText(t, pending))
		}

		show()

		const subscription = events.subscribe("audioTracksPassedOver", passedOver => {
			pendingRef.current = mergePassedOver(pendingRef.current, passedOver)

			show()
		})

		return () => {
			subscription.remove()
		}
	}, [unlockedForeground, t])

	return null
}

export default PassedOverNotice
