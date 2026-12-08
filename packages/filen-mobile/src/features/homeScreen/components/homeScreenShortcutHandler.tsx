import { useEffect } from "react"
import { AppState } from "react-native"
import { useNavigationContainerRef } from "expo-router"
import { StackActions, TabActions } from "expo-router/react-navigation"
import { onShortcutTapped, takeTap } from "@/modules/filen-home-screen"
import { useStringifiedClient } from "@/lib/auth"
import events from "@/lib/events"
import alerts from "@/lib/alerts"
import { t } from "@/lib/i18n"
import logger from "@/lib/logger"
import { isUnlockedForeground, onUnlockedForegroundChange } from "@/lib/unlockedForeground"
import useAppStore from "@/stores/useApp.store"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import { BIOMETRIC_SECURE_STORE_KEY } from "@/features/settings/biometric"
import { PRIVACY_SCREEN_ENABLED_SECURE_STORE_KEY } from "@/features/settings/privacyScreen"
import homeScreenShortcuts from "@/features/homeScreen/homeScreenShortcuts"
import { openHomeScreenTarget } from "@/features/homeScreen/homeScreenOpen"
import { reachPathname } from "@/features/homeScreen/homeScreenNavigation"
import { takeTappedTarget } from "@/features/homeScreen/homeScreenTarget"

// Long enough for the screens above the tabs to close.
export const LEAVE_TO_TABS_TIMEOUT_MS = 1000
// Nothing can refuse a tab switch, but a cold start can be slow to make it.
const SWITCH_TAB_TIMEOUT_MS = 10_000

function isWithin(pathname: string, route: string): boolean {
	return pathname === route || pathname.startsWith(`${route}/`)
}

function isAtTabs(pathname: string): boolean {
	return isWithin(pathname, "/tabs")
}

// "/" redirects to the start screen, which would discard a push, and signing in on /auth reloads the app.
function isBooting(pathname: string): boolean {
	return pathname === "/" || isWithin(pathname, "/auth")
}

// Opens tapped shortcuts while signed in, and drops those tapped while signed out.
const HomeScreenShortcutHandler = () => {
	const navigation = useNavigationContainerRef()
	const userId = useStringifiedClient()?.userId

	useEffect(() => {
		if (userId === undefined) {
			return
		}

		// The root layout's stack, inside expo-router's own one-route root.
		const rootStack = () => navigation.getRootState()?.routes[0]?.state

		const leaveToTabs = async (tab?: "drive"): Promise<boolean> => {
			// A preview with unsaved edits asks whether to save them before it closes. The shortcut does not raise
			// that question: whatever came between it and the answer (another tap, a lock) could leave the user
			// without the item after discarding their edits. It is dropped, and says why.
			if (!isAtTabs(useAppStore.getState().pathname) && useDrivePreviewStore.getState().hasUnsavedEdits) {
				alerts.normal(t("home_screen_unsaved_edits"))

				return false
			}

			// Targeted: otherwise the innermost stack (a directory opened inside a modal) takes the action.
			const atTabs = await reachPathname(
				isAtTabs,
				() => navigation.dispatch({ ...StackActions.popToTop(), target: rootStack()?.key }),
				LEAVE_TO_TABS_TIMEOUT_MS
			)

			if (!atTabs || !tab) {
				return atTabs
			}

			return await reachPathname(
				pathname => isWithin(pathname, `/tabs/${tab}`),
				() => {
					const stack = rootStack()

					navigation.dispatch({ ...TabActions.jumpTo(tab), target: stack?.routes[stack.index ?? 0]?.state?.key })
				},
				SWITCH_TAB_TIMEOUT_MS
			)
		}

		const openIfReady = () => {
			if (!isUnlockedForeground() || isBooting(useAppStore.getState().pathname)) {
				return
			}

			const tapped = takeTappedTarget()

			if (!tapped) {
				return
			}

			openHomeScreenTarget({ ...tapped, userId, leaveToTabs }).catch(e =>
				logger.error("homeScreen", "opening a shortcut failed", { error: e })
			)
		}

		const tapped = onShortcutTapped(openIfReady)
		const unsubscribeChange = onUnlockedForegroundChange(openIfReady)
		const unsubscribePathname = useAppStore.subscribe((state, prev) => {
			if (isBooting(prev.pathname) && !isBooting(state.pathname)) {
				openIfReady()
			}
		})

		openIfReady()

		return () => {
			tapped.remove()
			unsubscribeChange()
			unsubscribePathname()
		}
	}, [navigation, userId])

	// A shortcut tapped while signed out is dropped, not kept for whoever signs in next. Logout hides the names
	// itself; hiding them here too catches one it missed: a pin the user confirmed after it, or a logout that was
	// cut short.
	useEffect(() => {
		if (userId !== undefined) {
			return
		}

		takeTap()
		void homeScreenShortcuts.hideLabels()

		const tapped = onShortcutTapped(() => {
			takeTap()
		})

		const subscription = AppState.addEventListener("change", state => {
			if (state === "active") {
				takeTap()
				void homeScreenShortcuts.hideLabels()
			}
		})

		return () => {
			tapped.remove()
			subscription.remove()
		}
	}, [userId])

	useEffect(() => {
		const subscription = events.subscribe("secureStoreChange", ({ key, value }) => {
			const hides =
				(key === BIOMETRIC_SECURE_STORE_KEY && (value as { enabled?: boolean } | null)?.enabled === true) ||
				(key === PRIVACY_SCREEN_ENABLED_SECURE_STORE_KEY && value === true)

			if (hides) {
				void homeScreenShortcuts.hideLabels()
			}
		})

		return () => {
			subscription.remove()
		}
	}, [])

	return null
}

export default HomeScreenShortcutHandler
