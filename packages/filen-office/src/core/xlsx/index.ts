export * from "./model/types"
export * from "./read/index"
export * from "./write/index"
export * from "./verify/index"
export * from "./refs/index"
// Excel 97–2003 (BIFF8) workbooks read into an .xlsx.
export {
	XlsReadError,
	legacyWorkbookMacroFacts,
	xlsToXlsx,
	type XlsConversion,
	type XlsReadErrorCode,
	type XlsToXlsxOptions
} from "../xls/index"
// Excel binary (BIFF12) workbooks read into an .xlsx.
export { xlsbToXlsx, type XlsbToXlsxOptions } from "../xls/xlsb"
