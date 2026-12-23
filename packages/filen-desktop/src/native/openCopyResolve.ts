import { randomBytes } from "node:crypto"
import type * as Napi from "@filen/sdk-rs"
import type { DesktopSdkRef } from "@filen/shared/desktop"
import { driveKeepBothName, editedCopyName } from "@filen/shared/driveKeepBoth"
import { isGoneOrTrashed, nameCollisionKey } from "@filen/shared/offlineRules"
import { SdkShapeError, ubrnOf, wasmOf } from "@filen/shared/sdkShapes"
import { parseEnvelope, stringifyEnvelope } from "@filen/shared/session"
import type { NativeOpArgs, NativeOpResult } from "../shared/nativeProtocol.ts"
import { decodedDirMeta, decodedFileMeta, napiSize, parentUuidOf } from "./offline/events.ts"

// Where an opened copy's file is now in the cloud, followed by its lineage (stableUuid), and a free name beside it.
// A resolve costs the head lookup plus one directory lookup (none at the account root); a name costs one listing.
// SDK failures are thrown as they are: the host's call reply classifies them (network-class kinds included).

export type OpenResolveClient = Pick<Napi.JsClient, "root" | "getFileByStableUuidOptional" | "getDirOptional" | "listDir">

// An upload parent ref as napi takes it. A Root ref always means the account root, whatever uuid it carries.
export function normalDirOf(client: Pick<Napi.JsClient, "root">, ref: DesktopSdkRef): Napi.AnyNormalDir {
	switch (ref.variant) {
		case "AnyNormalDir.Root":
			return { tag: "Root", inner: [client.root()] }
		case "AnyNormalDir.Dir":
			return ubrnOf(ref.variant, parseEnvelope(ref.value)) as Napi.AnyNormalDir
		default:
			throw new SdkShapeError("parent: expected an AnyNormalDir")
	}
}

// A napi time as a number, its sign kept (a file can be dated before 1970); past what a number holds exactly it is cut to
// that, never a value main's protocol refuses.
function signedTime(value: bigint): number {
	return Math.min(Math.max(Number(value), Number.MIN_SAFE_INTEGER), Number.MAX_SAFE_INTEGER)
}

// A gone head (none, or in the trash) is fileGone: it names no parent worth a lookup. A live head's directory must be
// live and not trashed itself (one level), else parentGone.
export async function resolveOpenCopy(
	client: OpenResolveClient,
	args: NativeOpArgs<"transfersOpenResolve">
): Promise<NativeOpResult<"transfersOpenResolve">> {
	const head = await client.getFileByStableUuidOptional(args.stableUuid)

	if (isGoneOrTrashed(head)) {
		return { verdict: "fileGone" }
	}

	const parentUuid = parentUuidOf(head.parent)
	const meta = decodedFileMeta(head.meta)
	const name = meta?.name

	if (parentUuid === null) {
		throw new SdkShapeError("file: expected a parent directory")
	}

	if (name === undefined || name.length === 0) {
		throw new SdkShapeError("file: the name did not decrypt")
	}

	const verdict = head.uuid === args.openedUuid ? "same" : "newer"
	const size = napiSize(head.size)
	// The modification time the upload stamped (the local file's mtime), in ms.
	const modified = meta === null ? 0 : signedTime(meta.modified)
	const rootUuid = client.root().uuid

	if (parentUuid === rootUuid) {
		return {
			verdict,
			uuid: head.uuid,
			name,
			size,
			modified,
			parent: { uuid: rootUuid, ref: { variant: "AnyNormalDir.Root", value: stringifyEnvelope({ uuid: rootUuid }) } }
		}
	}

	const dir = await client.getDirOptional(parentUuid)

	if (isGoneOrTrashed(dir)) {
		return { verdict: "parentGone" }
	}

	return {
		verdict,
		uuid: head.uuid,
		name,
		size,
		modified,
		parent: { uuid: dir.uuid, ref: { variant: "AnyNormalDir.Dir", value: stringifyEnvelope(wasmOf("Dir", dir)) } }
	}
}

function randomTag(): string {
	return randomBytes(4).toString("hex")
}

// `name` free in `parent`: an edited copy's name or the drive's keep-both name. With any entry undecryptable, the
// collisions are unknowable, so the name takes a random suffix.
export async function freeCopyName(
	client: OpenResolveClient,
	args: NativeOpArgs<"transfersFreeName">,
	random: () => string = randomTag
): Promise<NativeOpResult<"transfersFreeName">> {
	const listing = await client.listDir(normalDirOf(client, args.parent))
	const taken = new Set<string>()
	let unreadable = false

	for (const dir of listing.dirs) {
		const meta = decodedDirMeta(dir.meta)

		if (meta === null) {
			unreadable = true
		} else {
			taken.add(nameCollisionKey(meta.name))
		}
	}

	for (const file of listing.files) {
		const meta = decodedFileMeta(file.meta)

		if (meta === null) {
			unreadable = true
		} else {
			taken.add(nameCollisionKey(meta.name))
		}
	}

	const suffix = unreadable ? random() : undefined

	return {
		name:
			args.style === "editedCopy"
				? editedCopyName(args.name, taken, suffix)
				: driveKeepBothName({ name: args.name, isDirectory: false, taken, ...(suffix === undefined ? {} : { random: suffix }) })
	}
}
