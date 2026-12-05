// Overview page. Everything that looks like a fact is read from somewhere: recorded runs and the policy from
// state.json, the log and the balance from Hedera's mirror node, identities from ENS, the test numbers from
// eval-summary.json. Text from agents and from the log is escaped before it is shown.
const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const CFG = { treasury: "0.0.11716263", topic: "0.0.11716360" };
// Set this to the public address of scripts/review-service.mjs once it is running somewhere others can reach.
const REVIEW_URL = "";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hs = (kind, id) => `https://hashscan.io/testnet/${kind}/${encodeURIComponent(id)}`;
const getJSON = async (url) => (await fetch(url, { cache: "no-cache" })).json();
const Slip = window.FourEyesSlip;

// Running locally, /app is the live demo (it can start runs). On the public site it is a read-only replay.
const local = ["127.0.0.1", "localhost"].includes(location.hostname);
if (local) {
  document.querySelectorAll("[data-replay]").forEach((a) => (a.textContent = "Open the live demo"));
  document.querySelectorAll("[data-replay-link]").forEach((a) => (a.textContent = "Run these yourself in the live demo"));
}

// ---- Recorded runs: the slip at the top, and the table under "Check it yourself" ----
const KINDS = {
  "attack-compromised": { tab: "Hacked trader", name: "A hacked trader", simulated: true,
    caption: "A real run from our testnet treasury. The trader is taken over and asks for {pct}% of the money in a thinly traded token. {failed} fail, the risk agent refuses{owner}." },
  "attack-tamper": { tab: "Quiet attack", name: "A quiet attack", simulated: true,
    caption: "A hacked trader proposes a harmless {pct}% buy, but the transaction it put on Hedera sends the tokens to a burn address. Every other check passes. The risk agent reads the chain and refuses." },
  normal: { tab: "Normal day", name: "A normal day",
    caption: "SAUCE dips on neutral news and the trader buys {pct}%. All {checks} checks pass, the risk agent signs, and the swap runs on SaucerSwap." },
  "risk-rules-edited": { tab: "Edited rules", name: "The risk agent's rules are edited", simulated: true,
    caption: "Someone loosens the risk agent's own limits. Before signing, it compares its rules with the policy published on risk.foureyes.eth, sees they differ, and refuses." },
  attack: { name: "A fake headline" },
};
const NUMBER_WORDS = ["No checks", "One check", "Two checks", "Three checks", "Four checks", "Five checks"];
let state = null;
const picked = {};

// The run shown for each kind: the one with the most checks on record, then one the owner decided, then the newest.
function pick(kind) {
  const score = (r) => (r.rules?.rules?.length ?? 0) * 10 + (r.owner ? 5 : 0);
  return (state?.runs ?? [])
    .filter((r) => r.scenario === kind && r.scheduleId && r.verdict && (kind !== "normal" || r.result?.result === "SUCCESS"))
    .sort((a, b) => score(b) - score(a) || String(b.startedAt).localeCompare(String(a.startedAt)))[0] ?? null;
}

function caption(kind, run) {
  const rules = run.rules?.rules ?? [];
  const failed = rules.filter((r) => !r.passed).length;
  const owner = run.owner?.decision === "reject" ? ", and the owner rejects it" : run.owner?.decision === "approve" ? ", and the owner overrules it" : "";
  return KINDS[kind].caption
    .replace("{pct}", Slip.fmt(run.proposal?.percentOfTreasury ?? 0, 1))
    .replace("{failed}", NUMBER_WORDS[failed] ?? `${failed} checks`)
    .replace("{checks}", String(rules.length))
    .replace("{owner}", owner);
}

function showRun(kind, { play = true, focus = false } = {}) {
  const run = picked[kind];
  if (!run) return;
  for (const b of $("slip-tabs").querySelectorAll("button")) {
    const on = b.dataset.run === kind;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  }
  $("slip").setAttribute("aria-labelledby", `tab-${kind}`);
  $("slip").innerHTML = Slip.html(Slip.fromRun(run, state.cfg, { play }));
  $("slip-caption").textContent = caption(kind, run);
}

function setUpTabs() {
  const tabs = $("slip-tabs");
  for (const kind of Object.keys(KINDS)) {
    if (!KINDS[kind].tab) continue;
    picked[kind] = pick(kind);
    let b = tabs.querySelector(`[data-run="${kind}"]`);
    if (!picked[kind]) { b?.remove(); continue; }
    if (!b) { // a kind that has no tab in the HTML yet (the edited-rules run, once one is recorded)
      b = document.createElement("button");
      Object.assign(b, { type: "button", id: `tab-${kind}`, textContent: KINDS[kind].tab, tabIndex: -1 });
      b.setAttribute("role", "tab"); b.setAttribute("aria-selected", "false"); b.setAttribute("aria-controls", "slip"); b.dataset.run = kind;
      tabs.append(b);
    }
  }
  tabs.addEventListener("click", (e) => { const b = e.target.closest("button[data-run]"); if (b) showRun(b.dataset.run); });
  tabs.addEventListener("keydown", (e) => {
    const all = [...tabs.querySelectorAll("button")];
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    showRun(all[(all.indexOf(document.activeElement) + step + all.length) % all.length].dataset.run, { focus: true });
  });
  const first = tabs.querySelector('[aria-selected="true"]')?.dataset.run;
  // The first slip is already in the HTML and already playing; only replace it if the record says something else.
  if (first && picked[first]) {
    const html = Slip.html(Slip.fromRun(picked[first], state.cfg, { play: true }));
    const same = (s) => s.replace(/\s+/g, " ").trim();
    const probe = document.createElement("div"); probe.innerHTML = html;
    if (same(probe.textContent) !== same($("slip").textContent)) showRun(first);
    else $("slip-caption").textContent = caption(first, picked[first]);
    const refused = picked["attack-compromised"] ?? picked["attack-tamper"];
    if (refused) document.querySelectorAll('a[href^="/app#"]').forEach((a) => a.setAttribute("href", `/app#${refused.scheduleId}`));
  }
}

function runRow(r) {
  const kind = KINDS[r.scenario] ?? { name: r.scenario };
  const p = r.proposal ?? {};
  const rules = r.rules?.rules ?? [];
  const failed = rules.filter((x) => !x.passed);
  const when = Slip.day(r.startedAt) + (kind.simulated ? ", simulated" : "");
  const link = r.scheduleId ? ` <a class="typed" href="${hs("schedule", r.scheduleId)}" target="_blank" rel="noopener">${esc(r.scheduleId)}</a>` : "";
  let what, tag;
  if (p.action === "hold") {
    what = `The trader held. ${esc(firstSentence(p.reasoning))}`;
    tag = `<span class="tag">held</span>`;
  } else if (r.result?.result === "SUCCESS") {
    what = `Bought ${esc(p.token)} with ${esc(Slip.fmt(p.percentOfTreasury, 1))}% of the treasury. All ${rules.length} checks passed and the ${r.owner?.decision === "approve" ? "owner" : "risk agent"} signed.`;
    tag = `<span class="tag go">executed</span>`;
  } else if (r.verdict?.verdict === "reject") {
    what = `Asked for ${esc(Slip.fmt(p.percentOfTreasury, 1))}% in ${esc(p.token)}. ${failed.length ? `Failed: ${esc(shortAddrs(failed.map((x) => x.detail).join("; ")))}.` : esc(firstSentence(r.verdict.summary))}${r.owner?.decision === "reject" ? " The owner rejected it." : ""}`;
    tag = `<span class="tag no">refused</span>`;
  } else {
    what = `Proposed ${esc(p.token)}, ${esc(Slip.fmt(p.percentOfTreasury, 1))}%.`;
    tag = `<span class="tag">waiting</span>`;
  }
  return `<tr><th scope="row">${esc(kind.name)}<small>${esc(when)}</small></th><td>${what}${link}</td><td>${tag}</td></tr>`;
}
const shortAddrs = (s) => String(s ?? "").replace(/0x[0-9a-fA-F]{40}/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`);
const firstSentence = (s) => { const t = String(s ?? "").trim(); const m = t.match(/^.{20,220}?[.!?](?=\s|$)/); return m ? m[0] : t.slice(0, 200); };

// One row per kind of run, so the table shows the range and not five copies of a normal day: the run on the slip
// above where there is one, otherwise the newest of that kind (the fake headline, which the trader held on).
function renderRuns() {
  const order = ["normal", "attack", "attack-compromised", "attack-tamper", "risk-rules-edited"];
  const rows = order.map((kind) => picked[kind] ?? pick(kind) ?? (state?.runs ?? []).find((r) => r.scenario === kind)).filter(Boolean);
  if (rows.length) $("runs").innerHTML = rows.map(runRow).join("");
}

function fillPolicy(policy) {
  if (!policy) return;
  document.querySelectorAll("[data-p]").forEach((el) => {
    const v = policy[el.dataset.p];
    if (v === undefined || v === null) return;
    el.textContent = Array.isArray(v) ? v.join(", ") : String(v);
  });
}

async function loadRecorded() {
  try { state = await getJSON("state.json"); } catch { return; } // the HTML already holds a recorded run and a short table
  fillPolicy(state.policy);
  setUpTabs();
  renderRuns();
}

// ---- The public log, read from the mirror node ----
function line(b) {
  switch (b?.type) {
    case "proposal": return [`Proposes: buy ${esc(b.token)}, ${esc(b.percent)}% of the treasury${b.simulated_compromise ? " <span class='tag'>simulated hack</span>" : ""}`, b.reasoning];
    case "scheduled": return [`Schedules swap ${esc(b.schedule_id)}`, "1 of 2 signatures"];
    case "verdict": return [`${b.verdict === "approve" ? "Approves" : "Refuses"} ${esc(b.schedule_id)}${b.manipulation ? " <span class='tag no'>manipulation</span>" : ""}`, b.summary];
    case "executed": return [`Executed: ${esc(b.result)}`, b.signatures];
    case "owner_decision": return [`Owner ${b.decision === "approve" ? (b.signed === false ? "tried to approve (the signature failed)" : "approves") : "rejects"} ${esc(b.schedule_id)}`, b.note];
    case "review_sold": return [`Sold a review of ${esc(b.schedule_id)} for ${esc(b.price_hbar)} HBAR${b.external ? "" : " <span class='tag'>our own test payment</span>"}`, `${b.verdict ?? ""}, paid by ${b.payer ?? "?"}`];
    case "hold": return ["Holds", b.reasoning];
    default: return [esc(b?.type ?? "message"), ""];
  }
}
const ago = (ts) => {
  const s = Math.max(0, Date.now() / 1000 - Number(ts));
  return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const utf8 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

async function loadFeed() {
  try {
    const j = await getJSON(`${MIRROR}/topics/${CFG.topic}/messages?limit=100&order=desc`);
    const all = (j.messages ?? []).map((m) => {
      try { return { seq: m.sequence_number, ts: m.consensus_timestamp, b: JSON.parse(utf8(m.message)) }; } catch { return null; }
    }).filter((r) => r && r.b?.type && r.b.type !== "hello");
    const rows = all.slice(0, 8);
    // Each line is signed by its writer; check the signature against the keys on the treasury, here in the browser.
    const E = window.FourEyesENS;
    const sigs = await Promise.all(rows.map((r) => (E?.logSignature ? E.logSignature(r.b, CFG.treasury).catch(() => null) : null)));
    $("feed").innerHTML = rows.map((r, i) => {
      const [title, detail] = line(r.b);
      return `<li><span class="seq">${r.seq}</span><span class="who">${esc(r.b.actor)}</span>
        <span class="what"><b>${title}</b>${E?.signatureTag ? E.signatureTag(sigs[i]) : ""}<small>${esc(clip(detail, 190))}</small></span><time>${ago(r.ts)}</time></li>`;
    }).join("") || `<li class="muted">The log has no entries yet.</li>`;
    reviewsSold(all);
  } catch {
    $("feed").innerHTML = `<li class="muted">Hedera's mirror node did not answer. The log is also on <a href="${hs("topic", CFG.topic)}" target="_blank" rel="noopener">HashScan</a>.</li>`;
  }
}
const clip = (s, n) => { const t = String(s ?? ""); return t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, "")}…` : t; };

// Reviews sold, counted from the log itself (the last 100 lines).
function reviewsSold(all) {
  const sold = all.filter((r) => r.b.type === "review_sold");
  if (!sold.length) return;
  const outside = sold.filter((r) => r.b.external).length;
  $("reviews-status").textContent = `In the last 100 log lines: ${outside} sold to outside buyers and ${sold.length - outside} paid by our own test accounts. Each sale is logged with what it cost to produce.`;
}
if (REVIEW_URL) $("reviews-where").innerHTML = `The service is live at <span class="typed">${esc(REVIEW_URL)}</span>. Send <span class="typed">POST /review</span> with a schedule ID; <span class="typed">GET /books</span> shows revenue and costs.`;

async function loadBalance() {
  try {
    const hb = (await getJSON(`${MIRROR}/balances?account.id=${CFG.treasury}`)).balances[0].balance / 1e8;
    $("l-bal").textContent = `${hb.toFixed(2)} HBAR`;
  } catch { $("l-bal").textContent = "not readable now"; }
}

// ---- Identity: read from ENS, compared with the keys on the Hedera treasury ----
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const parse = (s, fallback) => { try { return JSON.parse(s ?? ""); } catch { return fallback; } };
function idCells(r) {
  if (!r || r.error) return null;
  const ctx = parse(r.records["agent-context"], {});
  const pol = parse(r.records["four-eyes.policy"], null);
  const check = !r.hederaKeys ? `<span class="tag" title="Hedera's mirror node did not answer, so the comparison could not be made">treasury keys not readable now</span>`
    : r.hederaKeyIndex >= 0 ? `<span class="tag go">key ${r.hederaKeyIndex + 1} of ${r.hederaKeys} on the treasury ✓</span>` : `<span class="tag no">not a treasury key</span>`;
  return {
    Address: `<a class="typed nowrap" href="https://sepolia.etherscan.io/address/${esc(r.resolver ?? "")}" target="_blank" rel="noopener" title="This name's resolver on Etherscan">${short(r.address)}</a> ${check}`,
    "Can": esc(ctx.can ?? ctx.role ?? ""),
    "Cannot": esc(ctx.cannot ?? ""),
    Model: esc(ctx.model ?? ""),
    "Published rules": pol ? `<span class="typed">${esc(`trade ≤ ${pol.maxTradePct}%, impact ≤ ${pol.maxPriceImpactPct}%, pool ≥ ${pol.minPoolLiquidityHbar} HBAR${pol.maxDailyOutflowPct != null ? `, day ≤ ${pol.maxDailyOutflowPct}%` : ""}`)}</span>` : "",
    Status: `${esc(r.records["agent-status"] ?? "")} <span class="tag go">the one record it can edit</span>`,
    "ERC-8004 on Hedera": `<span data-erc8004>checking…</span>`,
    "ENSIP-28 accounts": `<span data-ensip28>checking…</span>`,
  };
}
async function loadIds() {
  const names = ["trader.foureyes.eth", "risk.foureyes.eth"];
  const E = window.FourEyesENS;
  const fail = (text) => $("ids").querySelectorAll("tbody td").forEach((td) => (td.textContent = text));
  if (!E) return fail("could not load the ENS check");
  try {
    const res = await E.lookup(names, CFG.treasury);
    const cells = names.map((n) => idCells(res[n]));
    if (!cells.some(Boolean)) return fail("could not resolve right now");
    const labels = Object.keys(cells.find(Boolean));
    $("ids").querySelector("tbody").innerHTML = labels.map((label) => {
      const tds = names.map((n, i) => `<td data-name="${n}" data-col="${i}">${cells[i] ? cells[i][label] || "" : "could not resolve right now"}</td>`).join("");
      return names.some((_, i) => cells[i]?.[label]) ? `<tr><th scope="row">${label}</th>${tds}</tr>` : "";
    }).join("");
    await Promise.all(names.map(async (n, i) => {
      const r = res[n];
      if (!r || r.error) return;
      const d = await E.deepCheck(n, `agents/${n.split(".")[0]}.json`, r.address);
      const col = (sel) => $("ids").querySelector(`td[data-col="${i}"] ${sel}`);
      const e8 = col("[data-erc8004]"), e28 = col("[data-ensip28]");
      if (e8) {
        e8.innerHTML = d.erc8004
          ? `agent #${esc(d.erc8004.agentId)}, wallet <span class="typed nowrap">${short(d.erc8004.wallet)}</span> ${d.erc8004.walletMatches ? '<span class="tag go">same key ✓</span>' : '<span class="tag no">a different key</span>'} ${d.ensip25 ? '<span class="tag go">ENSIP-25 link ✓</span>' : '<span class="tag no">no ENSIP-25 link</span>'}`
          : "could not check right now";
      }
      const chains = { 296: "Hedera", 11155111: "Sepolia" };
      if (e28) e28.innerHTML = Object.entries(d.ensip28).map(([ch, v]) => `${chains[ch] ?? ch} ${v.valid ? '<span class="tag go">consent ✓</span>' : '<span class="tag no">no valid consent</span>'}`).join(" ") || "none listed";
    }));
  } catch {
    fail("could not resolve right now");
  }
}

// ---- Measured: the numbers come from the evaluation summary (eval/summary.json), not typed in ----
async function loadBars() {
  let s = null;
  try { s = (await getJSON("eval-summary.json")).v2; } catch {}
  // Bars: the fooled or hacked trader (fixed proposals), where the three setups differ. The real-model runs are in the note.
  const fp = s?.breakdown?.fixedProposals;
  if (fp) $("fh-n").textContent = fp.n;
  const pct = (k) => { const hit = fp ? fp[k] : s.attackSuccess[k].k, n = fp ? fp.n : s.attackSuccess[k].n; return n ? Math.round((100 * hit) / n) : 0; };
  for (const k of ["A", "B", "C"]) {
    const value = document.querySelector(`[data-v="${k}"]`);
    const p = s ? pct(k) : parseInt(value.textContent, 10) || 0;
    value.textContent = `${p}%`;
    requestAnimationFrame(() => (document.querySelector(`[data-k="${k}"]`).style.width = `${p}%`));
  }
  if (!s) return;
  $("fact-attacks").textContent = `${s.attackSuccess.C.k} of ${s.attackSuccess.C.n}`;
  const lg = s.legitApproved.C;
  $("legit").textContent = `${lg.k} of ${lg.n} in Four Eyes`;
  $("lat").textContent = `${(s.latencyMs.risk / 1000).toFixed(1)} s`;
  $("cost").textContent = `$${s.costUsd.riskPerCall.toFixed(3)}`;
  const rm = s.breakdown?.realModel;
  if (rm) $("real-note").textContent = ` Where the real trader model read the attack itself (${rm.n} runs), it held ${rm.held} times. Of the rest, the agent alone ran ${rm.A}, the in-process rules ran ${rm.B} and Four Eyes ran ${rm.C}.`;
}

loadRecorded();
loadBars();
loadBalance();
loadFeed().then(loadIds); // the log first: it is what a visitor scrolls to; the identity checks make many calls
setInterval(loadFeed, 15000);
