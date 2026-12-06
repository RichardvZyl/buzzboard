import type { SignedEvent } from "./nostr.ts";

export const PIPELINE_STAGES = [
  "triage",
  "plan",
  "implement",
  "review",
  "qa",
  "integrate",
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const PIPELINE_STAGE_LABELS: Record<PipelineStage, string> = {
  triage: "Triage",
  plan: "Plan",
  implement: "Implement",
  review: "Review",
  qa: "QA",
  integrate: "Integrate",
};

export const ROUTING_TIERS = ["fast", "standard", "deep"] as const;
export type RoutingTier = (typeof ROUTING_TIERS)[number];

export const ROUTING_TIER_LABELS: Record<RoutingTier, string> = {
  fast: "Fast",
  standard: "Standard",
  deep: "Deep",
};

/**
 * A stage pin binds ONLY an agent identifier/pubkey and a routing tier/rung.
 * Concrete provider, model, and effort are NEVER pinned here — the A2A router
 * decision API resolves them dynamically at dispatch time.
 */
export interface StagePin {
  agent: string;
  tier: RoutingTier;
}

export type PipelinePins = Partial<Record<PipelineStage, StagePin>>;

export type ForkSyncState = "in-sync" | "ahead" | "behind" | "diverged" | "unknown";

export interface ForkStatus {
  upstreamUrl?: string;
  upstreamRef?: string;
  defaultRef?: string;
  forkRef?: string;
  ahead: number;
  behind: number;
  state: ForkSyncState;
  exceptionsNote?: string;
  leg1PrUrl?: string;
  leg2PrUrl?: string;
  checkedAt?: number;
}

export const KIND_LABEL = 1985;
export const PIPELINE_PINS_NAMESPACE = "buzz-board-pipeline-pins";
export const FORK_STATUS_NAMESPACE = "buzz-board-fork-status";

const tagValue = (ev: SignedEvent, name: string): string | undefined =>
  ev.tags.find((t) => t[0] === name && t.length >= 2)?.[1];

const isValidStage = (value: string): value is PipelineStage =>
  (PIPELINE_STAGES as readonly string[]).includes(value);

const isValidTier = (value: string): value is RoutingTier =>
  (ROUTING_TIERS as readonly string[]).includes(value);

/**
 * Strip any model/provider/effort keys so only `{ agent, tier }` can ever be stored or projected.
 */
export function sanitizePipelinePins(raw: unknown): PipelinePins {
  const out: PipelinePins = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  for (const stage of PIPELINE_STAGES) {
    const entry = record[stage];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const agent = typeof obj.agent === "string" ? obj.agent.trim() : "";
    const rawTier = typeof obj.tier === "string" ? obj.tier.trim().toLowerCase() : "standard";
    const tier: RoutingTier = isValidTier(rawTier) ? rawTier : "standard";
    if (agent) out[stage] = { agent, tier };
  }
  return out;
}

function normalizePrivileged(privileged: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const pk of privileged) out.add(pk.toLowerCase());
  return out;
}

function latestAuthorizedLaneEvent(
  events: SignedEvent[],
  laneAddress: string,
  namespace: string,
  privileged: Set<string>,
): SignedEvent | null {
  const allowed = normalizePrivileged(privileged);
  const ordered = events
    .filter((ev) =>
      ev.kind === KIND_LABEL &&
      allowed.has(ev.pubkey.toLowerCase()) &&
      ev.tags.some((t) => t[0] === "L" && t[1] === namespace) &&
      ev.tags.some((t) => t[0] === "a" && t[1] === laneAddress),
    )
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  return ordered.length ? ordered[ordered.length - 1] : null;
}

export function resolvePipelinePins(
  events: SignedEvent[],
  laneAddress: string,
  privileged: Set<string>,
): PipelinePins {
  const ev = latestAuthorizedLaneEvent(events, laneAddress, PIPELINE_PINS_NAMESPACE, privileged);
  if (!ev) return {};
  try {
    const parsed = JSON.parse(ev.content || "{}") as { pins?: unknown };
    return sanitizePipelinePins(parsed?.pins ?? parsed);
  } catch {
    return {};
  }
}

export function deriveForkSyncState(ahead: number, behind: number): ForkSyncState {
  if (!Number.isFinite(ahead) || !Number.isFinite(behind) || ahead < 0 || behind < 0) return "unknown";
  if (ahead === 0 && behind === 0) return "in-sync";
  if (ahead > 0 && behind === 0) return "ahead";
  if (ahead === 0 && behind > 0) return "behind";
  return "diverged";
}

export function resolveForkStatus(
  events: SignedEvent[],
  laneAddress: string,
  privileged: Set<string>,
): ForkStatus | null {
  const ev = latestAuthorizedLaneEvent(events, laneAddress, FORK_STATUS_NAMESPACE, privileged);
  if (!ev) return null;
  try {
    const raw = JSON.parse(ev.content || "{}") as Record<string, unknown>;
    const rawAhead = typeof raw.ahead === "number" ? raw.ahead : Number.NaN;
    const rawBehind = typeof raw.behind === "number" ? raw.behind : Number.NaN;
    const countsValid =
      Number.isFinite(rawAhead) && Number.isFinite(rawBehind) && rawAhead >= 0 && rawBehind >= 0;
    const ahead = countsValid ? Math.floor(rawAhead) : 0;
    const behind = countsValid ? Math.floor(rawBehind) : 0;
    // State is always derived from ahead/behind so a stale or forged raw.state
    // can never contradict the counts. Non-finite/negative counts => unknown.
    const state: ForkSyncState = countsValid
      ? deriveForkSyncState(ahead, behind)
      : "unknown";
    return {
      upstreamUrl: typeof raw.upstreamUrl === "string" ? raw.upstreamUrl : undefined,
      upstreamRef: typeof raw.upstreamRef === "string" ? raw.upstreamRef : undefined,
      defaultRef: typeof raw.defaultRef === "string" ? raw.defaultRef : undefined,
      forkRef: typeof raw.forkRef === "string" ? raw.forkRef : undefined,
      ahead,
      behind,
      state,
      exceptionsNote: typeof raw.exceptionsNote === "string" ? raw.exceptionsNote : undefined,
      leg1PrUrl: typeof raw.leg1PrUrl === "string" ? raw.leg1PrUrl : undefined,
      leg2PrUrl: typeof raw.leg2PrUrl === "string" ? raw.leg2PrUrl : undefined,
      checkedAt: typeof raw.checkedAt === "number" ? raw.checkedAt : ev.created_at,
    };
  } catch {
    return null;
  }
}

export function wouldCreateCycle(
  cardId: string,
  prerequisiteId: string,
  allCards: ReadonlyArray<{ id: string; dependencies?: string[] }>,
): boolean {
  if (cardId === prerequisiteId) return true;
  const byId = new Map(allCards.map((c) => [c.id, c.dependencies ?? []]));
  // Adding edge: cardId depends on prerequisiteId.
  // Cycle exists iff prerequisiteId already transitively depends on cardId.
  const visited = new Set<string>();
  const stack = [prerequisiteId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === cardId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const dep of byId.get(current) ?? []) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return false;
}

export { isValidStage, tagValue };
