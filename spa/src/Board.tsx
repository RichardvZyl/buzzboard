import { useEffect, useId, useRef, useState, type MutableRefObject } from "react";
import { COLUMNS, COLUMN_LABELS, type Column } from "./lib/kinds";
import {
  addBoardLinkToCanvas, branchUrl, laneBoardUrl, moveCard,
  PIPELINE_STAGES, PIPELINE_STAGE_LABELS, ROUTING_TIER_LABELS,
  syncLaneFork, toggleCardDependency,
  type Agent, type BoardData, type Card, type ForkStatus, type Lane,
} from "./lib/board";
import { readCollapsedLanes, writeCollapsedLanes } from "./lib/collapsedLanes";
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
  const laneGridNodes = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const laneRefCallbacks = useRef(new Map<string, (el: HTMLDivElement | null) => void>());
  const [, forceLaneGrid] = useState(0);
  // Stable callback ref per lane: the same function identity is returned for a
  // given lane address across renders, and the overlay receives a stable
  // `container` element — so the ResizeObserver only re-subscribes when the
  // DOM node itself changes instead of on every render.
  const getLaneGridRef = (address: string): ((el: HTMLDivElement | null) => void) => {
    let cb = laneRefCallbacks.current.get(address);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        const prev = laneGridNodes.current.get(address) ?? null;
        if (prev === el) return;
        if (el) laneGridNodes.current.set(address, el);
        else laneGridNodes.current.delete(address);
        forceLaneGrid((n) => n + 1);
      };
      laneRefCallbacks.current.set(address, cb);
    }
    return cb;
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
    return data.names.get(pk.toLowerCase()) ?? pk.slice(0, 8);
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

    // insertion index from pointer position among the target cell's cards
    const cell = e.currentTarget as HTMLElement;
    const others = [...cell.querySelectorAll<HTMLElement>("[data-card]")]
      .filter((el) => el.dataset.card !== card.id);
    let index = others.length;
    for (let i = 0; i < others.length; i++) {
      const rect = others[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) { index = i; break; }
    }
    const target = all.filter((c) => c.column === column && !c.unmetDependencies?.length && c.id !== card.id);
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
    if (linkSource.laneAddress !== lane.address) {
      setLinkNotice("Dependencies must link cards within the same lane.");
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
      <div hidden={closedView}>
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
      {visibleLanes.map((lane) => (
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
                  {PIPELINE_STAGES.map((stage) => {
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
              </div>
            </div>
            <button className="ghost sm" onClick={() => newCard(lane)}>
              <PlusIcon />Card
            </button>
          </div>
          <div
            className="columns"
            id={`${boardId}-${lane.address}`}
            ref={getLaneGridRef(lane.address)}
            hidden={collapsedLanes.has(lane.address)}
          >
            {!collapsedLanes.has(lane.address) && (
              <DependencyOverlay
                container={laneGridNodes.current.get(lane.address) ?? null}
                cards={data.cards.get(lane.address) ?? []}
                linkSourceId={linkSource?.laneAddress === lane.address ? linkSource.cardId : null}
              />
            )}
            {[...COLUMNS.filter((col) => col !== "closed"), "blocked" as const].map((col) => {
              const cell = (data.cards.get(lane.address) ?? []).filter((card) => {
                if (card.column === "closed") return false;
                return card.unmetDependencies?.length ? col === "blocked" : card.column === col;
              });
              const cellKey = `${lane.address}:${col}`;
              return (
                <div key={col} className="column">
                  <div className="column-head">
                    <span><i className={`dot dot-${col}`} />{col === "blocked" ? "Blocked" : COLUMN_LABELS[col]}</span>
                    <span className="count">{cell.length}</span>
                  </div>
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
      ))}
      <button className="new-lane" onClick={() => setModal({ kind: "new-lane" })}>
        + New swimlane
      </button>

      </div>

      {modal.kind === "card" && (
        <CardModal card={modal.card} lane={modal.lane} session={session}
                   agents={agentsForLane(data.agents, modal.lane)} nameOf={nameOf}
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
