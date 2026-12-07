import { describe, expect, it } from "vitest";
import {
  assignCard, attachChannel, boardCanvasBlock, canAddDependencyAcrossBoard, cardOrder,
  createCard, createLane, depBezierPath, fetchBoard, findSnapHandle, githubSlug, isHex64,
  isSafeLinkedUrl, mergeBoardBlock, moveCard, resolveHandleDependency, resolvePrLink,
  searchDependencyCandidates, setLaneProject, deriveLaneProject, shortId, splitLinkedText, unknownPubkeyLabel,
  urlAtCaretPosition, type Card, type Lane,
} from "./board.ts";
import { groupLanesByProject, resolveLaneProject, sanitizeProjectName } from "./overlays.ts";
import { PROJECT_NAMESPACE } from "./kinds.ts";
import { parsePrivateKey, Signer, type SignedEvent } from "./nostr.ts";

// --- fixtures ---

const OWNER = "a".repeat(64);
const AGENT = "b".repeat(64);
const SYNC = "c".repeat(64);
const STRANGER = "d".repeat(64);
const MAINT = "f".repeat(64);
const MAINT2 = "9".repeat(64);
const CHANNEL = "11111111-2222-3333-4444-555555555555";
const ADDR = `30617:${OWNER}:widgets`;

let seq = 0;
const nextId = () => (++seq).toString(16).padStart(64, "0");

function ev(
  kind: number, pubkey: string, created_at: number,
  tags: string[][], content = "",
): SignedEvent {
  return { id: nextId(), kind, pubkey, created_at, tags, content, sig: "0".repeat(128) } as SignedEvent;
}

const laneEvent = (extraTags: string[][] = [], created_at = 10) =>
  ev(30617, OWNER, created_at, [["d", "widgets"], ["name", "Widgets"], ...extraTags]);

const issueEvent = (opts: { pubkey?: string; labels?: string[]; created_at?: number } = {}) =>
  ev(1621, opts.pubkey ?? OWNER, opts.created_at ?? 100,
    [["a", ADDR], ["subject", "Fix login"], ...(opts.labels ?? []).map((l) => ["t", l])],
    "body");

/** Status event; `noA` mimics `buzz issues status` run without repo flags. */
function statusEvent(
  kind: number, pubkey: string, created_at: number, issueId: string,
  opts: { tags?: string[][]; content?: string; noA?: boolean } = {},
): SignedEvent {
  const tags = [["e", issueId, "", "root"], ...(opts.noA ? [] : [["a", ADDR]]), ...(opts.tags ?? [])];
  return ev(kind, pubkey, created_at, tags, opts.content ?? "");
}

/** In-memory relay implementing the filter subset the board uses. */
class StubRelay {
  submitted: SignedEvent[] = [];
  constructor(public events: SignedEvent[] = []) {}

  async query(filters: Record<string, unknown>[]): Promise<SignedEvent[]> {
    const out: SignedEvent[] = [];
    for (const f of filters) {
      for (const e of this.events) {
        if (out.includes(e)) continue;
        if (Array.isArray(f.kinds) && !(f.kinds as number[]).includes(e.kind)) continue;
        if (Array.isArray(f.authors) && !(f.authors as string[]).includes(e.pubkey)) continue;
        if (Array.isArray(f.ids) && !(f.ids as string[]).includes(e.id)) continue;
        let tagsOk = true;
        for (const [key, want] of Object.entries(f)) {
          if (!key.startsWith("#")) continue;
          const name = key.slice(1);
          const have = e.tags.filter((t) => t[0] === name).map((t) => t[1]);
          if (!(want as string[]).some((v) => have.includes(v))) tagsOk = false;
        }
        if (tagsOk) out.push(e);
      }
    }
    return out;
  }

  async submit(event: SignedEvent) {
    this.submitted.push(event);
    return {};
  }
}

const signer = new Signer(parsePrivateKey(
  "0000000000000000000000000000000000000000000000000000000000000003",
));

async function boardWith(events: SignedEvent[], me = OWNER) {
  const relay = new StubRelay(events);
  const data = await fetchBoard(relay as never, me);
  return { relay, data, cards: data.cards.get(ADDR) ?? [] };
}

describe("review report history", () => {
  it("keeps signed notes through reordering, notification changes, and reassignment", async () => {
    const issue = issueEvent();
    const content = "Tests passed. https://github.com/acme/widgets/pull/42";
    const events = [
      laneEvent(), issue,
      statusEvent(1630, OWNER, 101, issue.id, { tags: [["assignee", AGENT]] }),
      statusEvent(1631, AGENT, 102, issue.id, { content }),
    ];
    const edits = [
      statusEvent(1630, OWNER, 103, issue.id, { tags: [["t", "in-review"], ["rank", "a"]] }),
      statusEvent(1630, OWNER, 104, issue.id, { tags: [["t", "in-review"], ["notify", "codex", "comment"]] }),
      statusEvent(1630, OWNER, 105, issue.id, { tags: [["t", "in-review"], ["assignee", MAINT]] }),
      statusEvent(1630, STRANGER, 106, issue.id, { tags: [["t", "in-review"]], content: "Unauthorized report" }),
    ];
    for (const edit of edits) {
      events.push(edit);
      const { cards } = await boardWith(events);
      expect(cards[0]).toMatchObject({ column: "in_review", reviewReport: content });
    }
  });

  it("clears an earlier report after leaving and reentering review", async () => {
    const issue = issueEvent();
    const { cards } = await boardWith([
      laneEvent(), issue,
      statusEvent(1630, OWNER, 101, issue.id, { tags: [["assignee", AGENT]] }),
      statusEvent(1631, AGENT, 102, issue.id, { content: "Earlier review notes" }),
      statusEvent(1630, OWNER, 103, issue.id, { tags: [["t", "in-progress"]] }),
      statusEvent(1630, OWNER, 104, issue.id, { tags: [["t", "in-review"]] }),
    ]);
    expect(cards[0].column).toBe("in_review");
    expect(cards[0].reviewReport).toBeUndefined();
  });
});

describe("dependency completion", () => {
  it.each([
    { reopened: false, expected: false },
    { reopened: true, expected: true },
  ])("only accepts closure directly from Done (reopened: $reopened)", async ({ reopened, expected }) => {
    const prerequisite = issueEvent();
    const dependent = ev(1621, OWNER, 101, [["a", ADDR], ["depends-on", prerequisite.id]]);
    const events = [laneEvent(), prerequisite, dependent, statusEvent(1631, OWNER, 102, prerequisite.id)];
    if (reopened) events.push(statusEvent(1630, OWNER, 103, prerequisite.id));
    events.push(statusEvent(1632, OWNER, 104, prerequisite.id), statusEvent(1632, OWNER, 105, prerequisite.id));
    const { cards } = await boardWith(events);
    expect(cards.find((card) => card.id === dependent.id)?.unmetDependencies)
      .toEqual(expected ? [prerequisite.id] : []);
  });

  it("rechecks a visible prerequisite when a short bulk response is not confirmed complete", async () => {
    const prerequisite = issueEvent();
    const dependent = ev(1621, OWNER, 101, [["a", ADDR], ["depends-on", prerequisite.id]]);
    const completion = statusEvent(1631, OWNER, 102, prerequisite.id);
    const reopened = statusEvent(1630, OWNER, 103, prerequisite.id, { noA: true });
    class TruncatingRelay extends StubRelay {
      async queryWithCompleteness(filters: Record<string, unknown>[]) {
        return { events: (await super.query(filters)).filter((event) => event.id !== reopened.id), complete: false };
      }
    }
    const relay = new TruncatingRelay([laneEvent(), prerequisite, dependent, completion, reopened]);
    const data = await fetchBoard(relay as never, OWNER);
    const cards = data.cards.get(ADDR) ?? [];
    expect(cards.find((card) => card.id === prerequisite.id)?.column).toBe("done");
    const ticket = cards.find((card) => card.id === dependent.id);
    expect(ticket?.unmetDependencies).toEqual([prerequisite.id]);
    expect(ticket?.unverifiedDependencies).toEqual([]);
  });

  it("resolves a completed prerequisite outside the display window", async () => {
    const prerequisite = issueEvent();
    const dependent = ev(1621, OWNER, 101, [["a", ADDR], ["depends-on", prerequisite.id]]);
    const completion = statusEvent(1631, OWNER, 102, prerequisite.id);
    class WindowedRelay extends StubRelay {
      override async query(filters: Record<string, unknown>[]) {
        const matches = await super.query(filters);
        return filters.some((filter) => Array.isArray(filter.ids) || filter["#e"]?.toString() === prerequisite.id)
          ? matches : matches.filter((event) => event.id !== prerequisite.id && event.id !== completion.id);
      }
    }
    const relay = new WindowedRelay([laneEvent(), prerequisite, dependent, completion]);
    const data = await fetchBoard(relay as never, OWNER);
    const tickets = data.cards.get(ADDR) ?? [];
    expect(tickets.map((card) => card.id)).toEqual([dependent.id]);
    expect(tickets[0].unmetDependencies).toEqual([]);
  });
});

// --- lane parsing ---

describe("lane parsing", () => {
  it("reads channel, github, and sync-agent bindings from tags", async () => {
    const { data } = await boardWith([laneEvent([
      ["buzz-channel", CHANNEL],
      ["web", "https://github.com/acme/widgets"],
      ["sync-agent", SYNC],
      ["description", "widget work"],
    ])]);
    expect(data.lanes).toHaveLength(1);
    const lane = data.lanes[0];
    expect(lane.address).toBe(ADDR);
    expect(lane.channelId).toBe(CHANNEL);
    expect(lane.githubUrl).toBe("https://github.com/acme/widgets");
    expect(lane.syncAgent).toBe(SYNC);
    expect(lane.description).toBe("widget work");
  });

  it("reads NIP-34 maintainers from every tag and value, and keeps raw tags", async () => {
    const { data } = await boardWith([laneEvent([
      ["maintainers", MAINT, "not-a-pubkey"],
      ["maintainers", MAINT2.toUpperCase(), MAINT],
      ["clone", "https://example.invalid/widgets.git"],
    ])]);
    const lane = data.lanes[0];
    expect(lane.maintainers).toEqual([MAINT, MAINT2]);
    expect(lane.tags).toContainEqual(["clone", "https://example.invalid/widgets.git"]);
    expect(lane.tags).toContainEqual(["maintainers", MAINT, "not-a-pubkey"]);
  });

  it("keeps only the newest announcement per (owner, d) coordinate", async () => {
    const { data } = await boardWith([
      laneEvent([["description", "old"]], 10),
      laneEvent([["description", "new"]], 20),
    ]);
    expect(data.lanes).toHaveLength(1);
    expect(data.lanes[0].description).toBe("new");
  });
});

// --- column derivation ---

describe("column derivation", () => {
  it("defaults to backlog; issue labels override", async () => {
    let r = await boardWith([laneEvent(), issueEvent()]);
    expect(r.cards[0].column).toBe("backlog");
    r = await boardWith([laneEvent(), issueEvent({ labels: ["in-progress"] })]);
    expect(r.cards[0].column).toBe("in_progress");
    r = await boardWith([laneEvent(), issueEvent({ labels: ["review"] })]);
    expect(r.cards[0].column).toBe("in_review");
    r = await boardWith([laneEvent(), issueEvent({ labels: ["triage"] })]);
    expect(r.cards[0].column).toBe("triage");
  });

  it("maps owner status kinds like the buzz desktop", async () => {
    const issue = issueEvent();
    const cases: [number, string][] = [[1631, "done"], [1632, "closed"], [1633, "triage"]];
    for (const [kind, col] of cases) {
      const { cards } = await boardWith([laneEvent(), issue, statusEvent(kind, OWNER, 200, issue.id)]);
      expect(cards[0].column).toBe(col);
    }
  });

  it("honors labels on the latest status event (board extension)", async () => {
    const issue = issueEvent();
    const { cards } = await boardWith([
      laneEvent(), issue,
      statusEvent(1630, OWNER, 200, issue.id, { tags: [["t", "in-review"]] }),
    ]);
    expect(cards[0].column).toBe("in_review");
  });

  it("an explicit open status supersedes creation-time issue labels", async () => {
    const issue = issueEvent({ labels: ["triage"] });
    // no status yet: the triage label parks it in Triage (intake gate)
    let r = await boardWith([laneEvent(), issue]);
    expect(r.cards[0].column).toBe("triage");
    // a human accepts it by moving to Backlog — the label must not pull it back
    r = await boardWith([laneEvent(), issue, statusEvent(1630, OWNER, 200, issue.id)]);
    expect(r.cards[0].column).toBe("backlog");
  });

  it("ignores status events from strangers", async () => {
    const issue = issueEvent();
    const { cards } = await boardWith([
      laneEvent(), issue, statusEvent(1631, STRANGER, 200, issue.id),
    ]);
    expect(cards[0].column).toBe("backlog");
  });

  it("newest counted status wins", async () => {
    const issue = issueEvent();
    const { cards } = await boardWith([
      laneEvent(), issue,
      statusEvent(1631, OWNER, 200, issue.id),
      statusEvent(1633, OWNER, 300, issue.id),
    ]);
    expect(cards[0].column).toBe("triage");
  });
});

describe("assignee lifecycle", () => {
  const issue = issueEvent();
  const assign = statusEvent(1630, OWNER, 150, issue.id, { tags: [["assignee", AGENT]] });

  it("derives assignee from the newest tag by any member", async () => {
    const { cards } = await boardWith([laneEvent(), issue, assign]);
    expect(cards[0].assignee).toBe(AGENT);
  });

  it("assignee open -> in_progress, resolved -> in_review, draft -> in_review + blocked", async () => {
    let r = await boardWith([laneEvent(), issue, assign, statusEvent(1630, AGENT, 200, issue.id, { noA: true })]);
    expect(r.cards[0].column).toBe("in_progress");
    expect(r.cards[0].blocked).toBe(false);

    r = await boardWith([laneEvent(), issue, assign, statusEvent(1631, AGENT, 200, issue.id, { noA: true })]);
    expect(r.cards[0].column).toBe("in_review");
    expect(r.cards[0].blocked).toBe(false);

    r = await boardWith([laneEvent(), issue, assign, statusEvent(1633, AGENT, 200, issue.id, { noA: true })]);
    expect(r.cards[0].column).toBe("in_review");
    expect(r.cards[0].blocked).toBe(true);
  });

  it("owner resolved still means done, and human recovery outranks agent draft", async () => {
    let r = await boardWith([laneEvent(), issue, assign, statusEvent(1631, OWNER, 200, issue.id)]);
    expect(r.cards[0].column).toBe("done");

    r = await boardWith([
      laneEvent(), issue, assign,
      statusEvent(1633, AGENT, 200, issue.id, { noA: true }),
      statusEvent(1630, OWNER, 300, issue.id),
    ]);
    expect(r.cards[0].column).toBe("backlog");
    expect(r.cards[0].blocked).toBe(false);
  });

  it("same-second burst: open loses the tie to a more final status", async () => {
    // agents run 'claim' + 'block' (or + 'resolve') within one second; NIP-01
    // timestamps can't order them, so kind precedence must
    const r1 = await boardWith([
      laneEvent(), issue, assign,
      statusEvent(1630, AGENT, 200, issue.id, { noA: true }),
      statusEvent(1633, AGENT, 200, issue.id, { noA: true }),
    ]);
    expect(r1.cards[0].column).toBe("in_review");
    expect(r1.cards[0].blocked).toBe(true);

    const r2 = await boardWith([
      laneEvent(), issue, assign,
      statusEvent(1631, AGENT, 200, issue.id, { noA: true }),
      statusEvent(1630, AGENT, 200, issue.id, { noA: true }),
    ]);
    expect(r2.cards[0].column).toBe("in_review");
    expect(r2.cards[0].blocked).toBe(false);
  });

  it("statuses reachable only via #e (no repo tag) still count", async () => {
    const { cards } = await boardWith([
      laneEvent(), issue, assign,
      statusEvent(1631, AGENT, 200, issue.id, { noA: true }),
    ]);
    expect(cards[0].column).toBe("in_review");
  });
});

describe("sync agent", () => {
  const lane = laneEvent([
    ["buzz-channel", CHANNEL],
    ["web", "https://github.com/acme/widgets"],
    ["sync-agent", SYNC],
  ]);
  const issue = issueEvent();

  it("is a strict status actor and its GitHub cross-link is extracted", async () => {
    const { cards } = await boardWith([
      lane, issue,
      statusEvent(1631, SYNC, 200, issue.id, {
        content: "GitHub: https://github.com/acme/widgets/issues/7",
      }),
    ]);
    expect(cards[0].column).toBe("done");
    expect(cards[0].githubIssueUrl).toBe("https://github.com/acme/widgets/issues/7");
  });
});

describe("lane maintainers", () => {
  const issue = issueEvent({ pubkey: AGENT });

  it("are strict status actors", async () => {
    const { cards } = await boardWith([
      laneEvent([["maintainers", MAINT2], ["maintainers", MAINT]]), issue,
      statusEvent(1630, MAINT, 200, issue.id, { tags: [["t", "in-review"]] }),
    ]);
    expect(cards[0].column).toBe("in_review");
  });

  it("only count once listed on the lane", async () => {
    const { cards } = await boardWith([
      laneEvent(), issue,
      statusEvent(1630, MAINT, 200, issue.id, { tags: [["t", "in-review"]] }),
    ]);
    expect(cards[0].column).toBe("backlog");
  });

  it("a newer stranger status does not override a maintainer's", async () => {
    const { cards } = await boardWith([
      laneEvent([["maintainers", MAINT]]), issue,
      statusEvent(1632, MAINT, 200, issue.id),
      statusEvent(1631, STRANGER, 300, issue.id),
    ]);
    expect(cards[0].column).toBe("closed");
  });
});

describe("rank / dispatch derivation and ordering", () => {
  it("reads rank and dispatch pointer from any member's newest tagged status", async () => {
    const issue = issueEvent();
    const { cards } = await boardWith([
      laneEvent(), issue,
      statusEvent(1630, STRANGER, 200, issue.id, {
        tags: [["rank", "i"], ["dispatch", "9".repeat(64), CHANNEL]],
      }),
    ]);
    expect(cards[0].rank).toBe("i");
    expect(cards[0].threadLink).toBe(`buzz://message?channel=${CHANNEL}&id=${"9".repeat(64)}`);
    expect(cards[0].column).toBe("backlog"); // stranger's event never moves the column
  });

  it("orders ranked cards first, then unranked oldest first", () => {
    const mk = (rank: string | null, createdAt: number, id: string) =>
      ({ rank, createdAt, updatedAt: 999, id } as Card);
    const sorted = [mk(null, 300, "c"), mk("m", 1, "b"), mk("a", 2, "a"), mk(null, 100, "d")].sort(cardOrder);
    expect(sorted.map((c) => c.rank)).toEqual(["a", "m", null, null]);
    expect(sorted[2].createdAt).toBe(100);
    expect(sorted[3].createdAt).toBe(300);
  });
});

// --- pure helpers ---

describe("githubSlug", () => {
  it("extracts owner/repo and rejects non-github urls", () => {
    expect(githubSlug("https://github.com/acme/widgets")).toBe("acme/widgets");
    expect(githubSlug("https://github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(githubSlug("https://github.com/acme/widgets/issues?q=1")).toBe("acme/widgets");
    expect(githubSlug("https://gitlab.com/acme/widgets")).toBeNull();
    expect(githubSlug("nonsense")).toBeNull();
  });
});

describe("canvas board block", () => {
  const block = (url: string) => boardCanvasBlock(url, OWNER, "widgets");
  const url = "http://localhost:8401/#lane-widgets";

  it("teaches agents the triage-labelled create command", () => {
    const b = block(url);
    expect(b).toContain(`--repo-owner ${OWNER} --repo-id widgets`);
    expect(b).toContain("--label triage");
    expect(b).toContain(`[Open buzzboard](${url})`);
  });

  it("appends without clobbering, idempotently, replacing only its own block", () => {
    const fresh = mergeBoardBlock("", block(url));
    expect(fresh).toContain("[Open buzzboard]");
    const appended = mergeBoardBlock("# Notes\n\nImportant.", block(url));
    expect(appended.startsWith("# Notes\n\nImportant.")).toBe(true);
    expect(mergeBoardBlock(appended, block(url))).toBe(appended);
    const moved = mergeBoardBlock(appended, block("http://localhost:9999/x"));
    expect(moved).toContain("Important.");
    expect(moved).toContain(":9999");
    expect(moved).not.toContain(":8401");
    expect(moved.split("Open buzzboard")).toHaveLength(2);
  });

  it("upgrades a legacy single-line link in place", () => {
    const legacy = "# Notes\n\n📋 [Open buzzboard](http://old.example)\n\nMore notes.";
    const upgraded = mergeBoardBlock(legacy, block(url));
    expect(upgraded).toContain("More notes.");
    expect(upgraded).not.toContain("old.example");
    expect(upgraded).toContain("--label triage");
    expect(upgraded.split("Open buzzboard")).toHaveLength(2);
  });
});

// --- action builders ---

const lane: Lane = {
  address: ADDR, owner: OWNER, repoId: "widgets", name: "Widgets", description: "",
  channelId: CHANNEL, githubUrl: "https://github.com/acme/widgets", syncAgent: null,
  maintainers: [], tags: [],
};
const card: Card = {
  id: "e".repeat(64), subject: "Fix login", body: "", labels: [], author: OWNER,
  createdAt: 1, updatedAt: 1, column: "backlog", blocked: false, rank: null,
  assignee: null, threadLink: null, githubIssueUrl: null, notifications: [],
};
const tagsOf = (e: SignedEvent, name: string) =>
  e.tags.filter((t) => t[0] === name).map((t) => t.slice(1));

describe("actions", () => {
  it("moveCard publishes the right status kind, labels, anchor tags, and a rank", async () => {
    const relay = new StubRelay();
    await moveCard(relay as never, signer, lane, card, "in_review", { before: null, after: null });
    const [e] = relay.submitted;
    expect(e.kind).toBe(1630);
    expect(tagsOf(e, "t").flat()).toContain("in-review");
    expect(e.tags).toContainEqual(["e", card.id, "", "root"]);
    expect(e.tags).toContainEqual(["a", ADDR]);
    expect(e.tags).toContainEqual(["p", OWNER]);
    expect(tagsOf(e, "rank")).toHaveLength(1);
  });

  it("assignCard records the assignment before waking the agent", async () => {
    const relay = new StubRelay();
    await assignCard(relay as never, signer, lane, card, AGENT, "codey", true, "paolo");
    expect(relay.submitted.map((e) => e.kind)).toEqual([1630, 9]);
    const [status, msg] = relay.submitted;
    expect(msg.tags).toContainEqual(["h", CHANNEL]);
    expect(msg.tags).toContainEqual(["p", AGENT]);
    expect(msg.content).toContain("@codey");
    expect(msg.content).toContain(card.id);
    expect(status.tags).toContainEqual(["assignee", AGENT]);
    expect(status.tags).toContainEqual(["agent", "codey"]);
    const assignment = status.tags.find(([key]) => key === "assignment")?.[1];
    expect(assignment).toMatch(/^[0-9a-f-]{36}$/);
    expect(msg.content).toContain(`--assignment ${assignment}`);
    expect(status.tags).toContainEqual(["dispatch", msg.id, CHANNEL]);
  });

  it("assignCard without a lane channel publishes only the assignee status", async () => {
    const relay = new StubRelay();
    await assignCard(relay as never, signer, { ...lane, channelId: null }, card, AGENT, "codey", true, "paolo");
    expect(relay.submitted.map((e) => e.kind)).toEqual([1630]);
    expect(relay.submitted[0].tags.some((t) => t[0] === "dispatch")).toBe(false);
  });

  it("createCard in a synced lane also posts a mirror request to the sync agent", async () => {
    const relay = new StubRelay();
    await createCard(relay as never, signer, { ...lane, syncAgent: SYNC }, "New", "body", ["bug"], "syncy");
    expect(relay.submitted.map((e) => e.kind)).toEqual([1621, 9]);
    const [issue, msg] = relay.submitted;
    expect(issue.tags).toContainEqual(["t", "bug"]);
    expect(msg.tags).toContainEqual(["p", SYNC]);
    expect(msg.content).toContain(issue.id);
    expect(msg.content).toContain("acme/widgets");
  });

  it("createCard in an unsynced lane publishes only the issue", async () => {
    const relay = new StubRelay();
    await createCard(relay as never, signer, lane, "New", "", []);
    expect(relay.submitted.map((e) => e.kind)).toEqual([1621]);
  });

  it("createLane publishes channel, memberships, canvas link, announcement, sync brief", async () => {
    const relay = new StubRelay();
    await createLane(relay as never, signer, "My Lane!", "desc",
      "https://github.com/acme/widgets", [AGENT], null, "http://localhost:8401", SYNC, "syncy");
    expect(relay.submitted.map((e) => e.kind)).toEqual([9007, 9000, 40100, 30617, 9]);
    const [create, member, canvas, ann, brief] = relay.submitted;
    const channelId = create.tags.find((t) => t[0] === "h")![1];
    expect(member.tags).toContainEqual(["p", AGENT]);
    expect(member.tags).toContainEqual(["role", "bot"]);
    expect(canvas.content).toContain("#lane-my-lane");
    expect(canvas.content).toContain("--label triage"); // agents learn the filing command
    expect(ann.tags).toContainEqual(["d", "my-lane"]); // slugified
    expect(ann.tags).toContainEqual(["buzz-channel", channelId]);
    expect(ann.tags).toContainEqual(["web", "https://github.com/acme/widgets"]);
    expect(ann.tags).toContainEqual(["sync-agent", SYNC]);
    expect(brief.tags).toContainEqual(["p", SYNC]);
    expect(brief.content).toContain("acme/widgets");
    expect(brief.content).toContain("sync agent");
  });

  it("attachChannel preserves existing lane bindings", async () => {
    const relay = new StubRelay();
    await attachChannel(relay as never, signer,
      { ...lane, syncAgent: SYNC, channelId: null }, CHANNEL);
    const [ann] = relay.submitted;
    expect(ann.kind).toBe(30617);
    expect(ann.tags).toContainEqual(["buzz-channel", CHANNEL]);
    expect(ann.tags).toContainEqual(["web", lane.githubUrl!]);
    expect(ann.tags).toContainEqual(["sync-agent", SYNC]);
  });

  it("attachChannel keeps every tag of the newest announcement on the relay", async () => {
    const stale = laneEvent([["buzz-channel", "old"]], 10);
    const current = laneEvent([
      ["buzz-channel", "old"], ["buzz-channel", "dup"], ["description", "fresh"],
      ["maintainers", MAINT, MAINT2], ["clone", "https://example.invalid/widgets.git"],
    ], 20);
    const relay = new StubRelay([stale, current]);
    // the lane object predates the maintainers tag; the relay copy wins
    await attachChannel(relay as never, signer, { ...lane, tags: stale.tags }, CHANNEL);
    const [ann] = relay.submitted;
    expect(ann.tags).toEqual([
      ["d", "widgets"], ["name", "Widgets"], ["buzz-channel", CHANNEL], ["description", "fresh"],
      ["maintainers", MAINT, MAINT2], ["clone", "https://example.invalid/widgets.git"],
    ]);
  });

  it("attachChannel falls back to the lane's raw tags when the relay has none", async () => {
    const relay = new StubRelay();
    await attachChannel(relay as never, signer, {
      ...lane, channelId: null,
      tags: [["d", "widgets"], ["name", "Widgets"], ["maintainers", MAINT], ["relays", "wss://example.invalid"]],
    }, CHANNEL);
    const [ann] = relay.submitted;
    expect(ann.tags).toEqual([
      ["d", "widgets"], ["name", "Widgets"], ["maintainers", MAINT],
      ["relays", "wss://example.invalid"], ["buzz-channel", CHANNEL],
    ]);
  });
});

describe("ux linking helpers", () => {
  it("splitLinkedText only links http/https/buzz schemes", () => {
    const parts = splitLinkedText("see https://example.com/a and buzz:ticket/1 not javascript:alert(1) ftp://x.test");
    expect(parts.filter((p) => p.url)).toEqual([
      { text: "https://example.com/a", url: "https://example.com/a" },
      { text: "buzz:ticket/1", url: "buzz:ticket/1" },
    ]);
    expect(isSafeLinkedUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeLinkedUrl("https://example.com")).toBe(true);
  });

  it("unknownPubkeyLabel uses 8 hex chars", () => {
    expect(unknownPubkeyLabel("a".repeat(64))).toBe(`Unknown (${"a".repeat(8)})`);
    expect(shortId("b".repeat(64))).toBe("b".repeat(8));
    expect(isHex64("c".repeat(64))).toBe(true);
    expect(isHex64("xyz")).toBe(false);
  });

  it("urlAtCaretPosition finds the token under the caret", () => {
    const value = "see https://example.com/pr/21 now";
    const caret = value.indexOf("example") + 3;
    expect(urlAtCaretPosition(value, caret)).toBe("https://example.com/pr/21");
    expect(urlAtCaretPosition("no link here", 3)).toBeNull();
  });

  it("resolvePrLink builds RichardvZyl pull URLs and enforces the owner", () => {
    const lanePr = { githubUrl: "https://github.com/RichardvZyl/widgets", repoId: "widgets" };
    expect(resolvePrLink("21", lanePr)).toEqual({
      url: "https://github.com/RichardvZyl/widgets/pull/21",
      label: "PR #21",
    });
    expect(resolvePrLink("#7", lanePr)).toEqual({
      url: "https://github.com/RichardvZyl/widgets/pull/7",
      label: "PR #7",
    });
    expect(resolvePrLink("https://example.com/x", lanePr)).toEqual({
      url: "https://example.com/x",
      label: "",
    });
    const foreign = resolvePrLink("21", { githubUrl: "https://github.com/acme/widgets", repoId: "widgets" });
    expect(foreign).toHaveProperty("error");
    expect(String((foreign as { error: string }).error)).toContain("RichardvZyl");
    const repoIdLane = resolvePrLink("21", { githubUrl: null, repoId: "widgets" });
    expect(repoIdLane).toEqual({
      url: "https://github.com/RichardvZyl/widgets/pull/21",
      label: "PR #21",
    });
  });

  it("searchDependencyCandidates matches id and title case-insensitively", () => {
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    const candidates = [
      { id: idA, title: "Fix Login", laneName: "Widgets" },
      { id: idB, title: "Refactor billing", laneName: "Payments" },
    ];
    expect(searchDependencyCandidates(candidates, "")).toHaveLength(2);
    expect(searchDependencyCandidates(candidates, idA.slice(0, 8))).toEqual([candidates[0]]);
    expect(searchDependencyCandidates(candidates, "fix login")).toEqual([candidates[0]]);
    expect(searchDependencyCandidates(candidates, "BILLING")).toEqual([candidates[1]]);
  });
});

describe("drag-to-connect dependency handles", () => {
  const idA = "a".repeat(64);
  const idB = "b".repeat(64);
  const idC = "c".repeat(64);

  it("resolves right-to-left as target depends on source (cross-lane)", () => {
    const res = resolveHandleDependency({
      sourceId: idA, sourceSide: "right", targetId: idB, targetSide: "left",
    });
    expect(res).toEqual({ ok: true, link: { dependentId: idB, prerequisiteId: idA } });
  });

  it("resolves left-to-right as source depends on target", () => {
    const res = resolveHandleDependency({
      sourceId: idA, sourceSide: "left", targetId: idB, targetSide: "right",
    });
    expect(res).toEqual({ ok: true, link: { dependentId: idA, prerequisiteId: idB } });
  });

  it("rejects same-side and self connections", () => {
    expect(resolveHandleDependency({
      sourceId: idA, sourceSide: "right", targetId: idB, targetSide: "right",
    }).ok).toBe(false);
    expect(resolveHandleDependency({
      sourceId: idA, sourceSide: "left", targetId: idB, targetSide: "left",
    }).ok).toBe(false);
    const self = resolveHandleDependency({
      sourceId: idA, sourceSide: "right", targetId: idA, targetSide: "left",
    });
    expect(self.ok).toBe(false);
  });

  it("snaps only to opposite-side handles on other cards within 40px", () => {
    const handles = [
      { cardId: idA, side: "right" as const, x: 0, y: 50 },
      { cardId: idB, side: "left" as const, x: 100, y: 50 },
      { cardId: idB, side: "right" as const, x: 200, y: 50 },
    ];
    const nearLeft = findSnapHandle({ x: 108, y: 52 },
      handles, { cardId: idA, side: "right" });
    expect(nearLeft?.cardId).toBe(idB);
    expect(nearLeft?.side).toBe("left");
    const sameSideOnly = findSnapHandle({ x: 199, y: 50 },
      handles, { cardId: idA, side: "right" });
    expect(sameSideOnly).toBeNull();
    const far = findSnapHandle({ x: 0, y: 0 }, handles, { cardId: idA, side: "right" });
    expect(far).toBeNull();
    const ownCard = findSnapHandle({ x: 0, y: 50 },
      handles, { cardId: idA, side: "left" });
    expect(ownCard).toBeNull();
  });

  it("builds a cubic Bezier string path", () => {
    expect(depBezierPath(0, 0, 100, 0)).toBe("M 0 0 C 45 0, 55 0, 100 0");
  });

  it("validates full-board links and detects cross-lane cycles", () => {
    const board = [
      { id: idA, dependencies: [] },
      { id: idB, dependencies: [idA] },
      { id: idC, dependencies: [idB] },
    ];
    expect(canAddDependencyAcrossBoard(idC, idA, board)).toEqual({ ok: true });
    const cycle = canAddDependencyAcrossBoard(idA, idC, board);
    expect(cycle.ok).toBe(false);
    expect(canAddDependencyAcrossBoard(idA, idA, board).ok).toBe(false);
    expect(canAddDependencyAcrossBoard(idB, idA, board).ok).toBe(false);
  });
});

describe("project grouping overlay (buzz-board-project)", () => {
  const projectEvent = (pubkey: string, created_at: number, lane: string, name: string) =>
    ev(1985, pubkey, created_at, [
      ["L", PROJECT_NAMESPACE],
      ["l", "project", PROJECT_NAMESPACE],
      ["a", lane],
      ["project", name],
    ], name);

  const laneOf = (repoId: string, project?: string | null, tags: string[][] = []): Lane => ({
    address: `30617:${OWNER}:${repoId}`,
    owner: OWNER,
    repoId,
    name: repoId,
    description: "",
    channelId: null,
    githubUrl: null,
    syncAgent: null,
    maintainers: [],
    tags,
    ...(project === undefined ? {} : { project }),
  });

  it("sanitizes project names (trims, collapses, rejects overlong)", () => {
    expect(sanitizeProjectName("  Buzz  Board ")).toBe("Buzz Board");
    expect(sanitizeProjectName("   ")).toBe("");
    expect(sanitizeProjectName(null)).toBe("");
    expect(() => sanitizeProjectName("x".repeat(81))).toThrow();
  });

  it("resolves the latest authorized project overlay and ignores strangers", () => {
    const laneAddr = `30617:${OWNER}:widgets`;
    const events = [
      projectEvent(OWNER, 10, laneAddr, "Apollo"),
      projectEvent(STRANGER, 20, laneAddr, "Hijacked"),
      projectEvent(OWNER, 30, laneAddr, "Zephyr"),
    ];
    expect(resolveLaneProject(events, laneAddr, new Set([OWNER]))).toBe("Zephyr");
    expect(resolveLaneProject(events, laneAddr, new Set([STRANGER]))).toBe("Hijacked");
  });

  it("treats an empty project overlay as removal", () => {
    const laneAddr = `30617:${OWNER}:widgets`;
    const events = [
      projectEvent(OWNER, 10, laneAddr, "Apollo"),
      projectEvent(OWNER, 20, laneAddr, "   "),
    ];
    expect(resolveLaneProject(events, laneAddr, new Set([OWNER]))).toBe("");
  });

  it("derives project from overlay first, then lane metadata", () => {
    const laneAddr = `30617:${OWNER}:widgets`;
    const lane = laneOf("widgets", undefined, [["project", "Meta boards"]]);
    expect(deriveLaneProject([], lane)).toBe("Meta boards");
    expect(deriveLaneProject(
      [projectEvent(OWNER, 10, laneAddr, "Overlay wins")], lane,
    )).toBe("Overlay wins");
    expect(deriveLaneProject(
      [projectEvent(OWNER, 10, laneAddr, "   ")], lane,
    )).toBe("Meta boards");
  });

  it("groups lanes by project with Ungrouped last", () => {
    const groups = groupLanesByProject([
      laneOf("c", null),
      laneOf("a", "Zephyr"),
      laneOf("b", "apollo"),
      laneOf("d", "Apollo"),
    ]);
    expect(groups.map((g) => g.project)).toEqual(["apollo", "Zephyr", null]);
    expect(groups[0].lanes.map((l) => l.repoId)).toEqual(["b", "d"]);
    expect(groups[2].lanes.map((l) => l.repoId)).toEqual(["c"]);
  });

  it("prefers relay.command lane.setProject and falls back to an overlay note", async () => {
    const lane = laneOf("widgets");
    const commanded: { operation: string; input: Record<string, unknown> }[] = [];
    const relayWithCommand = { command: async (operation: string, input: Record<string, unknown>) => {
      commanded.push({ operation, input });
    } } as never;
    const viaCommand = await setLaneProject(relayWithCommand, signer, lane, "  Apollo  ");
    expect(viaCommand).toBe("Apollo");
    expect(commanded).toEqual([
      { operation: "lane.setProject", input: { lane: lane.address, project: "Apollo" } },
    ]);

    const relayFallback = new StubRelay([]);
    const viaFallback = await setLaneProject(relayFallback as never, signer, lane, "Zephyr");
    expect(viaFallback).toBe("Zephyr");
    expect(relayFallback.submitted).toHaveLength(1);
    expect(relayFallback.submitted[0].kind).toBe(1985);
    expect(relayFallback.submitted[0].tags).toContainEqual(["L", PROJECT_NAMESPACE]);
    expect(relayFallback.submitted[0].tags).toContainEqual(["a", lane.address]);
    expect(relayFallback.submitted[0].tags).toContainEqual(["project", "Zephyr"]);
  });

  it("projects lanes during fetchBoard from overlay events", async () => {
    const laneAddr = `30617:${OWNER}:widgets`;
    const { data } = await boardWith([
      laneEvent([["web", "https://github.com/example/widgets"]]),
      projectEvent(OWNER, 20, laneAddr, "Apollo"),
    ]);
    expect(data.lanes.find((l) => l.address === laneAddr)?.project).toBe("Apollo");
  });
});
