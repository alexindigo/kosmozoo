import { validOrigin } from "/shared/source-origin.mjs";

// Durable field identity excludes the runtime stream epoch.
export function noteDraftKey(origin, filename, outputRevision, sign) {
  if (!validOrigin(origin) || typeof filename !== "string" || !filename ||
      !Number.isSafeInteger(outputRevision) || outputRevision < 0 || !["pos", "neg"].includes(sign)) return null;
  return `kosmozoo.noteDraft.v1:${JSON.stringify([
    origin.source, origin.address, origin.kind, origin.incarnation, filename, outputRevision, sign,
  ])}`;
}

function validDraft(value) {
  return value && value.version === 1 && typeof value.text === "string" &&
    typeof value.token === "string" && value.token.length > 0;
}

function editToken() {
  // getRandomValues also works on HTTP LAN origins, unlike randomUUID.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Failed writes stay in session memory; corrupt/future bytes are never replaced.
export function makeNoteDraftStorage({ storage, onError = () => {} }) {
  const session = new Map();
  let reported = false;
  function unavailable(error) {
    if (reported) return;
    reported = true;
    onError(`Feedback storage unavailable: ${error.message}; reload recovery is unavailable for this edit`);
  }
  function atStorage() {
    const target = typeof storage === "function" ? storage() : storage;
    if (!target) throw new Error("browser storage is unavailable");
    return target;
  }
  function read(target, key) {
    const bytes = target.getItem(key);
    if (bytes === null) return null;
    const value = JSON.parse(bytes);
    if (!validDraft(value)) throw new Error("invalid or unsupported draft preserved");
    return { key, version: 1, text: value.text, token: value.token };
  }
  return {
    get(key) {
      if (!key) return null;
      if (session.has(key)) return session.get(key);
      try { return read(atStorage(), key); }
      catch (error) { unavailable(error); return null; }
    },
    set(key, text) {
      const record = { key, version: 1, text, token: editToken() };
      session.set(key ?? record.token, record);
      try {
        if (!key) throw new Error("original feedback identity is unknown");
        const target = atStorage();
        read(target, key);
        target.setItem(key, JSON.stringify({ version: 1, text, token: record.token }));
        session.delete(key);
      } catch (error) { unavailable(error); }
      return record;
    },
    remove(record) {
      if (!record) return true;
      const key = record.key;
      try {
        if (key) {
          const target = atStorage(), latest = read(target, key);
          if (session.get(key)?.token === record.token && latest && latest.token !== record.token) {
            throw new Error("a different local backup remains after the failed storage write");
          }
          if (latest?.token === record.token) target.removeItem(key);
        }
        const memoryKey = key ?? record.token;
        if (session.get(memoryKey)?.token === record.token) session.delete(memoryKey);
        return true;
      } catch (error) { unavailable(error); return false; }
    },
    dispose() { session.clear(); reported = false; },
  };
}
