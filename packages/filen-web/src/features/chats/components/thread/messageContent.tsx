import { Fragment, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { ChatParticipant } from "@filen/sdk-rs"
import { cn, contactDisplayName, isEmojiOnly, parseFilenPublicLink, type MessageSegment } from "@filen/shared"
import { parseShortcodeToken } from "@filen/shared/emojis/standard"
import { hardenLinkHref } from "@/features/chats/lib/regexed.logic"
import { emojiForShortcode, customEmojiImageForShortcode } from "@/features/chats/lib/emoji"
import { TrustedExternalLink } from "@/features/chats/components/thread/trustedExternalLink"
import { ExternalAnchor } from "@/features/chats/components/thread/externalAnchor"
import { highlightRanges } from "@/features/chats/components/thread/threadSearch.logic"

// A text run with the thread search's matches marked.
function Highlighted({ text, needle }: { text: string; needle: string | undefined }) {
	const ranges = needle === undefined ? [] : highlightRanges(text, needle)

	if (ranges.length === 0) {
		return text
	}

	const parts: ReactNode[] = []
	let last = 0

	for (const range of ranges) {
		parts.push(text.slice(last, range.start))
		parts.push(
			<mark
				key={range.start}
				className="rounded-[2px] bg-yellow-200 text-inherit dark:bg-yellow-500/40"
			>
				{text.slice(range.start, range.end)}
			</mark>
		)
		last = range.end
	}

	parts.push(text.slice(last))

	return parts
}

// Renders one message body from the pure segment list. Every branch emits a React text node or element —
// never parsed HTML, never dangerouslySetInnerHTML — so injection is structurally impossible.
// A "link" segment carries the RAW matched string (@filen/shared's chatMessageSegments no longer
// hardens it), so the "link" case below hardens it here (regexed.logic.hardenLinkHref) before it is
// ever rendered — a rejected href falls back to plain inert text. A hardened link renders with
// rel="noopener noreferrer nofollow" + target="_blank"; a genuinely EXTERNAL link (not this app's own
// public-link format) additionally routes through TrustedExternalLink — a one-time-per-domain trust
// confirmation before it's ever opened; a Filen link stays a plain anchor (same domain, resolved
// through the authenticated in-app client either way, never gated). Emoji shortcodes resolve to the
// custom (CDN-image) pack first, then standard unicode glyphs (emoji.ts's emojiForShortcode already
// yields to the custom pack on a colliding id — see its own comment); a shortcode that resolves to
// neither stays literal. A message whose entire (trimmed) body is emoji shortcodes renders them
// "jumbo" — larger glyphs/images and no surrounding text sizing — mirroring mobile's emojiSize
// heuristic (@filen/shared's isEmojiOnly).
// `segments` is segmentMessage(text), tokenized once by MessageRow, which also derives the embeds from it.
// Text colour inherits from the row. `highlight` is the thread search's needle on a matching message, marked in its
// text and code.
export function MessageContent({
	participants,
	segments,
	highlight
}: {
	participants: readonly ChatParticipant[]
	segments: MessageSegment[]
	highlight?: string | undefined
}) {
	const { t } = useTranslation("chats")
	const jumbo = isEmojiOnly(segments)

	if (segments.length === 0) {
		return null
	}

	return (
		// wrap-anywhere, not break-words: only `anywhere` lets a long unbroken link lower the text's
		// min-content width instead of pushing the column past its cap.
		<span className="text-sm wrap-anywhere whitespace-pre-wrap">
			{segments.map((segment, index) => {
				switch (segment.kind) {
					case "text":
						return (
							<Fragment key={index}>
								<Highlighted
									text={segment.value}
									needle={highlight}
								/>
							</Fragment>
						)

					case "linebreak":
						return <br key={index} />

					case "code":
						return (
							<code
								key={index}
								className="my-1 block rounded-lg bg-chat-other px-2 py-1 font-mono text-xs whitespace-pre-wrap"
							>
								<Highlighted
									text={segment.code}
									needle={highlight}
								/>
							</code>
						)

					case "inlineCode":
						return (
							<code
								key={index}
								className="rounded bg-chat-other box-decoration-clone px-1 py-0.5 font-mono text-xs"
							>
								<Highlighted
									text={segment.code}
									needle={highlight}
								/>
							</code>
						)

					case "link": {
						// Harden the raw match once, here — the segment itself carries only the unvalidated
						// string. A rejected href (non-http(s), unparseable) falls back to plain inert text,
						// same as classify() used to do before hardening moved out of the segment layer.
						const href = hardenLinkHref(segment.raw)

						if (href === null) {
							return <Fragment key={index}>{segment.raw}</Fragment>
						}

						const linkClassName = "text-chat-link underline underline-offset-2 hover:no-underline"

						// A Filen public link is this app's own domain — no external-navigation trust gate,
						// same posture as the embed card below it (filenLinkCard.tsx) opens with.
						if (parseFilenPublicLink(href) !== null) {
							return (
								<ExternalAnchor
									key={index}
									href={href}
									className={linkClassName}
								/>
							)
						}

						return (
							<TrustedExternalLink
								key={index}
								href={href}
								className={linkClassName}
							/>
						)
					}

					case "mention": {
						const label = segment.everyone
							? t("chatMentionEveryone")
							: (() => {
									if (segment.email === null) {
										return t("chatMentionUnknown")
									}

									const participant = participants.find(p => p.email === segment.email)

									// The mention text is the email itself — render it rather than "unknown"
									// so mentions of users who since left the chat stay attributable.
									return participant !== undefined ? contactDisplayName(participant) : segment.email
								})()

						return (
							<span
								key={index}
								className="font-medium"
							>
								@{label}
							</span>
						)
					}

					case "emoji": {
						// Resolve `:shortcode:` to a standard unicode glyph first, then the custom (CDN-image) pack;
						// emojiForShortcode itself already returns undefined for an id the custom pack owns, so a
						// colliding shortcode falls through to the image below — a shortcode outside both stays
						// literal. The old web app's `:name::skin-tone-N:` form carries a skin tone for a standard emoji.
						const { shortcode, tone } = parseShortcodeToken(segment.raw)
						const glyph = emojiForShortcode(shortcode, tone)

						if (glyph !== undefined) {
							return (
								<span
									key={index}
									className={jumbo ? "text-5xl leading-none" : undefined}
								>
									{glyph}
								</span>
							)
						}

						const customImageUrl = customEmojiImageForShortcode(shortcode)

						if (customImageUrl !== undefined) {
							return (
								<img
									key={index}
									src={customImageUrl}
									alt={`:${shortcode}:`}
									loading="lazy"
									// The app's Cross-Origin-Embedder-Policy is require-corp: a plain cross-origin <img>
									// (no-cors mode) needs a Cross-Origin-Resource-Policy response header the CDN does
									// not send, so it would otherwise be silently network-blocked despite the CSP
									// allowlist. crossOrigin makes this a CORS-mode request instead, which the CDN's
									// Access-Control-Allow-Origin: * already satisfies (verified against a live response).
									crossOrigin="anonymous"
									className={cn("inline-block object-contain align-text-bottom", jumbo ? "size-12" : "size-5")}
								/>
							)
						}

						return <Fragment key={index}>{segment.raw}</Fragment>
					}

					default:
						return null
				}
			})}
		</span>
	)
}
