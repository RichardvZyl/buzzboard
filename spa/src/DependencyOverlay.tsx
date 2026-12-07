import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  canAddDependencyAcrossBoard, depBezierPath, findSnapHandle, resolveHandleDependency,
  type Card, type DependencyHandlePoint, type DependencyHandleSide,
} from "./lib/board";

interface Edge {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  unmet: boolean;
  highlighted: boolean;
}

export interface DependencyOverlayHandleDrag {
  sourceId: string;
  sourceSide: DependencyHandleSide;
  targetId: string;
  targetSide: DependencyHandleSide;
}

export function DependencyOverlay({
  container,
  cards,
  allCards,
  linkSourceId,
  onConnect,
  onError,
}: {
  container: HTMLElement | null;
  cards: Card[];
  allCards?: Card[];
  linkSourceId: string | null;
  onConnect?: (drag: DependencyOverlayHandleDrag) => void | Promise<void>;
  onError?: (message: string) => void;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const metId = `dep-arrow-met-${uid}`;
  const unmetId = `dep-arrow-unmet-${uid}`;
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [edges, setEdges] = useState<Edge[]>([]);
  const [handles, setHandles] = useState<DependencyHandlePoint[]>([]);
  const [drag, setDrag] = useState<{
    sourceId: string;
    sourceSide: DependencyHandleSide;
    cursorX: number;
    cursorY: number;
    snap: DependencyHandlePoint | null;
  } | null>(null);
  const dragRef = useRef<{
    cardId: string;
    side: DependencyHandleSide;
  } | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  containerRef.current = container;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const allCardsRef = useRef(allCards);
  allCardsRef.current = allCards;
  const onConnectRef = useRef(onConnect);
  onConnectRef.current = onConnect;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const scopeOf = () => allCardsRef.current ?? cardsRef.current;

  useLayoutEffect(() => {
    const root = container;
    if (!root) return;

    const compute = () => {
      const rootRect = root.getBoundingClientRect();
      if (rootRect.width === 0 || rootRect.height === 0) {
        setEdges([]);
        setHandles([]);
        return;
      }
      const rects = new Map<string, DOMRect>();
      root.querySelectorAll<HTMLElement>("[data-card]").forEach((el) => {
        if (el.closest("[hidden]")) return;
        const id = el.dataset.card;
        const rect = el.getBoundingClientRect();
        if (!id || (rect.width === 0 && rect.height === 0)) return;
        if (id) rects.set(id, rect);
      });

      const nextEdges: Edge[] = [];
      for (const card of cards) {
        const deps = card.dependencies ?? [];
        if (!deps.length) continue;
        const targetRect = rects.get(card.id);
        if (!targetRect) continue;
        const unmetSet = new Set(card.unmetDependencies ?? []);

        for (const depId of deps) {
          const srcRect = rects.get(depId);
          if (!srcRect) continue;

          const srcCenterX = srcRect.left - rootRect.left + srcRect.width / 2;
          const dstCenterX = targetRect.left - rootRect.left + targetRect.width / 2;
          const x1 = srcCenterX <= dstCenterX
            ? srcRect.right - rootRect.left
            : srcRect.left - rootRect.left;
          const y1 = srcRect.top - rootRect.top + srcRect.height / 2;
          const x2 = srcCenterX <= dstCenterX
            ? targetRect.left - rootRect.left
            : targetRect.right - rootRect.left;
          const y2 = targetRect.top - rootRect.top + targetRect.height / 2;

          nextEdges.push({
            key: `${depId}->${card.id}`,
            x1,
            y1,
            x2,
            y2,
            unmet: unmetSet.has(depId),
            highlighted: linkSourceId === depId || linkSourceId === card.id,
          });
        }
      }

      const scope = allCards ?? cards;
      const nextHandles: DependencyHandlePoint[] = [];
      for (const card of scope) {
        const rect = rects.get(card.id);
        if (!rect) continue;
        const cy = rect.top - rootRect.top + rect.height / 2;
        nextHandles.push({ cardId: card.id, side: "left", x: rect.left - rootRect.left, y: cy });
        nextHandles.push({ cardId: card.id, side: "right", x: rect.right - rootRect.left, y: cy });
      }

      setSize({ w: rootRect.width, h: rootRect.height });
      setEdges(nextEdges);
      setHandles(nextHandles);
    };

    compute();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(compute) : null;
    ro?.observe(root);
    root.addEventListener("scroll", compute, { passive: true });
    window.addEventListener("resize", compute);
    window.addEventListener("scroll", compute, true);
    return () => {
      ro?.disconnect();
      root.removeEventListener("scroll", compute);
      window.removeEventListener("resize", compute);
      window.removeEventListener("scroll", compute, true);
    };
  }, [container, cards, allCards, linkSourceId]);

  // Window pointer tracking for the active handle drag.
  useEffect(() => {
    if (!dragRef.current) return undefined;
    const srcOf = (start: { cardId: string; side: DependencyHandleSide }) => ({
      sourceId: start.cardId, sourceSide: start.side,
    });
    const finish = (clientX: number, clientY: number, commit: boolean) => {
      const root = containerRef.current;
      const start = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!root || !start || !commit) return;
      const rootRect = root.getBoundingClientRect();
      const x = clientX - rootRect.left;
      const y = clientY - rootRect.top;
      const scope = scopeOf();
      const points = handlePoints(root, scope);
      const snap = findSnapHandle({ x, y }, points, start);
      if (!snap) return;
      const src = srcOf(start);
      const resolved = resolveHandleDependency({
        sourceId: src.sourceId,
        sourceSide: src.sourceSide,
        targetId: snap.cardId,
        targetSide: snap.side,
      });
      if (!resolved.ok) {
        onErrorRef.current?.(resolved.error);
        return;
      }
      const check = canAddDependencyAcrossBoard(
        resolved.link.dependentId,
        resolved.link.prerequisiteId,
        scope,
      );
      if (!check.ok) {
        onErrorRef.current?.(check.error);
        return;
      }
      try {
        const maybe = onConnectRef.current?.({
          sourceId: src.sourceId,
          sourceSide: src.sourceSide,
          targetId: snap.cardId,
          targetSide: snap.side,
        });
        if (maybe && typeof (maybe as Promise<void>).catch === "function") {
          (maybe as Promise<void>).catch((err: unknown) => {
            onErrorRef.current?.(err instanceof Error ? err.message : String(err));
          });
        }
      } catch (err) {
        onErrorRef.current?.(err instanceof Error ? err.message : String(err));
      }
    };
    const onMove = (e: PointerEvent) => {
      const root = containerRef.current;
      const start = dragRef.current;
      if (!root || !start) return;
      const rootRect = root.getBoundingClientRect();
      const x = e.clientX - rootRect.left;
      const y = e.clientY - rootRect.top;
      const snap = findSnapHandle({ x, y }, handlePoints(root, scopeOf()), start);
      setDrag({
        sourceId: start.cardId,
        sourceSide: start.side,
        cursorX: x,
        cursorY: y,
        snap,
      });
    };
    const onUp = (e: PointerEvent) => finish(e.clientX, e.clientY, true);
    const onCancel = () => finish(0, 0, false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    // Re-bind when a drag starts (drag goes null -> non-null); refs carry the rest.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag !== null]);

  if (!container || size.w === 0 || size.h === 0) {
    if (!handles.length) return null;
  }

  const sourcePoint = drag
    ? handles.find((h) => h.cardId === drag.sourceId && h.side === drag.sourceSide) ?? null
    : null;
  const previewEnd = drag?.snap
    ? { x: drag.snap.x, y: drag.snap.y }
    : drag
      ? { x: drag.cursorX, y: drag.cursorY }
      : null;

  return (
    <div className="dep-overlay-root" aria-hidden={drag ? "false" : "true"}>
      <svg
        className="dep-overlay"
        width={size.w}
        height={size.h}
        viewBox={`0 0 ${size.w} ${size.h}`}
        aria-hidden="true"
      >
        <defs>
          <marker id={metId} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
            <path d="M0,0 L7,3.5 L0,7 Z" fill="var(--overlay)" />
          </marker>
          <marker id={unmetId} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
            <path d="M0,0 L7,3.5 L0,7 Z" fill="var(--yellow)" />
          </marker>
        </defs>
        {edges.map((e) => (
          <path
            key={e.key}
            d={depBezierPath(e.x1, e.y1, e.x2, e.y2)}
            fill="none"
            className={`dep-edge${e.unmet ? " unmet" : " met"}${e.highlighted ? " highlighted" : ""}`}
            markerEnd={e.unmet ? `url(#${unmetId})` : `url(#${metId})`}
          />
        ))}
        {drag && sourcePoint && previewEnd && (
          <path
            d={depBezierPath(sourcePoint.x, sourcePoint.y, previewEnd.x, previewEnd.y)}
            fill="none"
            className={`dep-edge dep-preview${drag.snap ? " snapped" : ""}`}
          />
        )}
      </svg>
      {handles.map((h) => (
        <button
          key={`${h.cardId}:${h.side}`}
          type="button"
          className={`dep-handle dep-handle-${h.side}${
            drag?.snap?.cardId === h.cardId && drag?.snap?.side === h.side ? " snap-target" : ""
          }${drag?.sourceId === h.cardId && drag?.sourceSide === h.side ? " drag-source" : ""}`}
          data-handle={h.side}
          data-card-handle={`${h.cardId}:${h.side}`}
          title={
            h.side === "right"
              ? "Drag to connect: this card is the prerequisite"
              : "Drag to connect: this card becomes dependent"
          }
          aria-label={`${h.side} dependency handle`}
          style={{ left: `${h.x}px`, top: `${h.y}px` }}
          onPointerDown={(e) => {
            // Stop the card drag-to-reorder handler from starting; the board
            // tracks the window-level pointer drag from here.
            e.stopPropagation();
            e.preventDefault();
            (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
            const root = containerRef.current;
            const startX = e.clientX - (root?.getBoundingClientRect().left ?? 0);
            const startY = e.clientY - (root?.getBoundingClientRect().top ?? 0);
            dragRef.current = { cardId: h.cardId, side: h.side };
            setDrag({ sourceId: h.cardId, sourceSide: h.side, cursorX: startX, cursorY: startY, snap: null });
          }}
        />
      ))}
    </div>
  );
}

function handlePoints(root: HTMLElement, scope: Card[]): DependencyHandlePoint[] {
  const rootRect = root.getBoundingClientRect();
  const points: DependencyHandlePoint[] = [];
  const ids = new Set(scope.map((c) => c.id));
  root.querySelectorAll<HTMLElement>("[data-card]").forEach((el) => {
    if (el.closest("[hidden]")) return;
    const id = el.dataset.card;
    if (!id || !ids.has(id)) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const cy = rect.top - rootRect.top + rect.height / 2;
    points.push({ cardId: id, side: "left", x: rect.left - rootRect.left, y: cy });
    points.push({ cardId: id, side: "right", x: rect.right - rootRect.left, y: cy });
  });
  return points;
}
