import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { compareOutcome, compareParagraphs, compareTextParagraphs, type CompareOutcome } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { docxConvert } from "@/features/preview/lib/docxEngine"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"

// Review ▸ Compare: the revised version of the document, chosen on this device, is read as paragraphs (another
// text format converted to .docx in the document worker first) and every difference is recorded as a tracked
// change in the open document (review.compare).

// A larger file is not read.
const MAX_FILE_SIZE = 256 * 1024 * 1024

const ACCEPT = ".docx,.docm,.dotx,.dotm,.odt,.rtf,.doc,.txt"

type Kind = "docx" | "odt" | "rtf" | "doc" | "txt"

function kindOf(name: string): Kind | undefined {
	const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase()

	switch (extension) {
		case "docx":
		case "docm":
		case "dotx":
		case "dotm":
			return "docx"
		case "odt":
		case "rtf":
		case "doc":
		case "txt":
			return extension
		default:
			return undefined
	}
}

// The revised version's paragraphs; undefined when the file cannot be read as a document.
async function revisedParagraphs(file: File): Promise<string[] | undefined> {
	const kind = kindOf(file.name)

	if (kind === undefined || file.size > MAX_FILE_SIZE) {
		return undefined
	}

	if (kind === "txt") {
		return compareTextParagraphs(await file.text())
	}

	const bytes = new Uint8Array(await file.arrayBuffer())

	if (kind === "docx") {
		return await compareParagraphs(bytes)
	}

	const converted = await docxConvert.convert(bytes, kind, "docx", { owned: true })

	return converted.kind === "converted" ? await compareParagraphs(converted.bytes) : undefined
}

export interface DocxCompareDialogProps {
	editor: PagedEditor
	enabled: boolean
	run: (value: object) => boolean
	close: () => void
}

export function DocxCompareDialog({ editor, enabled, run, close }: DocxCompareDialogProps) {
	const { t } = useTranslation("preview")
	const [state, setState] = useState<"idle" | "reading" | "invalid" | "same">("idle")
	const fileId = useId()
	// Closed while the file was read: the comparison is dropped, the document left as it is.
	const closed = useRef(false)

	const dismiss = (): void => {
		closed.current = true
		close()
	}

	const take = async (file: File | undefined): Promise<void> => {
		if (file === undefined) {
			return
		}

		setState("reading")

		let paragraphs: string[] | undefined

		try {
			paragraphs = await revisedParagraphs(file)
		} catch {
			paragraphs = undefined
		}

		if (closed.current) {
			return
		}

		// Told here, before the command runs: the host runs it later when it asks for the author's name first.
		let outcome: CompareOutcome | undefined

		try {
			outcome = paragraphs === undefined ? undefined : compareOutcome(editor.body.session, paragraphs)
		} catch {
			outcome = undefined
		}

		if (outcome === "same") {
			setState("same")

			return
		}

		if (paragraphs === undefined || outcome !== "changes" || !run({ type: "review.compare", paragraphs })) {
			setState("invalid")

			return
		}

		close()
	}

	return (
		<Dialog
			open
			onOpenChange={open => {
				if (!open) {
					dismiss()
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("previewDocxCompareTitle")}</DialogTitle>
					<DialogDescription>{t("previewDocxCompareDescription")}</DialogDescription>
				</DialogHeader>
				<Field>
					<FieldLabel htmlFor={fileId}>{t("previewDocxCompareFile")}</FieldLabel>
					<Input
						id={fileId}
						type="file"
						accept={ACCEPT}
						disabled={!enabled || state === "reading"}
						onChange={event => {
							const file = event.target.files?.[0]

							event.target.value = ""
							void take(file)
						}}
					/>
					{state === "invalid" ? <FieldError>{t("previewDocxCompareInvalid")}</FieldError> : null}
				</Field>
				<p
					className="text-sm text-muted-foreground"
					aria-live="polite"
				>
					{state === "reading" ? t("previewDocxCompareReading") : state === "same" ? t("previewDocxCompareSame") : null}
				</p>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => {
							dismiss()
						}}
					>
						{t("previewDocxCompareClose")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
