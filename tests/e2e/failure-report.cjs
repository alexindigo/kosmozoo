// Report the triggering error before any fallible browser/filesystem diagnostics.
// Each diagnostic is independent; losing one must not replace the original.
async function reportFailure(error, diagnostics = [], log = console.error) {
  function write(...args) {
    try { log(...args); } catch { /* A broken reporter cannot mask the failure. */ }
  }
  write('Original scenario failure:', error);
  for (const diagnostic of diagnostics) {
    try { await diagnostic(); }
    catch (secondary) { write('Failure diagnostic unavailable:', secondary); }
  }
  return error;
}

module.exports = { reportFailure };
