// Per-lane ticket limits and independent Backlog vs non-Backlog pagination.
// Public-safe: no PII, only generic card fields.
import { cardOrder, type Card } from "./board.ts";

export const BACKLOG_PAGE_LIMIT = 20;
export const LANE_OTHER_LIMIT = 30;

export interface LanePagination {
  backlogVisible: Card[];
  backlogTotal: number;
  backlogPage: number;
  backlogTotalPages: number;
  otherVisible: Card[];
  otherTotal: number;
  otherPage: number;
  otherTotalPages: number;
  archivedDone: Card[];
}

const doneTime = (c: Card): number =>
  c.columnChangedAt ?? c.updatedAt ?? c.createdAt;

function clampPage(page: number, totalPages: number): number {
  const max = Math.max(0, totalPages - 1);
  if (!Number.isFinite(page)) return 0;
  const p = Math.floor(page);
  if (p < 0) return 0;
  if (p > max) return max;
  return p;
}

export function paginateLaneCards(
  cards: Card[],
  opts: { backlogPage?: number; otherPage?: number } = {},
): LanePagination {
  const open = (cards ?? []).filter((c) => c.column !== "closed");
  const backlogCards = open
    .filter((c) => c.column === "backlog" && !c.unmetDependencies?.length)
    .sort(cardOrder);
  const otherCards = open
    .filter((c) => !(c.column === "backlog" && !c.unmetDependencies?.length))
    .sort(cardOrder);

  const backlogTotal = backlogCards.length;
  const backlogTotalPages = Math.max(1, Math.ceil(backlogTotal / BACKLOG_PAGE_LIMIT));
  const backlogPage = clampPage(opts.backlogPage ?? 0, backlogTotalPages);
  const backlogVisible = backlogCards.slice(
    backlogPage * BACKLOG_PAGE_LIMIT,
    backlogPage * BACKLOG_PAGE_LIMIT + BACKLOG_PAGE_LIMIT,
  );

  if (otherCards.length <= LANE_OTHER_LIMIT) {
    return {
      backlogVisible,
      backlogTotal,
      backlogPage,
      backlogTotalPages,
      otherVisible: [...otherCards],
      otherTotal: otherCards.length,
      otherPage: 0,
      otherTotalPages: 1,
      archivedDone: [],
    };
  }

  const doneCards = otherCards.filter(
    (c) => c.column === "done" && !c.unmetDependencies?.length,
  );
  const doneOldestFirst = [...doneCards].sort(
    (a, b) =>
      doneTime(a) - doneTime(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
  const archiveCount = Math.min(doneCards.length, otherCards.length - LANE_OTHER_LIMIT);
  const archivedDone = doneOldestFirst.slice(0, archiveCount);
  const archivedIds = new Set(archivedDone.map((c) => c.id));
  const remainingOther = otherCards.filter((c) => !archivedIds.has(c.id));

  const otherTotal = remainingOther.length;
  const otherTotalPages = Math.max(1, Math.ceil(otherTotal / LANE_OTHER_LIMIT));
  const otherPage = clampPage(opts.otherPage ?? 0, otherTotalPages);
  const otherVisible = remainingOther.slice(
    otherPage * LANE_OTHER_LIMIT,
    otherPage * LANE_OTHER_LIMIT + LANE_OTHER_LIMIT,
  );

  return {
    backlogVisible,
    backlogTotal,
    backlogPage,
    backlogTotalPages,
    otherVisible,
    otherTotal,
    otherPage,
    otherTotalPages,
    archivedDone,
  };
}
