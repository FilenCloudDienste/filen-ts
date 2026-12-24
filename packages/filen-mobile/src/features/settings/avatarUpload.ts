import * as FileSystem from "expo-file-system"
import * as ImageManipulator from "expo-image-manipulator"
import { type ImagePickerAsset } from "expo-image-picker"
import { EXPO_IMAGE_MANIPULATOR_SUPPORTED_EXTENSIONS } from "@/constants"
import i18n from "@/lib/i18n"
import { renderAndSave } from "@/lib/imageManipulator"
import { type DeferFn } from "@filen/shared"

// The server scales every avatar to cover 128x128 and refuses uploads over about 2.25 MiB.
const AVATAR_MIN_SHORT_SIDE = 128
const AVATAR_LONG_SIDE = 512

// Fits the image into AVATAR_LONG_SIDE, but keeps the short side of an elongated crop at
// AVATAR_MIN_SHORT_SIDE and never enlarges: resizing by width alone would do both wrong.
function avatarResizeWidth({ width, height }: { width: number; height: number }): number {
	if (!(width > 0 && height > 0)) {
		return AVATAR_LONG_SIDE
	}

	const scale = Math.max(AVATAR_LONG_SIDE / Math.max(width, height), AVATAR_MIN_SHORT_SIDE / Math.min(width, height))

	return Math.ceil(width * Math.min(1, scale))
}

// Validates a freshly-picked image and downsizes it via expo-image-manipulator. PNG stays PNG to
// keep its transparency, everything else becomes JPEG. Returns the on-disk File ready to upload as
// the account avatar.
// `defer` (from the caller's runWithLoading/run) registers temp-file cleanup so it always runs.
// Throws localized errors: avatar_upload_failed / avatar_not_an_image / avatar_unsupported_format.
export async function prepareAvatarFileForUpload({ asset, defer }: { asset: ImagePickerAsset; defer: DeferFn }): Promise<FileSystem.File> {
	const originalFile = new FileSystem.File(asset.uri)

	defer(() => {
		if (originalFile.exists) {
			originalFile.delete()
		}
	})

	if (!originalFile.exists) {
		throw new Error(i18n.t("avatar_upload_failed"))
	}

	const mimeType = asset.mimeType?.toLowerCase()

	if (!mimeType?.startsWith("image/") || !asset.fileSize) {
		throw new Error(i18n.t("avatar_not_an_image"))
	}

	const isPng = mimeType === "image/png"

	// iOS reports no file name without photo library access.
	if (
		!isPng &&
		mimeType !== "image/jpeg" &&
		!EXPO_IMAGE_MANIPULATOR_SUPPORTED_EXTENSIONS.has(FileSystem.Paths.extname(asset.fileName || asset.uri).toLowerCase())
	) {
		throw new Error(i18n.t("avatar_unsupported_format"))
	}

	const saved = await renderAndSave(
		asset.uri,
		isPng
			? {
					format: ImageManipulator.SaveFormat.PNG
				}
			: {
					format: ImageManipulator.SaveFormat.JPEG,
					compress: 0.9
				},
		avatarResizeWidth(asset)
	)

	const convertedFile = new FileSystem.File(saved.uri)

	defer(() => {
		if (convertedFile.exists) {
			convertedFile.delete()
		}
	})

	if (!convertedFile.exists) {
		throw new Error(i18n.t("avatar_upload_failed"))
	}

	return convertedFile
}
