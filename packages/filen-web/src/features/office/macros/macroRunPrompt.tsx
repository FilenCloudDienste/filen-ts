import { Trans, useTranslation } from "react-i18next"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { MacroQualifiedName, MacroText } from "@/features/office/macros/macroBanner"
import { macroRefusalSummary, macroRunOutcomeText } from "@/features/office/macros/macroUi.logic"

// The post-run prompt: a run that changed the document ends with the
// outcome, what the macro was refused, and [Keep changes] (closes the run's undo step and saves; autosave resumes) or
// [Undo run]. It is non-modal: the document stays editable but is not saved automatically until it is answered. A run
// that changed nothing ends with a toast only; useMacroDocument builds that toast from the same parts (MacroRunOutcome and
// macroRefusalSummary).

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

export interface MacroRunPromptProps {
	result: Pick<MacroRunResult, "outcome" | "error" | "termination" | "refusals">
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
			aria-live="polite"
			className={cn("flex flex-col gap-3 rounded-lg border bg-popover p-4 text-sm text-popover-foreground shadow-lg", className)}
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
