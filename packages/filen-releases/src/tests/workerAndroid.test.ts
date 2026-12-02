import { describe, expect, it } from "vitest"
import { ANDROID_POINTER_KEY } from "../layout.ts"
import { createWorker } from "../worker.ts"
import { FakeBucket } from "./fakeBucket.ts"

const ORIGIN = "https://releases.filen.io"
const CERT = "0123456789abcdef".repeat(4)
const APK_SUM = "ab".repeat(32)

function setup(options: { pointer?: boolean; sums?: string } = {}): {
	bucket: FakeBucket
	fetch: (path: string, method?: string) => Promise<Response>
} {
	const bucket = new FakeBucket()
	const worker = createWorker(() => 0)

	bucket.put("android/releases/4.0.19/SHA256SUMS", `${"cd".repeat(32)}  Filen.apk\n`)
	bucket.put("android/releases/4.0.19/Filen.apk", "old apk", "application/vnd.android.package-archive")
	bucket.put("android/releases/4.0.20/SHA256SUMS", options.sums ?? `${APK_SUM}  Filen.apk\n`)
	bucket.put("android/releases/4.0.20/Filen.apk", "apk", "application/vnd.android.package-archive")
	bucket.put("archive/ios/4.0.20/SHA256SUMS", `${"ef".repeat(32)}  Filen.ipa\n`)
	bucket.put("archive/ios/4.0.20/Filen.ipa", "ipa")
	bucket.put("archive/web/1.2.3/filen-web.tar.gz", "tarball")

	if (options.pointer !== false) {
		bucket.put(ANDROID_POINTER_KEY, `{"version":"4.0.20","versionCode":420,"certificateSha256":"${CERT}"}\n`)
	}

	return {
		bucket,
		fetch: (path, method = "GET") => worker.fetch(new Request(`${ORIGIN}${path}`, { method }), { RELEASES: bucket })
	}
}

function expectUnavailable(response: Response): void {
	expect(response.status).toBe(503)
	expect(response.headers.get("Cache-Control")).toBe("no-store")
	expect(response.headers.get("Retry-After")).toBe("60")
}

describe("android routes", () => {
	it("the landing page links to desktop and android", async () => {
		const text = await (await setup().fetch("/")).text()

		expect(text).toContain('href="/desktop/"')
		expect(text).toContain('href="/android/"')
	})

	it("redirects /android to /android/", async () => {
		const response = await setup().fetch("/android")

		expect(response.status).toBe(301)
		expect(response.headers.get("Location")).toBe("/android/")
	})

	it("lists versions newest first with latest on the pointer", async () => {
		const response = await setup().fetch("/android/")
		const text = await response.text()

		expect(response.status).toBe(200)
		expect(text.indexOf("4.0.20/")).toBeLessThan(text.indexOf("4.0.19/"))
		expect(text).toContain('href="/android/releases/4.0.20/"')
		expect(text).toContain("latest")
		expect(text).toContain(CERT)
	})

	it("lists a version's objects", async () => {
		const text = await (await setup().fetch("/android/releases/4.0.20/")).text()

		expect(text).toContain('href="/android/releases/4.0.20/Filen.apk"')
		expect(text).toContain('href="/android/releases/4.0.20/SHA256SUMS"')
	})

	it("serves a stored APK immutable with its content type", async () => {
		const response = await setup().fetch("/android/releases/4.0.20/Filen.apk")

		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Type")).toBe("application/vnd.android.package-archive")
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
		expect(await response.text()).toBe("apk")
	})

	it("latest redirects to the pointer's version", async () => {
		const { fetch } = setup()

		expect((await fetch("/android/latest/")).headers.get("Location")).toBe("/android/releases/4.0.20/")
		expect((await fetch("/android/latest/Filen.apk")).headers.get("Location")).toBe("/android/releases/4.0.20/Filen.apk")
		expect((await fetch("/android/latest/SHA256SUMS")).headers.get("Location")).toBe("/android/releases/4.0.20/SHA256SUMS")
	})

	it("latest.json describes the live APK", async () => {
		const response = await setup().fetch("/android/latest.json")

		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8")
		expect(response.headers.get("Cache-Control")).toBe("no-cache")
		expect(await response.json()).toEqual({
			version: "4.0.20",
			versionCode: 420,
			apk: "/android/releases/4.0.20/Filen.apk",
			sha256: APK_SUM,
			certificateSha256: CERT
		})
	})

	it("without a pointer latest and latest.json are 503", async () => {
		const { fetch } = setup({ pointer: false })

		expectUnavailable(await fetch("/android/latest/"))
		expectUnavailable(await fetch("/android/latest/Filen.apk"))
		expectUnavailable(await fetch("/android/latest.json"))
	})

	it("latest.json is 503 when the live version's sums do not name the APK", async () => {
		expectUnavailable(await setup({ sums: `${APK_SUM}  Other.apk\n` }).fetch("/android/latest.json"))
		expectUnavailable(await setup({ sums: "garbage\n" }).fetch("/android/latest.json"))
	})

	it("android/current.json is not public", async () => {
		expect((await setup().fetch("/android/current.json")).status).toBe(404)
	})

	it("never serves or lists the archives", async () => {
		const { fetch } = setup()

		for (const path of [
			"/archive/",
			"/archive/ios/4.0.20/Filen.ipa",
			"/archive/web/1.2.3/filen-web.tar.gz",
			"/android/releases/4.0.20/..%2F..%2F..%2Farchive%2Fios%2F4.0.20%2FFilen.ipa",
			"/android/releases/..%2F..%2Farchive%2Fios/4.0.20/Filen.ipa",
			"/android/latest/..%2F..%2Farchive%2Fios%2F4.0.20%2FFilen.ipa"
		]) {
			const response = await fetch(path)

			expect(response.status, path).not.toBe(200)
			expect(await response.text(), path).not.toBe("ipa")
		}
	})

	it("latest.json reads the immutable sums once per live version", async () => {
		const { bucket, fetch } = setup()

		await fetch("/android/latest.json")
		await fetch("/android/latest.json")

		expect(bucket.calls.filter(call => call === "get android/releases/4.0.20/SHA256SUMS")).toHaveLength(1)
	})
})
