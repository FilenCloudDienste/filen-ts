import { useId } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { CARD_SURFACE_CLASS } from "@/components/ui/surface"
import { analyticsActive, setAnalyticsConsent, useAnalyticsConsent } from "@/lib/analytics"
import { toastObstructionRef, useToastSideClearance } from "@/lib/toastClearance"
import { TOAST_EDGE_OFFSET_PX, toastRightOffset } from "@/lib/toastClearance.logic"
import { useBootStore } from "@/stores/boot"

// The analytics choice, asked once per browser on the production web host: the signed-in app, the sign-in pages and
// public links alike. Shown only once boot has read the stored choice, so a visitor who chose never sees it flash. It
// sits in the toast column (its width and edge offsets; full width below sonner's 600px breakpoint), which the toasts
// clear by stacking above it. Not modal: no focus is taken or trapped.
function AnalyticsConsentPrompt() {
	const { t } = useTranslation("common")
	const ready = useBootStore(s => s.phase === "ready")
	const consent = useAnalyticsConsent()
	const textId = useId()
	// A panel docked on the right (the assistant) moves it left with the toast column.
	const sideClearance = useToastSideClearance()

	if (!analyticsActive() || !ready || consent !== null) {
		return null
	}

	return (
		<div
			ref={toastObstructionRef}
			role="region"
			aria-labelledby={textId}
			style={
				{ "--consent-right": `${String(toastRightOffset({ sideClearance, edge: TOAST_EDGE_OFFSET_PX }))}px` } as React.CSSProperties
			}
			className={`fixed inset-x-4 bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] z-40 flex flex-col gap-3 p-4 min-[601px]:inset-x-auto min-[601px]:right-(--consent-right) min-[601px]:bottom-[calc(1.5rem+env(safe-area-inset-bottom,0px))] min-[601px]:w-[356px] ${CARD_SURFACE_CLASS}`}
		>
			<p id={textId}>{t("cookieConsentDescription")}</p>
			<div className="flex gap-2">
				<Button
					variant="outline"
					className="flex-1"
					onClick={() => {
						setAnalyticsConsent("needed")
					}}
				>
					{t("cookieConsentOnlyNeeded")}
				</Button>
				<Button
					className="flex-1"
					onClick={() => {
						setAnalyticsConsent("full")
					}}
				>
					{t("cookieConsentAccept")}
				</Button>
			</div>
		</div>
	)
}

export { AnalyticsConsentPrompt }
