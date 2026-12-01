# @filen/releases

The Cloudflare Worker that serves Filen desktop releases at `releases.filen.io` from the `filen-releases` R2 bucket. `desktop/releases/<version>/` is immutable; the pointer `desktop/current.json` names the current version.

## Routes

- `/desktop/latest/latest*.yml`: the current version's manifest, `no-cache`.
- `/desktop/latest/<name>`, `/desktop/latest/`: 302 to `/desktop/releases/<current version>/…`, `no-store`.
- `/desktop/releases/<version>/<name>`: the object, `public, max-age=31536000, immutable`.
- `/`, `/desktop/`, `/desktop/releases/<version>/`: HTML index, `public, max-age=60`.
- Redirects, errors and anything else: `no-store`.

## Local checks

```sh
pnpm run lint && pnpm run typecheck && pnpm test
pnpm run bundle   # wrangler deploy --dry-run; no credentials or network
```
