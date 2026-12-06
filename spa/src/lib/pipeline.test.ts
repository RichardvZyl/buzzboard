import { describe, expect, it, vi } from "vitest";
import {
  deriveForkSyncState,
  FORK_STATUS_NAMESPACE,
  PIPELINE_PINS_NAMESPACE,
  PIPELINE_STAGES,
  resolveForkStatus,
  resolvePipelinePins,
  sanitizePipelinePins,
  wouldCreateCycle,
} from "./pipeline.ts";
import { setLanePipelinePins, syncLaneFork, toggleCardDependency, type Card, type Lane } from "./board.ts";
import type { SignedEvent } from "./nostr.ts";

const OWNER = "aa".repeat(32);
const MAINTAINER = "bb".repeat(32);
const STRANGER = "cc".repeat(32);
const LANE_ADDR = `30617:${OWNER}:payments`;

const ev = (
  pubkey: string,
  created_at: number,
  tags: string[][],
  content: string,
  id = `${created_at}`.padStart(64, "0"),
): SignedEvent => ({ id, kind: 1985, pubkey, created_at, tags, content, sig: "0".repeat(128) });

describe("pipeline pins", () => {
  it("keeps fixed 6 stages and strips any model/provider/effort fields", () => {
    expect(PIPELINE_STAGES).toEqual(["triage", "plan", "implement", "review", "qa", "integrate"]);
    const clean = sanitizePipelinePins({
      implement: { agent: "claude", tier: "deep", model: "claude-opus", provider: "anthropic", effort: "high" },
      review: { agent: "cline", tier: "invalid-tier" },
      bogus: { agent: "x", tier: "fast" },
    });
    expect(clean).toEqual({
      implement: { agent: "claude", tier: "deep" },
      review: { agent: "cline", tier: "standard" },
    });
    const impl = clean.implement as unknown as Record<string, unknown>;
    expect(impl.model).toBeUndefined();
    expect(impl.provider).toBeUndefined();
    expect(impl.effort).toBeUndefined();
  });

  it("resolves latest authorized pipeline pins and ignores unauthorized events", () => {
    const priv = new Set([OWNER, MAINTAINER]);
    const events: SignedEvent[] = [
      ev(OWNER, 100, [["L", PIPELINE_PINS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        pins: { triage: { agent: "bumble", tier: "fast" } },
      }), "1".repeat(64)),
      ev(MAINTAINER, 200, [["L", PIPELINE_PINS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        pins: { implement: { agent: "honey", tier: "deep", model: "forbidden" } },
      }), "2".repeat(64)),
      ev(STRANGER, 300, [["L", PIPELINE_PINS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        pins: { qa: { agent: "attacker", tier: "fast" } },
      }), "3".repeat(64)),
    ];
    expect(resolvePipelinePins(events, LANE_ADDR, priv)).toEqual({
      implement: { agent: "honey", tier: "deep" },
    });
  });
});

describe("fork status", () => {
  it("derives in-sync, ahead, behind, diverged, and unknown states", () => {
    expect(deriveForkSyncState(0, 0)).toBe("in-sync");
    expect(deriveForkSyncState(3, 0)).toBe("ahead");
    expect(deriveForkSyncState(0, 2)).toBe("behind");
    expect(deriveForkSyncState(3, 2)).toBe("diverged");
    expect(deriveForkSyncState(-1, 0)).toBe("unknown");
    expect(deriveForkSyncState(Number.NaN, 0)).toBe("unknown");
    expect(deriveForkSyncState(0, Number.POSITIVE_INFINITY)).toBe("unknown");
  });

  it("accepts mixed-case privileged pubkeys", () => {
    const priv = new Set([OWNER.toUpperCase(), MAINTAINER.toUpperCase()]);
    const events: SignedEvent[] = [
      ev(OWNER, 100, [["L", PIPELINE_PINS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        pins: { triage: { agent: "bumble", tier: "fast" } },
      }), "1".repeat(64)),
    ];
    expect(resolvePipelinePins(events, LANE_ADDR, priv)).toEqual({
      triage: { agent: "bumble", tier: "fast" },
    });
    const forkPriv = new Set([OWNER.toUpperCase()]);
    const forkEvents: SignedEvent[] = [
      ev(OWNER, 200, [["L", FORK_STATUS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        ahead: 1, behind: 0, state: "ahead",
      })),
    ];
    expect(resolveForkStatus(forkEvents, LANE_ADDR, forkPriv)).toMatchObject({
      ahead: 1, behind: 0, state: "ahead",
    });
  });

  it("resolves latest authorized fork status event", () => {
    const priv = new Set([OWNER]);
    const events: SignedEvent[] = [
      ev(OWNER, 500, [["L", FORK_STATUS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        upstreamUrl: "https://github.com/upstream/payments",
        upstreamRef: "main",
        defaultRef: "main",
        forkRef: "fully-merged",
        ahead: 3,
        behind: 2,
        exceptionsNote: "Custom ledger guard",
        leg1PrUrl: "https://github.com/acme/payments/pull/99",
      })),
    ];
    const status = resolveForkStatus(events, LANE_ADDR, priv);
    expect(status).toMatchObject({
      ahead: 3,
      behind: 2,
      state: "diverged",
      exceptionsNote: "Custom ledger guard",
      leg1PrUrl: "https://github.com/acme/payments/pull/99",
    });
  });

  it("ignores inconsistent raw.state and always derives from ahead/behind", () => {
    const priv = new Set([OWNER]);
    const events: SignedEvent[] = [
      ev(OWNER, 600, [["L", FORK_STATUS_NAMESPACE], ["a", LANE_ADDR]], JSON.stringify({
        ahead: 3, behind: 2, state: "in-sync",
      })),
    ];
    const status = resolveForkStatus(events, LANE_ADDR, priv);
    expect(status).toMatchObject({ ahead: 3, behind: 2, state: "diverged" });
  });

  it("maps non-finite/negative counts to unknown instead of clamping to 0", () => {
    const priv = new Set([OWNER]);
    for (const content of [
      JSON.stringify({ ahead: -1, behind: 0, state: "behind" }),
      JSON.stringify({ ahead: Number.NaN, behind: 0 }),
      JSON.stringify({ ahead: "3", behind: 0 }),
      JSON.stringify({ ahead: Number.POSITIVE_INFINITY, behind: 0 }),
    ]) {
      const status = resolveForkStatus(
        [ev(OWNER, 700, [["L", FORK_STATUS_NAMESPACE], ["a", LANE_ADDR]], content)],
        LANE_ADDR,
        priv,
      );
      expect(status?.state).toBe("unknown");
      expect(status?.ahead).toBe(0);
      expect(status?.behind).toBe(0);
    }
  });
});

describe("dependency cycle detection & managed commands", () => {
  const mkCard = (id: string, dependencies: string[] = []): Card => ({
    id,
    subject: id,
    body: "",
    labels: [],
    author: OWNER,
    createdAt: 1,
    updatedAt: 1,
    dependencies,
    column: "backlog",
    blocked: false,
    rank: "i",
    assignee: null,
    threadLink: null,
    githubIssueUrl: null,
    notifications: [],
  });

  it("detects self-cycles, direct 2-node cycles, and transitive 3-node cycles", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const c = "c".repeat(64);
    const cards = [mkCard(a, []), mkCard(b, [a]), mkCard(c, [b])];

    expect(wouldCreateCycle(a, a, cards)).toBe(true);
    expect(wouldCreateCycle(a, b, cards)).toBe(true);
    expect(wouldCreateCycle(a, c, cards)).toBe(true);
    expect(wouldCreateCycle(c, a, cards)).toBe(false);
  });

  it("sends managed commands for setLanePipelinePins, syncLaneFork, and toggleCardDependency", async () => {
    const command = vi.fn().mockResolvedValue(undefined);
    const relay = { query: vi.fn(), submit: vi.fn(), command };
    const signer = { pubkey: OWNER, signEvent: vi.fn() };
    const lane: Lane = {
      address: LANE_ADDR,
      owner: OWNER,
      repoId: "payments",
      name: "Payments",
      description: "",
      channelId: null,
      githubUrl: null,
      syncAgent: null,
      maintainers: [],
      tags: [],
    };

    await setLanePipelinePins(relay as never, signer as never, lane, {
      implement: { agent: MAINTAINER, tier: "deep" },
    });
    expect(command).toHaveBeenCalledWith("lane.setPipelinePins", {
      lane: LANE_ADDR,
      pins: { implement: { agent: MAINTAINER, tier: "deep" } },
    });

    await syncLaneFork(relay as never, signer as never, lane, "auto");
    expect(command).toHaveBeenCalledWith("lane.syncFork", {
      lane: LANE_ADDR,
      strategy: "auto",
    });

    const c1 = mkCard("1".repeat(64));
    const c2 = mkCard("2".repeat(64));
    const res = await toggleCardDependency(relay as never, signer as never, lane, c2, c1.id, [c1, c2]);
    expect(res).toBe("added");
    expect(command).toHaveBeenCalledWith("ticket.dependencies", {
      ticketId: c2.id,
      dependencies: [c1.id],
    });
  });

  it("syncLaneFork fails closed without relay.command unless explicit demo", async () => {
    const signer = { pubkey: OWNER, signEvent: vi.fn() };
    const lane: Lane = {
      address: LANE_ADDR,
      owner: OWNER,
      repoId: "payments",
      name: "Payments",
      description: "",
      channelId: null,
      githubUrl: null,
      syncAgent: null,
      maintainers: [],
      tags: [],
      forkStatus: { ahead: 3, behind: 2, state: "diverged" },
    };

    const relayNoCommand = { query: vi.fn(), submit: vi.fn(), command: undefined };
    await expect(
      syncLaneFork(relayNoCommand as never, signer as never, lane, "auto"),
    ).rejects.toThrow(/managed board commands/);
    expect(relayNoCommand.submit).not.toHaveBeenCalled();

    const demoRelay = { query: vi.fn(), submit: vi.fn(), command: undefined };
    const demoSigner = {
      pubkey: OWNER,
      signEvent: vi.fn().mockReturnValue({ id: "0".repeat(64), kind: 1985 }),
    };
    await syncLaneFork(demoRelay as never, demoSigner as never, lane, "auto", { demo: true });
    expect(demoRelay.submit).toHaveBeenCalledTimes(1);
    // Demo path preserves the projected counts — it must not forge an
    // ahead:0/behind:0/state:in-sync status that would mask real divergence.
    const submittedContent = JSON.parse(demoSigner.signEvent.mock.calls[0][2] as string) as {
      ahead?: number; behind?: number; state?: string;
    };
    expect(submittedContent.ahead).toBe(3);
    expect(submittedContent.behind).toBe(2);
    expect(submittedContent.state).toBe("diverged");
  });

  it("setLanePipelinePins fails closed without relay.command unless explicit demo", async () => {
    const signer = { pubkey: OWNER, signEvent: vi.fn() };
    const lane: Lane = {
      address: LANE_ADDR,
      owner: OWNER,
      repoId: "payments",
      name: "Payments",
      description: "",
      channelId: null,
      githubUrl: null,
      syncAgent: null,
      maintainers: [],
      tags: [],
    };
    const pins = { implement: { agent: MAINTAINER, tier: "deep" as const } };

    const relayNoCommand = { query: vi.fn(), submit: vi.fn(), command: undefined };
    await expect(
      setLanePipelinePins(relayNoCommand as never, signer as never, lane, pins),
    ).rejects.toThrow(/managed \/board\/commands ingress/);
    expect(relayNoCommand.submit).not.toHaveBeenCalled();

    const demoRelay = { query: vi.fn(), submit: vi.fn(), command: undefined };
    const demoSigner = {
      pubkey: OWNER,
      signEvent: vi.fn().mockReturnValue({ id: "0".repeat(64), kind: 1985 }),
    };
    await setLanePipelinePins(demoRelay as never, demoSigner as never, lane, pins, { demo: true });
    expect(demoRelay.submit).toHaveBeenCalledTimes(1);
  });
});