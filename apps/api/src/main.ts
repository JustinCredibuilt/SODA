import { runServer } from "./server.ts";

await runServer().catch((e) => {
  process.stderr.write(`soda: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
