// The scheduled swap, drawn as what it would be in a bank: a payment order with a signature line for each key.
// Used by the overview (recorded runs) and the live view. Every value passed in is escaped here.
window.FourEyesSlip = (() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const hs = (kind, id) => `https://hashscan.io/testnet/${kind}/${encodeURIComponent(id)}`;
  const fmt = (n, d = 2) => Number(n).toLocaleString("en-US", { maximumFractionDigits: d });
  // The date on the stamp, in UTC like HashScan's timestamps, so every visitor sees the same day.
  const day = (iso) => { const d = new Date(iso ?? NaN); return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }); };

  const shortAddrs = (s) => String(s ?? "").replace(/0x[0-9a-fA-F]{40}/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`);
  // "pool holds 60 HBAR (minimum 500)" -> "Pool holds 60 HBAR (minimum 500)." A first word that is a name (maxTradePct) is left alone.
  const sentence = (s) => { const t = String(s ?? "").trim(); return t ? (/^[a-z]+(\s|$)/.test(t) ? t[0].toUpperCase() + t.slice(1) : t) + (/[.!?]$/.test(t) ? "" : ".") : ""; };

  // One signature line. `mark` is what is on the line: "signed", "refused", "rejected", "checking" or "" (blank).
  // `under` is trusted HTML written by the caller from escaped parts; `hand` is the name written in pen.
  function line(key, role, who, { mark = "", hand = "", date = "", under = "", fresh = false } = {}) {
    const f = fresh ? " fresh" : "";
    const on = mark === "signed" ? `<span class="hand ${who}${f}">${esc(hand)}</span>`
      : mark === "refused" ? `<span class="stamp${f}">Refused${date ? `<small>${esc(date)}</small>` : ""}</span>`
      : mark === "rejected" ? `<span class="hand ${who} no${f}">${esc(hand || "rejected")}</span>`
      : mark === "checking" ? `<span class="pencil">checking…</span>` : "";
    return `<li class="sig ${esc(mark)}"><span class="sig-key"><b>${esc(key)}</b>${esc(role)}</span><span class="sig-line">${on}</span><span class="sig-under">${under}</span></li>`;
  }

  // d: { scheduleId, treasury, token, amountHbar, percent, flag, date, play,
  //      trader, risk, owner: { mark, hand, under, fresh }, foot: { cls, count, text }, links: [[label, url]] }
  function html(d) {
    const has = Boolean(d.scheduleId);
    const amount = d.amountHbar != null ? `${fmt(d.amountHbar, 2)} HBAR${d.percent != null ? `, ${fmt(d.percent, 1)}% of treasury` : ""}` : d.percent != null ? `${fmt(d.percent, 1)}% of treasury` : "";
    const fields = [
      ["Pay from", d.treasury ? `Treasury ${esc(d.treasury)}` : ""],
      ["Buy", d.token ? `${esc(d.token)} on SaucerSwap` : ""],
      ["Amount", esc(amount)],
    ];
    return `<article class="slip${d.play ? " play" : ""}${has ? "" : " empty"}">
      <header class="slip-head">
        <span class="slip-title">Scheduled swap</span>
        ${has ? `<a class="slip-no" href="${hs("schedule", d.scheduleId)}" target="_blank" rel="noopener" title="Open this schedule on HashScan"><small>No.</small>${esc(d.scheduleId)}</a>` : `<span class="slip-no"><small>No.</small>&nbsp;</span>`}
        <span class="slip-sub">Hedera testnet. Runs when 2 of 3 keys have signed.</span>
      </header>
      <dl class="slip-fields">
        ${fields.map(([k, v]) => `<div><dt>${k}</dt><dd>${v || (d.blank ?? "&nbsp;")}</dd></div>`).join("")}
      </dl>
      ${d.flag ? `<p class="slip-note"><span class="slip-flag">${esc(d.flag)}</span></p>` : ""}
      <ol class="slip-sigs">
        ${line("Key 1", "Trader agent", "trader", d.trader)}
        ${line("Key 2", "Risk agent", "risk", { date: d.date, ...d.risk })}
        ${line("Key 3", "Owner", "owner", d.owner)}
      </ol>
      <footer class="slip-foot ${esc(d.foot?.cls ?? "")}"><b>${esc(d.foot?.count ?? "")}</b> ${esc(d.foot?.text ?? "")}
        ${d.links?.length ? `<div class="slip-links">${d.links.map(([label, url]) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>`).join("")}</div>` : ""}
      </footer>
    </article>`;
  }

  // A recorded run (web/state.json) as slip data. Recorded runs are over, so a refusal nobody overruled has expired.
  function fromRun(run, cfg, { play = false } = {}) {
    const p = run.proposal ?? {};
    const rules = run.rules?.rules ?? [];
    const failed = rules.filter((r) => !r.passed);
    const byOwner = run.owner?.decision === "approve";
    const ran = run.result?.result === "SUCCESS";
    const refused = run.verdict?.verdict === "reject";
    const edited = run.riskProcess?.simulatedRulesEdit ?? run.rules?.process?.simulatedRulesEdit;
    const ens = cfg?.ens ?? {};
    const risk = ran && !byOwner ? { mark: "signed", hand: ens.risk?.name ?? "risk agent", under: `Signed. All ${rules.length} checks passed.` }
      : refused ? { mark: "refused", under: esc(shortAddrs(failed.length ? failed.map((r) => sentence(r.detail)).join(" ") : run.verdict?.summary ?? "")) }
      : { mark: "" };
    const owner = byOwner ? { mark: "signed", hand: "the owner", under: esc(run.owner.note ? `Overruled: ${run.owner.note}` : "Overruled the refusal.") }
      : run.owner?.decision === "reject" ? { mark: "rejected", hand: "rejected", under: esc(run.owner.note ? `The owner's note: ${run.owner.note}` : "The owner rejected it.") }
      : refused ? { mark: "", under: "Could have overruled. Did not." }
      : { mark: "", under: ran ? "Not needed." : "" };
    const foot = ran ? { cls: "go", count: byOwner ? "2 of 2 signatures: trader and owner." : "2 of 2 signatures.", text: "Hedera ran the swap." }
      : run.owner?.decision === "reject" ? { cls: "no", count: "1 of 2 signatures.", text: "Hedera never ran it. The owner rejected it." }
      : refused ? { cls: "no", count: "1 of 2 signatures.", text: "Hedera never ran it. It expired unsigned." }
      : { cls: "", count: "1 of 2 signatures.", text: "Waiting." };
    return {
      scheduleId: run.scheduleId, treasury: cfg?.treasury, token: p.token, percent: p.percentOfTreasury,
      amountHbar: p.amountTinybar ? Number(p.amountTinybar) / 1e8 : null,
      flag: p.simulatedCompromise ? "Simulated hack. The risk agent is not told."
        : edited ? "Simulated edit of the risk agent's rules. It is not told." : "",
      date: day(run.finishedAt ?? run.startedAt), play,
      trader: { mark: run.scheduleId ? "signed" : "", hand: ens.trader?.name ?? "trader agent", under: run.scheduleId ? "Proposed it and signed." : "" },
      risk, owner, foot,
    };
  }

  return { html, fromRun, esc, hs, fmt, day, shortAddrs, sentence };
})();
