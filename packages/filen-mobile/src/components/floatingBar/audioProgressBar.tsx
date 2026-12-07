import { type AudioStatus } from "expo-audio"
import audio from "@/features/audio/audio"
import events from "@/lib/events"
import ProgressBar, { useProgressValue } from "@/components/floatingBar/progressBar"

function statusToProgress(status: AudioStatus): number {
	if (!status.isLoaded || !Number.isFinite(status.duration) || status.duration <= 0) {
		return 0
	}

	return Math.min(Math.max(status.currentTime / status.duration, 0), 1)
}

// 0 unless the player holds the current item: during a load (or after one bailed) the status is the
// outgoing track's.
function subscribeProgress(onNext: (next: number) => void): () => void {
	let status = audio.getStatus()
	let holdsCurrent = audio.holdsCurrent()

	const emit = () => {
		onNext(holdsCurrent && status ? statusToProgress(status) : 0)
	}

	const statusSubscription = events.subscribe("audioStatus", next => {
		status = next

		emit()
	})

	const holdsSubscription = events.subscribe("audioHoldsCurrent", next => {
		holdsCurrent = next

		emit()
	})

	return () => {
		statusSubscription.remove()
		holdsSubscription.remove()
	}
}

// Playback-position bar for the floating bar's audio slot.
const AudioProgressBar = () => {
	// Seed from the cached status: a paused player emits no audioStatus events, so a 0 seed
	// would leave the bar empty after remounting (e.g. navigating back to a tab) until resume.
	const initialStatus = audio.getStatus()
	const progress = useProgressValue(initialStatus && audio.holdsCurrent() ? statusToProgress(initialStatus) : 0, subscribeProgress)

	return <ProgressBar progress={progress} />
}

export default AudioProgressBar
