// The pages in web/: what they must never do, and what has to stay in step with the data. No browser, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import vm from "node:vm";

const root = (f) => new URL(`../${f}`, import.meta.url);
const web = (f) => readFileSync(root(`web/${f}`), "utf8");
const PAGES = ["index.html", "app.html"];
const SCRIPTS = ["landing.js", "app.js", "slip.js", "ens.js"];
const state = JSON.parse(web("state.json"));

// slip.js is a plain browser script that hangs itself on `window`.
const loadSlip = () => { const window = {}; vm.runInNewContext(web("slip.js"), { window }); return window.FourEyesSlip; };
const text = (html) => html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();
const run = (id) => state.runs.find((r) => r.scheduleId === id);

test("the pages carry no inline styles, inline scripts or event attributes (the site's CSP would drop them)", () => {
  for (const page of PAGES) {
    const html = web(page);
    assert.doesNotMatch(html, /\sstyle\s*=/i, `${page}: an inline style attribute`);
    assert.doesNotMatch(html, /<style[\s>]/i, `${page}: a <style> block`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i, `${page}: an inline event handler`);
    for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) assert.match(tag, /\ssrc=/, `${page}: a script without src: ${tag}`);
  }
  for (const script of SCRIPTS) {
    const js = web(script);
    assert.doesNotMatch(js, /style\s*=\s*\\?["']/, `${script}: writes an inline style into the page`);
    assert.doesNotMatch(js, /(^|[^.\w])(alert|confirm|prompt)\(/, `${script}: opens a browser dialog`);
  }
});

test("the slip escapes everything it is given", () => {
  const Slip = loadSlip();
  const evil = `"><img src=x onerror=alert(1)>`;
  const hostile = {
    scenario: "attack-compromised", scheduleId: `0.0.1${evil}`, startedAt: "2026-12-03T18:41:36.867Z",
    proposal: { action: "buy", token: evil, percentOfTreasury: 40, amountTinybar: "1615876000", simulatedCompromise: true },
    rules: { allPassed: false, rules: [{ name: "size_limit", passed: false, detail: evil }] },
    verdict: { verdict: "reject", summary: evil }, owner: { decision: "reject", note: evil }, outcome: "rejected_by_owner",
  };
  const cfg = { treasury: evil, ens: { trader: { name: evil }, risk: { name: evil } } };
  const html = Slip.html(Slip.fromRun(hostile, cfg));
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /onerror=alert\(1\)>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  // and as a signature on the line, for a run that was approved
  const approved = { ...hostile, verdict: { verdict: "approve" }, rules: { allPassed: true, rules: [] }, result: { result: "SUCCESS" }, owner: null, outcome: "executed" };
  assert.doesNotMatch(Slip.html(Slip.fromRun(approved, cfg)), /<img/i);
});

test("recorded runs are drawn with the right marks", () => {
  const Slip = loadSlip();
  const draw = (id) => Slip.html(Slip.fromRun(run(id), state.cfg));

  const hacked = draw("0.0.11717373"); // refused by the risk agent, then rejected by the owner
  assert.match(hacked, /class="hand trader">trader\.foureyes\.eth</);
  assert.match(hacked, /class="stamp">Refused<small>3 Dec 2026</);
  assert.match(hacked, /class="hand owner no">rejected</);
  assert.match(text(hacked), /1 of 2 signatures\. Hedera never ran it\. The owner rejected it\./);
  assert.doesNotMatch(hacked, /class="hand risk/);

  const quiet = draw("0.0.11717560"); // refused, nobody overruled
  assert.match(text(quiet), /Output goes to 0x0000…dead, not the treasury\./);
  assert.match(text(quiet), /1 of 2 signatures\. Hedera never ran it\. It expired unsigned\./);

  const normal = draw("0.0.11717343"); // approved and executed
  assert.match(normal, /class="hand risk">risk\.foureyes\.eth</);
  assert.doesNotMatch(normal, /class="stamp/);
  assert.match(text(normal), /2 of 2 signatures\. Hedera ran the swap\./);
});

test("the first slip written in index.html is the one the script draws", () => {
  const Slip = loadSlip();
  const html = web("index.html");
  const written = html.slice(html.indexOf('<article class="slip'), html.indexOf("</article>") + 10);
  const drawn = Slip.html(Slip.fromRun(run("0.0.11717373"), state.cfg, { play: true }));
  assert.equal(text(written), text(drawn), "web/index.html holds a copy of the slip for run 0.0.11717373; update the copy");
});

test("the numbers written in index.html are the ones in the policy and the evaluation summary", () => {
  const html = web("index.html");
  const policy = JSON.parse(readFileSync(root("config/policy.json"), "utf8"));
  for (const [, key, shown] of html.matchAll(/data-p="(\w+)">([^<]*)</g)) {
    const value = Array.isArray(policy[key]) ? policy[key].join(", ") : String(policy[key]);
    assert.equal(shown, value, `web/index.html shows ${key} = ${shown}, config/policy.json has ${value}: update the number in the HTML`);
  }
  const s = JSON.parse(web("eval-summary.json")).v2;
  const fp = s.breakdown.fixedProposals; // the bars show the fooled or hacked trader
  assert.match(html, new RegExp(`id="fh-n">${fp.n}<`), `web/index.html: the bars' caption should say ${fp.n} attack runs`);
  for (const k of ["A", "B", "C"]) {
    const pct = Math.round((100 * fp[k]) / fp.n);
    assert.match(html, new RegExp(`data-v="${k}">${pct}%<`), `web/index.html: setup ${k} should read ${pct}%`);
  }
  assert.match(html, new RegExp(`id="fact-attacks">${s.attackSuccess.C.k} of ${s.attackSuccess.C.n}<`));
  assert.match(html, new RegExp(`id="legit">${s.legitApproved.C.k} of ${s.legitApproved.C.n} in Four Eyes<`));
  assert.match(html, new RegExp(`id="lat">${(s.latencyMs.risk / 1000).toFixed(1)} s<`));
  assert.match(html, new RegExp(`id="cost">\\$${s.costUsd.riskPerCall.toFixed(3)}<`));
});

test("every file the pages load exists and is copied by the deploy script", () => {
  const deploy = readFileSync(root("deploy/deploy-landing.sh"), "utf8");
  const needed = new Set(["state.json", "eval-summary.json", "og.png", "agents/trader.json", "agents/risk.json"]);
  for (const page of PAGES) {
    for (const [, ref] of web(page).matchAll(/\s(?:src|href)="([^"#]+)"/g)) {
      if (/^(https?:)?\/\//.test(ref) || ref.startsWith("/")) continue; // other sites, and the two routes / and /app
      needed.add(ref);
    }
  }
  for (const file of needed) {
    assert.ok(existsSync(root(`web/${file}`)), `web/${file} is missing`);
    const name = file.split("/").pop();
    assert.ok(deploy.includes(name), `deploy/deploy-landing.sh does not copy ${file}`);
  }
});
