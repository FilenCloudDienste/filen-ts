import { type } from "arktype"
import { withoutFormatControls } from "@filen/shared/formatControls"
import { DESKTOP_OFFLINE_UUID_RE, type DesktopOpenItem, type DesktopSdkRef, type DesktopTransferResult } from "@filen/shared/desktop"
import { CHANNELS, type OpenInAppCall, openInAppChannel } from "../../shared/channels.ts"
import { countSchema, sdkRefSchema, stableUuidSchema } from "../../shared/nativeProtocol.ts"
import { pinned } from "../../shared/schema.ts"
import { type CheckedCall, checkedCalls, type IpcMain, pageOf, registerCalls } from "../pages.ts"
import { uploadParentSchema } from "../transfers/ipc.ts"
import { fileUuidOf } from "../transfers/service.ts"
import { unconfirmedExecutableName } from "./open.ts"
import type { OpenInAppService } from "./service.ts"

// An own file or one shared with the user; a linked (anonymous) file is never opened this way.
const fileSchema = sdkRefSchema.narrow(ref => ref.variant === "AnyFile.File" || ref.variant === "AnyFile.Shared")

// The ref names the item's own uuid; a shared file is never written back; a writable item carries its lineage.
function openItemValid(item: { uuid: string; stableUuid: string | null; file: DesktopSdkRef | null; writable: boolean }): boolean {
	return (
		(item.file === null || fileUuidOf(item.file) === item.uuid) &&
		!(item.writable && item.file?.variant === "AnyFile.Shared") &&
		(!item.writable || item.stableUuid !== null)
	)
}

const openItemSchema = pinned<DesktopOpenItem>()(
	type({
		uuid: type(DESKTOP_OFFLINE_UUID_RE),
		stableUuid: stableUuidSchema.or("null"),
		name: "0 < string <= 1024",
		size: countSchema,
		file: fileSchema.or("null"),
		writable: "boolean",
		"+": "reject"
	}).narrow(openItemValid)
)

// An open copy's id (randomUUID).
const idSchema = type("string.uuid")

// Controls (a line break) taken out of a name shown in the prompt, beside format and bidi controls.
const CONTROLS = /\p{Cc}/gu

const DECLINED = { ok: false, error: { code: "interrupted", message: "cancelled" } } as const satisfies DesktopTransferResult<never>

export interface OpenInAppIpcDeps {
	// Main's own prompt on the sender's window, never the page's: true once the user chose to open the executable.
	// `name` is shown as is: controls, format and bidi controls are already taken out.
	confirmExecutable(pageId: number, name: string): Promise<boolean>
}

const call = checkedCalls<OpenInAppService>("openInApp")

function calls(deps: OpenInAppIpcDeps): Record<OpenInAppCall, CheckedCall<OpenInAppService>> {
	// One prompt per page and item at a time: an open repeated while it shows takes the same answer.
	const prompts = new Map<string, Promise<boolean>>()

	function confirm(pageId: number, uuid: string, name: string): Promise<boolean> {
		const key = `${pageId}\n${uuid}\n${name}`
		const pending = prompts.get(key)

		if (pending !== undefined) {
			return pending
		}

		const prompt = deps.confirmExecutable(pageId, withoutFormatControls(name).replace(CONTROLS, "")).finally(() => {
			prompts.delete(key)
		})

		prompts.set(key, prompt)

		return prompt
	}

	return {
		// The service refuses an executable (by the cloud name or the name the OS opens) until main asked the user, by
		// the name that was refused.
		open: call(type([openItemSchema]), async (service, page, [item]) => {
			const result = await service.open(item)
			const name = unconfirmedExecutableName(result)

			if (name === null) {
				return result
			}

			return (await confirm(page.id, item.uuid, name)) ? service.open(item, { confirmedExecutable: true }) : DECLINED
		}),
		attention: call(type([]), service => service.attention()),
		uploadTo: call(type([idSchema, uploadParentSchema]), (service, _page, [id, parent]) => service.uploadTo(id, parent)),
		retry: call(type([idSchema]), (service, _page, [id]) => service.retry(id)),
		show: call(type([idSchema]), (service, _page, [id]) => service.show(id)),
		discard: call(type([idSchema]), (service, _page, [id]) => service.discard(id))
	}
}

// Every open-in-app request answers the app's own top-level document only, with arguments checked before the service
// sees them.
export function registerOpenInAppIpc(
	ipc: IpcMain,
	service: OpenInAppService,
	trusted: (senderUrl: string | undefined) => boolean,
	deps: OpenInAppIpcDeps
): void {
	registerCalls(ipc, calls(deps), openInAppChannel, service, trusted)

	ipc.on(CHANNELS.openInAppSubscribe, (event, on) => {
		if (trusted(event.senderFrame?.url) && typeof on === "boolean") {
			service.subscribe(pageOf(event.sender), on)
		}
	})
}
