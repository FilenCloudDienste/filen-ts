# @filen/releases

The release-download Worker for `releases.filen.io`, serving Filen release artifacts from the `filen-releases` Cloudflare R2 bucket.

- `src/layout.ts`: the bucket layout. `desktop/releases/<version>/<name>` objects are immutable; `desktop/current.json` is the only mutable object and is written last. It imports only the import-free `filen-shared/src/releaseFiles.ts` (the release rules: stable versions and their order, manifest and object names, manifest lines), by relative path, so the plain-Node release scripts load it without `node_modules`.
- `src/worker.ts`: the Worker. `GET`/`HEAD` of `/desktop/latest/<name>` (resolved through the pointer, re-read at most every 30 s per isolate) and `/desktop/releases/<version>/<name>`; `/desktop/latest/` and every file there but a manifest redirect to the current version. Without a valid pointer `/desktop/latest/*` answers 503 with `Retry-After: 60`. The pointer itself is never served. `/`, `/desktop/` and `/desktop/releases/<version>/` are HTML indexes (`public, max-age=60`); `/desktop/` marks the pointer's version `latest` and never shows its rollout. A listing reads at most 20 pages.
- `src/listing.ts`: bucket listing and the index HTML.
- `src/pointer.ts`: parses `desktop/current.json` (`{"version":"x.y.z"}` with an optional integer `stagingPercentage` from 0 to 100; absent means 100).
- `wrangler.jsonc`: the Worker `filen-releases`, the binding `RELEASES` to the bucket `filen-releases` and the custom domain `releases.filen.io`. `workers.dev` and preview URLs are off.

`src/` runs in the Workers runtime: no `node:*` imports, and arktype runs jitless (`src/arkJitless.ts`).

## Routes

| Route                                                             | Answer                                                                                 | `Cache-Control`                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------- |
| `/desktop/latest/latest*.yml`                                     | The current version's manifest, with the pointer's `stagingPercentage` written into it | `no-cache`                            |
| `/desktop/latest/<name>`, `<name>` not a manifest                 | 302 to `/desktop/releases/<current version>/<name>`                                    | `no-store`                            |
| `/desktop/releases/<version>/<name>`                              | The object                                                                             | `public, max-age=31536000, immutable` |
| `/`, `/desktop/`, `/desktop/releases/<version>/`                  | HTML index                                                                             | `public, max-age=60`                  |
| `/desktop/latest/`                                                | 302 to `/desktop/releases/<current version>/`                                          | `no-store`                            |
| `/desktop`, `/desktop/releases/<version>`                         | 301 to the same path with a trailing slash                                             | `no-store`                            |
| `/desktop/latest/*` without a valid pointer, or an internal error | 503 with `Retry-After: 60`                                                             | `no-store`                            |
| Anything else; a method other than `GET`/`HEAD`                   | 404; 405 with `Allow: GET, HEAD`                                                       | `no-store`                            |

A download through `/desktop/latest/` therefore always comes from an immutable URL: a resumed download never splices two versions, and no cache keeps serving a version the pointer has left. The redirect reads only the pointer.

Object responses carry an `ETag` (and `Last-Modified`, except a manifest under `/desktop/latest/`, whose bytes depend on the pointer), answer conditional requests (304/412) and a single `Range` (206/416).

A manifest under `/desktop/latest/` also names its files by their versioned path: every bare file name in `files[].url` and the legacy `path` becomes `../releases/<version>/<name>`. electron-updater finds the installed version's blockmap by swapping the version inside a file's URL, so a differential download asks for `/desktop/releases/<installed>/<name>.blockmap`. Hashes and sizes are unchanged, and the downloaded file keeps its bare name.

## Layout and pointer

- `desktop/releases/<version>/<name>`: a stable release's artifacts and its electron-updater manifests. `SHA256SUMS` is uploaded first, so any stored object of a version comes with the sums a rebuild is compared with; artifacts go up before the manifests that name them, `latest.yml` last, and an uploaded version is never rewritten.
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

`.github/workflows/rollout-desktop.yml` rewrites only the pointer's `stagingPercentage` on R2; the manifests are never re-uploaded. `0` pauses the rollout. A pause holds update offers only: `/desktop/latest/<artifact>` and the `latest` mark on `/desktop/` still serve the paused version to new installs. To stop new installs of a bad version, roll back. Every mode reads the version's manifests from its stored copies on R2 (`/desktop/releases/<version>/`, checked against its stored `SHA256SUMS`), never from the GitHub release, so a pause works while the release is still a draft.

## Rollback

Dispatch `rollout-desktop.yml` with `mode: rollback` and the older `version`. The version must be stable, exist on R2 and be older than the live one. The pointer then names it, with the staging its manifests carry (100 unless a percentage is given). It is visible within 30 s per isolate. Clients already on the newer version do not downgrade (electron-updater never does without `allowDowngrade`); the rollback stops further installs of the bad version.

## Promote

Dispatch `rollout-desktop.yml` with `mode: promote` and a newer `version`. The version must be stable, exist on R2 and be newer than the live one, or no pointer may exist yet. Its manifests come from its stored copies on R2, as for a rollback. The pointer then names it, with the given percentage or, without one, 100. Promote is the manual way to point the feed forward, for example at a published release left behind by a rollback; a run that stopped before its pointer write recovers by itself (below).

Promote does not change which GitHub release is marked Latest. Afterwards run `gh release edit filen-desktop@<version> --latest`.

## Re-run recovery

Recover a failed desktop release with **Re-run failed jobs**, never "Re-run all jobs" or a re-pushed tag: a rebuild signs new bytes that differ from the immutable copies already on R2. Before anything is attached, the release workflow compares the run's `SHA256SUMS` with the copy stored on R2 (when the version is stored) and with the GitHub release's (when it is published), and refuses a rebuild. A published release's assets are never replaced; a draft's are.

A re-run whose version is already on R2 (`desktop/releases/<version>/latest.yml` exists; it is uploaded last of the version's objects) uploads nothing:

- The version is live: the pointer is kept, with any staging a rollout set.
- A newer version is live: the pointer is left.
- An older version is live and the GitHub release was already published, as after a rollback: the pointer is left, with a warning naming `mode: promote`.
- An older version is live and the GitHub release is still a draft, or no pointer exists: a run that stopped before its pointer write. The stored `SHA256SUMS` must equal the run's, and the pointer is then written.

It reads the served feed back when it wrote the pointer and the version's own stored copies otherwise, then finishes the GitHub release, marked Latest only when the pointer names it.

Rolling back a version whose GitHub release is still a draft, then re-running that release's failed jobs, points the feed at it again: the draft reads as a run that stopped before its pointer write. Re-run only to finish a release; to keep a rollback of a draft, publish or delete the draft first.

## Legacy 3.x feed

The frozen `cdn.filen.io` 3.x feed is maintained outside CI. The 3.x → 4.x bridge is published to it by hand, with the legacy CDN upload script and the GitHub release artifacts.

## Setup checklist

On a fresh account:

1. Workers Paid plan on the account that owns the `filen.io` zone. Cloudflare's CDN terms send "video and other large files" to the paid Developer Platform services, and R2 is one of them.
2. Create the R2 bucket `filen-releases` in that account. Public access and `r2.dev` stay off; the Worker is the only way in.
3. Create an R2 API token with Object Read & Write on `filen-releases`. Store it as the GitHub secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
4. Create an account API token and store it as `CLOUDFLARE_RELEASES_DEPLOY_TOKEN`. The Worker deploy needs:
    - Account: Workers Scripts: Edit; Workers R2 Storage: Read (Edit also works).
    - Zone `filen.io`: Zone: Read; Workers Routes: Edit. While no custom domain `releases.filen.io` exists yet, also DNS: Edit, which the first deploy needs to create it; remove it afterwards.

    Confirm the secret `CLOUDFLARE_ACCOUNT_ID` is set.

5. Push a tag `filen-releases@<version>` and check that `https://releases.filen.io/desktop/` renders. On a fresh account the first deploy creates the custom domain. Then run the manual checks below.
6. Only then tag a desktop release. The desktop release and rollout workflows refuse to run without the R2 secrets.

The R2 write secrets and the deploy token are repository secrets, which any workflow on any branch a writer pushes can read. They can instead live in a protected GitHub Environment (for example `releases`) whose deployment refs are limited to `main` and the `filen-desktop@*` and `filen-releases@*` tags, with `environment: releases` on the jobs that use them (the release `publish` job, the rollout job and the Worker deploy). Jobs called with `secrets: inherit`, such as the desktop e2e tests, then no longer receive them.

## Manual checks on the first deploy

The tests run against an in-memory bucket, so two behaviours of the real runtime are checked by hand once (`curl -sI` / `curl -s -D -`):

- R2 `onlyIf`: `If-None-Match` with the object's ETag on `GET /desktop/releases/<v>/<name>` answers 304; `If-Match: "x"` answers 412; a `Range` with a matching `If-None-Match` answers 304, not 206.
- `HEAD /desktop/releases/<v>/<name>` keeps `Content-Length` equal to the object size (the response has a null body).
- `GET /desktop/latest/<artifact>` answers 302 `no-store` to `/desktop/releases/<current version>/<artifact>`.
