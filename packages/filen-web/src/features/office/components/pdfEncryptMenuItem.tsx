import { useTranslation } from "react-i18next"
import { DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu"
import { setPdfEncrypt, usePdfEncrypt } from "@/features/office/lib/pdfExportProtection"

// Encrypt with password beside an editor's PDF export: while checked, each export asks for passwords and permissions
// first (this tab only).
export function PdfEncryptMenuItem() {
	const { t } = useTranslation("preview")
	const encrypt = usePdfEncrypt()

	return (
		<DropdownMenuCheckboxItem
			checked={encrypt}
			onCheckedChange={setPdfEncrypt}
		>
			{t("previewOfficePdfEncrypt")}
		</DropdownMenuCheckboxItem>
	)
}
