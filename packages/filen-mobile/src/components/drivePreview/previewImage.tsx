import ZoomableView from "@/components/ui/zoomableView"
import Image from "@/components/ui/image"
import View from "@/components/ui/view"
import PreviewLoadingOverlay from "@/components/drivePreview/previewLoadingOverlay"
import { useState } from "react"
import { useWindowDimensions } from "react-native"
import { type SharedValue } from "react-native-reanimated"

// expo-image decodes to the size a view is laid out at and the zoom's transform does not change that, so a zoomed photo
// needs a larger layout to show more detail. Bounds the decode too: at most 4 times the window's pixels.
const SHARP_LAYOUT_SCALE = 2

// Whether the decode at window size can have dropped pixels. Android reports the decoded size, not the source's,
// so an image that fits the window counts as cut down; the margin covers the decoder's rounding.
function fillsWindow(source: { width: number; height: number }, window: { width: number; height: number; scale: number }): boolean {
	return Math.max(source.width / (window.width * window.scale), source.height / (window.height * window.scale)) > 0.95
}

const PreviewImage = ({
	fileUrl,
	cacheKey,
	isActive,
	zoomScale,
	onPinchDismiss,
	onZoomChange,
	onSingleTap,
	onPinchActiveChange
}: {
	fileUrl: string
	// Names the image where its URL does not last (providerImageCacheKey.ts); without one the URL does.
	cacheKey?: string
	isActive: boolean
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
	const [zoomed, setZoomed] = useState<boolean>(false)
	const [canSharpen, setCanSharpen] = useState<boolean>(false)
	const [sharpDisplayed, setSharpDisplayed] = useState<boolean>(false)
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

	const sharpen = isActive && zoomed && canSharpen && loadStatus === "loaded"

	if (!sharpen && sharpDisplayed) {
		setSharpDisplayed(false)
	}

	const imageStyle = {
		width: dimensions.width,
		height: dimensions.height
	}
	const sharpSize = {
		width: dimensions.width * SHARP_LAYOUT_SCALE,
		height: dimensions.height * SHARP_LAYOUT_SCALE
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
				onZoomChange={zoom => {
					setZoomed(zoom > 1)
					onZoomChange?.(zoom)
				}}
				onSingleTap={onSingleTap}
				onPinchActiveChange={onPinchActiveChange}
				contentSize={contentSize ?? undefined}
			>
				<View
					className="bg-transparent"
					// Kept as a native view at opacity 1 too: flattened there, each switch would move the image to another parent.
					collapsable={false}
					style={{
						...imageStyle,
						// Hidden under the sharper copy, where it would show through an image with transparency.
						// Not on the image: any prop change there, style included, makes iOS load and decode it again.
						opacity: sharpen && sharpDisplayed ? 0 : 1
					}}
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
						onLoad={e => {
							setContentSize({
								width: e.source.width,
								height: e.source.height
							})
							setCanSharpen(e.source.isAnimated !== true && fillsWindow(e.source, dimensions))
						}}
						onDisplay={() => setLoadStatus("loaded")}
						onError={() => setLoadStatus("error")}
					/>
				</View>
				{sharpen ? (
					// A second view instead of a resized first one: the smaller copy stays on screen until this one displays,
					// or if it fails, and unmounting it frees its bitmap, which iOS keeps when a view only shrinks.
					<View
						className="bg-transparent"
						style={{
							...sharpSize,
							position: "absolute",
							left: (dimensions.width - sharpSize.width) / 2,
							top: (dimensions.height - sharpSize.height) / 2,
							// Not on the image: iOS sizes the decode from that view's frame, which includes its own transform. Not
							// `scale`, which scales the depth too: under the zoom's own scale iOS then draws it as 3D, blurred.
							transform: [{ scaleX: 1 / SHARP_LAYOUT_SCALE }, { scaleY: 1 / SHARP_LAYOUT_SCALE }]
						}}
					>
						<Image
							className="bg-transparent"
							source={{
								uri: fileUrl,
								cacheKey
							}}
							contentFit="contain"
							cachePolicy="disk"
							style={sharpSize}
							onDisplay={() => setSharpDisplayed(true)}
						/>
					</View>
				) : null}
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
