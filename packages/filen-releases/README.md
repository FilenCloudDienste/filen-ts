# @filen/releases

The release-download Worker for `releases.filen.io`, serving Filen release artifacts from the `filen-releases` Cloudflare R2 bucket.

- `src/layout.ts`: the bucket layout. `desktop/releases/<version>/<name>` objects are immutable; `desktop/current.json` is the only mutable object and is written last. It keeps no imports, so the plain-Node release scripts load it without `node_modules`.
- `src/worker.ts`: the Worker. `GET`/`HEAD` of `/desktop/latest/<name>` (resolved through the pointer, re-read at most every 30 s per isolate) and `/desktop/releases/<version>/<name>`; `/desktop/latest/` redirects to the current version. Without a valid pointer `/desktop/latest/*` answers 503 with `Retry-After: 60`. The pointer itself is never served. `/`, `/desktop/` and `/desktop/releases/<version>/` are HTML indexes (`public, max-age=60`); `/desktop/` marks the pointer's version `latest` and never shows its rollout. A listing reads at most 20 pages.
- `src/listing.ts`: bucket listing and the index HTML.
- `src/pointer.ts`: parses `desktop/current.json` (`{"version":"x.y.z"}` with an optional integer `stagingPercentage` from 0 to 100; absent means 100).
- `wrangler.jsonc`: the Worker `filen-releases`, the binding `RELEASES` to the bucket `filen-releases` and the custom domain `releases.filen.io`. `workers.dev` and preview URLs are off.

`src/` runs in the Workers runtime: no `node:*` imports, and arktype runs jitless (`src/arkJitless.ts`).

## Routes

| Route                                                             | Answer                                                                                 | `Cache-Control`                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------- |
| `/desktop/latest/latest*.yml`                                     | The current version's manifest, with the pointer's `stagingPercentage` written into it | `no-cache`                            |
| `/desktop/latest/<name>`                                          | The current version's object                                                           | `public, max-age=300`                 |
| `/desktop/releases/<version>/<name>`                              | The object                                                                             | `public, max-age=31536000, immutable` |
| `/`, `/desktop/`, `/desktop/releases/<version>/`                  | HTML index                                                                             | `public, max-age=60`                  |
| `/desktop/latest/`                                                | 302 to `/desktop/releases/<current version>/`                                          | `no-store`                            |
| `/desktop`, `/desktop/releases/<version>`                         | 301 to the same path with a trailing slash                                             | `no-store`                            |
| `/desktop/latest/*` without a valid pointer, or an internal error | 503 with `Retry-After: 60`                                                             | `no-store`                            |
| Anything else; a method other than `GET`/`HEAD`                   | 404; 405 with `Allow: GET, HEAD`                                                       | `no-store`                            |

Object responses carry an `ETag` (and `Last-Modified`, except a manifest under `/desktop/latest/`, whose bytes depend on the pointer), answer conditional requests (304/412) and a single `Range` (206/416).

A manifest under `/desktop/latest/` also names its files by their versioned path: every bare file name in `files[].url` and the legacy `path` becomes `../releases/<version>/<name>`. electron-updater finds the installed version's blockmap by swapping the version inside a file's URL, so a differential download asks for `/desktop/releases/<installed>/<name>.blockmap`. Hashes and sizes are unchanged, and the downloaded file keeps its bare name.

## Layout and pointer

- `desktop/releases/<version>/<name>`: a stable release's artifacts and its electron-updater manifests. Artifacts are uploaded before the manifests that name them, and an uploaded version is never rewritten.
- `desktop/current.json`: `{"version":"x.y.z"}` plus an optional `stagingPercentage`. It is written last, after every object of the version it names, so switching it is the release. Each isolate re-reads it at most every 30 s, so a rewrite is live everywhere within 30 s.

## Local checks

```sh
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run bundle   # wrangler deploy --dry-run into .wrangler/bundle; needs no credentials or network
```

CI runs all four. A tag `filen-releases@<version>` matching `package.json`'s `version` deploys the Worker (`.github/workflows/deploy-releases.yml`): it checks the tag and the secrets, runs lint, typecheck and tests, deploys with `wrangler deploy` and then fetches `https://releases.filen.io/desktop/`.

## Rollout

`.github/workflows/rollout-desktop.yml` rewrites only the pointer's `stagingPercentage` on R2; the manifests are never re-uploaded. `0` pauses the rollout.

## Rollback

Dispatch `rollout-desktop.yml` with `mode: rollback` and the older `version`. The version must be stable, exist on R2 and be older than the live one. The pointer then names it, with the staging its GitHub-release manifests carry. It is visible within 30 s per isolate. Clients already on the newer version do not downgrade (electron-updater never does without `allowDowngrade`); the rollback stops further installs of the bad version.

## Promote

Dispatch `rollout-desktop.yml` with `mode: promote` and a newer `version`. The version must be stable, exist on R2 and be newer than the live one, or no pointer may exist yet. The pointer then names it, with the given percentage or, without one, the staging its GitHub-release manifests carry. This finishes a release run that stopped after uploading its files but before writing the pointer.

## Re-run recovery

A desktop release re-run whose version is already on R2 (`desktop/releases/<version>/latest.yml` exists) uploads nothing and never moves the pointer, so a rollout's staging or a rollback survives it. It reads the version's own stored copies back (or the served feed when it does write the pointer) and finishes the GitHub release, marked Latest only when the pointer names it. A run that stopped before its pointer write is finished with `mode: promote`.

## Legacy 3.x feed

The frozen `cdn.filen.io` 3.x feed is maintained outside CI. The 3.x → 4.x bridge is published to it by hand, with the legacy CDN upload script and the GitHub release artifacts.

## Setup checklist

1. Workers Paid plan on the account that owns the `filen.io` zone. Cloudflare's CDN terms send "video and other large files" to the paid Developer Platform services, and R2 is one of them.
2. Create the R2 bucket `filen-releases` in that account. Public access and `r2.dev` stay off; the Worker is the only way in.
3. Create an R2 API token with Object Read & Write on `filen-releases`. Store it as the GitHub secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
4. Create an account API token and store it as `CLOUDFLARE_RELEASES_DEPLOY_TOKEN`. The Worker deploy needs:
    - Account: Workers Scripts: Edit; Workers R2 Storage: Read (Edit also works).
    - Zone `filen.io`: Zone: Read; Workers Routes: Edit; DNS: Edit. DNS: Edit is needed only to create the custom domain and can be removed after the first deploy.

    Confirm the secret `CLOUDFLARE_ACCOUNT_ID` is set.

5. No DNS record exists yet for `releases.filen.io`; the first deploy creates it.
6. Push the tag `filen-releases@0.0.1` and check that `https://releases.filen.io/desktop/` renders. Then run the manual checks below.
7. Only then tag a desktop release. The desktop release and rollout workflows refuse to run without the R2 secrets.

## Manual checks on the first deploy

The tests run against an in-memory bucket, so two behaviours of the real runtime are checked by hand once (`curl -sI` / `curl -s -D -`):

- R2 `onlyIf`: `If-None-Match` with the object's ETag on `GET /desktop/releases/<v>/<name>` answers 304; `If-Match: "x"` answers 412; a `Range` with a matching `If-None-Match` answers 304, not 206.
- `HEAD /desktop/latest/<name>` keeps `Content-Length` equal to the object size (the response has a null body).
