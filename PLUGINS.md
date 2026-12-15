# Plugins

Extend your own kosmozoo install without waiting for an upstream merge. A
plugin is a folder; drop it in, restart, live. No manifest, no versioning, no
marketplace.

Not everything extensible is a plugin: **variations** is a *feature module*
(`src/features/`) — a core module with isolated state, mounted at
`/api/features/variations/*`. Features ship with the engine; plugins are the
drop-in tier.

## Where plugins live

Discovery checks, in order:

1. `$KOZMOZOO_PLUGINS`
2. `$XDG_DATA_HOME/kosmozoo/plugins/` (default `~/.local/share/kosmozoo/plugins/`)
3. Module-relative bundled `plugins/` — the development repo tier or the selected
   embedded/container tier

The first directory containing a name owns it, even if its registration fails.
Entries are sorted within each tier, and all candidates are selected before any
registration runs. Repeated tiers and repeated or concurrent `load(name, dir)`
calls share one attempt per name for the host lifetime. Restart to reload.
Discovery uses the engine context's resolved environment.

The Linux executable preserves trusted local `.ts`, `.mjs` and `.js` drop-ins,
including relative module imports; packaged bytes are not a reason to replace
user plugin data. Its explicit payload contains the four engine modules
for hello, difference, detector and critic. Detector's Python service,
worker and model assets remain external and are not embedded in core.

## Shape

```
plugins/<name>/
    plugin.ts    # (or .mjs / .js — discovery tries .ts first) export function register(kz) — engine hooks
```

A plugin is **trusted** and runs **in-process**. Security is deliberately
deferred: no auth, no sandbox, no capability model. Don't install a plugin
you wouldn't run as a shell script.

## The `kz` surface

The host awaits `register(kz)`, including async registration. Routes, modes and
alignments are staged until it succeeds, then published together. On failure,
`GET /api/plugins` lists that name with an error, no capabilities and
`hasClient: false`; none of its staged routes are mounted and lower tiers stay
shadowed. Client-only plugins remain supported. Registration callbacks close
after success or failure; later calls throw rather than adding contributions.

Only these host-owned contributions are buffered. A trusted plugin's settings,
filesystem and network effects are not rolled back. Route publication uses the
context's construction-time collector, not a dynamic router API.

What `register(kz)` can touch:

| Call | Kind | Purpose |
|---|---|---|
| `kz.mode(id, def)` | capability | a composition-mode declaration; no current SPA consumer, so that comparison axis is dormant |
| `kz.alignment(id, def)` | capability | an alignment contribution (e.g. `face-anchored`); no current SPA consumer |
| `kz.route(method, path, handler)` | route | server route under `/api/plugins/<name><path>` |
| `kz.settings.get/set(k, v)` / `.ns()` | persistence | namespaced `plugins.<name>.*` settings — core never sees them |
| `kz.store.getField/setField(collection, name, field, v)` | persistence | plugin fields on the judgment record, namespaced |
| `kz.judgments.get(collection, name)` / `.set(collection, name, field, value)` | data | the core judgment record (notes/vote/favorite/bookmark), per entry |
| `kz.content.bytes(hash)` / `.graph(hash)` / `.bytesForEntry(collection, name)` | data | engine-mediated content access — no plugin talks to a host or the cache directly |
| `kz.content.imageForEntry(collection, name, kind="output")` | data | typed high-priority Ingest read-through: `{status:200,bytes,hash}` or failure status; input/output/temp resource roots and source-incarnation fencing |
| `kz.content.hash(bytes)` / `.isHash(value)` | data | async lowercase SHA256 of bytes / canonical lowercase SHA256 predicate |
| `kz.results.detection(value)` | codec | validated copy of `{w,h,faces,id?}`; throws TypeError on error/malformed result; preserves geometry/order |
| `kz.reason(status, error, reason)` | shape | the shared `{error, reason}` failure response |

Judgments are **per entry**, keyed by `(collection, name)` and stored as
columns on the entry row. The same image in two collections has two
judgment records. Plugins read and write them through the per-entry get/set
ports; the plugin surface has no batch-enumeration API.

A plugin declares its own config (a service URL), its own optional
dependency, and its own failure states (*"service unreachable"*, *"model not
downloaded"*, *"loading"*) and surfaces them as **reasons** on the relevant
axis. **Absent must look like absent, never like broken.** Capability
`needs` are evaluated per request, never frozen at register time.

## The bundled plugins

Each proves a different shape:

1. **difference** — declares a composition mode via `kz.mode`; no current SPA consumer.
2. **detector** — brings its own external dependency (a detection *service*,
   addressed like a ComfyUI host), and degrades to absent when unconfigured.
3. **critic** — a thin proxy: routes forwarded to an external
   describe/caption service, failures surfaced via `kz.reason`.
4. **hello** — the minimal proof that the host loads a folder and calls
   `register(kz)`.

## Hello world

`plugins/hello/plugin.mjs`:

```js
export function register(kz) {
  kz.settings.get("loaded", false); // reads must not write (a plugin boot is not a state change)
  kz.route("GET", "/hello", () => Response.json({ hello: "kosmozoo" }));
}
```

Restart the engine; `GET /api/plugins` lists it and
`GET /api/plugins/hello/hello` answers.
