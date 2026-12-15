import { type } from "arktype"
import { pinned, tagged } from "../../../shared/schema.ts"

// The Cloud Files helper's stdio protocol (filen-rs, crate filen-cloud-files, src/helper/protocol): one UTF-8 JSON object
// per line, requests on the helper's stdin, replies and events on its stdout. A request is `{"t":<name>,"id",...fields}`,
// a reply `{"t":"reply","id","ok":true,"value"}` or `{"t":"reply","id","ok":false,"error":{"code","message"}}`; every
// other line is an event. Both sides refuse unknown fields, so any change to a message bumps the version, but for an
// optional request field the helper takes with a reply field it sends only to a parent that sent it (register's
// displayName, iconPath and iconIndex, and `branded`; register's explorerCommands, which no reply field answers;
// unregister's `hold`, and the phase `held` and listRoots' `held` that only a root it held reports), and for a request
// only a parent that knows it sends (identify; abandon, whose reply alone carries `abandoned` and the error notHeld). A
// helper that predates hold answers an unregister with `hold` invalidMessage and an abandon unknownMessage, changing
// nothing either way. `network` and `maxConcurrentFiles` too are only sent by a parent that knows them; an older helper
// answers them unknownMessage.
export const CLOUD_FILES_PROTOCOL = 1

// The longest line main reads from the helper, in bytes. The helper's longest is far shorter: its lists stop at 1000
// entries.
export const MAX_OUT_LINE_BYTES = 16 * 1024 * 1024

// The longest line the helper reads, in bytes, its newline excluded; a longer one is refused there.
export const MAX_IN_LINE_BYTES = 4 * 1024 * 1024

// The largest AuthFile the helper takes, in bytes, as the macOS extension's.
export const MAX_AUTH_JSON_BYTES = 1024 * 1024

// The largest request id: the largest integer a JavaScript number holds exactly.
export const MAX_REQUEST_ID = Number.MAX_SAFE_INTEGER

// The most entries one list in a helper line carries.
const MAX_LIST_ENTRIES = 1000

const U64_MAX = 18446744073709551615n

// A Filen user id as both sides spell it: 1 to 20 digits without a leading zero, at most 2^64 - 1.
export function isUserId(text: string): boolean {
	return /^[1-9]\d{0,19}$/.test(text) && BigInt(text) <= U64_MAX
}

// The longest display name the helper takes, in UTF-16 units.
const MAX_DISPLAY_NAME_UNITS = 255

// The longest icon path the helper takes, in UTF-16 units.
const MAX_ICON_PATH_UNITS = 1024

// Whether `text` holds a C0 or C1 control character, as the helper counts them.
function hasControl(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index)

		if (unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f)) {
			return true
		}
	}

	return false
}

// Why the helper refuses `name` as a register's displayName (filen-cloud-files' branding::DisplayName), null when it
// takes it: 1 to 255 UTF-16 units, no control character, no leading or trailing whitespace, no `%`, no leading `@`.
export function displayNameProblem(name: string): string | null {
	return labelProblem(name)
}

// Why the helper refuses `label` as one of explorerCommands' labels (branding::CommandLabel), null when it takes it:
// the rule of a display name. The helper doubles a `&` itself, so a label goes as the user reads it.
export function commandLabelProblem(label: string): string | null {
	return labelProblem(label)
}

// The rule a display name and a command label share.
function labelProblem(name: string): string | null {
	if (name.length === 0 || name.length > MAX_DISPLAY_NAME_UNITS) {
		return "not 1 to 255 UTF-16 units"
	}

	if (hasControl(name)) {
		return "a control character"
	}

	if (name.trim() !== name) {
		return "leading or trailing whitespace"
	}

	if (name.includes("%")) {
		return "a %"
	}

	return name.startsWith("@") ? "a leading @" : null
}

// Why the helper refuses `file` as a register's iconPath (filen-cloud-files' branding::IconPath), null when it takes
// it: 1 to 1024 UTF-16 units, absolute on a drive letter (`X:\...`, no UNC or device path), no control character, `%`
// or `,`, ending in .ico, .exe or .dll. Whether the file is there is not the protocol's to check.
export function iconPathProblem(file: string): string | null {
	if (file.length === 0 || file.length > MAX_ICON_PATH_UNITS) {
		return "not 1 to 1024 UTF-16 units"
	}

	if (!/^[A-Za-z]:\\/.test(file)) {
		return "not an absolute path on a drive letter"
	}

	if (hasControl(file) || file.includes("%") || file.includes(",")) {
		return "a control character, a % or a comma"
	}

	// The extension of the last component, compared ignoring ASCII case only, as the helper does.
	const name = file.slice(file.lastIndexOf("\\") + 1)
	const dot = name.lastIndexOf(".")

	return dot !== -1 && /^(?:ico|exe|dll)$/i.test(name.slice(dot + 1)) ? null : "not an .ico, .exe or .dll"
}

// The longest app path the helper takes, in UTF-16 units.
const MAX_APP_PATH_UNITS = 1024

// Why the helper refuses `file` as explorerCommands' appPath (branding::AppPath), null when it takes it: 1 to 1024
// UTF-16 units, absolute on a drive letter (`X:\...`, no UNC or device path), no control character, `%`, `"` or `/`, no
// `.` or `..` component, ending in .exe in any case. File Explorer starts it quoted, the item's path after it.
export function appPathProblem(file: string): string | null {
	if (file.length === 0 || file.length > MAX_APP_PATH_UNITS) {
		return "not 1 to 1024 UTF-16 units"
	}

	if (!/^[A-Za-z]:\\/.test(file)) {
		return "not an absolute path on a drive letter"
	}

	if (hasControl(file) || /[%"/]/.test(file)) {
		return "a control character, a %, a quote or a /"
	}

	if (file.split("\\").some(component => component === "." || component === "..")) {
		return "a . or .. component"
	}

	const name = file.slice(file.lastIndexOf("\\") + 1)
	const dot = name.lastIndexOf(".")

	// Compared ignoring ASCII case only, as the helper does.
	return dot !== -1 && /^exe$/i.test(name.slice(dot + 1)) ? null : "not an .exe"
}

// The commands File Explorer's context menu offers on the root's items, which start `appPath`; a label left out is the
// helper's English one (the menu's, the display name).
export interface CloudFilesExplorerCommands {
	appPath: string
	menu?: string
	share?: string
	web?: string
	versions?: string
}

export type CloudFilesRequest =
	| {
			t: "register"
			root: string
			userId: string
			dataDir: string
			// What File Explorer shows for the root; without them, "Filen" and the system's cloud icon. iconIndex needs an
			// iconPath, and each passes displayNameProblem or iconPathProblem, which the helper refuses otherwise.
			displayName?: string
			iconPath?: string
			iconIndex?: number
			// File Explorer's context menu commands on the root's items; without them, the helper leaves any written before.
			// appPath passes appPathProblem and each label commandLabelProblem, which the helper refuses otherwise.
			explorerCommands?: CloudFilesExplorerCommands
	  }
	| { t: "setAuth"; userId: string; json: string }
	| { t: "clearAuth"; userId: string }
	// With `hold`, the root is held first and stays held unless the unregister succeeds: served with the session it had,
	// so its changes still go up, but every other process's download refused, nothing new placed, `identify` refused
	// (notServing). The hold survives the helper's restarts; only a setAuth of the same user and account, or an
	// unregister that succeeds, ends it. A held root whose changed files cannot all be fetched answers unsyncedChanges at
	// once, still served.
	| { t: "unregister"; userId: string; deleteHydrated: boolean; hold?: boolean }
	// Unregisters a held root although changed files are not all on disk and cannot be fetched: only on the user's
	// explicit request. Each such file is saved as far as it is on disk (zeros elsewhere) beside it as
	// `<name>.incomplete`, listed with its zero-filled ranges in a text file moved aside with the root; the rest as for
	// unregister. notHeld for a root that is not held.
	| { t: "abandon"; userId: string; deleteHydrated: boolean }
	| { t: "listRoots" }
	| { t: "getState" }
	| { t: "shutdown" }
	// The drive item at `path` in the served root, from its placeholder and the helper's cache only: nothing is
	// downloaded and the server is not asked. 1 to 32767 UTF-16 units without a NUL, which the helper refuses otherwise.
	| { t: "identify"; path: string }

export type CloudFilesOp = CloudFilesRequest["t"]

// Whether the device has a network interface, for the helper's transfers to wait while offline. The helper's reader
// answers it at once (value `{}`), never behind the request in hand, so it is sent outside the queue of requests.
export interface CloudFilesNetworkRequest {
	t: "network"
	online: boolean
}

// The files-at-once cap of the helper's transfers (0 = no cap; at most 2^32 - 1). Process-wide in the helper and not
// kept across its restarts, so it is sent after every hello; answered at once like `network`, outside the queue.
export interface CloudFilesMaxConcurrentFilesRequest {
	t: "maxConcurrentFiles"
	max: number
}

// The requests the helper's reader answers at once, outside the queue of requests: main never waits for their replies.
export type CloudFilesAdvisoryRequest = CloudFilesNetworkRequest | CloudFilesMaxConcurrentFilesRequest

// The value of a network or maxConcurrentFiles reply.
export const NETWORK_VALUE_SCHEMA = type({ "+": "reject" })

// `held`: a root an unregister with `hold` held, served to the helper's own uploads alone when it is served, registered
// and not served otherwise (pendingUploads null).
export type CloudFilesPhase = "idle" | "registered" | "serving" | "held" | "stopping"

// `reason` as the helper names it: modified, notUploaded, conflictCopy, unknownPlaceholder, unsupported, inUse,
// unrepresentableName, and incomplete for a copy an abandon made of a changed file not all on disk.
export interface CloudFilesKeptItem {
	path: string
	reason: string
}

// What an earlier unregister of the root kept that no reply main answered reported: the helper was killed before it
// could, or before main's next request. `id` names it, the same each time the helper reports it.
export interface CloudFilesKeptEarlier {
	id: string
	kept: CloudFilesKeptItem[]
	keptCount: number
	// Where it is; null when it is nowhere the helper knows of.
	keptIn: string | null
}

export interface CloudFilesUnregisterReport {
	unregistered: boolean
	deletedHydrated: number
	kept: CloudFilesKeptItem[]
	keptCount: number
	// The root renamed aside, or the root itself when it could not be; null when nothing stayed.
	keptIn: string | null
	rootRemoved: boolean
	keyDeleted: boolean
	dataDeleted: boolean
	// Names what `kept` and `keptCount` report, when anything was kept: a later reply may report it again.
	keptId?: string
	keptEarlier?: CloudFilesKeptEarlier[]
}

// A changed file not all on disk that an abandon saved as far as it was on disk: `path` the copy (`<name>.incomplete`
// beside `from`, or the name it was written under when it could not take that one), `size` the file's and the copy's
// bytes, `onDisk` how many of them are the user's data (the rest zeros), `modified` how many were written since it was
// last in sync. Paths below the root.
export interface CloudFilesIncompleteItem {
	path: string
	from: string
	size: number
	onDisk: number
	modified: number
}

// What an abandon gave up, beside what it kept: the first 1000 incomplete copies and their count, the text file below
// the root listing every copy's zero-filled ranges (null when there was none or it could not be written), how many
// clean files not all on disk the OS removed with the root, and how many local changes were not on the drive yet when
// serving stopped (null when not served or not known).
export interface CloudFilesAbandonReport {
	incomplete: CloudFilesIncompleteItem[]
	incompleteCount: number
	manifest: string | null
	dropped: number
	pendingOperations: number | null
}

// An abandon's reply: an unregister's, with `abandoned` only when this abandon saved the changes itself (one that only
// finished what an earlier one left reports its copies in `kept` or `keptEarlier`, reason incomplete).
export interface CloudFilesAbandonedReport extends CloudFilesUnregisterReport {
	abandoned?: CloudFilesAbandonReport
}

export interface CloudFilesRootEntry {
	userId: string
	root: string
	registered: boolean
	serving: boolean
	// Present (true) while the root is held (unregister's `hold`), served or not.
	held?: true
	// What unregisters of the root kept that no reply main answered reported, as in a register or unregister reply.
	keptEarlier?: CloudFilesKeptEarlier[]
}

export interface CloudFilesStateReport {
	state: CloudFilesPhase
	userId: string | null
	root: string | null
	watching: boolean
	pendingUploads: number | null
}

// The drive item an identify found. `uuid` is a file's current version; `parents` are the directories above the item,
// the drive's top first and the account's root left out (the web app's drive path), empty for the root itself.
export type CloudFilesIdentified =
	| { kind: "file"; uuid: string; stableUuid: string; parents: string[] }
	| { kind: "dir"; uuid: string; parents: string[] }
	// `parents` always empty.
	| { kind: "root"; uuid: string; parents: string[] }

// What each request's reply carries on success.
export interface CloudFilesOpValue {
	// `branded`, only when the register named a display name or an icon and the root is served: false when the helper
	// could not write File Explorer's entries for it (another Windows account may own them), so the root shows without
	// status icons and pin commands.
	// `held` for the root of this user that an unregister with `hold` held.
	register: { state: "registered" | "serving" | "held"; resumed: boolean; keptEarlier?: CloudFilesKeptEarlier[]; branded?: boolean }
	// `branded` as in register's, when this request started serving a root whose register named a branding.
	setAuth: { state: "serving"; adopted: boolean; branded?: boolean }
	clearAuth: { cleared: boolean }
	unregister: CloudFilesUnregisterReport
	abandon: CloudFilesAbandonedReport
	listRoots: { roots: CloudFilesRootEntry[] }
	getState: CloudFilesStateReport
	shutdown: Record<never, never>
	identify: CloudFilesIdentified
}

export interface CloudFilesReplyError {
	code: string
	message: string
}

export type CloudFilesActivityEntry = { kind: string; path: string; to?: string; failure?: string }

export type CloudFilesSkippedEntry =
	| { path: string; name: string | null; reason: string }
	| { dirUuid: string; name: string | null; reason: string }

// `brandingLeft`, present (true) only when an elevated run left what showed the root in File Explorer, which the helper's
// next run as the user clears.
export type CloudFilesUnregisterAllEntry =
	| { userId: string; root: string; keyLeft: boolean; brandingLeft?: true; ok: CloudFilesUnregisterReport }
	| { userId: string; root: string; keyLeft: boolean; brandingLeft?: true; error: CloudFilesReplyError }

// The helper's events: every line but hello, fatal and reply.
export type CloudFilesEvent =
	| { t: "status"; state: CloudFilesPhase; userId: string | null; root: string | null; watching: boolean }
	| { t: "activity"; entries: CloudFilesActivityEntry[]; dropped?: number }
	| { t: "conflict"; path: string; keptAs: string; kind: string }
	| { t: "skippedNames"; entries: CloudFilesSkippedEntry[]; dropped?: number }
	| { t: "pendingUploads"; count: number }
	| { t: "authRevoked"; userId: string }
	| { t: "protocolError"; code: string }
	| { t: "unregisterAll"; roots: CloudFilesUnregisterAllEntry[] }

export type CloudFilesMessage =
	| { t: "hello"; protocol: number; version?: string; build: number | null }
	| { t: "fatal"; code: string; message: string }
	| { t: "reply"; id: number; ok: true; value: unknown }
	| { t: "reply"; id: number; ok: false; error: CloudFilesReplyError }
	| CloudFilesEvent

// A code the helper names (an error, a fatal, an event's kind or reason): checked as a camelCase word, not against a
// closed list, so a code a newer helper adds reads as unknown instead of breaking every line.
const codeSchema = type(/^[a-z][A-Za-z]{0,63}$/)

const countSchema = type("0 <= number.integer <= 9007199254740991")

const userIdSchema = type("string").narrow(isUserId)

const noNul = (value: string): boolean => !value.includes("\0")

// A root or another absolute path, as Windows's long paths hold.
const pathSchema = type("0 < string <= 32767").narrow(noNul)

// A path below the root.
const relPathSchema = type("string <= 32767").narrow(noNul)

// The helper cuts a message at MAX_MESSAGE_CHARS characters (Unicode scalar values), up to twice as many UTF-16 units.
const MAX_MESSAGE_CHARS = 4096

function messageFits(message: string): boolean {
	if (message.length <= MAX_MESSAGE_CHARS) {
		return true
	}

	if (message.length > MAX_MESSAGE_CHARS * 2) {
		return false
	}

	// A surrogate pair is one character.
	let chars = message.length

	for (let index = 0; index < message.length - 1; index++) {
		const unit = message.charCodeAt(index)
		const next = message.charCodeAt(index + 1)

		if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			chars--
			index++
		}
	}

	return chars <= MAX_MESSAGE_CHARS
}

const messageSchema = type("string").narrow(messageFits)

const phaseSchema = pinned<CloudFilesPhase>()(type("'idle' | 'registered' | 'serving' | 'held' | 'stopping'"))

const replyErrorSchema = pinned<CloudFilesReplyError>()(type({ code: codeSchema, message: messageSchema, "+": "reject" }))

const keptItemsSchema = type({ path: relPathSchema, reason: codeSchema, "+": "reject" }).array().atMostLength(MAX_LIST_ENTRIES)

const keptIdSchema = type(/^[0-9a-f]{16}$/)

const keptEarlierSchema = pinned<CloudFilesKeptEarlier>()(
	type({ id: keptIdSchema, kept: keptItemsSchema, keptCount: countSchema, keptIn: pathSchema.or("null"), "+": "reject" })
)

const unregisterReportFields = {
	unregistered: "boolean",
	deletedHydrated: countSchema,
	kept: keptItemsSchema,
	keptCount: countSchema,
	keptIn: pathSchema.or("null"),
	rootRemoved: "boolean",
	keyDeleted: "boolean",
	dataDeleted: "boolean",
	"keptId?": keptIdSchema,
	"keptEarlier?": keptEarlierSchema.array().atMostLength(MAX_LIST_ENTRIES),
	"+": "reject"
} as const

const unregisterReportSchema = pinned<CloudFilesUnregisterReport>()(type(unregisterReportFields))

const incompleteItemSchema = pinned<CloudFilesIncompleteItem>()(
	type({ path: relPathSchema, from: relPathSchema, size: countSchema, onDisk: countSchema, modified: countSchema, "+": "reject" })
)

const abandonReportSchema = pinned<CloudFilesAbandonReport>()(
	type({
		incomplete: incompleteItemSchema.array().atMostLength(MAX_LIST_ENTRIES),
		incompleteCount: countSchema,
		manifest: relPathSchema.or("null"),
		dropped: countSchema,
		pendingOperations: countSchema.or("null"),
		"+": "reject"
	})
)

// Only an abandon's reply carries `abandoned`.
const abandonedReportSchema = pinned<CloudFilesAbandonedReport>()(type({ ...unregisterReportFields, "abandoned?": abandonReportSchema }))

const rootEntrySchema = pinned<CloudFilesRootEntry>()(
	type({
		userId: userIdSchema,
		root: pathSchema,
		registered: "boolean",
		serving: "boolean",
		"held?": "true",
		"keptEarlier?": keptEarlierSchema.array().atMostLength(MAX_LIST_ENTRIES),
		"+": "reject"
	})
)

// A drive item's uuid as the helper writes it: lowercase and hyphenated.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// The most directories the helper walks up from an item.
const MAX_PARENTS = 4096

const parentsSchema = type(UUID).array().atMostLength(MAX_PARENTS)

const identifiedSchema = pinned<CloudFilesIdentified>()(
	type.or(
		{ kind: "'file'", uuid: UUID, stableUuid: UUID, parents: parentsSchema, "+": "reject" },
		{ kind: "'dir'", uuid: UUID, parents: parentsSchema, "+": "reject" },
		{ kind: "'root'", uuid: UUID, parents: type(UUID).array().atMostLength(0), "+": "reject" }
	)
)

// Each reply's value, checked against the op of the request its id answers.
export const OP_VALUE_SCHEMAS = {
	register: pinned<CloudFilesOpValue["register"]>()(
		type({
			state: "'registered' | 'serving' | 'held'",
			resumed: "boolean",
			"keptEarlier?": keptEarlierSchema.array().atMostLength(MAX_LIST_ENTRIES),
			"branded?": "boolean",
			"+": "reject"
		})
	),
	setAuth: pinned<CloudFilesOpValue["setAuth"]>()(type({ state: "'serving'", adopted: "boolean", "branded?": "boolean", "+": "reject" })),
	clearAuth: pinned<CloudFilesOpValue["clearAuth"]>()(type({ cleared: "boolean", "+": "reject" })),
	unregister: unregisterReportSchema,
	abandon: abandonedReportSchema,
	listRoots: pinned<CloudFilesOpValue["listRoots"]>()(
		type({ roots: rootEntrySchema.array().atMostLength(MAX_LIST_ENTRIES), "+": "reject" })
	),
	getState: pinned<CloudFilesOpValue["getState"]>()(
		type({
			state: phaseSchema,
			userId: userIdSchema.or("null"),
			root: pathSchema.or("null"),
			watching: "boolean",
			pendingUploads: countSchema.or("null"),
			"+": "reject"
		})
	),
	shutdown: pinned<CloudFilesOpValue["shutdown"]>()(type({ "+": "reject" })),
	identify: identifiedSchema
} as const

const activityEntrySchema = pinned<CloudFilesActivityEntry>()(
	type({ kind: codeSchema, path: relPathSchema, "to?": relPathSchema, "failure?": codeSchema, "+": "reject" })
)

const skippedEntrySchema = pinned<CloudFilesSkippedEntry>()(
	type({ path: relPathSchema, name: type("string <= 32767").or("null"), reason: codeSchema, "+": "reject" }).or({
		dirUuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		name: type("string <= 32767").or("null"),
		reason: codeSchema,
		"+": "reject"
	})
)

const unregisterAllEntrySchema = pinned<CloudFilesUnregisterAllEntry>()(
	type({
		userId: userIdSchema,
		root: pathSchema,
		keyLeft: "boolean",
		"brandingLeft?": "true",
		ok: unregisterReportSchema,
		"+": "reject"
	}).or({
		userId: userIdSchema,
		root: pathSchema,
		keyLeft: "boolean",
		"brandingLeft?": "true",
		error: replyErrorSchema,
		"+": "reject"
	})
)

const MESSAGE_SCHEMAS = {
	hello: type({ t: "'hello'", protocol: "number.integer", "version?": "string <= 64", build: "number.integer | null", "+": "reject" }),
	fatal: type({ t: "'fatal'", code: codeSchema, message: messageSchema, "+": "reject" }),
	reply: type({ t: "'reply'", id: countSchema, ok: "true", value: "unknown", "+": "reject" }).or({
		t: "'reply'",
		id: countSchema,
		ok: "false",
		error: replyErrorSchema,
		"+": "reject"
	}),
	status: type({
		t: "'status'",
		state: phaseSchema,
		userId: userIdSchema.or("null"),
		root: pathSchema.or("null"),
		watching: "boolean",
		"+": "reject"
	}),
	activity: type({
		t: "'activity'",
		entries: activityEntrySchema.array().atMostLength(MAX_LIST_ENTRIES),
		"dropped?": countSchema,
		"+": "reject"
	}),
	conflict: type({ t: "'conflict'", path: relPathSchema, keptAs: relPathSchema, kind: codeSchema, "+": "reject" }),
	skippedNames: type({
		t: "'skippedNames'",
		entries: skippedEntrySchema.array().atMostLength(MAX_LIST_ENTRIES),
		"dropped?": countSchema,
		"+": "reject"
	}),
	pendingUploads: type({ t: "'pendingUploads'", count: countSchema, "+": "reject" }),
	authRevoked: type({ t: "'authRevoked'", userId: userIdSchema, "+": "reject" }),
	protocolError: type({ t: "'protocolError'", code: codeSchema, "+": "reject" }),
	unregisterAll: type({
		t: "'unregisterAll'",
		roots: unregisterAllEntrySchema.array().atMostLength(MAX_LIST_ENTRIES),
		"+": "reject"
	})
} as const

type MessageName = keyof typeof MESSAGE_SCHEMAS

export const helperMessageSchema = tagged<CloudFilesMessage>()(MESSAGE_SCHEMAS)

// What one helper line holds. `invalid` names the line's `t` when it had a known one, for the log; nothing of the line's
// values is kept, as a line can echo paths. `mismatch` is a hello of another protocol version, whatever else it says.
export type ParsedLine =
	| { kind: "message"; message: CloudFilesMessage }
	| { kind: "mismatch"; protocol: number }
	| { kind: "invalid"; t: MessageName | null }

function isMessageName(value: unknown): value is MessageName {
	return typeof value === "string" && Object.hasOwn(MESSAGE_SCHEMAS, value)
}

// One line the helper wrote, its newline stripped, checked against its schema.
export function parseHelperLine(text: string): ParsedLine {
	let json: unknown

	try {
		json = JSON.parse(text)
	} catch {
		return { kind: "invalid", t: null }
	}

	if (typeof json !== "object" || json === null || Array.isArray(json)) {
		return { kind: "invalid", t: null }
	}

	const record = json as Record<string, unknown>
	const t = isMessageName(record["t"]) ? record["t"] : null

	if (t === "hello" && typeof record["protocol"] === "number" && record["protocol"] !== CLOUD_FILES_PROTOCOL) {
		return { kind: "mismatch", protocol: record["protocol"] }
	}

	if (t === null) {
		return { kind: "invalid", t: null }
	}

	const message = helperMessageSchema(json)

	return message instanceof type.errors ? { kind: "invalid", t } : { kind: "message", message }
}

// A request's line, without its newline: `t` and `id` first, then the request's fields.
export function requestLine(id: number, request: CloudFilesRequest | CloudFilesAdvisoryRequest): string {
	const { t, ...fields } = request

	return JSON.stringify({ t, id, ...fields })
}
