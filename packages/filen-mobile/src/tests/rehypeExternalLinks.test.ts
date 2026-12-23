import { describe, it, expect } from "vitest"
import type { Element, Properties, Root } from "hast"
import rehypeExternalLinks from "@/components/textEditor/rehypeExternalLinks"

function propertiesAfter(properties: Properties): Properties {
	const anchor: Element = { type: "element", tagName: "a", properties, children: [] }
	const root: Root = { type: "root", children: [{ type: "element", tagName: "p", properties: {}, children: [anchor] }] }
	const transform = (rehypeExternalLinks as unknown as () => (tree: Root) => void)()

	transform(root)

	return anchor.properties
}

describe("rehypeExternalLinks", () => {
	it.each(["CONTRIBUTING.md", "./docs/guide.md", "/root.md", "?a", "", "file:///etc/hosts", "javascript:alert(1)"])(
		"removes an href that would navigate the editor away: %j",
		href => {
			expect(propertiesAfter({ href, title: "t" })).toEqual({ title: "t" })
		}
	)

	it("keeps a fragment", () => {
		expect(propertiesAfter({ href: "#heading" })).toEqual({ href: "#heading" })
	})

	it("moves an external URL out of the href", () => {
		expect(propertiesAfter({ href: "https://filen.io/Path?q=A" })).toEqual({
			href: "#",
			"data-external-url": "https://filen.io/Path?q=A"
		})
	})

	it("leaves an anchor without an href alone", () => {
		expect(propertiesAfter({ id: "x" })).toEqual({ id: "x" })
	})
})
