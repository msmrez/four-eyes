// npm start: three processes, each loading only its own key file.
//   trader (the page + the trader agent): trader key + cancel key   -> src/server.mjs     :8787
//   risk agent:                            risk key                  -> src/risk-service.mjs :8788
//   owner:                                 owner key + cancel key    -> src/owner-service.mjs :8789
// This parent process loads no keys. If one child exits, all stop.
import { spawn } from "node:child_process";

const procs = [
  ["risk ", "src/risk-service.mjs"],
  ["owner", "src/owner-service.mjs"],
  ["trader", "src/server.mjs"],
].map(([name, file]) => {
  const p = spawn(process.execPath, [file], { cwd: new URL("..", import.meta.url), stdio: ["ignore", "pipe", "pipe"] });
  const prefix = (stream, out) => stream.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => out.write(`[${name}] ${l}\n`)));
  prefix(p.stdout, process.stdout);
  prefix(p.stderr, process.stderr);
  p.on("exit", (code) => { console.error(`[${name}] exited (${code}); stopping`); stop(code ?? 1); });
  return p;
});

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) if (p.exitCode === null) p.kill("SIGTERM");
  setTimeout(() => process.exit(code), 300);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
