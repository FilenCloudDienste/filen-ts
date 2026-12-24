import { isSealedOfficeFile } from "@filen/office/core/encryption"
import { isSealedOdfPackage } from "@filen/office/core/odf"

// What a save of a password-protected document or workbook hands to the upload must be sealed, never the decrypted zip:
// an Office file as a compound file ([MS-OFFCRYPTO] §2.3.4), an OpenDocument package with every stream encrypted.
// Checked once more right before it leaves the editor.
export class PlaintextUploadError extends Error {
	constructor() {
		super("A password-protected file's save is not sealed")

		this.name = "PlaintextUploadError"
	}
}

export type SealedUpload = "office" | "odf"

// `sealed`: how the file is protected, undefined for one that is not.
export async function assertSealedUpload(bytes: Uint8Array, sealed: SealedUpload | undefined): Promise<void> {
	if (sealed === "office" ? !isSealedOfficeFile(bytes) : sealed === "odf" ? !(await isSealedOdfPackage(bytes)) : false) {
		throw new PlaintextUploadError()
	}
}
