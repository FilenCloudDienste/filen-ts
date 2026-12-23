import { visit } from "unist-util-visit"
import type { Plugin } from "unified"
import type { Root, Element } from "hast"
import { classifyUntrustedLinkHref } from "@/lib/untrustedLinks"
import { EXTERNAL_URL_ATTRIBUTE } from "@/lib/domExternalLink"

/**
 * Leaves no link in rendered markdown that can navigate the editor's WebView: an external URL moves to
 * an attribute the click listener reads, and a blocked href (a relative path, an empty one) is removed.
 *
 * No DOM or CSS imports, so it is testable in node.
 */
const rehypeExternalLinks: Plugin<[], Root> = () => {
	return tree => {
		visit(tree, "element", (node: Element) => {
			// An empty href counts: following it reloads the page.
			if (node.tagName !== "a" || node.properties["href"] === undefined) {
				return
			}

			const classification = classifyUntrustedLinkHref(String(node.properties["href"]))

			if (classification.action === "external") {
				node.properties[EXTERNAL_URL_ATTRIBUTE] = classification.url
				node.properties["href"] = "#"
			} else if (classification.action === "block") {
				delete node.properties["href"]
			}
		})
	}
}

export default rehypeExternalLinks
