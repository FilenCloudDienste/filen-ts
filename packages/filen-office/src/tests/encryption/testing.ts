import { cfbBytes } from "../../core/cfb/index"
import { passwordDataSpaces } from "../../core/encryption/index"
import { passwordOdfSealing } from "../../core/odf/crypto"
import type { EncryptedStreams } from "./generate"

// Test support for apps (@filen/office/testing/encryption): encrypted packages built with Node's crypto,
// independently of the package's own WebCrypto backend, and the compound file Word writes around them; Excel 97–2003
// workbooks built record by record, plain or encrypted; and OpenDocument packages sealed as the app seals them. Node only.

export {
	encryptedXlsStream,
	xlsBof,
	xlsChart,
	xlsFile,
	xlsLabel,
	xlsNumber,
	xlsRecord,
	xlsWorkbookStream,
	XLS_CHART,
	XLS_WORKSHEET,
	type XlsEncryptOptions,
	type XlsScheme,
	type XlsSheetSpec
} from "./xls"
export { agileInfo, agileStreams, decryptAgileStreams, standardStreams, type AgileOptions, type EncryptedStreams } from "./generate"

export interface EncryptedFileStreams {
	readonly encryptionInfo?: EncryptedStreams["encryptionInfo"]
	readonly encryptedPackage: EncryptedStreams["encryptedPackage"]
}

// A compound file holding `streams` with the password DataSpaces Word writes (or `dataSpaces`), plus any extra
// streams (an IRM licence, a stale summary).
export function encryptedOfficeFile(
	streams: EncryptedFileStreams,
	extra: readonly { readonly path: readonly string[]; readonly bytes: Uint8Array }[] = [],
	dataSpaces: readonly { readonly path: readonly string[]; readonly bytes: Uint8Array }[] = passwordDataSpaces()
): Promise<Uint8Array> {
	return cfbBytes([
		...dataSpaces,
		...(streams.encryptionInfo === undefined ? [] : [{ path: ["EncryptionInfo"], bytes: streams.encryptionInfo }]),
		{ path: ["EncryptedPackage"], bytes: streams.encryptedPackage },
		...extra
	])
}

// An unencrypted OpenDocument package sealed under `password`, each entry on its own.
export async function encryptedOdfFile(plain: Uint8Array, password: string): Promise<Uint8Array> {
	return (await passwordOdfSealing(password)).seal(plain)
}
