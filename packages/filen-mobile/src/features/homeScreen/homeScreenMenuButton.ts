import { type MenuButton } from "@/components/ui/menu"
import homeScreenShortcuts from "@/features/homeScreen/homeScreenShortcuts"
import { type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"
import { run } from "@filen/shared"
import { t } from "@/lib/i18n"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"

// "Add to home screen", or nothing where the launcher cannot pin (always on iOS). The launcher asks the user
// itself and shows the result, so success needs no notice of ours.
export function homeScreenMenuButtons(target: HomeScreenTarget, name: string): MenuButton[] {
	if (!homeScreenShortcuts.isSupported()) {
		return []
	}

	return [
		{
			id: "addToHomeScreen",
			title: t("add_to_home_screen"),
			icon: "plus",
			onPress: async () => {
				const result = await run(() => homeScreenShortcuts.pin(target, name))

				if (!result.success) {
					logger.error("homeScreen", "pinning a shortcut failed", { error: result.error, kind: target.kind })
				}

				if (!result.success || !result.data) {
					alerts.error(t("add_to_home_screen_failed"))
				}
			}
		}
	]
}
