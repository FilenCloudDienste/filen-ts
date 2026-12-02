import { createSign } from "node:crypto"

// Whether a store already holds a build, so a re-run of a release skips an upload the store would refuse as a duplicate
// while any other store failure still fails the run. Plain Node, no node_modules.
//
//   node scripts/storeHasBuild.ts play <package> <versionCode> <sha256 of the AAB>
//     GOOGLE_SERVICE_ACCOUNT_JSON: the Play Developer API service account.
//   node scripts/storeHasBuild.ts testflight <bundleId> <version> <buildNumber>
//     APP_STORE_CONNECT_API_KEY_ID, APP_STORE_CONNECT_API_KEY_ISSUER_ID, APP_STORE_CONNECT_API_KEY (the .p8 text).
//
// Prints true or false; any API error exits 1 with an ::error:: line. Play answers true only for this exact AAB (its
// sha256) and refuses a different build under the same versionCode. App Store Connect exposes no build hash: a
// TestFlight build with this version and build number counts as this build; a different one would already be refused
// by the R2 and GitHub release checks that follow, which compare this run's bytes.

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
	options: {
		packageName: string
		versionCode: number
		sha256: string
		serviceAccount: { client_email: string; private_key: string }
	} & Clock
): Promise<boolean> {
	const { packageName, versionCode, sha256, serviceAccount, fetch: request = fetch, now = Date.now } = options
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

	let bundles: unknown

	try {
		bundles = field(await json(await request(`${edits}/${edit}/bundles`, { headers }), "Play bundles"), "bundles") ?? []
	} finally {
		// The edit is only read and expires on its own: a failed discard is reported, never the answer.
		const discarded = await request(`${edits}/${edit}`, { method: "DELETE", headers }).catch((error: unknown) => error)

		if (!(discarded instanceof Response) || !discarded.ok) {
			process.stderr.write(`::warning::could not discard the read-only Play edit ${edit}\n`)
		}
	}

	if (!Array.isArray(bundles)) {
		throw new Error("Play bundles: not a list")
	}

	const same = bundles.filter(bundle => field(bundle, "versionCode") === versionCode)

	if (same.length === 0) {
		return false
	}

	if (same.some(bundle => field(bundle, "sha256") === sha256)) {
		return true
	}

	throw new Error(`Play already holds versionCode ${versionCode} from a different build (sha256 ${String(field(same[0], "sha256"))})`)
}

export async function testFlightHasBuild(
	options: { bundleId: string; version: string; buildNumber: string; keyId: string; issuerId: string; privateKey: string } & Clock
): Promise<boolean> {
	const { bundleId, version, buildNumber, keyId, issuerId, privateKey, fetch: request = fetch, now = Date.now } = options
	const iat = Math.floor(now() / 1000)
	const token = jwt({ alg: "ES256", kid: keyId, typ: "JWT" }, { iss: issuerId, iat, exp: iat + 600, aud: "appstoreconnect-v1" }, data =>
		createSign("SHA256").update(data).sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
	)
	const headers = { Authorization: `Bearer ${token}` }
	// The filter is not documented as exact: the app is the one whose bundle ID is this one.
	const apps = field(
		await json(
			await request(`${ASC_API}/apps?${new URLSearchParams({ "filter[bundleId]": bundleId })}`, { headers }),
			"App Store Connect apps"
		),
		"data"
	)
	const app = Array.isArray(apps)
		? field(
				apps.find(candidate => field(field(candidate, "attributes"), "bundleId") === bundleId),
				"id"
			)
		: undefined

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

	if (store === "play" && rest.length === 3) {
		const [packageName = "", code = "", sha256 = ""] = rest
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

		if (!/^[0-9a-f]{64}$/.test(sha256)) {
			throw new Error(`invalid sha256 ${JSON.stringify(sha256)}`)
		}

		return playHasVersionCode({
			packageName,
			versionCode,
			sha256,
			serviceAccount: { client_email: clientEmail, private_key: privateKey }
		})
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

	throw new Error(
		"usage: node scripts/storeHasBuild.ts play <package> <versionCode> <sha256> | testflight <bundleId> <version> <buildNumber>"
	)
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
