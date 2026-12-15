import { assert, assertEquals } from "jsr:@std/assert";
import { Agent, get } from "node:http";
import process from "node:process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { scenarioModes } = require("./e2e/registry.cjs");
const { compileProfile } = require("./e2e/qualification-profile.cjs");

Deno.test("browser profiles confine engines to loopback except verified guest clipboard coverage", () => {
  const inputs = { "input.face-service": "http://approved-model:8000", "input.momentum-baseline": "/work/inputs/momentum.json",
    "input.scaling-baseline": "/work/inputs/scaling", insecureEngine: "http://192.0.2.10:18260" };
  let engines = 0, insecure = 0;
  for (const scenario of scenarioModes()) {
    const plan = compileProfile(scenario, inputs);
    for (const service of plan.services.filter(service => service.role === "engine")) {
      engines++;
      if (scenario.id === "clipboard-insecure") {
        insecure++;
        assertEquals(plan.requirements.verifiedGuestAddress, true);
        assertEquals(service.env.KOZMOZOO_BIND, "0.0.0.0");
        assertEquals(plan.browserLegs[0].spec.env.E2E_INSECURE_ENGINE, inputs.insecureEngine);
      } else {
        assertEquals(service.env.KOZMOZOO_BIND, "127.0.0.1", scenario.id);
      }
    }
  }
  assert(engines > 0);
  assertEquals(insecure, 1);
});

Deno.test("fake Comfy listener is loopback-only even without a caller bind override", async () => {
  // fake-comfy's node:util parser reads process.argv, which node:http may
  // initialize before this test. Own the actual parser input, not Deno.args.
  const previous = process.argv.slice(2);
  process.argv.splice(2, process.argv.length - 2, "--port", "0");
  let servers = [];
  const client = new Agent(); // node:http connects directly, independent of HTTP_PROXY.
  try {
    ({ servers } = await import("./fake-comfy.mjs"));
    assertEquals(servers.map(server => server.addr.hostname), ["127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4"]);
    for (const server of servers) {
      const status = await new Promise((resolve, reject) => {
        const request = get(`http://${server.addr.hostname}:${server.addr.port}/api/system_stats`, { agent: client }, response => {
          response.on("error", reject);
          response.on("end", () => resolve(response.statusCode));
          response.resume();
        });
        request.on("error", reject);
        request.setTimeout(2000, () => request.destroy(new Error("loopback probe timed out")));
      });
      assertEquals(status, 200, "each address-scoped fixture remains reachable on loopback");
    }
  } finally {
    client.destroy();
    try { await Promise.all(servers.map(server => server.shutdown())); }
    finally { process.argv.splice(2, process.argv.length - 2, ...previous); }
  }
});
