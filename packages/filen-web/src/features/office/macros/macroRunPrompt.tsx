import { useState } from "react"
import { XIcon } from "lucide-react"
import { Trans, useTranslation } from "react-i18next"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { MacroQualifiedName, MacroText } from "@/features/office/macros/macroBanner"
import { macroOutputTail, macroRefusalSummary, macroRunOutcomeText } from "@/features/office/macros/macroUi.logic"
import { keepFocus } from "@/features/office/lib/officeControls"
import { toastObstructionRef } from "@/lib/toastClearance"

// The post-run prompt: a run that changed the document ends with the
// outcome, what the macro was refused, and [Keep changes] (closes the run's undo step and saves; autosave resumes) or
// [Undo run]. It is non-modal: the document stays editable but is not saved automatically until it is answered. A run
// that changed nothing ends with a toast; useMacroDocument builds that toast from the same parts (MacroRunOutcome and
// macroRefusalSummary). What the macro printed (Debug.Print) is known only once the run ended: the prompt offers it, and
// a run without a prompt leaves it in a panel of its own (MacroOutputPanel), which holds nothing up.

// The outcome, with the error's description and place when there is one. Shared by the prompt and useMacroDocument's toast.
export function MacroRunOutcome({ result }: { result: Pick<MacroRunResult, "outcome" | "error" | "termination"> }) {
	const { t } = useTranslation("preview")
	const error = result.outcome === "error" ? result.error : undefined

	return (
		<p data-slot="macro-run-outcome">
			{macroRunOutcomeText(t, result)}
			{error !== undefined && (
				<>
					{" "}
					<MacroText
						text={error.description}
						field="status"
					/>
					{error.module !== "" && (
						<>
							{" "}
							<Trans
								t={t}
								i18nKey={error.line > 0 ? "previewOfficeMacroErrorInLine" : "previewOfficeMacroErrorIn"}
								values={{ line: error.line }}
								components={{
									name: (
										<MacroQualifiedName
											parts={error.procedure === "" ? [error.module] : [error.module, error.procedure]}
										/>
									)
								}}
							/>
						</>
					)}
				</>
			)}
		</p>
	)
}

// Printed lines shown at once: the last ones (the output itself is capped at MACRO_RUN_LIMITS.debugPrintBytes).
export const MACRO_OUTPUT_VISIBLE_LINES = 500

export type MacroPrinted = Pick<MacroRunResult, "output" | "outputTruncated">

// What the macro printed, behind a button.
function MacroOutput({ printed }: { printed: MacroPrinted }) {
	const { t } = useTranslation("preview")
	const [shown, setShown] = useState(false)

	return (
		<div className="flex flex-col gap-2">
			<Button
				variant="ghost"
				size="sm"
				className="self-start"
				aria-expanded={shown}
				onMouseDown={keepFocus}
				onClick={() => {
					setShown(!shown)
				}}
			>
				{t(shown ? "previewOfficeMacroHideOutput" : "previewOfficeMacroShowOutput")}
			</Button>
			{shown && <OutputDrawer printed={printed} />}
		</div>
	)
}

function OutputDrawer({ printed }: { printed: MacroPrinted }) {
	const { t } = useTranslation("preview")
	const { lines, more } = macroOutputTail(printed.output, MACRO_OUTPUT_VISIBLE_LINES)

	return (
		<div
			data-slot="macro-output"
			className="max-h-[min(12rem,30dvh)] overflow-y-auto rounded-md bg-muted p-2 font-mono text-xs"
		>
			{more && <p className="text-muted-foreground">{t("previewOfficeMacroEarlierLines")}</p>}
			{lines.map((line, index) => (
				<p
					// Lines are positional; the output is final.
					key={index}
					className="break-words whitespace-pre-wrap"
				>
					<MacroText
						text={line}
						field="dialogBody"
					/>
				</p>
			))}
			{printed.outputTruncated && <p className="text-muted-foreground">{t("previewOfficeMacroOutputCut")}</p>}
		</div>
	)
}

export interface MacroOutputPanelProps {
	printed: MacroPrinted
	// `escaped`: Escape closed it. `losesFocus`: focus was in the panel, or in nothing beside it, and goes with it.
	onClose: (closed: { readonly escaped: boolean; readonly losesFocus: boolean }) => void
	// No press in the panel takes focus from the document, not even one that would select its text (a slide show, whose
	// keys are the stage's).
	keepsFocus?: boolean
	className?: string
}

// The output of a run that left no prompt, until it is closed. The run's toast comes with it, in the same corner: it is
// lifted above the panel.
export function MacroOutputPanel({ printed, onClose, keepsFocus, className }: MacroOutputPanelProps) {
	const { t } = useTranslation("preview")
	const { t: tCommon } = useTranslation("common")

	return (
		<section
			ref={toastObstructionRef}
			role="region"
			aria-label={t("previewOfficeMacroOutputLabel")}
			onMouseDown={keepsFocus === true ? keepFocus : undefined}
			onKeyDown={event => {
				if (event.key !== "Escape") {
					return
				}

				// Taken: the document under the panel and the preview around it stay as they are.
				event.preventDefault()
				event.stopPropagation()
				onClose({ escaped: true, losesFocus: true })
			}}
			className={cn("flex flex-col gap-1 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-lg", className)}
		>
			<div className="flex items-center justify-between gap-3">
				<p className="pl-2.5 font-medium">{t("previewOfficeMacroOutputLabel")}</p>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={tCommon("close")}
					onMouseDown={keepFocus}
					onClick={event => {
						const panel = event.currentTarget.closest("section")
						const focused = document.activeElement

						// A press on the panel's text leaves focus on what surrounds the panel: the page or a dialog.
						onClose({
							escaped: false,
							losesFocus: focused === null || focused.contains(panel) || panel?.contains(focused) === true
						})
					}}
				>
					<XIcon />
				</Button>
			</div>
			<MacroOutput printed={printed} />
		</section>
	)
}

export interface MacroRunPromptProps {
	result: Pick<MacroRunResult, "outcome" | "error" | "termination" | "refusals"> & MacroPrinted
	onKeep: () => void
	onUndo: () => void
	// [Keep changes] is saving or [Undo run] is undoing.
	pending?: boolean
	className?: string
}

export function MacroRunPrompt({ result, onKeep, onUndo, pending, className }: MacroRunPromptProps) {
	const { t } = useTranslation("preview")
	const isPending = pending === true
	const blocked = macroRefusalSummary(t, result.refusals)

	return (
		<section
			role="region"
			aria-label={t("previewOfficeMacroFinishedLabel")}
			className={cn("flex flex-col gap-3 rounded-lg border bg-popover p-4 text-sm text-popover-foreground shadow-lg", className)}
		>
			<div
				aria-live="polite"
				className="flex flex-col gap-3"
			>
				<MacroRunOutcome result={result} />
				{blocked !== null && (
					<p
						data-slot="macro-run-blocked"
						className="text-muted-foreground"
					>
						{blocked}
					</p>
				)}
				<p className="text-muted-foreground">{t("previewOfficeMacroNotSavedUntilChosen")}</p>
			</div>
			{result.output !== "" && <MacroOutput printed={result} />}
			<div className="flex justify-end gap-2">
				<Button
					variant="outline"
					disabled={isPending}
					onClick={onUndo}
				>
					{t("previewOfficeMacroUndoRun")}
				</Button>
				<Button
					disabled={isPending}
					onClick={onKeep}
				>
					{isPending && <Spinner data-icon="inline-start" />}
					{t("previewOfficeMacroKeepChanges")}
				</Button>
			</div>
		</section>
	)
}
