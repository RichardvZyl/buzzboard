// NIP-32 kind 1985 overlays for card labels and board placement.
// Columns still come only from status events — these never move a card's column.
// Authorization here is announcement-based (lane owners + maintainers, plus
// author/assignee for labels). The CLI config role matrix and write-policy proxy
// are the strict gates; the SPA ignores overlays from everyone else.

import type { SignedEvent } from "./nostr.ts";
import type { Lane } from "./board.ts";

export const KIND_LABEL = 1985;
export const LABEL_NAMESPACE = "buzz-board";
export const PLACEMENT_NAMESPACE = "buzz-board-placement";
/** Lane → Project grouping overlay namespace (kind 1985). */
export const PROJECT_NAMESPACE = "buzz-board-project";

const tagValue = (ev: SignedEvent, name: string): string | undefined =>
  ev.tags.find((t) => t[0] === name && t.length >= 2)?.[1];

const tagValues = (ev: SignedEvent, name: string): string[] =>
  ev.tags.filter((t) => t[0] === name && t.length >= 2).map((t) => t[1]);

export function isArchiveLane(lane: Lane): boolean {
  if (lane.repoId.toLowerCase() === "archive") return true;
  const tags = lane.tags ?? [];
  if (tags.some((t) => t[0] === "t" && String(t[1]).toLowerCase() === "buzz-archive")) return true;
  if (tags.some((t) => t[0] === "hidden" && t[1] === "true")) return true;
  return false;
}

function isLabelEvent(ev: SignedEvent): boolean {
  return ev.kind === KIND_LABEL &&
    ev.tags.some((t) => t[0] === "L" && t[1] === LABEL_NAMESPACE) &&
    !!tagValue(ev, "l");
}

function isPlacementEvent(ev: SignedEvent): boolean {
  return ev.kind === KIND_LABEL &&
    ev.tags.some((t) => t[0] === "L" && t[1] === PLACEMENT_NAMESPACE) &&
    !!tagValue(ev, "l");
}

function isProjectEvent(ev: SignedEvent): boolean {
  return ev.kind === KIND_LABEL &&
    ev.tags.some((t) => t[0] === "L" && t[1] === PROJECT_NAMESPACE);
}

/**
 * Trim + clamp a project name. Returns "" for blank/unset and throws for
 * overlong or control-character input so relays never store junk.
 * Public-safe: no PII is read or emitted here, only the project title.
 */
export function sanitizeProjectName(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const s = String(raw).trim().replace(/\s+/g, " ");
  if (!s) return "";
  // Strip control characters (keep printable unicode).
  const clean = [...s].filter((ch) => {
    const code = ch.codePointAt(0) ?? 32;
    return code >= 32 && code !== 127;
  }).join("").trim();
  if (!clean) return "";
  if (clean.length > 80) throw new Error("Project name must be 80 characters or fewer.");
  return clean;
}

/**
 * Latest authorized project name for a lane, or "" when unset/removed.
 * Removal is encoded as an empty/whitespace `project` tag or content.
 */
export function resolveLaneProject(
  events: SignedEvent[],
  laneAddress: string,
  privileged: Set<string>,
): string {
  const allowed = new Set([...privileged].map((p) => p.toLowerCase()));
  const ordered = events
    .filter((ev) =>
      isProjectEvent(ev) &&
      allowed.has(ev.pubkey.toLowerCase()) &&
      ev.tags.some((t) => t[0] === "a" && t[1] === laneAddress)
    )
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const last = ordered[ordered.length - 1];
  if (!last) return "";
  const tagged = last.tags.find(
    (t) => t[0] === "project" && t.length >= 2,
  )?.[1];
  const raw = tagged !== undefined ? tagged : (last.content ?? "");
  try {
    return sanitizeProjectName(raw);
  } catch {
    return "";
  }
}

export interface LaneProjectGroup<T = { project?: string | null }> {
  project: string | null;
  lanes: T[];
}

/**
 * Group lanes by project for board sections. Empty project → "Ungrouped".
 * Sort: named projects alphabetically (case-insensitive), Ungrouped last.
 */
export function groupLanesByProject<T extends { project?: string | null }>(
  lanes: T[],
): LaneProjectGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const lane of lanes) {
    const key = (lane.project ?? "").trim();
    const mapKey = key ? key.toLowerCase() : "";
    const bucket = groups.get(mapKey);
    if (bucket) bucket.push(lane);
    else groups.set(mapKey, [lane]);
  }
  const named: { project: string | null; lanes: T[] }[] = [];
  let ungrouped: { project: string | null; lanes: T[] } | null = null;
  for (const [, bucket] of groups) {
    const raw = (bucket[0]?.project ?? "").trim();
    if (!raw) {
      ungrouped = { project: null, lanes: bucket };
    } else {
      named.push({ project: raw, lanes: bucket });
    }
  }
  named.sort((a, b) =>
    (a.project ?? "").toLowerCase().localeCompare((b.project ?? "").toLowerCase()) ||
    (a.project ?? "").localeCompare(b.project ?? "")
  );
  if (ungrouped) named.push(ungrouped);
  return named;
}

export function mergeLabels(
  issueLabels: string[],
  events: SignedEvent[],
  issueId: string,
  actors: Set<string>,
): string[] {
  const state = new Map<string, boolean>();
  for (const l of issueLabels) {
    const v = l.toLowerCase();
    if (v) state.set(v, true);
  }
  const ordered = events
    .filter((ev) => isLabelEvent(ev) && actors.has(ev.pubkey.toLowerCase()))
    .filter((ev) => ev.tags.some((t) => t[0] === "e" && t[1] === issueId))
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  for (const ev of ordered) {
    const name = String(tagValue(ev, "l") || "").toLowerCase();
    if (!name) continue;
    const op = String(ev.content || "add").trim().toLowerCase();
    if (op === "remove" || op === "-" || op === "delete") state.set(name, false);
    else state.set(name, true);
  }
  return [...state.entries()].filter(([, on]) => on).map(([n]) => n);
}

/** Resolve placement target lane; optional `a` tag must match slug when present. */
export function placementTargetLaneAddress(
  ev: SignedEvent,
  lanes: Lane[],
  targetSlug: string,
  nativeAddress: string,
): string | null {
  const slug = targetSlug.toLowerCase();
  const explicit = tagValue(ev, "a");
  if (explicit) {
    const lane = lanes.find((l) => l.address === explicit);
    if (!lane || lane.repoId.toLowerCase() !== slug) return null;
    return explicit;
  }
  return laneAddressBySlug(lanes, slug, nativeAddress);
}

/** Latest authorized placement slug for an issue, or null. */
export function resolvePlacementSlug(
  events: SignedEvent[],
  issueId: string,
  lanes: Lane[],
  nativeAddress: string,
): string | null {
  const nativeLane = lanes.find((l) => l.address === nativeAddress);
  const nativePrivileged = nativeLane ? privilegedPubkeys([nativeLane]) : new Set<string>();

  const ordered = events
    .filter((ev) => {
      if (!isPlacementEvent(ev)) return false;
      const pubkey = ev.pubkey.toLowerCase();

      const targetSlug = String(tagValue(ev, "l") || "").toLowerCase();

      // Native slug un-place — only privileges on the card's home lane
      if (nativeLane && targetSlug === nativeLane.repoId.toLowerCase()) {
        return nativePrivileged.has(pubkey);
      }

      const targetLaneAddress = placementTargetLaneAddress(ev, lanes, targetSlug, nativeAddress);
      if (!targetLaneAddress) return false;

      const targetLane = lanes.find((l) => l.address === targetLaneAddress);
      const targetPrivileged = targetLane ? privilegedPubkeys([targetLane]) : new Set<string>();

      return nativePrivileged.has(pubkey) && targetPrivileged.has(pubkey);
    })
    .filter((ev) => ev.tags.some((t) => t[0] === "e" && t[1] === issueId))
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const last = ordered[ordered.length - 1];
  return last ? String(tagValue(last, "l") || "").toLowerCase() : null;
}

export function privilegedPubkeys(lanes: Lane[]): Set<string> {
  const s = new Set<string>();
  for (const lane of lanes) {
    s.add(lane.owner.toLowerCase());
    for (const m of lane.maintainers) s.add(m.toLowerCase());
  }
  return s;
}

/**
 * Map a lane repoId slug to an address. When several lanes share a repoId,
 * only resolve when nativeAddress disambiguates (same owner or exact native lane).
 */
export function laneAddressBySlug(
  lanes: Lane[],
  slug: string,
  nativeAddress?: string,
): string | null {
  const lower = slug.toLowerCase();
  const matches = lanes.filter((l) => l.repoId.toLowerCase() === lower);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0].address;
  if (!nativeAddress) return null;

  const nativeOwner = nativeAddress.split(":")[1]?.toLowerCase();
  const sameOwner = matches.filter((l) => l.owner === nativeOwner);
  if (sameOwner.length === 1) return sameOwner[0].address;

  const nativeHit = matches.find((l) => l.address === nativeAddress);
  if (nativeHit) return nativeHit.address;

  return null;
}

export { tagValues };
