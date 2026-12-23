import { useEffect, useState } from "react"
import { ActivityIndicator } from "react-native"
import { useTranslation } from "react-i18next"
import Dom from "@/components/docxPreview/dom"
import DomKeyboardHost, { DOM_HOST_BOOT_TIMEOUT_MS, DOM_HOST_WEBVIEW_PROPS } from "@/components/domKeyboardHost"
import View from "@/components/ui/view"
import { PreviewMessage } from "@/components/drivePreview/previewStatus"
import { parseDocxStatusMessage } from "@/components/docxPreview/protocol"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { forwardDomConsoleLog } from "@/hooks/useDomEvents/forwardDomLog"
import { parseExternalLinkMessage } from "@/lib/domExternalLink"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"
import type { WebViewMessageEvent } from "react-native-webview"
import type { RangeReader } from "@/lib/rangeTransfer"
import logger from "@/lib/logger"

type Phase = "loading" | "ready" | "failed" | "rendererGone"

/**
 * Native half of the .docx viewer: the message boundary, and the loading and failure states the page
 * cannot show itself.
 */
const DocxPreview = ({
	readRange,
	fileSize,
	onRetry,
	paddingTop,
	paddingBottom
}: {
	readRange: RangeReader
	fileSize: number
	/** Offered once the renderer has died. Must reopen the document, not only render this again. */
	onRetry: () => void
	paddingTop?: number
	paddingBottom?: number
}) => {
	const { t } = useTranslation()
	const openExternalLink = useOpenExternalLink("docxPreview")
	const textForeground = useResolveClassNames("text-foreground")
	const [phase, setPhase] = useState<Phase>("loading")
	const [booted, setBooted] = useState<boolean>(false)

	// Covers boot only. Once the page is alive its failures arrive as messages, and a large document
	// can legitimately render for longer than this.
	useEffect(() => {
		if (booted || phase !== "loading") {
			return
		}

		const timeout = setTimeout(() => {
			logger.error("docxPreview", "the viewer did not boot in time")

			setPhase("failed")
		}, DOM_HOST_BOOT_TIMEOUT_MS)

		return () => {
			clearTimeout(timeout)
		}
	}, [booted, phase])

	// Replaces Expo's default, which reloads the page. Whatever killed the renderer is usually the
	// document itself, so a reload would read and render it again only to die again. The OS can also
	// reclaim the renderer of a healthy document in the background, hence the Retry.
	const rendererDied = () => {
		logger.warn("docxPreview", "the webview renderer terminated")

		setPhase("rendererGone")
	}

	return (
		<DomKeyboardHost>
			{phase !== "rendererGone" && (
				<Dom
					readRange={readRange}
					fileSize={fileSize}
					paddingTop={paddingTop}
					paddingBottom={paddingBottom}
					dom={{
						...DOM_HOST_WEBVIEW_PROPS,
						overScrollMode: "never",
						onContentProcessDidTerminate: rendererDied,
						onRenderProcessGone: rendererDied,
						onMessage: (event: WebViewMessageEvent) => {
							// Three message kinds share this channel: the WebView console proxy, the load status,
							// and a tap on a link inside the rendered document. Each carries its own envelope
							// key, so they are demultiplexed rather than guessed at.
							try {
								const parsed: unknown = JSON.parse(event.nativeEvent.data)

								if (forwardDomConsoleLog(parsed)) {
									return
								}

								const status = parseDocxStatusMessage(parsed)

								if (status !== null) {
									if (status === "booted") {
										setBooted(true)
									} else {
										// A document already on screen is never replaced by a later failure.
										setPhase(current => (current === "ready" || current === "rendererGone" ? current : status))
									}

									return
								}

								// Re-classified here rather than trusted: the WebView is the untrusted side of
								// this bridge. useOpenExternalLink then applies the same policy every other
								// untrusted link in the app goes through, including the trusted-domain prompt.
								const externalUrl = parseExternalLinkMessage(parsed)

								if (externalUrl !== null) {
									openExternalLink(externalUrl).catch(err => {
										logger.error("docxPreview", "failed to open a document link", { error: err })
									})
								}
							} catch {
								// ignore malformed messages
							}
						}
					}}
				/>
			)}
			{phase !== "ready" && (
				<View className="absolute inset-0 items-center justify-center bg-background">
					{phase === "loading" ? (
						<ActivityIndicator
							size="small"
							color={textForeground.color}
						/>
					) : (
						<PreviewMessage
							icon="warning-outline"
							text={t("preview_load_failed")}
							onRetry={phase === "rendererGone" ? onRetry : undefined}
						/>
					)}
				</View>
			)}
		</DomKeyboardHost>
	)
}

export default DocxPreview
