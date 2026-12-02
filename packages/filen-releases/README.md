# @filen/releases

The Cloudflare Worker that serves Filen desktop and Android releases at `releases.filen.io` from the `filen-releases` R2 bucket. `<product>/releases/<version>/` is immutable; the pointer `<product>/current.json` names the current version. `archive/` (iOS and web builds) is stored, never served.

## Routes

- `/desktop/latest/latest*.yml`: the current version's manifest, `no-cache`.
- `/desktop/latest/<name>`, `/desktop/latest/`: 302 to `/desktop/releases/<current version>/…`, `no-store`.
- `/desktop/releases/<version>/<name>`: the object, `public, max-age=31536000, immutable`.
- `/android/latest/<name>`, `/android/latest/`: 302 to `/android/releases/<current version>/…`; `/android/latest.json`: version, versionCode, APK path, sha256 and signing-certificate SHA-256, `no-cache`.
- `/android/releases/<version>/<name>`: the object, immutable.
- `/`, `/desktop/`, `/android/`, `/<product>/releases/<version>/`: HTML index, `public, max-age=60`.
- Redirects, errors and anything else: `no-store`.

## Local checks

```sh
pnpm run lint && pnpm run typecheck && pnpm test
pnpm run bundle   # wrangler deploy --dry-run; no credentials or network
```
