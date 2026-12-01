import { useEffect, useMemo, useRef, useState } from 'react';
import type { OutlinePoint } from '@/domain/outline';
import type { PlaneDraft, PlaneFeature } from '@/domain/roofPlanes';
import { planePlanAreaMm2 } from '@/domain/roofPlanes';
import { ROOF_EDGE_CSS } from '@/ui/roofColours';
import {
  fallArrow,
  fitPlot,
  hitEdge,
  hitPlane,
  hitVertex,
  planToScreen,
  planeLabel,
  screenToPlan,
  snapToGrid,
  type PlotTransform,
} from './outlineView';

/**
 * The roof drawing, and the only place the operator touches the geometry directly.
 *
 * Pointer events are used throughout, so a finger and a mouse behave the same way, and the
 * canvas is `touch-action: none` while it is being dragged so a drag is not stolen by the page
 * scrolling underneath it.
 */

const PLANE_FILL = ['#dbeafe', '#dcfce7', '#fef3c7', '#fde68a', '#e9d5ff', '#fee2e2'];

/** The shared roof edge palette, with the one kind the 3D model does not have. */
const EDGE_COLOUR: Record<string, string> = { ...ROOF_EDGE_CSS, box_gutter: '#8b5cf6' };

type Props = {
  /**
   * Imagery to draw under the plan, in the plan's own millimetres. A captured aerial raster is
   * exactly this: a picture whose scale is known, so it belongs in the same frame as the outline.
   */
  background?: { url: string; widthMm: number; heightMm: number } | null;
  outline: OutlinePoint[];
  planes: PlaneDraft[];
  features: PlaneFeature[];
  proposal: { outline: OutlinePoint[]; planes: PlaneDraft[] } | null;
  showProposal: boolean;
  selectedPlaneId: string | null;
  selectedVertex: number | null;
  mode: 'edit' | 'trace';
  gridMm: number;
  onTracePoint: (point: OutlinePoint) => void;
  onPlaneSelect: (id: string | null) => void;
  onVertexSelect: (index: number | null) => void;
  onVertexMove: (index: number, point: OutlinePoint) => void;
  onEdgeInsert: (edgeIndex: number, point: OutlinePoint) => void;
  onNudge: (dxMm: number, dyMm: number) => void;
};

export function OutlineCanvas({
  background = null,
  outline,
  planes,
  features,
  proposal,
  showProposal,
  selectedPlaneId,
  selectedVertex,
  mode,
  gridMm,
  onTracePoint,
  onPlaneSelect,
  onVertexSelect,
  onVertexMove,
  onEdgeInsert,
  onNudge,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 720, height: 420 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ kind: 'vertex'; index: number } | { kind: 'pan'; x: number; y: number } | null>(null);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) setSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const base = useMemo(() => {
    if (background) {
      const frame: OutlinePoint[] = [
        { xMm: 0, yMm: 0 },
        { xMm: background.widthMm, yMm: 0 },
        { xMm: background.widthMm, yMm: background.heightMm },
        { xMm: 0, yMm: background.heightMm },
      ];
      return fitPlot(outline.length >= 3 ? outline : frame, size, 24);
    }
    return fitPlot(outline.length >= 3 ? outline : (proposal?.outline ?? []), size, 48);
  }, [background, outline, proposal, size]);
  const plot: PlotTransform = useMemo(
    () => ({
      scale: base.scale * zoom,
      offsetX: base.offsetX * zoom + pan.x,
      offsetY: base.offsetY * zoom + pan.y,
    }),
    [base, zoom, pan],
  );

  function localPoint(event: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>): { x: number; y: number } {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function handlePointerDown(event: React.PointerEvent<SVGSVGElement>) {
    const at = localPoint(event);
    const vertex = hitVertex(outline, at, plot, 16);
    if (mode === 'edit' && vertex !== null) {
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = { kind: 'vertex', index: vertex };
      onVertexSelect(vertex);
      return;
    }
    if (mode === 'trace') {
      onTracePoint(snapToGrid(screenToPlan(at, plot), gridMm));
      return;
    }
    const planeId = hitPlane(planes, at, plot);
    if (planeId) {
      onPlaneSelect(planeId);
      onVertexSelect(null);
      return;
    }
    const edge = hitEdge(outline, at, plot, 12);
    if (edge !== null) {
      onEdgeInsert(edge, snapToGrid(screenToPlan(at, plot), gridMm));
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { kind: 'pan', x: at.x, y: at.y };
    onPlaneSelect(null);
  }

  function handlePointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const at = localPoint(event);
    if (drag.kind === 'vertex') {
      onVertexMove(drag.index, snapToGrid(screenToPlan(at, plot), gridMm));
      return;
    }
    setPan((current) => ({ x: current.x + (at.x - drag.x), y: current.y + (at.y - drag.y) }));
    dragRef.current = { kind: 'pan', x: at.x, y: at.y };
  }

  function handlePointerUp(event: React.PointerEvent<SVGSVGElement>) {
    if (dragRef.current) {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      dragRef.current = null;
    }
  }

  function handleWheel(event: React.WheelEvent<SVGSVGElement>) {
    if (!event.ctrlKey && !event.metaKey && Math.abs(event.deltaY) < 8) return;
    setZoom((current) => Math.min(6, Math.max(0.4, current * (event.deltaY > 0 ? 0.92 : 1.08))));
  }

  function handleKeyDown(event: React.KeyboardEvent<SVGSVGElement>) {
    const step = event.shiftKey ? 10 : 1;
    if (selectedVertex === null) return;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    onNudge(move[0], move[1]);
  }

  const planeShapes = planes.map((plane, index) => ({
    plane,
    points: plane.boundary.map((point) => planToScreen(point, plot)),
    fill: PLANE_FILL[index % PLANE_FILL.length],
    label: planeLabel(plane),
    arrow: fallArrow(plane),
    area: planePlanAreaMm2(plane),
  }));

  const outlinePoints = outline.map((point) => planToScreen(point, plot));

  return (
    <div className="outline-canvas" ref={containerRef} style={{ position: 'relative', height: 460 }}>
      <svg
        width={size.width}
        height={size.height}
        viewBox={`0 0 ${size.width} ${size.height}`}
        style={{ display: 'block', touchAction: 'none', background: '#fbfaf7', borderRadius: 10 }}
        role="img"
        aria-label="Roof plan"
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
      >
        <defs>
          <marker id="outline-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#334155" />
          </marker>
        </defs>

        {background ? (
          <image
            href={background.url}
            x={plot.offsetX}
            y={plot.offsetY}
            width={background.widthMm * plot.scale}
            height={background.heightMm * plot.scale}
            preserveAspectRatio="none"
            data-testid="plan-background"
          />
        ) : (
          <Grid plot={plot} size={size} gridMm={gridMm} />
        )}

        {showProposal && proposal ? (
          <g data-testid="ai-proposal">
            {proposal.planes.map((plane) => (
              <polygon
                key={`proposal-${plane.id}`}
                points={plane.boundary.map((point) => {
                  const screen = planToScreen(point, plot);
                  return `${screen.x},${screen.y}`;
                }).join(' ')}
                fill="none"
                stroke="#94a3b8"
                strokeDasharray="4 6"
                strokeWidth={1}
              />
            ))}
            <polygon
              points={proposal.outline.map((point) => {
                const screen = planToScreen(point, plot);
                return `${screen.x},${screen.y}`;
              }).join(' ')}
              fill="none"
              stroke="#64748b"
              strokeDasharray="8 6"
              strokeWidth={1.5}
            />
          </g>
        ) : null}

        {planeShapes.map(({ plane, points, fill, label, arrow }) => {
          const start = planToScreen(arrow.from, plot);
          const end = planToScreen(arrow.to, plot);
          const centre = planToScreen(
            {
              xMm: Math.round(plane.boundary.reduce((sum, point) => sum + point.xMm, 0) / plane.boundary.length),
              yMm: Math.round(plane.boundary.reduce((sum, point) => sum + point.yMm, 0) / plane.boundary.length),
            },
            plot,
          );
          const selected = plane.id === selectedPlaneId;
          return (
            <g key={plane.id} data-testid={`plane-${plane.id}`}>
              <polygon
                points={points.map((point) => `${point.x},${point.y}`).join(' ')}
                fill={fill}
                fillOpacity={selected ? 0.95 : 0.6}
                stroke={selected ? '#1d4ed8' : '#64748b'}
                strokeWidth={selected ? 2.5 : 1.2}
              />
              <line
                x1={start.x}
                y1={start.y}
                x2={end.x}
                y2={end.y}
                stroke="#334155"
                strokeWidth={1.6}
                markerEnd="url(#outline-arrow)"
              />
              <text x={centre.x} y={centre.y - 6} textAnchor="middle" fontSize={12} fill="#0f172a">
                {plane.id} · {label.pitchDeg}° {label.fall}
              </text>
              <text x={centre.x} y={centre.y + 10} textAnchor="middle" fontSize={11} fill="#475569">
                {label.areaM2} m² plan{plane.uncertain ? ' · unconfirmed' : ''}
              </text>
            </g>
          );
        })}

        {selectedPlaneId
          ? features
              .filter((feature) => feature.planes.includes(selectedPlaneId))
              .map((feature) => {
                const from = planToScreen(feature.from, plot);
                const to = planToScreen(feature.to, plot);
                const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
                return (
                  <g key={feature.key}>
                    <line
                      x1={from.x}
                      y1={from.y}
                      x2={to.x}
                      y2={to.y}
                      stroke={EDGE_COLOUR[feature.kind] ?? '#0f172a'}
                      strokeWidth={feature.uncertain ? 2 : 3}
                      strokeDasharray={feature.uncertain ? '5 4' : undefined}
                    />
                    <text x={mid.x} y={mid.y - 4} textAnchor="middle" fontSize={10} fill={EDGE_COLOUR[feature.kind] ?? '#0f172a'}>
                      {feature.kind}
                    </text>
                  </g>
                );
              })
          : null}

        {outlinePoints.length >= 3 ? (
          <polygon
            points={outlinePoints.map((point) => `${point.x},${point.y}`).join(' ')}
            fill="none"
            stroke="#0f172a"
            strokeWidth={2}
          />
        ) : (
          <polyline points={outlinePoints.map((point) => `${point.x},${point.y}`).join(' ')} fill="none" stroke="#0f172a" strokeWidth={2} />
        )}

        {outlinePoints.map((point, index) => (
          <circle
            key={`vertex-${index}`}
            cx={point.x}
            cy={point.y}
            r={index === selectedVertex ? 9 : 7}
            fill={index === selectedVertex ? '#1d4ed8' : '#ffffff'}
            stroke="#0f172a"
            strokeWidth={2}
            data-testid={`vertex-${index}`}
          />
        ))}
      </svg>

      <div style={{ position: 'absolute', right: 8, top: 8, display: 'flex', gap: 6 }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom((z) => Math.min(6, z * 1.2))} aria-label="Zoom in">
          +
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom((z) => Math.max(0.4, z / 1.2))} aria-label="Zoom out">
          −
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          }}
        >
          Fit
        </button>
      </div>
    </div>
  );
}

function Grid({ plot, size, gridMm }: { plot: PlotTransform; size: { width: number; height: number }; gridMm: number }) {
  const step = gridMm * plot.scale;
  if (!Number.isFinite(step) || step < 8) return null;
  const lines: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const startX = plot.offsetX % step;
  const startY = plot.offsetY % step;
  for (let x = startX; x < size.width; x += step) lines.push({ x1: x, y1: 0, x2: x, y2: size.height });
  for (let y = startY; y < size.height; y += step) lines.push({ x1: 0, y1: y, x2: size.width, y2: y });
  return (
    <g aria-hidden>
      {lines.map((line, index) => (
        <line key={index} {...line} stroke="#e7e5e4" strokeWidth={0.5} />
      ))}
    </g>
  );
}
