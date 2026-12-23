import ZoomableView from "@/components/ui/zoomableView"
import Image from "@/components/ui/image"
import PreviewLoadingOverlay from "@/components/drivePreview/previewLoadingOverlay"
import { useState } from "react"
import { useWindowDimensions } from "react-native"
import { type SharedValue } from "react-native-reanimated"

const PreviewImage = ({
	fileUrl,
	cacheKey,
	zoomScale,
	onPinchDismiss,
	onZoomChange,
	onSingleTap,
	onPinchActiveChange
}: {
	fileUrl: string
	// Names the image where its URL does not last (providerImageCacheKey.ts); without one the URL does.
	cacheKey?: string
	zoomScale: SharedValue<number>
	onPinchDismiss: () => void
	onZoomChange?: (zoom: number) => void
	onSingleTap?: () => void
	onPinchActiveChange?: (active: boolean) => void
}) => {
	const dimensions = useWindowDimensions()
	const [loadStatus, setLoadStatus] = useState<"loading" | "loaded" | "error">("loading")
	const [contentSize, setContentSize] = useState<{ width: number; height: number } | null>(null)
	// Counts the retries, each in a new native view: with an unchanged source the same view would not load again.
	const [attempt, setAttempt] = useState<number>(0)
	const imageKey = cacheKey ?? fileUrl
	const [prevSource, setPrevSource] = useState<{ fileUrl: string; imageKey: string }>({ fileUrl, imageKey })

	const startOver = () => {
		setLoadStatus("loading")
		setContentSize(null)
	}

	if (fileUrl !== prevSource.fileUrl || imageKey !== prevSource.imageKey) {
		setPrevSource({ fileUrl, imageKey })

		// Under the same key an image already shown stays valid. The native view loads a changed URL by itself.
		if (imageKey !== prevSource.imageKey || loadStatus !== "loaded") {
			startOver()
		}
	}

	const imageStyle = {
		width: dimensions.width,
		height: dimensions.height
	}

	// Renders straight into galleryItem's window-sized cell, which the overlay's absolute inset-0 resolves against.
	return (
		<>
			<ZoomableView
				style={[
					{
						flex: 1,
						alignItems: "center",
						justifyContent: "center"
					},
					imageStyle
				]}
				scaleValue={zoomScale}
				onPinchDismiss={onPinchDismiss}
				onZoomChange={onZoomChange}
				onSingleTap={onSingleTap}
				onPinchActiveChange={onPinchActiveChange}
				contentSize={contentSize ?? undefined}
			>
				<Image
					key={attempt}
					className="flex-1 bg-transparent"
					source={{
						uri: fileUrl,
						cacheKey
					}}
					contentFit="contain"
					cachePolicy="disk"
					style={imageStyle}
					recyclingKey={`preview-image-${imageKey}`}
					onLoad={e =>
						setContentSize({
							width: e.source.width,
							height: e.source.height
						})
					}
					onDisplay={() => setLoadStatus("loaded")}
					onError={() => setLoadStatus("error")}
				/>
			</ZoomableView>
			{loadStatus !== "loaded" ? (
				<PreviewLoadingOverlay
					status={loadStatus}
					onRetry={() => {
						setAttempt(attempt + 1)
						startOver()
					}}
				/>
			) : null}
		</>
	)
}

export default PreviewImage
