import { useEffect, useRef, type ReactNode, type SubmitEvent } from "react"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { ignoreHeldEnter } from "@/components/dialogs/heldEnter.logic"

interface FormDialogProps {
	open: boolean
	pending: boolean
	title: string
	// Omitted when the form's own first label asks the question.
	description?: string | undefined
	submitLabel: string
	cancelLabel: string
	// The caller's whole submit gate (validity AND online); the button is also held disabled while pending.
	canSubmit: boolean
	// Native tooltip on the disabled submit, e.g. the offline reason.
	submitTitle?: string | undefined
	wide?: boolean
	onOpenChange: (open: boolean) => void
	// Closed, its transition done.
	onClosed?: () => void
	onSubmit: (e: SubmitEvent) => void
	children: ReactNode
}

// A multi-field form in a dialog (settings' email, password and personal information). Same contract as
// the other dialogs here: labels arrive resolved, the caller owns the async lifecycle and closes on
// success, and dismissal is blocked while `pending` (dismissal.logic.ts). Only the submit carries an
// offline gate: filling a form in is harmless.
function FormDialog({
	open,
	pending,
	title,
	description,
	submitLabel,
	cancelLabel,
	canSubmit,
	submitTitle,
	wide,
	onOpenChange,
	onClosed,
	onSubmit,
	children
}: FormDialogProps) {
	const handleOpenChange = pendingGuardedOpenChange(pending, onOpenChange)
	const submittedFromRef = useRef<Element | null>(null)

	// While `pending`, the submit button and usually the fields are disabled, which drops the focus to the page. When a
	// refused submit enables them again, it goes back to the control that had it, unless it was moved meanwhile.
	useEffect(() => {
		if (pending) {
			return
		}

		const submittedFrom = submittedFromRef.current
		submittedFromRef.current = null

		if (open && submittedFrom instanceof HTMLElement && document.activeElement === document.body) {
			submittedFrom.focus()
		}
	}, [open, pending])

	function handleSubmit(e: SubmitEvent): void {
		// Closed, the form stays until the exit animation ends.
		if (!open) {
			e.preventDefault()
			return
		}

		submittedFromRef.current = document.activeElement
		onSubmit(e)
	}

	return (
		<Dialog
			open={open}
			onOpenChange={handleOpenChange}
			onOpenChangeComplete={next => {
				if (!next) {
					onClosed?.()
				}
			}}
		>
			<DialogContent
				closeButtonDisabled={pending}
				className={wide === true ? "sm:max-w-lg" : undefined}
			>
				<form
					onSubmit={handleSubmit}
					onKeyDown={ignoreHeldEnter}
					className="flex flex-col gap-6"
				>
					<DialogHeader>
						<DialogTitle>{title}</DialogTitle>
						{description === undefined ? null : <DialogDescription>{description}</DialogDescription>}
					</DialogHeader>
					{children}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={pending}
							onClick={() => {
								onOpenChange(false)
							}}
						>
							{cancelLabel}
						</Button>
						<Button
							type="submit"
							disabled={!canSubmit || pending}
							title={submitTitle}
						>
							{pending && <Spinner data-icon="inline-start" />}
							{submitLabel}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}

export { FormDialog }
