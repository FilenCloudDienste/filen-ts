import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { MacroQualifiedName, MacroText } from "@/features/office/macros/macroBanner"
import { macroRefusalSummary, macroRunOutcomeText } from "@/features/office/macros/macroUi.logic"

// The post-run prompt: a run that changed the document ends with the
// outcome, what the macro was refused, and [Keep changes] (closes the run's undo step and saves; autosave resumes) or
// [Undo run]. It is non-modal: the document stays editable but is not saved automatically until it is answered. A run
// that changed nothing ends with a toast only; the controller builds that toast from the same text helpers.

// The outcome, with the error's description and place when there is one. Shared by the prompt and the controller's toast.
export function MacroRunOutcome({ result }: { result: Pick<MacroRunResult, "outcome" | "error" | "termination"> }) {
	const error = result.outcome === "error" ? result.error : undefined

	return (
		<p data-slot="macro-run-outcome">
			{macroRunOutcomeText(result)}
			{error !== undefined && (
				<>
					{" "}
					<MacroText
						text={error.description}
						field="status"
					/>
					{error.module !== "" && (
						<>
							{" (in "}
							<MacroQualifiedName parts={error.procedure === "" ? [error.module] : [error.module, error.procedure]} />
							{error.line > 0 ? `, line ${String(error.line)})` : ")"}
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
	const isPending = pending === true
	const blocked = macroRefusalSummary(result.refusals)

	return (
		<section
			role="region"
			aria-label="Macro finished"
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
			<p className="text-muted-foreground">The document is not saved automatically until you choose.</p>
			<div className="flex justify-end gap-2">
				<Button
					variant="outline"
					disabled={isPending}
					onClick={onUndo}
				>
					Undo run
				</Button>
				<Button
					disabled={isPending}
					onClick={onKeep}
				>
					{isPending && <Spinner data-icon="inline-start" />}
					Keep changes
				</Button>
			</div>
		</section>
	)
}
