import { useEffect, useRef, useState, type MouseEvent } from "react"
import { useTranslation } from "react-i18next"
import { showDocxSymbols } from "@filen/shared/dom/docxSymbols"
import { collectBlobUrls, sanitizeDocxLinks } from "@/features/preview/lib/docxDom"
import { assertDocxFallbackFits } from "@/features/preview/lib/docxFallbackSize"
import { renderDocxPreview } from "@/features/preview/lib/docxPreviewRender"
import { LoadingState } from "@/components/loadingState"
import { PreviewErrorState } from "@/features/preview/components/previewErrorState"
import { useTrustedLinkGate } from "@/lib/trustedLinks/useTrustedLinkGate"

// docx-preview, kept for one release only as the automatic fallback for documents the own engine
// (docxViewer.tsx) fails on; removed with docxDom.ts, docxFallbackSize.ts and docxPreviewRender.ts after that.

function revokeAll(urls: readonly string[]): void {
	for (const url of urls) {
		URL.revokeObjectURL(url)
	}
}

// docx-preview joins strings of the document (a theme's font names, style values) unescaped into the <style> elements
// it writes beside the pages, so it renders into a shadow root: whatever rules they form reach nothing of the app's
// own page.
//
// Its renderHyperlink copies a relationship's target straight into `href` with no scheme
// check of its own — sanitizeDocxLinks (lib/docxDom.ts) is the closing sweep for that, run once per
// render.
export function DocxPreviewFallback({ bytes, alt }: { bytes: Uint8Array; alt: string }) {
	const { t } = useTranslation("preview")
	const containerRef = useRef<HTMLDivElement | null>(null)
	const [status, setStatus] = useState<"pending" | "success" | "error">("pending")
	// Bumped by the error state's own Retry button — `bytes` never changes on a retry (already the
	// whole file, held by the caller's usePreviewBytes), so a dedicated counter re-runs this effect
	// against the SAME buffer, mirroring imageViewer.tsx's own TransformedImageBytes retry idiom.
	const [retryToken, setRetryToken] = useState(0)
	const linkGate = useTrustedLinkGate()

	useEffect(() => {
		const run = new AbortController()
		const container = containerRef.current

		if (!container) {
			return
		}

		// Each run renders into its own frame: a run still in flight when the next one starts (a retry, a
		// new buffer) can then only write into its own frame, which the newer run has already detached.
		const frame = document.createElement("div")
		const host = document.createElement("div")

		// docx-preview copies a VML shape's style verbatim onto an <svg>: layout + paint containment makes
		// the frame the containing block of a `position: fixed` shape and clips it, so a shared document
		// cannot draw over the app. The frame is outside the shadow root's own host element, which a
		// `:host` rule of the document could restyle. Paint containment clips at its box, so it is fit-content
		// wide and never narrower than the scroller: a fixed-width page wider than the viewport widens it
		// and stays reachable by scrolling, while text in a section without a page size still wraps at
		// the scroller width.
		frame.className = "w-fit min-w-full contain-layout contain-paint"
		frame.appendChild(document.createElement("div")).attachShadow({ mode: "open" }).appendChild(host)
		// The object URLs this run's render minted; revoked on teardown, not right after the render,
		// since images and bullet styles keep reading them while the document is shown.
		let urls: string[] = []

		container.replaceChildren(frame)

		async function render(): Promise<void> {
			try {
				await assertDocxFallbackFits(bytes, run.signal)
				await renderDocxPreview(bytes, host)
				sanitizeDocxLinks(host)
				showDocxSymbols(host)

				if (!run.signal.aborted) {
					setStatus("success")
				}
			} catch {
				if (!run.signal.aborted) {
					setStatus("error")
				}
			} finally {
				urls = collectBlobUrls(host)

				// Torn down mid-render: the cleanup below has already run with nothing to revoke.
				if (run.signal.aborted) {
					revokeAll(urls)
				}
			}
		}

		void render()

		return () => {
			run.abort()
			revokeAll(urls)
		}
	}, [bytes, retryToken])

	// The links sanitizeDocxLinks kept open in a new tab, once their domain is trusted. The event's target is the
	// shadow host out here, so the link is looked for from the event's innermost node. One without an address (a refused
	// scheme) is passed over: a browser may open the link around it instead.
	const askBeforeLink = (event: MouseEvent<HTMLElement>): void => {
		const [target] = event.nativeEvent.composedPath()
		const anchor = target instanceof Element ? target.closest("a[target='_blank'][href]") : null

		if (anchor !== null && linkGate.intercept(anchor.getAttribute("href") ?? "")) {
			event.preventDefault()
		}
	}

	return (
		<div className="relative size-full overflow-auto">
			{status === "pending" ? (
				<LoadingState
					size="lg"
					className="absolute inset-0 text-inherit"
				/>
			) : null}
			{status === "error" ? (
				<div className="absolute inset-0">
					<PreviewErrorState
						message={t("previewDocxLoadFailed")}
						onRetry={() => {
							setStatus("pending")
							setRetryToken(prev => prev + 1)
						}}
					/>
				</div>
			) : null}
			<div
				ref={containerRef}
				role="document"
				aria-label={alt}
				className={status === "success" ? "select-text" : "hidden"}
				onClick={askBeforeLink}
				onAuxClick={event => {
					// A middle-click opens a link too (in a new tab, without a click event).
					if (event.button === 1) {
						askBeforeLink(event)
					}
				}}
			/>
			{linkGate.dialog}
		</div>
	)
}
