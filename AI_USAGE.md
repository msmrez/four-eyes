# How AI tools were used

ETHGlobal asks teams to document AI use. This file is the index.

- **Coding assistant:** Claude Code (Claude Opus 5.5) helped write code, scripts and docs. A human reviewed and ran
  everything. Commits it helped with carry a `Co-Authored-By: Claude` trailer.
- **Specs:** the design we worked from is in [specs/](specs/). Specs are written before the code they describe.
- **Prompts:** the system prompts used by the product's own agents (trader, risk) are in [prompts/](prompts/), and
  each change to them is a commit.
- **Product agents at runtime:** the trader agent runs on Claude Sonnet 5.5, the risk agent on Claude Opus 5.5.
