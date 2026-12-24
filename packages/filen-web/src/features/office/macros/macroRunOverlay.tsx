import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react"
import { Trans, useTranslation } from "react-i18next"
import { CircleAlertIcon, CircleHelpIcon, CircleXIcon, InfoIcon, MessageSquareWarningIcon, TriangleAlertIcon } from "lucide-react"
import type { MacroCallOf, MacroCallResult } from "@filen/office/core/macros/bridge/protocol"
import { sanitizeDisplay } from "@filen/office/core/macros/display"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { MacroQualifiedName, MacroText } from "@/features/office/macros/macroBanner"
import type { MacroRunController } from "@/features/office/macros/runController"
import {
	MACRO_DIALOG_CAPTION,
	MSGBOX_BUTTON_LABELS,
	macroOutputTail,
	msgBoxButtons,
	msgBoxEscapeResult
} from "@/features/office/macros/macroUi.logic"

// The "Macro running" overlay. It covers the document while a
// macro runs, so no edit of the user's interleaves with the run's: pointer input stops at the overlay, its siblings
// (the document area) are made inert, focus is moved into it, taken back when lost and given back to the document at the
// run's end (never taken from a dialog outside the document), and no key pressed in it reaches a
// bubble-phase shortcut of the document or the app. A capture-phase listener registered earlier on window or document
// (the ribbon's KeyTips) fires before the overlay and cannot be pre-empted from here: the host makes the
// ribbon and every other capture-phase shortcut layer inert or disabled for the length of a run. It holds:
//
// - "Running Module.Proc…" with [Stop], visible for the whole run;
// - the macro's Application.StatusBar text, labelled "From the macro:", never in app chrome;
// - the Debug.Print output drawer;
// - the macro's MsgBox and InputBox dialogs. They are document-modal (inside the overlay, not over the app), visibly
//   distinct ("Macro in <file>", a fixed anti-phishing caption), plain text only, and each has [Stop macro]. InputBox
//   has no password mode.
//
// Every string from the macro is sanitized (display.ts) and rendered in a <bdi>. The host positions the overlay: it
// fills its nearest positioned ancestor, the document area.

function MsgBoxIcon({ buttons }: { buttons: number }) {
	const className = "size-5 shrink-0"

	switch (buttons & 0x70) {
		case 0x10:
			return (
				<CircleXIcon
					aria-hidden
					className={cn(className, "text-destructive")}
				/>
			)
		case 0x20:
			return (
				<CircleHelpIcon
					aria-hidden
					className={className}
				/>
			)
		case 0x30:
			return (
				<TriangleAlertIcon
					aria-hidden
					className={className}
				/>
			)
		case 0x40:
			return (
				<InfoIcon
					aria-hidden
					className={className}
				/>
			)
		default:
			return null
	}
}

export type MacroDialogRequest = MacroCallOf<"dialog.msgbox"> | MacroCallOf<"dialog.inputbox">

export type MacroDialogAnswer = MacroCallResult<"dialog.msgbox"> | MacroCallResult<"dialog.inputbox">

interface MacroDialogProps {
	request: MacroDialogRequest
	fileName: string
	onAnswer: (answer: MacroDialogAnswer) => void
	onStop: () => void
}

function MacroDialog({ request, fileName, onAnswer, onStop }: MacroDialogProps) {
	const { t } = useTranslation("preview")
	const [value, setValue] = useState(() =>
		request.op === "dialog.inputbox" && request.default !== undefined ? sanitizeDisplay(request.default, "dialogBody") : ""
	)
	const buttons = request.op === "dialog.msgbox" ? msgBoxButtons(request.buttons) : []
	// vbDefaultButton1-4, by bits 8-9; past the set's end the first button.
	const defaultIndex = request.op === "dialog.msgbox" ? (request.buttons & 0x300) >> 8 : 0
	const focused = defaultIndex < buttons.length ? defaultIndex : 0
	// Two open documents can each show a dialog: ids are per instance.
	const titleId = useId()
	const promptId = useId()

	return (
		<div
			role="dialog"
			aria-labelledby={titleId}
			aria-describedby={promptId}
			data-slot="macro-dialog"
			className="flex w-full max-w-md flex-col gap-4 rounded-xl border-2 border-dashed border-amber-500/70 bg-popover p-5 text-sm text-popover-foreground shadow-xl"
			onKeyDown={event => {
				if (event.key !== "Escape") {
					return
				}

				event.stopPropagation()

				if (request.op === "dialog.inputbox") {
					onAnswer({ value: undefined })

					return
				}

				const result = msgBoxEscapeResult(request.buttons)

				if (result !== undefined) {
					onAnswer({ button: result })
				}
			}}
		>
			<div className="flex flex-col gap-1">
				<p
					id={titleId}
					className="flex items-center gap-2 font-heading text-base font-medium"
				>
					<MessageSquareWarningIcon
						aria-hidden
						className="size-4 shrink-0 text-amber-600"
					/>
					<span>
						<Trans
							t={t}
							i18nKey="previewOfficeMacroMessageTitle"
							components={{
								name: (
									<MacroText
										text={fileName}
										field="fileName"
									/>
								)
							}}
						/>
					</span>
				</p>
				<p className="text-xs text-muted-foreground">{t(MACRO_DIALOG_CAPTION)}</p>
			</div>
			{request.title !== undefined && request.title !== "" && (
				<p
					data-slot="macro-dialog-title"
					className="font-medium"
				>
					<MacroText
						text={request.title}
						field="dialogTitle"
					/>
				</p>
			)}
			<div className="flex items-start gap-3">
				{request.op === "dialog.msgbox" && <MsgBoxIcon buttons={request.buttons} />}
				<p
					id={promptId}
					data-slot="macro-dialog-prompt"
					className="max-h-64 min-w-0 flex-1 overflow-y-auto break-words whitespace-pre-wrap"
				>
					<MacroText
						text={request.prompt}
						field="dialogBody"
					/>
				</p>
			</div>
			{request.op === "dialog.inputbox" ? (
				<form
					className="flex flex-col gap-3"
					onSubmit={event => {
						event.preventDefault()
						onAnswer({ value })
					}}
				>
					<Input
						// Plain text whatever the macro asks: there is no password mode.
						type="text"
						autoComplete="off"
						inputMode={request.type === 1 ? "decimal" : "text"}
						aria-label={t("previewOfficeMacroAnswer")}
						autoFocus
						value={value}
						onChange={event => {
							setValue(event.target.value)
						}}
					/>
					<div className="flex flex-wrap justify-end gap-2">
						<Button
							type="button"
							variant="ghost"
							onClick={onStop}
						>
							{t("previewOfficeMacroStopMacro")}
						</Button>
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								onAnswer({ value: undefined })
							}}
						>
							{t("previewOfficeMacroButtonCancel")}
						</Button>
						<Button type="submit">{t("previewOfficeMacroButtonOk")}</Button>
					</div>
				</form>
			) : (
				<div className="flex flex-wrap justify-end gap-2">
					<Button
						variant="ghost"
						onClick={onStop}
					>
						{t("previewOfficeMacroStopMacro")}
					</Button>
					{buttons.map((button, index) => (
						<Button
							key={button}
							variant={index === focused ? "default" : "outline"}
							autoFocus={index === focused}
							onClick={() => {
								onAnswer({ button })
							}}
						>
							{t(MSGBOX_BUTTON_LABELS[button] ?? "previewOfficeMacroButtonOk")}
						</Button>
					))}
				</div>
			)}
		</div>
	)
}

// Debug.Print output lines shown at once: the last ones (the output itself is capped at MACRO_RUN_LIMITS.debugPrintBytes).
export const MACRO_OUTPUT_VISIBLE_LINES = 500

function OutputDrawer({ output }: { output: string }) {
	const { t } = useTranslation("preview")
	const { lines: shown, more } = macroOutputTail(output, MACRO_OUTPUT_VISIBLE_LINES)

	return (
		<div
			data-slot="macro-output"
			className="max-h-48 overflow-y-auto rounded-md bg-muted p-2 font-mono text-xs"
		>
			{more && <p className="text-muted-foreground">{t("previewOfficeMacroEarlierLines")}</p>}
			{shown.map((line, index) => (
				<p
					// Lines are positional; the drawer only appends.
					key={index}
					className="break-words whitespace-pre-wrap"
				>
					<MacroText
						text={line}
						field="dialogBody"
					/>
				</p>
			))}
		</div>
	)
}

function takeFocus(root: HTMLElement, stop: HTMLButtonElement | null): void {
	const active = document.activeElement

	// A button disabled under its focus is about to lose it.
	if (root.contains(active) && active?.matches(":disabled") !== true) {
		return
	}

	if (stop !== null && !stop.disabled) {
		stop.focus()
	} else {
		root.focus()
	}
}

// Whether focus is on nothing the user works in: on the page or on a popup around `area` (what held it went away), or in
// something inert.
function focusLost(area: Element): boolean {
	const active = document.activeElement

	return active === null || active.contains(area) || active.closest("[inert]") !== null
}

export interface MacroRunOverlayProps {
	module: string
	procedure: string
	fileName: string
	// Application.StatusBar; "" when the macro set none or cleared it.
	status: string
	// Debug.Print output so far.
	output: string
	// The dialog the macro is waiting on, or null. `id` is new for every dialog call, so each starts fresh (its own
	// default text and focus) even when two in a row read the same.
	dialog: { readonly id: number; readonly request: MacroDialogRequest } | null
	onDialogAnswer: (answer: MacroDialogAnswer) => void
	onStop: () => void
	// Stop was pressed; the run is ending.
	stopping?: boolean
	// Moves focus to the document: called as the overlay goes, when focus went with it. One function for the overlay's life.
	focusDocument?: () => void
	className?: string
}

export function MacroRunOverlay({
	module,
	procedure,
	fileName,
	status,
	output,
	dialog,
	onDialogAnswer,
	onStop,
	stopping,
	focusDocument,
	className
}: MacroRunOverlayProps) {
	const { t } = useTranslation("preview")
	const [outputOpen, setOutputOpen] = useState(false)
	const isStopping = stopping === true
	const rootRef = useRef<HTMLDivElement>(null)
	const stopRef = useRef<HTMLButtonElement>(null)

	// The document area (the overlay's siblings, and any added during the run) is inert while the run lasts: it takes
	// no focus and no keyboard input. Only what this set inert is restored; focus then goes back to the document unless it is
	// somewhere else by now. Not in a layout effect: React puts focus back on the popup it was on before the commit and
	// drops focus events until the commit is over.
	useEffect(() => {
		const root = rootRef.current
		const parent = root?.parentElement

		if (root === null || parent === null || parent === undefined) {
			return
		}

		const made: Element[] = []
		const block = (element: Element): void => {
			if (element !== root && !element.hasAttribute("inert")) {
				element.setAttribute("inert", "")
				made.push(element)
			}
		}

		for (const child of parent.children) {
			block(child)
		}

		const observer = new MutationObserver(records => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (node instanceof Element) {
						block(node)
					}
				}
			}
		})

		observer.observe(parent, { childList: true })

		return () => {
			observer.disconnect()

			for (const element of made) {
				element.removeAttribute("inert")
			}

			// Gone when the whole editor closed.
			if (parent.isConnected && focusLost(parent)) {
				focusDocument?.()
			}
		}
	}, [focusDocument])

	// Focus moves into the overlay as the run starts, wherever it was (the Run list or the confirm, closing), and once more
	// in a microtask: the dialog that closed in the same commit gives focus back in one queued before it. A dialog's own
	// autofocus lands first and is kept.
	useEffect(() => {
		const take = (): void => {
			if (rootRef.current !== null) {
				takeFocus(rootRef.current, stopRef.current)
			}
		}

		take()
		queueMicrotask(take)
	}, [])

	// And again whenever what held it went away (an answered dialog, Stop disabled) or it got into the covered document;
	// never from a dialog or control outside the document.
	useEffect(() => {
		const root = rootRef.current

		if (root !== null && (focusLost(root) || root.parentElement?.contains(document.activeElement) === true)) {
			takeFocus(root, stopRef.current)
		}
	})

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		// Keys pressed in the overlay are the overlay's: none reaches a bubble-phase shortcut of the document or the app.
		// Capture-phase layers (the ribbon's KeyTips) fire first; the host disables them for the run.
		event.stopPropagation()

		if (event.key !== "Tab") {
			return
		}

		// Tab cycles within the overlay.
		const focusables = Array.from(
			event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), [tabindex='0']")
		)
		const first = focusables[0]
		const last = focusables[focusables.length - 1]

		if (first === undefined || last === undefined) {
			event.preventDefault()

			return
		}

		// -1: the overlay itself (focused while Stop is disabled) or nothing.
		const index = document.activeElement instanceof HTMLElement ? focusables.indexOf(document.activeElement) : -1
		const wrapTo = event.shiftKey
			? index <= 0
				? last
				: undefined
			: index === -1 || index === focusables.length - 1
				? first
				: undefined

		if (wrapTo !== undefined) {
			event.preventDefault()
			wrapTo.focus()
		}
	}

	return (
		<div
			ref={rootRef}
			data-slot="macro-run-overlay"
			tabIndex={-1}
			className={cn(
				"absolute inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-background/70 p-4 outline-none",
				className
			)}
			// The document under the overlay takes no input while the macro runs.
			onPointerDown={event => {
				if (event.target === event.currentTarget) {
					event.preventDefault()
				}
			}}
			onKeyDown={onKeyDown}
		>
			<section
				role="region"
				aria-label={t("previewOfficeMacroRunningLabel")}
				className="flex w-full max-w-md flex-col gap-3 rounded-lg border bg-popover p-4 text-sm text-popover-foreground shadow-lg"
			>
				<div className="flex items-center gap-3">
					<Spinner />
					<p
						className="min-w-0 flex-1"
						aria-live="polite"
					>
						<Trans
							t={t}
							i18nKey="previewOfficeMacroRunning"
							components={{
								name: (
									<MacroQualifiedName
										parts={[module, procedure]}
										className="font-medium"
									/>
								)
							}}
						/>
					</p>
					<Button
						ref={stopRef}
						variant="destructive"
						size="sm"
						disabled={isStopping}
						onClick={onStop}
					>
						{t(isStopping ? "previewOfficeMacroStopping" : "previewOfficeMacroStop")}
					</Button>
				</div>
				{status !== "" && (
					<p
						data-slot="macro-status"
						className="flex gap-1 text-muted-foreground"
					>
						<CircleAlertIcon
							aria-hidden
							className="mt-0.5 size-3.5 shrink-0"
						/>
						<span className="min-w-0">
							<Trans
								t={t}
								i18nKey="previewOfficeMacroFromMacro"
								components={{
									status: (
										<MacroText
											text={status}
											field="status"
										/>
									)
								}}
							/>
						</span>
					</p>
				)}
				{output !== "" && (
					<div className="flex flex-col gap-2">
						<Button
							variant="ghost"
							size="sm"
							className="self-start"
							aria-expanded={outputOpen}
							onClick={() => {
								setOutputOpen(!outputOpen)
							}}
						>
							{t(outputOpen ? "previewOfficeMacroHideOutput" : "previewOfficeMacroShowOutput")}
						</Button>
						{outputOpen && <OutputDrawer output={output} />}
					</div>
				)}
			</section>
			{dialog !== null && (
				<MacroDialog
					key={dialog.id}
					request={dialog.request}
					fileName={fileName}
					onAnswer={onDialogAnswer}
					onStop={onStop}
				/>
			)}
		</div>
	)
}

// The run overlay with the running macro's StatusBar line, read here only: a status update renders the overlay alone,
// never the editor hosting it.
export function MacroRunningOverlay({
	controller,
	...props
}: Omit<MacroRunOverlayProps, "status" | "focusDocument"> & {
	readonly controller: Pick<MacroRunController, "subscribeStatus" | "getStatus" | "focusDocument">
}) {
	const status = useSyncExternalStore(controller.subscribeStatus, controller.getStatus)

	return (
		<MacroRunOverlay
			{...props}
			status={status}
			focusDocument={controller.focusDocument}
		/>
	)
}
