// Bundles each app into one ESM file under dist/. DuckDB (native) stays external and is
// installed in the runtime image. Usage: node tools/build.mjs
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const apps = { api: "apps/api/src/main.ts", collector: "apps/collector/src/main.ts", cli: "apps/cli/src/main.ts", mcp: "apps/mcp/src/main.ts" };
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
mkdirSync("dist", { recursive: true });

for (const [name, entry] of Object.entries(apps)) {
  await build({
    entryPoints: [entry],
    outfile: `dist/${name}.mjs`,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    define: { "process.env.SODA_VERSION": JSON.stringify(version) },
    external: ["@duckdb/node-api", "@duckdb/node-bindings*"],
    // Some dependencies are CommonJS and call require()
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: "warning",
  });
  console.log(`built dist/${name}.mjs`);
}

// Minimal package.json for the runtime image: only the native dependency.
const duck = JSON.parse(readFileSync("packages/adapters/package.json", "utf8")).dependencies["@duckdb/node-api"];
writeFileSync("dist/package.json", JSON.stringify({ name: "soda-dist", version, private: true, type: "module", dependencies: { "@duckdb/node-api": duck } }, null, 2));

// Web UI and settings template next to the program, where it looks for them.
cpSync("soda.env.example", "dist/soda.env.example");
if (existsSync("apps/web/dist/index.html")) {
  rmSync("dist/public", { recursive: true, force: true });
  cpSync("apps/web/dist", "dist/public", { recursive: true });
}
