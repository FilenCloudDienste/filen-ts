import { type Chat as TChat } from "@/types"
import View from "@/components/ui/view"
import { extractLinks } from "@/lib/linkParser"
import { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { useShallow } from "zustand/shallow"
import Regexed from "@/features/chats/components/chat/message/regexed"
import useChatMessageLinksQuery from "@/features/chats/queries/useChatMessageLinks.query"
import { useMappingHelper, useRecyclingState } from "@shopify/flash-list"
import useHttpStore from "@/stores/useHttp.store"
import VideoAttachment from "@/features/chats/components/chat/message/videoAttachment"
import ImageAttachment from "@/features/chats/components/chat/message/imageAttachment"
import InternalAttachment from "@/features/chats/components/chat/message/internalAttachment"
import { rendersLinkMedia, resolveLinkMedia, type SuccessfulLink } from "@/features/chats/utils"
import { type AnyFile } from "@filen/sdk-rs"
import { parseFilenPublicLink, stripMessageCode } from "@filen/shared"
import useFileKindVerdict from "@/hooks/useFileKindVerdict"

type LinkMediaProps = {
	link: SuccessfulLink
	fromSelf: boolean
	maxWidth: number
	getFileUrl: ((file: AnyFile) => string) | null
	onLoadFailed?: () => void
}

// One link's attachment. A component so a linked file follows its own content verdict (a player that found an
// `.mp4` holds audio alone turns it into a file attachment), re-rendering this attachment alone.
const LinkMedia = ({ link, fromSelf, maxWidth, getFileUrl, onLoadFailed }: LinkMediaProps) => {
	const verdict = useFileKindVerdict(link.type === "internal" && link.data.type === "file" ? link.data.file.uuid : null)
	const media = resolveLinkMedia(link, getFileUrl, () => verdict)

	switch (media.type) {
		case "image": {
			return (
				<ImageAttachment
					url={media.url}
					name={media.name}
					maxWidth={maxWidth}
					onLoadFailed={onLoadFailed}
					linked={media.linked ?? undefined}
				/>
			)
		}

		case "video": {
			return (
				<VideoAttachment
					url={media.url}
					name={media.name}
					maxWidth={maxWidth}
					linked={media.linked ?? undefined}
					fromSelf={fromSelf}
				/>
			)
		}

		case "internal": {
			return (
				<InternalAttachment
					data={media.linked}
					maxWidth={maxWidth}
					fromSelf={fromSelf}
				/>
			)
		}

		default: {
			return null
		}
	}
}

export const Attachments = ({
	chat,
	message,
	fromSelf,
	single,
	maxWidth
}: {
	chat: TChat
	message: ChatMessageWithInflightId
	fromSelf: boolean
	single: boolean
	maxWidth: number
}) => {
	const getHttpProviderFileUrl = useHttpStore(useShallow(state => state.getFileUrl))
	const mappingHelper = useMappingHelper()
	const [singleAttachmentLoadFailed, setSingleAttachmentLoadFailed] = useRecyclingState<boolean>(false, [message.inner.uuid])

	// Only Filen public links can resolve to a preview; external URLs are never fetched (see fetchData),
	// so querying them would only persist a constant failure. A sender can turn a message's previews off, and a link
	// shown as code is plain text.
	const urls =
		message.undecryptable || message.embedDisabled
			? []
			: extractLinks(stripMessageCode(message.inner.message ?? ""))
					.map(link => link.url)
					.filter(url => parseFilenPublicLink(url) !== null)

	const chatMessageLinksQuery = useChatMessageLinksQuery(
		{
			urls
		},
		{
			enabled: urls.length > 0
		}
	)

	// Read the DATA, not the last fetch's verdict (#103).
	if (!chatMessageLinksQuery.data || chatMessageLinksQuery.data.length === 0) {
		if (single) {
			return (
				<Regexed
					chat={chat}
					message={message}
					fromSelf={fromSelf}
				/>
			)
		}

		return null
	}

	if (single) {
		const link = chatMessageLinksQuery.data[0]

		if (link && link.success && !singleAttachmentLoadFailed && rendersLinkMedia(link)) {
			return (
				<LinkMedia
					link={link}
					fromSelf={fromSelf}
					maxWidth={maxWidth}
					getFileUrl={getHttpProviderFileUrl}
					onLoadFailed={() => setSingleAttachmentLoadFailed(true)}
				/>
			)
		}

		return (
			<Regexed
				chat={chat}
				message={message}
				fromSelf={fromSelf}
			/>
		)
	}

	// Failed links render nothing, so they must not open the gapped container either.
	const successfulLinks = chatMessageLinksQuery.data.filter(link => link.success)

	if (successfulLinks.length === 0) {
		return null
	}

	return (
		<View className="bg-transparent flex-col gap-4 mt-4">
			{successfulLinks.map((link, index) => {
				const linkKey =
					link.type === "internal"
						? link.data.type === "file"
							? `link-internal-file-${link.data.file.uuid}`
							: `link-internal-directory-${link.data.info.link.linkUuid}`
						: `link-external-${link.data.url}`

				return (
					<View
						key={mappingHelper.getMappingKey(linkKey, index)}
						className="bg-transparent basis-full"
					>
						<LinkMedia
							link={link}
							fromSelf={fromSelf}
							maxWidth={maxWidth}
							getFileUrl={getHttpProviderFileUrl}
						/>
					</View>
				)
			})}
		</View>
	)
}

export default Attachments
