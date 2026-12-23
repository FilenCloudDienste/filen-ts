import type { DesktopTransferErrorCode } from "@filen/shared/desktop"

// Node's codes for a local step the app ran itself (stat, mkdir, link, rename, unlink), as the page names them.
const NODE_CODES: Partial<Record<string, DesktopTransferErrorCode>> = {
	ENOENT: "localMissing",
	ENOTDIR: "localMissing",
	EACCES: "localDenied",
	EPERM: "localDenied",
	EROFS: "localDenied",
	ENOSPC: "localFull",
	EDQUOT: "localFull",
	EBUSY: "localInUse"
}

export function nodeTransferCode(code: string): DesktopTransferErrorCode {
	return NODE_CODES[code] ?? "unknown"
}
