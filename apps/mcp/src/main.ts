import { startMcpStdio } from "./stdio.ts";

startMcpStdio().catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
