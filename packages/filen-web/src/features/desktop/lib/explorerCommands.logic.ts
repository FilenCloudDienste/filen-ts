import type { DesktopExplorerCommand } from "@filen/shared/desktop"
import type { BaseDirectoryItem, BaseFileItem } from "@/features/drive/lib/item"
import { lookupEventItem, type EventItemLookupDeps } from "@/features/settings/lib/eventItemActions"

// What the page does with a File Explorer command (Windows): the item's link or version dialog, as the drive has it
// now, or a toast when it is gone or could not be read.
export type ExplorerCommandOutcome =
	| { type: "open"; kind: "link" | "versions"; item: BaseDirectoryItem | BaseFileItem }
	| { type: "gone" }
	| { type: "error"; error: unknown }

// Looks the item up by the ids the shell sent (a file by its stable id, so its current version), never trusting its
// state from before: a trashed or vanished item is gone, and versions open for a file only.
export async function resolveExplorerCommand(command: DesktopExplorerCommand, deps: EventItemLookupDeps): Promise<ExplorerCommandOutcome> {
	const { item: target } = command
	let item

	try {
		item = await lookupEventItem(
			target.type === "file"
				? { type: "file", uuid: target.uuid, stableUuid: target.stableUuid }
				: { type: "directory", uuid: target.uuid },
			deps
		)
	} catch (error) {
		return { type: "error", error }
	}

	if (item === null || (item.type !== "file" && item.type !== "directory") || item.data.parent === "trash") {
		return { type: "gone" }
	}

	if (command.action === "versions") {
		return item.type === "file" ? { type: "open", kind: "versions", item } : { type: "gone" }
	}

	return { type: "open", kind: "link", item }
}
