"use dom"

import "@uiw/react-md-editor/markdown-editor.css"
import "@uiw/react-markdown-preview/markdown.css"

import { type DOMProps, useDOMImperativeHandle } from "expo/dom"
import { useEffect, useRef, useState } from "react"
import type { Platform } from "react-native"
import CodeMirror, { EditorView, type ReactCodeMirrorRef } from "@uiw/react-codemirror"
import { xcodeLight, xcodeDark } from "@uiw/codemirror-theme-xcode"
import { materialDark, materialLight } from "@uiw/codemirror-theme-material"
import type { TextEditorType, Font, Colors, TextEditorEvents } from "@/components/textEditor"
import { createTextTheme, parseExtension, loadLanguage } from "@/components/textEditor/codeMirror"
import type { DOMRef } from "@/hooks/useDomEvents/useNativeDomEvents"
import useDomDomEvents from "@/hooks/useDomEvents/useDomDomEvents"
import useEffectOnce from "@/hooks/useEffectOnce"
import { installDomConsoleProxy } from "@/hooks/useDomEvents/domConsoleProxy"
import { installDomViewportReset, onViewportChange } from "@/lib/domViewport"
import { FLUSH_COMPOSITION_COMMIT_MS } from "@/components/textEditor/domTiming"
import {
	createLayoutThemeSpec,
	CODE_MIRROR_DIMENSIONS,
	CODE_MIRROR_HEIGHT,
	CODE_MIRROR_WIDTH
} from "@/components/textEditor/codeMirrorLayout"
import { proseContentAttributes } from "@/components/textEditor/inputAttributes"
import { decodeEditorInitialValue } from "@/components/textEditor/initialValueCodec"
import { classifyUntrustedLinkHref } from "@/lib/untrustedLinks"
import { isScrolled } from "@/components/textEditor/scrollReporting"
import { readAllText, writeAllBytes, type ChunkWriter, type RangeReader } from "@/lib/rangeTransfer"
import { isProbablyBinaryText } from "@/lib/previewType"
import MDEditor from "@uiw/react-md-editor"
import rehypeSanitize from "rehype-sanitize"
import { visit } from "unist-util-visit"
import type { Plugin } from "unified"
import type { Root, Element } from "hast"

// Forward this WebView's console.* to the RN diagnostic logger (see domConsoleProxy).
installDomConsoleProxy()

// Reset the DOM shell's unstyled body so a viewport-sized editor does not overflow it (#102).
installDomViewportReset()

const rehypeExternalLinks: Plugin<[], Root> = () => {
	return tree => {
		visit(tree, "element", (node: Element) => {
			try {
				if (node.tagName === "a" && node.properties?.["href"]) {
					const classification = classifyUntrustedLinkHref(String(node.properties["href"]))

					if (classification.action === "external") {
						node.properties["data-external-url"] = classification.url
						node.properties["href"] = "#"
					}
				}
			} catch (e) {
				console.error(e)
			}
		})
	}
}

/**
 * Keeps the caret visible when the selection moves (#102).
 *
 * Chromium scrolls the focused editable's caret into view whenever the IME is (re)shown — which a tap
 * on an already-focused editor does — and it reads the selection as it was BEFORE that tap is
 * processed. So tapping a row while the keyboard is already open scrolls to wherever the caret used
 * to be: place the cursor at the bottom of a long document, scroll to the top, tap a line there, and
 * the view snaps back to the bottom while the cursor correctly lands where it was tapped.
 *
 * Re-asserting one frame later is enough, because by then the selection has landed. `scrollIntoView`
 * defaults to the "nearest" strategy, so on every engine and every path that already got it right
 * this scrolls nothing at all — including a plain drag-select, where each intermediate selection is
 * already on screen.
 */
const keepCaretVisible = (() => {
	let frame: number | null = null

	return EditorView.updateListener.of(update => {
		if (!update.selectionSet || !update.view.hasFocus || frame !== null) {
			return
		}

		const view = update.view

		frame = requestAnimationFrame(() => {
			frame = null

			// The markdown-preview toggle unmounts the editor, so a scheduled frame can outlive it.
			if (!view.dom.isConnected || !view.hasFocus) {
				return
			}

			// Re-read rather than capture: if the selection moved again within the frame, the newest
			// position is the one the user is looking for.
			view.dispatch({
				effects: EditorView.scrollIntoView(view.state.selection.main.head)
			})
		})
	})
})()

// The next two are hoisted out of the component because the React Compiler skips a component whose
// try/catch contains a conditional, optional chain or logical expression, which here would rebuild the
// CodeMirror extensions and reconfigure the editor on every keystroke.
function liveDocument(ref: ReactCodeMirrorRef | null, fallback: string): string {
	return ref?.view?.state.doc.toString() ?? fallback
}

function errorName(e: unknown): string {
	return e instanceof Error ? e.name : "unknown"
}

const TextEditorDOM = ({
	ref,
	initialValue,
	onValueChange,
	placeholder,
	darkMode,
	platform,
	readOnly,
	fileName,
	type,
	font,
	colors,
	markdownPreviewActive,
	readRange,
	fileSize,
	writeChunk,
	paddingTop,
	paddingBottom
}: {
	ref: React.Ref<DOMRef>
	dom?: DOMProps
	initialValue?: string
	onValueChange?: (value: string) => void
	placeholder?: string
	darkMode: boolean
	platform: Platform["OS"]
	readOnly?: boolean
	fileName?: string
	type: TextEditorType
	font?: Font
	colors?: Colors
	markdownPreviewActive?: boolean
	// Chunked-document mode, used for previewing a file on disk. These three MUST stay top-level
	// props: expo/dom only recognises a function as a callable action when it is a top-level prop, so
	// grouping them into an object would silently JSON-serialize them away to undefined.
	readRange?: RangeReader
	fileSize?: number
	writeChunk?: ChunkWriter
	paddingTop?: number
	paddingBottom?: number
}) => {
	const [value, setValue] = useState<string>(() => decodeEditorInitialValue(initialValue ?? ""))
	const codeMirrorRef = useRef<ReactCodeMirrorRef>(null)
	// The CodeMirror view, held in STATE rather than read off the ref, so the scroll effect below
	// re-runs once the editor exists. Its scroller (.cm-scroller) is created with the view, not with
	// this component.
	const [editorView, setEditorView] = useState<EditorView | null>(null)
	// Markdown preview mode renders a different scroller entirely (see the early return below) and
	// does not mount CodeMirror at all, so it needs its own handle.
	const previewScrollRef = useRef<HTMLDivElement>(null)
	const scrolledReportedRef = useRef<boolean>(false)
	// Chunked mode reports only that the document changed, never the document itself — see onChange.
	const chunked = readRange !== undefined && fileSize !== undefined
	const editedReportedRef = useRef<boolean>(false)
	// The write request whose serialisation may keep running. A stalled run that resumes after the
	// host gave up on it must not stream into the target a LATER save has since armed.
	const activeWriteIdRef = useRef<string | null>(null)

	// Latest-props refs for the flush handler: the imperative message handler is captured once
	// per WebView mount ([] deps on useDOMImperativeHandle), so it must read everything through
	// refs to stay current.
	const onValueChangeRef = useRef(onValueChange)
	const readOnlyRef = useRef(readOnly)
	const writeChunkRef = useRef(writeChunk)

	useEffect(() => {
		onValueChangeRef.current = onValueChange
		readOnlyRef.current = readOnly
		writeChunkRef.current = writeChunk
	})

	// The last document value delivered to native — by a change event or a flush. The flush
	// path only emits when the live document DIFFERS from this, so on devices where change
	// events work (everywhere but the devices #67 is about) flushes are pure no-ops.
	const lastReportedValueRef = useRef(decodeEditorInitialValue(initialValue ?? ""))

	// Chunked mode reports "contentEdited" once per mount, not per change.
	const markEdited = (post: (message: TextEditorEvents) => void) => {
		if (editedReportedRef.current) {
			return
		}

		editedReportedRef.current = true

		post({
			type: "contentEdited"
		})
	}

	// Do NOT gate propagation on a physical keydown. `@uiw/react-codemirror`
	// already filters out programmatic/initial `setValue` changes (it only fires
	// onChange for real document mutations), so the old `didTypeRef` keydown gate was
	// redundant and silently dropped paste / voice-dictation / autocomplete inserts
	// (which emit no keydown). `setValue` keeps the controlled value in sync.
	const onChange = (value: string) => {
		setValue(value)

		// Tracked in EVERY mode, before the chunked branch returns. This is the fallback `writeDocument`
		// serialises from when CodeMirror is not mounted — which is exactly the state the rendered
		// markdown preview puts the editor in. Left un-updated in chunked mode, a save taken from the
		// preview wrote the document as it was at load and reported success, silently discarding the
		// edits still visible on screen.
		lastReportedValueRef.current = value

		// Chunked mode reports that the document changed, never WHAT it changed to. The document
		// crosses this bridge as a JSON string inside a postMessage, so sending it on every keystroke
		// makes typing cost the file size per character. The host pulls it once, when the user saves.
		if (chunked) {
			markEdited(postMessageRef.current)

			return
		}

		onValueChange?.(value)
	}

	// #67: some WebView/keyboard combos (seen on hardened Android WebViews) never deliver
	// change events for IME-composed text — the document (or the composing region) diverges
	// from what native has seen, and navigating away loses it. On request: optionally blur
	// (forcing the keyboard to finalize the composing region into the document through the
	// normal event path), then report the document iff it differs from the last reported
	// value. setValue keeps the controlled prop aligned so the update can't be reverted.
	// `post` is threaded in rather than read from postMessageRef because this runs from the native
	// message handler, and that handler is an argument to useDomDomEvents — the ref is written after
	// that call, which the compiler rejects. useDomDomEvents hands the handler its own postMessage for
	// exactly this, and it is stateless, so any render's copy stays correct.
	const flushPendingContent = (commitComposition: boolean, post: (message: TextEditorEvents) => void) => {
		if (readOnlyRef.current) {
			return
		}

		const view = codeMirrorRef.current?.view

		if (!view) {
			return
		}

		if (commitComposition) {
			view.contentDOM.blur()
		}

		setTimeout(() => {
			const doc = codeMirrorRef.current?.view?.state.doc.toString()

			if (doc === undefined || doc === lastReportedValueRef.current) {
				return
			}

			lastReportedValueRef.current = doc

			setValue(doc)

			// In chunked mode the document is never reported, only the fact that it changed — but a
			// divergence found HERE is the one case where a change event never fired, so without this
			// an IME-composed edit would leave the save button hidden and the navigate-away guard
			// silent, and the edit would be lost exactly on the devices #67 is about.
			if (chunked) {
				markEdited(post)

				return
			}

			onValueChangeRef.current?.(doc)
		}, FLUSH_COMPOSITION_COMMIT_MS)
	}

	/**
	 * Streams the current document back to the host. The mirror of the load below, and bounded the
	 * same way: the bytes go through the write RPC rather than riding in a message payload.
	 *
	 * Blurs first so the keyboard commits an in-flight IME composition into the document before it is
	 * read — the hazard flushPendingContent exists for (#67), at the one moment it matters most.
	 */
	const writeDocument = async (requestId: string, post: (message: TextEditorEvents) => void) => {
		const write = writeChunkRef.current

		const fail = () => {
			post({
				type: "documentWriteFailed",
				data: {
					requestId
				}
			})
		}

		if (!write) {
			fail()

			return
		}

		activeWriteIdRef.current = requestId

		const superseded = () => activeWriteIdRef.current !== requestId

		codeMirrorRef.current?.view?.contentDOM.blur()

		await new Promise(resolve => setTimeout(resolve, FLUSH_COMPOSITION_COMMIT_MS))

		try {
			const doc = liveDocument(codeMirrorRef.current, lastReportedValueRef.current)

			if (!(await writeAllBytes(new TextEncoder().encode(doc), write, { isCancelled: superseded }))) {
				return
			}

			if (superseded()) {
				return
			}

			lastReportedValueRef.current = doc

			// What was on screen is now on disk, so anything after this is a fresh change. Without the
			// reset the latch stays set, no later edit reports itself, and the save button never comes
			// back for the second edit of a session.
			editedReportedRef.current = false

			post({
				type: "documentWritten",
				data: {
					requestId
				}
			})
		} catch (e) {
			console.warn(`[textEditor] failed to serialise the document: ${errorName(e)}`)

			fail()
		}
	}

	// Markdown notes carry no fileName; they need the markdown grammar that drive .md files get.
	const languageFileName = fileName ?? (type === "markdown" ? "file.md" : "file.tsx")
	const isTextFile = type === "text" || parseExtension(languageFileName) === ".txt"
	// Every props delivery over the DOM bridge deserializes a new `font` object, so the layout theme is
	// keyed on its values rather than its identity.
	const fontFamily = font?.family
	const fontSize = font?.size
	const fontLineHeight = font?.lineHeight

	const theme = (() => {
		if (isTextFile) {
			return createTextTheme({
				platform,
				darkMode,
				backgroundColor: colors?.background?.primary ?? (darkMode ? "#0d1118" : "#ffffff"),
				textForegroundColor: colors?.text?.foreground ?? (darkMode ? "#c9d1d9" : "#24292e")
			})
		}

		return platform === "android" ? (darkMode ? materialDark : materialLight) : darkMode ? xcodeDark : xcodeLight
	})()

	const extensions = (() => {
		// CodeMirror sets these attributes on its contenteditable itself, so the only way to hand
		// them back to the platform is this facet — which is what upstream points at for exactly
		// this. Props on the React wrapper land on an outer div and never reach the editor.
		const prose = proseContentAttributes(type)

		const base = [
			EditorView.lineWrapping,
			keepCaretVisible,
			...(prose ? [EditorView.contentAttributes.of(prose)] : []),
			EditorView.theme(
				createLayoutThemeSpec({
					type,
					isTextFile,
					font: {
						family: fontFamily,
						size: fontSize,
						lineHeight: fontLineHeight
					},
					paddingTop,
					paddingBottom
				})
			)
		]

		const lang = loadLanguage(languageFileName)

		if (isTextFile || !lang) {
			return base
		}

		return [...base, lang]
	})()

	const { onNativeMessage, postMessage } = useDomDomEvents<TextEditorEvents>((message, post) => {
		if (message.type === "flushContent") {
			flushPendingContent(message.data.commitComposition, post)
		}

		if (message.type === "writeDocument") {
			writeDocument(message.data.requestId, post)
		}
	})
	const postMessageRef = useRef(postMessage)
	const readyEmittedRef = useRef(false)

	useEffect(() => {
		postMessageRef.current = postMessage
	})

	useDOMImperativeHandle(
		ref,
		() => ({
			postMessage: onNativeMessage
		}),
		[]
	)

	// Chunked mode: pull the document across the bridge rather than receive it as a prop. Mount-only
	// is safe here because the host renders this component only once its range source is open, and
	// keys it per document — so readRange/fileSize are present at mount and never change afterwards.
	useEffectOnce(() => {
		if (readRange === undefined || fileSize === undefined) {
			return
		}

		let cancelled = false

		const load = async () => {
			try {
				const text = await readAllText(readRange, fileSize, {
					isCancelled: () => cancelled
				})

				if (text === null) {
					return
				}

				if (cancelled) {
					return
				}

				// Binary bytes behind a text extension (e.g. macOS "._*" AppleDouble sidecars) decode to
				// NUL/replacement-character soup. Refused rather than shown: it renders as deceptively
				// empty, and saving it would corrupt the file. Checked here rather than on the host
				// because the text deliberately no longer crosses the bridge for the host to inspect.
				if (isProbablyBinaryText(text)) {
					postMessageRef.current({
						type: "documentUnavailable",
						data: {
							reason: "notText"
						}
					})

					return
				}

				lastReportedValueRef.current = text

				setValue(text)

				postMessageRef.current({
					type: "documentLoaded"
				})
			} catch (e) {
				console.warn(`[textEditor] failed to load the document: ${errorName(e)}`)

				postMessageRef.current({
					type: "documentUnavailable",
					data: {
						reason: "loadFailed"
					}
				})
			}
		}

		load()

		return () => {
			cancelled = true
		}
	})

	// Keep the caret visible across a viewport change (#102).
	//
	// The keyboard shrinks this WebView (the host's KeyboardAvoidingView) AFTER the tap that opened
	// it, so the scroll CodeMirror did at tap time was computed against the pre-keyboard viewport and
	// is stale by the time the keyboard is up — which is exactly "tap a line near the bottom and it
	// stays hidden". Nothing re-scrolls on its own, so re-assert it here. `scrollIntoView` defaults to
	// the "nearest" strategy, so a resize that does not obscure the caret dispatches a transaction
	// that scrolls nothing; the focus check keeps it off the path entirely when there is no caret to
	// chase (read-only documents, the rendered markdown preview, a screen sitting in the background).
	useEffect(() => {
		return onViewportChange(() => {
			const view = codeMirrorRef.current?.view

			if (!view || !view.hasFocus) {
				return
			}

			view.dispatch({
				effects: EditorView.scrollIntoView(view.state.selection.main.head)
			})
		})
	}, [])

	useEffect(() => {
		// Emit "ready" exactly once per WebView mount, and register the window
		// listeners once. useDomDomEvents returns a new `postMessage` identity on
		// every render (no useCallback), so a naive [postMessage] dep would re-fire
		// "ready" and re-register the listeners on every parent re-render. The click
		// listener reads the latest `postMessage` through postMessageRef instead.
		if (!readyEmittedRef.current) {
			readyEmittedRef.current = true

			postMessageRef.current({
				type: "ready"
			})
		}

		const onClickListener = (e: PointerEvent) => {
			if (!(e.target instanceof HTMLElement)) {
				return
			}

			const link = e.target.closest("a[data-external-url]")

			if (!link) {
				return
			}

			const url = link.getAttribute("data-external-url")?.trim()

			if (!url) {
				return
			}

			postMessageRef.current({
				type: "externalLinkClicked",
				data: url
			})
		}

		window.addEventListener("click", onClickListener)

		return () => {
			window.removeEventListener("click", onClickListener)
		}
	}, [])

	// Report whether the document is scrolled, for the drive preview's header scrim.
	//
	// Which element scrolls depends on the mode: CodeMirror's own .cm-scroller in the editor, and the
	// overflow container of the markdown preview, which replaces the editor outright rather than
	// wrapping it. Both are resolved here so the report does not go dead the moment the preview button
	// is pressed.
	//
	// Only CROSSINGS are posted. A scroll listener fires per frame while a finger is down, and this
	// bridge already carries the document — see the note on the chunked onChange path.
	useEffect(() => {
		const scroller = markdownPreviewActive && type === "markdown" ? previewScrollRef.current : (editorView?.scrollDOM ?? null)

		const report = (scrolled: boolean) => {
			if (scrolledReportedRef.current === scrolled) {
				return
			}

			scrolledReportedRef.current = scrolled

			postMessageRef.current({
				type: "scrolled",
				data: {
					scrolled
				}
			})
		}

		if (!scroller) {
			report(false)

			return
		}

		const onScroll = () => report(isScrolled(scroller.scrollTop))

		// The two modes keep INDEPENDENT scroll positions, so a flag set in one must not carry into the
		// other: switching to a preview that sits at the top has to clear it, and switching back to an
		// editor that was left scrolled has to re-assert it. Reporting the new scroller's actual state
		// on attach covers both, and is a no-op on first mount (nothing has been reported yet).
		onScroll()

		scroller.addEventListener("scroll", onScroll, {
			passive: true
		})

		return () => {
			scroller.removeEventListener("scroll", onScroll)
		}
	}, [editorView, markdownPreviewActive, type])

	if (markdownPreviewActive && type === "markdown") {
		return (
			<div
				ref={previewScrollRef}
				style={{
					overflowX: "hidden",
					overflowY: "auto",
					width: CODE_MIRROR_WIDTH,
					height: CODE_MIRROR_HEIGHT,
					touchAction: "pan-y"
				}}
			>
				<MDEditor.Markdown
					source={value}
					data-color-mode={darkMode ? "dark" : "light"}
					rehypePlugins={[rehypeSanitize, rehypeExternalLinks]}
					style={{
						fontSize: font?.size ?? 14,
						fontFamily: font?.family ?? "inherit",
						lineHeight: font?.lineHeight ? font.lineHeight : 1.5,
						paddingLeft: 16,
						paddingRight: 16,
						border: "none",
						borderRadius: 0,
						...(paddingTop
							? {
									paddingTop
								}
							: {
									paddingTop: 16
								}),
						...(paddingBottom
							? {
									paddingBottom
								}
							: {})
					}}
				/>
			</div>
		)
	}

	return (
		<CodeMirror
			ref={codeMirrorRef}
			onCreateEditor={setEditorView}
			value={value}
			// A definite height, never a minimum — see CODE_MIRROR_DIMENSIONS.
			{...CODE_MIRROR_DIMENSIONS}
			onChange={onChange}
			extensions={extensions}
			readOnly={readOnly}
			placeholder={placeholder}
			indentWithTab={true}
			theme={theme}
			style={{
				width: CODE_MIRROR_WIDTH,
				// The wrapper is a flex item of #root, which the viewport reset gives a definite
				// height — so it stretches, and .cm-editor's own height resolves against a real box.
				height: CODE_MIRROR_HEIGHT,
				touchAction: "pan-y"
			}}
		/>
	)
}

export default TextEditorDOM
