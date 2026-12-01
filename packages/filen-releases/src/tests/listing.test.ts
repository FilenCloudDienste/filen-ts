import { describe, expect, it } from "vitest"
import { MAX_LIST_PAGES, compareVersionsDesc, listAll, renderIndex } from "../listing.ts"
import { FakeBucket } from "./fakeBucket.ts"

function listCalls(bucket: FakeBucket): number {
	return bucket.calls.filter(call => call.startsWith("list ")).length
}

describe("listing", () => {
	it("compareVersionsDesc puts numeric versions newest first, then the rest", () => {
		expect(["4.0.10", "4.0.9", "junk", "4.1.0"].sort(compareVersionsDesc)).toEqual(["4.1.0", "4.0.10", "4.0.9", "junk"])
		expect(["b", "4.0.0", "a"].sort(compareVersionsDesc)).toEqual(["4.0.0", "a", "b"])
	})

	it("escapes labels and builds hrefs from encoded segments", () => {
		const html = renderIndex("<b>'x'</b>", [{ href: "/desktop/releases/4.0.1/<img onerror=x>", label: "<img onerror=x>", note: '"&"' }])

		expect(html).not.toContain("<img")
		expect(html).not.toContain("<b>")
		expect(html).toContain("&lt;img onerror=x&gt;")
		expect(html).toContain("&lt;b&gt;&#39;x&#39;&lt;/b&gt;")
		expect(html).toContain("&quot;&amp;&quot;")
		expect(html).toContain('href="/desktop/releases/4.0.1/%3Cimg%20onerror%3Dx%3E"')
	})

	it("listAll stops after MAX_LIST_PAGES pages", async () => {
		const bucket = new FakeBucket(1)

		for (let i = 0; i < MAX_LIST_PAGES + 5; i++) {
			bucket.put(`desktop/releases/4.0.${i}/latest.yml`, "x")
		}

		const listed = await listAll(bucket, "desktop/releases/")

		expect(listed.prefixes).toHaveLength(MAX_LIST_PAGES)
		expect(listCalls(bucket)).toBe(MAX_LIST_PAGES)
	})
})
