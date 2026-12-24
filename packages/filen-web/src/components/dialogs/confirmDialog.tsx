import { useState, type ComponentProps } from "react"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle
} from "@/components/ui/alert-dialog"
import { EXPLAINED_DISABLED_CLASS } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { ignoreHeldEnter } from "@/components/dialogs/heldEnter.logic"

interface ConfirmDialogProps {
	open: boolean
	pending: boolean
	title: string
	body: string
	confirmLabel: string
	cancelLabel: string
	destructive?: boolean
	onOpenChange: (open: boolean) => void
	onConfirm: () => void
	// Where focus goes on close when the trigger may be gone by then (the confirmed action removed it).
	finalFocus?: ComponentProps<typeof AlertDialogContent>["finalFocus"]
}

// Generic confirm/cancel prompt built on the alert-dialog primitive — the shared base for every "are
// you sure" surface (sign-out, delete, etc.). Namespace-agnostic like every dialog primitive in this
// directory: every label arrives pre-resolved from the caller, so this file never imports
// `useTranslation`. `onConfirm` is fire-and-forget from this component's point of view — the same
// contract as the existing two-factor dialog's `onSubmit` — the caller owns the async lifecycle (sets
// `pending`, closes via `onOpenChange` on success, keeps the dialog open and surfaces an error on
// failure) rather than this primitive awaiting or closing on its behalf. Dismissal is BLOCKED while
// `pending`: every dismissal route (Escape here — the alert-dialog primitive already disables
// outside-press, and the cancel button is disabled) funnels through onOpenChange, and a `false`
// while the operation runs is a no-op, so the dialog stays open until it settles — rationale in
// dismissal.logic.ts. No text input here, so (unlike its siblings) there is no `<form>`: both buttons
// are plain native buttons — Enter activates whichever one is focused. While pending, Cancel is natively
// disabled and Confirm is aria-disabled, so it keeps the focus while its click and Enter key are blocked. A
// non-destructive confirm (reversible: trash, restore, archive) opens with Confirm focused, so Enter is the
// fast path. A destructive one focuses Cancel, so a blind Enter (a stray or held key, a Delete-key bulk
// action landing on a freshly-opened prompt) can never fire an irreversible action. A held Enter presses
// neither button (heldEnter.logic.ts).
function ConfirmDialog({
	open,
	pending,
	title,
	body,
	confirmLabel,
	cancelLabel,
	destructive: destructiveProp,
	onOpenChange,
	onConfirm,
	finalFocus
}: ConfirmDialogProps) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const live = { title, body, confirmLabel, destructive: destructiveProp ?? false }
	// The words last seen while open stay through the exit animation: closing usually clears the target the
	// caller builds them from.
	const [shown, setShown] = useState(live)

	if (
		open &&
		(shown.title !== live.title ||
			shown.body !== live.body ||
			shown.confirmLabel !== live.confirmLabel ||
			shown.destructive !== live.destructive)
	) {
		setShown(live)
	}

	const view = open ? live : shown
	const handleOpenChange = pendingGuardedOpenChange(pending, onOpenChange)

	return (
		<AlertDialog
			open={open}
			onOpenChange={handleOpenChange}
		>
			<AlertDialogContent
				finalFocus={finalFocus}
				onKeyDown={ignoreHeldEnter}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>{view.title}</AlertDialogTitle>
					<AlertDialogDescription>{view.body}</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel
						autoFocus={view.destructive}
						disabled={pending}
					>
						{cancelLabel}
					</AlertDialogCancel>
					<AlertDialogAction
						autoFocus={!view.destructive}
						variant={view.destructive ? "destructive" : "default"}
						disabled={pending}
						// Natively disabled it would drop the focus, and a failed confirm would not give it back.
						focusableWhenDisabled={pending}
						className={EXPLAINED_DISABLED_CLASS}
						onClick={() => {
							// Closed, the button is still there, focused, until the exit animation ends.
							if (pending || !open) {
								return
							}
							onConfirm()
						}}
					>
						{pending && <Spinner data-icon="inline-start" />}
						{view.confirmLabel}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}

export { ConfirmDialog }
export type { ConfirmDialogProps }
