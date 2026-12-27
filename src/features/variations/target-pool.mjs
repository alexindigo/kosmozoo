import { VARIATION_TARGET_SLOTS } from "./limits.mjs";

// The history owner creates one FIFO pool for the engine. A slot covers the
// whole physical operation, including an awaited read that ignores cancellation.
export function makeTargetPool() {
  const waiting = new Set();
  let active = 0;

  function acquire(signal) {
    signal?.throwIfAborted();
    if (active < VARIATION_TARGET_SLOTS) { active++; return; }
    return new Promise((resolve, reject) => {
      const grant = () => { signal?.removeEventListener("abort", abort); resolve(); };
      const abort = () => { waiting.delete(grant); reject(signal.reason); };
      waiting.add(grant);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  return {
    async run(operation, signal) {
      await acquire(signal);
      try {
        signal?.throwIfAborted();
        return await operation();
      } finally {
        const next = waiting.values().next().value;
        if (next) { waiting.delete(next); next(); }
        else active--;
      }
    },
  };
}
