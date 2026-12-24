import { useRef, Fragment, useEffect, useLayoutEffect, useState } from "react"
import TextEditorDOM from "@/components/textEditor/dom"
import RichTextEditorDOM, { type QuillFormats, type HeaderLevel } from "@/components/textEditor/richText/dom"
import { encodeEditorInitialValue } from "@/components/textEditor/initialValueCodec"
import View from "@/components/ui/view"
import DomKeyboardHost, { DOM_HOST_WEBVIEW_PROPS } from "@/components/domKeyboardHost"
import { useNativeDomEvents, type DOMRef } from "@/hooks/useDomEvents/useNativeDomEvents"
import { AppState, Platform } from "react-native"
import { useNavigation } from "expo-router"
import { useUniwind } from "uniwind"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import useRichtextStore from "@/stores/useRichtext.store"
import MarkdownPreviewButton from "@/components/textEditor/markdownPreviewButton"
import { useTextEditorMarkdownPreviewActive } from "@/components/textEditor/markdownPreviewPreference"
import useTextEditorStore from "@/stores/useTextEditor.store"
import logger from "@/lib/logger"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"
import useChunkedWriteTarget from "@/hooks/useChunkedWriteTarget"
import { MAX_TEXT_BYTES } from "@/components/textEditor/constants"
import type { RangeReader } from "@/lib/rangeTransfer"
import type { Unencodable } from "@filen/shared/textEncoding"
import i18n from "@/lib/i18n"
import type { File } from "expo-file-system"

export type TextEditorType = "richtext" | "text" | "markdown" | "code"

/** Outcome of loading a document in chunked mode. */
export type TextEditorDocumentStatus = "ready" | "notText" | "failed"

/**
 * How long to wait for the editor to answer a save request before giving up.
 *
 * Finite because the promise is awaited behind a touch-blocking modal: a WebView renderer killed
 * mid-serialisation never answers, and without this the app is unusable until it is force-quit.
 */
const SAVE_TIMEOUT_MS = 120000

export type TextEditorEvents =
	| {
			type: "quillFormats"
			data: QuillFormats
	  }
	| {
			type: "quillToggleBold"
	  }
	| {
			type: "quillToggleItalic"
	  }
	| {
			type: "quillToggleUnderline"
	  }
	| {
			type: "quillToggleHeader"
			data: HeaderLevel
	  }
	| {
			type: "quillRemoveLink"
	  }
	| {
			type: "quillAddLink"
			data: string
	  }
	| {
			type: "quillRemoveHeader"
	  }
	| {
			type: "quillToggleCodeBlock"
	  }
	| {
			type: "quillToggleBlockquote"
	  }
	| {
			type: "quillToggleList"
			data: "ordered" | "bullet" | "checklist"
	  }
	| {
			type: "quillRemoveList"
	  }
	| {
			type: "ready"
	  }
	| {
			// Native → DOM: report the final document if it differs from the last value change
			// events delivered (see #67 — some WebView/keyboard combos never fire change events
			// for composed text). commitComposition additionally blurs the editor first so the
			// keyboard finalizes an in-flight composing region into the document — used when
			// the surface is going away anyway (screen pop / app background); the soft variant
			// (false) is safe while the user may keep typing (iOS inactive: notification shade,
			// app switcher — where a swipe-kill would never reach "background").
			type: "flushContent"
			data: {
				commitComposition: boolean
			}
	  }
	| {
			type: "externalLinkClicked"
			data: string
	  }
	| {
			// DOM → native: the scroller crossed the "content is under the header" threshold.
			//
			// A CROSSING, not a stream. The only consumer is the drive preview's header scrim, which
			// needs a boolean, and this bridge already carries the document — see the note on
			// contentEdited about what per-event traffic costs here. The DOM side dedupes, so this
			// arrives once per state change rather than once per scroll event.
			type: "scrolled"
			data: {
				scrolled: boolean
			}
	  }
	// ── Chunked-document mode (drive file preview) ────────────────────────────
	// The document is pulled and pushed through bounded RPCs rather than carried in props and
	// messages, so these carry no content — only which document-sized thing happened.
	| {
			// DOM → native: the document now differs from what was loaded. Fired once.
			type: "contentEdited"
	  }
	| {
			// DOM → native: the document arrived and is in the editor, read-only when a save could not write
			// it back as it was read.
			type: "documentLoaded"
			data: {
				editable: boolean
			}
	  }
	| {
			// DOM → native: the document will not be shown.
			type: "documentUnavailable"
			data: {
				reason: "notText" | "loadFailed"
			}
	  }
	| {
			// Native → DOM: stream the current document back through the write RPC.
			type: "writeDocument"
			data: {
				requestId: string
			}
	  }
	| {
			type: "documentWritten"
			data: {
				requestId: string
			}
	  }
	| {
			type: "documentWriteFailed"
			data: {
				requestId: string
				// Set when the file's encoding has no byte for a character typed into it.
				unencodable?: Unencodable
			}
	  }

export type Colors = {
	text: {
		foreground: string
		muted: string
		primary: string
	}
	background: {
		primary: string
		// A neutral surface — the app's `bg-background-secondary`, not `bg-secondary`, which is the
		// indigo accent. The rich-text code block reads this.
		secondary: string
		// The indigo accent. Used where the editor needs a visible mark against the background rather
		// than a surface to sit on (the blockquote rule).
		accent: string
	}
}

export type Font = {
	weight?: number
	size?: number
	lineHeight?: number
	family?: string
}

export const backgroundColors = {
	normal: {
		light: Platform.select({
			ios: "#FFFFFF",
			default: "#FAFAFA"
		}),
		dark: Platform.select({
			ios: "#2A2A30",
			default: "#2E3236"
		})
	},
	markdown: {
		light: Platform.select({
			default: "#ffffff"
		}),
		dark: Platform.select({
			default: "#0d1118"
		})
	}
}

export const TextEditor = ({
	initialValue,
	onValueChange,
	placeholder,
	type,
	readOnly: hostReadOnly,
	id,
	fileName,
	readRange,
	fileSize,
	saveHandleRef,
	onDocumentEditedChange,
	onDocumentStatus,
	onReadyChange,
	onRendererDied,
	onScrolledChange,
	paddingTop,
	paddingBottom
}: {
	initialValue?: string
	onValueChange?: (value: string) => void
	placeholder?: string
	type: TextEditorType
	readOnly?: boolean
	id?: string
	// A name carrying the previewed file's type extension, threaded to TextEditorDOM so it can pick the
	// CodeMirror language by extension (loadLanguage). Without it every code file defaults to "file.tsx" (TSX).
	fileName?: string
	/**
	 * Chunked-document mode, for previewing a file on disk rather than editing a note.
	 *
	 * Supplying `readRange` switches the editor over completely: the content is pulled through the
	 * reader instead of `initialValue`, changes are reported as a single `onDocumentEditedChange`
	 * signal instead of handing the whole document to `onValueChange` on every keystroke, and
	 * `saveHandleRef` streams it back out. Notes keep the plain-string path — their content comes
	 * from a query, not a file, and their sync genuinely needs every change.
	 *
	 * Deliberately flat rather than one grouped object: a grouped literal would change identity on
	 * every render of the host and re-run the effect that arms the save, discarding the temp file
	 * mid-save.
	 */
	readRange?: RangeReader
	fileSize?: number
	/**
	 * Filled with a function that streams the document into a temp file, or null when read-only. Rejects,
	 * with a message for the user, when the file's encoding cannot hold a character of the document.
	 */
	saveHandleRef?: { current: (() => Promise<File | null>) | null }
	onDocumentEditedChange?: (edited: boolean) => void
	onDocumentStatus?: (status: TextEditorDocumentStatus) => void
	/** Whether this editor's page has loaded: false from its mount until then. */
	onReadyChange?: (ready: boolean) => void
	/**
	 * The WebView's renderer is gone, and with it every edit not yet reported. It is not revived in place:
	 * a reload would restart from the document of this mount. The host remounts this component, whole, on
	 * its newest content (the DOM ref stays bound to the dead instance). `written` tells that the document
	 * was saved since the mount, so the file behind `readRange` may be older than what was on screen.
	 */
	onRendererDied?: (info: { written: boolean }) => void
	/** Fires when the document crosses the scrolled threshold, once per change — see the `scrolled` event. */
	onScrolledChange?: (scrolled: boolean) => void
	paddingTop?: number
	paddingBottom?: number
}) => {
	const ref = useRef<DOMRef>(null)
	const textForeground = useResolveClassNames("text-foreground")
	const textPrimary = useResolveClassNames("text-primary")
	const textMuted = useResolveClassNames("text-muted")
	const bgBackground = useResolveClassNames("bg-background")
	// The indigo accent. Kept for the blockquote mark only — see Colors.background.accent.
	const bgAccent = useResolveClassNames("bg-secondary")
	const bgSecondary = useResolveClassNames("bg-background-secondary")
	const text = useResolveClassNames("font-normal text-sm")
	const { theme } = useUniwind()
	const [textEditorMarkdownPreviewActive] = useTextEditorMarkdownPreviewActive()
	// Both halves of the source are required together, so one condition decides the mode everywhere.
	// A reader without a size would otherwise suppress `initialValue` while the DOM side stayed on the
	// plain-string path, and the editor would come up empty.
	const chunked = readRange !== undefined && fileSize !== undefined
	// Not sent at all in chunked mode: the point is that the document does not ride in a prop.
	const encodedInitialValue = useState(() => (chunked ? "" : encodeEditorInitialValue(initialValue ?? "")))[0]
	const writeTarget = useChunkedWriteTarget({
		maxBytes: MAX_TEXT_BYTES,
		fileName: "textSave.txt"
	})
	const writeSettlersRef = useRef<{ resolve: (file: File | null) => void; reject: (error: Error) => void } | null>(null)
	const writeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	// The request the in-flight save is waiting on. A stalled write that resumes after the watchdog
	// gave up must not finalize the target a later save armed — text has no magic bytes, so
	// `finish()` cannot reject the truncated result on its way to replacing the user's file.
	const pendingWriteIdRef = useRef<string | null>(null)
	const writtenRef = useRef<boolean>(false)
	const rendererDeadRef = useRef<boolean>(false)
	// The document turned out not to be writable back as it was read. Only known once it has loaded.
	const [documentReadOnly, setDocumentReadOnly] = useState<boolean>(false)
	// This editor's own: another can be mounted at the same time, stacked on this one or below it.
	const [ready, setReady] = useState<boolean>(false)
	const onReadyChangeRef = useRef(onReadyChange)
	const readOnly = hostReadOnly || documentReadOnly

	const markdownPreviewActive = !id ? false : (textEditorMarkdownPreviewActive[id] ?? false)

	const openExternalLink = useOpenExternalLink("textEditor")

	const { onDomMessage, postMessage } = useNativeDomEvents<TextEditorEvents>({
		ref,
		onMessage: message => {
			switch (message.type) {
				case "quillFormats": {
					useRichtextStore.getState().setFormats(message.data)

					break
				}

				case "ready": {
					setReady(true)
					onReadyChangeRef.current?.(true)

					break
				}

				case "externalLinkClicked": {
					// Vetted on THIS side of the bridge before opening. The WebView is the untrusted end
					// of it — note and markdown content can come from another user — so the scheme check
					// that ran there is only as trustworthy as the page that ran it. useOpenExternalLink
					// re-classifies and applies the same policy as every other untrusted link surface.
					openExternalLink(message.data).catch(err => {
						logger.error("textEditor", "failed to open an external link", { error: err })
					})

					break
				}

				case "contentEdited": {
					onDocumentEditedChange?.(true)

					break
				}

				case "scrolled": {
					onScrolledChange?.(message.data.scrolled)

					break
				}

				case "documentLoaded": {
					setDocumentReadOnly(!message.data.editable)
					onDocumentStatus?.("ready")

					break
				}

				case "documentUnavailable": {
					onDocumentStatus?.(message.data.reason === "notText" ? "notText" : "failed")

					break
				}

				case "documentWritten": {
					// Ignore an answer for a save that is no longer the one in flight.
					if (message.data.requestId !== pendingWriteIdRef.current) {
						break
					}

					writtenRef.current = true

					settleWrite(writeTarget.finish())

					break
				}

				case "documentWriteFailed": {
					if (message.data.requestId !== pendingWriteIdRef.current) {
						break
					}

					writeTarget.discard()

					if (message.data.unencodable) {
						const { char, line } = message.data.unencodable

						settleWrite(new Error(i18n.t("text_file_character_not_supported", { char, line })))

						break
					}

					logger.error("textEditor", "the editor could not serialise the document")

					settleWrite(null)

					break
				}
			}
		}
	})

	useEffect(() => {
		// A host that remounts its editor still has the last one's.
		onReadyChangeRef.current?.(false)

		// Clear stale format state from any previous richtext editor instance
		// (the Zustand store is global so it survives mount/unmount). The new
		// editor's first selection-change event will repopulate with its own
		// current formats. Belt-and-suspenders cleanup on unmount so a stacked
		// editor behind this one can't read this editor's last format state.
		useRichtextStore.getState().setFormats({})

		return () => {
			useRichtextStore.getState().setFormats({})
		}
	}, [])

	// Expose a STABLE dispatch wrapper to the route's header so it can render
	// the rich-text toolbar inside the navigation bar. Cleared on unmount to
	// prevent stale-closure invocations.
	const postMessageRef = useRef(postMessage)

	useEffect(() => {
		postMessageRef.current = postMessage
	}, [postMessage])

	// Settles the in-flight save exactly once, whoever gets there first. The promise is awaited behind
	// a full-screen modal that blocks every touch and eats the Android back button, so a save that never
	// settles — a renderer killed mid-serialisation answers nothing — is an app the user must force-quit.
	const settleWrite = (result: File | Error | null) => {
		pendingWriteIdRef.current = null

		if (writeTimeoutRef.current !== null) {
			clearTimeout(writeTimeoutRef.current)

			writeTimeoutRef.current = null
		}

		const settlers = writeSettlersRef.current

		writeSettlersRef.current = null

		if (result instanceof Error) {
			settlers?.reject(result)
		} else {
			settlers?.resolve(result)
		}
	}

	// Serialising happens inside the WebView, so the host asks for it through a message and settles the
	// promise when the editor reports back. Mirrors the PDF viewer's save.
	useEffect(() => {
		if (!saveHandleRef) {
			return
		}

		saveHandleRef.current = readOnly
			? null
			: () =>
					new Promise<File | null>((resolve, reject) => {
						// A save already in flight owns the write target; a second would re-arm it underneath
						// the first and strand this promise. A dead renderer never answers one.
						if (rendererDeadRef.current || writeSettlersRef.current) {
							resolve(null)

							return
						}

						const requestId = `${Date.now()}`

						writeTarget.begin()

						writeSettlersRef.current = { resolve, reject }
						pendingWriteIdRef.current = requestId

						writeTimeoutRef.current = setTimeout(() => {
							logger.error("textEditor", "the editor did not answer the save request in time")

							writeTarget.discard()
							settleWrite(null)
						}, SAVE_TIMEOUT_MS)

						postMessageRef.current({
							type: "writeDocument",
							data: {
								requestId
							}
						})
					})

		return () => {
			saveHandleRef.current = null

			writeTarget.discard()
			settleWrite(null)
		}
	}, [readOnly, saveHandleRef, writeTarget])

	const navigation = useNavigation()

	// Belt for lost incremental change events (#67): ask the DOM side to commit any
	// in-flight IME composition and report the final document if it diverged from what
	// change events already delivered. Fired when the app backgrounds, and when a pop of this
	// screen is blocked (the drive preview's unsaved-changes prompt), so a Save there includes
	// the composed text. A pop that goes through gets none: React unmounts the screen at
	// dispatch, so the DOM side's reply could never land. Healthy devices emit nothing extra:
	// the DOM side only reports when its document differs from the last reported value.
	useEffect(() => {
		if (readOnly) {
			return
		}

		const unsubscribe = navigation.addListener("removePrevented", () => {
			postMessageRef.current({
				type: "flushContent",
				data: {
					commitComposition: true
				}
			})
		})

		const appStateSubscription = AppState.addEventListener("change", state => {
			if (state === "background" || state === "inactive") {
				postMessageRef.current({
					type: "flushContent",
					data: {
						// Blur (keyboard dismissal) is only acceptable when the app is actually
						// going away — on iOS "inactive" also fires for the notification shade /
						// control center, where the user keeps typing right after.
						commitComposition: state === "background"
					}
				})
			}
		})

		return () => {
			unsubscribe()
			appStateSubscription.remove()
		}
	}, [navigation, readOnly])

	useEffect(() => {
		if (type !== "richtext" || readOnly) {
			return
		}

		const stableDispatch = (event: TextEditorEvents) => {
			postMessageRef.current(event)
		}

		useTextEditorStore.getState().setDispatch(stableDispatch)

		return () => {
			useTextEditorStore.getState().setDispatch(null)
		}
	}, [type, readOnly])

	// Replaces Expo's default, which reloads the page: it would come back with this mount's document, and
	// the next keystroke or save would write that over everything newer. A save in flight is settled now,
	// as nothing is left to answer it.
	const rendererDied = () => {
		logger.warn("textEditor", "the webview renderer terminated")

		rendererDeadRef.current = true

		writeTarget.discard()
		settleWrite(null)

		onRendererDied?.({
			written: writtenRef.current
		})
	}

	// Both are fresh closures per render; forwarding them directly would change the DOM element and
	// re-send every prop, including the encoded seed, over the bridge.
	const onValueChangeRef = useRef(onValueChange)
	const rendererDiedRef = useRef<(() => void) | null>(null)

	useLayoutEffect(() => {
		onReadyChangeRef.current = onReadyChange
		onValueChangeRef.current = onValueChange
		rendererDiedRef.current = rendererDied
	})

	const forwardValueChange = useState(() => (value: string) => {
		onValueChangeRef.current?.(value)
	})[0]

	const forwardRendererDied = useState(() => () => {
		rendererDiedRef.current?.()
	})[0]

	const sharedProps = {
		ref,
		dom: {
			...DOM_HOST_WEBVIEW_PROPS,
			onContentProcessDidTerminate: forwardRendererDied,
			onRenderProcessGone: forwardRendererDied,
			onMessage: onDomMessage
		},
		onValueChange: onValueChange ? forwardValueChange : undefined,
		initialValue: encodedInitialValue,
		placeholder,
		readOnly,
		font: {
			family: text.fontFamily as string,
			size: text.fontSize as number,
			weight: text.fontWeight as number
		},
		colors: {
			text: {
				foreground: textForeground.color as string,
				primary: textPrimary.color as string,
				muted: textMuted.color as string
			},
			background: {
				primary: bgBackground.backgroundColor as string,
				secondary: bgSecondary.backgroundColor as string,
				accent: bgAccent.backgroundColor as string
			}
		},
		paddingTop,
		paddingBottom
	}

	return (
		<Fragment>
			<DomKeyboardHost>
				{type === "richtext" ? (
					<RichTextEditorDOM {...sharedProps} />
				) : (
					<View
						className="flex-1"
						style={{
							backgroundColor:
								type === "text"
									? bgBackground.backgroundColor
									: backgroundColors[type === "markdown" && markdownPreviewActive ? "markdown" : "normal"][
											theme === "dark" ? "dark" : "light"
										]
						}}
					>
						<TextEditorDOM
							{...sharedProps}
							type={type}
							darkMode={theme === "dark"}
							platform={Platform.OS}
							fileName={fileName}
							markdownPreviewActive={markdownPreviewActive}
							// Top-level, never grouped: expo/dom only treats a top-level prop as a callable
							// action, so a nested function would be JSON-serialized away to undefined.
							readRange={chunked ? readRange : undefined}
							fileSize={chunked ? fileSize : undefined}
							writeChunk={chunked ? writeTarget.writeChunk : undefined}
						/>
					</View>
				)}
			</DomKeyboardHost>
			{type === "markdown" && (
				<MarkdownPreviewButton
					id={id ?? "textEditor"}
					ready={ready}
				/>
			)}
		</Fragment>
	)
}

export default TextEditor
