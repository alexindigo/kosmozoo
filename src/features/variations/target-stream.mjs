// One live sealed stream. Waiting requests hold only handles; the shared pool
// owns heavy work. Send order and terminal settlement have distinct lifetimes.
export function makeTargetStream(indices, pool, signal, refused, onDrained) {
  const waiting = new Map(), active = new Set(), controller = new AbortController();
  const queueSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let next = 0, tail = Promise.resolve();
  const exhausted = () => next === indices.length;
  const dispose = () => {
    if (!active.size && (queueSignal.aborted || exhausted())) {
      queueSignal.removeEventListener("abort", abort);
      onDrained();
    }
  };
  const abort = () => {
    for (const { reject } of waiting.values()) reject(queueSignal.reason);
    waiting.clear();
    dispose();
  };
  queueSignal.addEventListener("abort", abort, { once: true });
  return {
    run(index, work) {
      queueSignal.throwIfAborted();
      if (exhausted() || index < indices[next] || waiting.has(index)) throw refused();
      const result = new Promise((resolve, reject) => waiting.set(index, { work, resolve, reject }));
      while (waiting.has(indices[next])) {
        const expected = indices[next++], entry = waiting.get(expected);
        waiting.delete(expected);
        const beforeSends = tail, sent = Promise.withResolvers();
        tail = beforeSends.then(() => sent.promise);
        const task = pool.run(() => entry.work(beforeSends, sent.resolve), queueSignal);
        active.add(task);
        const release = () => { sent.resolve(); active.delete(task); dispose(); };
        task.then(value => { release(); entry.resolve(value); }, error => { release(); entry.reject(error); });
      }
      return result;
    },
    async drain() {
      controller.abort(refused());
      await Promise.allSettled(active);
    },
  };
}
