/** Entry point of the background service that the desktop app starts. Prints its address as one JSON line. */
import { Common } from "./common.ts";
import { startServer } from "./server.ts";

const common = await Common.start();
const server = await startServer(common);
process.stdout.write(`${JSON.stringify({ url: server.url, token: server.token })}\n`);

let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await Promise.race([common.close(), new Promise((resolve) => setTimeout(resolve, 5000))]);
  process.exit(0);
};
// The parent keeps stdin open. When it goes away, the service must not stay behind.
process.stdin.on("end", () => void close());
process.stdin.on("error", () => void close());
process.stdin.resume();
process.on("SIGTERM", () => void close());
process.on("SIGINT", () => void close());
