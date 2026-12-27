const assert = require('node:assert/strict');

// Read diagnostics only after a refusal; never replay the user's Run.
async function assertRunSubmitted(cdp, result) {
  if (result?.status === 'submitted') return result;
  let message;
  try {
    message = await cdp.evaluate("document.querySelector('.vz-messages')?.innerText || document.querySelector('.vz-error')?.textContent || ''");
  } catch (error) {
    message = { observationError: error.message };
  }
  assert.equal(result?.status, 'submitted', JSON.stringify({
    result, reason: result?.reason ?? result?.message ?? result?.error ?? null, message,
  }));
}

module.exports = { assertRunSubmitted };
