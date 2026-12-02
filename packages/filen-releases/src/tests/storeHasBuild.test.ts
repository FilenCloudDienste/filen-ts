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
	const aab = "aa".repeat(32)
	const other = "bb".repeat(32)

	function play(bundles: unknown[], discard = 204): { fetch: typeof fetch; calls: Call[] } {
		return fakeFetch(call => {
			if (call.url === "https://oauth2.googleapis.com/token") return { json: { access_token: "token" } }
			if (call.url === base && call.method === "POST") return { json: { id: "edit1" } }
			if (call.url === `${base}/edit1/bundles`) return { json: { bundles } }
			if (call.url === `${base}/edit1` && call.method === "DELETE") return { status: discard, json: {} }

			return { status: 500 }
		})
	}

	function check(bundles: unknown[], versionCode = 420, discard = 204): Promise<boolean> {
		return playHasVersionCode({
			packageName: "io.filen.app",
			versionCode,
			sha256: aab,
			serviceAccount,
			fetch: play(bundles, discard).fetch
		})
	}

	it("finds this exact build by versionCode and sha256, and discards its edit", async () => {
		const { fetch, calls } = play([
			{ versionCode: 419, sha256: other },
			{ versionCode: 420, sha256: aab }
		])

		expect(
			await playHasVersionCode({
				packageName: "io.filen.app",
				versionCode: 420,
				sha256: aab,
				serviceAccount,
				fetch,
				now: () => 1_000_000
			})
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
		expect(await check([{ versionCode: 420, sha256: aab }], 421)).toBe(false)
		expect(await check([], 421)).toBe(false)
	})

	it("refuses a different build under the same versionCode", async () => {
		await expect(check([{ versionCode: 420, sha256: other }])).rejects.toThrow(/different build/)
	})

	it("keeps the answer when discarding the read-only edit fails", async () => {
		expect(await check([{ versionCode: 420, sha256: aab }], 420, 500)).toBe(true)
	})

	it("throws on an API error instead of answering", async () => {
		const { fetch } = fakeFetch(() => ({ status: 403, json: { error: "denied" } }))

		await expect(
			playHasVersionCode({ packageName: "io.filen.app", versionCode: 420, sha256: aab, serviceAccount, fetch })
		).rejects.toThrow(/403/)
	})
})

describe("testFlightHasBuild", () => {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
	const key = { keyId: "KEY123", issuerId: "issuer-uuid", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }
	const api = "https://api.appstoreconnect.apple.com/v1"

	function asc(builds: unknown[]): { fetch: typeof fetch; calls: Call[] } {
		return fakeFetch(call => {
			if (call.url === `${api}/apps?filter%5BbundleId%5D=io.filen.app`) {
				return {
					json: {
						data: [
							{ id: "widget", attributes: { bundleId: "io.filen.app.widget" } },
							{ id: "app1", attributes: { bundleId: "io.filen.app" } }
						]
					}
				}
			}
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
		expect(payload).toEqual({ iss: "issuer-uuid", iat: 1000, exp: 1600, aud: "appstoreconnect-v1" })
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
