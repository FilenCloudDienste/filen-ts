import { ActivityIndicator } from "react-native"
import { FadeOut } from "react-native-reanimated"
import { AnimatedView } from "@/components/ui/animated"
import { PreviewRetryButton, PreviewStatusMessage } from "@/components/drivePreview/previewStatus"
import View from "@/components/ui/view"
import { useTranslation } from "react-i18next"

// Covers an image, SVG or video page on the gallery's black backdrop. Touches reach the renderer below, except on
// the Retry of a failure `onRetry` can recover from.
const PreviewLoadingOverlay = ({ status, onRetry }: { status: "loading" | "error"; onRetry?: () => void }) => {
	const { t } = useTranslation()

	return (
		<AnimatedView
			pointerEvents={status === "error" ? "box-none" : "none"}
			className="absolute inset-0 items-center justify-center bg-transparent px-8"
			exiting={FadeOut.duration(300)}
		>
			{status === "loading" ? (
				<ActivityIndicator
					size="small"
					color="white"
				/>
			) : (
				<>
					<View
						pointerEvents="none"
						className="items-center bg-transparent"
					>
						<PreviewStatusMessage
							icon="warning-outline"
							text={t("preview_load_failed")}
							onBlack={true}
						/>
					</View>
					{onRetry && <PreviewRetryButton onRetry={onRetry} />}
				</>
			)}
		</AnimatedView>
	)
}

export default PreviewLoadingOverlay
