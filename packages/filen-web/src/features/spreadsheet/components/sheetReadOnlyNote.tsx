import { useTranslation } from "react-i18next"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { PreviewKey } from "@/lib/i18n"

const CHECKING: PreviewKey = "previewSpreadsheetCheckingWritable"

// Why the sheet is read-only, beside the cell contents in one line (the grid never moves as the verdict lands): cut
// short where there is no room, with the whole text a press away. That the file is still being checked is a passing
// note, without a control.
export function SheetReadOnlyNote({ noteKey }: { noteKey: PreviewKey }) {
	const { t } = useTranslation("preview")
	const text = t(noteKey)

	return (
		<span
			role="status"
			title={text}
			className="flex max-w-1/2 min-w-0 shrink text-xs text-muted-foreground"
		>
			{noteKey === CHECKING ? (
				<span className="truncate">{text}</span>
			) : (
				<Popover>
					<PopoverTrigger className="h-7 min-w-0 truncate rounded-sm leading-7 underline decoration-dotted underline-offset-2 focus-ring outline-none hover:text-foreground">
						{text}
					</PopoverTrigger>
					<PopoverContent align="end">
						<p>{text}</p>
					</PopoverContent>
				</Popover>
			)}
		</span>
	)
}
