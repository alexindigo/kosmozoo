// Drivers consume a response or await disposal before discarding it. A failed
// cancellation must not replace the status or error the driver is reporting.
export async function cancelResponseBody(response) {
  await response?.body?.cancel().catch(() => {});
}

// Count unsettled baseFetch promises, including calls whose caller has already
// aborted. Native work hidden behind a settled fetch promise is not observable.
export function boundedFetch(baseFetch, { maxInFlight = 12, signal } = {}) {
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new RangeError("maxInFlight must be a positive safe integer");
  }
  const queued = new Set();
  let inFlight = 0;

  function admit() {
    for (const start of queued) {
      if (inFlight >= maxInFlight) break;
      queued.delete(start);
      start();
    }
  }

  return function fetchWithinLimit(input, options = {}) {
    const callerSignal = options.signal;
    const combined = signal && callerSignal ? AbortSignal.any([signal, callerSignal]) : signal ?? callerSignal;
    if (combined?.aborted) return Promise.reject(combined.reason);
    return new Promise((resolve, reject) => {
      function finish(settle, value) {
        combined?.removeEventListener("abort", abort);
        settle(value);
      }
      function abort() {
        queued.delete(start);
        finish(reject, combined.reason);
      }
      function callBase() {
        combined?.throwIfAborted();
        return baseFetch(input, { ...options, signal: combined });
      }
      function accept(response) {
        if (combined?.aborted) return cancelResponseBody(response);
        finish(resolve, response);
      }
      function fail(error) {
        finish(reject, error);
      }
      function release() {
        inFlight--;
        admit();
      }
      function start() {
        inFlight++;
        Promise.resolve().then(callBase).finally(release).then(accept, fail);
      }
      queued.add(start);
      combined?.addEventListener("abort", abort, { once: true });
      admit();
    });
  };
}

// One engine cancellation boundary. Children keep their own resource cleanup;
// all asynchronous owners join this signal and publish their outstanding work.
export class EngineLifetime {
  #controller = new AbortController();
  #pending = new Map();
  constructor({ maxOutboundFetches = 12 } = {}) {
    const lifetime = this;
    function fetchAndTrack(input, options) {
      return lifetime.run("outbound fetch", function request() { return fetch(input, options); });
    }
    this.fetch = boundedFetch(fetchAndTrack, { maxInFlight: maxOutboundFetches, signal: this.signal });
  }
  get signal() { return this.#controller.signal; }
  stop() { this.#controller.abort(new DOMException("Engine stopping", "AbortError")); }
  pending() { return [...this.#pending.values()]; }
  track(name, task) {
    const token = {};
    this.#pending.set(token, name);
    const result = Promise.resolve(task);
    const release = () => this.#pending.delete(token);
    result.then(release, release);
    return result;
  }
  async drain() {
    // Track promises separately from labels, including work installed by a
    // settling handler. Admission is already closed before this is called.
    while (this.#tasks.size) await Promise.allSettled([...this.#tasks]);
  }
  #tasks = new Set();
  run(name, operation) {
    const task = this.track(name, Promise.resolve().then(operation));
    this.#tasks.add(task);
    const release = () => this.#tasks.delete(task);
    task.then(release, release);
    return task;
  }
}

// Cancellation wakes waits normally, letting their owning loops retire through
// the same finally paths without leaving a deadline/interval alive.
export function waitFor(ms, signal) {
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
}
