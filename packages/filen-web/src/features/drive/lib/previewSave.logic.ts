import * as Comlink from "comlink"
import { VIDEO_CONTAINERS } from "@filen/shared/videos"
import type { File as SdkFile } from "@filen/sdk-rs"
import type { DriveFileRef, PortLike, SaveResult } from "@filen/office/dom/presentation"
import { abortSavePort, savePortAnnounced } from "@filen/shared/savePort"
import { driveItemName, type QuotaVerdict } from "@filen/shared"
import {
	asDirectoryOrFile,
	isLinkedEmbedItem,
	isSharedRootDriveItem,
	narrowItem,
	upsertDriveItem,
	type DriveItem
} from "@/features/drive/lib/item"
import {
	CATEGORY_POLICY,
	extensionOf,
	itemTypeExtension,
	previewType,
	TEXT_MAX_BYTES,
	VIEW_ONLY_TEXT_EXTENSIONS,
	type PreviewCategory
} from "@/features/drive/lib/preview.logic"
import { IMAGE_FORMATS } from "@/features/preview/lib/imageFormat"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { isEditableSpreadsheetExtension } from "@/features/spreadsheet/lib/fileKind"
import { isEditablePresentationExtension } from "@/features/presentation/lib/fileKind"
import { inPlaceFormatByName } from "@/features/preview/imageEdit/lib/targets"
import { inPlaceVideoContainerByName } from "@/features/preview/videoEdit/lib/targets"
import type { Orientation } from "@/features/preview/imageEdit/types"
import { captureTimestamp } from "@/features/photos/lib/captureSort"
import { runOp, type ActionOutcome } from "@/lib/actions/outcome"
import type { PreviewKey } from "@/lib/i18n"
import { asErrorDTO, plainErrorDTO, PARENT_NOT_FOUND_PREFIX, type ErrorDTO } from "@/lib/sdk/errors"
import { checkUploadQuota, quotaExceededMessage } from "@/features/drive/lib/quota"
import { sdkApi } from "@/lib/sdk/client"

// Why a preview never writes its file back, by where it was reached: the trash, a share received (always read-only:
// a share grants no writes), or someone else's file through their link (a chat's or a note's link card). Null for the
// user's own file, whichever listing showed it: My Drive, Photos, search, recents, favorites, links, shared out (a
// file shared out on its own finds its directory as it saves, ownFileOf). Judged from the item and listing alone.
export type ReadOnlyOrigin = "trash" | "sharedIn" | "linkedFile"

export function readOnlyOrigin(item: DriveItem, variant: DriveVariant): ReadOnlyOrigin | null {
	if (isLinkedEmbedItem(item)) {
		return "linkedFile"
	}

	return variant === "trash" || variant === "sharedIn" ? variant : null
}

// The one gate every preview save, edit and copy beside the file passes (readOnlyOrigin).
export function ownsWritableFile(item: DriveItem, variant: DriveVariant): boolean {
	return readOnlyOrigin(item, variant) === null
}

// Whether a new file may be written beside this one (a converted copy): any readable file the user owns, whatever its
// format — unlike isEditable, which also needs the file's own format to save.
export function canSaveCopyBeside(item: DriveItem, variant: DriveVariant): boolean {
	const base = asDirectoryOrFile(item)

	return ownsWritableFile(item, variant) && base.type === "file" && !base.data.undecryptable
}

// A save an editor refused before anything was uploaded (its own check of the file it wrote failed); the
// edits stay unsaved and the message key says why. `action` is what the user can do about it (keep the
// edits some other way), shown with the message; `silent`: the editor shows it itself (an autosave).
export class SaveRefusedError extends Error {
	readonly messageKey: PreviewKey
	readonly action: { readonly labelKey: PreviewKey; readonly run: () => void } | undefined
	readonly silent: boolean

	constructor(
		messageKey: PreviewKey,
		options: { action?: { readonly labelKey: PreviewKey; readonly run: () => void }; silent?: boolean } = {}
	) {
		super(messageKey)
		this.name = "SaveRefusedError"
		this.messageKey = messageKey
		this.action = options.action
		this.silent = options.silent === true
	}
}

// RTF and OpenDocument text (and its templates) edit as the package they read as and save in their own format (the
// lossless RTF and ODT writers).
const DOCX_EDITABLE_EXTENSIONS: ReadonlySet<string> = new Set(["docx", "docm", "dotx", "dotm", "rtf", "odt", "ott"])

// Editable-preview eligibility gate (mobile parity): only a decryptable text/code/markdown file, spreadsheet, Word document, deck or image
// the user owns (ownsWritableFile), never an undecryptable row (nothing to encode a diff against). Markdown is edited
// through the viewer's own source mode, which mounts the same CodeMirror surface text/code use; its rendered arm is
// never an editing surface.
export function isEditable(item: DriveItem, variant: DriveVariant): boolean {
	if (!ownsWritableFile(item, variant)) {
		return false
	}

	const base = asDirectoryOrFile(item)

	if (base.type !== "file" || base.data.undecryptable) {
		return false
	}

	const category = previewType(item)

	// A spreadsheet edits in its grid, and saves in the format its extension names; a legacy .xls, or one
	// known only by its mime type, only opens to be looked at.
	if (category === "spreadsheet") {
		return isEditableSpreadsheetExtension(extensionOf(driveItemName(base)))
	}

	// A Word document edits on its pages: a document or template, macro-enabled or not (macros are kept byte for byte and never run; the writer
	// keeps the file's content type), an RTF document, or an OpenDocument text document or template (its mimetype kept).
	if (category === "docx") {
		return DOCX_EDITABLE_EXTENSIONS.has(extensionOf(driveItemName(base)))
	}

	// A deck, template or show (OOXML or OpenDocument) saves as itself; a 97–2003 deck only opens to be looked at.
	if (category === "presentation") {
		return isEditablePresentationExtension(extensionOf(driveItemName(base)))
	}

	// An image saves in place only in a format its name says the editor writes; by name alone, as a rename's
	// re-check must agree with the slot's pin without a probe. Other images edit into a copy (canEditImage).
	if (category === "image") {
		return inPlaceFormatByName(driveItemName(base)) !== null
	}

	// A video saves in place only as the ISO BMFF container its name says (MP4, QuickTime); others edit into an MP4
	// copy (canEditVideo).
	if (category === "video") {
		return inPlaceVideoContainerByName(driveItemName(base)) !== null
	}

	// Text edits as a whole buffer: never above the buffered cap (a larger file only ever opens read-only).
	return isTextCategory(category) && base.data.size <= TEXT_MAX_BYTES && !VIEW_ONLY_TEXT_EXTENSIONS.has(itemTypeExtension(item))
}

// Whether the preview offers the image editor: any decodable still the user owns, saved in place or, for a format
// the editor cannot write, as a copy beside it. Never an SVG (markup, not pixels) or a camera RAW.
export function canEditImage(item: DriveItem, variant: DriveVariant): boolean {
	if (!ownsWritableFile(item, variant)) {
		return false
	}

	const base = asDirectoryOrFile(item)

	if (base.type !== "file" || base.data.undecryptable || previewType(item) !== "image") {
		return false
	}

	return IMAGE_FORMATS.get(itemTypeExtension(item))?.editable === true && base.data.decryptedMeta?.mime !== "image/svg+xml"
}

// Whether the PDF tools may change this file: a decryptable PDF in the user's own drive no larger than `maxBytes`
// (the engine's edit limit for this device, passed in so this module stays free of the engine).
export function canEditPdf(item: DriveItem, variant: DriveVariant, maxBytes: number): boolean {
	return pdfEditable(item, variant) && !pdfOverEditLimit(item, maxBytes)
}

// A PDF the tools would edit but for its size: the "too large to edit" notice instead of an unexplained gate.
export function pdfTooLargeToEdit(item: DriveItem, variant: DriveVariant, maxBytes: number): boolean {
	return pdfEditable(item, variant) && pdfOverEditLimit(item, maxBytes)
}

// PDF-compatible Illustrator files open in the PDF viewer, but a save through the PDF tools would drop the Illustrator
// data they carry beside the PDF: view only.
const VIEW_ONLY_PDF_EXTENSIONS: ReadonlySet<string> = new Set(["ai"])

// A file the PDF viewer shows that no PDF tool ever edits, wherever it is: the viewer offers it no tools at all.
export function isViewOnlyPdf(item: DriveItem): boolean {
	const base = asDirectoryOrFile(item)

	return base.type === "file" && VIEW_ONLY_PDF_EXTENSIONS.has(extensionOf(driveItemName(base)))
}

function pdfEditable(item: DriveItem, variant: DriveVariant): boolean {
	const base = asDirectoryOrFile(item)

	return (
		ownsWritableFile(item, variant) &&
		base.type === "file" &&
		!base.data.undecryptable &&
		previewType(item) === "pdf" &&
		!isViewOnlyPdf(item)
	)
}

function pdfOverEditLimit(item: DriveItem, maxBytes: number): boolean {
	const base = asDirectoryOrFile(item)

	return base.type === "file" && Number(base.data.size) > maxBytes
}

// Containers the video editor reads (its export demuxes them): MP4 and QuickTime, Matroska and WebM, MPEG-TS, 3GPP.
// Never AVI, WMV or FLV: nothing reads them, so nothing could be exported.
const VIDEO_EDIT_EXTENSIONS: ReadonlySet<string> = new Set(
	[...VIDEO_CONTAINERS].filter(([, row]) => row.editorReads).map(([extension]) => extension)
)

// Whether the preview offers the video editor: a video the user owns (ownsWritableFile) in a container the export
// reads, saved in place as MP4/MOV or as an MP4 copy beside it; never an undecryptable file. Whether this browser can
// show its frames is the editor's own check.
export function canEditVideo(item: DriveItem, variant: DriveVariant): boolean {
	if (!ownsWritableFile(item, variant)) {
		return false
	}

	const base = asDirectoryOrFile(item)

	if (base.type !== "file" || base.data.undecryptable || previewType(item) !== "video") {
		return false
	}

	return VIDEO_EDIT_EXTENSIONS.has(extensionOf(driveItemName(base)))
}

// Whether the preview is text an editor holds as a string (a line diff can compare two versions of it).
export function isTextCategory(category: PreviewCategory): boolean {
	return CATEGORY_POLICY[category].editsAsText
}

// Injected collaborators so a save attempt is unit-testable without a worker or a query client —
// mirrors RunUploadDeps (features/drive/lib/upload.ts)/CreateDirectoryDeps (createDirectory.ts). `patchListing`
// matches driveListingQueryUpdate's own (parentUuid, updater) shape (queries/drive.ts) rather than the
// global fan-out variant: a save never changes the item's parent, so exactly one listing can ever gain
// or lose a row from it — the single-parent patch is the one that can never leak a phantom row into an
// unrelated, already-cached listing (see upsertDriveItem's own unconditional-append behavior).
// The new file's times, and that the file's own embedded dates (an image's Exif, a video's metadata) must not replace
// them.
export interface UploadTimes {
	created?: bigint
	modified?: bigint
	noExifOverride?: boolean
}

export interface PreviewSaveDeps {
	uploadFileBytes: (parentUuid: string | null, data: Uint8Array, name: string, mime: string, options: UploadTimes) => Promise<SdkFile>
	// A save streamed over a port (a presentation's: the worker writes, the SDK worker uploads as it reads).
	uploadFileFromPort?: (
		parentUuid: string | null,
		port: MessagePort,
		name: string,
		mime: string,
		options: UploadTimes & { size?: number; transferId?: string; fileTurn?: boolean }
	) => Promise<SdkFile>
	// A Blob the SDK worker streams itself (an edited image): the Blob crosses by reference, its bytes are never copied here.
	uploadFileBlob?: (parentUuid: string | null, blob: Blob, name: string, mime: string, options: UploadTimes) => Promise<SdkFile>
	// A JPEG only turned or flipped: `file` streamed back with its Exif Orientation rewritten (sdk.worker.ts's
	// rewriteJpegOrientation), never re-encoded.
	rewriteOrientation?: (
		file: SdkFile,
		orientation: Orientation,
		parentUuid: string | null,
		name: string,
		mime: string,
		options: UploadTimes
	) => Promise<SdkFile>
	// `writeNow`: the listing reaches disk at once, not after its patches pause (a reload right after a save
	// would otherwise restore the row naming the version it replaced).
	patchListing: (parentUuid: string | null, updater: (items: DriveItem[]) => DriveItem[], options: { readonly writeNow: boolean }) => void
	// The storage pre-flight; left out, the account's (checkUploadQuota). Every save, copy and converted copy runs
	// through here, so this is the one place it is made.
	checkQuota?: (neededBytes: bigint) => Promise<QuotaVerdict>
	// The user's own file by uuid, how a file shared out on its own finds its directory as it saves (ownFileOf); left
	// out, the SDK worker's.
	getFile?: (uuid: string) => Promise<SdkFile | undefined>
	// The account's own root uuid — a real Dir.parent is never null (see sdk.worker.ts's own
	// ListDirectoryTarget comment), so a root-level item's parent must collapse back to the `null`
	// sentinel before it can resolve worker-side (resolveNormalDirParent) or key the right listing.
	rootUuid: string
}

function dropUuid(items: DriveItem[], uuid: string): DriveItem[] {
	return items.filter(existing => existing.data.uuid !== uuid)
}

// One save attempt: encode the edited buffer, transfer it into the worker's whole-buffer uploadFileBytes
// op (never cloned), then patch the item's own listing for the ROTATED uuid a content change always
// produces — mirrors restoreVersion's identical uuid-rotation reconcile (features/drive/lib/actions.ts):
// upsertDriveItem's name-collision dedup already drops the stale row (same parent, same name), and the
// explicit dropUuid below is the same defense-in-depth restoreVersion applies for a row whose meta
// isn't decodable enough to match on name alone. Never throws — a worker rejection comes back as an
// error outcome; the caller (previewOverlay.tsx) degrades the editor to read-only ONLY for the one
// class isUnresolvableParentError below identifies (e.g. the containing directory was deleted from
// another session mid-edit) — retrying against a parent that will only ever fail again is pointless
// (mobile parity). Every other rejection leaves the buffer editable for a retry.
//
// `asNewFile` writes the buffer beside the file under that name instead (a copy of unsaved edits the
// file itself moved on from, or of a file deleted meanwhile), leaving the file's own row alone. The name
// must be free: the same upload onto a taken name would make a new version of that file.
// What a save uploads: text, bytes, a port a worker writes the file to (never held whole on the page), a Blob, or the
// file itself with a new Exif Orientation. A port's `size` is exact (the SDK sizes its buffers by it); `quotaBytes`
// only sizes the storage pre-flight for a port whose size is not known before it is written (an estimate, never
// handed to the upload). `transferId`: the upload runs as that transfer row's (progress, cancel, pause). `fileTurn`
// (with a transferId): in the desktop app the upload waits for its turn among the host's files at once (a video
// export; an editor's save the user waits on takes none).
export type PreviewSaveContent =
	| string
	| Uint8Array
	| {
			readonly port: MessagePort
			readonly size?: number
			readonly quotaBytes?: number
			readonly transferId?: string
			readonly fileTurn?: boolean
	  }
	| { readonly blob: Blob }
	| { readonly orientation: Orientation }

// `times`: the new file's; left out, a save over the file keeps the original's creation time (editedSaveTimes) and a
// copy takes its upload's. Embedded dates never override the times given.
// `mime`: instead of the file's own, "" letting the SDK take it from the name (a copy in another format).
export async function runPreviewSave(
	deps: PreviewSaveDeps,
	args: {
		item: DriveItem
		content: PreviewSaveContent
		asNewFile?: string
		times?: { created?: bigint; modified?: bigint }
		mime?: string
	}
): Promise<ActionOutcome<DriveItem>> {
	const { item, content, asNewFile } = args
	const base = asDirectoryOrFile(item)

	if (base.type !== "file") {
		// Unreachable in practice — isEditable already excludes every non-file arm — kept so the
		// narrow below (decryptedMeta.mime is file-arm-only) type-checks without a non-null assertion.
		return { status: "error", dto: plainErrorDTO("runPreviewSave: not a file") }
	}

	const name = asNewFile ?? driveItemName(base)
	const mime = args.mime ?? base.data.decryptedMeta?.mime ?? ""
	const times = args.times ?? (asNewFile === undefined ? editedSaveTimes(item, Date.now()) : undefined)
	const options: UploadTimes = times === undefined ? {} : { ...times, noExifOverride: true }

	// Encoded once: the pre-flight and the upload both need the bytes.
	const body = typeof content === "string" ? new TextEncoder().encode(content) : content
	const needed = neededBytes(body, base.data)

	if (needed !== null) {
		const verdict = await (deps.checkQuota ?? checkUploadQuota)(needed)

		if (verdict.status === "exceeds") {
			// The writer on the port's other end waits for a pull with no timeout: a bare close() would leave it (and every
			// request queued behind it in its worker) blocked.
			if (!(body instanceof Uint8Array) && "port" in body) {
				abortSavePort(body.port, "upload")
			}

			// Tagged as the server's refusal so callers treat both alike; the buffer stays dirty for a retry.
			return { status: "error", dto: plainErrorDTO(quotaExceededMessage(verdict), "MaxStorageReached") }
		}
	}

	let own: DriveItem | undefined
	let lookupError: ErrorDTO | null = null
	try {
		own = await withOwnDirectory(item, deps.getFile)
	} catch (e) {
		lookupError = asErrorDTO(e)
	}

	const file = own === undefined ? undefined : asDirectoryOrFile(own)

	if (file?.type !== "file") {
		// Nothing reads the port yet: its writer is released as the quota refusal releases it.
		if (!(body instanceof Uint8Array) && "port" in body) {
			abortSavePort(body.port, "upload")
		}

		return { status: "error", dto: lookupError ?? directoryGoneDTO(base.data.uuid) }
	}

	// Root-sentinel collapse inlined: the one-line uuid compare is all normalizeParentUuid (queries/drive.ts) does.
	const targetParent = file.data.parent === deps.rootUuid ? null : file.data.parent
	let uploaded: SdkFile
	try {
		uploaded = await runOp(upload(deps, file.data, targetParent, body, name, mime, options))
	} catch (e) {
		return { status: "error", dto: asErrorDTO(e) }
	}

	const newItem = narrowItem(uploaded)
	const oldUuid = base.data.uuid

	deps.patchListing(
		targetParent,
		prev => (asNewFile === undefined ? dropUuid(upsertDriveItem(prev, newItem), oldUuid) : upsertDriveItem(prev, newItem)),
		{ writeNow: true }
	)

	return { status: "success", item: newItem }
}

// The file a save writes over or beside, with its directory: the item itself, but for a file shared out on its own
// (its listing's SharedFile names no directory) the user's file, looked up once as it saves and never kept. Undefined
// when it is gone. A caller that needs the directory before runPreviewSave (a copy's free name) passes on what this
// returned, so the lookup is never made twice. `getFile`: left out, the SDK worker's.
export async function withOwnDirectory(
	item: DriveItem,
	getFile?: (uuid: string) => Promise<SdkFile | undefined>
): Promise<DriveItem | undefined> {
	if (!isSharedRootDriveItem(item)) {
		return item
	}

	const found = await (getFile === undefined ? sdkApi.getFile(item.data.uuid) : getFile(item.data.uuid))

	return found === undefined ? undefined : narrowItem(outOfTrash(found))
}

// `file` in the directory it was in before it was trashed: deleted elsewhere, or replaced by a save elsewhere on a drive
// without versioning. The trash takes no upload.
export function outOfTrash(file: SdkFile): SdkFile {
	const { trashedFrom, ...rest } = file

	return file.parent === "trash" && trashedFrom !== undefined ? { ...rest, parent: trashedFrom } : file
}

// A file gone before its save found its directory: the unresolvable-parent class (isUnresolvableParentError), so the
// editor goes read-only rather than offering a retry that can only fail again.
export function directoryGoneDTO(fileUuid: string): ErrorDTO {
	return plainErrorDTO(`${PARENT_NOT_FOUND_PREFIX}${fileUuid}`)
}

// What a save adds to the account: the bytes, the Blob, or for an Orientation rewrite the file itself (only its head
// changes). Null when not known up front (a port without a stated size): the server decides then.
function neededBytes(content: Exclude<PreviewSaveContent, string>, file: SdkFile): bigint | null {
	if (content instanceof Uint8Array) {
		return BigInt(content.byteLength)
	}

	if ("blob" in content) {
		return BigInt(content.blob.size)
	}

	if ("orientation" in content) {
		return file.size
	}

	const size = content.size ?? (content.quotaBytes === undefined ? undefined : Math.ceil(content.quotaBytes))

	return size === undefined ? null : BigInt(size)
}

function upload(
	deps: PreviewSaveDeps,
	file: SdkFile,
	parent: string | null,
	content: Exclude<PreviewSaveContent, string>,
	name: string,
	mime: string,
	options: UploadTimes
): Promise<SdkFile> {
	if (content instanceof Uint8Array) {
		return deps.uploadFileBytes(parent, Comlink.transfer(content, [content.buffer]), name, mime, options)
	}

	if ("blob" in content) {
		return deps.uploadFileBlob === undefined
			? Promise.reject(new Error("runPreviewSave: no blob upload"))
			: deps.uploadFileBlob(parent, content.blob, name, mime, options)
	}

	if ("orientation" in content) {
		return deps.rewriteOrientation === undefined
			? Promise.reject(new Error("runPreviewSave: no orientation rewrite"))
			: deps.rewriteOrientation(file, content.orientation, parent, name, mime, options)
	}

	if (deps.uploadFileFromPort === undefined) {
		abortSavePort(content.port, "upload")

		return Promise.reject(new Error("runPreviewSave: no port upload"))
	}

	return deps.uploadFileFromPort(parent, Comlink.transfer(content.port, [content.port]), name, mime, {
		...options,
		...(content.size === undefined ? {} : { size: content.size }),
		...(content.transferId === undefined ? {} : { transferId: content.transferId }),
		...(content.fileTurn === true ? { fileTurn: true } : {})
	})
}

// The storage refusal a port save's upload already answered, for a save its writer then reported refused: the quota
// pre-flight aborts the port, so the writer's refusal follows the upload's and the user is told the quota, not a
// generic failure. Never waits: an upload still running (its reader missed the abort) answers null.
export async function settledStorageRefusal(upload: Promise<ActionOutcome<DriveItem>>): Promise<ErrorDTO | null> {
	// An already settled upload wins the race (its reaction is queued first).
	const settled = await Promise.race([upload, Promise.resolve(null)]).catch(() => null)

	return settled?.status === "error" && settled.dto.kind === "MaxStorageReached" ? settled.dto : null
}

// An edited image as the remote-change dialog's "save mine as new" writes it. `extension`: the format it was written in
// when that is not the original's (a copy-only format), so the new file is named for it; null keeps the name's.
export interface ImageSaveEdits {
	readonly kind: "blob"
	readonly blob: Blob
	readonly extension: string | null
}

// The times an edited file is saved with, as a new version or a copy: created stays the
// original's (its own, else the capture time the Photos timeline sorts it by), modified is now. Passed as
// runPreviewSave's `times`, which also keeps the edit's embedded dates (an encoder's "now") from replacing them.
export function editedSaveTimes(item: DriveItem, now: number): { created: bigint; modified: bigint } {
	const modified = BigInt(Math.floor(now))

	if (item.type !== "file") {
		const base = asDirectoryOrFile(item)

		return { created: base.type === "file" ? (base.data.decryptedMeta?.created ?? base.data.timestamp) : modified, modified }
	}

	return { created: item.data.decryptedMeta?.created ?? BigInt(Math.floor(captureTimestamp(item))), modified }
}

// A presentation save as the overlay drives it (the editor's presentationRef makes one per save): the session writes
// to one end of a channel while the SDK worker uploads from the other. `result` is the session's answer (it waits for
// the upload to say whether it made the file); once the upload made `file`, commit() moves the session onto it,
// answering whether edits made meanwhile leave it dirty. A written save must be committed: the session holds its
// reads of the old file (which a drive without versioning deletes) until then.
export interface PresentationSaveEdits {
	readonly kind: "port"
	// The upload's end of the channel: handed to the upload only once `announced` is true.
	readonly port: MessagePort
	// The session is going to write (true), or ended first with nothing to upload (false: unchanged, refused), so no
	// upload is opened at all.
	readonly announced: Promise<boolean>
	readonly result: Promise<SaveResult>
	commit(file: DriveItem): Promise<{ readonly dirty: boolean }>
	// The written file did not become the new version though it was written (a copy was made of it instead, or the
	// upload failed past the session's part): a session that holds it until commit lets it go.
	abandon?(): Promise<void>
	// The file's exact size, when the writer knows it before the upload starts (a PDF, written whole first).
	readonly size?: number
	// The new version's times (an edited PDF keeps the original's creation time, editedSaveTimes).
	readonly times?: { readonly created: bigint; readonly modified: bigint }
}

// What the user is told when the session refuses a save: the presentation's own reasons, else the editors' common one.
export function presentationSaveRefusalKey(reason: Extract<SaveResult, { kind: "refused" }>["reason"]): PreviewKey {
	switch (reason) {
		case "proofFailed":
			return "previewPptxSaveRefusedCheck"
		case "notImplemented":
		case "unsupported":
			return "previewPptxSaveRefusedUnsupported"
		case "stale":
			return "previewPptxSaveRefusedStale"
		default:
			return "previewSaveFailed"
	}
}

export type PresentationSaveSource = (options: { auto: boolean }) => Promise<PresentationSaveEdits | null>

// The session calls a save needs (the editor's PresentationClient).
export interface PresentationSaveSession {
	save(options: { readonly reason: "user" | "auto"; readonly port: PortLike }): Promise<SaveResult>
	commitSaved(options: {
		readonly file: DriveFileRef
		readonly port: PortLike
		readonly size: number
		readonly revision: number
	}): Promise<{ readonly dirty: boolean }>
}

// Starts one save of `session` (what an editor's presentationRef returns). `openRangePort` serves the saved file's
// ranges on a port (sdkApi.openRangePort), which the session reads from once it is committed.
export function presentationSaveEdits(
	session: PresentationSaveSession,
	openRangePort: (port: MessagePort, file: DriveItem) => void,
	auto: boolean
): PresentationSaveEdits {
	const channel = new MessageChannel()
	// Listening before the session can say anything.
	const announced = savePortAnnounced(channel.port2)
	const result = session.save({ reason: auto ? "auto" : "user", port: channel.port1 })

	return {
		kind: "port",
		port: channel.port2,
		announced,
		result,
		async commit(file) {
			const answer = await result

			if (answer.kind !== "written") {
				throw new Error(`commit of a save that was not written (${answer.kind})`)
			}

			const range = new MessageChannel()
			const saved = asDirectoryOrFile(file)

			openRangePort(range.port2, file)

			return session.commitSaved({
				file: { uuid: saved.data.uuid, name: driveItemName(saved) },
				port: range.port1,
				size: Number(saved.data.size),
				revision: answer.revision
			})
		}
	}
}

// True for the one save-failure class where retrying is pointless — resolveNormalDirParent's own
// thrown message (sdk.worker.ts, PARENT_NOT_FOUND_PREFIX) when the file's own parent directory no
// longer exists (deleted from another session mid-edit, etc.). Every other failure (network blip,
// quota, a transient SDK error) is worth letting the user retry — previewOverlay.tsx's performSave
// reserves its read-only lockdown for this class alone.
export function isUnresolvableParentError(dto: ErrorDTO): boolean {
	return dto.species === "plain" && dto.message.startsWith(PARENT_NOT_FOUND_PREFIX)
}
