import { useEffect, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { ChevronDownIcon, FormInputIcon, MousePointer2Icon, ScanSearchIcon } from "lucide-react"
import { usePdfEditSession } from "@filen/office/react/pdfedit"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { formHoldsXfa, PREPARE_FIELD_KINDS, PREPARE_FORM_IDLE, prepareFormStore } from "@/features/pdf/forms/prepareForm.logic"
import { focusPdfPages } from "@/features/pdf/lib/toolKeys"
import { useToolSession } from "@/features/pdf/session/useToolSession"
import { withPdfSession, type PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { usePdfToolState } from "@/features/pdf/tools/toolState"
import { log } from "@/lib/log"

// Prepare form's bar above the pages: Select, then the kinds of field a press on the page places (text field, check
// box, radio button, dropdown, list box), Detect fields ▾ (this page, all pages) and Done. Opening it starts the
// editor; closing it drops the choice and the selection.

const NO_PAGES = { subscribe: () => () => undefined, current: () => 0 }

// The pages under the bar `control` is in (the bar is a preview surface of its own) get the focus.
function focusPagesBeside(control: Element): void {
	const surface = control.closest('[role="toolbar"]')?.parentElement?.closest("[data-preview-surface]")

	if (surface) focusPdfPages(surface)
}

export function PrepareFormBar({ context }: PdfToolPanelProps) {
	const { t } = useTranslation("preview")
	const store = prepareFormStore(context.swap)
	const state = usePdfToolState(store)
	const { session } = useToolSession(context)
	const snapshot = usePdfEditSession(session)
	const pages = context.pages
	const current = useSyncExternalStore(pages?.subscribe ?? NO_PAGES.subscribe, () => pages?.getSnapshot().current ?? NO_PAGES.current())
	const [detecting, setDetecting] = useState(false)
	const xfa = formHoldsXfa(snapshot)
	const disabled = snapshot === null || xfa || !context.editable

	useEffect(
		() => () => {
			store.set(PREPARE_FORM_IDLE)
		},
		[store]
	)

	const detect = (all: boolean): void => {
		if (snapshot === null) return

		const before = snapshot.state.form.fields
		const targets = all ? Array.from({ length: snapshot.state.pageCount }, (_, index) => index) : [current]

		setDetecting(true)
		void withPdfSession(context, active => active.dispatch("forms.detectFields", { pages: targets }))
			.then(
				result => {
					const added = result.state.form.fields - before

					if (added > 0) toast.success(t("previewPdfFormDesignDetected", { count: added }))
					else toast.info(t("previewPdfFormDesignDetectedNone"))
				},
				(error: unknown) => {
					log.error("pdf", "form field detection failed", { error })
					toast.error(t("previewPdfFormDesignFailed"))
				}
			)
			.finally(() => {
				setDetecting(false)
			})
	}

	return (
		<div
			role="toolbar"
			aria-label={t("previewPdfFormDesignTool")}
			className="flex flex-wrap items-center gap-1 border-b border-border bg-background px-3 py-2"
			data-preview-surface
		>
			<FormInputIcon
				className="mr-1 size-4 text-muted-foreground"
				aria-hidden="true"
			/>
			<Button
				variant="ghost"
				size="sm"
				aria-pressed={state.kind === null}
				className={cn(state.kind === null && "bg-accent")}
				onClick={() => {
					store.set({ ...store.get(), kind: null })
				}}
			>
				<MousePointer2Icon aria-hidden="true" />
				{t("previewPdfFormDesignSelect")}
			</Button>
			{PREPARE_FIELD_KINDS.map(entry => (
				<Button
					key={entry.kind}
					variant="ghost"
					size="sm"
					aria-pressed={state.kind === entry.kind}
					className={cn(state.kind === entry.kind && "bg-accent")}
					disabled={disabled}
					onClick={event => {
						const kind = state.kind === entry.kind ? null : entry.kind

						store.set({ ...store.get(), kind })

						// Chosen from the keyboard (a click without a count): the next Enter, on the pages, places it.
						if (kind !== null && event.detail === 0) focusPagesBeside(event.currentTarget)
					}}
				>
					<entry.icon aria-hidden="true" />
					{t(entry.labelKey)}
				</Button>
			))}
			<DropdownMenu>
				<DropdownMenuTrigger
					disabled={disabled || detecting}
					render={
						<Button
							variant="ghost"
							size="sm"
						>
							<ScanSearchIcon aria-hidden="true" />
							{t("previewPdfFormDesignDetect")}
							<ChevronDownIcon aria-hidden="true" />
						</Button>
					}
				/>
				<DropdownMenuContent>
					<DropdownMenuItem
						onClick={() => {
							detect(false)
						}}
					>
						{t("previewPdfFormDesignDetectPage")}
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => {
							detect(true)
						}}
					>
						{t("previewPdfFormDesignDetectAll")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{xfa ? <span className="text-xs text-muted-foreground">{t("previewPdfFormDesignXfa")}</span> : null}
			<div className="ml-auto">
				<Button
					size="sm"
					onClick={() => {
						context.finish()
					}}
				>
					{t("previewPdfFormDesignDone")}
				</Button>
			</div>
		</div>
	)
}
