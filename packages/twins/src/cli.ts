import { startTwins } from "./index.ts";

const args = process.argv.slice(2);
const arg = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(arg("--port") ?? process.env.TWINS_PORT ?? 4800);
const host = arg("--host") ?? "127.0.0.1";
const srv = await startTwins({ port, host });
console.log(`twins listening on ${srv.baseUrl}`);

const shutdown = async () => {
  await srv.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
