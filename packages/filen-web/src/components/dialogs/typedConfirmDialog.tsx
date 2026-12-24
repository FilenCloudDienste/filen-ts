import { type SubmitEvent } from "react"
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
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { ignoreHeldEnter } from "@/components/dialogs/heldEnter.logic"
import { useSeededOnOpen } from "@/lib/useSeededOnOpen"

interface TypedConfirmDialogProps {
	open: boolean
	pending: boolean
	title: string
	body: string
	matchLabel: string
	// The exact string the typed input must equal. Contract: what the dialog's copy tells the user
	// to type and this value must be the SAME string by construction, so they can never drift —
	// either a live value the user already sees elsewhere (an email, a directory name) interpolated
	// into the body, or a translated phrase resolved ONCE by the caller and fed to both the body
	// interpolation and this prop. What it must never be: a phrase worded in the copy and re-worded
	// here independently (two sources = silent drift the moment either rewords).
	matchValue: string
	confirmLabel: string
	cancelLabel: string
	// Opens with Cancel focused rather than the input: where a stray Enter or a habit must not be the first step.
	focusCancel?: boolean | undefined
	onOpenChange: (open: boolean) => void
	onConfirm: () => void
}

// TypedConfirmDialog: `ConfirmDialog`'s confirm/cancel shape plus a match-input that must be typed
// exactly before Confirm arms — the escalation for actions a plain confirm is too easy to trigger by
// accident (e.g. account deletion). Namespace-agnostic like every dialog primitive in this directory:
// every label arrives pre-resolved from the caller. Built directly on ui/alert-dialog.tsx rather than
// composing `ConfirmDialog` — mirrors how the two pre-existing dialog consumers (two-factor,
// forgot-password) each own their full scaffold rather than sharing a base, since the disabled/armed
// condition here differs from ConfirmDialog's plain `pending` gate. Dismissal is BLOCKED while
// `pending`, same gate and rationale as ConfirmDialog — see dismissal.logic.ts.
//
// The three confirmation tiers, so a new prompt lands on the right one:
//  1. `ConfirmDialog` without `destructive` — reversible disposition (trash, restore, archive,
//     unshare). Confirm button focused; Enter is the fast path.
//  2. `ConfirmDialog` with `destructive` — irreversible, but bounded to a selection the user just
//     made (permanent delete of selected trashed items, a version delete, chat delete/leave, contact
//     remove/block). Red confirm, Cancel focused (see confirmDialog.tsx).
//  3. This dialog — irreversible AND unbounded: it destroys a whole container or an account-level
//     resource the user never enumerated (empty trash, delete all items, delete all file versions).
//     The phrase must be typed, and the confirm button is always red.
function TypedConfirmDialog({
	open,
	pending,
	title,
	body,
	matchLabel,
	matchValue,
	confirmLabel,
	cancelLabel,
	focusCancel,
	onOpenChange,
	onConfirm
}: TypedConfirmDialogProps) {
	// Re-armed dialogs must never resurrect a previous attempt's typed value.
	const [typed, setTyped] = useSeededOnOpen(open, "")
	// Exact match only (no trim/case-fold): the copy and `matchValue` are the same string by
	// construction (see the prop notes), so normalization could only loosen the confirmation, never
	// repair a drift.
	const armed = typed === matchValue

	const handleOpenChange = pendingGuardedOpenChange(pending, onOpenChange)

	function handleSubmit(e: SubmitEvent): void {
		e.preventDefault()
		// Guards a disabled-but-still-submittable form (Enter fires onSubmit regardless of the
		// button's own `disabled` state) — the button's `disabled` is a visual/AT affordance, this is
		// the actual gate. Closed, the form stays, focused, until the exit animation ends.
		if (pending || !open || !armed) {
			return
		}
		onConfirm()
	}

	return (
		<AlertDialog
			open={open}
			onOpenChange={handleOpenChange}
		>
			<AlertDialogContent>
				<form
					onSubmit={handleSubmit}
					onKeyDown={ignoreHeldEnter}
					aria-busy={pending}
					className="flex flex-col gap-6"
				>
					<AlertDialogHeader>
						<AlertDialogTitle>{title}</AlertDialogTitle>
						<AlertDialogDescription>{body}</AlertDialogDescription>
					</AlertDialogHeader>
					<Field>
						<FieldLabel htmlFor="typed-confirm-value">{matchLabel}</FieldLabel>
						<Input
							id="typed-confirm-value"
							value={typed}
							autoFocus={focusCancel !== true}
							autoComplete="off"
							autoCorrect="off"
							spellCheck={false}
							// readOnly, not disabled: a disabled field drops focus and nothing gives it back when a
							// failed confirm clears `pending`. Dimmed so it does not look editable meanwhile.
							readOnly={pending}
							className={pending ? "opacity-50" : undefined}
							onChange={e => {
								setTyped(e.target.value)
							}}
						/>
					</Field>
					<AlertDialogFooter>
						<AlertDialogCancel
							type="button"
							autoFocus={focusCancel === true}
							disabled={pending}
						>
							{cancelLabel}
						</AlertDialogCancel>
						<AlertDialogAction
							type="submit"
							variant="destructive"
							disabled={pending || !armed}
							// Natively disabled it would drop the focus, and a failed confirm would not give it back.
							focusableWhenDisabled={pending}
							className={EXPLAINED_DISABLED_CLASS}
						>
							{pending && <Spinner data-icon="inline-start" />}
							{confirmLabel}
						</AlertDialogAction>
					</AlertDialogFooter>
				</form>
			</AlertDialogContent>
		</AlertDialog>
	)
}

export { TypedConfirmDialog }
export type { TypedConfirmDialogProps }
