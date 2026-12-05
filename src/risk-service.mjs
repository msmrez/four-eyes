// The risk agent's own process. Holds only the risk key (~/.config/foureyes/risk.env).
// POST /review {scheduleId, proposal, world} -> newline-delimited JSON: log lines, UI events, then the review.
// Binds 127.0.0.1. Requires application/json, so a web page in a browser cannot call it (no CORS headers).
import { createServer } from "node:http";
import { riskCheck } from "./risk-check.mjs";
import { roleKeys } from "./lib/keys.mjs";
import { bigintJson } from "./lib/run.mjs";
import { localHost, readJson, keepAlive } from "./lib/http.mjs";

const PORT = Number(process.env.RISK_PORT ?? 8788);
roleKeys("risk"); // fail at start, not mid-trade, if the key file is missing
keepAlive("risk agent");
let busy = false;

const server = createServer(async (req, res) => {
  req.on("error", () => {});
  res.on("error", () => {});
  if (!localHost(req, PORT) || req.method !== "POST" || req.url !== "/review" || !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
    res.writeHead(404); return res.end();
  }
  const body = await readJson(req, 64_000);
  if (!body.ok) { res.writeHead(400); return res.end(body.error); }
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
  const out = (m) => { if (!res.writableEnded) res.write(JSON.stringify(m, bigintJson) + "\n"); }; // late ENS callbacks
  if (busy) { out({ kind: "error", message: "the risk agent is busy with another review" }); return res.end(); }
  busy = true;
  try {
    const review = await riskCheck(body.value, {
      log: (line) => { console.log(line); out({ kind: "log", line }); },
      emit: (event, data) => out({ kind: "emit", event, data }),
    });
    out({ kind: "review", review });
  } catch (e) {
    console.error("review failed:", e.message);
    out({ kind: "error", message: e.message });
  } finally {
    busy = false;
    res.end();
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`risk agent: http://127.0.0.1:${PORT} (risk key only)`));
