import * as ImagePicker from "expo-image-picker"
import * as FileSystem from "expo-file-system"
import { randomUUID } from "expo-crypto"
import { run } from "@filen/shared"
import { hasAllNeededMediaPermissions } from "@/hooks/useMediaPermissions"
import { withSystemPresentation } from "@/lib/systemPresentation"
import { newTmpPickFile } from "@/lib/tmp"
import alerts from "@/lib/alerts"
import i18n from "@/lib/i18n"
import logger from "@/lib/logger"

export type MediaSource = "library" | "camera"

const PICKER_OPTIONS: ImagePicker.ImagePickerOptions = {
	mediaTypes: ["images", "videos"],
	exif: false,
	base64: false,
	quality: 1,
	allowsMultipleSelection: true,
	presentationStyle: ImagePicker.UIImagePickerPresentationStyle.PAGE_SHEET,
	shouldDownloadFromNetwork: true
}

/**
 * Requests the media permissions (plus camera when asked) behind `withSystemPresentation`, so the
 * system prompt does not trip the privacy cover. Alerts on failure or denial and returns false.
 */
export async function requireMediaPermissions({ needCamera }: { needCamera: boolean }): Promise<boolean> {
	const permissionsResult = await run(async () => {
		return await withSystemPresentation(() =>
			hasAllNeededMediaPermissions({
				shouldRequest: true,
				library: "none",
				needCamera
			})
		)
	})

	if (!permissionsResult.success) {
		logger.error("mediaPicker", "media permissions check failed", { error: permissionsResult.error, needCamera })
		alerts.error(permissionsResult.error)

		return false
	}

	if (!permissionsResult.data) {
		alerts.error(i18n.t("no_permissions_enable_manually"))

		return false
	}

	return true
}

// Moves the picked files out of Caches/ImagePicker/, which the clear cache actions delete without waiting for uploads,
// into filen-tmp, which they skip. Same volume, so each move is a rename. The extension is kept: the HEIC check and
// pickedAssetName read it. An asset that can't be moved is returned where it is, as it may be the only copy.
async function stageAssets(assets: ImagePicker.ImagePickerAsset[]): Promise<ImagePicker.ImagePickerAsset[]> {
	const staged: ImagePicker.ImagePickerAsset[] = []

	for (const asset of assets) {
		try {
			const source = new FileSystem.File(asset.uri)
			const destination = newTmpPickFile(source.extension)

			await source.move(destination)

			staged.push({ ...asset, uri: destination.uri })
		} catch (e) {
			logger.error("mediaPicker", "failed to stage a picked asset", { error: e, uri: asset.uri })
			staged.push(asset)
		}
	}

	return staged
}

/**
 * Gates on permissions, then opens the photo library or the camera. Alerts on failure; returns null
 * on denial, failure or cancel. The caller deletes the files it is handed.
 */
export async function pickMedia({ source }: { source: MediaSource }): Promise<ImagePicker.ImagePickerAsset[] | null> {
	if (!(await requireMediaPermissions({ needCamera: source === "camera" }))) {
		return null
	}

	const imagePickerResult = await run(async () => {
		return await withSystemPresentation(() =>
			source === "camera" ? ImagePicker.launchCameraAsync(PICKER_OPTIONS) : ImagePicker.launchImageLibraryAsync(PICKER_OPTIONS)
		)
	})

	if (!imagePickerResult.success) {
		logger.error("mediaPicker", "image picker failed", { error: imagePickerResult.error, source })
		alerts.error(imagePickerResult.error)

		return null
	}

	if (imagePickerResult.data.canceled) {
		return null
	}

	return await stageAssets(imagePickerResult.data.assets)
}

export function pickedAssetName(asset: ImagePicker.ImagePickerAsset): string {
	return asset.fileName ?? `${randomUUID()}${FileSystem.Paths.extname(asset.uri)}`
}
