import { useTranslation } from "react-i18next"
import { EyeOffIcon } from "lucide-react"
import { EmptyMessage } from "@/components/emptyMessage"

// A directory (or search) whose every item the hidden-items setting removed: "empty" or "No matches" would lie, so this
// takes their place and names the way back. Shared by the listing and its offline fallback.
export function AllHiddenMessage() {
	const { t } = useTranslation("drive")

	return (
		<EmptyMessage
			icon={EyeOffIcon}
			title={t("driveHiddenItemsAllHiddenTitle")}
			description={t("driveHiddenItemsAllHiddenBody", { setting: t("driveShowHiddenItems"), display: t("driveDisplay") })}
		/>
	)
}
