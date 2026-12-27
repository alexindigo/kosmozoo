// Exact source IDs belong to a Map, never a reactive object's mutation path.
import { createMemo, createSignal, batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { makeUnseenItems } from './unseen-items.js';
import { containsSequence } from '/js/api.mjs';

// Stream-owned records retire on restart even when operation origins survive.
export const sameSourceIdentity = (record, source) => !!source && source.address === record.address &&
  source.incarnation === record.incarnation && source.sourceVersion?.epoch === record.epoch;

function projectHost(host, reachability, registryRecovered) {
  if (host.stale === undefined)
    return reachability === undefined ? host : { ...host, online: reachability };
  // A listing failure overrides older registry observations. Only a later
  // not-online -> online transition can restore presentation before a new listing.
  return reachability === false && !registryRecovered ? { ...host, online: false } : host;
}

export function makeSourceRegistry({ createRecord, onRetire, judgmentPrefs = () => undefined }) {
  const members = new Map();
  const [membership, setMembership] = createSignal(0);
  const changed = () => setMembership(value => value + 1);
  function makeRecord(id, source) {
    const [state, setState] = createStore({ host: source, activity: undefined, saving: undefined, reachability: undefined,
      registryRecovered: false,
      arrivals: null });
    const [unseenRevision, setUnseenRevision] = createSignal(0);
    const unseen = makeUnseenItems({ changed: () => setUnseenRevision(n => n+1) });
    const attention = createMemo(() => { unseenRevision(); return unseen.attention(judgmentPrefs()); });
    let inventorySequence = null;
    const host = createMemo(() => projectHost(state.host, state.reachability, state.registryRecovered));
    function updateHost(value) {
      batch(() => {
        if (state.reachability === false && state.host.online !== true && value.online === true)
          setState("registryRecovered", true);
        setState("host", reconcile(value));
      });
    }
    return { ...createRecord(id, source),
      streamRegistry: false,
      get registryHost() { return state.host; },
      get host() { return host(); },
      get reachability() { return state.reachability; },
      setReachability(value) {
        batch(() => {
          setState("registryRecovered", false);
          setState("reachability", value);
        });
      },
      get activity() { return state.activity; },
      get arrivals() { return state.arrivals; },
      unseen,
      get inventorySequence() { return inventorySequence; },
      observeInventory(sequence) { if (Number.isSafeInteger(sequence)) inventorySequence = sequence; },
      get hasNew() { return attention().length > 0; },
      isUnseen(sequence) { return Number.isSafeInteger(sequence) && containsSequence(attention(), sequence); },
      acceptArrivals(value) {
        if (!unseen.accept(value)) return false;
        if (inventorySequence === null) inventorySequence = value.sequence;
        setState("arrivals", reconcile(value));
        return true;
      },
      get saving() { return state.saving; },
      updateHost,
      patchHost(value) { updateHost({ ...state.host, ...value }); },
      acceptActivity(value) { setState("activity", reconcile(value)); },
      setSaving(value) { setState("saving", value); },
    };
  }
  const view = field => createMemo(() => {
    membership();
    return Object.assign(Object.create(null), Object.fromEntries([...members].flatMap(([id, record]) => {
      const value = record[field];
      return value === undefined ? [] : [[id, value]];
    })));
  });
  const hosts = view("host"), activities = view("activity"), saving = view("saving");
  return {
    hosts, activities, saving,
    get: id => members.get(id), has: id => members.has(id),
    values: () => members.values(), [Symbol.iterator]: () => members[Symbol.iterator](),
    delete(id) {
      const record = members.get(id);
      if (!record) return false;
      members.delete(id); onRetire(record); changed(); return true;
    },
    reconcile(next) {
      batch(() => {
        let replaced = false;
        for (const [id, record] of members) {
          if (Object.hasOwn(next, id) && sameSourceIdentity(record, next[id])) continue;
          members.delete(id); onRetire(record); replaced = true;
        }
        for (const [id, value] of Object.entries(next)) {
          const record = members.get(id);
          if (record) record.updateHost(value);
          else { members.set(id, makeRecord(id, value)); replaced = true; }
        }
        if (replaced) changed();
      });
    },
  };
}
