import { useId, useLayoutEffect, useState } from "react";
import type { Card } from "./lib/board";

interface Edge {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  unmet: boolean;
  highlighted: boolean;
}

export function DependencyOverlay({
  container,
  cards,
  linkSourceId,
}: {
  container: HTMLElement | null;
  cards: Card[];
  linkSourceId: string | null;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const metId = `dep-arrow-met-${uid}`;
  const unmetId = `dep-arrow-unmet-${uid}`;
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [edges, setEdges] = useState<Edge[]>([]);

  useLayoutEffect(() => {
    const root = container;
    if (!root) return;

    const compute = () => {
      const rootRect = root.getBoundingClientRect();
      if (rootRect.width === 0 || rootRect.height === 0) {
        setEdges([]);
        return;
      }
      const rects = new Map<string, DOMRect>();
      root.querySelectorAll<HTMLElement>("[data-card]").forEach((el) => {
        const id = el.dataset.card;
        if (id) rects.set(id, el.getBoundingClientRect());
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

      setSize({ w: rootRect.width, h: rootRect.height });
      setEdges(nextEdges);
    };

    compute();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(compute) : null;
    ro?.observe(root);
    window.addEventListener("resize", compute);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", compute);
    };
  }, [container, cards, linkSourceId]);

  if (!edges.length || size.w === 0 || size.h === 0) return null;

  return (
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
      {edges.map((e) => {
        const dx = Math.max(28, Math.abs(e.x2 - e.x1) * 0.45);
        const dir = e.x2 >= e.x1 ? 1 : -1;
        const d = `M ${e.x1} ${e.y1} C ${e.x1 + dir * dx} ${e.y1}, ${e.x2 - dir * dx} ${e.y2}, ${e.x2} ${e.y2}`;
        return (
          <path
            key={e.key}
            d={d}
            fill="none"
            className={`dep-edge${e.unmet ? " unmet" : " met"}${e.highlighted ? " highlighted" : ""}`}
            markerEnd={e.unmet ? `url(#${unmetId})` : `url(#${metId})`}
          />
        );
      })}
    </svg>
  );
}
