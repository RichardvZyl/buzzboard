# AGENTS.md — BuzzBoard (Public Upstream)

## Public vs Private Repository Split (Standing Rule)

| Repository | Role | Content & PII Rule | Deployment |
|---|---|---|---|
| **`RichardvZyl/buzzboard`** (Public — this repo) | Upstream open-source repo | **Examples only.** Must never contain private PII, real bot keys/npubs, personal hostnames/paths, or real subscription/provider inferences. | **Never deployed.** |
| **`RichardvZyl/buzzboard-private`** (Private) | Downstream private fork (**always ahead** of public `main`) | Holds real private bot roster, desktop-agent provisioning manifests, and local environment config. | **Only repo deployed** to `C:\self-hosted\buzzboard\<sha>\` (`current` junction). |

## Git & Build Rules (Standard 19)
- Always cut sibling worktrees from fetched `origin/main` (`<repo>/<worktree>`); never commit directly in `root/`.
- Verify `spa/` with `npm test` and `npm run build` (`tsc -b && vite build`) before merging.
