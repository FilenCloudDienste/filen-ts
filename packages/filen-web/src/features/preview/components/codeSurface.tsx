import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import type { EditorView } from "@codemirror/view"
import type { Extension } from "@codemirror/state"
import { isCodeLanguageId, type CodeLanguageId } from "@filen/office/core/code"
import { CodeMirrorSource } from "@/features/preview/components/codeMirrorSource"
import { CodeCommandBar, type MarkdownBar } from "@/features/preview/components/codeCommandBar"
import { RemoteCompare } from "@/features/preview/components/remoteCompare"
import { onCommandBarF6, onRibbonEscape } from "@/features/office/components/ribbon/ribbonFocus"
import { CodeChrome, detectIndent, type CodeIndent } from "@/features/preview/lib/codeChrome"
import { setCodeViewSettings, useCodeViewSettings } from "@/features/preview/lib/codeViewSettings"
import { codeViewKey, codeViewSettingsChange } from "@/features/preview/lib/codeViewKeys.logic"
import { isRecordingCombo, useBindings } from "@/lib/keymap/registry"
import { isImeKeydown } from "@filen/shared/keymap"
import { affordableGrammar } from "@/features/preview/lib/markdownNesting"
import { usePreviewDownload } from "@/features/preview/lib/accessMode"
import { encodingShortName, type TextBuffer, type TextFile } from "@/features/preview/lib/textFile"
import type { TextEncodingControls } from "@/features/preview/hooks/usePreviewTextFile"
import type { Unencodable } from "@filen/shared/textEncoding"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { keyForEditor } from "@/lib/keymap/dialogGuard"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import { IN_EDITORS, useAction } from "@/lib/keymap/useAction"
import { InputDialog } from "@/components/dialogs/inputDialog"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"

// A text file in the editor under its command bar (codeCommandBar.tsx): the text and code viewers', and the markdown
// viewer's source. The editor's switchable parts, find and status live in one CodeChrome for the editor's life.

export interface CodeSurfaceProps {
	file: TextFile
	tag: string
	alt: string
	editable: boolean
	locked: boolean
	onDirtyChange?: ((dirty: boolean) => void) | undefined
	contentRef?: RefObject<TextBuffer | null> | undefined
	autoFocus?: boolean | undefined
	// The markdown source's view switch and formatting.
	markdown?: MarkdownBar | undefined
	// The status bar's encoding menu (Reopen with, Convert to UTF-8).
	encoding?: TextEncodingControls | undefined
	// The editor's view as it is created and gone (null): its selection's reader (CodeMirrorSource's own prop).
	onView?: ((view: EditorView | null) => void) | undefined
	// The markdown editor's live preview, or null (or omitted) for its source (CodeMirrorSource's own prop).
	livePreview?: Extension | null | undefined
}

// "12" or "12:5" (line, column), within the file.
function parseLine(value: string, lines: number): { line: number; column: number } | null {
	const match = /^\s*(\d+)\s*(?::\s*(\d+)\s*)?$/.exec(value)
	const line = match === null ? Number.NaN : Number(match[1])

	if (match === null || !Number.isInteger(line) || line < 1 || line > lines) {
		return null
	}

	return { line, column: match[2] === undefined ? 1 : Number(match[2]) }
}

export function CodeSurface({
	file,
	tag,
	alt,
	editable,
	locked,
	onDirtyChange,
	contentRef,
	autoFocus,
	markdown,
	encoding,
	onView,
	livePreview
}: CodeSurfaceProps) {
	const { t } = useTranslation(["preview", "common"])
	const settings = useCodeViewSettings()
	const [language, setLanguage] = useState<CodeLanguageId | "">(() => {
		const grammar = affordableGrammar(tag, file.text)

		return isCodeLanguageId(grammar) ? grammar : ""
	})
	const [indent, setIndent] = useState<CodeIndent>(() => detectIndent(file.text))
	const [chrome] = useState(() => new CodeChrome({ settings, language, indent }))
	const [dirty, setDirty] = useState(false)
	const [goToLine, setGoToLine] = useState(false)
	// The file's lines as the go to line dialog opened, kept while it closes. Not read from `chrome` in render: compiled,
	// that read is kept from the first render, before there is an editor.
	const [goToLineTotal, setGoToLineTotal] = useState(1)
	// The edits being compared with the file as opened, while View changes is open.
	const [changes, setChanges] = useState<string | null>(null)
	// A save refused: the file's encoding cannot hold this character.
	const [unencodable, setUnencodable] = useState<Unencodable | null>(null)
	// Converting a file some bytes of which could not be read waits for the user to accept what is lost.
	const [confirmLossy, setConfirmLossy] = useState(false)
	const convert = encoding?.convert ?? null
	// Convert to UTF-8, from the menu or the refusal: at once, or behind the loss warning when the read was lossy.
	const requestConvert =
		convert === null
			? null
			: () => {
					if (file.lossy) {
						setConfirmLossy(true)
					} else {
						convert()
					}
				}
	const menuEncoding = encoding === undefined ? null : { ...encoding, convert: requestConvert }
	const download = usePreviewDownload()
	const rootRef = useRef<HTMLDivElement | null>(null)

	// Find and replace with focus on the bar or beside the editor; in the editor its own keymap answered
	// already. Replace opens the find bar alone where the file is read-only, as the editor's own key does.
	const onFindKey = (keyboardEvent: KeyboardEvent, replace: boolean): void => {
		const root = rootRef.current

		if (root === null || keyboardEvent.defaultPrevented || !keyForEditor(root, keyboardEvent.target)) {
			return
		}

		keyboardEvent.preventDefault()
		chrome.find.open(replace && editable)
	}

	useAction(
		"editor.find",
		keyboardEvent => {
			onFindKey(keyboardEvent, false)
		},
		IN_EDITORS,
		[chrome]
	)
	useAction(
		"editor.replace",
		keyboardEvent => {
			onFindKey(keyboardEvent, true)
		},
		IN_EDITORS,
		[chrome, editable]
	)

	// The next and previous match and go to line, likewise; the find field steps on its own (DocxFindField).
	const onEditorCommandKey = (keyboardEvent: KeyboardEvent, run: () => void): void => {
		const root = rootRef.current

		if (root === null || keyboardEvent.defaultPrevented || !keyForEditor(root, keyboardEvent.target)) {
			return
		}

		keyboardEvent.preventDefault()
		run()
	}

	useAction(
		"editor.findNext",
		keyboardEvent => {
			onEditorCommandKey(keyboardEvent, () => {
				chrome.findStep(1)
			})
		},
		IN_EDITORS,
		[chrome]
	)
	useAction(
		"editor.findPrevious",
		keyboardEvent => {
			onEditorCommandKey(keyboardEvent, () => {
				chrome.findStep(-1)
			})
		},
		IN_EDITORS,
		[chrome]
	)
	useAction(
		"editor.goToLine",
		keyboardEvent => {
			onEditorCommandKey(keyboardEvent, () => {
				chrome.requestGoToLine()
			})
		},
		IN_EDITORS,
		[chrome]
	)

	useEffect(() => {
		return () => {
			chrome.dispose()
		}
	}, [chrome])

	useEffect(() => {
		return chrome.onGoToLine(() => {
			setGoToLineTotal(chrome.lineCount())
			setGoToLine(true)
		})
	}, [chrome])

	// Passed on from here, not from a wrapper around the editor's callback: a new wrapper would make the editor report
	// its dirty bit again, over a save that has just reset it.
	useEffect(() => {
		onDirtyChange?.(dirty)
	}, [dirty, onDirtyChange])

	useEffect(() => {
		chrome.setEditable(editable)
	}, [chrome, editable])

	useEffect(() => {
		chrome.setWrap(settings.wrap)
	}, [chrome, settings.wrap])

	useEffect(() => {
		chrome.setLineNumbers(settings.lineNumbers)
	}, [chrome, settings.lineNumbers])

	useEffect(() => {
		chrome.remeasure()
	}, [chrome, settings.fontSize])

	const focusEditor = (): void => {
		chrome.focus()
	}

	const bindings = useBindings()

	// The view keys (wrap, line numbers, font size, View changes) for a key pressed in the viewer's layer, the editor
	// included (CodeMirror leaves them be), but never in a text field, which keeps its own.
	const onCodeViewKey = (event: KeyboardEvent, root: HTMLElement): boolean => {
		if (
			event.defaultPrevented ||
			isImeKeydown(event) ||
			isRecordingCombo() ||
			(event.target instanceof Element && event.target.matches("input, textarea")) ||
			!keyForEditor(root, event.target)
		) {
			return false
		}

		const action = codeViewKey(event, bindings)

		if (action === undefined) {
			return false
		}

		event.preventDefault()

		const change = codeViewSettingsChange(action, settings)

		if (change !== null) {
			// Held, the size keys step on; a toggle flips once.
			if (!event.repeat || action.startsWith("editor.fontSize")) {
				setCodeViewSettings(change)
			}
		} else if (!event.repeat && editable && dirty) {
			setChanges(chrome.text())
		}

		return true
	}

	// F6 and the view keys pressed elsewhere in the viewer's layer (focus left on the preview overlay itself after a
	// click, as Safari and macOS Firefox do).
	useEditorLayerKeys(rootRef, (event, root) => {
		if (!onCodeViewKey(event, root)) {
			onCommandBarF6(event, root, focusEditor)
		}
	})

	return (
		<div
			ref={rootRef}
			className="flex size-full flex-col"
			onKeyDownCapture={event => {
				onRibbonEscape(event, event.currentTarget, focusEditor, "capture")
			}}
			onKeyDown={event => {
				if (onCodeViewKey(event.nativeEvent, event.currentTarget)) {
					return
				}

				if (!onRibbonEscape(event, event.currentTarget, focusEditor, "bubble"))
					onCommandBarF6(event, event.currentTarget, focusEditor)
			}}
		>
			<CodeCommandBar
				chrome={chrome}
				editable={editable}
				locked={locked}
				dirty={dirty}
				markdown={markdown ?? null}
				language={language}
				onLanguage={next => {
					setLanguage(next)
					chrome.setLanguage(next)
				}}
				indent={indent}
				onIndent={next => {
					setIndent(next)
					chrome.setIndent(next)
				}}
				settings={settings}
				format={file}
				encoding={menuEncoding}
				onGoToLine={() => {
					chrome.requestGoToLine()
				}}
				onViewChanges={() => {
					setChanges(chrome.text())
				}}
				onDownload={download}
			/>
			{/* The font size is CSS only: the editor inherits it, nothing is reconfigured. */}
			<div
				className="min-h-0 flex-1"
				style={{ fontSize: `${String(settings.fontSize)}px` }}
			>
				<CodeMirrorSource
					text={file.text}
					tag={tag}
					alt={alt}
					editable={editable}
					locked={locked}
					autoFocus={autoFocus ?? false}
					chrome={chrome}
					format={file}
					changed={encoding?.converted ?? false}
					onUnencodable={setUnencodable}
					onDirtyChange={setDirty}
					livePreview={livePreview ?? null}
					// exactOptionalPropertyTypes: an unset optional prop must omit the key entirely.
					{...(contentRef !== undefined ? { contentRef } : {})}
					{...(onView !== undefined ? { onView } : {})}
				/>
			</div>
			<InputDialog
				open={goToLine}
				pending={false}
				title={t("previewCommandBarGoToLine")}
				body={t("previewCommandBarGoToLineLabel", { total: goToLineTotal })}
				label={t("previewCommandBarGoToLine")}
				inputMode="numeric"
				submitLabel={t("previewCommandBarGoToLineSubmit")}
				validate={value => parseLine(value, chrome.lineCount()) !== null}
				onOpenChange={setGoToLine}
				onSubmit={value => {
					const target = parseLine(value, chrome.lineCount())

					setGoToLine(false)

					if (target !== null) {
						chrome.goToLine(target.line, target.column)
					}
				}}
			/>
			<ConfirmDialog
				open={unencodable !== null}
				pending={false}
				title={t("previewTextUnencodableTitle")}
				body={
					unencodable === null
						? ""
						: t("previewTextUnencodableBody", {
								encoding: encodingShortName(file.encoding),
								char: unencodable.char,
								line: unencodable.line,
								column: unencodable.column
							})
				}
				confirmLabel={t("previewTextConvertToUtf8")}
				cancelLabel={t("common:cancel")}
				onOpenChange={open => {
					if (!open) {
						setUnencodable(null)
					}
				}}
				onConfirm={() => {
					setUnencodable(null)
					requestConvert?.()
				}}
			/>
			<ConfirmDialog
				open={confirmLossy}
				pending={false}
				title={t("previewTextConvertLossyTitle")}
				body={t("previewTextConvertLossyBody", { encoding: encodingShortName(file.encoding) })}
				confirmLabel={t("previewTextConvertToUtf8")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={setConfirmLossy}
				onConfirm={() => {
					setConfirmLossy(false)
					convert?.()
				}}
			/>
			<Dialog
				open={changes !== null}
				onOpenChange={open => {
					if (!open) {
						setChanges(null)
					}
				}}
			>
				<DialogContent
					data-preview-surface
					className="h-[min(85vh,52rem)] grid-rows-[auto_minmax(0,1fr)] sm:max-w-6xl"
				>
					<DialogHeader>
						<DialogTitle>{t("previewCommandBarViewChanges")}</DialogTitle>
					</DialogHeader>
					{changes === null ? null : (
						<RemoteCompare
							theirs={{ status: "ready", text: file.text }}
							mine={changes}
							tag={language}
							labels={{
								theirs: t("previewCommandBarChangesOpened"),
								mine: t("previewCommandBarChangesEdited"),
								unified: t("previewCommandBarChangesLegend")
							}}
						/>
					)}
				</DialogContent>
			</Dialog>
		</div>
	)
}
