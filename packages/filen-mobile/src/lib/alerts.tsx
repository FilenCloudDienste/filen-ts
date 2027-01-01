import { AccessibilityInfo } from "react-native"
import * as Burnt from "burnt"
import { Notifier, NotifierComponents } from "react-native-notifier"
import View from "@/components/ui/view"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { errorToMessage, isTlsVerificationError } from "@/lib/sdkErrors"
import connectionTrust from "@/lib/connectionTrust"
import i18n from "@/lib/i18n"

const NotifierErrorContainer = ({ children }: { children: React.ReactNode }) => {
	const insets = useSafeAreaInsets()

	// Must NOT be `position: absolute`. react-native-notifier hides the banner by translating it
	// off-screen by the height it measures via onLayout on its content wrapper; an absolutely-positioned
	// container collapses that measurement to ~0, so the hide falls back to DEFAULT_COMPONENT_HEIGHT
	// (200px) and any taller banner leaves a red strip stuck at the top. The lib's own container is
	// already `position: absolute; top: 0; width: 100%`, so this flows full-width at the top regardless.
	// paddingTop spans the status-bar inset (the notifier renders in a FullWindowOverlay above it).
	return (
		<View
			style={{
				paddingTop: insets.top
			}}
			className="bg-red-500"
		>
			{children}
		</View>
	)
}

function toast(title: string, preset: "done" | "none"): void {
	Burnt.toast({
		title,
		duration: 3,
		preset,
		shouldDismissByDrag: true,
		from: "bottom",
		haptic: "none"
	})
}

// Plain object namespace (no instance state) — toast/error-banner helpers. Kept as a
// single exported object so the ~73 `alerts.error(...)` / `alerts.normal(...)` call sites
// stay unchanged; the former `class Alerts` added no value (zero fields, zero `this`).
export const alerts = {
	error(message: unknown): void {
		// An SDK error shown to the user is also how the connection state learns of a certificate failure
		// outside the query cache (sign-in, transfers, mutations).
		if (isTlsVerificationError(message)) {
			connectionTrust.markUnverified()
		}

		const title = i18n.t("error")
		const description = errorToMessage(message)

		Notifier.showNotification({
			title,
			description,
			duration: 3000,
			// Screen readers do not read the banner on their own. Announced from onShown because the notifier
			// drops all but the latest pending banner; queued so a focus change (closing prompt or loader)
			// does not cut it off on iOS.
			onShown: () => {
				AccessibilityInfo.announceForAccessibilityWithOptions(`${title}. ${description}`, {
					queue: true
				})
			},
			Component: NotifierComponents.Alert,
			componentProps: {
				alertType: "error",
				ContainerComponent: NotifierErrorContainer,
				maxDescriptionLines: 16,
				maxTitleLines: 1
			},
			containerStyle: {
				zIndex: 1000
			}
		})
	},
	normal(title: string): void {
		toast(title, "done")
	},
	// For what did not succeed or only informs: no tick, which on iOS also leaves the text more room.
	notice(title: string): void {
		toast(title, "none")
	}
}

export default alerts
