# How AI tools were used

ETHGlobal asks teams to document AI use. Here is what we did.

## Building the project

- **Coding assistant:** Claude Code (Claude Opus 5.5) wrote most of the code, scripts and docs in this repo, working
  from the specs below, and ran the scripts against testnet in the developer's terminal. The developer chose the idea,
  directed the work, approved each step, funded the testnet accounts and made the owner decisions (for example, the
  owner rejection in HCS message #16 was made by the human, not by Claude). Commits Claude helped with carry a
  `Co-Authored-By: Claude` trailer.
- **Design choices during the build**, proposed by Claude Code and accepted by the developer, for example: two agents
  with keys plus the owner as the third key, rather than three agents; a 2-of-3 key instead of
  "trader AND (risk OR owner)", so a lost trader key doesn't lock the owner out; not weakening the trader's prompt to
  stage a failure when it caught the fake headline, and showing a hacked trader instead.
- **Specs:** [specs/architecture.md](specs/architecture.md) was written before the code it describes and updated with
  every test result (IDs included).
- **Research:** contract addresses and ABIs were checked against primary sources (SaucerSwap docs, ensdomains/
  contracts-v2 deployment files pinned to a commit, live read-only calls) before use.
- **Review:** on Dec 4 the developer asked Claude (Claude Fable 5.2, in the Claude app) to read the whole repo
  critically. It found the issues listed under "Second review pass" in the spec and wrote those fixes, the offline
  tests and the more careful wording of the evaluation. The developer decided what to fix. On Dec 5, at the
  developer's request, it also wrote the split into two programs, the daily cap, the ENS gate scenario and the paid
  review service, with their offline tests; the developer runs and checks them on testnet. The same day it
  redesigned the two pages in `web/` and rewrote their text (the look, the FAQ, the section for judges), and
  checked them in a headless browser against the recorded runs; the developer reviews them on the live site.

## The product's own agents

- **Trader agent:** Claude Sonnet 5.5, effort medium, structured output. Prompt: [prompts/trader.md](prompts/trader.md).
- **Risk agent:** Claude Opus 5.5, effort high, structured output, after fixed rules in code. Prompt:
  [prompts/risk.md](prompts/risk.md).
- Both prompts are versioned in git like code. News text and the trader's reasoning are passed to the risk agent as
  untrusted data, and the final verdict can never be "approve" if a fixed rule failed.
- No server-side model fallback on purpose: if a model declines, the trader holds and the risk agent rejects.
