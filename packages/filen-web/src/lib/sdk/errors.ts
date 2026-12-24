import { errorMessage } from "@filen/shared"

// Two error species cross the worker boundary: plain `Error` (from wasm-bindgen marshalling /
// JS) and the SDK's `FilenSdkError` (`kind`/`message` getters + accessor METHODS). `FilenSdkError` clones
// HOLLOW across postMessage (its data lives behind a wasm pointer), so every error must be
// extracted to this plain, structured-clone-safe DTO BEFORE it crosses Comlink. i18n mapping of
// `kind` lives main-thread; this module stays worker-safe (no DOM, no i18n).

export interface ErrorDTO {
	species: "sdk" | "plain"
	kind?: string
	label: string
	message: string
	innerMessage?: string
	serverMessage?: string
	serverCode?: string
}

// LABEL-FIRST: the most user-meaningful string wins — the server's own message,
// else the inner detail, else the outer message.
export function labelFirst(dto: ErrorDTO): string {
	return dto.serverMessage ?? dto.innerMessage ?? dto.message
}

// Free text an error carries (an SDK, browser or host message) can name local paths, request URLs with their query,
// emails, item uuids or file names. Logs keep its shape without them. Regex redaction of free text cannot be complete,
// so a server message, a fixed text per server code, is dropped whenever the code is there (errorLogText).
const LOG_TEXT_SCAN_MAX = 2000
const LOG_TEXT_MAX = 300
// A file name's extension: a letter, then up to seven letters or digits, not followed by more of a name, path or host.
const EXTENSION = String.raw`\.[a-z][\da-z]{0,7}(?![\w./\\-])`
const LOG_REDACTIONS: readonly (readonly [RegExp, string])[] = [
	// The request a failure was for, to the end: its URL may hold parentheses.
	[/ ?for url \(.*$/su, ""],
	// Local paths run to the end of the line or the next quote: their names may hold spaces.
	[/\bfile:[^\n"'`]*/giu, "[path]"],
	[/\b[a-z][\d+.a-z-]*:\/\/[^\s"'`<>]+/giu, "[url]"],
	[/"[^"\n]*"/gu, '"…"'],
	[/`[^`\n]*`/gu, "`…`"],
	[new RegExp(String.raw`'[^'\n]*(?:[/\\@]|${EXTENSION}(?='))[^'\n]*'`, "giu"), "'…'"],
	[/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, "[email]"],
	[/(^|[\s(=:,[])(?:~[/\\]|\/|[a-z]:[/\\]|\\\\)[^\n"'`]*/giu, "$1[path]"],
	[/([?&][^\s"'`#&=]+)=[^\s"'`#&]*/gu, "$1=…"],
	[/\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/giu, "[uuid]"],
	// A name after the word that introduces it, spaces included, then any other name-like token.
	[
		new RegExp(
			String.raw`\b(files?|directory|folder|dir|item|named?)\s+(?:[^\s"'\x60]+\s+){0,6}?[^\s/\\"'\x60()<>[\]]+${EXTENSION}`,
			"giu"
		),
		"$1 [name]"
	],
	[new RegExp(String.raw`[^\s/\\"'\x60()<>[\]]+${EXTENSION}`, "giu"), "[name]"]
]

export function redactLogText(text: string): string {
	// Capped first: every pattern then runs over a bounded string.
	let out = text.slice(0, LOG_TEXT_SCAN_MAX)

	for (const [pattern, replacement] of LOG_REDACTIONS) {
		out = out.replace(pattern, replacement)
	}

	return out.length > LOG_TEXT_MAX ? `${out.slice(0, LOG_TEXT_MAX)}…` : out
}

// One compact, redacted line for the logs: kind, message, the inner detail and the server's code (its message only
// when it has none). log.ts writes an Error and a live SDK error this way by itself, a plain DTO as JSON.
export function errorLogText(dto: ErrorDTO): string {
	let text = `${dto.kind ?? dto.species}: ${redactLogText(dto.message)}`

	if (dto.innerMessage !== undefined && dto.innerMessage !== dto.message) {
		text += ` (inner: ${redactLogText(dto.innerMessage)})`
	}

	if (dto.serverCode !== undefined) {
		text += ` [server ${dto.serverCode}]`
	} else if (dto.serverMessage !== undefined) {
		text += ` [server: ${redactLogText(dto.serverMessage)}]`
	}

	return text
}

// The stable part of an error, for counting repeats: its kind and server code.
export function errorLogKey(dto: ErrorDTO): string {
	return dto.serverCode === undefined ? (dto.kind ?? dto.species) : `${dto.kind ?? dto.species}/${dto.serverCode}`
}

// Read a wasm accessor by name, a getter (FilenSdkError's `message`) or a method alike, tolerating a
// missing/throwing accessor and empty strings (a hollow clone's accessors are gone entirely).
function readAccessor(o: object, m: string): string | undefined {
	try {
		const accessor = (o as Record<string, unknown>)[m]
		const v = typeof accessor === "function" ? (accessor as () => unknown).call(o) : accessor
		return typeof v === "string" && v !== "" ? v : undefined
	} catch {
		return undefined
	}
}

// SDK errors are detected by DUCK-TYPING the wasm surface, never by class name: the sdk-rs glue
// class is minified to a mangled identifier in the production worker bundle (and does NOT extend
// Error), so a `constructor.name` check misclassifies EVERY SDK error as plain. wasm-bindgen
// method/getter names survive minification, so probe them directly — a live FilenSdkError exposes a
// `kind` string getter plus a `server_message` accessor METHOD. A hollow structured clone (post-
// Comlink) has lost its prototype methods entirely, so it fails the method probe and correctly falls
// through to the "plain" branch; that loss is precisely what makes this check safe. The method probe
// runs first (a cheap lookup) so the `kind` getter is only ever invoked on a genuine SDK error.
export function isSdkError(e: unknown): e is { kind: string; server_message: () => unknown } {
	return (
		typeof e === "object" &&
		e !== null &&
		typeof (e as { server_message?: unknown }).server_message === "function" &&
		typeof (e as { kind?: unknown }).kind === "string"
	)
}

export function toErrorDTO(e: unknown): ErrorDTO {
	if (isSdkError(e)) {
		const message = readAccessor(e, "message") ?? (e instanceof Error ? e.message : "unknown SDK error")
		const innerMessage = readAccessor(e, "inner_message")
		const serverMessage = readAccessor(e, "server_message")
		const serverCode = readAccessor(e, "server_code")
		const dto: ErrorDTO = {
			species: "sdk",
			kind: e.kind,
			message,
			...(innerMessage !== undefined ? { innerMessage } : {}),
			...(serverMessage !== undefined ? { serverMessage } : {}),
			...(serverCode !== undefined ? { serverCode } : {}),
			label: ""
		}
		dto.label = labelFirst(dto)
		return dto
	}
	const message = errorMessage(e)
	// A custom Error subclass's own `.name` is the only identity that can survive this boundary — its
	// class/prototype never does (sdk.worker.ts's Comlink.expose proxy structured-clones every thrown
	// value into a plain object before it ever reaches Comlink's own — separately lossy — Error
	// handling, so `instanceof`/constructor checks are unavailable to any main-thread catch regardless
	// of which layer is asked). Carrying a meaningful `.name` through as `kind` lets a caller
	// discriminate a specific plain-Error case the same way it already would an SDK error's own `kind`,
	// without matching on message text. The default, unset `.name` ("Error") carries no information and
	// is excluded so it doesn't masquerade as a real kind.
	const kind = e instanceof Error && e.name !== "" && e.name !== "Error" ? e.name : undefined
	return plainErrorDTO(message, kind)
}

// A locally generated (non-SDK) error: the message is its own label.
export function plainErrorDTO(message: string, kind?: string): ErrorDTO {
	return { species: "plain", message, label: message, ...(kind !== undefined ? { kind } : {}) }
}

// Canonical entry point for an UNKNOWN rejection. The SDK worker's Comlink boundary already throws a
// plain, structured-clone-safe ErrorDTO, so those pass through untouched — re-running toErrorDTO on
// one would misclassify it as plain garbage (`String(dto)` → "[object Object]"). Everything else (a
// live SDK error, a raw Error, a transport failure that never crossed the boundary) is normalized.
function isErrorDTO(value: unknown): value is ErrorDTO {
	return typeof value === "object" && value !== null && "species" in value && "label" in value
}

export function asErrorDTO(e: unknown): ErrorDTO {
	// Read by shape, not class: an ErrorWithDTO from another module instance carries the same dto.
	if (e instanceof Error && "dto" in e && isErrorDTO(e.dto)) {
		return e.dto
	}

	return isErrorDTO(e) ? e : toErrorDTO(e)
}

// An Error carrying a DTO built elsewhere (the service worker's report of a download it streamed), for a
// rejection that has to be an Error but must reach the UI as that DTO, kind and label intact.
export class ErrorWithDTO extends Error {
	public readonly dto: ErrorDTO

	public constructor(dto: ErrorDTO) {
		super(dto.message)
		this.name = dto.kind ?? "Error"
		this.dto = dto
	}
}

// The kind of a download refused on a page the service worker does not control (saveDownload.ts's
// assertSwControlled), labelled in the "errors" catalog so every download path tells the user alike.
export const DOWNLOAD_NEEDS_RELOAD = "DownloadNeedsReload"

// The kind of a streamed download the service worker no longer knows (it restarted between the registration and
// the page's watch message), reported by its download reporter; labelled in the "errors" catalog.
export const DOWNLOAD_GONE = "DownloadGone"

// The kind of a streamed download that stopped reporting progress (saveDownload.ts's stall timer); labelled in the
// "errors" catalog.
export const DOWNLOAD_STALLED = "DownloadStalled"

// The kind of a download the service worker could not take on (none is active, it did not answer, or it refused
// the request: saveDownload.ts's sendToSw and activeServiceWorker); labelled in the "errors" catalog.
export const DOWNLOAD_WORKER_UNAVAILABLE = "DownloadWorkerUnavailable"

// The kind of a download the browser could not write into the file the user picked (File System Access: the file
// changed on disk, was removed, or its disk is full); saveDownload.ts's writeToPickedFile. Labelled in the "errors"
// catalog.
export const DOWNLOAD_SAVE_FAILED = "DownloadSaveFailed"

// The label kind of a server refusal because the name is taken in the target directory (a move, rename, restore or
// upload); the server says so only by its code, which isNameTakenError reads. Labelled in the "errors" catalog.
export const NAME_TAKEN = "NameTaken"

const NAME_TAKEN_SERVER_CODES: ReadonlySet<string> = new Set([
	"file_with_same_name_exists_in_parent",
	"file_with_same_name_exists_at_destination",
	"file_with_name_already_exists_at_destination",
	"folder_with_same_name_exists_at_destination",
	"folder_with_name_already_exists_at_destination",
	"folder_with_name_exists_in_parent",
	"dir_with_name_already_exists_at_destination"
])

export function isNameTakenError(dto: ErrorDTO): boolean {
	return dto.serverCode !== undefined && NAME_TAKEN_SERVER_CODES.has(dto.serverCode)
}

// resolveNormalDirParent's own thrown message (sdk.worker.ts) when a create/move/save target's parent
// directory no longer exists: the one signal main-thread logic needs out of a worker throw's otherwise-opaque
// plain Error (previewSave.logic.ts's isUnresolvableParentError). Not an error-kind entry: a plain Error has no
// `kind`, only this literal `message` prefix to match.
export const PARENT_NOT_FOUND_PREFIX = "parent directory not found: "

// listDirectory's own thrown message (sdk.worker.ts, `kind: "uuid"` branch) when the uuid a caller
// asked to browse into no longer resolves: the signal photos' root-gone detection keys off of (a
// saved root directory that was trashed/deleted elsewhere), same message-prefix convention as
// PARENT_NOT_FOUND_PREFIX.
export const DIRECTORY_NOT_FOUND_PREFIX = "directory not found: "

// The worker's name for a shared directory its share chain no longer reaches (unshared, or gone with its share).
export const SHARED_DIRECTORY_NOT_FOUND = "SharedDirectoryNotFound"

// A server code saying a directory or a link's directory is not found (folder_not_found and the link endpoints' own),
// never another resource's (api_key_not_found is an auth failure).
const DIRECTORY_GONE_CODE = /^(?:folder|dir|directory|link)[a-z_]*_not_found$/u

// A directory's listing failed because the directory is not there to list: deleted, trashed, unshared, or out of a
// link. Not a failure a retry fixes.
export function isDirectoryGoneError(dto: ErrorDTO): boolean {
	return (
		dto.kind === "FolderNotFound" ||
		dto.kind === SHARED_DIRECTORY_NOT_FOUND ||
		(dto.serverCode !== undefined && DIRECTORY_GONE_CODE.test(dto.serverCode))
	)
}

// A recursive listing of an own-drive directory failed because the directory is deleted or in the trash: the worker
// could not resolve it, or held it from before (its directory cache follows no trash, move or delete made elsewhere)
// and the server refused it.
export function isOwnDirectoryGoneError(dto: ErrorDTO): boolean {
	return (
		dto.kind === "FolderNotFound" ||
		dto.serverCode === "folder_not_found" ||
		dto.serverCode === "folder_inside_trash" ||
		(dto.species === "plain" && dto.message.startsWith(DIRECTORY_NOT_FOUND_PREFIX))
	)
}
