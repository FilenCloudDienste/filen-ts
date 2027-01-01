import { type TFunction } from "i18next"
import { conflictCopyStamp, run } from "@filen/shared"
import { type AnyNormalDir } from "@filen/sdk-rs"
import * as FileSystem from "expo-file-system"
import { ensureDirectory } from "@/lib/fsUtils"
import { extnameOf } from "@/lib/previewType"
import DocumentScanner, {
	ResponseType as DocumentScannerResponseType,
	ScanDocumentResponseStatus
} from "react-native-document-scanner-plugin"
import { normalizeFilePathForExpo } from "@/lib/paths"
import { withSystemPresentation } from "@/lib/systemPresentation"
import { pickDocuments } from "@/lib/documentPicker"
import { pickMedia, pickedAssetName, requireMediaPermissions } from "@/lib/mediaPicker"
import { notifyIfNameIsHidden } from "@/features/drive/components/hiddenNameNotice"
import { hiddenFilterAppliesTo, isFileItem } from "@/features/drive/driveSelectors"
import transfers from "@/features/transfers/transfers"
import alerts from "@/lib/alerts"
import { inputPrompt } from "@/lib/promptFlow"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { newTmpDir } from "@/lib/tmp"
import { unwrapFileMeta, unwrappedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import { useDrivePreviewStore } from "@/stores/useDrivePreview.store"
import type { DrivePath } from "@/hooks/useDrivePath"
import logger from "@/lib/logger"
import { uploadAssets, uploadCaptures } from "@/features/drive/driveUpload"
import { isNameTaken } from "@/features/drive/nameConflicts"

export { summarizeTransferResults } from "@/features/drive/driveUpload"

export type UseDriveUpload = {
	uploadFiles: () => Promise<void>
	uploadPhotosOrVideos: () => Promise<void>
	takePhotoOrVideo: () => Promise<void>
	scanDocument: () => Promise<void>
	createTextFile: () => Promise<void>
}

/**
 * The "add content" flows surfaced in the Drive header's Upload menu: document
 * picker, photo-library picker, camera capture, document scanner and a new text
 * file. Each resolves a set of local assets and hands them to driveUpload.ts:
 * picks to `uploadAssets`, camera and scan files, which exist nowhere else, to
 * `uploadCaptures`.
 *
 * `parent` may be null (hooks can't be called conditionally); each handler
 * no-ops when there is no upload target — the menu only renders these entries
 * when a parent exists anyway.
 */
export function useDriveUpload({
	parent,
	drivePath,
	t
}: {
	parent: AnyNormalDir | null
	drivePath: DrivePath
	t: TFunction
}): UseDriveUpload {
	const uploadFiles = async (): Promise<void> => {
		if (!parent) {
			return
		}

		const documentPickerResult = await run(async () => {
			return await pickDocuments({
				type: "*/*",
				multiple: true
			})
		})

		if (!documentPickerResult.success) {
			logger.warn("drive-upload", "document picker failed", { error: documentPickerResult.error })
			alerts.error(documentPickerResult.error)

			return
		}

		if (documentPickerResult.data.canceled) {
			return
		}

		await uploadAssets({
			parent,
			assets: documentPickerResult.data.documents.map(document => ({
				uri: document.uri,
				name: document.name,
				mime: document.mimeType,
				modified: document.lastModified
			})),
			convertHeic: true,
			label: "uploadFiles",
			t
		})
	}

	const uploadPhotosOrVideos = async (): Promise<void> => {
		if (!parent) {
			return
		}

		const assets = await pickMedia({ source: "library" })

		if (!assets) {
			return
		}

		// Library assets carry their own metadata via the OS.
		await uploadAssets({
			parent,
			assets: assets.map(asset => ({
				uri: asset.uri,
				name: pickedAssetName(asset),
				mime: asset.mimeType
			})),
			convertHeic: true,
			label: "uploadPhotosOrVideos",
			t
		})
	}

	const takePhotoOrVideo = async (): Promise<void> => {
		if (!parent) {
			return
		}

		const assets = await pickMedia({ source: "camera" })

		if (!assets) {
			return
		}

		const now = Date.now()

		await uploadCaptures({
			parent,
			captures: assets.map(asset => ({
				uri: asset.uri,
				name: pickedAssetName(asset),
				mime: asset.mimeType,
				created: now,
				modified: now
			})),
			label: "takePhotoOrVideo"
		})
	}

	const scanDocument = async (): Promise<void> => {
		if (!parent) {
			return
		}

		if (!(await requireMediaPermissions({ needCamera: true }))) {
			return
		}

		const scannerResult = await run(async () => {
			return await withSystemPresentation(() =>
				DocumentScanner.scanDocument({
					maxNumDocuments: undefined,
					croppedImageQuality: 100,
					responseType: DocumentScannerResponseType.ImageFilePath
				})
			)
		})

		if (!scannerResult.success) {
			logger.warn("drive-upload", "document scanner failed", { error: scannerResult.error })
			alerts.error(scannerResult.error)

			return
		}

		if (scannerResult.data.status !== ScanDocumentResponseStatus.Success) {
			return
		}

		const scans = scannerResult.data.scannedImages

		if (!scans || scans.length === 0) {
			return
		}

		// One time for the whole scan, the phone's own, and the page number: the server keeps one file per name.
		const now = Date.now()
		const at = new Date(now)
		const name = `${t("scanned_document_name")}_${conflictCopyStamp(at)}-${String(at.getSeconds()).padStart(2, "0")}`
		const pageDigits = String(scans.length).length

		await uploadCaptures({
			parent,
			captures: scans.map((scan, index) => ({
				uri: normalizeFilePathForExpo(scan),
				name: scans.length > 1 ? `${name}_${String(index + 1).padStart(pageDigits, "0")}.jpg` : `${name}.jpg`,
				mime: "image/jpeg",
				created: now,
				modified: now
			})),
			label: "scanDocument"
		})
	}

	const createTextFile = async (): Promise<void> => {
		if (!parent) {
			return
		}

		let fileName = await inputPrompt(
			{
				title: t("create_text_file"),
				message: t("enter_text_file_name"),
				cancelText: t("cancel"),
				okText: t("create")
			},
			{ tag: "drive-upload", message: "create text file prompt failed" },
			{ trim: true }
		)

		if (fileName === null) {
			return
		}

		const extname = extnameOf(fileName)

		if (extname.length === 0) {
			fileName += ".txt"
		}

		const result = await runWithLoading(async defer => {
			// An upload onto a taken name would become a new, empty version of that file.
			if (await isNameTaken(parent, fileName)) {
				return "taken"
			}

			const tmpDir = newTmpDir()
			const tmpFile = new FileSystem.File(FileSystem.Paths.join(tmpDir.uri, "new.txt"))

			defer(() => {
				if (tmpDir.exists) {
					tmpDir.delete()
				}
			})

			ensureDirectory(tmpDir)

			if (tmpFile.exists) {
				tmpFile.delete()
			}

			await tmpFile.write("", {
				encoding: "utf8"
			})

			return await transfers.upload({
				localFileOrDir: tmpFile,
				parent,
				name: fileName,
				mime: "text/plain",
				modified: Date.now(),
				created: Date.now()
			})
		})

		if (!result.success) {
			logger.error("drive-upload", "createTextFile failed", { error: result.error, fileName })
			alerts.error(result.error)

			return
		}

		if (result.data === "taken") {
			alerts.error(t("name_already_taken"))

			return
		}

		// Same silence as the create-directory prompt: the user typed this name, and with the
		// preference on the file will not appear in the listing they return to.
		await notifyIfNameIsHidden({ name: fileName, action: "created", appliesHere: hiddenFilterAppliesTo(drivePath), t })

		if (!result.data) {
			return
		}

		const file = result.data.files.at(0)

		if (!file) {
			return
		}

		const item = unwrappedFileIntoDriveItem(unwrapFileMeta(file))

		if (!isFileItem(item)) {
			return
		}

		useDrivePreviewStore.getState().open({
			initialItem: {
				type: "drive",
				data: {
					item: item,
					drivePath
				}
			},
			items: [
				{
					type: "drive",
					data: item
				}
			]
		})
	}

	return {
		uploadFiles,
		uploadPhotosOrVideos,
		takePhotoOrVideo,
		scanDocument,
		createTextFile
	}
}

export default useDriveUpload
