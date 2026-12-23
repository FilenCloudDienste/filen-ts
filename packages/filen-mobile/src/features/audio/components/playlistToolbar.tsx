import { ActivityIndicator } from "react-native"
import View, { CrossGlassContainerView } from "@/components/ui/view"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import Text from "@/components/ui/text"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import audio, { useAudio, useAudioHoldsCurrent, useAudioShownPlaying } from "@/features/audio/audio"
import AudioThumbnail from "@/components/ui/audioThumbnail"
import { PressableScale } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import { cn, formatSecondsToMediaClock } from "@filen/shared"
import { AudioSlider, FONT_TABULAR_NUMS } from "@/components/drivePreview/previewAudio"
import alerts from "@/lib/alerts"
import useNowPlayingDisplay from "@/features/audio/hooks/useNowPlayingDisplay"
import logger from "@/lib/logger"
import { useTranslation } from "react-i18next"

const PlaylistToolbar = () => {
	const insets = useSafeAreaInsets()
	const textForeground = useResolveClassNames("text-foreground")
	const textBlue500 = useResolveClassNames("text-blue-500")
	const { queueItem, loading, status, loopMode, shuffleEnabled } = useAudio()
	const { t } = useTranslation()
	const shownPlaying = useAudioShownPlaying()
	const holdsCurrent = useAudioHoldsCurrent()

	// Controls stay usable while a track loads: skipping or pausing supersedes the load. Seeking and the
	// position wait until the player holds (and has started) the current item, not the outgoing track.
	const buttonsEnabled = !!queueItem
	const seekEnabled = buttonsEnabled && holdsCurrent
	const currentTime = seekEnabled ? (status?.currentTime ?? 0) : 0
	const duration = seekEnabled ? (status?.duration ?? 0) : 0

	const { pictureUri, titleLabel, artistLabel } = useNowPlayingDisplay(queueItem)

	return (
		<View
			className="absolute left-0 right-0 bg-transparent px-4"
			style={{
				bottom: insets.bottom
			}}
		>
			<CrossGlassContainerView
				className="flex-col overflow-hidden px-4 py-4 gap-4 rounded-3xl"
				disableInteraction={true}
			>
				<View className="flex-row items-center justify-between bg-transparent gap-6 flex-1">
					<View className="flex-row items-center gap-3 bg-transparent flex-1">
						<AudioThumbnail
							pictureUri={pictureUri}
							recyclingKey={queueItem ? `toolbar-audio-picture-${queueItem.item.data.uuid}` : undefined}
						/>
						<View className="flex-col bg-transparent flex-1 justify-center">
							<View className="flex-row items-center gap-2 bg-transparent">
								<Text
									className="shrink"
									numberOfLines={1}
									ellipsizeMode="middle"
								>
									{titleLabel}
								</Text>
								{loading && (
									<ActivityIndicator
										size="small"
										color={textForeground.color}
										accessibilityRole="progressbar"
										accessibilityLabel={t("audio_loading_track")}
									/>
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
					</View>
					<View
						className={cn(
							"bg-transparent flex-row items-center justify-center",
							!buttonsEnabled && "opacity-50 pointer-events-none"
						)}
					>
						<PressableScale
							hitSlop={15}
							rippleColor="transparent"
							onPress={() => {
								audio.clearQueue().catch(err => {
									logger.error("audio", "clearQueue failed", { error: err })
									alerts.error(err)
								})
							}}
							enabled={buttonsEnabled}
							accessibilityRole="button"
							accessibilityLabel={t("audio_clear_queue")}
						>
							<Ionicons
								name="close"
								size={20}
								color={textForeground.color}
							/>
						</PressableScale>
					</View>
				</View>
				<View
					className={cn(
						"bg-transparent flex-col items-center px-2 flex-1 w-full",
						!seekEnabled && "opacity-50 pointer-events-none"
					)}
				>
					<AudioSlider
						themed={true}
						currentTime={currentTime}
						duration={duration}
						onSeek={seconds => {
							if (!seekEnabled) {
								return
							}

							audio.seek(seconds).catch(err => {
								logger.error("audio", "seek failed", { error: err })
								alerts.error(err)
							})
						}}
					/>
					<View className="w-full flex-row justify-between bg-transparent">
						<Text
							className="text-muted-foreground text-xs"
							style={FONT_TABULAR_NUMS}
						>
							{formatSecondsToMediaClock(currentTime)}
						</Text>
						<Text
							className="text-muted-foreground text-xs"
							style={FONT_TABULAR_NUMS}
						>
							{formatSecondsToMediaClock(duration)}
						</Text>
					</View>
				</View>
				<View
					className={cn(
						"flex-row items-center justify-between bg-transparent gap-4 flex-1 px-2",
						!buttonsEnabled && "opacity-50 pointer-events-none"
					)}
				>
					<PressableScale
						hitSlop={15}
						enabled={buttonsEnabled}
						onPress={() => {
							if (!buttonsEnabled) {
								return
							}

							audio.setShuffleEnabled(!shuffleEnabled).catch(err => {
								logger.error("audio", "setShuffleEnabled failed", { error: err })
								alerts.error(err)
							})
						}}
						accessibilityRole="button"
						accessibilityLabel={t("audio_shuffle")}
						accessibilityState={{ selected: shuffleEnabled }}
					>
						<Ionicons
							name="shuffle-outline"
							size={24}
							color={shuffleEnabled ? textBlue500.color : textForeground.color}
						/>
					</PressableScale>
					<PressableScale
						hitSlop={15}
						enabled={buttonsEnabled}
						onPress={() => {
							if (!buttonsEnabled) {
								return
							}

							audio.previous().catch(err => {
								logger.error("audio", "previous() failed from toolbar", { error: err })
								alerts.error(err)
							})
						}}
						accessibilityRole="button"
						accessibilityLabel={t("audio_previous_track")}
					>
						<Ionicons
							name="play-skip-back"
							size={24}
							color={textForeground.color}
						/>
					</PressableScale>
					<PressableScale
						hitSlop={15}
						className="bg-background-tertiary rounded-full size-12 flex-row items-center justify-center"
						enabled={buttonsEnabled}
						onPress={() => {
							if (!buttonsEnabled) {
								return
							}

							if (shownPlaying) {
								audio.pause()
							} else {
								audio.resume()
							}
						}}
						accessibilityRole="button"
						accessibilityLabel={shownPlaying ? t("pause") : t("play")}
					>
						<Ionicons
							name={shownPlaying ? "pause" : "play"}
							size={24}
							color={textForeground.color}
						/>
					</PressableScale>
					<PressableScale
						hitSlop={15}
						enabled={buttonsEnabled}
						onPress={() => {
							if (!buttonsEnabled) {
								return
							}

							audio.next().catch(err => {
								logger.error("audio", "next() failed from toolbar", { error: err })
								alerts.error(err)
							})
						}}
						accessibilityRole="button"
						accessibilityLabel={t("audio_next_track")}
					>
						<Ionicons
							name="play-skip-forward"
							size={24}
							color={textForeground.color}
						/>
					</PressableScale>
					<PressableScale
						hitSlop={15}
						enabled={buttonsEnabled}
						onPress={() => {
							if (!buttonsEnabled) {
								return
							}

							audio.setLoopMode(loopMode === "none" ? "queue" : loopMode === "queue" ? "track" : "none").catch(err => {
								logger.error("audio", "setLoopMode failed", { error: err })
								alerts.error(err)
							})
						}}
						accessibilityRole="button"
						accessibilityLabel={
							loopMode === "none" ? t("audio_repeat_off") : loopMode === "queue" ? t("audio_repeat_all") : t("audio_repeat_track")
						}
					>
						{loopMode === "track" && (
							<View className="absolute -top-2 -right-2 bg-blue-500 rounded-full size-4 items-center justify-center">
								<Text className="text-white text-xs">1</Text>
							</View>
						)}
						<Ionicons
							name="repeat-outline"
							size={24}
							color={loopMode === "none" ? textForeground.color : textBlue500.color}
						/>
					</PressableScale>
				</View>
			</CrossGlassContainerView>
		</View>
	)
}

export default PlaylistToolbar
