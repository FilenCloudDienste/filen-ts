import { useTranslation } from "react-i18next"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import useUnsavedChangesGuard from "@/hooks/useUnsavedChangesGuard"
import events from "@/lib/events"

// Mounted by the drivePreview route: prompts Save / Discard / Cancel before leaving while the open editable
// file has unsaved edits. (Only the text/code/PDF previews are editable + manual-save; notes auto-save,
// images/videos have no editor.) Renders nothing.
const UnsavedChangesGuard = () => {
	const { t } = useTranslation()
	const hasUnsavedEdits = useDrivePreviewStore(state => state.hasUnsavedEdits)

	useUnsavedChangesGuard({
		dirty: hasUnsavedEdits,
		message: t("unsaved_changes_message"),
		// The editor's own save reports being offline.
		canSave: true,
		save: async () => (await useDrivePreviewStore.getState().saveEdits?.()) ?? false,
		clear: () => useDrivePreviewStore.getState().setHasUnsavedEdits(false),
		// Without it the preview's close button and dismiss gesture stay latched off, with no way out on iOS.
		onStay: () => {
			events.emit("drivePreviewDismissBlocked")
		},
		logTag: "drivePreview"
	})

	return null
}

export default UnsavedChangesGuard
