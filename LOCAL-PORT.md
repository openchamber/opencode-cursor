# Local OpenCode 2 port

OpenCode 2 (2.3.2 here) no longer loads OpenCode 1 plugins. It requires the
default export to be a plugin definition object — `{ id, setup(ctx) }` — and
rejects the V1 shape (an async function returning hooks) with:

```
Plugin must export a default definition with an id and an effect or setup function.
(cause: SchemaError(Expected object at ["default"]))
```

This branch keeps the V1 plugin intact and adds a V2 entrypoint.

## What changed

| File | Change |
|---|---|
| `src/v2.ts` | New V2 plugin definition. Starts the existing Cursor proxy, registers the `cursor` provider and model catalog, registers request hooks, and registers the Cursor OAuth integration. |
| `src/index.ts` | Default export is now `{ ...cursorV2Plugin, server: CursorAuthPlugin }`. V2 calls `setup`; OpenCode 1 (>= 1.18.29) calls `server()`. |
| `package.json` | Adds `@opencode/plugin` pinned to `2.3.2` (the installed OpenCode version). |

V1 → V2 mapping:

| V1 hook | V2 API |
|---|---|
| `config` | `ctx.provider.transform` (`editor.add` / `editor.update` + `editor.models.set`) |
| `chat.headers` | `ctx.session.hook("model.request", …)` |
| `chat.params` | `ctx.session.hook("context", …)` |
| `auth` | `ctx.integration.transform` with an OAuth method |

The proxy, OAuth browser flow, model discovery, model selection encoding and
HTTP/2 bridge are reused unchanged.

## Build and load

```powershell
cd C:\code\opencode-cursor
npm install
npm run build
```

Then in `C:\Users\James\.config\opencode\opencode.jsonc`:

```jsonc
"plugins": [
  // ...
  "C:/code/opencode-cursor"
]
```

The path must be the package directory, not `dist/index.js`. Rebuild and
restart the OpenCode server after changing `src/`.

## Sign in

```powershell
opencode auth login cursor --method oauth
```

or use the Cursor provider in the desktop UI. Tokens are stored by the plugin
in `~/.local/share/opencode/auth.json` and are also returned to the V2
credential store. Model discovery runs after login and the provider reloads.

## Verify

```powershell
opencode models | Select-String cursor
```

Signed out, this lists `cursor/default` (a "authorize to load models"
placeholder). Signed in, it lists the real Cursor catalog.

Verified on 2026-11-29 after browser login:

- catalog discovery: **203** `cursor/...` models
- live request: `opencode run -m cursor/composer-2.5 "Reply with exactly: OK"`
  returned `OK` through the local proxy
- `cursor/claude-haiku-4-5` reached Cursor but returned `resource exhausted`
  (account/model availability, not a plugin failure)

## Notes

- `dist/` is required at runtime; the config points at the package directory and
  OpenCode reads `package.json` → `main` → `dist/index.js`.
- The V2 credential store held a `grok_...` key under `cursor`; it is ignored
  unless it looks like a Cursor key (JWT or `key_` / `crsr_` prefix).
- `@opencode/plugin` must match the host. If OpenCode is upgraded, update the
  pinned version and rebuild.
