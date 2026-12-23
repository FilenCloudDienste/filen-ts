import { router } from "@/lib/router"
import { ActivityIndicator } from "react-native"
import audio, { useAudioLoading, useAudioShownPlaying, useAudioQueue } from "@/features/audio/audio"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import { PressableScale } from "@/components/ui/pressables"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Ionicons from "@expo/vector-icons/Ionicons"
import AudioThumbnail from "@/components/ui/audioThumbnail"
import useNowPlayingDisplay from "@/features/audio/hooks/useNowPlayingDisplay"
import AudioProgressBar from "@/components/floatingBar/audioProgressBar"
import { useTranslation } from "react-i18next"

// The small indicator is 20pt; scaled into a fixed 16pt box so the title row keeps its height.
const SPINNER_STYLE = {
	transform: [
		{
			scale: 0.75
		}
	]
}

const AudioSlot = () => {
	const { queueItem } = useAudioQueue()
	const playing = useAudioShownPlaying()
	const loading = useAudioLoading()
	const textForeground = useResolveClassNames("text-foreground")
	const { t } = useTranslation()
	const { pictureUri, titleLabel, artistLabel } = useNowPlayingDisplay(queueItem ?? null)

	const onBodyPress = () => {
		router.push("/playlists")
	}

	const onTogglePlay = () => {
		if (playing) {
			audio.pause()
		} else {
			audio.resume()
		}
	}

	if (!queueItem) {
		return null
	}

	return (
		<View className="flex-1 flex-col overflow-hidden min-h-11 bg-transparent">
			{/* Siblings, not nested: on iOS an accessibility element hides its descendants from VoiceOver.
			    The row's padding sits on the two pressables, so every point of it responds. */}
			<View className="flex-row bg-transparent flex-1">
				<PressableScale
					className="flex-row items-center pl-3 py-2 gap-2 flex-1"
					rippleColor="transparent"
					onPress={onBodyPress}
					accessibilityRole="button"
				>
					<AudioThumbnail
						pictureUri={pictureUri}
						size={32}
						recyclingKey={`toolbar-audio-picture-${queueItem.item.data.uuid}`}
					/>
					<View className="flex-col bg-transparent flex-1 justify-center">
						<View className="flex-row items-center gap-1.5 bg-transparent">
							<Text
								className="text-xs shrink"
								numberOfLines={1}
								ellipsizeMode="middle"
							>
								{titleLabel}
							</Text>
							{loading && (
								<View className="size-4 shrink-0 items-center justify-center bg-transparent">
									<ActivityIndicator
										size="small"
										color={textForeground.color}
										style={SPINNER_STYLE}
										accessibilityRole="progressbar"
										accessibilityLabel={t("audio_loading_track")}
									/>
								</View>
							)}
						</View>
						<Text
							className="text-xs text-muted-foreground"
							numberOfLines={1}
							ellipsizeMode="middle"
						>
							{artistLabel}
						</Text>
					</View>
				</PressableScale>
				<PressableScale
					className="shrink-0 w-11 items-center justify-center"
					rippleColor="transparent"
					onPress={onTogglePlay}
					accessibilityRole="button"
					accessibilityLabel={playing ? t("pause") : t("play")}
				>
					<Ionicons
						name={playing ? "pause" : "play"}
						size={18}
						color={textForeground.color}
					/>
				</PressableScale>
			</View>
			<AudioProgressBar />
		</View>
	)
}

export default AudioSlot
