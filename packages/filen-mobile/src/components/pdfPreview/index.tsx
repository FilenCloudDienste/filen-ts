import { useEffect, useRef, useState } from "react"
import { ActivityIndicator } from "react-native"
import { useTranslation } from "react-i18next"
import { run } from "@filen/shared"
import Dom from "@/components/pdfPreview/dom"
import DomKeyboardHost, { DOM_HOST_BOOT_TIMEOUT_MS, DOM_HOST_WEBVIEW_PROPS } from "@/components/domKeyboardHost"
import Text from "@/components/ui/text"
import { PressableScale } from "@/components/ui/pressables"
import View from "@/components/ui/view"
import { PreviewStatusMessage } from "@/components/drivePreview/previewStatus"
import { parsePdfViewerEvent, type PdfPasswordResponse, type PdfSaveRequest } from "@/components/pdfPreview/protocol"
import { parseExternalLinkMessage } from "@/lib/domExternalLink"
import useChunkedWriteTarget from "@/hooks/useChunkedWriteTarget"
import { MAX_PDF_BYTES } from "@/components/pdfPreview/constants"
import { PDF_MAGIC } from "@/lib/rangeTransfer"
import type { File } from "expo-file-system"
import { forwardDomConsoleLog } from "@/hooks/useDomEvents/forwardDomLog"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"
import prompts from "@/lib/prompts"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import type { WebViewMessageEvent } from "react-native-webview"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"

type Phase = "loading" | "ready" | "unsupported" | "error" | "passwordCancelled"

/**
 * How long to wait for the viewer to answer a save request before giving up on it.
 *
 * Distinct from the boot budget, which is cleared once the viewer says `ready` and so can
 * never cover a save. Serialising a large document is slow, hence generous — but finite, because
 * the promise is awaited behind a modal that blocks every touch, so a renderer killed mid-save
 * would otherwise leave the app unusable until it is force-quit.
 */
const SAVE_TIMEOUT_MS = 120000

/**
 * Native half of the PDF viewer.
 *
 * Owns the message boundary: every payload the WebView sends is re-parsed and re-validated here
 * before anything acts on it, and the only thing that ever reaches the OS is a URL that has been
 * classified a second time on this side and then passed through the app-wide link funnel.
 *
 * Renderer death is handled explicitly rather than left to the default, which silently reloads —
 * a reload restarts the document from nothing and, if whatever killed the renderer is deterministic,
 * loops. One retry, then a refusal the user can act on.
 */
const PdfPreview = ({
	readRange,
	fileSize,
	readOnly,
	onEditedChange,
	saveHandleRef,
	paddingTop,
	paddingBottom
}: {
	readRange: (offset: number, length: number) => Promise<string>
	fileSize: number
	readOnly: boolean
	onEditedChange: (edited: boolean) => void
	/** Filled with a function that serialises the document to a temp file, or null when not editable. */
	saveHandleRef: { current: (() => Promise<File | null>) | null }
	paddingTop?: number
	paddingBottom?: number
}) => {
	const { t } = useTranslation()
	const openExternalLink = useOpenExternalLink("pdfPreview")
	const [phase, setPhase] = useState<Phase>("loading")
	const [passwordResponse, setPasswordResponse] = useState<PdfPasswordResponse | null>(null)
	const [booted, setBooted] = useState<boolean>(false)
	const [saveRequest, setSaveRequest] = useState<PdfSaveRequest | null>(null)
	const saveTarget = useChunkedWriteTarget({
		maxBytes: MAX_PDF_BYTES,
		magic: PDF_MAGIC,
		fileName: "pdfSave.pdf"
	})
	const saveResolverRef = useRef<((file: File | null) => void) | null>(null)
	// The requestId the in-flight save is waiting on, so a stale or forged answer for a save that is
	// no longer running cannot resolve the current one with the wrong file.
	const pendingSaveIdRef = useRef<string | null>(null)
	const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const promptingRef = useRef<boolean>(false)
	const lastRequestIdRef = useRef<string | null>(null)
	const lastPasswordIncorrectRef = useRef<boolean>(false)
	const rendererDeadRef = useRef<boolean>(false)
	const bgBackground = useResolveClassNames("bg-background")
	const textForeground = useResolveClassNames("text-foreground")

	// The viewer posts `ready` once its bundle has evaluated and its capability checks have passed. If
	// that never arrives, nothing else will either — no document, no error — so the overlay would stay
	// up forever.
	//
	// The budget covers BOOT ONLY, and is cancelled the moment the viewer says `ready`. It deliberately
	// does not cover opening or painting the document: a large file can legitimately take longer than
	// this, and a password prompt can sit open for as long as the user needs. Timing those here turned a
	// slow document — or a user typing carefully — into a hard error. Once the viewer is alive, failures
	// arrive as events, so there is nothing left for a timer to catch.
	useEffect(() => {
		if (booted || phase !== "loading") {
			return
		}

		const timeout = setTimeout(() => {
			logger.error("pdfPreview", "the viewer did not report ready in time")

			setPhase("error")
		}, DOM_HOST_BOOT_TIMEOUT_MS)

		return () => {
			clearTimeout(timeout)
		}
	}, [booted, phase])

	const promptForPassword = async (requestId: string, incorrect: boolean) => {
		if (promptingRef.current) {
			return
		}

		promptingRef.current = true

		const result = await run(async () => {
			return await prompts.input({
				title: t("password_required"),
				message: incorrect ? t("incorrect_pdf_password") : t("enter_the_password"),
				cancelText: t("cancel"),
				okText: t("ok"),
				inputType: "secure-text"
			})
		})

		promptingRef.current = false

		if (!result.success) {
			logger.error("pdfPreview", "password prompt failed", {
				error: result.error
			})

			alerts.error(result.error)

			// Recoverable: the prompt failed, not the document. Leaving the retry affordance up beats a
			// dead-end error for something a second tap may well survive.
			setPhase("passwordCancelled")

			return
		}

		if (result.data.cancelled || result.data.value.length === 0) {
			// Not an error: the user declined to answer. The old viewer offered a way back in and this
			// keeps that, because otherwise the only recovery from a mistyped tap is closing the preview.
			setPhase("passwordCancelled")

			return
		}

		setPasswordResponse({
			requestId,
			password: result.data.value
		})
	}

	// Settles the in-flight save exactly once, whoever gets there first — the viewer's answer, the
	// watchdog, or teardown. Everything else routes through here so the promise cannot be orphaned:
	// it is awaited inside a full-screen modal that blocks every touch and eats the Android back
	// button, so a save that never settles is an app the user has to force-quit.
	const settleSave = (file: File | null) => {
		if (saveTimeoutRef.current !== null) {
			clearTimeout(saveTimeoutRef.current)

			saveTimeoutRef.current = null
		}

		pendingSaveIdRef.current = null

		const resolve = saveResolverRef.current

		saveResolverRef.current = null

		resolve?.(file)
	}

	// A dead renderer is definitive: it will never answer a save. Settling here rather than waiting
	// out the watchdog is the difference between a moment's error and two minutes behind a modal that
	// blocks every touch.
	//
	// The same goes for a save started later, so the death is recorded and never reset: nothing revives
	// the renderer in place, a reopened document gets a new instance. The edits lived only in the dead
	// page, so they are reported gone rather than offered for a save that cannot succeed.
	const rendererDied = () => {
		rendererDeadRef.current = true

		saveTarget.discard()
		settleSave(null)
		onEditedChange(false)

		setPhase("error")
	}

	// Serialising happens inside the WebView, so the host asks for it through a prop and settles the
	// promise when the viewer reports back. Mirrors the password round trip.
	useEffect(() => {
		saveHandleRef.current = readOnly
			? null
			: () =>
					new Promise<File | null>(resolve => {
						// A save already in flight owns the write target; starting a second one would
						// re-arm it under the first and strand this promise. A dead renderer never answers one.
						if (rendererDeadRef.current || saveResolverRef.current) {
							resolve(null)

							return
						}

						const requestId = `${Date.now()}`

						saveTarget.begin()

						saveResolverRef.current = resolve
						pendingSaveIdRef.current = requestId

						// The viewer answering is the ONLY thing that settles this, and a renderer killed
						// mid-serialisation never answers. Give up rather than hang behind the modal.
						saveTimeoutRef.current = setTimeout(() => {
							logger.error("pdfPreview", "the viewer did not answer the save request in time")

							saveTarget.discard()
							settleSave(null)
						}, SAVE_TIMEOUT_MS)

						setSaveRequest({
							requestId
						})
					})

		return () => {
			saveHandleRef.current = null

			saveTarget.discard()
			settleSave(null)
		}
	}, [readOnly, saveHandleRef, saveTarget])

	return (
		<DomKeyboardHost className="bg-background">
			<Dom
				readRange={readRange}
				writeChunk={saveTarget.writeChunk}
				fileSize={fileSize}
				readOnly={readOnly}
				passwordResponse={passwordResponse}
				saveRequest={saveRequest}
				paddingTop={paddingTop}
				paddingBottom={paddingBottom}
				background={bgBackground.backgroundColor as string}
				dom={{
					...DOM_HOST_WEBVIEW_PROPS,
					overScrollMode: "never",
					// Overrides Expo's defaults, which reload the WebView when its renderer dies. A reload
					// restarts the document from nothing, and whatever killed the renderer — an enormous
					// page, a pathological image — is usually deterministic, so it would loop. Refuse
					// instead, with no automatic retry: the user can reopen the preview.
					onContentProcessDidTerminate: () => {
						logger.warn("pdfPreview", "the webview renderer terminated")

						rendererDied()
					},
					onRenderProcessGone: () => {
						logger.warn("pdfPreview", "the webview renderer was killed")

						rendererDied()
					},
					onMessage: (event: WebViewMessageEvent) => {
						try {
							const parsed: unknown = JSON.parse(event.nativeEvent.data)

							if (forwardDomConsoleLog(parsed)) {
								return
							}

							const externalUrl = parseExternalLinkMessage(parsed)

							if (externalUrl !== null) {
								openExternalLink(externalUrl).catch(err => {
									logger.error("pdfPreview", "failed to open a document link", {
										error: err
									})
								})

								return
							}

							const viewerEvent = parsePdfViewerEvent(parsed)

							if (viewerEvent === null) {
								return
							}

							switch (viewerEvent.event) {
								case "unsupported": {
									logger.warn("pdfPreview", "the webview cannot run the viewer", {
										reason: viewerEvent.reason
									})

									setPhase("unsupported")

									break
								}

								case "edited": {
									onEditedChange(true)

									break
								}

								case "saved": {
									// Ignore an answer for a save that is no longer the one in flight.
									if (viewerEvent.requestId !== pendingSaveIdRef.current) {
										break
									}

									setSaveRequest(null)

									settleSave(saveTarget.finish())

									break
								}

								case "saveFailed": {
									if (viewerEvent.requestId !== pendingSaveIdRef.current) {
										break
									}

									logger.error("pdfPreview", "the viewer could not serialise the document")

									setSaveRequest(null)
									saveTarget.discard()

									settleSave(null)

									break
								}

								case "firstPagePainted": {
									// Consumed — the password must not linger in props any longer than the
									// load that needed it.
									setPasswordResponse(null)
									setPhase("ready")

									break
								}

								case "ready": {
									// Boot handshake: the WebView is alive. Retires the boot watchdog — the document
									// may still fail, but a failure now arrives as an event rather than as silence.
									setBooted(true)

									break
								}

								case "passwordRequired": {
									setPasswordResponse(null)

									lastRequestIdRef.current = viewerEvent.requestId
									lastPasswordIncorrectRef.current = viewerEvent.reason === "incorrect"

									promptForPassword(viewerEvent.requestId, viewerEvent.reason === "incorrect").catch(err => {
										logger.error("pdfPreview", "password flow failed", {
											error: err
										})

										alerts.error(err)
									})

									break
								}

								case "error": {
									logger.error("pdfPreview", "the viewer reported a failure", {
										kind: viewerEvent.kind
									})

									// The load this password was for is over. Left in state it would be re-serialised
									// into the WebView on every later render, for a document that will never open.
									setPasswordResponse(null)

									// Only take over the screen if nothing has painted. Once pages are visible, a
									// later failure — a range read past the cumulative budget, one page that would
									// not decode — must not replace a document the user is reading with a
									// full-screen error.
									setPhase(current => (current === "ready" ? current : "error"))

									break
								}
							}
						} catch {
							// ignore malformed messages
						}
					}
				}}
			/>
			{phase !== "ready" && (
				<View className="absolute inset-0 items-center justify-center bg-background px-8">
					{phase === "loading" ? (
						<ActivityIndicator
							size="small"
							color={textForeground.color}
						/>
					) : phase === "passwordCancelled" ? (
						<PressableScale
							onPress={() => {
								const requestId = lastRequestIdRef.current

								if (requestId === null) {
									return
								}

								setPhase("loading")

								promptForPassword(requestId, lastPasswordIncorrectRef.current).catch(err => {
									logger.error("pdfPreview", "password retry failed", {
										error: err
									})
								})
							}}
							hitSlop={10}
						>
							<Text className="text-sm leading-5 text-primary">{t("enter_pdf_password")}</Text>
						</PressableScale>
					) : (
						<PreviewStatusMessage
							icon="warning-outline"
							text={phase === "unsupported" ? t("pdf_preview_unsupported") : t("unable_to_load_pdf")}
						/>
					)}
				</View>
			)}
		</DomKeyboardHost>
	)
}

export default PdfPreview
