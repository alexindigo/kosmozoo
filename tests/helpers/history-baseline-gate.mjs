// Test-owned barrier: bounded Jobs history reads only, never inventory history.
export function makeHistoryBaselineGate() {
  let current = null;
  function release() {
    current?.entered.resolve();
    current?.released.resolve();
    current = null;
  }
  function arm(hostname) {
    release();
    current = { hostname, entered: Promise.withResolvers(), released: Promise.withResolvers() };
  }
  async function hold(url) {
    const gate = current;
    if (!gate || url.hostname !== gate.hostname || url.pathname !== "/api/history" ||
        !url.searchParams.has("max_items")) return;
    gate.entered.resolve();
    await gate.released.promise;
  }
  function entered() {
    if (!current) throw new Error("history baseline gate is not armed");
    return current.entered.promise;
  }
  return { arm, hold, entered, release };
}
