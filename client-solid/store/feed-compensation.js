// Grid owns the derived displacement; Store's absolute-write count identifies
// the coordinate frame it was derived against. Native travel keeps that frame.
export function makeFeedCompensation({ writes, scrollTop, rebase }) {
  let delta = 0, count = writes();
  function current() {
    const next = writes();
    if (next !== count) {
      delta = 0;
      count = next;
      rebase(scrollTop());
    }
    return delta;
  }
  function top() {
    return scrollTop() + current();
  }
  function add(amount) {
    current();
    delta += amount;
    rebase(Math.max(0, scrollTop() + delta));
  }
  function take() {
    current();
    const pending = { delta, count };
    delta = 0;
    return pending;
  }
  function snapshot() {
    return { delta, count };
  }
  return { top, add, take, snapshot };
}
