# @filen/releases

The release-download Worker for `releases.filen.io`, serving Filen release artifacts from the `filen-releases` Cloudflare R2 bucket.

- `src/layout.ts`: the bucket layout. `desktop/releases/<version>/<name>` objects are immutable; `desktop/current.json` is the only mutable object and is written last. It keeps no imports, so the plain-Node release scripts load it without `node_modules`.
- `src/pointer.ts`: parses `desktop/current.json` (`{"version":"x.y.z"}` with an optional integer `stagingPercentage` from 0 to 100; absent means 100).

`src/` runs in the Workers runtime: no `node:*` imports, and arktype runs jitless (`src/arkJitless.ts`).

```sh
pnpm run lint
pnpm run typecheck
pnpm test
```
