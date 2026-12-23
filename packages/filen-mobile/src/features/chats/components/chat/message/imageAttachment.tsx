import { cn } from "@filen/shared"
import { useRecyclingState } from "@shopify/flash-list"
import Image from "@/components/ui/image"
import cache from "@/lib/cache"
import { providerImageCacheKey } from "@/lib/providerImageCacheKey"
import { PressableScale } from "@/components/ui/pressables"
import { type InternalLinkData, openAttachmentPreview } from "@/features/chats/utils"

export const ImageAttachment = ({
	url,
	name,
	maxWidth,
	onLoadFailed,
	linked
}: {
	url: string
	name: string
	maxWidth: number
	onLoadFailed?: () => void
	linked?: InternalLinkData
}) => {
	const cacheKey = providerImageCacheKey(linked?.type === "file" ? linked.file.uuid : undefined, url)
	const layoutKey = cacheKey ?? url
	const [imageLayout, setImageLayout] = useRecyclingState<{
		width: number
		height: number
	} | null>(cache.chatAttachmentLayouts.get(layoutKey) ?? null, [layoutKey])

	const style = {
		width: imageLayout ? Math.min(imageLayout.width, maxWidth) : 1,
		height: imageLayout ? Math.min(imageLayout.height, Math.min(imageLayout.width, maxWidth)) : 1
	}

	return (
		<PressableScale
			className="bg-transparent"
			style={style}
			onPress={() => {
				openAttachmentPreview({
					linked,
					url,
					name
				})
			}}
		>
			<Image
				onLoad={e => {
					const layout = {
						width: e.source.width,
						height: e.source.height
					}

					setImageLayout(layout)

					cache.chatAttachmentLayouts.set(layoutKey, layout)
				}}
				onError={onLoadFailed}
				className={cn("bg-transparent rounded-2xl", !imageLayout && "opacity-0")}
				style={style}
				source={{
					uri: url,
					cacheKey
				}}
				contentFit="cover"
				cachePolicy="disk"
			/>
		</PressableScale>
	)
}

export default ImageAttachment
