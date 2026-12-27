function createTimerGate(scope, delay) {
  const schedule = scope.setTimeout, cancel = scope.clearTimeout;
  const pending = new Map();
  let scheduled = 0;
  scope.setTimeout = function (fn, ms, ...args) {
    if (ms !== delay) return schedule.call(scope, fn, ms, ...args);
    scheduled++;
    const id = schedule.call(scope, () => {}, ms);
    pending.set(id, { fn, args });
    return id;
  };
  scope.clearTimeout = function (id) {
    pending.delete(id);
    return cancel.call(scope, id);
  };
  function flush() {
    for (const [id, { fn, args }] of [...pending]) {
      if (!pending.delete(id)) continue;
      cancel.call(scope, id);
      fn(...args);
    }
  }
  function restore() {
    scope.setTimeout = schedule;
    scope.clearTimeout = cancel;
    flush();
  }
  return { flush, restore, get scheduled() { return scheduled; }, get pending() { return pending.size; } };
}

module.exports = { createTimerGate };
