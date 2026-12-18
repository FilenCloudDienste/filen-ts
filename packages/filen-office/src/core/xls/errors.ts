export type XlsReadErrorCode =
	// Not a BIFF8 workbook: an earlier BIFF version (Excel 5.0/95 and before), its Book stream or a Workbook stream that
	// does not open with a BIFF8 BOF.
	| "version"
	// A BIFF8 workbook too damaged to read, or a compound file with no workbook stream at all.
	| "malformed"

export class XlsReadError extends Error {
	readonly code: XlsReadErrorCode

	constructor(code: XlsReadErrorCode, message: string) {
		super(message)

		this.name = "XlsReadError"
		this.code = code
	}
}
