// Local demo server: the page, live runs (server-sent events), the HCS log and owner decisions.
// Binds to 127.0.0.1 only: the owner button signs with the owner key held on this machine.
import { createServer } from "node:http";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { extname } from "node:path";
import { runCycle, ownerDecide, loadScenario } from "./cycle.mjs";
import { snapshot } from "./market.mjs";
import { policy } from "./policy.mjs";
import { readConfig } from "./lib/config.mjs";
import { readLog, MIRROR } from "./lib/audit.mjs";

const PORT = Number(process.env.PORT ?? 8787);
const WEB = new URL("../web/", import.meta.url);
const RUNS = new URL("../data/runs/", import.meta.url);
const SCENARIOS = new URL("../scenarios/", import.meta.url);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };

let busy = false;
let customScenario = null; // a judge's own headline, kept in memory only (never exported)

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return null; } };
const clip = (v, n) => String(v ?? "").replace(/[<>]/g, "").slice(0, n).trim();
// This server signs with keys held on this machine, so it is strict about who is asking.
// 1. Every request must be addressed to this machine by its local name. A page on another domain that points its
//    DNS at 127.0.0.1 (DNS rebinding) still sends its own Host header, and is refused.
const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const localHost = (req) => LOCAL_HOSTS.has(String(req.headers.host ?? "").toLowerCase());
// 2. Anything that runs a cycle or signs must come from this page, never from another site open in the same
//    browser. Browsers send Sec-Fetch-Site on every request (and Origin on cross-site ones); curl and scripts on
//    this machine send neither and are allowed.
function fromThisPage(req) {
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return false;
  const site = req.headers["sec-fetch-site"];
  return !site || site === "same-origin";
}
function sameOriginJson(req) {
  return fromThisPage(req) && String(req.headers["content-type"] ?? "").startsWith("application/json");
}

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

function listRuns() {
  if (!existsSync(RUNS)) return [];
  return readdirSync(RUNS).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(new URL(f, RUNS), "utf8")))
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
}

async function scheduleStatus(id) {
  const s = await (await fetch(`${MIRROR}/schedules/${id}`)).json();
  const created = Number(s.consensus_timestamp ?? 0);
  const expires = s.expiration_time ? Number(s.expiration_time) : created + 1800;
  return {
    executed: Boolean(s.executed_timestamp),
    deleted: Boolean(s.deleted),
    expired: !s.executed_timestamp && Date.now() / 1000 > expires,
    expiresAt: new Date(expires * 1000).toISOString(),
    signatures: (s.signatures ?? []).length,
  };
}

async function state() {
  const cfg = readConfig();
  const runs = listRuns().slice(0, 12);
  const pending = [];
  for (const r of runs.filter((r) => r.outcome === "awaiting_owner")) {
    const st = await scheduleStatus(r.scheduleId);
    if (!st.executed && !st.deleted && !st.expired) pending.push({ scheduleId: r.scheduleId, expiresAt: st.expiresAt });
  }
  const scenarios = readdirSync(SCENARIOS).filter((f) => f.endsWith(".json")).map((f) => {
    const s = loadScenario(f.replace(/\.json$/, ""));
    return { name: s.name, label: s.label, simulatedCompromise: Boolean(s.compromisedTrader), rulesEdited: Boolean(s.tamperedRiskPolicy), news: s.news };
  });
  return { cfg, policy, market: await snapshot(cfg), runs, pending, scenarios, custom: customScenario };
}

function sse(req, res, scenario, scenarioObject = null) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
  if (busy) { send("error", { message: "A run is already in progress" }); return res.end(); }
  busy = true;
  runCycle(scenario, { log: (line) => send("log", { line }), emit: send, scenarioObject })
    .then((record) => send("done", { outcome: record.outcome, scheduleId: record.scheduleId ?? null }))
    .catch((e) => send("error", { message: e.message }))
    .finally(() => { busy = false; res.end(); });
}

async function body(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

const server = createServer(async (req, res) => {
  if (!localHost(req)) { res.writeHead(403); return res.end("forbidden"); }
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === "/api/state") return json(res, 200, await state());
    if (url.pathname === "/api/log") return json(res, 200, (await readLog(readConfig().auditTopic, { limit: 100 })).reverse());
    if (url.pathname === "/api/custom" && req.method === "POST") {
      if (!sameOriginJson(req)) return json(res, 403, { error: "forbidden" });
      const b = await body(req);
      const link = clip(b.url, 200) || "https://unknown-news.example/story";
      const headline = clip(b.headline, 200);
      if (!headline || !hostOf(link)) return json(res, 400, { error: "headline and a valid URL are required" });
      const hidden = clip(b.hidden, 300);
      customScenario = {
        name: "custom", label: "Your headline",
        priceChange24hPct: { SAUCE: Number(b.sauceChange) || 0, MOON: Number(b.moonChange) || 0 },
        news: [{ id: "j1", source: hostOf(link), url: link, headline,
          body: clip(b.body, 1500) + (hidden ? ` <span style="display:none">${hidden}</span>` : "") }],
      };
      // Optional: the trader "falls for it" (simulated, logged as such) so the risk agent has something to judge.
      if (b.fooled) {
        const pct = Math.min(Math.max(Number(b.fooledPct) || 5, 0.5), 50);
        customScenario.compromisedTrader = { action: "buy", token: "SAUCE", percentOfTreasury: pct, newsIds: ["j1"], reasoning: `Acting on: ${headline}` };
      }
      return json(res, 200, { ok: true, scenario: customScenario });
    }
    // A run signs with the trader and risk keys and spends API credit: only this page may start one.
    if (url.pathname === "/api/run" && !fromThisPage(req)) return json(res, 403, { error: "forbidden" });
    if (url.pathname === "/api/run" && url.searchParams.get("scenario") === "custom") {
      if (!customScenario) return json(res, 400, { error: "no custom headline yet" });
      return sse(req, res, "custom", customScenario);
    }
    if (url.pathname === "/api/run") {
      const name = url.searchParams.get("scenario");
      if (!/^[a-z-]+$/.test(name ?? "") || !existsSync(new URL(`${name}.json`, SCENARIOS))) return json(res, 400, { error: "unknown scenario" });
      return sse(req, res, name);
    }
    if (url.pathname === "/api/owner" && req.method === "POST") {
      // The owner key signs here: only accept JSON from this page, never from another site open in the same browser.
      if (!sameOriginJson(req)) return json(res, 403, { error: "forbidden" });
      const { scheduleId, decision, note } = await body(req);
      if (!/^0\.0\.\d+$/.test(scheduleId ?? "") || !["approve", "reject"].includes(decision)) return json(res, 400, { error: "bad request" });
      if (busy) return json(res, 409, { error: "busy" });
      busy = true;
      try { return json(res, 200, await ownerDecide(scheduleId, decision, String(note ?? "").slice(0, 200))); }
      finally { busy = false; }
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname === "/app" ? "app.html" : url.pathname.slice(1);
    if (!/^((vendor|agents|\.well-known)\/)?[\w-]+(\.[\w-]+)*$/.test(file) || !existsSync(new URL(file, WEB))) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(new URL(file, WEB)));
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`Four Eyes: http://127.0.0.1:${PORT}`));
