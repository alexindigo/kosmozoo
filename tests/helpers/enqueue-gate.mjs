// The fake's journal includes arrivals; waiting is a separate gate-owned fact.
export function createEnqueueGate(options) {
  const { promise, resolve } = Promise.withResolvers();
  let waiting = 0;
  return {
    ...options,
    release: resolve,
    async wait(number) {
      if (number <= options.after) return;
      waiting++;
      try { await promise; }
      finally { waiting--; }
    },
    snapshot(total) {
      return { after: options.after, waiting, recorded: total - waiting };
    },
  };
}
