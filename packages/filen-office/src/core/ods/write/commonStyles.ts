import { OdfNs } from "../../odf/namespaces"
import { decodeUtf8, encodeUtf8 } from "../../xml/index"

// styles.xml (ODF 1.3 Part 3 §3.15.2 office:document-styles) with common styles added to its office:styles (§3.15.2:
// after office:font-face-decls, before office:automatic-styles and office:master-styles). The styles are markup in the
// style and fo prefixes, declared on each where the root binds those otherwise.

const ROOT = /<(?![?!])([^\s/>]+)((?:\s[^>]*?)?)\/?>/
const DECLARATION = /\sxmlns(?::([^\s=]+))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g

function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// The root's namespace declarations by prefix ("" for the default), with the root's name.
function rootOf(text: string): { readonly name: string; readonly prefixes: ReadonlyMap<string, string> } | null {
	let at = 0

	// The prolog: the declaration, comments and processing instructions before the root.
	for (;;) {
		at = text.indexOf("<", at)

		if (at < 0) return null
		if (text.startsWith("<!--", at)) at = text.indexOf("-->", at) + 3
		else if (text.startsWith("<?", at)) at = text.indexOf("?>", at) + 2
		else if (text.startsWith("<!", at)) at = text.indexOf(">", at) + 1
		else break

		if (at < 3) return null
	}

	const match = ROOT.exec(text.slice(at))

	if (match === null) return null

	const prefixes = new Map<string, string>()

	for (const declaration of (match[2] ?? "").matchAll(DECLARATION))
		prefixes.set(declaration[1] ?? "", declaration[2] ?? declaration[3] ?? "")

	return { name: match[1] ?? "", prefixes }
}

export function withCommonStyles(bytes: Uint8Array, styles: string): Uint8Array | null {
	const text = decodeUtf8(bytes)
	const root = rootOf(text)

	if (root === null) return null

	const office = [...root.prefixes].find(([, uri]) => uri === OdfNs.office)?.[0]

	if (office === undefined) return null

	const qualified = (local: string): string => (office === "" ? local : `${office}:${local}`)
	const declared = root.prefixes.get("style") === OdfNs.style && root.prefixes.get("fo") === OdfNs.fo
	const added = declared
		? styles
		: styles.replaceAll("<style:style ", `<style:style xmlns:style="${OdfNs.style}" xmlns:fo="${OdfNs.fo}" `)
	const name = escaped(qualified("styles"))
	const close = new RegExp(`</${name}\\s*>`).exec(text)

	if (close !== null) return encodeUtf8(`${text.slice(0, close.index)}${added}${text.slice(close.index)}`)

	const empty = new RegExp(`<${name}((?:\\s[^>]*?)?)/>`).exec(text)

	if (empty !== null)
		return encodeUtf8(
			`${text.slice(0, empty.index)}<${qualified("styles")}${empty[1] ?? ""}>${added}</${qualified("styles")}>${text.slice(empty.index + empty[0].length)}`
		)

	const next = new RegExp(
		`<${escaped(qualified("automatic-styles"))}[\\s/>]|<${escaped(qualified("master-styles"))}[\\s/>]|</${escaped(root.name)}\\s*>`
	).exec(text)

	if (next === null) return null

	return encodeUtf8(`${text.slice(0, next.index)}<${qualified("styles")}>${added}</${qualified("styles")}>${text.slice(next.index)}`)
}
