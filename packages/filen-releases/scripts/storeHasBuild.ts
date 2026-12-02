import { createSign } from "node:crypto"

// Whether a store already holds a build, so a re-run of a release skips an upload the store would refuse as a duplicate
// while any other store failure still fails the run. Plain Node, no node_modules.
//
//   node scripts/storeHasBuild.ts play <package> <versionCode>
//     GOOGLE_SERVICE_ACCOUNT_JSON: the Play Developer API service account.
//   node scripts/storeHasBuild.ts testflight <bundleId> <version> <buildNumber>
//     APP_STORE_CONNECT_API_KEY_ID, APP_STORE_CONNECT_API_KEY_ISSUER_ID, APP_STORE_CONNECT_API_KEY (the .p8 text).
//
// Prints true or false; any API error exits 1 with an ::error:: line.

interface Clock {
	fetch?: typeof fetch
	now?: () => number
}

const PLAY_API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications"
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
const ASC_API = "https://api.appstoreconnect.apple.com/v1"

function base64url(value: string | Buffer): string {
	return Buffer.from(value).toString("base64url")
}

function jwt(header: object, payload: object, sign: (data: string) => Buffer): string {
	const data = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`

	return `${data}.${base64url(sign(data))}`
}

async function json(response: Response, what: string): Promise<unknown> {
	if (!response.ok) {
		throw new Error(`${what}: HTTP ${response.status} ${await response.text()}`)
	}

	return response.status === 204 ? null : response.json()
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && key in value ? (value as Record<string, unknown>)[key] : undefined
}

export async function playHasVersionCode(
	options: { packageName: string; versionCode: number; serviceAccount: { client_email: string; private_key: string } } & Clock
): Promise<boolean> {
	const { packageName, versionCode, serviceAccount, fetch: request = fetch, now = Date.now } = options
	const iat = Math.floor(now() / 1000)
	const assertion = jwt(
		{ alg: "RS256", typ: "JWT" },
		{
			iss: serviceAccount.client_email,
			scope: "https://www.googleapis.com/auth/androidpublisher",
			aud: GOOGLE_TOKEN,
			iat,
			exp: iat + 3600
		},
		data => createSign("RSA-SHA256").update(data).sign(serviceAccount.private_key)
	)
	const token = field(
		await json(
			await request(GOOGLE_TOKEN, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString()
			}),
			"Google token"
		),
		"access_token"
	)

	if (typeof token !== "string") {
		throw new Error("Google token: no access_token")
	}

	const headers = { Authorization: `Bearer ${token}` }
	const edits = `${PLAY_API}/${encodeURIComponent(packageName)}/edits`
	const edit = field(await json(await request(edits, { method: "POST", headers }), "Play edit"), "id")

	if (typeof edit !== "string") {
		throw new Error("Play edit: no id")
	}

	try {
		const bundles = field(await json(await request(`${edits}/${edit}/bundles`, { headers }), "Play bundles"), "bundles") ?? []

		if (!Array.isArray(bundles)) {
			throw new Error("Play bundles: not a list")
		}

		return bundles.some(bundle => field(bundle, "versionCode") === versionCode)
	} finally {
		// The edit is only read; discarding it leaves the Console as it was.
		await json(await request(`${edits}/${edit}`, { method: "DELETE", headers }), "Play edit delete")
	}
}

export async function testFlightHasBuild(
	options: { bundleId: string; version: string; buildNumber: string; keyId: string; issuerId: string; privateKey: string } & Clock
): Promise<boolean> {
	const { bundleId, version, buildNumber, keyId, issuerId, privateKey, fetch: request = fetch, now = Date.now } = options
	const iat = Math.floor(now() / 1000)
	const token = jwt({ alg: "ES256", kid: keyId, typ: "JWT" }, { iss: issuerId, iat, exp: iat + 1200, aud: "appstoreconnect-v1" }, data =>
		createSign("SHA256").update(data).sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
	)
	const headers = { Authorization: `Bearer ${token}` }
	const apps = field(
		await json(
			await request(`${ASC_API}/apps?${new URLSearchParams({ "filter[bundleId]": bundleId, limit: "1" })}`, { headers }),
			"App Store Connect apps"
		),
		"data"
	)
	const app = Array.isArray(apps) ? field(apps[0], "id") : undefined

	if (typeof app !== "string") {
		throw new Error(`App Store Connect has no app ${bundleId}`)
	}

	const query = new URLSearchParams({
		"filter[app]": app,
		"filter[version]": buildNumber,
		"filter[preReleaseVersion.version]": version,
		limit: "1"
	})
	const builds = field(await json(await request(`${ASC_API}/builds?${query}`, { headers }), "App Store Connect builds"), "data")

	return Array.isArray(builds) && builds.length > 0
}

function required(name: string): string {
	const value = process.env[name]

	if (!value) {
		throw new Error(`${name} is not set`)
	}

	return value
}

async function main(args: string[]): Promise<boolean> {
	const [store, ...rest] = args

	if (store === "play" && rest.length === 2) {
		const [packageName = "", code = ""] = rest
		const versionCode = Number(code)

		if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
			throw new Error(`invalid versionCode ${JSON.stringify(code)}`)
		}

		const account: unknown = JSON.parse(required("GOOGLE_SERVICE_ACCOUNT_JSON"))
		const clientEmail = field(account, "client_email")
		const privateKey = field(account, "private_key")

		if (typeof clientEmail !== "string" || typeof privateKey !== "string") {
			throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON has no client_email and private_key")
		}

		return playHasVersionCode({ packageName, versionCode, serviceAccount: { client_email: clientEmail, private_key: privateKey } })
	}

	if (store === "testflight" && rest.length === 3) {
		const [bundleId = "", version = "", buildNumber = ""] = rest

		return testFlightHasBuild({
			bundleId,
			version,
			buildNumber,
			keyId: required("APP_STORE_CONNECT_API_KEY_ID"),
			issuerId: required("APP_STORE_CONNECT_API_KEY_ISSUER_ID"),
			privateKey: required("APP_STORE_CONNECT_API_KEY")
		})
	}

	throw new Error("usage: node scripts/storeHasBuild.ts play <package> <versionCode> | testflight <bundleId> <version> <buildNumber>")
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(
		found => process.stdout.write(`${found}\n`),
		(error: unknown) => {
			process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`)
			process.exit(1)
		}
	)
}
