import { useTranslation } from "react-i18next"
import { ChevronDownIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { EditorDownloadAsItems, type LiveFile } from "@/features/drive/components/editorDownloadAs"
import { EmbeddedFilesMenu } from "@/features/office/components/embeddedFilesMenu"
import { PdfaMenuItem } from "@/features/office/components/pdfaMenuItem"
import { PdfEncryptMenuItem } from "@/features/office/components/pdfEncryptMenuItem"
import type { DocxTemplateAction } from "@/features/preview/lib/docxTemplate"

// New document from template (on a template) or Save as template (on a document), made from the saved file:
// `blocked` while the editor holds unsaved edits, `pending` while one runs.
export interface DocxTemplateControl {
	readonly action: DocxTemplateAction
	readonly pending: boolean
	readonly onSelect: () => void
}

export interface DocxTemplateMenu extends DocxTemplateControl {
	readonly blocked: boolean
}

export interface DocxFileMenuProps {
	// Offers Download as ▸ PDF; undefined when the file may not be downloaded.
	onDownloadPdf: (() => void) | undefined
	// The PDF is encrypted with the file's password: no PDF/A.
	pdfProtected?: boolean | undefined
	// Download as ▸ another format from the editor's document as it holds it (unsaved edits included); undefined:
	// from the saved file.
	liveFile?: LiveFile | undefined
	// Offers the autosave setting (the editor's); disabled where a change could not be stored.
	autosave?: { checked: boolean; disabled: boolean; onChange: (autosave: boolean) => void } | undefined
	// Offers New document from template or Save as template; undefined where no copy can be saved beside the file.
	template?: DocxTemplateMenu | undefined
}

// The Word document's file actions: New document from template or Save as template, Download as ▸ PDF (and PDF/A), then the
// formats the document converts to, and the editor's autosave setting. Nothing to offer: not shown.
// The button is the ribbon's or command bar's File, first in it.
export function DocxFileMenu({ onDownloadPdf, pdfProtected = false, liveFile, autosave, template }: DocxFileMenuProps) {
	const { t } = useTranslation("preview")

	if (onDownloadPdf === undefined && autosave === undefined && template === undefined) {
		return null
	}

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="sm"
						aria-label={t("previewDocxFileMenu")}
						data-ribbon-file
						className="shrink-0 gap-0.5 px-2.5"
					>
						{t("previewDocxFileMenu")}
						<ChevronDownIcon className="size-3" />
					</Button>
				}
			/>
			<DropdownMenuContent
				align="start"
				data-preview-surface
			>
				{template === undefined ? null : (
					<>
						<DropdownMenuItem
							disabled={template.blocked || template.pending}
							onClick={template.onSelect}
						>
							<span className="flex flex-col">
								<span>
									{t(template.action === "fromTemplate" ? "previewDocxNewFromTemplate" : "previewDocxSaveAsTemplate")}
								</span>
								{template.blocked ? (
									<span className="text-xs text-muted-foreground">{t("previewDocxTemplateSaveFirst")}</span>
								) : null}
							</span>
						</DropdownMenuItem>
						{onDownloadPdf === undefined && autosave === undefined ? null : <DropdownMenuSeparator />}
					</>
				)}
				{onDownloadPdf === undefined ? null : (
					<>
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>{t("previewDocxDownloadAs")}</DropdownMenuSubTrigger>
							<DropdownMenuSubContent>
								<DropdownMenuItem onClick={onDownloadPdf}>{t("previewDocxDownloadPdf")}</DropdownMenuItem>
								<PdfaMenuItem isProtected={pdfProtected} />
								<PdfEncryptMenuItem />
								<EditorDownloadAsItems liveFile={liveFile} />
							</DropdownMenuSubContent>
						</DropdownMenuSub>
						<EmbeddedFilesMenu />
					</>
				)}
				{autosave === undefined ? null : (
					<>
						{onDownloadPdf === undefined ? null : <DropdownMenuSeparator />}
						<DropdownMenuCheckboxItem
							closeOnClick
							checked={autosave.checked}
							disabled={autosave.disabled}
							onCheckedChange={autosave.onChange}
						>
							{t("previewDocxAutosave")}
						</DropdownMenuCheckboxItem>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}
