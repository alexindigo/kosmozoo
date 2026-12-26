// One live sealed stream. Waiting requests hold only handles; the shared pool
// owns heavy work. Send order and terminal settlement have distinct lifetimes.
export function makeTargetStream(indices, pool, signal, refused, onDrained, { idleMs, onExpire } = {}) {
  const waiting = new Map(), active = new Set(), controller = new AbortController();
  const queueSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let next = 0, tail = Promise.resolve(), timer, deadlineFor, expiry, disposed = false;
  const exhausted = () => next === indices.length;
  const clearDeadline = () => { clearTimeout(timer); timer = deadlineFor = undefined; };
  const rejectWaiting = reason => {
    for (const { reject } of waiting.values()) reject(reason);
    waiting.clear();
  };
  const dispose = () => {
    if (!disposed && !active.size && (queueSignal.aborted || exhausted() || expiry)) {
      disposed = true;
      queueSignal.removeEventListener("abort", abort);
      onDrained(expiry);
    }
  };
  const abort = () => {
    clearDeadline();
    rejectWaiting(queueSignal.reason);
    dispose();
  };
  const updateDeadline = () => {
    if (idleMs == null || exhausted() || expiry || queueSignal.aborted || active.size && !waiting.size) {
      clearDeadline();
    } else if (deadlineFor !== next) {
      clearDeadline();
      deadlineFor = next;
      timer = setTimeout(() => {
        clearDeadline();
        // Close admission without aborting the shared-pool work already owned
        // by this stream. Persist the skipped targets before replying.
        try { expiry = onExpire(indices[next], indices.slice(next)) ?? refused(); }
        catch (error) { expiry = error; }
        rejectWaiting(expiry);
        dispose();
      }, idleMs);
    }
  };
  queueSignal.addEventListener("abort", abort, { once: true });
  updateDeadline();
  return {
    proofProgress() {
      clearDeadline();
      updateDeadline();
    },
    run(index, work) {
      queueSignal.throwIfAborted();
      if (expiry) throw expiry;
      if (exhausted() || index < indices[next] || waiting.has(index)) throw refused();
      const result = new Promise((resolve, reject) => waiting.set(index, { work, resolve, reject }));
      while (waiting.has(indices[next])) {
        const expected = indices[next++], entry = waiting.get(expected);
        waiting.delete(expected);
        const beforeSends = tail, sent = Promise.withResolvers();
        tail = beforeSends.then(() => sent.promise);
        const task = pool.run(() => entry.work(beforeSends, sent.resolve), queueSignal);
        active.add(task);
        const release = () => { sent.resolve(); active.delete(task); updateDeadline(); dispose(); };
        task.then(value => { release(); entry.resolve(value); }, error => { release(); entry.reject(error); });
      }
      updateDeadline();
      return result;
    },
    async drain() {
      controller.abort(refused());
      await Promise.allSettled(active);
    },
  };
}
