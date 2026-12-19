import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { isAbortError } from "@filen/shared"
import type { EmbeddedObject } from "@filen/office/core/opc"
import { DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu"
import { useDownloadAsItem } from "@/features/drive/lib/downloadAsItem"
import type { DriveItem } from "@/features/drive/lib/item"
import { itemTypeExtension } from "@/features/drive/lib/preview.logic"
import {
	EMBEDDING_EXTENSIONS,
	listEmbeddedFiles,
	listHeldEmbeddedFiles,
	type EmbeddedListing,
	type HeldEmbeddings
} from "@/features/office/lib/embeddedFiles"
import { usePreviewAccessMode, usePreviewCacheScope, usePreviewDownloadable } from "@/features/preview/lib/accessMode"
import { log } from "@/lib/log"

// Embedded files in an editor's File menu: the files an Office Open XML document embeds, read when the submenu opens
// (from the package the editor's session holds when it is given one, else from the saved file) and each saved as a
// download, a program or script marked so. Offered only where the file may be downloaded.

type ListState = { readonly kind: "loading" } | { readonly kind: "failed" } | EmbeddedListing

function EmbeddedFileItem({ listing, object }: { listing: Extract<ListState, { kind: "list" }>; object: EmbeddedObject }) {
	const { t } = useTranslation("preview")

	return (
		<DropdownMenuItem
			onClick={() => {
				listing.save(object).then(
					saved => {
						if (!saved) toast.error(t("previewOfficeEmbeddedFileSaveFailed"))
					},
					(error: unknown) => {
						log.error("office", "embedded file not saved", { error })
						toast.error(t("previewOfficeEmbeddedFileSaveFailed"))
					}
				)
			}}
		>
			<span className="flex min-w-0 flex-col">
				<span className="truncate">{object.name}</span>
				{object.executable ? <span className="text-xs text-destructive">{t("previewOfficeEmbeddedFileExecutable")}</span> : null}
			</span>
		</DropdownMenuItem>
	)
}

// Mounted while the submenu is open: the read starts then and is cancelled when it closes.
function EmbeddedFilesList({ item, held }: { item: DriveItem; held: HeldEmbeddings | undefined }) {
	const { t } = useTranslation("preview")
	const accessMode = usePreviewAccessMode()
	const cacheScope = usePreviewCacheScope()
	const [state, setState] = useState<ListState>({ kind: "loading" })

	useEffect(() => {
		const controller = new AbortController()
		const read =
			held === undefined ? listEmbeddedFiles(item, { accessMode, cacheScope }, controller.signal) : listHeldEmbeddedFiles(held)

		read.then(
			listing => {
				if (!controller.signal.aborted) setState(listing)
			},
			(error: unknown) => {
				if (controller.signal.aborted || isAbortError(error)) return

				log.error("office", "embedded files not read", { error })
				setState({ kind: "failed" })
			}
		)

		return () => {
			controller.abort()
		}
	}, [item, held, accessMode, cacheScope])

	if (state.kind === "list" && state.objects.length > 0) {
		return state.objects.map(object => (
			<EmbeddedFileItem
				key={object.part}
				listing={state}
				object={object}
			/>
		))
	}

	const key =
		state.kind === "loading"
			? "previewOfficeEmbeddedFilesLoading"
			: state.kind === "failed"
				? "previewOfficeEmbeddedFilesFailed"
				: state.kind === "protected"
					? "previewOfficeEmbeddedFilesProtected"
					: "previewOfficeEmbeddedFilesNone"

	return <DropdownMenuItem disabled>{t(key)}</DropdownMenuItem>
}

// `held`: the package the editor's session holds, for a document whose embedded objects it keeps (the caller offers
// it only for such a format); without it, an Office Open XML file's saved bytes are read.
export function EmbeddedFilesMenu({ held }: { held?: HeldEmbeddings }) {
	const { t } = useTranslation("preview")
	const item = useDownloadAsItem()
	const downloadable = usePreviewDownloadable()

	if (item === null || !downloadable || (held === undefined && !EMBEDDING_EXTENSIONS.has(itemTypeExtension(item)))) return null

	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger>{t("previewOfficeEmbeddedFiles")}</DropdownMenuSubTrigger>
			<DropdownMenuSubContent data-preview-surface>
				<EmbeddedFilesList
					item={item}
					held={held}
				/>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	)
}
