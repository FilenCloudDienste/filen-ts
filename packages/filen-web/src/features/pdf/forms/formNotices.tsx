import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { SparklesIcon } from "lucide-react"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { PdfEditSnapshot } from "@filen/office/react/pdfedit"
import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import type { PdfFormSaveChoice } from "@/features/pdf/forms/formSave"
import { firstFillablePage } from "@/features/pdf/session/fieldOverlay.logic"
import { useTransformOffered } from "@/features/assistant/store/useAssistantOnDevice"
import { usePreviewAccessMode } from "@/features/preview/lib/accessMode"

// The form's one-line notices under the ribbon: the document has form fields (with a button to the first one; until
// the first change), its scripts never run (once the editor read them), or it is an XFA-only form, which can only be
// viewed and printed. And the confirmation before a hybrid form's first save drops its XFA data.

const LINE = "flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"
const ENABLED_CONTROL = "[data-pdf-field]:not(:disabled)"
const FILLABLE_CONTROL = `${ENABLED_CONTROL}:not([readonly])`
// How long the first field's page may take to show its controls once it is gone to.
const FOCUS_WAIT_MS = 10_000
// What the user does to be elsewhere by the time the field shows.
const USER_MOVES = ["wheel", "pointerdown", "keydown", "focusin"] as const

interface FormInfo {
	readonly fields: boolean
	readonly xfa: boolean
}

function formInfo(info: unknown): FormInfo {
	const record = typeof info === "object" && info !== null ? info : {}

	return { fields: Reflect.get(record, "IsAcroFormPresent") === true, xfa: Reflect.get(record, "IsXFAPresent") === true }
}

function focusField(field: HTMLElement): void {
	field.focus()
	field.scrollIntoView({ block: "nearest", inline: "nearest" })
}

// Focuses the first field to fill: a control already shown, else the document's first one, going to its page and
// waiting for its controls. `seek` ends the search: aborted by the caller, by the user scrolling or moving the focus
// meanwhile, or when it is over. Without a field to fill the view stays where it is.
async function focusFirstField(
	scroller: HTMLElement,
	document: PdfDomDocument,
	onGoToPage: (page: number) => void,
	seek: AbortController
): Promise<void> {
	const shown = scroller.querySelector<HTMLElement>(FILLABLE_CONTROL)

	if (shown !== null) {
		focusField(shown)

		return
	}

	const { signal } = seek

	for (const type of USER_MOVES) {
		scroller.ownerDocument.addEventListener(
			type,
			() => {
				seek.abort()
			},
			{ capture: true, passive: true, signal }
		)
	}

	const page = firstFillablePage((await document.getFieldObjects?.().catch(() => null)) ?? null)

	if (signal.aborted) return

	const slot = page === null ? null : scroller.querySelector(`[data-page="${String(page)}"]`)

	if (page === null || slot === null) {
		seek.abort()

		return
	}

	const focusShown = (): void => {
		// While nothing can be changed (offline) every control is locked: the first that takes the focus.
		const field = slot.querySelector<HTMLElement>(FILLABLE_CONTROL) ?? slot.querySelector<HTMLElement>(ENABLED_CONTROL)

		if (field === null) return

		seek.abort()
		focusField(field)
	}
	const observer = new MutationObserver(focusShown)
	const timer = setTimeout(() => {
		seek.abort()
	}, FOCUS_WAIT_MS)

	signal.addEventListener("abort", () => {
		observer.disconnect()
		clearTimeout(timer)
	})
	observer.observe(slot, { childList: true, subtree: true })
	onGoToPage(page)
	focusShown()
}

export interface PdfFormNoticesProps {
	// The document shown (pdf.js's, or the editor's, which keeps pdf.js's information).
	readonly document: PdfDomDocument
	// The editor's snapshot once it has the document.
	readonly snapshot: PdfEditSnapshot | null
	readonly scrollerRef: RefObject<HTMLElement | null>
	// Shows `page` (1-based) at once, without scrolling through the pages between.
	readonly onGoToPage: (page: number) => void
	// Opens the assistant's form fill for the page in view; absent where the form cannot be filled.
	readonly onFill?: (() => void) | undefined
}

export function PdfFormNotices({ document, snapshot, scrollerRef, onGoToPage, onFill }: PdfFormNoticesProps) {
	const { t } = useTranslation("preview")
	// Never on a public link's page: the assistant is the signed-in user's.
	const signedIn = usePreviewAccessMode() === "authed"
	const offered = useTransformOffered()
	const fillOffered = offered && signedIn && onFill !== undefined
	const [read, setRead] = useState<{ readonly document: PdfDomDocument; readonly info: FormInfo } | null>(null)
	const info = read?.document === document ? read.info : null

	useEffect(() => {
		let live = true

		void document.getMetadata().then(
			metadata => {
				if (live) setRead({ document, info: formInfo(metadata.info) })
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [document])

	// The search for the first field under way.
	const seeking = useRef<AbortController | null>(null)

	useEffect(
		() => () => {
			seeking.current?.abort()
		},
		[document]
	)

	const goToFirstField = (): void => {
		const scroller = scrollerRef.current

		if (scroller === null) return

		seeking.current?.abort()

		const seek = new AbortController()

		seeking.current = seek
		void focusFirstField(scroller, document, onGoToPage, seek)
	}

	const form = snapshot?.state.form ?? null
	const xfaOnly = form === null ? info !== null && info.xfa && !info.fields : form.xfa === "only"
	const fields = form === null ? info?.fields === true : form.fields > 0

	if (xfaOnly) {
		return (
			<div
				role="status"
				className={LINE}
			>
				<p className="min-w-0 flex-1">{t("previewPdfXfaOnly")}</p>
			</div>
		)
	}

	return (
		<>
			{fields && snapshot === null ? (
				<div
					role="status"
					className={LINE}
				>
					<p className="min-w-0 flex-1">{t("previewPdfFormBanner")}</p>
					<Button
						variant="outline"
						size="xs"
						onClick={goToFirstField}
					>
						{t("previewPdfFormBannerFocus")}
					</Button>
					{fillOffered ? (
						<Button
							variant="outline"
							size="xs"
							onClick={onFill}
						>
							<SparklesIcon aria-hidden="true" />
							{t("previewPdfFormBannerFill")}
						</Button>
					) : null}
				</div>
			) : null}
			{form?.scripts === true ? (
				<div
					role="status"
					className={LINE}
				>
					<p className="min-w-0 flex-1">{t("previewPdfScripts")}</p>
				</div>
			) : null}
		</>
	)
}

export interface PdfXfaSaveDialogProps {
	readonly open: boolean
	readonly onAnswer: (answer: PdfFormSaveChoice) => void
}

// Before a hybrid form's first save: its XFA data goes (Save, or Save as copy keeping the original as it is), or not
// at all (Cancel, what Escape means).
export function PdfXfaSaveDialog({ open, onAnswer }: PdfXfaSaveDialogProps) {
	const { t } = useTranslation("preview")

	return (
		<AlertDialog
			open={open}
			onOpenChange={next => {
				if (!next) onAnswer("cancel")
			}}
		>
			<AlertDialogContent className="data-[size=default]:sm:max-w-xl">
				<AlertDialogHeader>
					<AlertDialogTitle>{t("previewPdfFormXfaSaveTitle")}</AlertDialogTitle>
					<AlertDialogDescription>{t("previewPdfFormXfaSaveBody")}</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter className="sm:flex-wrap sm:items-center">
					<Button
						variant="ghost"
						className="sm:mr-auto"
						onClick={() => {
							onAnswer("cancel")
						}}
					>
						{t("previewPdfFormXfaSaveCancel")}
					</Button>
					<Button
						variant="outline"
						onClick={() => {
							onAnswer("copy")
						}}
					>
						{t("previewPdfSaveAsCopy")}
					</Button>
					<Button
						autoFocus
						onClick={() => {
							onAnswer("version")
						}}
					>
						{t("previewPdfFormXfaSave")}
					</Button>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}
