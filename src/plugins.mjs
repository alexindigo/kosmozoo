// src/plugins.mjs — the plugin host.
//
// Drop a folder in, restart, live. No manifest, no versioning ceremony.
// Discovery: KOZMOZOO_PLUGINS → $XDG_DATA_HOME/kosmozoo/plugins/ →
// repo-local ./plugins/ for development. A plugin is trusted and in-process.
//
// <name>/plugin.ts (or .mjs) — export function register(kz) engine hooks
// <name>/client.js — optional, served to the browser UI hooks
//
// The kz surface is what a plugin can touch. Core knows the config surface,
// never the plugin's internals.

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validEntryName } from "./backings/index.mjs";
import { isContentHash, sha256 } from "./cache.mjs";
import { decodeDetectionResult } from "./detection-result.mjs";
import { isResourceRoot } from "./parameters.mjs";

export function pluginDirs(env = Deno.env.toObject()) {
  const dirs = [];
  if (env.KOZMOZOO_PLUGINS) dirs.push(env.KOZMOZOO_PLUGINS);
  const xdg = env.XDG_DATA_HOME ?? join(env.HOME ?? ".", ".local", "share");
  dirs.push(join(xdg, "kosmozoo", "plugins"));
  dirs.push(fileURLToPath(new URL("../plugins", import.meta.url))); // bundled/dev tier
  return dirs;
}

// Resolve the entire discovery pass before any plugin code can run.
export async function selectPluginCandidates(dirs) {
  const candidates = new Map();
  for (const dir of dirs) {
    let entries;
    try { entries = await readdir(dir); }
    catch (error) { if (isAbsent(error)) continue; throw error; }
    for (const name of entries.sort()) {
      if (candidates.has(name)) continue;
      const pdir = join(dir, name);
      try { if (!(await stat(pdir)).isDirectory()) continue; }
      catch (error) { if (isAbsent(error)) continue; throw error; }
      candidates.set(name, pdir);
    }
  }
  return candidates;
}

function isAbsent(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

// Only host-owned contributions are staged. Settings/file/network effects
// remain trusted plugin effects, with no rollback or sandbox implied.
export function makePluginRegistration(name) {
  const capabilities = [], routes = [];
  let open = true;
  function assertOpen() {
    if (!open) throw new Error(`Plugin ${name} registration is closed`);
  }
  function mode(id, def) {
    assertOpen();
    capabilities.push({ kind: "mode", id, ...def });
  }
  function alignment(id, def) {
    assertOpen();
    capabilities.push({ kind: "alignment", id, ...def });
  }
  function route(method, path, handler) {
    assertOpen();
    const fullPath = `/api/plugins/${name}${path}`;
    routes.push({ method, path: fullPath, handler });
    capabilities.push({ kind: "route", method, path: fullPath });
  }
  function close() {
    open = false;
    return { capabilities, routes };
  }
  return { mode, alignment, route, close };
}

export class PluginHost {
  #plugins = new Map(); // name -> { name, dir, capabilities, hasClient }
  #attempts = new Map(); // name -> the single lifetime registration promise
  #store;
  #settings;
  #hosts;
  #cache;
  #ingest;
  #route;

  // route: (method, path, handler) — where plugin routes are mounted. The
  // context hands a collector in before the router exists (E1); the router
  // mounts the collected routes after it is built.
  constructor({ store, settings, hosts, cache, ingest, route }) {
    this.#store = store;
    this.#settings = settings;
    this.#hosts = hosts;
    this.#cache = cache;
    this.#ingest = ingest;
    this.#route = route;
  }

  async discover(env = Deno.env.toObject()) {
    const candidates = await selectPluginCandidates(pluginDirs(env));
    for (const [name, dir] of candidates) await this.load(name, dir);
    return this.list();
  }

  load(name, dir) {
    if (!this.#attempts.has(name)) {
      // Claim synchronously, before file/import awaits or registration code.
      this.#attempts.set(name, Promise.resolve().then(() => this.#register(name, dir)));
    }
    return this.#attempts.get(name);
  }

  async #register(name, dir) {
    const registration = makePluginRegistration(name);
    const kz = this.#kz(name, registration);
    let hasClient = false;
    try {
      try {
        hasClient = (await stat(join(dir, "client.js"))).isFile();
      } catch (error) { if (!isAbsent(error)) throw error; }
      for (const entry of ["plugin.ts", "plugin.mjs", "plugin.js"]) {
        const candidate = join(dir, entry);
        try {
          if (!(await stat(candidate)).isFile()) continue;
        } catch (error) { if (isAbsent(error)) continue; throw error; }
        const mod = await import(pathToFileURL(candidate).href);
        if (typeof mod.register === "function") await mod.register(kz);
        break;
      }
    } catch (error) {
      registration.close(); // discard the staged host-owned contributions
      console.error(`plugin ${name}: register failed -`, error?.message ?? error);
      this.#plugins.set(name, { name, dir, capabilities: [], hasClient: false, error: String(error?.message ?? error) });
      return;
    }
    const { capabilities, routes } = registration.close();
    // The context supplies a synchronous construction-time collector.
    for (const { method, path, handler } of routes) this.#route(method, path, handler);
    this.#plugins.set(name, { name, dir, capabilities, hasClient });
  }

  // The kz surface handed to a plugin at register time.
  #kz(name, registration) {
    return {
      // composition modes (client) / alignment contributions are announced
      // as capabilities and picked up by the client half
      mode: registration.mode,
      alignment: registration.alignment,
      // server route under /api/plugins/<name>/...
      route: registration.route,
      // plugin-scoped persistence, namespaced so core need not know it exists
      settings: {
        get: (k, fb) => this.#settings.get(`plugins.${name}`, k, fb),
        set: (k, v) => this.#settings.set(`plugins.${name}`, k, v),
        ns: () => this.#settings.getNs(`plugins.${name}`),
      },
      store: {
        getField: (host, filename, field) =>
          this.#store.judgmentGet(host, filename)?.plugins?.[name]?.[field] ?? null,
        setField: (host, filename, field, value) =>
          this.#store.judgmentSet(host, filename, `plugins.${name}.${field}`, value),
      },
      // engine-mediated content access (the public surface — no plugin
      // talks to a host or the cache directly)
      content: {
        hash: sha256,
        isHash: isContentHash,
        bytes: (hash) => this.#cache.get(hash),
        graph: (hash) => this.#ingest.graph(hash),
        // Typed read-through records retain the Ingest owner's hash, status,
        // per-kind cache and source-incarnation fencing.
        imageForEntry: (collection, fname, kind = "output") => {
          if (typeof collection !== "string" || !collection ||
              !isResourceRoot(kind)) return Promise.resolve({ status: 400 });
          if (!Object.hasOwn(this.#hosts, collection)) return Promise.resolve({ status: 404 });
          if (!validEntryName(this.#hosts[collection], fname)) return Promise.resolve({ status: 400 });
          return this.#ingest.ensure(collection, fname, kind, { priority: "high" });
        },
        // bytes by entry address (hash resolution + cache read in one)
        bytesForEntry: async (collection, fname) => {
          const hash = this.#store.hashFor(collection, fname);
          return hash ? this.#cache.get(hash) : null;
        },
      },
      // Shared plain result codecs, injected just like content helpers so
      // installed/drop-in plugins never depend on the engine's file layout.
      results: { detection: decodeDetectionResult },
      // the core judgment record, per entry (no batch consumer today —
      // kz.judgments.all was deleted with its zero callers)
      judgments: {
        get: (host, filename) => this.#store.judgmentGet(host, filename),
        set: (host, filename, field, value) => this.#store.judgmentSet(host, filename, field, value),
      },
      // the shared {error, reason} response shape (detector, critic, …)
      reason: (status, error, reason) => Response.json({ error, reason }, { status }),
    };
  }

  list() {
    return [...this.#plugins.values()].map(({ name, capabilities, hasClient, error }) => ({
      name, hasClient, ...(error ? { error } : {}),
      // needs.ok may be a function — evaluated HERE, per request, never
      // frozen at register (F13)
      capabilities: capabilities.map((c) => ({
        ...c,
        needs: c.needs?.map((n) => ({ ...n, ok: typeof n.ok === "function" ? !!n.ok() : !!n.ok })),
      })),
    }));
  }

}
