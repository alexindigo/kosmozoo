// Loopback-only controllable system_stats for the real source-registry E2E.
for (const port of [19673, 19674]) {
  let mode = 'ready', gate, started = 0, pending = 0;
  Deno.serve({ hostname: '127.0.0.1', port }, async request => {
    const { pathname } = new URL(request.url);
    if (pathname === '/__gate') {
      if (request.method === 'POST') {
        const next = await request.text();
        if (!['ready', 'hold', 'fail'].includes(next)) return new Response(null, { status: 400 });
        gate?.resolve();
        mode = next;
        gate = next === 'hold' ? Promise.withResolvers() : null;
      }
      return Response.json({ mode, started, pending });
    }
    if (pathname === '/api/system_stats') {
      started++;
      if (gate) {
        const held = gate;
        const closed = Promise.withResolvers();
        const abort = () => closed.resolve();
        pending++;
        request.signal.addEventListener('abort', abort, { once: true });
        try { await Promise.race([held.promise, closed.promise]); }
        finally {
          pending--;
          request.signal.removeEventListener('abort', abort);
        }
      }
      if (mode === 'fail') return new Response(null, { status: 503 });
      return Response.json({ system: { os: 'fake' }, devices: [] });
    }
    return new Response(null, { status: 404 });
  });
}
