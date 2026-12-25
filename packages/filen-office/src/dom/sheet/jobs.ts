import { isCompoundFile } from "../../core/cfb/index"
import { checkOdfPassword } from "../../core/odf/crypto"
import { odfPasswordState } from "../../core/odf/encryption"
import { bytesSource } from "../../core/opc/io"
import type { SheetAbortSignal } from "../../core/sheet/protocol"
import { decryptXlsWorkbook, xlsEncryption } from "../../core/xls/decrypt"
import { workbookReadLimits, workbookZipLimits } from "../../core/xlsx/read/limits"
import { decryptionOf } from "../encryption/legacyDecryption"
import { DEFAULT_OFFICE_PASSWORD } from "../encryption/webCrypto"
import { platformCellBudget } from "./budget"
import { openProtectedWorkbook } from "./protection"
import { SHEET_PASSWORD_JOB, type SheetPasswordVerdict } from "./messages"
import type { SheetWorkerJob } from "./worker"

// An OpenDocument spreadsheet. The format has no default password: an empty one is wrong without a key derivation.
async function checkOds(bytes: Uint8Array, password: string, signal: SheetAbortSignal): Promise<SheetPasswordVerdict> {
	const source = bytesSource(bytes)
	const limits = workbookZipLimits(workbookReadLimits(platformCellBudget()), "ods")

	if ((await odfPasswordState(source, limits)) !== "password") return "failed"
	if (password === "") return "wrong"

	const checked = await checkOdfPassword(source, password, { signal, limits })

	if (checked.ok) return "accepted"

	return checked.reason === "wrongPassword" ? "wrong" : checked.reason === "aborted" ? "aborted" : "failed"
}

// An Excel 97–2003 workbook: Excel's default password first, as it opens.
async function checkXls(bytes: Uint8Array, password: string, signal: SheetAbortSignal): Promise<SheetPasswordVerdict> {
	const encryption = await xlsEncryption(bytes)

	if (encryption.kind !== "encrypted") return "failed"

	const tried = async (candidate: string, verdict: "accepted" | "default"): Promise<SheetPasswordVerdict> => {
		const decrypted = await decryptXlsWorkbook(bytes, encryption, decryptionOf(candidate))

		if (decrypted.kind === "decrypted") decrypted.file.fill(0)
		if (signal.aborted) return "aborted"

		return decrypted.kind === "decrypted" ? verdict : decrypted.kind === "wrongPassword" ? "wrong" : "failed"
	}
	const byDefault = await tried(DEFAULT_OFFICE_PASSWORD, "default")

	return byDefault === "wrong" && password !== "" ? await tried(password, "accepted") : byDefault
}

// The password check a protected workbook's PDF export asks first, in the worker that holds the workbook: the file
// as stored is opened again and unlocked with the password, and what that unlocked is let go at once. The page does
// no crypto, and nothing here keeps the password. "default": the file opens with Excel's default password (it never
// asked for one, so its PDF is not protected).
export function sheetPasswordJob(): Readonly<Record<string, SheetWorkerJob>> {
	return {
		[SHEET_PASSWORD_JOB]: async (args, context): Promise<SheetPasswordVerdict> => {
			const { bytes, password } = args as { readonly bytes: Uint8Array; readonly password: string }
			const opened = await openProtectedWorkbook(bytesSource(bytes), context.signal)

			switch (opened.kind) {
				case "unlocked":
					opened.document.release()

					return "default"
				case "needsPassword": {
					const unlocked = await opened.locked.unlock(password, { signal: context.signal })

					if (unlocked.ok) {
						unlocked.document.release()

						return "accepted"
					}

					return unlocked.reason === "wrongPassword" ? "wrong" : unlocked.reason === "aborted" ? "aborted" : "failed"
				}
				case "aborted":
					return "aborted"
				case "refused":
					return "failed"
				case "plain":
					// No encrypted package: the other two formats a workbook with a password opens from.
					return await (isCompoundFile(bytes) ? checkXls : checkOds)(bytes, password, context.signal)
			}
		}
	}
}
