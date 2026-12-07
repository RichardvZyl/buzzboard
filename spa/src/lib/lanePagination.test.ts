import { describe, expect, it } from "vitest";
import { cardOrder, type Card } from "./board.ts";
import {
  BACKLOG_PAGE_LIMIT,
  LANE_OTHER_LIMIT,
  paginateLaneCards,
} from "./lanePagination.ts";

let seq = 0;
const mk = (over: Partial<Card> = {}): Card => {
  const n = seq++;
  return {
    id: `card-${String(n).padStart(4, "0")}`,
    subject: `Card ${n}`,
    body: "",
    labels: [],
    author: "author",
    createdAt: n,
    updatedAt: n,
    column: "backlog",
    blocked: false,
    rank: null,
    assignee: null,
    threadLink: null,
    githubIssueUrl: null,
    notifications: [],
    ...over,
  } as Card;
};

describe("lanePagination", () => {
  it("orders unranked oldest-first and keeps explicit rank first", () => {
    seq = 0;
    const cards = [mk({ createdAt: 30 }), mk({ createdAt: 10 }), mk({ createdAt: 20, rank: "a" })];
    const sorted = [...cards].sort(cardOrder);
    expect(sorted[0].rank).toBe("a");
    expect(sorted.slice(1).map((c) => c.createdAt)).toEqual([10, 30]);
    const lane = paginateLaneCards(cards);
    expect(lane.backlogVisible[0].rank).toBe("a");
    expect(lane.backlogVisible.slice(1).map((c) => c.createdAt)).toEqual([10, 30]);
  });

  it("paginates Backlog independently at 20 items per page", () => {
    seq = 0;
    const cards = Array.from({ length: 45 }, (_, i) => mk({ createdAt: i, column: "backlog" }));
    expect(BACKLOG_PAGE_LIMIT).toBe(20);
    const p0 = paginateLaneCards(cards, { backlogPage: 0 });
    expect(p0.backlogTotal).toBe(45);
    expect(p0.backlogTotalPages).toBe(3);
    expect(p0.backlogVisible).toHaveLength(20);
    expect(p0.backlogVisible[0].createdAt).toBe(0);
    const p2 = paginateLaneCards(cards, { backlogPage: 2 });
    expect(p2.backlogPage).toBe(2);
    expect(p2.backlogVisible).toHaveLength(5);
    expect(p2.backlogVisible[0].createdAt).toBe(40);
    // Other stream stays independent.
    expect(p2.otherVisible).toHaveLength(0);
    expect(p2.otherTotalPages).toBe(1);
  });

  it("archives oldest done cards when non-backlog exceeds 30", () => {
    seq = 0;
    const done = Array.from({ length: 20 }, (_, i) =>
      mk({ createdAt: i, columnChangedAt: 100 + i, updatedAt: 100 + i, column: "done" }));
    const progress = Array.from({ length: 15 }, (_, i) =>
      mk({ createdAt: 1000 + i, column: "in_progress" }));
    const lane = paginateLaneCards([...done, ...progress]);
    expect(LANE_OTHER_LIMIT).toBe(30);
    // 35 non-backlog cards -> archive oldest 5 done cards.
    expect(lane.archivedDone).toHaveLength(5);
    expect(lane.archivedDone.map((c) => c.columnChangedAt)).toEqual([100, 101, 102, 103, 104]);
    expect(lane.otherVisible).toHaveLength(30);
    expect(lane.otherTotal).toBe(30);
    // Remaining done are the newest 15.
    expect(lane.otherVisible.filter((c) => c.column === "done")).toHaveLength(15);
  });

  it("paginates non-backlog at 30 per page when done is empty", () => {
    seq = 0;
    const cards = Array.from({ length: 65 }, (_, i) => mk({ createdAt: i, column: "in_progress" }));
    const p0 = paginateLaneCards(cards, { otherPage: 0 });
    expect(p0.archivedDone).toHaveLength(0);
    expect(p0.otherTotal).toBe(65);
    expect(p0.otherTotalPages).toBe(3);
    expect(p0.otherVisible).toHaveLength(30);
    const p2 = paginateLaneCards(cards, { otherPage: 2 });
    expect(p2.otherPage).toBe(2);
    expect(p2.otherVisible).toHaveLength(5);
    expect(p2.otherVisible[0].createdAt).toBe(60);
  });

  it("clamps pages and excludes closed cards", () => {
    seq = 0;
    const cards = [
      ...Array.from({ length: 25 }, (_, i) => mk({ createdAt: i, column: "backlog" })),
      ...Array.from({ length: 5 }, (_, i) => mk({ createdAt: 100 + i, column: "closed" })),
    ];
    const high = paginateLaneCards(cards, { backlogPage: 99, otherPage: 99 });
    expect(high.backlogPage).toBe(1);
    expect(high.backlogTotal).toBe(25);
    expect(high.backlogVisible).toHaveLength(5);
    expect(high.otherPage).toBe(0);
    expect(high.otherTotal).toBe(0);
    const neg = paginateLaneCards(cards, { backlogPage: -5 });
    expect(neg.backlogPage).toBe(0);
    expect(neg.backlogVisible).toHaveLength(20);
    // Blocked cards with unmet dependencies join the non-backlog stream.
    seq = 0;
    const blocked = mk({ column: "backlog", unmetDependencies: ["card-x"] });
    const lane = paginateLaneCards([blocked]);
    expect(lane.backlogTotal).toBe(0);
    expect(lane.otherTotal).toBe(1);
  });
});
