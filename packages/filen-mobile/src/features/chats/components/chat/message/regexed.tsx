import { Text } from "@/components/ui/text"
import View from "@/components/ui/view"
import { Platform } from "react-native"
import { CUSTOM_EMOJI_PACK } from "@filen/shared/emojis"
import { glyphForShortcode, parseShortcodeToken } from "@filen/shared/emojis/standard"
import { type Chat } from "@/types"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import Image from "@/components/ui/image"
import { useShallow } from "zustand/shallow"
import FlowText from "@/components/ui/flowText"
import { safeParseUrl, extractLinks } from "@/lib/linkParser"
import { cn, contactDisplayName, segmentMessage, isEmojiOnly, type MessageSegment } from "@filen/shared"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"
import { useTranslation } from "react-i18next"
import logger from "@/lib/logger"

export const customEmojiSrcById = new Map<string, string>()

for (const emoji of CUSTOM_EMOJI_PACK) {
	const src = emoji.skins[0]?.src

	if (src) {
		customEmojiSrcById.set(emoji.id, src)
	}
}

const CODE_FONT = {
	fontFamily: Platform.select({
		ios: "Menlo",
		android: "monospace"
	})
}

// A nested text takes no padding. Outside the code's own font, in which the narrow space is as wide as any other.
const CODE_PADDING = "\u202f"

const CodeBlock = ({ code, fromSelf }: { code: string; fromSelf: boolean }) => {
	return (
		<View className={cn("rounded-lg p-2", fromSelf ? "bg-blue-600" : "bg-background-tertiary")}>
			<Text
				className={cn("text-xs", fromSelf ? "text-white" : "text-muted-foreground")}
				style={CODE_FONT}
			>
				{code}
			</Text>
		</View>
	)
}

// The colour of a message's text. Own bubbles are blue in both themes, so their text is a fixed white rather than the
// theme's (dark in light mode, unreadable on blue).
function textColor(fromSelf: boolean, inflight: boolean): string {
	return fromSelf ? (inflight ? "text-gray-200" : "text-white") : inflight ? "text-muted-foreground" : "text-foreground"
}

const Link = ({ match, fromSelf, inflight }: { match: string; fromSelf: boolean; inflight: boolean }) => {
	// Chat messages come from another user, so their links go through the app's single funnel for
	// untrusted links (scheme allowlist -> https/private-host check -> trusted-domain prompt) rather
	// than a local copy of it. This used to be an inline duplicate that also hard-coded the trust
	// store's key, so a rename would have silently forked the remembered domains.
	const openExternalLink = useOpenExternalLink("chats")

	const onPress = () => {
		openExternalLink(match).catch(err => {
			logger.error("chats", "failed to open a message link", { error: err })
		})
	}

	return (
		<FlowText
			// Others' bubbles use the theme background, where a blue link reads fine in both modes.
			className={cn("underline", fromSelf || inflight ? textColor(fromSelf, inflight) : "text-blue-500")}
			accessibilityRole="link"
			onPress={onPress}
		>
			{match}
		</FlowText>
	)
}

type InlineSegment = Exclude<MessageSegment, { kind: "linebreak" | "code" }>

// A line of the message, or what stands between lines.
type Block = { kind: "line"; segments: InlineSegment[] } | Extract<MessageSegment, { kind: "linebreak" | "code" }>

function toBlocks(segments: readonly MessageSegment[]): Block[] {
	const blocks: Block[] = []

	for (const segment of segments) {
		if (segment.kind === "linebreak" || segment.kind === "code") {
			blocks.push(segment)

			continue
		}

		if (segment.kind === "text" && segment.value.length === 0) {
			continue
		}

		const last = blocks[blocks.length - 1]

		if (last?.kind === "line") {
			last.segments.push(segment)
		} else {
			blocks.push({ kind: "line", segments: [segment] })
		}
	}

	return blocks
}

const Regexed = ({ chat, message, fromSelf }: { chat: Chat; message: ChatMessageWithInflightId; fromSelf: boolean }) => {
	const { t } = useTranslation()
	const isInflight = useChatsStore(
		useShallow(state => state.inflightMessages[chat.uuid]?.messages.some(m => m.inflightId === message.inflightId) ?? false)
	)

	const segments = segmentMessage(message.inner.message)
	const emojiOnly = isEmojiOnly(segments)
	const emojiSize = emojiOnly ? 32 : 20

	if (segments.length === 0) {
		return null
	}

	const lineClassName = cn("text-sm break-all", textColor(fromSelf, isInflight))

	const renderInline = (segment: InlineSegment, index: number): React.ReactNode => {
		switch (segment.kind) {
			case "text":
				return segment.value

			case "inlineCode":
				return (
					<FlowText
						key={index}
						className={fromSelf ? "bg-blue-600" : "bg-background-tertiary"}
					>
						{CODE_PADDING}
						<FlowText style={CODE_FONT}>{segment.code}</FlowText>
						{CODE_PADDING}
					</FlowText>
				)

			case "link":
				// Segments carry the raw matched string, unvalidated — mobile's own single link
				// funnel decides eligibility (https-only, exactly one sub-link, safe-parseable),
				// same gate the pre-rewrite decorator applied inline.
				return segment.raw.startsWith("https://") && extractLinks(segment.raw).length === 1 && safeParseUrl(segment.raw) ? (
					<Link
						key={index}
						match={segment.raw}
						fromSelf={fromSelf}
						inflight={isInflight}
					/>
				) : (
					segment.raw
				)

			case "mention": {
				if (segment.everyone) {
					return `@${t("everyone")}`
				}

				if (segment.email === null) {
					return `@${t("unknown")}`
				}

				const foundParticipant = chat.participants.find(p => p.email === segment.email)

				// The mention text is the email itself — render it rather than "unknown" so
				// mentions of users who since left the chat stay attributable.
				return `@${foundParticipant ? contactDisplayName(foundParticipant) : segment.email}`
			}

			case "emoji": {
				// The custom pack wins an id both sets have, as on web. Old web app messages hold standard
				// emoji as shortcodes, in a skin tone as `:name::skin-tone-N:`.
				const { shortcode, tone } = parseShortcodeToken(segment.raw)
				const emojiSrc = customEmojiSrcById.get(shortcode)

				if (emojiSrc) {
					return (
						<View
							key={index}
							className="bg-transparent"
							// A view within a text needs its size up front.
							style={{
								width: emojiSize,
								height: emojiSize
							}}
						>
							<Image
								cachePolicy="disk"
								contentFit="contain"
								style={{
									width: emojiSize,
									height: emojiSize
								}}
								source={{
									uri: emojiSrc
								}}
								className="bg-transparent"
								recyclingKey={`emoji-${shortcode}-${emojiSize}`}
							/>
						</View>
					)
				}

				const glyph = glyphForShortcode(shortcode, tone)

				return glyph === undefined ? (
					segment.raw
				) : (
					<FlowText
						key={index}
						// An emoji glyph is taller than its font size, and Android clips it to the line height.
						style={{ fontSize: emojiSize, lineHeight: emojiSize * 1.25 }}
					>
						{glyph}
					</FlowText>
				)
			}
		}
	}

	return (
		<View className="shrink bg-transparent">
			{toBlocks(segments).map((block, index) => {
				if (block.kind === "linebreak") {
					return (
						<View
							key={index}
							className="h-2 bg-transparent"
						/>
					)
				}

				if (block.kind === "code") {
					return (
						<CodeBlock
							key={index}
							code={block.code}
							fromSelf={fromSelf}
						/>
					)
				}

				// One text per line, its parts nested in it: side by side as boxes of their own, the last one could wrap
				// to a line the bubble had no room for.
				const Line = block.segments.every(segment => segment.kind === "text") ? Text : FlowText

				return (
					<Line
						key={index}
						className={lineClassName}
						style={emojiOnly ? { lineHeight: emojiSize * 1.25 } : undefined}
					>
						{block.segments.map(renderInline)}
					</Line>
				)
			})}
		</View>
	)
}

export default Regexed
