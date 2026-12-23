import { useLayoutEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import View from "@/components/ui/view"
import { AnimatedView } from "@/components/ui/animated"
import Text from "@/components/ui/text"
import { PressableScale } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import { type TextStyle, useWindowDimensions, ActivityIndicator } from "react-native"
import useAudioMetadataQuery from "@/features/audio/queries/useAudioMetadata.query"
import useFileUrlQuery from "@/queries/useFileUrl.query"
import { galleryItemFileSource } from "@/components/drivePreview/galleryRenderName"
import useIsOnline from "@/hooks/useIsOnline"
import UnavailableOfflineNotice from "@/components/drivePreview/unavailableOfflineNotice"
import PreviewLoadFailedNotice from "@/components/drivePreview/previewLoadFailedNotice"
import { PreviewMessage, PreviewSpinner } from "@/components/drivePreview/previewStatus"
import { isUnavailableOffline } from "@/components/drivePreview/previewAvailability"
import { ImageBackground, Image } from "@/components/ui/image"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { GestureDetector, type PanGestureConfig, type TapGestureConfig, useExclusiveGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { type SharedValue, useSharedValue, useAnimatedStyle, withSpring, useDerivedValue } from "react-native-reanimated"
import { scheduleOnRN } from "react-native-worklets"
import { Paths } from "expo-file-system"
import { type Metadata } from "@/features/audio/audioCache"
import { type GalleryItemTagged, galleryItemKey } from "@/components/drivePreview/gallery"
import { driveItemDisplayName } from "@/lib/decryption"
import { type AudioPlayer, useAudioPlayer, useAudioPlayerStatus } from "expo-audio"
import audio from "@/features/audio/audio"
import useEffectOnce from "@/hooks/useEffectOnce"
import logger from "@/lib/logger"
import { formatSecondsToMediaClock } from "@filen/shared"

export const FONT_TABULAR_NUMS: TextStyle = {
	fontVariant: ["tabular-nums"]
}

const Background = ({ children, blurhash }: { children: React.ReactNode; blurhash?: string }) => {
	if (!blurhash) {
		return <View className="bg-transparent flex-1 items-center justify-center px-4">{children}</View>
	}

	return (
		<ImageBackground
			className="bg-transparent flex-1 items-center justify-center px-4"
			contentFit="cover"
			cachePolicy="disk"
			recyclingKey={`preview-audio-bg-${blurhash}`}
			source={{
				blurhash
			}}
		>
			{children}
		</ImageBackground>
	)
}

const Picture = ({ blurhash, pictureUri, id }: { blurhash?: string; pictureUri?: string; id: string }) => {
	const dimensions = useWindowDimensions()
	const textForeground = useResolveClassNames("text-foreground")

	if (!blurhash) {
		return (
			<View
				className="bg-background-secondary items-center justify-center rounded-2xl overflow-hidden p-8 shadow-xl"
				style={{
					width: Math.floor(Math.min(dimensions.width, dimensions.height) * 0.5),
					height: Math.floor(Math.min(dimensions.width, dimensions.height) * 0.5)
				}}
			>
				{pictureUri ? (
					<Image
						className="size-full rounded-2xl"
						source={{
							uri: pictureUri
						}}
						contentFit="contain"
						cachePolicy="disk"
						recyclingKey={`preview-audio-picture-${id}`}
					/>
				) : (
					<Ionicons
						name="musical-notes"
						size={Math.floor(Math.min(dimensions.width, dimensions.height) * 0.2)}
						color={textForeground.color}
					/>
				)}
			</View>
		)
	}

	return (
		<ImageBackground
			className="bg-transparent items-center justify-center rounded-2xl overflow-hidden p-8 shadow-xl"
			source={{
				blurhash
			}}
			style={{
				width: Math.floor(Math.min(dimensions.width, dimensions.height) * 0.5),
				height: Math.floor(Math.min(dimensions.width, dimensions.height) * 0.5)
			}}
			contentFit="cover"
			cachePolicy="disk"
			recyclingKey={`preview-audio-bg-${blurhash}`}
		>
			<Image
				className="size-full rounded-2xl"
				source={{
					uri: pictureUri
				}}
				contentFit="contain"
				cachePolicy="disk"
				recyclingKey={`preview-audio-picture-${blurhash}`}
			/>
		</ImageBackground>
	)
}

const THUMB_SIZE = 14
const TRACK_HEIGHT = 4
const HIT_SLOP_VERTICAL = 16
const THUMB_SPRING = {
	duration: 200,
	dampingRatio: 0.8
}

type SliderSharedValues = {
	isSeeking: SharedValue<boolean>
	seekProgress: SharedValue<number>
	thumbScale: SharedValue<number>
}

function buildSliderPanConfig(sv: SliderSharedValues, trackWidth: number, seekToPosition: (fraction: number) => void): PanGestureConfig {
	return {
		hitSlop: {
			top: HIT_SLOP_VERTICAL,
			bottom: HIT_SLOP_VERTICAL
		},
		onActivate: e => {
			"worklet"

			sv.isSeeking.value = true
			sv.thumbScale.value = withSpring(1.4, THUMB_SPRING)

			if (trackWidth > 0) {
				sv.seekProgress.value = Math.max(0, Math.min(1, e.x / trackWidth))
			}
		},
		onUpdate: e => {
			"worklet"

			if (trackWidth > 0) {
				sv.seekProgress.value = Math.max(0, Math.min(1, e.x / trackWidth))
			}
		},
		onDeactivate: () => {
			"worklet"

			sv.isSeeking.value = false
			sv.thumbScale.value = withSpring(1, THUMB_SPRING)

			scheduleOnRN(seekToPosition, sv.seekProgress.value)
		}
	}
}

function buildSliderTapConfig(sv: SliderSharedValues, trackWidth: number, seekToPosition: (fraction: number) => void): TapGestureConfig {
	return {
		onDeactivate: e => {
			"worklet"

			if (trackWidth > 0) {
				sv.seekProgress.value = Math.max(0, Math.min(1, e.x / trackWidth))

				scheduleOnRN(seekToPosition, sv.seekProgress.value)
			}
		}
	}
}

// Hook boundary: the configs are built by plain module-scope functions (the React Compiler leaves their
// shared-value writes alone) and memoized on these frozen arguments, so the native config is re-sent only
// when the track width or the seek callback changes.
function useSliderGesture(sv: SliderSharedValues, trackWidth: number, seekToPosition: (fraction: number) => void) {
	const panGesture = usePanGesture(buildSliderPanConfig(sv, trackWidth, seekToPosition))
	const tapGesture = useTapGesture(buildSliderTapConfig(sv, trackWidth, seekToPosition))

	return useExclusiveGestures(panGesture, tapGesture)
}

export const AudioSlider = ({
	currentTime,
	duration,
	onSeek,
	themed = false
}: {
	currentTime: number
	duration: number
	onSeek: (seconds: number) => void
	// When true, the track/fill/thumb follow the app theme (`foreground`) instead of assuming a
	// dark media backdrop (white). Dark mode is identical either way (foreground === white);
	// `themed` fixes light mode, where a white slider is invisible (e.g. the playlist toolbar).
	themed?: boolean
}) => {
	const [trackWidth, setTrackWidth] = useState<number>(0)
	const isSeeking = useSharedValue<boolean>(false)
	const seekProgress = useSharedValue<number>(0)
	const thumbScale = useSharedValue<number>(1)

	const normalizedProgress = duration > 0 ? Math.min(currentTime / duration, 1) : 0

	const progress = useDerivedValue(() => {
		if (isSeeking.value) {
			return seekProgress.value
		}

		return normalizedProgress
	})

	const seekToPosition = (fraction: number) => {
		if (duration > 0) {
			onSeek(fraction * duration)
		}
	}

	const sv = {
		isSeeking,
		seekProgress,
		thumbScale
	}

	const gesture = useSliderGesture(sv, trackWidth, seekToPosition)

	const fillStyle = useAnimatedStyle(() => {
		"worklet"

		return {
			width: `${progress.value * 100}%`
		}
	})

	const thumbStyle = useAnimatedStyle(() => {
		"worklet"

		return {
			left: `${progress.value * 100}%`,
			marginLeft: -(THUMB_SIZE / 2),
			transform: [
				{
					scale: thumbScale.value
				}
			]
		}
	})

	// Dark mode: foreground === white, so these match the original white slider exactly. Light
	// mode: foreground === black, so the track/fill/thumb stay visible (a white slider vanishes).
	const trackColorClassName = themed ? "bg-foreground/20" : "bg-white/20"
	const fillColorClassName = themed ? "bg-foreground" : "bg-white"

	return (
		<GestureDetector gesture={gesture}>
			<View
				className="w-full justify-center bg-transparent"
				style={{
					height: THUMB_SIZE * 2
				}}
				onLayout={e => {
					setTrackWidth(e.nativeEvent.layout.width)
				}}
			>
				<View
					className={`w-full rounded-full ${trackColorClassName}`}
					style={{
						height: TRACK_HEIGHT
					}}
				>
					<AnimatedView
						className={`rounded-full ${fillColorClassName}`}
						style={[
							{
								height: TRACK_HEIGHT
							},
							fillStyle
						]}
					/>
				</View>
				<AnimatedView
					className={`absolute rounded-full ${fillColorClassName}`}
					style={[
						{
							width: THUMB_SIZE,
							height: THUMB_SIZE,
							top: "50%",
							marginTop: -(THUMB_SIZE / 2)
						},
						thumbStyle
					]}
				/>
			</View>
		</GestureDetector>
	)
}

// Whether the player could not load its source. Latched from the events: Android follows the error with a
// status without one in the same batch, so a render may never see it. A layout effect subscribes in the task
// that created the player, before its first event can be delivered; an Android player that failed even earlier
// is idle.
function usePlayerFailed(player: AudioPlayer): boolean {
	const [failedPlayer, setFailedPlayer] = useState<AudioPlayer | null>(null)

	useLayoutEffect(() => {
		const onFailed = (error: string | null) => {
			setFailedPlayer(player)

			logger.warn("drivePreview", "audio preview failed to play", { error })
		}

		const subscription = player.addListener("playbackStatusUpdate", status => {
			if (status.isLoaded) {
				setFailedPlayer(null)
			} else if (status.error) {
				onFailed(status.error)
			}
		})

		if (player.currentStatus.playbackState === "idle") {
			onFailed(null)
		}

		return () => {
			subscription.remove()
		}
	}, [player])

	return failedPlayer === player
}

const PreviewAudioInner = ({ item, metadata, fileUrl }: { item: GalleryItemTagged; metadata: Metadata; fileUrl: string }) => {
	const { t } = useTranslation()
	const dimensions = useWindowDimensions()
	const insets = useSafeAreaInsets()
	const player = useAudioPlayer(fileUrl, {
		updateInterval: 1000,
		crossOrigin: "anonymous"
	})
	const status = useAudioPlayerStatus(player)
	const failed = usePlayerFailed(player)

	const isLoadingOrBuffering = status.isBuffering || !status.isLoaded
	const isLandscape = dimensions.width > dimensions.height

	useEffectOnce(() => {
		audio.setAudioMode()
		audio.pause()
	})

	if (failed) {
		return (
			<PreviewMessage
				icon="warning-outline"
				text={t("preview_load_failed")}
				onBlack={true}
				className="bg-transparent"
			/>
		)
	}

	const cover = (
		<Picture
			blurhash={metadata?.pictureBlurhash ?? undefined}
			pictureUri={metadata?.pictureUri ?? undefined}
			id={galleryItemKey(item)}
		/>
	)

	const titleBlock = (
		<View className={`flex-col bg-transparent w-full px-4 items-center gap-1 ${isLandscape ? "" : "mt-6"}`}>
			<Text
				className="font-bold text-white"
				numberOfLines={1}
				ellipsizeMode="middle"
			>
				{metadata?.artist || t("unknown_artist")}
			</Text>
			<Text
				className="text-white"
				numberOfLines={1}
				ellipsizeMode="middle"
			>
				{metadata?.title || Paths.parse(item.type === "drive" ? driveItemDisplayName(item.data) : item.data.name).name}
			</Text>
		</View>
	)

	const playButton = (
		<PressableScale
			className={`bg-white/20 size-16 rounded-full items-center justify-center ${isLandscape ? "mt-6 mb-4" : "mt-10 mb-6"}`}
			onPress={() => {
				if (isLoadingOrBuffering) {
					return
				}

				if (status.playing) {
					player.pause()
				} else if (status.didJustFinish) {
					player.seekTo(0)
					player.play()
				} else {
					player.play()
				}
			}}
			accessibilityRole="button"
			accessibilityLabel={status.playing ? t("pause") : t("play")}
		>
			{isLoadingOrBuffering ? (
				<ActivityIndicator
					color="white"
					size="small"
				/>
			) : (
				<Ionicons
					name={status.playing ? "pause" : "play"}
					size={32}
					color="white"
				/>
			)}
		</PressableScale>
	)

	const slider = (
		<View className="bg-transparent px-4 w-full">
			<AudioSlider
				currentTime={status.currentTime}
				duration={status.duration}
				onSeek={seconds => {
					player.seekTo(seconds)
				}}
			/>
		</View>
	)

	const timeRow = (
		<View className="w-full flex-row justify-between bg-transparent px-4">
			<Text
				className="text-white/70 text-xs"
				style={FONT_TABULAR_NUMS}
			>
				{formatSecondsToMediaClock(status.currentTime)}
			</Text>
			<Text
				className="text-white/70 text-xs"
				style={FONT_TABULAR_NUMS}
			>
				{formatSecondsToMediaClock(status.duration)}
			</Text>
		</View>
	)

	if (isLandscape) {
		return (
			<Background blurhash={metadata?.pictureBlurhash ?? undefined}>
				<View
					className="flex-row items-center justify-center bg-transparent w-full gap-8"
					style={{
						paddingLeft: insets.left,
						paddingRight: insets.right
					}}
				>
					{cover}
					<View className="flex-1 flex-col items-center justify-center bg-transparent max-w-md">
						{titleBlock}
						{playButton}
						{slider}
						{timeRow}
					</View>
				</View>
			</Background>
		)
	}

	return (
		<Background blurhash={metadata?.pictureBlurhash ?? undefined}>
			{cover}
			{titleBlock}
			{playButton}
			{slider}
			{timeRow}
		</Background>
	)
}

const PreviewAudio = ({ item }: { item: GalleryItemTagged }) => {
	const isOnline = useIsOnline()
	const source = galleryItemFileSource(item)
	const audioMetadataQuery = useAudioMetadataQuery(source)
	// Resolved only once the tags are read: reading them pulls an uncached file into the file cache,
	// which this URL then prefers, so playback reuses those bytes instead of streaming them again.
	// Resolved after, never swapped: the player's source is fixed for its lifetime.
	const fileUrlQuery = useFileUrlQuery(source, {
		enabled: audioMetadataQuery.status === "success"
	})

	if (isUnavailableOffline(audioMetadataQuery, isOnline) || (fileUrlQuery.status === "success" && fileUrlQuery.data === null)) {
		return <UnavailableOfflineNotice />
	}

	if (audioMetadataQuery.status === "error") {
		return (
			<PreviewLoadFailedNotice
				className="bg-transparent"
				onRetry={() => audioMetadataQuery.refetch()}
			/>
		)
	}

	if (audioMetadataQuery.status !== "success" || fileUrlQuery.status !== "success" || fileUrlQuery.data === null) {
		return <PreviewSpinner className="bg-transparent" />
	}

	return (
		<PreviewAudioInner
			item={item}
			metadata={audioMetadataQuery.data}
			fileUrl={fileUrlQuery.data}
		/>
	)
}

export default PreviewAudio
