# ADR 0001: Per-Repo Pipeline Pinning, Sequential Fork Sync, and Visual Card Dependencies

**Status:** Accepted
**Date:** 2026-12-06
**Owners:** Richard van Zyl
**Related Standards:** Engineering Standard 19 (`standards/19-git-strategy-and-agent-guardrails.md`)

---

## Context

To close the visual orchestration gap with single-user local IDE boards (e.g. Cline Kanban) without compromising multi-user authority, auditability, or Standard 19 Git safety, BuzzBoard needs:

1. **Per-repo pipeline agent pinning** across workflow stages without hardcoding model/provider choices.
2. **Fork divergence visibility (`ahead` / `behind`) and one-click sync** that respects intentional fork exceptions and Standard 19's trunk/worktree rules.
3. **Visual card-to-card dependency linking** (SVG connector overlay + `Cmd/Ctrl+click` linking) directly on the board.

Cline Kanban achieves similar UX via ephemeral worktrees with symlinked `node_modules` and direct auto-commits onto the base ref. Both practices violate Standard 19 (`<repo>/<worktree>` sibling isolation, integrator-gated trunk merges, no direct commits/pushes to trunk, no force-pushes).

---

## Decisions

### 1. Sequential Two-Leg Fork Sync (Standard 19 Compliant)

When a repository lane has an upstream fork relationship (and optional intentional fork exceptions), BuzzBoard surfaces its divergence state (`in-sync`, `ahead`, `behind`, `diverged`, `unknown`) with exact `↑ ahead` / `↓ behind` counts and a **Sync** action (`lane.syncFork`).

A fork sync **must** execute in **two sequential, separate legs** in order:

1. **Leg 1 — Local / Canonical Default (`upstream/<default>` → `origin/<default>`):**
   - Executed in an isolated sibling worktree (`<repo>/sync-fork-<ts>`), never in `root/` and never via direct commits to trunk.
   - All changes for Leg 1 land on **one single self-contained PR** against `origin/<default>`.
2. **Leg 2 — Downstream Fork / `fully-merged` (`origin/<default>` → downstream fork / `fully-merged`):**
   - Runs **only after Leg 1 lands** (or against the updated `origin/<default>`), in its own isolated sibling worktree.
   - All changes for Leg 2 land on **one single self-contained PR** against the downstream branch/fork.

**Why:**
- Preserves `origin/<default>` as canonical trunk and `root/` as a read-only mirror (Standard 19).
- Prevents half-merged or force-pushed state when fork exceptions exist: if a conflict or fork-exception collision occurs, the PR escalates to the lane's pinned `integrate` / `review` agent rather than silently overwriting exceptions.
- `strategy: "auto"` is permitted only under the invariant that each leg produces **one single self-contained PR** rather than direct trunk writes or fragmented commits.
- **Explicitly rejected:** symlinked `node_modules` ephemeral worktrees and direct auto-commit to base ref (Standard 19 violation).

### 2. Agent + Tier/Rung Pinning Only (Zero Model Pinning)

Each repository lane supports pinning across a fixed 6-stage pipeline:

`triage` · `plan` · `implement` · `review` · `qa` · `integrate`

- A stage pin stores **only `{ agent, tier }`** (where `tier` is a routing rung such as `fast`, `standard`, or `deep`) or remains **unpinned** (default front-door auto-routing).
- **Concrete providers, model IDs, and effort levels are never pinned on the board.** At dispatch time, the A2A **router / decision API** resolves `{ agent, tier }` to `{ provider, model, effort }` based on live availability, quota, and policy.
- Pins are projected as authorized `kind 1985` label events under namespace `buzz-board-pipeline-pins` via managed command `lane.setPipelinePins`, so lane maintainers can update pins without re-signing the lane owner's `kind 30617` announcement.

### 3. Visual Card Dependency Linking

The SPA renders an SVG Bezier dependency overlay inside each lane and supports interactive card-to-card linking (`Cmd/Ctrl+click` or toolbar Link mode), backed by the existing managed `ticket.dependencies` (`buzz-board-dependencies`) command with client-side cycle rejection and server-side authority checks.

---

## Consequences

- **Positive:** Maintainers get Cline-Kanban-level visual clarity (dependency graph, fork divergence, stage pins) while preserving multi-user Nostr/NIP-98 auditability, Standard 19 Git safety, and centralized A2A model routing.
- **Negative / Follow-up:** Requires `agent-tools-mcp` to implement `lane.setPipelinePins` and `lane.syncFork` behind `POST /board/commands`; until deployed, the SPA's `--demo` mode exercises the full UI and command envelopes locally.
