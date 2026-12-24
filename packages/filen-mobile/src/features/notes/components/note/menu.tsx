import { NoteType } from "@filen/sdk-rs"
import { hasNoteWriteAccess, isNoteOwner } from "@filen/shared"
import { type Note as TNote } from "@/types"
import { noteDisplayTitle } from "@/lib/decryption"
import { Menu as MenuComponent, type MenuButton } from "@/components/ui/menu"
import View from "@/components/ui/view"
import { useStringifiedClient } from "@/lib/auth"
import useNotesStore from "@/features/notes/store/useNotes.store"
import { useNoteHasInflight } from "@/features/notes/store/useNotesInflight.store"
import { useShallow } from "zustand/shallow"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import notes from "@/features/notes/notes"
import notesOffline from "@/features/notes/notesOffline"
import useNotesOfflineStore from "@/features/notes/store/useNotesOffline.store"
import { inputPrompt } from "@/lib/promptFlow"
import { homeScreenMenuButtons } from "@/features/homeScreen/homeScreenMenuButton"
import alerts from "@/lib/alerts"
import { confirmedAction } from "@/lib/confirmedAction"
import { router } from "@/lib/router"
import { Platform } from "react-native"
import { shareTmpFile } from "@/lib/share"
import { t } from "@/lib/i18n"
import { type TFunction } from "i18next"
import { copyToClipboard } from "@/lib/clipboard"
import logger from "@/lib/logger"

export type NoteMenuOrigin = "notes" | "content"

export type NoteTypeString = "text" | "checklist" | "code" | "rich" | "md"

type NoteTypeLabelKey = "note_type_text" | "note_type_checklist" | "note_type_code" | "note_type_richtext" | "note_type_markdown"

// Note-type → canonical label key. The static submenu and the dynamic `typeString`
// path both resolve through this map so a type renders one identical label everywhere.
export const NOTE_TYPE_LABEL_KEY: Record<NoteTypeString, NoteTypeLabelKey> = {
	text: "note_type_text",
	checklist: "note_type_checklist",
	code: "note_type_code",
	rich: "note_type_richtext",
	md: "note_type_markdown"
}

// The five note types in display order, typed so `typeString` is the narrow union
// (a plain array literal would widen it to `string` and break the label-key lookup).
export const NOTE_TYPE_OPTIONS: { type: NoteType; typeString: NoteTypeString }[] = [
	{
		type: NoteType.Text,
		typeString: "text"
	},
	{
		type: NoteType.Checklist,
		typeString: "checklist"
	},
	{
		type: NoteType.Code,
		typeString: "code"
	},
	{
		type: NoteType.Rich,
		typeString: "rich"
	},
	{
		type: NoteType.Md,
		typeString: "md"
	}
]

// Maps a note's SDK NoteType to its menu icon. Shared by the notes header (create/convert
// submenus) and the single-note menu, so the 5-way mapping lives in one place.
export function noteTypeToIcon(type: NoteType): "text" | "checklist" | "code" | "richtext" | "markdown" | undefined {
	return type === NoteType.Text
		? "text"
		: type === NoteType.Checklist
			? "checklist"
			: type === NoteType.Code
				? "code"
				: type === NoteType.Rich
					? "richtext"
					: type === NoteType.Md
						? "markdown"
						: undefined
}

// The "create note" submenu shared by the notes header and the tag menu. Ids are `create_*` so they
// never collide with the import submenu's `type_*` ids in the same header menu.
export function createNoteSubButtons(translate: TFunction, createNote: (type: NoteType) => Promise<void>): MenuButton[] {
	return NOTE_TYPE_OPTIONS.map(
		({ type, typeString }) =>
			({
				id: `create_${typeString}`,
				title: translate(NOTE_TYPE_LABEL_KEY[typeString]),
				icon: noteTypeToIcon(type),
				requiresOnline: true,
				onPress: async () => {
					await createNote(type)
				}
			}) satisfies MenuButton
	)
}

// Entries shared by the undecryptable and normal branches of createMenuButtons.
function restoreNoteButton(note: TNote): MenuButton {
	return {
		id: "restore",
		requiresOnline: true,
		title: t("restore"),
		icon: "restore",
		onPress: async () => {
			const result = await runWithLoading(async () => {
				await notes.restore({
					note
				})
			})

			if (!result.success) {
				logger.error("notes", "restore note failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}
		}
	}
}

function trashNoteButton(note: TNote): MenuButton {
	return {
		id: "trash",
		requiresOnline: true,
		title: t("trash"),
		icon: "trash",
		destructive: true,
		onPress: confirmedAction({
			promptTitle: t("trash_note"),
			promptMessage: t("are_you_sure_trash_note"),
			promptOkText: t("trash"),
			action: () => notes.trash({ note }),
			dismissPathnamePrefix: `/note/${note.uuid}`
		})
	}
}

function deleteNoteButton(note: TNote): MenuButton {
	return {
		id: "delete",
		requiresOnline: true,
		title: t("delete"),
		icon: "delete",
		destructive: true,
		onPress: confirmedAction({
			promptTitle: t("delete_note"),
			promptMessage: t("are_you_sure_delete_note"),
			promptOkText: t("delete"),
			action: () => notes.delete({ note }),
			dismissPathnamePrefix: `/note/${note.uuid}`
		})
	}
}

// Leaving is an irreversible loss of access (until re-invited), so it is styled destructive.
function leaveNoteButton(note: TNote): MenuButton {
	return {
		id: "leave",
		requiresOnline: true,
		title: t("leave"),
		icon: "exit",
		destructive: true,
		onPress: confirmedAction({
			promptTitle: t("leave_note"),
			promptMessage: t("are_you_sure_leave_note"),
			promptOkText: t("leave"),
			action: () => notes.leave({ note }),
			dismissPathnamePrefix: `/note/${note.uuid}`
		})
	}
}

export function createMenuButtons({
	note,
	isSelected = false,
	writeAccess,
	origin,
	isOwner,
	isAvailableOffline = false,
	hideCompletedChecklistItems = false,
	onToggleHideCompletedChecklistItems
}: {
	note: TNote
	// Optional: detail-route callers (origin === "content") don't have a meaningful
	// selection state — the select/deselect entry is hidden for them anyway, so
	// they can omit it. List-row callers still pass it.
	isSelected?: boolean
	writeAccess: boolean
	origin: NoteMenuOrigin
	isOwner: boolean
	// Whether the user marked this note to be kept on the device. Read reactively by the callers so
	// the entry flips label the moment the ledger changes.
	isAvailableOffline?: boolean
	// Client-side "hide completed items" view toggle — only surfaced in the checklist editor
	// (origin === "content"). Omitted by list callers, so the entry never appears there.
	hideCompletedChecklistItems?: boolean
	onToggleHideCompletedChecklistItems?: () => void
}): MenuButton[] {
	const buttons: MenuButton[] = []

	if (note.undecryptable) {
		// Offline removal FIRST, and before the early return below. A note cannot be MARKED while
		// undecryptable (mark() refuses a body it cannot decrypt), but a note marked while healthy can
		// later surface with no encryption key — and then the badge, the Offline view entry and the
		// cached body would have no way out, because every other entry here is metadata-dependent.
		// unmark() is uuid-only, exactly like the trash/delete/leave actions this branch already keeps.
		if (isAvailableOffline) {
			buttons.push({
				id: "removeOffline",
				title: t("remove_offline"),
				icon: "download",
				destructive: true,
				onPress: async () => {
					const result = await runWithLoading(async () => {
						await notesOffline.unmark({
							uuid: note.uuid
						})
					})

					if (!result.success) {
						logger.error("notes", "remove undecryptable note from offline failed", { error: result.error, noteUuid: note.uuid })
						alerts.error(result.error)

						return
					}
				}
			})
		}

		if (!isOwner) {
			buttons.push(leaveNoteButton(note))
		} else if (note.trash) {
			buttons.push(restoreNoteButton(note))
			buttons.push(deleteNoteButton(note))
		} else {
			buttons.push(trashNoteButton(note))
		}

		return buttons
	}

	if (origin === "notes") {
		buttons.push({
			id: isSelected ? "deselect" : "select",
			title: isSelected ? t("deselect") : t("select"),
			icon: "select",
			checked: isSelected,
			onPress: () => {
				useNotesStore.getState().toggleSelectedNote(note)
			}
		})
	}

	// Toggles (pin / favorite) sit first — they're one-tap and the most-tapped
	// actions in the menu.
	buttons.push({
		id: note.pinned ? "unpin" : "pin",
		title: note.pinned ? t("unpin") : t("pin"),
		icon: "pin",
		requiresOnline: true,
		onPress: async () => {
			const result = await runWithLoading(async () => {
				await notes.setPinned({
					note,
					pinned: !note.pinned
				})
			})

			if (!result.success) {
				logger.error("notes", "set note pinned failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}
		}
	})

	buttons.push({
		id: note.favorite ? "unfavorite" : "favorite",
		title: note.favorite ? t("unfavorite") : t("favorite"),
		icon: "heart",
		requiresOnline: true,
		onPress: async () => {
			const result = await runWithLoading(async () => {
				await notes.setFavorited({
					note,
					favorite: !note.favorite
				})
			})

			if (!result.success) {
				logger.error("notes", "set note favorited failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}
		}
	})

	// Device-side toggle, so it sits with the other one-tap toggles rather than behind the
	// export/copy group — a note the user can't reach on a plane is one they never marked, and
	// burying the switch is what makes that happen. Marking needs the network (the body is fetched
	// before the mark commits); un-marking is purely local and stays available offline.
	buttons.push({
		id: isAvailableOffline ? "removeOffline" : "makeAvailableOffline",
		title: isAvailableOffline ? t("remove_offline") : t("make_available_offline"),
		// "download", not the drive's "archive": this menu already carries an ARCHIVE action, and
		// reusing that icon here would read as a second way to archive the note. The row BADGE does
		// match the drive's (download-outline, green), which is where the shared visual language
		// actually matters.
		icon: "download",
		// No `checked`: the title already carries the state, and a checkmark beside "Remove from
		// offline" reads as "removal is on". Matches the pin/favorite toggles either side of it.
		requiresOnline: !isAvailableOffline,
		onPress: async () => {
			if (isAvailableOffline) {
				const result = await runWithLoading(async () => {
					await notesOffline.unmark({
						uuid: note.uuid
					})
				})

				if (!result.success) {
					logger.error("notes", "remove note from offline failed", { error: result.error, noteUuid: note.uuid })
					alerts.error(result.error)

					return
				}

				return
			}

			const result = await runWithLoading(async () => {
				return await notesOffline.mark({
					note
				})
			})

			if (!result.success) {
				logger.error("notes", "make note available offline failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}

			// Confirm only from inside the editor, and only when a body actually landed. In the list the
			// row badge appears under the user's finger, so a toast on top of it is noise; the editor
			// shows no badge at all, so without this the action is a spinner followed by nothing. A mark
			// whose body was refused (an unsynced draft is pending, or the cache moved mid-fetch) is
			// recorded with no stamp and converges on the next pass — claiming "Available offline" for
			// it would be a promise the device cannot currently keep.
			if (origin === "content" && result.data.committed) {
				alerts.normal(t("note_available_offline"))
			}
		}
	})

	if (!note.trash) {
		buttons.push(...homeScreenMenuButtons({ kind: "note", uuid: note.uuid }, noteDisplayTitle(note)))
	}

	if (origin === "content" && note.noteType === NoteType.Checklist && onToggleHideCompletedChecklistItems) {
		buttons.push({
			id: "hideCompletedChecklistItems",
			title: t("hide_completed_items"),
			icon: "eye",
			checked: hideCompletedChecklistItems,
			onPress: onToggleHideCompletedChecklistItems
		})
	}

	if (writeAccess) {
		buttons.push({
			id: "type",
			title: t("type"),
			icon: noteTypeToIcon(note.noteType),
			subButtons: NOTE_TYPE_OPTIONS.map(
				({ type, typeString }) =>
					({
						id: `type_${typeString}`,
						title: t(NOTE_TYPE_LABEL_KEY[typeString]),
						checked: note.noteType === type,
						disabled: note.noteType === type,
						requiresOnline: true,
						icon: noteTypeToIcon(type),
						keepMenuOpenOnPress: Platform.OS === "android",
						onPress: async () => {
							const result = await runWithLoading(async () => {
								const content = await notes.getContent({
									note
								})

								await notes.setType({
									note,
									type,
									knownContent: content
								})
							})

							if (!result.success) {
								logger.error("notes", "set note type failed", { error: result.error, noteUuid: note.uuid })
								alerts.error(result.error)

								return
							}
						}
					}) satisfies MenuButton
			)
		})
	}

	buttons.push({
		id: "tags",
		title: t("tags"),
		icon: "tag",
		onPress: () => {
			router.push({
				pathname: "/noteTags",
				params: {
					uuids: note.uuid
				}
			})
		}
	})

	if (writeAccess) {
		buttons.push({
			id: "rename",
			requiresOnline: true,
			title: t("rename"),
			icon: "edit",
			onPress: async () => {
				const newTitle = await inputPrompt(
					{
						title: t("rename_note"),
						message: t("enter_new_name"),
						defaultValue: noteDisplayTitle(note),
						cancelText: t("cancel"),
						okText: t("rename")
					},
					{ tag: "notes", message: "rename note prompt failed", level: "error", context: { noteUuid: note.uuid } },
					{ trim: true }
				)

				if (newTitle === null) {
					return
				}

				const result = await runWithLoading(async () => {
					await notes.setTitle({
						note,
						newTitle
					})
				})

				if (!result.success) {
					logger.error("notes", "rename note failed", { error: result.error, noteUuid: note.uuid })
					alerts.error(result.error)

					return
				}
			}
		})
	}

	buttons.push({
		id: "duplicate",
		requiresOnline: true,
		title: t("duplicate"),
		icon: "duplicate",
		onPress: async () => {
			const result = await runWithLoading(async () => {
				await notes.duplicate({
					note
				})
			})

			if (!result.success) {
				logger.error("notes", "duplicate note failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}
		}
	})

	buttons.push({
		id: "export",
		requiresOnline: true,
		title: t("export"),
		icon: "export",
		onPress: async () => {
			const exportResult = await runWithLoading(async () => {
				return await notes.export({
					note
				})
			})

			if (!exportResult.success) {
				logger.error("notes", "export note failed", { error: exportResult.error, noteUuid: note.uuid })
				alerts.error(exportResult.error)

				return
			}

			const result = await shareTmpFile({
				uri: exportResult.data.file.uri,
				name: exportResult.data.file.name,
				mimeType: exportResult.data.mimeType,
				cleanup: () => {
					exportResult.data.cleanup()
				}
			})

			if (!result.success) {
				logger.error("notes", "share exported note failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}
		}
	})

	buttons.push({
		id: "copy_content",
		requiresOnline: true,
		title: t("copy_content"),
		icon: "copy",
		onPress: async () => {
			const result = await runWithLoading(async () => {
				return await notes.getContent({
					note
				})
			})

			if (!result.success) {
				logger.error("notes", "copy note content failed", { error: result.error, noteUuid: note.uuid })
				alerts.error(result.error)

				return
			}

			// undefined is content that failed to decrypt; an empty note yields "".
			if (result.data === undefined) {
				logger.error("notes", "copy note content failed: undecryptable content", { noteUuid: note.uuid })
				alerts.error(t("cannot_decrypt_toast"))

				return
			}

			await copyToClipboard(result.data, t("copied_to_clipboard"), "notes", "copy note content to clipboard failed")
		}
	})

	buttons.push({
		id: "participants",
		title: t("participants"),
		icon: "users",
		onPress: () => {
			router.push({
				pathname: "/noteParticipants",
				params: {
					uuid: note.uuid
				}
			})
		}
	})

	if (writeAccess) {
		buttons.push({
			id: "history",
			requiresOnline: true,
			title: t("history"),
			icon: "clock",
			onPress: () => {
				router.push({
					pathname: "/noteHistory",
					params: {
						uuid: note.uuid
					}
				})
			}
		})
	}

	if (isOwner) {
		if (!note.archive && !note.trash) {
			buttons.push({
				id: "archive",
				requiresOnline: true,
				title: t("archive"),
				icon: "archive",
				onPress: async () => {
					const result = await runWithLoading(async () => {
						await notes.archive({
							note
						})
					})

					if (!result.success) {
						logger.error("notes", "archive note failed", { error: result.error, noteUuid: note.uuid })
						alerts.error(result.error)

						return
					}
				}
			})
		}

		if (note.archive || note.trash) {
			buttons.push(restoreNoteButton(note))
		}

		if (!note.trash) {
			buttons.push(trashNoteButton(note))
		}

		if (note.trash) {
			buttons.push(deleteNoteButton(note))
		}
	} else {
		buttons.push(leaveNoteButton(note))
	}

	return buttons
}

const Menu = ({
	children,
	origin,
	note,
	...rest
}: {
	children: React.ReactNode
	note: TNote
	origin: NoteMenuOrigin
} & React.ComponentPropsWithoutRef<typeof MenuComponent>) => {
	const stringifiedClient = useStringifiedClient()
	const isSelected = useNotesStore(useShallow(state => state.selectedNotes.some(selectedNote => selectedNote.uuid === note.uuid)))
	const isInflight = useNoteHasInflight(note.uuid)
	const isAvailableOffline = useNotesOfflineStore(state => state.marked[note.uuid] === true)

	const writeAccess = hasNoteWriteAccess(note, stringifiedClient?.userId)
	const isOwner = isNoteOwner(note, stringifiedClient?.userId)

	const onOpenMenu = () => {
		useNotesStore.getState().setActiveNote(note)
	}

	const onCloseMenu = () => {
		useNotesStore.getState().setActiveNote(null)
	}

	const buttons =
		rest.disabled || isInflight
			? []
			: createMenuButtons({
					note,
					isSelected,
					writeAccess,
					origin,
					isOwner,
					isAvailableOffline
				})

	if (buttons.length === 0 || rest.disabled) {
		return <View className={rest.className}>{children}</View>
	}

	return (
		<MenuComponent
			key={`note-menu-${note.uuid}`}
			buttons={buttons}
			onOpenMenu={onOpenMenu}
			onCloseMenu={onCloseMenu}
			{...rest}
		>
			{children}
		</MenuComponent>
	)
}

export default Menu
