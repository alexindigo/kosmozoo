// A timeout bounds observation; only explicit cleanup releases held requests.
function makePausedRequestGate(send) {
  const requests = new Set(), arrival = Promise.withResolvers();
  function hold(requestId) {
    requests.add(requestId);
    arrival.resolve(requestId);
  }
  async function entered(timeoutMs) {
    let timer;
    try {
      return await Promise.race([arrival.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('request did not reach the pause gate')), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function release() {
    const pending = [...requests];
    requests.clear();
    // An aborted native consumer may already have retired its interception ID.
    await Promise.allSettled(pending.map(requestId => send('Fetch.continueRequest', { requestId })));
  }
  return { hold, entered, release };
}
module.exports = { makePausedRequestGate };
