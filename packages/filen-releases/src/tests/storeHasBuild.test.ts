import { createVerify, generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import { playHasVersionCode, testFlightHasBuild } from "../../scripts/storeHasBuild.ts"

type Call = { url: string; method: string; body: string; auth: string | null }

function fakeFetch(answer: (call: Call) => { status?: number; json?: unknown }): { fetch: typeof fetch; calls: Call[] } {
	const calls: Call[] = []

	return {
		calls,
		fetch: async (input, init) => {
			const call = {
				url: String(input),
				method: init?.method ?? "GET",
				body: typeof init?.body === "string" ? init.body : "",
				auth: new Headers(init?.headers).get("Authorization")
			}

			calls.push(call)

			const { status = 200, json = {} } = answer(call)

			return new Response(status === 204 ? null : JSON.stringify(json), { status })
		}
	}
}

function jwtParts(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signed: string; signature: Buffer } {
	const [header = "", payload = "", signature = ""] = token.split(".")

	return {
		header: JSON.parse(Buffer.from(header, "base64url").toString()),
		payload: JSON.parse(Buffer.from(payload, "base64url").toString()),
		signed: `${header}.${payload}`,
		signature: Buffer.from(signature, "base64url")
	}
}

describe("playHasVersionCode", () => {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
	const serviceAccount = {
		client_email: "ci@example.iam.gserviceaccount.com",
		private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
	}
	const base = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/io.filen.app/edits"

	function play(bundles: unknown[]): { fetch: typeof fetch; calls: Call[] } {
		return fakeFetch(call => {
			if (call.url === "https://oauth2.googleapis.com/token") return { json: { access_token: "token" } }
			if (call.url === base && call.method === "POST") return { json: { id: "edit1" } }
			if (call.url === `${base}/edit1/bundles`) return { json: { bundles } }
			if (call.url === `${base}/edit1` && call.method === "DELETE") return { status: 204, json: {} }

			return { status: 500 }
		})
	}

	it("finds an uploaded versionCode and discards its edit", async () => {
		const { fetch, calls } = play([{ versionCode: 419 }, { versionCode: 420 }])

		expect(
			await playHasVersionCode({ packageName: "io.filen.app", versionCode: 420, serviceAccount, fetch, now: () => 1_000_000 })
		).toBe(true)
		expect(calls.at(-1)?.method).toBe("DELETE")
		expect(calls.slice(1).every(call => call.auth === "Bearer token")).toBe(true)

		const assertion = new URLSearchParams(calls[0]?.body).get("assertion") ?? ""
		const { header, payload, signed, signature } = jwtParts(assertion)

		expect(header).toEqual({ alg: "RS256", typ: "JWT" })
		expect(payload).toEqual({
			iss: serviceAccount.client_email,
			scope: "https://www.googleapis.com/auth/androidpublisher",
			aud: "https://oauth2.googleapis.com/token",
			iat: 1000,
			exp: 4600
		})
		expect(createVerify("RSA-SHA256").update(signed).verify(publicKey, signature)).toBe(true)
	})

	it("answers false when the versionCode is not uploaded, including no bundles at all", async () => {
		expect(
			await playHasVersionCode({
				packageName: "io.filen.app",
				versionCode: 421,
				serviceAccount,
				fetch: play([{ versionCode: 420 }]).fetch
			})
		).toBe(false)
		expect(await playHasVersionCode({ packageName: "io.filen.app", versionCode: 421, serviceAccount, fetch: play([]).fetch })).toBe(
			false
		)
	})

	it("throws on an API error instead of answering", async () => {
		const { fetch } = fakeFetch(() => ({ status: 403, json: { error: "denied" } }))

		await expect(playHasVersionCode({ packageName: "io.filen.app", versionCode: 420, serviceAccount, fetch })).rejects.toThrow(/403/)
	})
})

describe("testFlightHasBuild", () => {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
	const key = { keyId: "KEY123", issuerId: "issuer-uuid", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }
	const api = "https://api.appstoreconnect.apple.com/v1"

	function asc(builds: unknown[]): { fetch: typeof fetch; calls: Call[] } {
		return fakeFetch(call => {
			if (call.url === `${api}/apps?filter%5BbundleId%5D=io.filen.app&limit=1`) return { json: { data: [{ id: "app1" }] } }
			if (
				call.url ===
				`${api}/builds?filter%5Bapp%5D=app1&filter%5Bversion%5D=88&filter%5BpreReleaseVersion.version%5D=4.0.20&limit=1`
			) {
				return { json: { data: builds } }
			}

			return { status: 500 }
		})
	}

	it("finds an uploaded build with an ES256 token", async () => {
		const { fetch, calls } = asc([{ id: "build1" }])

		expect(
			await testFlightHasBuild({
				bundleId: "io.filen.app",
				version: "4.0.20",
				buildNumber: "88",
				...key,
				fetch,
				now: () => 1_000_000
			})
		).toBe(true)

		const { header, payload, signed, signature } = jwtParts((calls[0]?.auth ?? "").replace("Bearer ", ""))

		expect(header).toEqual({ alg: "ES256", kid: "KEY123", typ: "JWT" })
		expect(payload).toEqual({ iss: "issuer-uuid", iat: 1000, exp: 2200, aud: "appstoreconnect-v1" })
		expect(createVerify("SHA256").update(signed).verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(true)
	})

	it("answers false when the build is not there", async () => {
		expect(
			await testFlightHasBuild({ bundleId: "io.filen.app", version: "4.0.20", buildNumber: "88", ...key, fetch: asc([]).fetch })
		).toBe(false)
	})

	it("throws when the app is unknown or the API fails", async () => {
		await expect(
			testFlightHasBuild({
				bundleId: "io.filen.app",
				version: "4.0.20",
				buildNumber: "88",
				...key,
				fetch: fakeFetch(() => ({ json: { data: [] } })).fetch
			})
		).rejects.toThrow(/io.filen.app/)
		await expect(
			testFlightHasBuild({
				bundleId: "io.filen.app",
				version: "4.0.20",
				buildNumber: "88",
				...key,
				fetch: fakeFetch(() => ({ status: 401 })).fetch
			})
		).rejects.toThrow(/401/)
	})
})
