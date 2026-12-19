import { useTranslation } from "react-i18next"
import { DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu"
import { usePdfEncrypt } from "@/features/office/lib/pdfExportProtection"
import { setOfficeViewSettings, useOfficeViewSettings } from "@/features/office/lib/officeViewSettings"

// The PDF/A choice beside an editor's PDF export: the device's setting every Download as PDF follows. A protected
// file's PDF is encrypted with its password, and Encrypt with password encrypts any, which a PDF/A file cannot be:
// unavailable there.
export function PdfaMenuItem({ isProtected }: { isProtected: boolean }) {
	const { t } = useTranslation("preview")
	const settings = useOfficeViewSettings()
	const encrypt = usePdfEncrypt()
	const encrypted = isProtected || encrypt

	return (
		<DropdownMenuCheckboxItem
			checked={!encrypted && (settings.pdfa ?? false)}
			disabled={encrypted}
			onCheckedChange={checked => {
				setOfficeViewSettings({ pdfa: checked })
			}}
		>
			{t("previewOfficePdfA")}
		</DropdownMenuCheckboxItem>
	)
}
