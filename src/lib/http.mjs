// Small guards shared by the three local processes.

// Only accept requests addressed to this machine by name (blocks DNS-rebinding pages).
export const localHost = (req, port) => [`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host);

// Read a JSON body with a size cap; returns { ok, value } and never throws (a dropped connection or bad JSON is a 400).
export async function readJson(req, max) {
  try {
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > max) return { ok: false, error: "too large" }; }
    const value = JSON.parse(raw || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "expected a JSON object" };
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// A crash in one request must not take the process (and, via start.mjs, the others) down.
export function keepAlive(name) {
  process.on("unhandledRejection", (e) => console.error(`${name}: unhandled`, e?.message ?? e));
  process.on("uncaughtException", (e) => console.error(`${name}: uncaught`, e?.message ?? e));
}
