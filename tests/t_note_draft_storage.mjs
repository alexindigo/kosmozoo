import { assert, assertEquals } from "jsr:@std/assert";
import { makeNoteDraftStorage, noteDraftKey } from "../client-solid/store/note-draft-storage.js";

const origin = { source: "h:with#punctuation", address: "folder:/images", kind: "folder", incarnation: "first" };
const key = (sign = "pos", filename = "a:b#c.png", source = origin, revision = 0) => noteDraftKey(source, filename, revision, sign);
function fixture() {
  const values = new Map(), errors = [];
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key) };
  const owner = makeNoteDraftStorage({ storage: () => storage, onError: error => errors.push(error) });
  return { values, errors, storage, owner };
}

Deno.test("draft key: tuple isolates source/address/kind/incarnation/file/revision/sign without delimiter parsing", () => {
  const keys = [key(), key("neg"), key("pos", "other.png"), key("pos", "a:b#c.png", { ...origin, source: "other" }),
    key("pos", "a:b#c.png", { ...origin, address: "elsewhere" }), key("pos", "a:b#c.png", { ...origin, kind: "comfy" }),
    key("pos", "a:b#c.png", { ...origin, incarnation: "second" }), key("pos", "a:b#c.png", origin, 1)];
  assertEquals(new Set(keys).size, keys.length);
  assertEquals(noteDraftKey(null, "a.png", 0, "pos"), null);
  assertEquals(noteDraftKey(origin, "a.png", undefined, "pos"), null);
  assertEquals(noteDraftKey(origin, "a.png", 0, "other"), null);
});

Deno.test("draft storage: exact strings including empty, CR and CRLF survive a fresh owner", () => {
  const { owner, storage } = fixture();
  const records = [owner.set(key(), "\r\nexact\r"), owner.set(key("neg"), ""), owner.set(key("pos", "other.png"), "other")];
  owner.dispose();
  const fresh = makeNoteDraftStorage({ storage });
  for (const record of records) assertEquals(fresh.get(record.key), record);
});

Deno.test("draft storage: token comparison protects later edits from this or another owner", () => {
  const { owner, storage } = fixture();
  const old = owner.set(key(), "old");
  const other = makeNoteDraftStorage({ storage });
  const newer = other.set(key(), "new");
  assert(old.token !== newer.token);
  assert(owner.remove(old));
  assertEquals(owner.get(key()), newer);
  assert(other.remove(newer));
  assertEquals(owner.get(key()), null);
});

for (const bytes of ["{bad", JSON.stringify({ version: 2, text: "future", token: "future" }), JSON.stringify({ version: 1, text: 5, token: "invalid" })]) {
  Deno.test(`draft storage: preserves unsupported bytes ${bytes}`, () => {
    const { owner, storage, errors } = fixture();
    storage.setItem(key(), bytes);
    assertEquals(owner.get(key()), null);
    const edit = owner.set(key(), "session text");
    assertEquals(owner.get(key()), edit);
    assertEquals(owner.remove(edit), false);
    assertEquals(storage.getItem(key()), bytes);
    assert(errors.some(message => message.includes("reload recovery is unavailable")));
  });
}

Deno.test("draft storage: quota and unavailable ports retain session text; failed clear retains backup", () => {
  const { owner, storage, errors } = fixture();
  storage.setItem = () => { throw Error("quota"); };
  const edit = owner.set(key(), "keep");
  assertEquals(owner.get(key()), edit);
  assert(errors.length > 0);
  storage.getItem = () => { throw Error("denied"); };
  assertEquals(owner.remove(edit), false);
  assertEquals(owner.get(key()), edit);
  const unavailable = makeNoteDraftStorage({ storage: () => { throw Error("unavailable"); }, onError: error => errors.push(error) });
  const fallback = unavailable.set(key(), "private mode");
  assertEquals(unavailable.get(key()), fallback);
});

Deno.test("draft storage: unknown identity never writes a broad key", () => {
  const { owner, values, errors } = fixture();
  const record = owner.set(null, "unknown");
  assertEquals(values.size, 0);
  assertEquals(owner.get(null), null);
  assertEquals(record.text, "unknown");
  assert(errors[0].includes("identity is unknown"));
  assert(owner.remove(record));
});

Deno.test("draft storage: failed newer write cannot pretend an older stored backup was cleared", () => {
  const { owner, storage, errors } = fixture();
  const prior = owner.set(key(), "prior");
  storage.setItem = () => { throw Error("quota"); };
  const current = owner.set(key(), "current");
  assertEquals(owner.remove(current), false);
  assertEquals(owner.get(key()), current);
  assertEquals(JSON.parse(storage.getItem(key())).token, prior.token);
  assert(errors.length > 0);
});

Deno.test("draft storage: unavailable port reports once per owner across fields and unrelated success", () => {
  const { storage } = fixture(), errors = [];
  let denied = true;
  const port = () => {
    if (denied) throw Error("denied");
    return storage;
  };
  const owner = makeNoteDraftStorage({ storage: port, onError: error => errors.push(error) });
  const keys = [key(), key("neg"), key("pos", "other.png"), key("neg", "other.png")];
  for (const field of keys) assertEquals(owner.get(field), null);
  assertEquals(errors.length, 1, "inventory restoration reports the shared failure only once");
  const edits = keys.map((field, index) => owner.set(field, `unsaved ${index}`));
  for (const edit of edits) {
    assertEquals(owner.remove(edit), false);
    assertEquals(owner.get(edit.key), edit, "failed removal preserves every session edit");
  }
  denied = false;
  const unrelated = owner.set(key("pos", "successful.png"), "saved locally");
  assertEquals(owner.get(unrelated.key), unrelated);
  assert(owner.remove(unrelated));
  denied = true;
  for (const field of keys) {
    const edit = owner.set(field, "newer unsaved text");
    assertEquals(owner.remove(edit), false);
    assertEquals(owner.get(field), edit);
  }
  assertEquals(owner.get(key("pos", "not-in-session.png")), null);
  assertEquals(errors.length, 1, "unrelated success cannot re-arm the owner's warning");
  owner.dispose();
  const fresh = makeNoteDraftStorage({ storage: port, onError: error => errors.push(error) });
  for (const field of keys) assertEquals(fresh.get(field), null);
  assertEquals(errors.length, 2, "a fresh owner reports its own failure once");
  fresh.dispose();
});
