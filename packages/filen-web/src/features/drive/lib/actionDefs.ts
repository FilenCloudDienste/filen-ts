import {
	ArchiveIcon,
	CloudOffIcon,
	CopyIcon,
	CopyPlusIcon,
	DownloadIcon,
	ExternalLinkIcon,
	EyeIcon,
	FileDownIcon,
	FileTextIcon,
	FolderInputIcon,
	FolderOpenIcon,
	HardDriveDownloadIcon,
	HashIcon,
	HistoryIcon,
	InfoIcon,
	Link2OffIcon,
	LinkIcon,
	ListEndIcon,
	ListMusicIcon,
	ListStartIcon,
	PackageOpenIcon,
	PaletteIcon,
	PencilIcon,
	RotateCcwIcon,
	StarIcon,
	StarOffIcon,
	Trash2Icon,
	UserMinusIcon,
	UsersIcon
} from "lucide-react"
import { type ActionDef } from "@/lib/actionDescriptor"
import { type DriveKey } from "@/lib/i18n"

// Per-action label + icon (+ destructive styling) facts shared by the drive builder (selectionActions.ts) and the public
// links' (publicLinks/lib/browse.logic.ts), so no surface drifts on a label or icon. Favorite is two entries; each toggle picks by the item's/selection's favorited
// state.
export const ACTION_DEFS = {
	// Open is two entries, picked by item type like favorite: a directory navigates, a file previews.
	openDirectory: { labelKey: "driveActionOpen", icon: FolderOpenIcon },
	openFile: { labelKey: "driveActionOpen", icon: EyeIcon },
	openAsText: { labelKey: "driveActionOpenAsText", icon: FileTextIcon },
	// The desktop app: a temp copy opened by the OS, its edits saved back (features/openInApp).
	openInDefaultApp: { labelKey: "driveActionOpenInDefaultApp", icon: ExternalLinkIcon },
	rename: { labelKey: "driveActionRename", icon: PencilIcon },
	move: { labelKey: "driveActionMove", icon: FolderInputIcon },
	// Not CopyIcon: that one already means "Copy link".
	copy: { labelKey: "driveActionCopy", icon: CopyPlusIcon },
	compress: { labelKey: "driveActionCompress", icon: ArchiveIcon },
	extract: { labelKey: "driveActionExtract", icon: PackageOpenIcon },
	favorite: { labelKey: "driveActionFavorite", icon: StarIcon },
	unfavorite: { labelKey: "driveActionUnfavorite", icon: StarOffIcon },
	color: { labelKey: "driveActionColor", icon: PaletteIcon },
	versions: { labelKey: "driveActionVersions", icon: HistoryIcon },
	info: { labelKey: "driveActionInfo", icon: InfoIcon },
	copyId: { labelKey: "driveActionCopyId", icon: HashIcon },
	openContainingDirectory: { labelKey: "driveActionOpenContainingDirectory", icon: FolderOpenIcon },
	download: { labelKey: "driveActionDownload", icon: DownloadIcon },
	// A submenu of export formats (downloadAsSubmenu.tsx), offered beside Download.
	downloadAs: { labelKey: "driveActionDownloadAs", icon: FileDownIcon },
	// The desktop app's offline store (features/offline): keep a copy on this computer, or drop it.
	makeOffline: { labelKey: "driveActionMakeOffline", icon: HardDriveDownloadIcon },
	removeOffline: { labelKey: "driveActionRemoveOffline", icon: CloudOffIcon },
	// A submenu of the user's playlists (addToPlaylistSubmenu.tsx), offered only where a playable song is picked.
	// The play queue's two inserts, offered where Add to playlist is.
	playNext: { labelKey: "driveActionPlayNext", icon: ListStartIcon },
	addToQueue: { labelKey: "driveActionAddToQueue", icon: ListEndIcon },
	addToPlaylist: { labelKey: "driveActionAddToPlaylist", icon: ListMusicIcon },
	publicLink: { labelKey: "driveActionPublicLink", icon: LinkIcon },
	copyLink: { labelKey: "driveActionCopyLink", icon: CopyIcon },
	share: { labelKey: "driveActionShare", icon: UsersIcon },
	unshare: { labelKey: "driveActionUnshare", icon: UserMinusIcon, destructive: true },
	trash: { labelKey: "driveActionTrash", icon: Trash2Icon },
	restore: { labelKey: "driveActionRestore", icon: RotateCcwIcon },
	deletePermanently: { labelKey: "driveActionDeletePermanently", icon: Trash2Icon, destructive: true },
	emptyTrash: { labelKey: "driveActionEmptyTrash", icon: Trash2Icon, destructive: true },
	disableLink: { labelKey: "driveLinkDisableAction", icon: Link2OffIcon, destructive: true }
} satisfies Record<string, ActionDef<DriveKey>>
