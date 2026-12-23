import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import { cn } from "@filen/shared"
import Ionicons from "@expo/vector-icons/Ionicons"
import { PressableScale } from "@/components/ui/pressables"
import Thumbnail from "@/features/drive/components/item/thumbnail"
import { type InternalLinkData, openAttachmentPreview } from "@/features/chats/utils"
import { CHAT_VIDEO_FRAME_WIDTH } from "@/features/chats/videoFrameWidth"
import { linkedFileIntoDriveItem } from "@/lib/sdkUnwrap"

// The still frame is the file's thumbnail, not a paused player: one that never plays stops reading its stream
// half-way, and the SDK then holds that stream's share of the transfer memory every other transfer needs.
export const VideoAttachment = ({
	url,
	name,
	maxWidth,
	linked,
	fromSelf
}: {
	url: string
	name: string
	maxWidth: number
	linked?: InternalLinkData
	fromSelf: boolean
}) => {
	const item = linked?.type === "file" ? linkedFileIntoDriveItem(linked.file) : null

	return (
		<PressableScale
			className={cn(
				"items-center justify-center rounded-2xl overflow-hidden flex-row",
				fromSelf ? "bg-blue-600" : "bg-background-tertiary"
			)}
			style={{
				width: maxWidth,
				height: maxWidth,
				borderRadius: 16
			}}
			onPress={() => {
				openAttachmentPreview({
					linked,
					url,
					name
				})
			}}
		>
			<View className="absolute z-100 bg-transparent w-full h-full items-center justify-center">
				{/* The dark circle keeps the white icon visible on the light grey tile and on a bright frame. */}
				<View className="rounded-full bg-black/50">
					<Ionicons
						name="play-circle-outline"
						size={48}
						color="#ffffff"
					/>
				</View>
			</View>
			{/* Before the thumbnail, so a frame covers it: without one the name tells what the tile is. */}
			<Text
				className={cn("absolute inset-x-4 bottom-3 text-center text-xs", fromSelf && "text-white")}
				numberOfLines={1}
				ellipsizeMode="middle"
			>
				{name}
			</Text>
			{item !== null && (
				<Thumbnail
					item={item}
					size={{
						// The play button and the name stand in for the file icon while there is no frame.
						icon: 0,
						thumbnail: maxWidth
					}}
					generateWidth={CHAT_VIDEO_FRAME_WIDTH}
					contentFit="cover"
				/>
			)}
		</PressableScale>
	)
}

export default VideoAttachment
