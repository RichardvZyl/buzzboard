// Board domain logic. All shared state lives on the relay:
//   lane          = kind 30617 repo announcement; ["buzz-channel", uuid] binds
//                   its channel (existing web-client convention); ["web", url]
//                   optionally links GitHub
//   card          = kind 1621 git issue
//   column        = NIP-34 status events (strict actors: author/owner/assignee,
//                   plus the lane's sync agent and NIP-34 ["maintainers", ...];
//                   assignee lifecycle: open=In Progress, resolved=In Review,
//                   draft=blocked→In Review)
//   rank          = ["rank", <base36>] on the newest status event carrying one
//                   (any member may reorder)
//   assignee      = ["assignee", <pubkey|"">] on the newest status event
//                   carrying one (any member may assign)
//   thread link   = ["dispatch", <msgId>, <channelUuid>] on the newest status
//                   event carrying one

import * as K from "./kinds.ts";
import type { Column } from "./kinds.ts";
import { rankBetween } from "./rank.ts";
import type { Signer, SignedEvent } from "./nostr.ts";
import { Relay } from "./relay.ts";
import {
  columnToNotifyEvent,
  formatNotifyMessage,
  matchingRecipients,
  notifyTags,
  parseNotifySubscriptions,
  type NotifyChange,
  type NotifySubscription,
} from "./notify.ts";
import {
  KIND_LABEL,
  PROJECT_NAMESPACE,
  isArchiveLane,
  laneAddressBySlug,
  mergeLabels,
  privilegedPubkeys,
  resolveLaneProject,
  resolvePlacementSlug,
  sanitizeProjectName,
} from "./overlays.ts";
import {
  BRANCH_NAMESPACE,
  FORK_STATUS_NAMESPACE,
  LINKS_NAMESPACE,
  PIPELINE_PINS_NAMESPACE,
  resolveCardBranch,
  resolveCardLinks,
  resolveForkStatus,
  resolvePipelinePins,
  sanitizeBranchName,
  sanitizeCardLinks,
  sanitizePipelinePins,
  wouldCreateCycle,
  type CardLink,
  type ForkStatus,
  type PipelinePins,
} from "./pipeline.ts";

export * from "./pipeline.ts";
export { groupLanesByProject } from "./overlays.ts";
export type { LaneProjectGroup } from "./overlays.ts";

export interface Lane {
  address: string;
  owner: string;
  repoId: string;
  name: string;
  description: string;
  channelId: string | null;
  githubUrl: string | null;
  syncAgent: string | null;
  /** NIP-34 ["maintainers", <pubkey>, ...] on the announcement (all tags, all values) */
  maintainers: string[];
  /** raw announcement tags, so re-publishing keeps tags this client doesn't model */
  tags: string[][];
  /** archive / hidden-by-default board (slug archive, or buzz-archive / hidden tags) */
  hidden?: boolean;
  /** Project section grouping (buzz-board-project kind 1985 overlay or lane metadata) */
  project?: string | null;
  /** per-repo pipeline stage pins ({ agent, tier } only; never model/provider) */
  pipelinePins?: PipelinePins;
  /** fork divergence status projected from buzz-board-fork-status */
  forkStatus?: ForkStatus | null;
}

/** "https://github.com/owner/repo[...]" -> "owner/repo" */
export const githubSlug = (url: string): string | null =>
  url.match(/github\.com\/([^/\s]+\/[^/\s#?]+)/)?.[1]?.replace(/\.git$/, "") ?? null;

/** Owner all PR auto-links are scoped to. */
export const PR_LINK_OWNER = "RichardvZyl";

/** Schemes allowed to render as clickable links. */
const SAFE_LINK_SCHEMES = new Set(["http:", "https:", "buzz:"]);

const TRAILING_PUNCT = /[.,;:!?)\]]+$/;

/** True when the URL uses an allowlisted scheme (http, https, buzz). */
export function isSafeLinkedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return SAFE_LINK_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
}

export interface LinkedPart {
  text: string;
  url: string | null;
}

const LINK_PATTERN = /(https?:\/\/[^\s<>"')\]]+|buzz:[^\s<>"')\]]+)/g;

/** Split prose into plain/link parts. Only allowlisted schemes become links. */
export function splitLinkedText(input: string): LinkedPart[] {
  const parts: LinkedPart[] = [];
  if (!input) return parts;
  let last = 0;
  for (const match of input.matchAll(LINK_PATTERN)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const cleaned = raw.replace(TRAILING_PUNCT, "");
    if (!cleaned || !isSafeLinkedUrl(cleaned)) continue;
    if (index > last) parts.push({ text: input.slice(last, index), url: null });
    parts.push({ text: cleaned, url: cleaned });
    last = index + cleaned.length;
  }
  if (last < input.length) parts.push({ text: input.slice(last), url: null });
  return parts.filter((p) => p.text.length > 0);
}

/** First 8 hex chars of an id/pubkey for compact display. */
export const shortId = (id: string): string => id.slice(0, 8);

/** Label for an unresolved raw-hex pubkey. */
export const unknownPubkeyLabel = (pk: string): string => `Unknown (${pk.slice(0, 8)})`;

/** True for a 64-char lowercase hex id (ticket or pubkey). */
export const isHex64 = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);

/** URL token under a caret offset inside an input/textarea value. */
export function urlAtCaretPosition(value: string, caret: number): string | null {
  if (!value || caret < 0 || caret > value.length) return null;
  let start = caret;
  while (start > 0 && !/[\s<>"']/.test(value[start - 1])) start -= 1;
  let end = caret;
  while (end < value.length && !/[\s<>"']/.test(value[end])) end += 1;
  const token = value.slice(start, end).replace(TRAILING_PUNCT, "");
  if (!token || !isSafeLinkedUrl(token)) return null;
  if (caret < start || caret > start + token.length) return null;
  return token;
}

export type PrLinkResolution = { url: string; label: string } | { error: string };

const PR_NUMBER_PATTERN = /^\s*#?(\d{1,7})\s*$/;

/**
 * Resolve a Links-field entry. A bare PR number ("21" / "#21") becomes
 * https://github.com/RichardvZyl/<repo>/pull/<num>, strictly enforcing the
 * RichardvZyl owner. Anything else passes through as a plain URL.
 */
export function resolvePrLink(
  raw: string,
  lane: { githubUrl: string | null; repoId: string },
): PrLinkResolution {
  const trimmed = raw.trim();
  const pr = trimmed.match(PR_NUMBER_PATTERN);
  if (!pr) return { url: trimmed, label: "" };
  const num = parseInt(pr[1], 10);
  let repo = lane.repoId.trim();
  if (lane.githubUrl) {
    const slug = githubSlug(lane.githubUrl);
    if (!slug) return { error: "Lane GitHub URL is not a valid owner/repo — cannot resolve PR number." };
    const [owner, name] = slug.split("/");
    if (!owner || !name || owner.toLowerCase() !== PR_LINK_OWNER.toLowerCase()) {
      return { error: `PR numbers only work in ${PR_LINK_OWNER} repos — this lane links ${slug}.` };
    }
    repo = name;
  }
  if (!repo) return { error: "This lane has no repo to resolve a PR number against." };
  return {
    url: `https://github.com/${PR_LINK_OWNER}/${repo}/pull/${num}`,
    label: `PR #${num}`,
  };
}

export interface DependencyCandidate {
  id: string;
  title: string;
  laneName: string;
}

/** Filter dependency picker candidates by full/partial id or title (case-insensitive). */
export function searchDependencyCandidates(
  candidates: DependencyCandidate[],
  query: string,
): DependencyCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return candidates;
  return candidates.filter(
    (c) => c.id.toLowerCase().includes(q) || c.title.toLowerCase().includes(q),
  );
}


export interface Card {
  id: string;
  subject: string;
  body: string;
  labels: string[];
  author: string;
  createdAt: number;
  updatedAt: number;
  columnChangedAt?: number;
  leftBacklogAt?: number;
  dependencies?: string[];
  closedAfterDone?: boolean;
  unmetDependencies?: string[];
  unverifiedDependencies?: string[];
  column: Column;
  blocked: boolean;
  rank: string | null;
  assignee: string | null;
  assignmentId?: string;
  threadLink: string | null;
  githubIssueUrl: string | null;
  branch?: string | null;
  links?: CardLink[];
  reviewReport?: string;
  /** Per-card Notify agents subscriptions (from status `notify` tags). */
  notifications: NotifySubscription[];
}

export interface Agent {
  pubkey: string;
  name: string;
  channels: Set<string>;
}

export interface BoardData {
  lanes: Lane[];
  cards: Map<string, Card[]>; // lane address -> cards, sorted
  agents: Agent[];
  names: Map<string, string>;
}

// --- tag helpers ---

export const tagValue = (ev: SignedEvent, name: string): string | undefined =>
  ev.tags.find((t) => t[0] === name && t.length >= 2)?.[1];

const tagValues = (ev: SignedEvent, name: string): string[] =>
  ev.tags.filter((t) => t[0] === name && t.length >= 2).map((t) => t[1]);

const HEX64 = /^[0-9a-f]{64}$/;

/** Lane metadata tag carrying a project name fallback: ["project", <name>]. */
function laneMetadataProject(tags: string[][]): string {
  const raw = tags.find((t) => t[0] === "project" && t.length >= 2)?.[1];
  try {
    return sanitizeProjectName(raw ?? "");
  } catch {
    return "";
  }
}

/** Derive the lane project: latest authorized overlay wins, else lane metadata. */
export function deriveLaneProject(
  events: SignedEvent[],
  lane: Lane,
): string | null {
  const privileged = privilegedPubkeys([lane]);
  const overlay = events.length ? resolveLaneProject(events, lane.address, privileged) : "";
  if (overlay) return overlay;
  const meta = laneMetadataProject(lane.tags ?? []);
  return meta || null;
}

/** Every pubkey in every ["maintainers", ...] tag, lowercased, deduped. */
export const laneMaintainers = (ev: SignedEvent): string[] => [
  ...new Set(
    ev.tags
      .filter((t) => t[0] === "maintainers")
      .flatMap((t) => t.slice(1))
      .map((v) => v.toLowerCase())
      .filter((v) => HEX64.test(v)),
  ),
];

const latestPerCoord = (events: SignedEvent[]): SignedEvent[] => {
  const best = new Map<string, SignedEvent>();
  for (const ev of events) {
    const key = `${ev.pubkey.toLowerCase()}:${tagValue(ev, "d") ?? ""}`;
    const seen = best.get(key);
    if (!seen || ev.created_at > seen.created_at) best.set(key, ev);
  }
  return [...best.values()];
};

// --- derivation ---

const repoOwner = (address: string | undefined): string | null => {
  const parts = address?.split(":");
  return parts?.length === 3 && parts[0] === "30617" && parts[1].length === 64
    ? parts[1].toLowerCase()
    : null;
};

const columnFromLabels = (labels: string[]): Column | null => {
  const lower = labels.map((l) => l.toLowerCase());
  if (lower.includes("in-review") || lower.includes("review")) return "in_review";
  if (lower.includes("in-progress") || lower.includes("active")) return "in_progress";
  if (lower.includes("triage")) return "triage";
  return null;
};

// Status recency: created_at desc, but NIP-01 timestamps have one-second
// resolution and agents emit bursts ("claim, then immediately block/resolve"
// runs both CLI commands within a second). On a tie, `open` loses to any
// more final status — the non-open event is the intent of the burst.
const statusRecency = (a: SignedEvent, b: SignedEvent) =>
  b.created_at - a.created_at ||
  Number(a.kind === K.KIND_STATUS_OPEN) - Number(b.kind === K.KIND_STATUS_OPEN) ||
  (a.id < b.id ? -1 : 1);

function deriveColumn(issue: SignedEvent, statusEvent: SignedEvent | null, assignee: string | null) {
  let column: Column = "backlog";
  let blocked = false;
  if (statusEvent) {
    const byAssignee = assignee && statusEvent.pubkey.toLowerCase() === assignee.toLowerCase();
    const statusLabels = columnFromLabels(tagValues(statusEvent, "t"));
    if (byAssignee && statusEvent.kind === K.KIND_STATUS_OPEN && !statusLabels) {
      column = "in_progress";
    } else if (byAssignee && statusEvent.kind === K.KIND_STATUS_RESOLVED) {
      column = "in_review";
    } else if (statusEvent.kind === K.KIND_STATUS_DRAFT
        && (byAssignee || tagValue(statusEvent, "interrupted-assignment"))) {
      column = "in_review";
      blocked = true;
    } else if (statusEvent.kind === K.KIND_STATUS_RESOLVED) {
      column = "done";
    } else if (statusEvent.kind === K.KIND_STATUS_CLOSED) {
      column = "closed";
    } else if (statusEvent.kind === K.KIND_STATUS_DRAFT) {
      column = "triage";
    } else {
      // an explicit open status supersedes creation-time issue labels —
      // otherwise a card born with a `triage` label could never reach Backlog
      column = statusLabels ?? "backlog";
    }
  } else {
    column = columnFromLabels(tagValues(issue, "t")) ?? "backlog";
  }

  return { column, blocked };
}

function deriveCard(
  issue: SignedEvent, statuses: SignedEvent[], names: Set<string>,
  syncAgent: string | null, maintainers: string[] = [],
): Card {
  const referencing = statuses
    .filter((ev) => ev.tags.some((t) => t[0] === "e" && t[1] === issue.id))
    .sort(statusRecency);

  // loosely-derived fields: newest event carrying the tag, any member
  const assignment = referencing.find((ev) => ev.tags.some((t) => t[0] === "assignee"));
  const assignee = assignment ? tagValue(assignment, "assignee") || null : null;
  const rank = referencing.find((ev) => tagValue(ev, "rank"))
    ? tagValue(referencing.find((ev) => tagValue(ev, "rank"))!, "rank")!
    : null;
  const dispatchTag = referencing
    .find((ev) => ev.tags.some((t) => t[0] === "dispatch" && t.length >= 3))
    ?.tags.find((t) => t[0] === "dispatch");

  // column: strict actors only — the lane's declared sync agent counts,
  // because tagging it on the announcement is the owner delegating status
  // authority (GitHub-side closes must be able to move cards); NIP-34 lane
  // maintainers count for the same reason (the owner delegated to them)
  const actors = new Set([issue.pubkey.toLowerCase()]);
  const owner = repoOwner(tagValue(issue, "a"));
  if (owner) actors.add(owner);

  if (syncAgent) actors.add(syncAgent.toLowerCase());
  for (const m of maintainers) actors.add(m.toLowerCase());

  // GitHub cross-link: sync agent records it in status-event content
  const githubIssueUrl =
    referencing
      .map((ev) => ev.content.match(/https:\/\/github\.com\/\S+\/issues\/\d+/)?.[0])
      .find(Boolean) ?? null;
  const assignmentId = assignment ? tagValue(assignment, "assignment") : undefined;
  const actorStatuses = referencing.filter((event) => {
    const author = event.pubkey.toLowerCase();
    if (!actors.has(author) && author !== assignee?.toLowerCase()) return false;
    const interruption = tagValue(event, "interrupted-assignment");
    return !interruption || interruption === assignmentId;
  });
  const statusEvent = actorStatuses[0] ?? null;
  const { column, blocked } = deriveColumn(issue, statusEvent, assignee);
  let previousColumn = deriveColumn(issue, null, assignee).column;
  let columnChangedAt = issue.created_at;
  let leftBacklogAt: number | undefined;
  let closedAfterDone = false;
  for (const event of actorStatuses.slice().reverse()) {
    const nextColumn = deriveColumn(issue, event, assignee).column;
    if (nextColumn === previousColumn) continue;
    columnChangedAt = event.created_at;
    closedAfterDone = nextColumn === "closed" && previousColumn === "done";
    if (nextColumn === "backlog") leftBacklogAt = undefined;
    else if (previousColumn === "backlog") leftBacklogAt = event.created_at;
    previousColumn = nextColumn;
  }

  // Replay assignment changes only for the report history. An earlier
  // assignee could submit a report while they still owned the assignment.
  let reviewReport: string | undefined;
  if (column === "in_review") {
    let reviewer: string | null = null;
    let reviewAssignmentId: string | undefined;
    for (const event of referencing.slice().reverse()) {
      const assigned = tagValue(event, "assignee");
      if (assigned !== undefined) {
        reviewer = assigned.toLowerCase() || null;
        reviewAssignmentId = tagValue(event, "assignment");
      }
      const author = event.pubkey.toLowerCase();
      if (!actors.has(author) && author !== reviewer) continue;
      const interruption = tagValue(event, "interrupted-assignment");
      if (interruption && interruption !== reviewAssignmentId) continue;

      if (deriveColumn(issue, event, reviewer).column !== "in_review") {
        reviewReport = undefined;
      } else if (event.content.trim()) {
        reviewReport = event.content.trim();
      }
    }
  }

  names.add(issue.pubkey.toLowerCase());
  if (assignee) names.add(assignee.toLowerCase());

  return {
    id: issue.id,
    subject: tagValue(issue, "subject") ?? "(untitled)",
    body: issue.content,
    dependencies: tagValues(issue, "depends-on").filter((id) => /^[a-f0-9]{64}$/.test(id)),
    labels: tagValues(issue, "t"),
    author: issue.pubkey.toLowerCase(),
    createdAt: issue.created_at,
    updatedAt: Math.max(issue.created_at, referencing[0]?.created_at ?? 0),
    column,
    columnChangedAt,
    leftBacklogAt,
    closedAfterDone,
    blocked,
    rank,
    assignee,
    assignmentId: assignment ? tagValue(assignment, "assignment") : undefined,
    threadLink: dispatchTag ? `buzz://message?channel=${dispatchTag[2]}&id=${dispatchTag[1]}` : null,
    githubIssueUrl,
    reviewReport,
    notifications: parseNotifySubscriptions(referencing, issue.id),
  };
}

export async function fetchTicketComments(relay: Relay, issueId: string) {
  const events = await relay.query([{ kinds: [1111], "#E": [issueId], limit: 500 }]);
  return events.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

export async function postTicketComment(relay: Relay, signer: Signer, card: Card, body: string) {
  const content = body.trim();
  if (!content) throw new Error("Enter a comment before posting.");
  const kind = String(K.KIND_GIT_ISSUE);
  const event = signer.signEvent(1111, [
    ["E", card.id, "", card.author], ["K", kind], ["P", card.author],
    ["e", card.id, "", card.author], ["k", kind], ["p", card.author],
  ], content);
  if (relay.command) {
    await relay.command("ticket.comment", { ticketId: card.id, body: content });
    return null;
  }
  await relay.submit(event);
  return event;
}

export const cardOrder = (a: Card, b: Card) => {
  if (a.rank !== null && b.rank !== null) return a.rank < b.rank ? -1 : 1;
  if (a.rank !== null) return -1;
  if (b.rank !== null) return 1;
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
};

// --- fetching ---

// NIP-09 deletion requests (kind 5, ["a", <address>]) for repo announcements.
// Only a deletion authored by the address's own pubkey may tombstone it —
// otherwise anyone could hide someone else's lane by forging a kind 5.
async function fetchTombstonedAddresses(relay: Relay, addresses: string[]): Promise<Set<string>> {
  const deletions = await relay.query([{ kinds: [K.KIND_DELETION], "#a": addresses, limit: 500 }]);
  const tombstoned = new Set<string>();
  for (const ev of deletions) {
    for (const addr of tagValues(ev, "a")) {
      if (addr.startsWith(`30617:${ev.pubkey.toLowerCase()}:`)) tombstoned.add(addr);
    }
  }
  return tombstoned;
}

export async function fetchBoard(relay: Relay, myPubkey: string): Promise<BoardData> {
  const repoEvents = latestPerCoord(
    await relay.query([{ kinds: [K.KIND_REPO_ANNOUNCEMENT], limit: 200 }]),
  );
  const candidateAddresses = repoEvents.flatMap((ev) => {
    const d = tagValue(ev, "d");
    return d ? [`30617:${ev.pubkey.toLowerCase()}:${d}`] : [];
  });
  const tombstoned = candidateAddresses.length
    ? await fetchTombstonedAddresses(relay, candidateAddresses)
    : new Set<string>();

  const lanes: Lane[] = repoEvents
    .flatMap((ev) => {
      const d = tagValue(ev, "d");
      if (!d) return [];
      const address = `30617:${ev.pubkey.toLowerCase()}:${d}`;
      if (tombstoned.has(address)) return [];
      const lane: Lane = {
        address,
        owner: ev.pubkey.toLowerCase(),
        repoId: d,
        name: tagValue(ev, "name") ?? d,
        description: tagValue(ev, "description") ?? "",
        channelId: tagValue(ev, "buzz-channel") ?? null,
        githubUrl: tagValue(ev, "web") ?? null,
        syncAgent: tagValue(ev, "sync-agent") ?? null,
        maintainers: laneMaintainers(ev),
        tags: ev.tags.map((t) => [...t]),
      };
      lane.hidden = isArchiveLane(lane);
      return [lane];
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const addresses = lanes.map((l) => l.address);
  const cards = new Map<string, Card[]>(addresses.map((a) => [a, []]));
  const nameWanted = new Set<string>([myPubkey.toLowerCase()]);

  if (addresses.length) {
    const issues = await relay.query([
      { kinds: [K.KIND_GIT_ISSUE], "#a": addresses, limit: 500 },
    ]);
    // statuses by repo AND by issue id — agent CLI statuses often lack `a`
    const byA = await relay.query([{ kinds: K.STATUS_KINDS, "#a": addresses, limit: 500 }]);
    const ids = issues.map((ev) => ev.id);
    const statusFilters = [{ kinds: K.STATUS_KINDS, "#e": ids, limit: 500 }];
    const { events: byE, complete: historyComplete } = ids.length
      ? relay.queryWithCompleteness
        ? await relay.queryWithCompleteness(statusFilters)
        : { events: await relay.query(statusFilters), complete: false }
      : { events: [], complete: false };
    const statuses = [...new Map([...byA, ...byE].map((ev) => [ev.id, ev])).values()];
    const overlays = await relay.query(
      ids.length
        ? [
          { kinds: [KIND_LABEL], "#e": ids, limit: 2000 },
          { kinds: [KIND_LABEL], "#a": addresses, limit: 2000 },
        ]
        : [{ kinds: [KIND_LABEL], "#a": addresses, limit: 2000 }],
    );
    const overlayUniq = [...new Map(overlays.map((ev) => [ev.id, ev])).values()];

    for (const lane of lanes) {
      const priv = privilegedPubkeys([lane]);
      lane.pipelinePins = resolvePipelinePins(overlayUniq, lane.address, priv);
      lane.forkStatus = resolveForkStatus(overlayUniq, lane.address, priv);
      lane.project = deriveLaneProject(overlayUniq, lane);
    }

    const laneByAddress = new Map(lanes.map((l) => [l.address, l]));
    for (const issue of issues) {
      const nativeAddress = tagValue(issue, "a");
      if (!nativeAddress || !cards.has(nativeAddress)) continue;
      const owning = laneByAddress.get(nativeAddress);
      const card = deriveCard(
        issue, statuses, nameWanted, owning?.syncAgent ?? null, owning?.maintainers ?? [],
      );
      const labelActors = new Set<string>([
        issue.pubkey.toLowerCase(),
        ...(owning ? [owning.owner, ...owning.maintainers] : []),
        ...(card.assignee ? [card.assignee.toLowerCase()] : []),
      ]);
      card.labels = mergeLabels(card.labels, overlayUniq, issue.id, labelActors);
      const purpose = overlayUniq.filter((event) => labelActors.has(event.pubkey.toLowerCase())
        && tagValue(event, "e") === issue.id && tagValue(event, "L") === "buzz-board-purpose"
        && tagValue(event, "subject")?.trim()).sort(statusRecency)[0];
      if (purpose) {
        card.subject = tagValue(purpose, "subject")!;
        card.body = purpose.content;
      }
      const dependencyActors = new Set([issue.pubkey.toLowerCase(), ...(owning ? [owning.owner, ...owning.maintainers] : [])]);
      const dependencyUpdate = overlayUniq.filter((event) => dependencyActors.has(event.pubkey.toLowerCase())
        && tagValue(event, "e") === issue.id && tagValue(event, "L") === "buzz-board-dependencies")
        .sort(statusRecency)[0];
      if (dependencyUpdate) card.dependencies = tagValues(dependencyUpdate, "depends-on")
        .filter((id) => /^[a-f0-9]{64}$/.test(id));
      const initialBranchTag = tagValue(issue, "branch");
      let initialBranch: string | null = null;
      if (initialBranchTag) {
        try { initialBranch = sanitizeBranchName(initialBranchTag); } catch { initialBranch = null; }
      }
      const overlaidBranch = resolveCardBranch(overlayUniq, issue.id, labelActors);
      card.branch = overlaidBranch !== undefined ? overlaidBranch : initialBranch;
      const initialLinks = sanitizeCardLinks(
        issue.tags.filter((t) => t[0] === "r" && t[1]).map((t) => ({ url: t[1], label: t[2] || t[1] })),
      );
      const overlaidLinks = resolveCardLinks(overlayUniq, issue.id, labelActors);
      card.links = overlaidLinks !== undefined ? overlaidLinks : initialLinks;
      const placedSlug = resolvePlacementSlug(overlayUniq, issue.id, lanes, nativeAddress);
      const nativeRepo = owning?.repoId.toLowerCase();
      const target = placedSlug
        ? (nativeRepo && placedSlug === nativeRepo
          ? nativeAddress
          : (laneAddressBySlug(lanes, placedSlug, nativeAddress) ?? nativeAddress))
        : nativeAddress;
      if (cards.has(target)) cards.get(target)!.push(card);
      else cards.get(nativeAddress)!.push(card);
    }
    const allCards = [...cards.values()].flat();
    const dependencyIds = [...new Set(allCards.flatMap((card) => card.dependencies ?? []))];
    const completion = new Map<string, boolean>();
    if (historyComplete) {
      // Reuse bulk history only when the relay explicitly attests completeness.
      const needed = new Set(dependencyIds);
      for (const card of allCards) {
        if (needed.has(card.id)) completion.set(card.id, card.column === "done" || Boolean(card.closedAfterDone));
      }
    }
    const unresolved = dependencyIds.filter((id) => !completion.has(id));
    // Read each dependency directly so unrelated cards and statuses cannot
    // crowd it out of the board's display queries.
    for (let i = 0; i < unresolved.length; i += 8) {
      await Promise.all(unresolved.slice(i, i + 8).map(async (id) => {
        try {
          const [issue] = await relay.query([{ kinds: [K.KIND_GIT_ISSUE], ids: [id], limit: 1 }]);
          const dependencyLane = issue && laneByAddress.get(tagValue(issue, "a") ?? "");
          if (!dependencyLane) return;
          const history = await relay.query([{ kinds: K.STATUS_KINDS, "#e": [id], limit: 500 }]);
          const dependency = deriveCard(issue, history, new Set(), dependencyLane.syncAgent, dependencyLane.maintainers);
          if (history.length >= 500 && dependency.column === "closed" && !dependency.closedAfterDone) return;
          completion.set(id, dependency.column === "done" || Boolean(dependency.closedAfterDone));
        } catch {
          // The board stays readable and the move remains blocked.
        }
      }));
    }
    for (const card of allCards) {
      card.unmetDependencies = (card.dependencies ?? []).filter((id) => completion.get(id) !== true);
      card.unverifiedDependencies = card.unmetDependencies.filter((id) => !completion.has(id));
    }
    for (const list of cards.values()) list.sort(cardOrder);
  }

  const agents = await fetchAgents(relay, myPubkey, lanes);
  for (const agent of agents) nameWanted.add(agent.pubkey);
  const names = await fetchNames(relay, [...nameWanted]);
  for (const agent of agents) {
    if (names.has(agent.pubkey)) agent.name = names.get(agent.pubkey)!;
  }
  agents.sort((a, b) => a.name.localeCompare(b.name));

  return { lanes, cards, agents, names };
}

async function fetchNames(relay: Relay, pubkeys: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!pubkeys.length) return names;
  const events = await relay.query([{ kinds: [K.KIND_PROFILE], authors: pubkeys, limit: 500 }]);
  for (const ev of events.sort((a, b) => a.created_at - b.created_at)) {
    try {
      const content = JSON.parse(ev.content || "{}");
      const name = content.display_name || content.name;
      const runtime = [content.model, content.effort].filter((part): part is string =>
        typeof part === "string" && Boolean(part.trim())).join(" ");
      if (typeof name === "string") names.set(ev.pubkey.toLowerCase(), runtime ? `${name} - ${runtime}` : name);
    } catch {
      /* ignore malformed profiles */
    }
  }
  return names;
}

async function fetchAgents(relay: Relay, myPubkey: string, lanes: Lane[]): Promise<Agent[]> {
  const me = myPubkey.toLowerCase();
  const found = new Map<string, Agent>();
  const add = (pk: string | undefined, name?: string) => {
    if (!pk || pk.length !== 64) return;
    pk = pk.toLowerCase();
    const existing = found.get(pk);
    if (existing) {
      if (name && existing.name === unknownPubkeyLabel(pk)) existing.name = name;
    } else {
      found.set(pk, { pubkey: pk, name: name ?? unknownPubkeyLabel(pk), channels: new Set() });
    }
  };

  // managed agents I own (authoritative names)
  for (const ev of await relay.query([{ kinds: [K.KIND_MANAGED_AGENT], authors: [me], limit: 200 }])) {
    try {
      add(tagValue(ev, "d"), JSON.parse(ev.content || "{}").name);
    } catch {
      add(tagValue(ev, "d"));
    }
  }
  // kind-0 profiles owner-attested to me (NIP-OA ["auth", owner, cond, sig])
  for (const ev of await relay.query([{ kinds: [K.KIND_PROFILE], limit: 500 }])) {
    const auth = ev.tags.find((t) => t[0] === "auth" && t.length === 4);
    if (auth && auth[1]?.toLowerCase() === me) {
      try {
        const c = JSON.parse(ev.content || "{}");
        add(ev.pubkey, c.display_name || c.name);
      } catch {
        add(ev.pubkey);
      }
    }
  }

  // lane channel rosters -> which agents are reachable where
  const channelIds = lanes.map((l) => l.channelId).filter((c): c is string => Boolean(c));
  if (channelIds.length) {
    const rosters = await relay.query([
      { kinds: [K.KIND_GROUP_MEMBERS], "#d": channelIds, limit: 100 },
    ]);
    for (const ev of rosters) {
      const channel = tagValue(ev, "d");
      if (!channel) continue;
      for (const t of ev.tags) {
        if (t[0] !== "p" || !t[1]) continue;
        const pk = t[1].toLowerCase();
        if (t[3] === "bot") add(pk);
        found.get(pk)?.channels.add(channel);
      }
    }
  }
  return [...found.values()];
}

// --- actions (each publishes events; caller refreshes afterwards) ---

const COLUMN_TO_STATUS: Record<Column, { kind: number; labels: string[] }> = {
  triage: { kind: K.KIND_STATUS_DRAFT, labels: [] },
  backlog: { kind: K.KIND_STATUS_OPEN, labels: [] },
  in_progress: { kind: K.KIND_STATUS_OPEN, labels: ["in-progress"] },
  in_review: { kind: K.KIND_STATUS_OPEN, labels: ["in-review"] },
  done: { kind: K.KIND_STATUS_RESOLVED, labels: [] },
  closed: { kind: K.KIND_STATUS_CLOSED, labels: [] },
};

function statusTags(card: Card, lane: Lane, extra: string[][]): string[][] {
  const tags: string[][] = [["e", card.id, "", "root"], ["a", lane.address], ["p", lane.owner]];
  return tags.concat(extra);
}

export async function createCard(
  relay: Relay, signer: Signer, lane: Lane,
  subject: string, body: string, labels: string[],
  syncAgentName?: string,
  branch?: string,
): Promise<void> {
  const cleanBranch = branch ? sanitizeBranchName(branch) : null;
  if (relay.command) return relay.command("ticket.create", {
    lane: lane.address, title: subject, body, labels, ...(cleanBranch ? { branch: cleanBranch } : {}),
  });
  const tags: string[][] = [["a", lane.address], ["p", lane.owner], ["subject", subject]];
  for (const label of labels) tags.push(["t", label]);
  if (cleanBranch) tags.push(["branch", cleanBranch]);
  const issue = signer.signEvent(K.KIND_GIT_ISSUE, tags, body);
  await relay.submit(issue);

  // synced lane: ask the sync agent to mirror the new card to GitHub
  const slug = lane.githubUrl ? githubSlug(lane.githubUrl) : null;
  if (lane.syncAgent && lane.channelId && slug) {
    const content =
      `@${syncAgentName ?? "sync-agent"} new card in ${lane.name}: **${subject}** ` +
      `(issue \`${issue.id}\`).\n` +
      `Mirror it to GitHub (\`${slug}\`): read it with \`buzz issues get --event ${issue.id}\`, ` +
      `create the matching GitHub issue with \`gh issue create -R ${slug}\` and include ` +
      `\`buzz:${issue.id}\` in the GitHub issue body, then record the cross-link with ` +
      `\`buzz issues status --issue ${issue.id} --status open --content "GitHub: <github-issue-url>"\`. ` +
      `Skip if a GitHub issue containing that marker already exists.`;
    await relay.submit(signer.signEvent(
      K.KIND_STREAM_MESSAGE,
      [["h", lane.channelId], ["p", lane.syncAgent]],
      content,
    ));
  }
}

export async function saveCardDependencies(relay: Relay, signer: Signer, lane: Lane, card: Card, input: string) {
  const ids = [...new Set(input.toLowerCase().split(/[\s,]+/).filter(Boolean))];
  if (ids.some((id) => !/^[a-f0-9]{64}$/.test(id) || id === card.id)) {
    throw new Error("Enter full ticket IDs. A ticket cannot depend on itself.");
  }
  if (relay.command) return relay.command("ticket.dependencies", { ticketId: card.id, dependencies: ids });
  await relay.submit(signer.signEvent(KIND_LABEL, [
    ["L", "buzz-board-dependencies"], ["l", "depends-on", "buzz-board-dependencies"], ["e", card.id], ["a", lane.address],
    ...ids.map((id) => ["depends-on", id]),
  ], ""));
}

export async function toggleCardDependency(
  relay: Relay,
  signer: Signer,
  lane: Lane,
  card: Card,
  prerequisiteId: string,
  allCards: ReadonlyArray<Card>,
): Promise<"added" | "removed"> {
  const current = card.dependencies ?? [];
  const exists = current.includes(prerequisiteId);
  if (!exists && wouldCreateCycle(card.id, prerequisiteId, allCards)) {
    throw new Error("Cannot link dependency: that link would create a cycle.");
  }
  const next = exists
    ? current.filter((id) => id !== prerequisiteId)
    : [...current, prerequisiteId];
  await saveCardDependencies(relay, signer, lane, card, next.join(", "));
  return exists ? "removed" : "added";
}

/* --- Drag-to-connect dependency handles (pure helpers, no DOM) --- */

/** Which vertical edge of a card a drag handle sits on. */
export type DependencyHandleSide = "left" | "right";

export interface HandleLinkRequest {
  sourceId: string;
  sourceSide: DependencyHandleSide;
  targetId: string;
  targetSide: DependencyHandleSide;
}

export interface ResolvedHandleLink {
  /** Card whose `dependencies` gains an entry. */
  dependentId: string;
  /** Card the dependent now waits on. */
  prerequisiteId: string;
}

/** True for the two valid handle-side values. */
export function isDependencyHandleSide(value: unknown): value is DependencyHandleSide {
  return value === "left" || value === "right";
}

/**
 * Resolve a handle drag into a directed dependency edge.
 * Direction rule: right → left means the target depends on the source;
 * left → right means the source depends on the target. Same-side and
 * self connections are rejected.
 */
export function resolveHandleDependency(
  req: HandleLinkRequest,
): { ok: true; link: ResolvedHandleLink } | { ok: false; error: string } {
  if (!req.sourceId || !req.targetId) {
    return { ok: false, error: "Pick two different cards to link." };
  }
  if (req.sourceId === req.targetId) {
    return { ok: false, error: "A card cannot depend on itself." };
  }
  if (!isDependencyHandleSide(req.sourceSide) || !isDependencyHandleSide(req.targetSide)) {
    return { ok: false, error: "Unknown handle side." };
  }
  if (req.sourceSide === req.targetSide) {
    return { ok: false, error: "Drag from one side to the opposite side (right to left, or left to right)." };
  }
  if (req.sourceSide === "right" && req.targetSide === "left") {
    return { ok: true, link: { dependentId: req.targetId, prerequisiteId: req.sourceId } };
  }
  return { ok: true, link: { dependentId: req.sourceId, prerequisiteId: req.targetId } };
}

/** Cursor snap radius (px) for magnetic handle attraction. */
export const DEP_HANDLE_SNAP_PX = 40;

export interface DependencyHandlePoint {
  cardId: string;
  side: DependencyHandleSide;
  x: number;
  y: number;
}

/**
 * Find the nearest valid snap target for a drag cursor. Only opposite-side
 * handles on other cards within {@link DEP_HANDLE_SNAP_PX} qualify.
 */
export function findSnapHandle(
  cursor: { x: number; y: number },
  handles: ReadonlyArray<DependencyHandlePoint>,
  source: { cardId: string; side: DependencyHandleSide },
  radiusPx: number = DEP_HANDLE_SNAP_PX,
): DependencyHandlePoint | null {
  let best: DependencyHandlePoint | null = null;
  let bestDist = Infinity;
  for (const h of handles) {
    if (h.cardId === source.cardId) continue;
    if (h.side === source.side) continue;
    const dist = Math.hypot(h.x - cursor.x, h.y - cursor.y);
    if (dist <= radiusPx && dist < bestDist) {
      best = h;
      bestDist = dist;
    }
  }
  return best;
}

/** Cubic Bezier path for a dependency string between two points. */
export function depBezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
  const dir = x2 >= x1 ? 1 : -1;
  return `M ${x1} ${y1} C ${x1 + dir * dx} ${y1}, ${x2 - dir * dx} ${y2}, ${x2} ${y2}`;
}

export type BoardCardLike = Pick<Card, "id"> & { dependencies?: string[] };

/**
 * Full-board validation for adding `prerequisiteId` to `dependentId`'s
 * dependencies. Walks every lane's cards so cross-swimlane cycles are caught.
 */
export function canAddDependencyAcrossBoard(
  dependentId: string,
  prerequisiteId: string,
  allCards: ReadonlyArray<BoardCardLike>,
): { ok: true } | { ok: false; error: string } {
  if (!dependentId || !prerequisiteId) {
    return { ok: false, error: "Pick two different cards to link." };
  }
  if (dependentId === prerequisiteId) {
    return { ok: false, error: "A card cannot depend on itself." };
  }
  const dependent = allCards.find((c) => c.id === dependentId);
  if (!dependent) {
    return { ok: false, error: "The dependent card is not on this board." };
  }
  if (!allCards.some((c) => c.id === prerequisiteId)) {
    return { ok: false, error: "The prerequisite card is not on this board." };
  }
  if ((dependent.dependencies ?? []).includes(prerequisiteId)) {
    return { ok: false, error: "Those cards are already linked." };
  }
  if (wouldCreateCycle(dependentId, prerequisiteId, allCards)) {
    return { ok: false, error: "Cannot link dependency: that link would create a cycle." };
  }
  return { ok: true };
}

export async function setLanePipelinePins(
  relay: Relay,
  signer: Signer,
  lane: Lane,
  pins: PipelinePins,
  opts: { demo?: boolean } = {},
): Promise<void> {
  const clean = sanitizePipelinePins(pins);
  if (relay.command) {
    await relay.command("lane.setPipelinePins", { lane: lane.address, pins: clean });
    return;
  }
  if (opts.demo) {
    await relay.submit(signer.signEvent(KIND_LABEL, [
      ["L", PIPELINE_PINS_NAMESPACE],
      ["l", "pins", PIPELINE_PINS_NAMESPACE],
      ["a", lane.address],
    ], JSON.stringify({ pins: clean })));
    return;
  }
  throw new Error("Saving pipeline pins requires the managed /board/commands ingress.");
}

export async function syncLaneFork(
  relay: Relay,
  signer: Signer,
  lane: Lane,
  strategy: "auto" | "pr" = "auto",
  opts: { demo?: boolean } = {},
): Promise<void> {
  if (relay.command) {
    await relay.command("lane.syncFork", { lane: lane.address, strategy });
    return;
  }
  // Demo relays expose no `command` endpoint: allow an explicit demo opt-in so
  // the in-memory simulation can still record a sync request. Everywhere else
  // fail closed — never forge an ahead:0/behind:0/state:in-sync status event
  // via relay.submit, which would mask real divergence.
  if (opts.demo) {
    await relay.submit(signer.signEvent(KIND_LABEL, [
      ["L", FORK_STATUS_NAMESPACE],
      ["l", "sync-requested", FORK_STATUS_NAMESPACE],
      ["a", lane.address],
    ], JSON.stringify({
      ...(lane.forkStatus ?? {}),
      checkedAt: Math.floor(Date.now() / 1000),
    })));
    return;
  }
  throw new Error(
    "Fork sync needs a relay with managed board commands (lane.syncFork). " +
    "Pass { demo: true } only for the in-memory demo relay.",
  );
}

export async function saveCardBranch(
  relay: Relay,
  signer: Signer,
  lane: Lane,
  card: Card,
  branch: string,
  opts: { demo?: boolean } = {},
): Promise<string | null> {
  const clean = sanitizeBranchName(branch);
  if (relay.command) {
    await relay.command("ticket.setBranch", { ticketId: card.id, lane: lane.address, branch: clean });
    return clean;
  }
  if (opts.demo) {
    await relay.submit(signer.signEvent(KIND_LABEL, [
      ["L", BRANCH_NAMESPACE],
      ["l", "branch", BRANCH_NAMESPACE],
      ["e", card.id],
      ["a", lane.address],
      ...(clean ? [["branch", clean]] : []),
    ], clean ?? ""));
    return clean;
  }
  throw new Error("Linking a branch requires the managed /board/commands ingress.");
}

export async function saveCardLinks(
  relay: Relay,
  signer: Signer,
  lane: Lane,
  card: Card,
  links: CardLink[],
  opts: { demo?: boolean } = {},
): Promise<CardLink[]> {
  const clean = sanitizeCardLinks(links);
  if (relay.command) {
    await relay.command("ticket.setLinks", { ticketId: card.id, lane: lane.address, links: clean });
    return clean;
  }
  if (opts.demo) {
    await relay.submit(signer.signEvent(KIND_LABEL, [
      ["L", LINKS_NAMESPACE],
      ["l", "links", LINKS_NAMESPACE],
      ["e", card.id],
      ["a", lane.address],
    ], JSON.stringify({ links: clean })));
    return clean;
  }
  throw new Error("Managing ticket links requires the managed /board/commands ingress.");
}

export async function moveCard(
  relay: Relay, signer: Signer, lane: Lane, card: Card,
  column: Column, neighbors: { before: Card | null; after: Card | null; unrankedPrefix?: Card[] },
): Promise<void> {
  if (card.unmetDependencies?.length) throw new Error("Resolve or remove ticket dependencies before moving this ticket.");
  const { kind, labels } = COLUMN_TO_STATUS[column];
  if (relay.command) return relay.command("ticket.move", {
    ticketId: card.id, lane: lane.address, column, before: neighbors.before?.id, after: neighbors.after?.id,
  });
  let beforeRank = neighbors.before?.rank ?? "";
  const afterRank = neighbors.after?.rank ?? "";
  // Lazily anchor unranked cards above the drop target so dropping between
  // unranked cards in Backlog preserves the exact visual insertion position.
  for (const prev of neighbors.unrankedPrefix ?? []) {
    if (prev.rank !== null) {
      beforeRank = prev.rank;
      continue;
    }
    const anchorRank = rankBetween(beforeRank, afterRank);
    const prevSpec = COLUMN_TO_STATUS[prev.column];
    const prevExtra: string[][] = prevSpec.labels.map((l) => ["t", l]);
    prevExtra.push(["rank", anchorRank], ...notifyTags(prev.notifications));
    await relay.submit(signer.signEvent(prevSpec.kind, statusTags(prev, lane, prevExtra), ""));
    beforeRank = anchorRank;
  }
  const rank = rankBetween(beforeRank, afterRank);
  const extra: string[][] = labels.map((l) => ["t", l]);
  extra.push(["rank", rank]);
  // Keep notify tags on the moving status so a later non-notify status
  // does not strand readers that only look at the tip event.
  extra.push(...notifyTags(card.notifications));
  const status = signer.signEvent(kind, statusTags(card, lane, extra), "");
  await relay.submit(status);
  if (column !== card.column) {
    await emitCardNotifications(relay, signer, lane, card, {
      type: columnToNotifyEvent(column),
      cardId: card.id,
      subject: card.subject,
      detail: `- column: ${card.column} → ${column}`,
      triggeringEventId: status.id,
    });
  }
}

/** Persist Notify agents subscriptions on the card (status tags). */
export async function saveCardNotifications(
  relay: Relay, signer: Signer, lane: Lane, card: Card,
  subscriptions: NotifySubscription[],
): Promise<void> {
  const { kind, labels } = COLUMN_TO_STATUS[card.column];
  const extra: string[][] = labels.map((l) => ["t", l]);

  if (card.rank) extra.push(["rank", card.rank]);
  if (relay.command) return relay.command("ticket.notifications", { ticketId: card.id, subscriptions });
  extra.push(...notifyTags(subscriptions));
  await relay.submit(signer.signEvent(kind, statusTags(card, lane, extra), ""));
}

/**
 * Buzz channel fan-out for matching subscriptions.
 * A2A front-door / webhook delivery is handled by the host CLI
 * (`cli/tools/buzz-notify-deliver.mjs`) so browser sessions never touch secrets.
 */
export async function emitCardNotifications(
  relay: Relay, signer: Signer, lane: Lane, card: Card,
  change: NotifyChange,
): Promise<string[]> {
  const recipients = matchingRecipients(card.notifications, change);
  if (!recipients.length || !lane.channelId) return [];
  const delivered: string[] = [];
  for (const slug of recipients) {
    const content = formatNotifyMessage(change, slug);
    await relay.submit(signer.signEvent(
      K.KIND_STREAM_MESSAGE,
      [["h", lane.channelId], ["t", "buzz-notify"], ["notify-agent", slug], ["e", card.id]],
      content,
    ));
    delivered.push(slug);
  }
  return delivered;
}

export async function assignCard(
  relay: Relay, signer: Signer, lane: Lane, card: Card,
  assignee: string, agentName: string, dispatch: boolean, myName: string,
): Promise<void> {
  if (relay.command) return relay.command("ticket.assign", { ticketId: card.id, agentPubkey: assignee || null });
  const assignmentId = crypto.randomUUID();
  const extra: string[][] = [["assignee", assignee], ["assignment", assignmentId]];
  if (assignee && agentName) extra.push(["agent", agentName]);
  let assignmentMessage: ReturnType<Signer["signEvent"]> | undefined;
  if (assignee && dispatch && lane.channelId) {
    const content =
      `@${agentName} you've been assigned: **${card.subject}**\n` +
      `- issue: \`${card.id}\`\n- repo: \`${lane.address}\`\n\n` +
      `Acknowledge with \`buzz-board.mjs ack --as <your-slug> --issue ${card.id} --assignment ${assignmentId}\`. ` +
      `Read it with \`buzz issues get --event ${card.id}\`. ` +
      `When you start, run \`buzz issues status --issue ${card.id} --status open\` ` +
      `(the board moves the card to In Progress) and reply in this thread with progress. ` +
      `When you're done, set \`--status resolved\` — the board moves the card to In Review ` +
      `for human sign-off; don't close it yourself. If you're blocked, set \`--status draft\` — ` +
      `the card is flagged as blocked for human review — and explain in this thread what you need. ` +
      `(assigned by ${myName})`;
    const msg = signer.signEvent(
      K.KIND_STREAM_MESSAGE,
      [["h", lane.channelId], ["p", assignee]],
      content,
    );
    extra.push(["dispatch", msg.id, lane.channelId]);
    assignmentMessage = msg;
  }
  const { kind, labels } = COLUMN_TO_STATUS[card.column];
  extra.push(...notifyTags(card.notifications));
  const tags = statusTags(card, lane, labels.map((l): string[] => ["t", l]).concat(extra));
  const status = signer.signEvent(kind, tags, "");
  await relay.submit(status);
  if (assignmentMessage) await relay.submit(assignmentMessage);
  if (assignee !== (card.assignee ?? "")) {
    await emitCardNotifications(relay, signer, lane, card, {
      type: "assignee",
      cardId: card.id,
      subject: card.subject,
      detail: `- assignee: ${assignee || "(none)"} (${agentName || "—"})`,
      triggeringEventId: status.id,
    });
  }
}

function syncInstruction(
  agentName: string, laneName: string, slug: string,
  repoOwner: string, repoId: string,
): string {
  return (
    `@${agentName} you are the **GitHub sync agent** for the "${laneName}" lane ` +
    `(buzz repo \`30617:${repoOwner}:${repoId}\` ↔ GitHub \`${slug}\`). Your standing duties:\n\n` +
    `1. **Board → GitHub**: when asked to mirror a card (you'll be mentioned), create the ` +
    `matching GitHub issue via \`gh issue create -R ${slug}\`, always including the marker ` +
    `\`buzz:<issue-id>\` in the GitHub issue body. Then record the cross-link on the buzz side: ` +
    `\`buzz issues status --issue <issue-id> --status open --content "GitHub: <github-issue-url>"\`.\n` +
    `2. **State sync**: when a mirrored card reaches Done or Closed on the board (its buzz issue ` +
    `gets status resolved/closed), close the GitHub issue with \`gh issue close\`; reopen on the ` +
    `reverse. When a mirrored GitHub issue is closed on GitHub, run ` +
    `\`buzz issues status --issue <issue-id> --status resolved --content "GitHub: <url>"\`.\n` +
    `3. **GitHub → board**: when a GitHub issue exists with no \`buzz:\` marker and no matching ` +
    `card, create the card: \`buzz issues create --repo-owner ${repoOwner} --repo-id ${repoId} ` +
    `--title "<gh title>" --content "<gh body>\\n\\nGitHub: <url>" --label triage\` — the ` +
    `triage label lands imported issues in the board's Triage column for a human to accept. ` +
    `Then add the \`buzz:<new-issue-id>\` marker to the GitHub issue body via \`gh issue edit\`.\n` +
    `4. **Reconcile**: whenever you're mentioned with the word "sync" (or on your heartbeat), ` +
    `diff \`gh issue list -R ${slug} --state all\` against \`buzz issues list ` +
    `--repo-owner ${repoOwner} --repo-id ${repoId}\` and repair both directions.\n\n` +
    `Match strictly by the \`buzz:<issue-id>\` markers and "GitHub: <url>" cross-links — never ` +
    `create a mirror twice. Reply in this thread with a short report after each sync pass.`
  );
}

export async function createLane(
  relay: Relay, signer: Signer,
  name: string, description: string, githubUrl: string,
  agentPubkeys: string[], existingChannelId: string | null,
  boardOrigin?: string,
  syncAgent?: string | null,
  syncAgentName?: string,
): Promise<void> {
  if (relay.command) return relay.command("lane.create", { name, description, agentPubkeys });
  const repoId = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+|[-.]+$/g, "")
    .slice(0, 64) || "lane";
  let channelId = existingChannelId;
  if (!channelId) {
    channelId = crypto.randomUUID();
    await relay.submit(signer.signEvent(
      K.KIND_CREATE_CHANNEL,
      [["h", channelId], ["name", name], ["about", `buzzboard lane: ${name}`]],
      "",
    ));
    for (const pk of agentPubkeys) {
      await relay.submit(signer.signEvent(
        K.KIND_ADD_MEMBER, [["h", channelId], ["p", pk], ["role", "bot"]], "",
      ));
    }
    if (boardOrigin) {
      await addBoardLinkToCanvas(relay, signer, channelId,
        laneBoardUrl(boardOrigin, { repoId }), signer.pubkey, repoId);
    }
  }
  const slug = githubUrl ? githubSlug(githubUrl) : null;
  const tags: string[][] = [["d", repoId], ["name", name], ["buzz-channel", channelId]];
  if (description) tags.push(["description", description]);
  if (githubUrl) {
    tags.push(["web", githubUrl]);
    tags.push(["clone", `${githubUrl.replace(/\/+$/, "")}.git`]);
  }
  if (syncAgent && slug) tags.push(["sync-agent", syncAgent]);
  await relay.submit(signer.signEvent(K.KIND_REPO_ANNOUNCEMENT, tags, ""));

  if (syncAgent && slug) {
    await relay.submit(signer.signEvent(
      K.KIND_STREAM_MESSAGE,
      [["h", channelId], ["p", syncAgent]],
      syncInstruction(syncAgentName ?? "sync-agent", name, slug,
        signer.pubkey, repoId),
    ));
  }
}

// --- channel canvas board block ---
// The lane channel's canvas (kind 40100, a human-facing markdown doc rendered
// by the buzz desktop) gets a marker-delimited buzzboard block: the board
// link (localhost links are per-viewer — each colleague's click opens their
// own local instance) plus the card-filing instruction for agents. buzz-acp
// injects the canvas into every agent prompt in the channel, so any agent
// asked "file a ticket for this" in chat ambiently knows the command — and
// always uses --label triage, so chat-created cards wait for human
// acceptance in the Triage column.

const BLOCK_START = "<!-- buzzboard -->";
const BLOCK_END = "<!-- /buzzboard -->";

export function boardCanvasBlock(boardUrl: string, owner: string, repoId: string): string {
  return [
    BLOCK_START,
    `📋 [Open buzzboard](${boardUrl})`,
    "",
    "🤖 Agents: to file a ticket for this lane, run",
    `\`buzz issues create --repo-owner ${owner} --repo-id ${repoId} ` +
      `--title "<title>" --content "<details>" --label triage\``,
    "Always include `--label triage` — new cards wait in the board's **Triage** " +
      "column until a human accepts them.",
    BLOCK_END,
  ].join("\n");
}

export function mergeBoardBlock(current: string, block: string): string {
  if (current.includes(BLOCK_START) && current.includes(BLOCK_END)) {
    const start = current.indexOf(BLOCK_START);
    const end = current.indexOf(BLOCK_END) + BLOCK_END.length;
    return current.slice(0, start) + block + current.slice(end);
  }
  if (current.includes("Open buzzboard](")) {
    // upgrade the pre-block single-line link
    return current.replace(/^.*Open buzzboard\]\(.*$/m, block);
  }
  return current ? `${current.trimEnd()}\n\n${block}\n` : `${block}\n`;
}

export async function addBoardLinkToCanvas(
  relay: Relay, signer: Signer, channelId: string, boardUrl: string,
  owner: string, repoId: string,
): Promise<void> {
  const events = await relay.query([
    { kinds: [K.KIND_CANVAS], "#h": [channelId], limit: 1 },
  ]);
  const current = events[0]?.content ?? "";
  const next = mergeBoardBlock(current, boardCanvasBlock(boardUrl, owner, repoId));
  if (next === current) return;
  if (relay.command) return relay.command("lane.linkCanvas", { channelId, boardUrl });
  await relay.submit(signer.signEvent(K.KIND_CANVAS, [["h", channelId]], next));
}

export const laneBoardUrl = (origin: string, lane: { repoId: string }): string =>
  `${origin}/#lane-${lane.repoId}`;

/** Rebuild announcement tags from the modelled fields (lanes built without raw tags). */
const laneTagsFromFields = (lane: Lane): string[][] => {
  const tags: string[][] = [["d", lane.repoId], ["name", lane.name]];
  if (lane.channelId) tags.push(["buzz-channel", lane.channelId]);
  if (lane.description) tags.push(["description", lane.description]);
  if (lane.githubUrl) tags.push(["web", lane.githubUrl]);
  if (lane.syncAgent) tags.push(["sync-agent", lane.syncAgent]);
  if (lane.maintainers.length) tags.push(["maintainers", ...lane.maintainers]);
  return tags;
};

/** Set a single-valued tag in place (first occurrence), dropping duplicates. */
const withTag = (tags: string[][], name: string, value: string): string[][] => {
  let placed = false;
  const out: string[][] = [];
  for (const t of tags) {
    if (t[0] !== name) { out.push([...t]); continue; }
    if (!placed) out.push([name, value]);
    placed = true;
  }
  if (!placed) out.push([name, value]);
  return out;
};

// Re-publishing a replaceable announcement must keep every tag (maintainers,
// clone, relays, anything another client added), so start from the newest
// announcement on the relay, then the lane's raw tags, and only change what
// this action is about.
async function republishLane(
  relay: Relay, signer: Signer, lane: Lane, edit: (tags: string[][]) => string[][],
): Promise<void> {
  const current = latestPerCoord(await relay.query([{
    kinds: [K.KIND_REPO_ANNOUNCEMENT], authors: [lane.owner], "#d": [lane.repoId], limit: 10,
  }]))[0];
  const base = current?.tags ?? (lane.tags.length ? lane.tags : laneTagsFromFields(lane));
  await relay.submit(signer.signEvent(K.KIND_REPO_ANNOUNCEMENT, edit(base), current?.content ?? ""));
}

export async function attachChannel(
  relay: Relay, signer: Signer, lane: Lane, channelId: string,
): Promise<void> {
  if (relay.command) return relay.command("lane.attachChannel", { lane: lane.address, channelId });
  await republishLane(relay, signer, lane, (tags) => withTag(tags, "buzz-channel", channelId));
}

export async function deleteLane(relay: Relay, signer: Signer, lane: Lane): Promise<void> {
  if (relay.command) return relay.command("lane.delete", { lane: lane.address });
  await relay.submit(signer.signEvent(
    K.KIND_DELETION,
    [["a", lane.address], ["k", String(K.KIND_REPO_ANNOUNCEMENT)]],
    "",
  ));
}

/**
 * Assign a lane to a project section (or clear it with ""/null).
 * Preferred path is the managed `lane.setProject` command; otherwise publish
 * a kind 1985 `buzz-board-project` fallback overlay note. Public-safe: only
 * the project title + lane address are stored, no PII.
 */
export async function setLaneProject(
  relay: Relay,
  signer: Signer,
  lane: Lane,
  project: string | null,
  _opts: { demo?: boolean } = {},
): Promise<string | null> {
  let clean: string | null = null;
  if (project !== null && project !== undefined) {
    const parsed = sanitizeProjectName(project);
    clean = parsed || null;
  }
  if (relay.command) {
    await relay.command("lane.setProject", { lane: lane.address, project: clean });
    return clean;
  }
  await relay.submit(signer.signEvent(KIND_LABEL, [
    ["L", PROJECT_NAMESPACE],
    ["l", "project", PROJECT_NAMESPACE],
    ["a", lane.address],
    ["project", clean ?? ""],
  ], clean ?? ""));
  return clean;
}

export async function fetchMyChannels(
  relay: Relay, myPubkey: string,
): Promise<{ uuid: string; name: string }[]> {
  const memberships = await relay.query([
    { kinds: [K.KIND_GROUP_MEMBERS], "#p": [myPubkey], limit: 200 },
  ]);
  const uuids = [...new Set(memberships.map((ev) => tagValue(ev, "d")).filter(Boolean))] as string[];
  if (!uuids.length) return [];
  const metas = await relay.query([{ kinds: [K.KIND_GROUP_METADATA], "#d": uuids, limit: 200 }]);
  return latestPerCoord(metas)
    .filter((ev) => !ev.tags.some((t) => t[0] === "hidden"))
    .flatMap((ev) => {
      const d = tagValue(ev, "d");
      return d ? [{ uuid: d, name: tagValue(ev, "name") ?? d.slice(0, 8) }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
