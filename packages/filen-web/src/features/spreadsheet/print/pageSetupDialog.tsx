import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetPageSetup, SheetPrintMargins, SheetPrintPatch } from "@filen/office/core/sheet/print"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { PreviewKey } from "@/lib/i18n"
import {
	MARGIN_SIDES,
	headerFooterFaults,
	headerFooterTooLong,
	marginOf,
	pageSetupFormOf,
	pageSetupPatch,
	pageSetupProblems,
	type HeaderFooterParts,
	type PageSetupForm
} from "@/features/spreadsheet/print/pageLayout.logic"

export type PageSetupTab = "margins" | "headerFooter" | "sheet"

const MARGIN_KEYS: Readonly<Record<keyof SheetPrintMargins, PreviewKey>> = {
	top: "previewSheetPageSetupTop",
	bottom: "previewSheetPageSetupBottom",
	left: "previewSheetPageSetupLeft",
	right: "previewSheetPageSetupRight",
	header: "previewSheetPageSetupHeaderMargin",
	footer: "previewSheetPageSetupFooterMargin"
}

const SECTIONS: readonly { readonly side: keyof HeaderFooterParts; readonly key: PreviewKey }[] = [
	{ side: "left", key: "previewSheetPageSetupLeftSection" },
	{ side: "center", key: "previewSheetPageSetupCenterSection" },
	{ side: "right", key: "previewSheetPageSetupRightSection" }
]

// Excel's Page Setup dialog (Calc's Page Style and Print Ranges): the margins and centring, the header and footer by
// section (Excel's codes as typed: &P page, &N pages, &D date, &T time, &F file, &A sheet), and the print area and the
// rows and columns repeated on every page. OK writes what changed as one step.
export function SheetPageSetupDialog({
	setup,
	sheetName,
	tab,
	onApply,
	onClose
}: {
	// The sheet's setup as the dialog opened (it is mounted anew for each opening).
	setup: SheetPageSetup
	// That sheet's name: references to another sheet are refused.
	sheetName: string
	tab: PageSetupTab
	onApply: (patch: SheetPrintPatch) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [shown] = useState<PageSetupForm>(() => pageSetupFormOf(setup))
	const [form, setForm] = useState<PageSetupForm>(shown)
	const problems = pageSetupProblems(form, shown, sheetName)
	const change = (patch: Partial<PageSetupForm>): void => {
		setForm({ ...form, ...patch })
	}
	const sectionFields = (which: "header" | "footer") => {
		const faults = problems.has(which) ? headerFooterFaults(form[which]) : []

		return (
			<fieldset className="flex flex-col gap-3">
				<legend className="mb-2 text-sm font-medium">
					{t(which === "header" ? "previewSheetPageSetupHeader" : "previewSheetPageSetupFooter")}
				</legend>
				<div className="grid gap-3 sm:grid-cols-3">
					{SECTIONS.map(section => (
						<Field
							key={section.side}
							data-invalid={faults.includes(section.side)}
						>
							<FieldLabel htmlFor={`${id}-${which}-${section.side}`}>{t(section.key)}</FieldLabel>
							<Input
								id={`${id}-${which}-${section.side}`}
								autoComplete="off"
								spellCheck={false}
								value={form[which][section.side]}
								aria-invalid={faults.includes(section.side)}
								onChange={event => {
									change({ [which]: { ...form[which], [section.side]: event.target.value } })
								}}
							/>
						</Field>
					))}
				</div>
				{problems.has(which) ? (
					<FieldError>
						{t(headerFooterTooLong(form[which]) ? "previewSheetPageSetupTooLong" : "previewSheetPageSetupStrayCode")}
					</FieldError>
				) : null}
			</fieldset>
		)
	}
	const reference = (field: "printArea" | "titleRows" | "titleCols", label: PreviewKey, hint: PreviewKey) => (
		<Field data-invalid={problems.has(field)}>
			<FieldLabel htmlFor={`${id}-${field}`}>{t(label)}</FieldLabel>
			<Input
				id={`${id}-${field}`}
				autoComplete="off"
				spellCheck={false}
				value={form[field]}
				aria-invalid={problems.has(field)}
				onChange={event => {
					change({ [field]: event.target.value })
				}}
			/>
			{problems.has(field) ? (
				<FieldError>{t("previewSheetPageSetupInvalidReference")}</FieldError>
			) : (
				<FieldDescription>{t(hint)}</FieldDescription>
			)}
		</Field>
	)

	return (
		<FormDialog
			open
			pending={false}
			wide
			title={t("previewSheetPageSetup")}
			submitLabel={t("previewSheetPageSetupOk")}
			cancelLabel={t("common:cancel")}
			canSubmit={problems.size === 0}
			onOpenChange={open => {
				if (!open) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				const patch = pageSetupPatch(setup, form, sheetName)

				if (patch !== null) {
					onApply(patch)
				}

				onClose()
			}}
		>
			<Tabs defaultValue={tab}>
				<TabsList className="w-full">
					<TabsTrigger value="margins">{t("previewSheetPageSetupMargins")}</TabsTrigger>
					<TabsTrigger value="headerFooter">{t("previewSheetPageSetupHeaderFooter")}</TabsTrigger>
					<TabsTrigger value="sheet">{t("previewSheetPageSetupSheet")}</TabsTrigger>
				</TabsList>
				<TabsContent
					value="margins"
					className="flex flex-col gap-4 pt-3"
				>
					<div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
						{MARGIN_SIDES.map(side => (
							<Field
								key={side}
								data-invalid={marginOf(form.margins[side]) === null}
							>
								<FieldLabel htmlFor={`${id}-margin-${side}`}>{t(MARGIN_KEYS[side])}</FieldLabel>
								<Input
									id={`${id}-margin-${side}`}
									inputMode="decimal"
									autoComplete="off"
									value={form.margins[side]}
									aria-invalid={marginOf(form.margins[side]) === null}
									onChange={event => {
										change({ margins: { ...form.margins, [side]: event.target.value } })
									}}
								/>
							</Field>
						))}
					</div>
					{problems.has("margin") ? (
						<FieldError>{t("previewSheetPageSetupMarginInvalid")}</FieldError>
					) : (
						<FieldDescription>{t("previewSheetPageSetupInches")}</FieldDescription>
					)}
					<Field orientation="horizontal">
						<Switch
							id={`${id}-horizontal`}
							checked={form.horizontalCentered}
							onCheckedChange={horizontalCentered => {
								change({ horizontalCentered })
							}}
						/>
						<FieldLabel htmlFor={`${id}-horizontal`}>{t("previewSheetPageSetupCenterHorizontally")}</FieldLabel>
					</Field>
					<Field orientation="horizontal">
						<Switch
							id={`${id}-vertical`}
							checked={form.verticalCentered}
							onCheckedChange={verticalCentered => {
								change({ verticalCentered })
							}}
						/>
						<FieldLabel htmlFor={`${id}-vertical`}>{t("previewSheetPageSetupCenterVertically")}</FieldLabel>
					</Field>
				</TabsContent>
				<TabsContent
					value="headerFooter"
					className="flex flex-col gap-5 pt-3"
				>
					{sectionFields("header")}
					{sectionFields("footer")}
					<p className="text-xs text-muted-foreground">{t("previewSheetPageSetupCodes")}</p>
				</TabsContent>
				<TabsContent
					value="sheet"
					className="flex flex-col gap-4 pt-3"
				>
					{reference("printArea", "previewSheetPageSetupPrintArea", "previewSheetPageSetupPrintAreaHint")}
					{reference("titleRows", "previewSheetPageSetupTitleRows", "previewSheetPageSetupTitleRowsHint")}
					{reference("titleCols", "previewSheetPageSetupTitleCols", "previewSheetPageSetupTitleColsHint")}
				</TabsContent>
			</Tabs>
		</FormDialog>
	)
}
