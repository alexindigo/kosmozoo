// Enrichment owned by the committed source projection, not an HTTP reader.
import { capabilities } from "./collections.mjs";
import { bounded } from "./backings/inventory.mjs";

const UNKNOWN = Object.freeze({ online: null, capabilities: null, stale: false });
const FRESHNESS_MS = 15_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const CLOCK = {
  now: () => performance.now(),
  set(run, delay) { const timer = setTimeout(run, delay); Deno.unrefTimer(timer); return timer; },
  clear: clearTimeout,
};
const deadline = (_address, expire) => {
  const timer = setTimeout(expire, 10_000);
  return () => clearTimeout(timer);
};

export class SourceRegistry {
  #addresses = new Map();
  #members = new Map();
  #stopped = false;
  #clock;

  constructor({ lifetime, backingFor, binding, useAssetsPlus, publish, scheduleDeadline = deadline, clock = CLOCK }) {
    Object.assign(this, { lifetime, backingFor, binding, useAssetsPlus, publish, scheduleDeadline });
    this.#clock = clock;
    this.policy = useAssetsPlus();
  }

  reconcile(id, token) {
    const previous = this.#members.get(id);
    if (previous?.token === token || !previous && !token) return;
    let restart = false;
    if (previous) {
      const group = previous.group;
      restart = !!group.job;
      this.#cancel(group);
      group.members.delete(previous);
      this.#members.delete(id);
      if (!group.members.size) {
        this.#cancelRetry(group);
        this.#addresses.delete(group.address);
      }
      else if (restart && token?.address !== group.address) this.#refresh(group);
    }
    if (!token) return;
    const { address } = token;
    if (!this.#addresses.has(address)) this.#addresses.set(address, {
      address, members: new Set(), job: null, observedAt: null, retry: null, retryDelay: FIRST_RETRY_MS,
    });
    const group = this.#addresses.get(address);
    const member = { token, group, state: UNKNOWN };
    group.members.add(member);
    this.#members.set(id, member);
    return group;
  }

  state(id) { return this.#members.get(id)?.state ?? UNKNOWN; }

  revalidate() {
    if (this.#stopped || this.policyChanged()) return;
    const now = this.#clock.now();
    for (const group of this.#addresses.values()) {
      // A pending retry already owns this demand; reads never defeat backoff.
      if (group.job || group.retry !== null) continue;
      if (group.observedAt === null || now - group.observedAt >= FRESHNESS_MS ||
        [...group.members].some(({ state }) => state.online !== true || state.stale)) this.#refresh(group);
    }
  }

  refresh(id) {
    if (this.#stopped) return;
    if (this.policyChanged()) return;
    if (id === undefined) for (const group of this.#addresses.values()) this.#refresh(group);
    else this.#refresh(this.#members.get(id)?.group);
  }

  policyChanged() {
    const policy = this.useAssetsPlus();
    if (this.#stopped || this.policy === policy) return false;
    this.policy = policy;
    for (const group of this.#addresses.values()) {
      this.#cancel(group);
      for (const member of group.members) {
        if (member.state.capabilities) member.state = { ...member.state, capabilities: null, stale: true };
      }
      this.#refresh(group);
    }
    this.publish();
    return true;
  }

  #cancel(group) {
    const job = group.job;
    if (!job) return;
    group.job = null;
    job.cancelDeadline();
    job.controller.abort();
  }

  #cancelRetry(group) {
    if (group.retry === null) return;
    this.#clock.clear(group.retry);
    group.retry = null;
  }

  #scheduleRetry(group) {
    group.retry = this.#clock.set(() => {
      group.retry = null;
      this.#refresh(group);
    }, group.retryDelay);
    group.retryDelay = Math.min(MAX_RETRY_MS, group.retryDelay * 2);
  }

  #refresh(group) {
    if (!group?.members.size || group.job || this.#stopped) return;
    this.#cancelRetry(group); // explicit demand can supersede a pending retry
    const controller = new AbortController(), { signal } = controller, { address } = group;
    const policy = this.policy;
    const cancelDeadline = this.scheduleDeadline(address, () => controller.abort(new DOMException("Source probe deadline", "TimeoutError")));
    const job = group.job = { controller, cancelDeadline };
    this.lifetime.run(`source probe ${address}`, async () => {
      let result, online, connectionLost = false;
      try {
        result = await bounded(async () => {
          online = await this.backingFor(address).probe(address, { signal });
          signal.throwIfAborted();
          const caps = online ? await capabilities({ address }, {
            useAssetsPlus: policy, comfy: this.binding(address), signal,
          }) : null;
          signal.throwIfAborted();
          return { online, capabilities: caps, stale: false };
        }, { signal });
      } catch {
        // An unanswered deadline is inconclusive. A prompt transport failure
        // loses online confirmation, but is not a confirmed offline response.
        connectionLost = online === undefined && !signal.aborted;
      } finally {
        if (group.job === job) {
          group.job = null;
          cancelDeadline();
          if (!this.#stopped && this.useAssetsPlus() === policy) {
            if (result) group.observedAt = this.#clock.now();
            if (result?.online) group.retryDelay = FIRST_RETRY_MS;
            else this.#scheduleRetry(group);
            let changed = false;
            for (const member of group.members) {
              const before = member.state;
              const next = result?.online ? result : result
                ? { ...result, capabilities: before.capabilities, stale: before.capabilities !== null }
                : { ...before, online: connectionLost && before.online === true ? null : before.online, stale: true };
              if (JSON.stringify(before) !== JSON.stringify(next)) { member.state = next; changed = true; }
            }
            if (changed) this.publish();
          }
        }
      }
    });
  }

  stop() {
    this.#stopped = true;
    for (const group of this.#addresses.values()) {
      this.#cancelRetry(group);
      this.#cancel(group);
    }
  }
}
