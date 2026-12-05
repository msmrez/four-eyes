// The owner's own process. Holds only the owner key and the cancel key (~/.config/foureyes/owner.env).
// The page's Approve / Reject buttons call this directly from the browser; the trader process has no route here.
// POST /decide {scheduleId, decision, note}. Binds 127.0.0.1; only the local Four Eyes page may call it (CORS).
import { createServer } from "node:http";
import { ownerDecide } from "./owner.mjs";
import { roleKeys } from "./lib/keys.mjs";
import { bigintJson } from "./lib/run.mjs";

const PORT = Number(process.env.OWNER_PORT ?? 8789);
const APP_PORT = Number(process.env.PORT ?? 8787);
const ALLOWED = new Set([`http://127.0.0.1:${APP_PORT}`, `http://localhost:${APP_PORT}`]);
roleKeys("owner");
let busy = false;

const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  const cors = ALLOWED.has(origin) ? { "access-control-allow-origin": origin, vary: "origin" } : {};
  const send = (code, body) => { res.writeHead(code, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify(body, bigintJson)); };
  if (req.method === "OPTIONS") {
    res.writeHead(ALLOWED.has(origin) ? 204 : 403, { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" });
    return res.end();
  }
  if (req.method !== "POST" || req.url !== "/decide") return send(404, { error: "not found" });
  if (!ALLOWED.has(origin) || !String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(403, { error: "forbidden" });
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 4_000) return send(413, { error: "too large" }); }
  const { scheduleId, decision, note } = JSON.parse(raw || "{}");
  if (!/^0\.0\.\d+$/.test(scheduleId ?? "") || !["approve", "reject"].includes(decision)) return send(400, { error: "bad request" });
  if (busy) return send(409, { error: "busy" });
  busy = true;
  try {
    const record = await ownerDecide(scheduleId, decision, String(note ?? "").slice(0, 200));
    console.log(`owner ${decision} ${scheduleId}: ${record.outcome}`);
    send(200, record);
  } catch (e) {
    send(500, { error: e.message });
  } finally {
    busy = false;
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`owner: http://127.0.0.1:${PORT} (owner + cancel key only)`));
