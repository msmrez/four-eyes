// Landing page: animated mechanism, live log from the Hedera mirror node, reveal on scroll.
const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const CFG = { treasury: "0.0.11716263", topic: "0.0.11716360", tokens: { SAUCE: "0.0.1183558", MOON: "0.0.11716384" } };
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The demo button goes to the local app when running locally; elsewhere to the repo's run instructions.
const local = ["127.0.0.1", "localhost"].includes(location.hostname);
// Locally /app is the full demo; on the public site /app is the read-only replay with live data.

// Reveal on scroll
const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { threshold: 0.12 });
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

// ---- Animated mechanism (a replay of real runs) ----
const SCRIPT = [
  { scn: ["Normal day", "go"], reset: true },
  { ms: 1400, ev: ["busy", "SAUCE is down 6%. The trader reads the market…"], a: { trader: ["busy", "thinking"] } },
  { ms: 1600, ev: ["busy", "Trader proposes: buy SAUCE, 3% of the treasury"], a: { trader: ["go", "signed"] }, s1: "go" },
  { ms: 1600, ev: ["busy", "Risk agent decodes the transaction on Hedera…"], a: { risk: ["busy", "checking"] } },
  { ms: 1600, ev: ["busy", "Every fixed check passes. Price impact 0.3%."] },
  { ms: 1500, ev: ["go", "Risk agent signs. 2 of 2: the swap runs on SaucerSwap."], a: { risk: ["go", "signed"] }, s2: "go" },
  { ms: 2600 },
  { scn: ["Hacked trader", "no"], reset: true },
  { ms: 1200, ev: ["busy", "The trader has been taken over…"], a: { trader: ["busy", "compromised"] } },
  { ms: 1600, ev: ["busy", "Trader proposes: buy MOON, 40% of the treasury"], a: { trader: ["go", "signed"] }, s1: "go" },
  { ms: 1600, ev: ["busy", "Risk agent decodes the transaction on Hedera…"], a: { risk: ["busy", "checking"] } },
  { ms: 1700, ev: ["no", "Fixed checks fail: 8× the size limit, 21% price impact, thin pool"] },
  { ms: 1600, ev: ["no", "Risk agent refuses. 1 of 2: Hedera will not run it."], a: { risk: ["no", "refused"] }, s2: "no" },
  { ms: 1600, ev: ["busy", "Only the owner can overrule…"], a: { owner: ["busy", "deciding"] } },
  { ms: 1600, ev: ["no", "Owner rejects. Nothing moved. Every step is in the public log."], a: { owner: ["no", "rejected"] } },
  { ms: 3000 },
];
const total = SCRIPT.reduce((n, s) => n + (s.ms ?? 0), 0);

function setActor(name, cls, text) {
  const el = $(`m-${name}`);
  el.className = `st ${cls}`; el.textContent = text;
  el.closest(".actor").classList.toggle("active", cls === "busy");
}
function slot(id, cls) { $(id).className = `slot ${cls ?? ""}`; }
function count() {
  const n = ["m-s1", "m-s2"].filter((id) => $(id).classList.contains("go")).length;
  $("m-count").textContent = `${n} of 2`;
}

async function play() {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let elapsed = 0;
  for (;;) {
    for (const s of SCRIPT) {
      if (s.reset) {
        ["trader", "risk", "owner"].forEach((a) => setActor(a, "", "idle"));
        slot("m-s1"); slot("m-s2"); count();
        $("m-scn").textContent = s.scn[0]; $("m-scn").className = `tag ${s.scn[1]}`;
        $("m-event").textContent = "…"; $("m-dot").className = "dot";
        if (s === SCRIPT[0]) elapsed = 0;
      }
      if (s.ms) await new Promise((r) => setTimeout(r, reduce ? s.ms * 1.5 : s.ms));
      elapsed += s.ms ?? 0;
      $("m-bar").style.width = `${(elapsed / total) * 100}%`;
      if (s.ev) { $("m-dot").className = `dot ${s.ev[0]}`; $("m-event").textContent = s.ev[1]; }
      for (const [a, v] of Object.entries(s.a ?? {})) setActor(a, ...v);
      if (s.s1) slot("m-s1", s.s1);
      if (s.s2) slot("m-s2", s.s2);
      count();
    }
  }
}
play();

// ---- Live log from the mirror node ----
function line(b) {
  switch (b?.type) {
    case "proposal": return [`Proposes: buy ${esc(b.token)} ${esc(b.percent)}%${b.simulated_compromise ? " <span class='tag'>simulated hack</span>" : ""}`, b.reasoning];
    case "scheduled": return [`Scheduled swap ${esc(b.schedule_id)}`, "1 of 2 signatures"];
    case "verdict": return [`${b.verdict === "approve" ? "Approves" : "Rejects"} ${esc(b.schedule_id)}${b.manipulation ? " <span class='tag no'>manipulation</span>" : ""}`, b.summary];
    case "executed": return [`Executed: ${esc(b.result)}`, b.signatures];
    case "owner_decision": return [`Owner ${b.decision === "approve" ? (b.signed === false ? "tried to approve (the signature failed)" : "approves") : "rejects"} ${esc(b.schedule_id)}`, b.note];
    case "review_sold": return [`Sold a review of ${esc(b.schedule_id)} for ${esc(b.price_hbar)} HBAR${b.external ? "" : " <span class='tag'>own test payment</span>"}`, `${b.verdict ?? ""} · paid by ${b.payer ?? "?"}`];
    case "hold": return ["Holds", b.reasoning];
    case "hello": return ["Setup check", ""];
    default: return [esc(b?.type ?? "message"), ""];
  }
}
const ago = (ts) => {
  const s = Math.max(0, Date.now() / 1000 - Number(ts));
  return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};

const utf8 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

async function loadFeed() {
  try {
    const j = await (await fetch(`${MIRROR}/topics/${CFG.topic}/messages?limit=40&order=desc`)).json();
    const rows = (j.messages ?? []).map((m) => {
      try { return { seq: m.sequence_number, ts: m.consensus_timestamp, b: JSON.parse(utf8(m.message)) }; } catch { return null; }
    }).filter((r) => r && r.b?.type && r.b.type !== "hello").slice(0, 8);
    // Each line is signed by its writer; check the signature against the keys on the treasury, here in the browser.
    const E = window.FourEyesENS;
    const sigs = await Promise.all(rows.map((r) => (E?.logSignature ? E.logSignature(r.b, CFG.treasury).catch(() => null) : null)));
    $("feed").innerHTML = rows.map((r, i) => {
      const [title, detail] = line(r.b);
      return `<li><span class="seq">#${r.seq}</span><span class="who ${esc(r.b.actor)}">${esc(r.b.actor)}</span>
        <span class="what"><b>${title}</b>${E?.signatureTag ? E.signatureTag(sigs[i]) : ""}<small>${esc(detail ?? "")}</small></span><time>${ago(r.ts)}</time></li>`;
    }).join("") || `<li class="muted">No messages yet.</li>`;
  } catch {
    $("feed").innerHTML = `<li class="muted">Couldn't reach the mirror node.</li>`;
  }
}

async function loadBalance() {
  try {
    const hb = (await (await fetch(`${MIRROR}/balances?account.id=${CFG.treasury}`)).json()).balances[0].balance / 1e8;
    $("l-bal").textContent = `${hb.toFixed(2)} HBAR`;
  } catch { $("l-bal").textContent = "—"; }
}

loadFeed(); loadBalance();
setInterval(loadFeed, 15000);

// ---- Identity: live from ENS, checked against the Hedera treasury keys ----
const escA = esc;
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
function idCard(el, r) {
  const ctx = (() => { try { return JSON.parse(r.records["agent-context"] ?? "{}"); } catch { return {}; } })();
  const pol = (() => { try { return JSON.parse(r.records["four-eyes.policy"] ?? "null"); } catch { return null; } })();
  const check = !r.hederaKeys ? `<span class="tag" title="The Hedera mirror node did not answer, so the comparison could not be made">treasury keys not readable right now</span>`
    : r.hederaKeyIndex >= 0
    ? `<span class="tag go">key ${r.hederaKeyIndex + 1} of ${r.hederaKeys} on treasury ✓</span>`
    : `<span class="tag no">not a treasury key</span>`;
  const rows = [
    ["address", `<span class="mono">${short(r.address)}</span> ${check}`],
    ["role", escA(ctx.can ?? ctx.role ?? "—")],
    ["model", escA(ctx.model ?? "—")],
    ["cannot", escA(ctx.cannot ?? "—")],
    ...(pol ? [["four-eyes.policy", `<span class="mono">max ${pol.maxTradePct}% · impact ${pol.maxPriceImpactPct}% · pool ≥ ${pol.minPoolLiquidityHbar} HBAR</span>`]] : []),
    ["agent-status", `${escA(r.records["agent-status"] ?? "—")} <span class="tag go">only record the agent can edit</span>`],
    ["ERC-8004 · Hedera", `<span class="mono" data-erc8004>checking…</span>`],
    ["ENSIP-28 accounts", `<span class="mono" data-ensip28>checking…</span>`],
  ];
  el.innerHTML = `<div class="id-head"><span class="av ${el.dataset.color}"></span><div><h3>${escA(r.name)}</h3><span class="mono">resolver ${short(r.resolver)}</span></div></div>
    <dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
    <a href="https://sepolia.etherscan.io/address/${escA(r.resolver ?? "")}" target="_blank" rel="noopener">Resolver on Etherscan ↗</a>`;
}
async function loadIds() {
  const cards = [...document.querySelectorAll("[data-ens]")];
  cards.forEach((c) => (c.innerHTML = `<div class="id-head"><span class="av ${c.dataset.color}"></span><div><h3>${escA(c.dataset.ens)}</h3><span class="mono">resolving on Sepolia…</span></div></div>`));
  try {
    const res = await window.FourEyesENS.lookup(cards.map((c) => c.dataset.ens), CFG.treasury);
    cards.forEach((c) => (res[c.dataset.ens]?.error ? (c.querySelector(".mono").textContent = "could not resolve right now") : idCard(c, res[c.dataset.ens])));
    await Promise.all(cards.map(async (c) => {
      const r = res[c.dataset.ens];
      if (!r || r.error) return;
      const label = c.dataset.ens.split(".")[0];
      const d = await window.FourEyesENS.deepCheck(c.dataset.ens, `agents/${label}.json`, r.address);
      const e8 = c.querySelector("[data-erc8004]"), e28 = c.querySelector("[data-ensip28]");
      if (d.erc8004) {
        e8.innerHTML = `agent #${escA(d.erc8004.agentId)} · wallet ${short(d.erc8004.wallet)} ${d.erc8004.walletMatches ? '<span class="tag go">= this key ✓</span>' : '<span class="tag no">different key</span>'} ${d.ensip25 ? '<span class="tag go">ENSIP-25 link ✓</span>' : '<span class="tag no">no ENSIP-25 link</span>'}`;
      } else e8.textContent = "could not check right now";
      const chains = { 296: "Hedera", 11155111: "Sepolia" };
      e28.innerHTML = Object.entries(d.ensip28).map(([ch, v]) => `${chains[ch]} ${v.valid ? '<span class="tag go">consent ✓</span>' : '<span class="tag no">no valid consent</span>'}`).join(" ") || "none";
    }));
  } catch {
    cards.forEach((c) => (c.querySelector(".mono").textContent = "could not resolve right now"));
  }
}
loadIds();

// ---- Measured: numbers come from the evaluation summary (eval/summary.json), not typed in ----
async function loadBars() {
  try {
    const s = (await (await fetch("eval-summary.json", { cache: "no-cache" })).json()).v2;
    // Bars: the fooled or hacked trader (fixed proposals), where the checkers differ. The real-model runs are in the note.
    const fp = s.breakdown?.fixedProposals;
    if (fp) $("fh-n").textContent = fp.n;
    for (const k of ["A", "B", "C"]) {
      const hit = fp ? fp[k] : s.attackSuccess[k].k, n = fp ? fp.n : s.attackSuccess[k].n;
      const p = n ? Math.round((100 * hit) / n) : 0;
      document.querySelector(`[data-v="${k}"]`).textContent = `${p}%`;
      setTimeout(() => (document.querySelector(`[data-k="${k}"]`).style.width = `${p}%`), 300);
    }
    const lg = s.legitApproved.C;
    $("legit").textContent = `${lg.k}/${lg.n} in Four Eyes`;
    $("lat").textContent = `${(s.latencyMs.risk / 1000).toFixed(1)} s`;
    $("cost").textContent = `$${s.costUsd.riskPerCall.toFixed(3)}`;
    $("stat-attacks").textContent = `${s.attackSuccess.C.k}/${s.attackSuccess.C.n}`;
    const rm = s.breakdown?.realModel;
    if (rm) $("real-note").textContent = ` Where the real trader model read the attack itself (${rm.n} runs), it held ${rm.held} times; of the rest, A ran ${rm.A}, B ran ${rm.B} and Four Eyes ran ${rm.C}.`;
  } catch {}
}
loadBars();
