# @filen/releases

The release-download Worker for `releases.filen.io`, serving Filen release artifacts from the `filen-releases` Cloudflare R2 bucket.

- `src/layout.ts`: the bucket layout. `desktop/releases/<version>/<name>` objects are immutable; `desktop/current.json` is the only mutable object and is written last. It keeps no imports, so the plain-Node release scripts load it without `node_modules`.
- `src/worker.ts`: the Worker. `GET`/`HEAD` of `/desktop/latest/<name>` (resolved through the pointer, re-read at most every 30 s per isolate) and `/desktop/releases/<version>/<name>`; `/desktop/latest/` redirects to the current version. Without a valid pointer `/desktop/latest/*` answers 503 with `Retry-After: 60`. The pointer itself is never served. `/`, `/desktop/` and `/desktop/releases/<version>/` are HTML indexes (`public, max-age=60`); `/desktop/` marks the pointer's version `latest` and never shows its rollout. A listing reads at most 20 pages.
- `src/listing.ts`: bucket listing and the index HTML.
- `src/pointer.ts`: parses `desktop/current.json` (`{"version":"x.y.z"}` with an optional integer `stagingPercentage` from 0 to 100; absent means 100).

`src/` runs in the Workers runtime: no `node:*` imports, and arktype runs jitless (`src/arkJitless.ts`).

```sh
pnpm run lint
pnpm run typecheck
pnpm test
```

## Manual checks on the first deploy

The tests run against an in-memory bucket, so two behaviours of the real runtime are checked by hand once (`curl -sI` / `curl -s -D -`):

- R2 `onlyIf`: `If-None-Match` with the object's ETag on `GET /desktop/releases/<v>/<name>` answers 304; `If-Match: "x"` answers 412; a `Range` with a matching `If-None-Match` answers 304, not 206.
- `HEAD /desktop/latest/<name>` keeps `Content-Length` equal to the object size (the response has a null body).
