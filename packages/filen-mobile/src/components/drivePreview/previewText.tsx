import { useRef } from "react"
import View from "@/components/ui/view"
import TextEditor, { backgroundColors, type TextEditorDocumentStatus } from "@/components/textEditor"
import { MAX_TEXT_BYTES } from "@/components/textEditor/constants"
import useRendererRemount from "@/components/textEditor/useRendererRemount"
import { useShallow } from "zustand/shallow"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useUniwind } from "uniwind"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { ActivityIndicator, type ViewStyle } from "react-native"
import { type RangeSource } from "@/hooks/useRangeSource"
import { useTranslation } from "react-i18next"
import { useRecyclingState } from "@shopify/flash-list"
import { type GalleryItemTagged, galleryItemKey } from "@/components/drivePreview/gallery"
import { galleryItemPreviewType, galleryItemTypeExtension } from "@/components/drivePreview/galleryRenderName"
import useEditableSave from "@/components/drivePreview/useEditableSave"
import PreviewSaveButton from "@/components/drivePreview/previewSaveButton"
import { PreviewStatusMessage } from "@/components/drivePreview/previewStatus"
import PreviewDocumentGate from "@/components/drivePreview/previewDocumentGate"

const PreviewTextInner = ({
	previewType,
	source,
	item,
	containerStyle,
	remount
}: {
	previewType: "text" | "code"
	source: Extract<RangeSource, { status: "ready" }>
	item: GalleryItemTagged
	containerStyle: ViewStyle
	// Opens the file again in a new editor; false once that keeps failing.
	remount: () => boolean
}) => {
	const { t } = useTranslation()
	const headerHeight = useDrivePreviewStore(useShallow(state => state.headerHeight))
	const setContentScrolled = useDrivePreviewStore(useShallow(state => state.setContentScrolled))
	const insets = useSafeAreaInsets()
	const textForeground = useResolveClassNames("text-foreground")
	const [status, setStatus] = useRecyclingState<TextEditorDocumentStatus | "loading" | "editsLost">("loading", [galleryItemKey(item)])
	// The save started from the button, while it runs.
	const savingRef = useRef<Promise<boolean> | null>(null)
	const { hasEdits, setHasEdits, saveHandleRef, readOnly, save, isOnline } = useEditableSave(
		item,
		{
			failed: "Text file save failed",
			notSerialised: "The file could not be saved"
		},
		true
	)

	// The editor's mode and highlighting follow the type extension of the name the page opened with
	// (galleryItemRenderName), never a rename that would remount it under unsaved edits — and the same type
	// extension the preview type was read from, so a Makefile or a .bashrc highlights as one.
	const typeExtension = galleryItemTypeExtension(item)

	// Rendered-markdown parity with notes: markdown files get the
	// markdown editor + the floating preview toggle instead of the plain code editor. One
	// shared toggle id for ALL drive markdown files — per-file ids would grow the persisted
	// toggle record with every file ever previewed, and "show rendered markdown" is a mode
	// preference, not a per-file one.
	const isMarkdownFile = typeExtension === "md" || typeExtension === "markdown"

	const onSave = () => {
		if (savingRef.current) {
			return
		}

		const saving = save()

		savingRef.current = saving

		void saving.finally(() => {
			savingRef.current = null
		})
	}

	// The edits lived only in the dead WebView: they are reported gone rather than offered for a save that
	// would write the file as it was opened. A save under way may already have them, so its result decides.
	// Without any the file is opened again, unless it was saved from here, as the local copy then still
	// holds the version before that save.
	const onRendererDied = async ({ written }: { written: boolean }) => {
		setContentScrolled(false)

		if (savingRef.current) {
			setStatus("loading")

			// It only throws once the upload is through.
			if (await savingRef.current.catch(() => true)) {
				setStatus("failed")

				return
			}

			setHasEdits(false)
			setStatus("editsLost")

			return
		}

		if (hasEdits) {
			setHasEdits(false)
			setStatus("editsLost")

			return
		}

		setStatus(!written && remount() ? "loading" : "failed")
	}

	return (
		<View
			className="flex-1"
			style={containerStyle}
		>
			{hasEdits && item.type === "drive" && (
				<PreviewSaveButton
					onPress={onSave}
					enabled={isOnline}
					top={headerHeight}
					insetRight={insets.right}
				/>
			)}
			<TextEditor
				// A new document always gets a new WebView, so the previous file's document is not a cost
				// this one pays.
				key={galleryItemKey(item)}
				onDocumentEditedChange={setHasEdits}
				onDocumentStatus={setStatus}
				onRendererDied={onRendererDied}
				onScrolledChange={setContentScrolled}
				readRange={source.readRange}
				fileSize={source.size}
				saveHandleRef={saveHandleRef}
				readOnly={readOnly}
				placeholder={t("placeholder")}
				type={isMarkdownFile ? "markdown" : previewType === "code" ? "code" : "text"}
				id={isMarkdownFile ? "drivePreview" : undefined}
				fileName={`file.${typeExtension}`}
				paddingTop={headerHeight ? headerHeight + 8 : undefined}
				paddingBottom={insets.bottom}
			/>
			{status !== "ready" && (
				<View
					className="absolute inset-0 items-center justify-center px-8"
					style={containerStyle}
				>
					{status === "loading" ? (
						<ActivityIndicator
							size="small"
							color={textForeground.color}
						/>
					) : (
						<PreviewStatusMessage
							icon={status === "notText" ? "document-outline" : "warning-outline"}
							text={
								status === "notText"
									? t("preview_not_text")
									: status === "editsLost"
										? t("text_file_edits_lost")
										: t("preview_load_failed")
							}
						/>
					)}
				</View>
			)}
		</View>
	)
}

const PreviewText = ({ item }: { item: GalleryItemTagged }) => {
	const { t } = useTranslation()
	const bgBackground = useResolveClassNames("bg-background")
	const { theme } = useUniwind()
	const previewType = galleryItemPreviewType(item)
	const { generation, remount } = useRendererRemount()

	const containerStyle = {
		backgroundColor:
			previewType === "text" ? bgBackground.backgroundColor : backgroundColors["normal"][theme === "dark" ? "dark" : "light"]
	}

	return (
		<PreviewDocumentGate
			// Remounting reopens the file, not only the editor: the range source has a cumulative read budget,
			// which every load of the same document would keep spending.
			key={generation}
			item={item}
			maxBytes={MAX_TEXT_BYTES}
			// No magic: text has no signature. Content that turns out not to be text is caught after decoding,
			// by the editor's binary-content gate.
			refusedText={{
				tooLarge: t("text_file_too_large"),
				other: t("preview_load_failed")
			}}
			style={containerStyle}
		>
			{source => (
				<PreviewTextInner
					previewType={previewType === "code" ? "code" : "text"}
					source={source}
					item={item}
					containerStyle={containerStyle}
					remount={remount}
				/>
			)}
		</PreviewDocumentGate>
	)
}

export default PreviewText
