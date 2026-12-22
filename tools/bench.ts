/** Rough latency check of the heaviest operations against the current snapshot. */
import { createRuntime } from "@soda/runtime";
import { silentLogger, type Caller } from "@soda/core";

const rt = createRuntime({ component: "bench", logger: silentLogger });
const caller: Caller = { id: "bench", displayName: "bench", roles: new Set(["admin"]), via: "cli" };
const call = (n: string, i: object = {}) => rt.service.invoke(n, i, caller) as Promise<any>;

const t0 = Date.now();
await rt.snapshots.ensure();
console.log(`snapshot load: ${Date.now() - t0} ms`);
const site = (await call("sites.list", { limit: 1 })).items[0];
const det = await call("sites.get", { siteKey: site.site_key });
const lib = det.libraries[0];
const person = (await call("people.search", { q: "al" })).items[0];
const group = (await call("groups.search", { kind: "security" })).items[0];
const cases: [string, object][] = [
  ["overview.get", {}],
  ["sites.list", { limit: 50 }],
  ["sites.get", { siteKey: site.site_key }],
  ["items.children", { driveKey: lib.drive_key, limit: 100 }],
  ["files.largest", { limit: 100 }],
  ["files.largest", { limit: 100, siteKey: site.site_key }],
  ["files.stale", {}],
  ["files.duplicates", {}],
  ["reports.filetypes", {}],
  ["items.search", { q: "budget 12" }],
  ["items.search", { q: "plan", contains: true }],
  ["sharing.links", { scope: "anonymous", limit: 100 }],
  ["access.user", { principalKey: person.principal_key }],
  ["groups.search", { limit: 100 }],
  ["groups.search", { q: "it" }],
  ["access.group", { principalKey: group.principal_key }],
  ["access.external", {}],
  ["people.departed", {}],
];
for (const [name, input] of cases) {
  const times: number[] = [];
  for (let i = 0; i < 4; i++) {
    const t = performance.now();
    await call(name, input);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  console.log(`${name.padEnd(18)} ${JSON.stringify(input).slice(0, 40).padEnd(42)} cold ${Math.round(times[3]!).toString().padStart(5)} ms   warm ${Math.round(times[1]!).toString().padStart(4)} ms`);
}
await rt.close();
