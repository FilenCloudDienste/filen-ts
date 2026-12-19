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
import { MacroQualifiedName } from "@/features/office/macros/macroBanner"

// "Run Module.Proc?": the first trigger (a click on a shape or a
// button's activation) in each open document asks before its macro runs; the run controller decides when. Both names
// are attacker text. Cancel is focused, so a stray Enter never starts the run.

export interface TriggerConfirmDialogProps {
	open: boolean
	module: string
	procedure: string
	onRun: () => void
	onCancel: () => void
}

export function TriggerConfirmDialog({ open, module, procedure, onRun, onCancel }: TriggerConfirmDialogProps) {
	return (
		<AlertDialog
			open={open}
			onOpenChange={next => {
				if (!next) {
					onCancel()
				}
			}}
		>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>
						{"Run "}
						<MacroQualifiedName parts={[module, procedure]} />?
					</AlertDialogTitle>
					<AlertDialogDescription>
						A button or shape in this document starts this macro. It can change this document; you can keep or undo the changes
						after it ends. Later clicks in this document run without asking.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel autoFocus>Cancel</AlertDialogCancel>
					<AlertDialogAction onClick={onRun}>Run</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}
