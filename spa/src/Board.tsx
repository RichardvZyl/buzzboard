import { useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from "react";
import { COLUMNS, COLUMN_LABELS, type Column } from "./lib/kinds";
import {
  addBoardLinkToCanvas, branchUrl, githubSlug, laneBoardUrl, moveCard, resolveHandleDependency,
  PIPELINE_STAGES, PIPELINE_STAGE_LABELS, ROUTING_TIER_LABELS,
  saveCardDependencies, setLaneProject, syncLaneFork, toggleCardDependency, unknownPubkeyLabel,
  groupLanesByProject,
  type Agent, type BoardData, type Card, type ForkStatus, type Lane,
} from "./lib/board";
import { readCollapsedLanes, writeCollapsedLanes } from "./lib/collapsedLanes";
import { BACKLOG_PAGE_LIMIT, paginateLaneCards } from "./lib/lanePagination";
import { rankBetween } from "./lib/rank";

import {
  AlertIcon, BotIcon, CheckIcon, ChevronRightIcon, ClipboardIcon, GithubIcon, MessageIcon, PlusIcon,
  SearchIcon, TrashIcon, XIcon,
} from "./Icons";
import type { Signer } from "./lib/nostr";
import type { Relay } from "./lib/relay";
import {
  CardModal, DemoThreadModal, NewCardModal, NewLaneModal, AttachChannelModal, DeleteLaneModal,
  PipelinePinsModal,
} from "./Modals";
import { DependencyOverlay } from "./DependencyOverlay";

export interface Session {
  relay: Relay;
  signer: Signer;
  demo?: boolean;
}

const STALE_AFTER_SECONDS = 12 * 60 * 60;

function formatElapsed(seconds: number) {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes % 60}m`;
}

type Modal =
  | { kind: "none" }
  | { kind: "card"; card: Card; lane: Lane }
  | { kind: "new-card"; lane: Lane; spinFrom?: Card }
  | { kind: "new-lane" }
  | { kind: "attach-channel"; lane: Lane }
  | { kind: "delete-lane"; lane: Lane }
  | { kind: "pipeline-pins"; lane: Lane }
  | { kind: "demo-thread"; card: Card };

export function Board({ data, session, refresh, busyRef, optimisticMove }: {
  data: BoardData;
  session: Session;
  refresh: () => Promise<void>;
  busyRef: MutableRefObject<boolean>;
  optimisticMove: (lane: string, cardId: string, column: Column, rank: string) => void;
}) {
  const [modal, setModalState] = useState<Modal>({ kind: "none" });
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const now = Math.floor(Date.now() / 1000);
  // Presentation only: keep stable lane identities across filtering, refreshes, and reloads.
  const [collapsedLanes, setCollapsedLanes] = useState<Set<string>>(() => readCollapsedLanes());
  // Per-lane independent Backlog vs non-Backlog pagination and archived-done toggle.
  const [backlogPages, setBacklogPages] = useState<Record<string, number>>({});
  const [otherPages, setOtherPages] = useState<Record<string, number>>({});
  const [showArchivedDone, setShowArchivedDone] = useState<Record<string, boolean>>({});
  const boardId = useId();
  const [showArchive, setShowArchive] = useState(false);
  const [closedView, setClosedView] = useState(() => window.location.hash === "#closed");
  useEffect(() => {
    const syncView = () => setClosedView(window.location.hash === "#closed");
    window.addEventListener("hashchange", syncView);
    return () => window.removeEventListener("hashchange", syncView);
  }, []);
  const closedTickets = closedView ? data.lanes.flatMap((lane) =>
    (data.cards.get(lane.address) ?? []).filter((card) => card.column === "closed")
      .map((card) => ({ card, lane })),
  ).sort((a, b) => (b.card.columnChangedAt ?? b.card.updatedAt) - (a.card.columnChangedAt ?? a.card.updatedAt)
    || a.card.id.localeCompare(b.card.id)) : [];
  const [linkMode, setLinkMode] = useState(false);
  const [linkSource, setLinkSource] = useState<{ cardId: string; laneAddress: string } | null>(null);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);
  const [syncingLane, setSyncingLane] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const dragging = useRef<{ cardId: string; lane: string } | null>(null);
  const [boardNode, setBoardNode] = useState<HTMLDivElement | null>(null);
  // Stable callback ref per lane: the same function identity is returned for a
  // given lane address across renders. The dependency overlay is mounted once
  // at the board root so SVG strings span every swimlane.
  const getLaneGridRef = (_address: string): ((el: HTMLDivElement | null) => void) => {
    return () => undefined;
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName);
      if (e.key === "/" && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape") {
        if (linkSource || linkMode) {
          setLinkSource(null);
          setLinkMode(false);
          setLinkNotice(null);
        } else if (e.target === searchRef.current) {
          setQuery("");
          searchRef.current?.blur();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [linkSource, linkMode]);

  function setCollapsed(update: (previous: Set<string>) => Set<string>) {
    setCollapsedLanes((previous) => {
      const next = update(previous);
      writeCollapsedLanes(next);
      return next;
    });
  }

  const setModal = (m: Modal) => {
    busyRef.current = m.kind !== "none";
    setModalState(m);
  };

  const nameOf = (pk: string | null | undefined): string => {
    if (!pk) return "";
    return data.names.get(pk.toLowerCase()) ?? unknownPubkeyLabel(pk);
  };

  const q = query.trim().toLowerCase();
  const laneMatches = (lane: Lane): boolean => {
    if (!q) return true;
    if ([lane.name, lane.repoId, lane.description].some((s) => s.toLowerCase().includes(q))) {
      return true;
    }
    return (data.cards.get(lane.address) ?? []).some(
      (c) =>
        c.subject.toLowerCase().includes(q) ||
        c.labels.some((l) => l.toLowerCase().includes(q)) ||
        (c.assignee ? nameOf(c.assignee).toLowerCase().includes(q) : false),
    );
  };
  const visibleLanes = data.lanes
    .filter((lane) => showArchive || !lane.hidden)
    .filter(laneMatches);
  const hiddenCount = data.lanes.filter((l) => l.hidden).length;

  // Project section grouping (named sections first, Ungrouped last).
  const knownProjects = useMemo(() => {
    const seen = new Set<string>();
    for (const lane of data.lanes) {
      const p = (lane.project ?? "").trim();
      if (p) seen.add(p);
    }
    return [...seen].sort((a, b) =>
      a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
  }, [data.lanes]);
  const projectGroups = useMemo(
    () => groupLanesByProject(visibleLanes),
    [visibleLanes],
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
  const [projectErrors, setProjectErrors] = useState<Record<string, string>>({});
  const [projectSaving, setProjectSaving] = useState<string | null>(null);

  /** Save the lane project, then link the repo into that GitHub ProjectsV2 board. */
  async function handleSaveProject(lane: Lane, project: string | null) {
    setProjectSaving(lane.address);
    setProjectErrors((prev) => {
      if (!prev[lane.address]) return prev;
      const next = { ...prev };
      delete next[lane.address];
      return next;
    });
    try {
      const clean = await setLaneProject(session.relay, session.signer, lane, project, { demo: session.demo });
      lane.project = clean;
      const slug = lane.githubUrl ? githubSlug(lane.githubUrl) : lane.repoId;
      if (clean && slug) {
        try {
          const resp = await fetch("/api/projects/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ project: clean, repo: slug }),
          });
          if (!resp.ok) {
            const text = (await resp.text()).slice(0, 500);
            throw new Error(text || `project sync failed (HTTP ${resp.status})`);
          }
        } catch (err) {
          // Keep the local board grouping; surface the sync note (e.g. missing gh scope).
          setProjectErrors((prev) => ({ ...prev, [lane.address]: String(err) }));
        }
      }
      await refresh();
    } catch (err) {
      setProjectErrors((prev) => ({ ...prev, [lane.address]: String(err) }));
    } finally {
      setProjectSaving(null);
    }
  }

  function toggleLane(address: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(address)) next.delete(address);
      else next.add(address);
      return next;
    });
  }

  function newCard(lane: Lane) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      next.delete(lane.address);
      return next;
    });
    setModal({ kind: "new-card", lane });
  }

  function onDrop(lane: Lane, column: Column, e: React.DragEvent) {
    e.preventDefault();
    setDropTarget(null);
    const drag = dragging.current;
    dragging.current = null;
    if (!drag || drag.lane !== lane.address) { busyRef.current = false; return; }
    const all = data.cards.get(lane.address) ?? [];
    const card = all.find((c) => c.id === drag.cardId);
    if (!card || card.unmetDependencies?.length) { busyRef.current = false; return; }

    // insertion index from pointer position among the visible cards
    const cell = e.currentTarget as HTMLElement;
    const others = [...cell.querySelectorAll<HTMLElement>("[data-card]")]
      .filter((el) => el.dataset.card !== card.id);
    let visibleIndex = others.length;
    for (let i = 0; i < others.length; i++) {
      const rect = others[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) { visibleIndex = i; break; }
    }
    // Page-relative insert -> global index so page 1+ of Backlog reorders accurately.
    const targetFull = all.filter((c) => c.column === column && !c.unmetDependencies?.length && c.id !== card.id);
    let index = visibleIndex;
    if (column === "backlog") {
      const pageBase = (backlogPages[lane.address] ?? 0) * BACKLOG_PAGE_LIMIT;
      const visibleIds = others.map((el) => el.dataset.card);
      const globalPositions = visibleIds
        .map((id) => targetFull.findIndex((c) => c.id === id))
        .filter((pos) => pos >= 0);
      if (globalPositions.length > 0) {
        if (visibleIndex <= 0) index = globalPositions[0];
        else if (visibleIndex >= globalPositions.length) index = globalPositions[globalPositions.length - 1] + 1;
        else index = globalPositions[visibleIndex];
      } else {
        index = Math.min(pageBase + visibleIndex, targetFull.length);
      }
    }
    const target = targetFull;
    const visualBefore = index > 0 ? target[index - 1] ?? null : null;
    const visualAfter = index < target.length ? target[index] ?? null : null;
    // Ranked anchors + unranked prefix (for direct/demo fallback when dropping among unranked cards)
    const before = target.slice(0, index).reverse().find((c) => c.rank !== null) ?? null;
    const after = target.slice(index).find((c) => c.rank !== null) ?? null;
    const unrankedPrefix = target.slice(0, index).filter((c) => c.rank === null);

    // move locally right now; publish + reconcile in the background
    const rank = rankBetween(before?.rank ?? "", after?.rank ?? "");
    if (session.demo) optimisticMove(lane.address, card.id, column, rank);
    busyRef.current = true; // hold off polling until the relay has the event
    const neighbors = typeof session.relay.command === "function"
      ? { before: visualBefore, after: visualAfter }
      : { before, after, unrankedPrefix };
    moveCard(session.relay, session.signer, lane, card, column, neighbors)
      .then(() => refresh())
      .catch((err) => { alert(String(err)); return refresh(); })
      .finally(() => { busyRef.current = modal.kind !== "none"; });
  }

  function selectLinkCard(lane: Lane, card: Card) {
    if (linkBusy) {
      setLinkNotice("Saving dependency…");
      return;
    }
    if (!linkSource) {
      setLinkSource({ cardId: card.id, laneAddress: lane.address });
      setLinkNotice(`Selected prerequisite "${card.subject}". Click dependent card.`);
      return;
    }
    if (linkSource.cardId === card.id) {
      setLinkSource(null);
      setLinkNotice(null);
      return;
    }
    const boardCards = [...data.cards.values()].flat();
    const prereqId = linkSource.cardId;
    setLinkSource(null);
    setLinkBusy(true);
    setLinkNotice("Saving dependency…");
    toggleCardDependency(session.relay, session.signer, lane, card, prereqId, boardCards)
      .then((res) => {
        setLinkNotice(res === "added" ? "Dependency linked." : "Dependency unlinked.");
        return refresh();
      })
      .catch((err) => setLinkNotice(err instanceof Error ? err.message : String(err)))
      .finally(() => setLinkBusy(false));
  }

  const allBoardCards = [...data.cards.values()].flat();

  async function handleDragConnect(drag: {
    sourceId: string;
    sourceSide: "left" | "right";
    targetId: string;
    targetSide: "left" | "right";
  }) {
    const resolved = resolveHandleDependency(drag);
    if (!resolved.ok) {
      setLinkNotice(resolved.error);
      return;
    }
    const dependent = allBoardCards.find((c) => c.id === resolved.link.dependentId);
    if (!dependent) {
      setLinkNotice("The dependent card is not on this board.");
      return;
    }
    const lane = data.lanes.find((l) =>
      (data.cards.get(l.address) ?? []).some((c) => c.id === dependent.id));
    if (!lane) {
      setLinkNotice("The dependent card is not on this board.");
      return;
    }
    const prerequisite = allBoardCards.find((c) => c.id === resolved.link.prerequisiteId);
    if (!prerequisite) {
      setLinkNotice("The prerequisite card is not on this board.");
      return;
    }
    if (linkBusy) {
      setLinkNotice("Saving dependency…");
      return;
    }
    setLinkBusy(true);
    setLinkNotice("Saving dependency…");
    try {
      const next = [...(dependent.dependencies ?? [])];
      if (!next.includes(prerequisite.id)) next.push(prerequisite.id);
      await saveCardDependencies(session.relay, session.signer, lane, dependent, next.join(", "));
      setLinkNotice("Dependency linked.");
      await refresh();
    } catch (err) {
      setLinkNotice(err instanceof Error ? err.message : String(err));
      await refresh();
    } finally {
      setLinkBusy(false);
    }
  }

  return (
    <main className="board">
      <nav className="board-toolbar" aria-label="Board views">
        <a className="ghost-link" href="#swimlanes" aria-current={!closedView ? "page" : undefined}>Swimlanes</a>
        <a className="ghost-link" href="#closed" aria-current={closedView ? "page" : undefined}>Closed tickets</a>
      </nav>
      {closedView && (
        <section className="lane closed-history">
          <h2>Closed tickets</h2>
          {closedTickets.length ? (
            <ol>
              {closedTickets.map(({ card, lane }) => (
                <li key={card.id}>
                  <button type="button" className="ghost" onClick={() => setModal({ kind: "card", card, lane })}>
                    {card.subject}
                  </button>
                  <span className="muted">{lane.name}</span>
                  <time dateTime={new Date((card.columnChangedAt ?? card.updatedAt) * 1000).toISOString()}>
                    {new Date((card.columnChangedAt ?? card.updatedAt) * 1000).toLocaleString()}
                  </time>
                </li>
              ))}
            </ol>
          ) : <p className="muted">No closed tickets.</p>}
        </section>
      )}
      <div hidden={closedView} className="board-swimlanes" ref={setBoardNode}>
        <DependencyOverlay
          container={boardNode}
          cards={allBoardCards}
          allCards={allBoardCards}
          linkSourceId={linkSource?.cardId ?? null}
          onConnect={handleDragConnect}
          onError={(message) => setLinkNotice(message)}
        />
      {data.lanes.length > 0 && (
        <div className="board-toolbar">
          <div className="search">
            <SearchIcon />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter lanes and cards…"
              aria-label="Filter swimlanes"
            />
            {query ? (
              <button className="icon-btn sm" title="Clear" onClick={() => setQuery("")}>
                <XIcon />
              </button>
            ) : (
              <kbd title="Press / to search">/</kbd>
            )}
          </div>
          {q && (
            <span className="muted">
              {visibleLanes.length} of {data.lanes.length} lanes
            </span>
          )}
          {hiddenCount > 0 && (
            <label className="muted" style={{ display: "inline-flex", gap: "0.4rem", alignItems: "center" }}>
              <input
                type="checkbox"
                checked={showArchive}
                onChange={(e) => setShowArchive(e.target.checked)}
              />
              Show archive
            </label>
          )}
          <button
            type="button"
            className={`ghost sm${linkMode || linkSource ? " active-toggle" : ""}`}
            title="Click a prerequisite card, then click a dependent card (or Cmd/Ctrl+click any card)"
            onClick={() => {
              setLinkMode((v) => !v);
              setLinkSource(null);
              setLinkNotice(null);
            }}
          >
            {linkSource ? "Pick target card… (Esc cancels)" : linkMode ? "Link mode: pick prerequisite" : "Link dependencies"}
          </button>
          {linkNotice && <span className="muted">{linkNotice}</span>}
        </div>
      )}
      {data.lanes.length === 0 && (
        <p className="muted center">No lanes yet — create your first one.</p>
      )}
      {data.lanes.length > 0 && visibleLanes.length === 0 && (
        <p className="muted center">No lanes or cards match “{query}”.</p>
      )}
      {projectGroups.map((group: { project: string | null; lanes: Lane[] }) => {
        const key = group.project ?? "";
        const title = group.project ?? "Ungrouped";
        const isCollapsed = collapsedProjects.has(key);
        return (
          <section key={key || "__ungrouped__"} className="project-group" aria-label={`Project ${title}`}>
            <div className="project-group-head">
              <button
                type="button"
                className="icon-btn lane-toggle"
                aria-label={`${isCollapsed ? "Expand" : "Collapse"} project ${title}`}
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsedProjects((prev) => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })}
              >
                <ChevronRightIcon />
              </button>
              <h2 className="project-group-name">
                {title}
                <span className="muted"> · {group.lanes.length} {group.lanes.length === 1 ? "lane" : "lanes"}</span>
              </h2>
            </div>
            {!isCollapsed && group.lanes.map((lane: Lane) => {
              const allLaneCards = data.cards.get(lane.address) ?? [];
              const page = paginateLaneCards(allLaneCards, {
                backlogPage: backlogPages[lane.address] ?? 0,
                otherPage: otherPages[lane.address] ?? 0,
              });
              const backlogTotal = page.backlogTotal;
              const backlogVisibleIds = new Set(page.backlogVisible.map((c) => c.id));
              const otherVisibleIds = new Set(page.otherVisible.map((c) => c.id));
              const archivedOpen = showArchivedDone[lane.address] ?? false;
              return (
        <section key={lane.address} className="lane" id={`lane-${lane.repoId}`}
                 data-collapsed={collapsedLanes.has(lane.address)}>
          <div className="lane-head">
            <div className="lane-info">
              <div className="lane-title-row">
                <button
                  type="button"
                  className="icon-btn lane-toggle"
                  aria-label={`${collapsedLanes.has(lane.address) ? "Expand" : "Collapse"} ${lane.name}`}
                  title={`${collapsedLanes.has(lane.address) ? "Expand" : "Collapse"} ${lane.name}`}
                  aria-expanded={!collapsedLanes.has(lane.address)}
                  aria-controls={`${boardId}-${lane.address}`}
                  onClick={() => toggleLane(lane.address)}
                >
                  <ChevronRightIcon />
                </button>
                <h2 className="lane-name">{lane.name}</h2>
                <div className="lane-actions">
                  {lane.githubUrl && (
                    <a className="icon-btn sm" href={lane.githubUrl} target="_blank"
                       rel="noreferrer" title="GitHub repository"><GithubIcon /></a>
                  )}
                  {lane.channelId && <CanvasLinkChip lane={lane} session={session} />}
                  {!lane.channelId && lane.owner === session.signer.pubkey && (
                    <button className="pill warn"
                            onClick={() => setModal({ kind: "attach-channel", lane })}>
                      <AlertIcon />attach channel
                    </button>
                  )}
                  {lane.owner === session.signer.pubkey && (
                    <button className="icon-btn sm" title="Delete lane"
                            onClick={() => setModal({ kind: "delete-lane", lane })}>
                      <TrashIcon />
                    </button>
                  )}
                </div>
              </div>
              {lane.description && <p className="lane-desc">{lane.description}</p>}
              <div className="lane-controls-row">
                {lane.forkStatus && (
                  <ForkStatusControl
                    fork={lane.forkStatus}
                    syncing={syncingLane === lane.address}
                    canSync={Boolean(session.relay.command) || Boolean(session.demo)}
                    syncDisabledReason={
                      session.demo
                        ? null
                        : "Fork sync needs a relay with managed board commands."
                    }
                    onSync={async () => {
                      setSyncingLane(lane.address);
                      try {
                        await syncLaneFork(session.relay, session.signer, lane, "auto", {
                          demo: session.demo,
                        });
                        await refresh();
                      } catch (err) {
                        alert(String(err));
                      } finally {
                        setSyncingLane(null);
                      }
                    }}
                  />
                )}
                <div className="pipeline-pin-bar" role="group" aria-label={`Pipeline pins for ${lane.name}`}>
                  {PIPELINE_STAGES.map((stage: (typeof PIPELINE_STAGES)[number]) => {
                    const pin = lane.pipelinePins?.[stage];
                    return (
                      <button
                        key={stage}
                        type="button"
                        className={`pin-chip${pin ? " pinned" : ""}`}
                        title={pin
                          ? `${PIPELINE_STAGE_LABELS[stage]}: ${nameOf(pin.agent)} (${ROUTING_TIER_LABELS[pin.tier]} tier) — click to edit`
                          : `${PIPELINE_STAGE_LABELS[stage]}: Auto-routed — click to pin agent & tier`}
                        onClick={() => setModal({ kind: "pipeline-pins", lane })}
                      >
                        <span className="pin-stage">{PIPELINE_STAGE_LABELS[stage]}</span>
                        <span className="pin-val">
                          {pin ? `${nameOf(pin.agent)} · ${ROUTING_TIER_LABELS[pin.tier]}` : "Auto"}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <ProjectSelector
                  lane={lane}
                  knownProjects={knownProjects}
                  saving={projectSaving === lane.address}
                  error={projectErrors[lane.address] ?? null}
                  onSave={(project) => handleSaveProject(lane, project)}
                />
              </div>
            </div>
            <button className="ghost sm" onClick={() => newCard(lane)}>
              <PlusIcon />Card
            </button>
          </div>
          <div className="lane-toolbar">
            {page.archivedDone.length > 0 && (
              <button
                type="button"
                className="pill"
                aria-expanded={archivedOpen}
                onClick={() => setShowArchivedDone((prev) => ({ ...prev, [lane.address]: !archivedOpen }))}
              >
                Archived done ({page.archivedDone.length})
              </button>
            )}
            {page.otherTotalPages > 1 && (
              <span className="lane-page-bar">
                <span className="muted">Lane page {page.otherPage + 1} / {page.otherTotalPages}</span>
                <button
                  type="button"
                  className="ghost sm"
                  disabled={page.otherPage <= 0}
                  onClick={() => setOtherPages((prev) => ({ ...prev, [lane.address]: Math.max(0, page.otherPage - 1) }))}
                >
                  Prev
                </button>
                <button
                  type="button"
                  className="ghost sm"
                  disabled={page.otherPage + 1 >= page.otherTotalPages}
                  onClick={() => setOtherPages((prev) => ({ ...prev, [lane.address]: Math.min(page.otherTotalPages - 1, page.otherPage + 1) }))}
                >
                  Next
                </button>
              </span>
            )}
          </div>
          {archivedOpen && page.archivedDone.length > 0 && (
            <div className="archived-done-list">
              {page.archivedDone.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="archived-done-item"
                  onClick={() => setModal({ kind: "card", card, lane })}
                >
                  {card.subject || card.id.slice(0, 8)}
                </button>
              ))}
            </div>
          )}
          <div
            className="columns"
            id={`${boardId}-${lane.address}`}
            ref={getLaneGridRef(lane.address)}
            hidden={collapsedLanes.has(lane.address)}
          >
            {[...COLUMNS.filter((col) => col !== "closed"), "blocked" as const].map((col) => {
              const allCell = (data.cards.get(lane.address) ?? []).filter((card) => {
                if (card.column === "closed") return false;
                return card.unmetDependencies?.length ? col === "blocked" : card.column === col;
              });
              const isBacklog = col === "backlog";
              const cell = isBacklog
                ? allCell.filter((card) => backlogVisibleIds.has(card.id))
                : allCell.filter((card) => otherVisibleIds.has(card.id));
              const cellKey = `${lane.address}:${col}`;
              return (
                <div key={col} className="column">
                  <div className="column-head">
                    <span><i className={`dot dot-${col}`} />{col === "blocked" ? "Blocked" : COLUMN_LABELS[col]}</span>
                    <span className="count">{isBacklog && backlogTotal > 20 ? `${page.backlogVisible.length}/${backlogTotal}` : allCell.length}</span>
                  </div>
                  {isBacklog && page.backlogTotalPages > 1 && (
                    <div className="lane-page-bar backlog-pager">
                      <span className="muted">Page {page.backlogPage + 1} / {page.backlogTotalPages}</span>
                      <button
                        type="button"
                        className="ghost sm"
                        disabled={page.backlogPage <= 0}
                        onClick={() => setBacklogPages((prev) => ({ ...prev, [lane.address]: Math.max(0, page.backlogPage - 1) }))}
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        className="ghost sm"
                        disabled={page.backlogPage + 1 >= page.backlogTotalPages}
                        onClick={() => setBacklogPages((prev) => ({ ...prev, [lane.address]: Math.min(page.backlogTotalPages - 1, page.backlogPage + 1) }))}
                      >
                        Next
                      </button>
                    </div>
                  )}
                  <div
                    className={`cell${dropTarget === cellKey ? " drop-over" : ""}`}
                    onDragOver={(e) => {
                      if (col !== "blocked" && dragging.current?.lane === lane.address) {
                        e.preventDefault();
                        if (dropTarget !== cellKey) setDropTarget(cellKey);
                      }
                    }}
                    onDragLeave={(e) => {
                      if (e.currentTarget === e.target && dropTarget === cellKey) {
                        setDropTarget(null);
                      }
                    }}
                    onDrop={col === "blocked" ? undefined : (e) => onDrop(lane, col, e)}
                  >
                    {cell.map((card, index) => (
                      <div
                        key={card.id}
                        data-card={card.id}
                        className={`card${linkSource?.cardId === card.id ? " dep-link-source" : ""}`}
                        draggable={!card.unmetDependencies?.length}
                        onDragStart={() => {
                          busyRef.current = true;
                          dragging.current = { cardId: card.id, lane: lane.address };
                        }}
                        onDragEnd={() => {
                          busyRef.current = modal.kind !== "none";
                          dragging.current = null;
                          setDropTarget(null);
                        }}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || linkMode || linkSource) {
                            e.preventDefault();
                            selectLinkCard(lane, card);
                            return;
                          }
                          setModal({ kind: "card", card, lane });
                        }}
                      >
                        {(linkMode || linkSource) && (
                          <button
                            type="button"
                            className="ghost sm card-link-btn"
                            disabled={linkBusy}
                            title={linkSource?.cardId === card.id
                              ? "Selected as prerequisite — activate to cancel"
                              : linkSource
                                ? `Link "${card.subject}" as dependent`
                                : `Select "${card.subject}" as prerequisite`}
                            onClick={(e) => {
                              e.stopPropagation();
                              selectLinkCard(lane, card);
                            }}
                          >
                            Link
                          </button>
                        )}
                        <div className="card-title">
                          <span className="muted" title="Position in this column">{index + 1}. </span>
                          {card.subject}
                        </div>
                        <div className="card-meta">
                          {card.leftBacklogAt !== undefined && card.column !== "done" && card.column !== "closed" && (
                            <span className="badge" title="Time since leaving Backlog">
                              {formatElapsed(now - card.leftBacklogAt)} out of backlog
                            </span>
                          )}
                          {!card.blocked && !card.unmetDependencies?.length && lane.repoId.toLowerCase() !== "blocked"
                            && card.column !== "done" && card.column !== "closed"
                            && now - (card.columnChangedAt ?? card.createdAt) >= STALE_AFTER_SECONDS && (
                            <span className="badge stale" title="In this column for at least 12 hours">Stale</span>
                          )}
                          {(card.blocked || Boolean(card.unmetDependencies?.length)) && (
                            <span className="badge blocked"><AlertIcon />Blocked</span>
                          )}
                          {card.labels.map((l) => <span key={l} className="badge">{l}</span>)}
                          {card.branch && (() => {
                            const href = branchUrl(lane.githubUrl, card.branch);
                            return href ? (
                              <a href={href} className="badge branch-chip mono" target="_blank" rel="noreferrer"
                                 onClick={(e) => e.stopPropagation()} title={`Branch in ${lane.name}: ${card.branch}`}>
                                ⎇ {card.branch}
                              </a>
                            ) : (
                              <span className="badge branch-chip mono" title={`Branch: ${card.branch}`}>
                                ⎇ {card.branch}
                              </span>
                            );
                          })()}
                          {(card.links ?? []).map((lnk) => (
                            <a key={lnk.url} href={lnk.url} className="badge card-link-chip" target="_blank" rel="noreferrer"
                               onClick={(e) => e.stopPropagation()} title={lnk.url}>
                              🔗 {lnk.label}
                            </a>
                          ))}
                          {card.threadLink && (session.demo ? (
                            <button className="icon-btn sm" title="Agent thread (demo)"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setModal({ kind: "demo-thread", card });
                                    }}>
                              <MessageIcon />
                            </button>
                          ) : (
                            <a href={card.threadLink} className="icon-btn sm"
                               onClick={(e) => e.stopPropagation()} title="Open thread in Buzz">
                              <MessageIcon />
                            </a>
                          ))}
                          {card.githubIssueUrl && (
                            <a href={card.githubIssueUrl} className="icon-btn sm" target="_blank"
                               rel="noreferrer" onClick={(e) => e.stopPropagation()}
                               title="Mirrored GitHub issue"><GithubIcon /></a>
                          )}
                          {card.assignee && (
                            <span className="badge assignee" title={card.assignee}>
                              <BotIcon />{nameOf(card.assignee)}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
              );
            })}
          </section>
        );
      })}
      <button className="new-lane" onClick={() => setModal({ kind: "new-lane" })}>
        + New swimlane
      </button>

      </div>

      {modal.kind === "card" && (
        <CardModal card={modal.card} lane={modal.lane} session={session}
                   agents={agentsForLane(data.agents, modal.lane)} nameOf={nameOf}
                   boardCards={data.lanes.flatMap((l) =>
                     (data.cards.get(l.address) ?? []).map((c) => ({ card: c, lane: l })))}
                   onDemoThread={session.demo
                     ? (card) => setModal({ kind: "demo-thread", card })
                     : undefined}
                   onSpinOff={() => setModal({ kind: "new-card", lane: modal.lane, spinFrom: modal.card })}
                   close={() => setModal({ kind: "none" })} refresh={refresh} />
      )}
      {modal.kind === "demo-thread" && (
        <DemoThreadModal card={modal.card} nameOf={nameOf}
                         close={() => setModal({ kind: "none" })} />
      )}
      {modal.kind === "new-card" && (
        <NewCardModal lane={modal.lane} session={session} spinFrom={modal.spinFrom}
                      syncAgentName={modal.lane.syncAgent ? nameOf(modal.lane.syncAgent) : undefined}
                      close={() => setModal({ kind: "none" })} refresh={refresh} />
      )}
      {modal.kind === "new-lane" && (
        <NewLaneModal session={session} agents={data.agents}
                      close={() => setModal({ kind: "none" })} refresh={refresh} />
      )}
      {modal.kind === "attach-channel" && (
        <AttachChannelModal lane={modal.lane} session={session}
                            close={() => setModal({ kind: "none" })} refresh={refresh} />
      )}
      {modal.kind === "delete-lane" && (
        <DeleteLaneModal lane={modal.lane} cardCount={(data.cards.get(modal.lane.address) ?? []).length}
                         session={session}
                         close={() => setModal({ kind: "none" })} refresh={refresh} />
      )}
      {modal.kind === "pipeline-pins" && (
        <PipelinePinsModal lane={modal.lane} agents={agentsForLane(data.agents, modal.lane)}
                           session={session}
                           close={() => setModal({ kind: "none" })} refresh={refresh} />
      )}
    </main>
  );
}

function ProjectSelector({ lane, knownProjects, saving, error, onSave }: {
  lane: Lane;
  knownProjects: string[];
  saving: boolean;
  error: string | null;
  onSave: (project: string | null) => void;
}) {
  const current = (lane.project ?? "").trim();
  const options = [...new Set([...knownProjects, ...(current ? [current] : [])])];
  const [draft, setDraft] = useState(current);
  const [customizing, setCustomizing] = useState(false);
  // Keep the draft in sync when the lane project changes elsewhere.
  const [lastSeen, setLastSeen] = useState(current);
  if (lastSeen !== current) {
    setLastSeen(current);
    setDraft(current);
    setCustomizing(false);
  }
  const dirty = draft.trim() !== current;
  return (
    <div className="project-control" title="Group this lane under a Project section">
      <label className="project-label">
        Project
        {!customizing ? (
          <select
            aria-label={`Project for ${lane.name}`}
            value={options.includes(draft) ? draft : (draft ? "__custom__" : "")}
            disabled={saving}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "__custom__") {
                setCustomizing(true);
                return;
              }
              setDraft(v);
              if (v !== current) onSave(v || null);
            }}
          >
            <option value="">Ungrouped</option>
            {options.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
            <option value="__custom__">New project…</option>
          </select>
        ) : (
          <span className="project-custom">
            <input
              aria-label={`New project name for ${lane.name}`}
              placeholder="New project name"
              value={draft}
              disabled={saving}
              maxLength={80}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onSave(draft.trim() || null);
                if (e.key === "Escape") {
                  setDraft(current);
                  setCustomizing(false);
                }
              }}
            />
            <button
              type="button"
              className="ghost sm"
              disabled={saving || !dirty}
              onClick={() => onSave(draft.trim() || null)}
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="ghost sm"
              disabled={saving}
              onClick={() => {
                setDraft(current);
                setCustomizing(false);
              }}
            >
              Cancel
            </button>
          </span>
        )}
      </label>
      {customizing && dirty && !saving && (
        <span className="muted">Press Enter to save “{draft.trim()}”.</span>
      )}
      {error && <span className="error-inline" role="alert">{error}</span>}
    </div>
  );
}

function ForkStatusControl({ fork, syncing, onSync, canSync, syncDisabledReason }: {
  fork: ForkStatus;
  syncing: boolean;
  onSync: () => void;
  canSync: boolean;
  syncDisabledReason: string | null;
}) {
  const label = fork.state === "in-sync"
    ? "In sync"
    : fork.state === "ahead"
      ? `↑ ${fork.ahead} ahead`
      : fork.state === "behind"
        ? `↓ ${fork.behind} behind`
        : fork.state === "diverged"
          ? `↑ ${fork.ahead} ahead · ↓ ${fork.behind} behind`
          : "Fork status unknown";

  const titleParts = [
    fork.upstreamUrl ? `Upstream: ${fork.upstreamUrl} (${fork.upstreamRef ?? "main"})` : null,
    fork.defaultRef ? `Default: ${fork.defaultRef}` : null,
    fork.forkRef ? `Fork: ${fork.forkRef}` : null,
    fork.exceptionsNote ? `Exceptions: ${fork.exceptionsNote}` : null,
    "Sync runs Leg 1 (upstream → default) then Leg 2 (default → fork) as separate single-PRs.",
  ].filter(Boolean);

  return (
    <div className="fork-control" title={titleParts.join("\n")}>
      <span className={`fork-badge fork-${fork.state}`}>{label}</span>
      {fork.state !== "in-sync" && (
        <button
          type="button"
          className="ghost sm fork-sync-btn"
          disabled={syncing || !canSync}
          title={!canSync && syncDisabledReason ? syncDisabledReason : "Sync fork (Leg 1 then Leg 2)"}
          onClick={onSync}
        >
          {syncing ? "Syncing…" : "Sync fork"}
        </button>
      )}
      {fork.leg1PrUrl && (
        <a className="fork-pr-link" href={fork.leg1PrUrl} target="_blank" rel="noreferrer">Leg 1 PR</a>
      )}
      {fork.leg2PrUrl && (
        <a className="fork-pr-link" href={fork.leg2PrUrl} target="_blank" rel="noreferrer">Leg 2 PR</a>
      )}
    </div>
  );
}

function CanvasLinkChip({ lane, session }: { lane: Lane; session: Session }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  return (
    <button
      className={`icon-btn sm${state === "done" ? " ok" : ""}`}
      disabled={state !== "idle"}
      title="Write an 'Open buzzboard' link into the lane channel's canvas"
      onClick={async () => {
        setState("busy");
        try {
          await addBoardLinkToCanvas(session.relay, session.signer, lane.channelId!,
            laneBoardUrl(window.location.origin, lane), lane.owner, lane.repoId);
          setState("done");
          setTimeout(() => setState("idle"), 2000);
        } catch (err) {
          setState("idle");
          alert(String(err));
        }
      }}
    >
      {state === "done" ? <CheckIcon /> : <ClipboardIcon />}
    </button>
  );
}

function agentsForLane(agents: Agent[], lane: Lane): (Agent & { inChannel: boolean })[] {
  return agents.map((a) => ({
    ...a,
    inChannel: lane.channelId ? a.channels.has(lane.channelId) : false,
  })).sort((a, b) => Number(b.inChannel) - Number(a.inChannel) || a.name.localeCompare(b.name));
}
