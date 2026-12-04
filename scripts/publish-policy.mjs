// Publish config/policy.json to risk.foureyes.eth (text record four-eyes.policy). The risk agent refuses to sign
// whenever its local rules differ from this record, so every policy change must be published.
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import { readConfig } from "../src/lib/config.mjs";
import { provider, wallets, C, dns } from "../src/ens/ens.mjs";

const cfg = readConfig();
const policy = JSON.parse(readFileSync(new URL("../config/policy.json", import.meta.url), "utf8"));
const p = provider();
const W = wallets(p);
const r = new ethers.Contract(cfg.ens.risk.resolver, C.PermissionedResolverImpl.abi, W.deployer);
const rx = await (await r.setText(dns(cfg.ens.risk.name), "four-eyes.policy", JSON.stringify(policy))).wait();
console.log("published policy to", cfg.ens.risk.name, rx.hash);
const back = await (await p.getResolver(cfg.ens.risk.name)).getText("four-eyes.policy");
console.log("read back matches:", back === JSON.stringify(policy));
