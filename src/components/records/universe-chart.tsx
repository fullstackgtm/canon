"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useRecordInspection } from "./record-context";
import { recordHref } from "./record-target";
import { cn } from "@/lib/utils";

/**
 * One list's records drawn three ways (#universe-views): Orbit (rings from closest to farthest), Fit × heat (what to do)
 * and Going cold (days since the last touch, a lane per ring). Each page picks its default; a viewer's own pick is
 * remembered per object. A page can add its own view as a further tab (accounts keep the market treemap).
 */
export type UniverseView = "orbit" | "fit" | "cold";
export type UniverseRing = { label: string; color: string };
export type UniversePoint = {
  id: string;
  name: string;
  /** Index into `rings`: 0 is the innermost (closest) ring and the top lane. */
  ring: number;
  /** 0–1. Missing values leave the point off Fit × heat and fade it in Orbit. */
  fit?: number;
  heat?: number;
  /** Epoch ms of the last touch (or the nearest stand-in the page names in `touchLabel`). */
  touchedAt?: number;
  /** Drives dot size on a log scale: employees, amount. */
  weight?: number;
};
type Extra = { id: string; label: string; node: ReactNode };

const VIEWS: { id: UniverseView; label: string }[] = [
  { id: "orbit", label: "Orbit" },
  { id: "fit", label: "Fit × heat" },
  { id: "cold", label: "Going cold" },
];
const DAY = 86_400_000;
const MAX_DAYS = 365;
const HEIGHT = 300;

/** A stable angle in [0, 1) from an id, so dots keep their place across loads. */
function spin(id: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

export function UniverseChart({ object, points, rings, defaultView, touchLabel = "last touch", fitNote, extra }: {
  object: "account" | "contact" | "deal";
  points: UniversePoint[];
  rings: UniverseRing[];
  defaultView: UniverseView;
  touchLabel?: string;
  /** Why Fit × heat has nothing to draw on this list, shown in its place. */
  fitNote?: string;
  extra?: Extra;
}) {
  const key = `canon.universe.${object}`;
  const [view, setView] = useState<string>(defaultView);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(key);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- read the browser preference after mount so hydration matches.
      if (saved) setView(saved);
      setCollapsed(window.localStorage.getItem(`${key}.collapsed`) === "true");
    } catch { /* Storage may be disabled; keep the default. */ }
  }, [key]);
  const remember = (k: string, v: string) => { try { window.localStorage.setItem(k, v); } catch { /* still works this visit */ } };
  const pick = (v: string) => { setView(v); remember(key, v); };
  const toggle = () => { setCollapsed(!collapsed); remember(`${key}.collapsed`, String(!collapsed)); };
  const tabs = [...VIEWS, ...(extra ? [{ id: extra.id, label: extra.label }] : [])];
  const active = tabs.some((t) => t.id === view) ? view : defaultView;

  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, [collapsed, active]);

  const inspection = useRecordInspection();
  const router = useRouter();
  const open = (id: string) => (inspection ? inspection.open({ object, id }) : router.push(recordHref(object, id)));
  const [now] = useState(() => Date.now());
  const Chevron = collapsed ? ChevronRight : ChevronDown;

  return (
    <section aria-label="Record views" className="mb-4 border border-border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" aria-expanded={!collapsed} aria-controls={`universe-${object}`} onClick={toggle}
          className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <Chevron className="size-3.5" aria-hidden />{collapsed ? "Show chart" : "Hide chart"}
        </button>
        {!collapsed && (
          <div role="tablist" aria-label="Chart" className="flex flex-wrap gap-1">
            {tabs.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={active === t.id} onClick={() => pick(t.id)}
                className={cn("px-2 py-1 text-xs font-medium", active === t.id ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
                {t.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div id={`universe-${object}`} hidden={collapsed} className="mt-2">
        {!collapsed && (active === extra?.id ? extra.node : (
          <>
            <ul aria-label="Legend" className="mb-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {rings.map((r, i) => (
                <li key={r.label} className="flex items-center gap-1.5">
                  <span aria-hidden className="size-2.5 rounded-full" style={{ background: r.color }} />
                  {r.label} <span className="tabular-nums">{points.filter((p) => p.ring === i).length}</span>
                </li>
              ))}
            </ul>
            <div ref={box} className="relative w-full" style={{ height: HEIGHT }}>
              {width > 0 && (
                active === "orbit" ? <Orbit {...{ points, rings, width, open }} />
                : active === "fit" ? <FitHeat {...{ points, rings, width, open, fitNote }} />
                : <Cold {...{ points, rings, width, open, now, touchLabel }} />
              )}
            </div>
          </>
        ))}
      </div>
    </section>
  );
}

type DrawProps = { points: UniversePoint[]; rings: UniverseRing[]; width: number; open: (id: string) => void };

function radius(p: UniversePoint, scale: number) {
  return 3.5 + (p.weight && p.weight > 1 ? Math.min(Math.log10(p.weight), 7) * scale : 0);
}

function Dot({ p, x, y, r, color, open, opacity = 0.85, title }: { p: UniversePoint; x: number; y: number; r: number; color: string; open: (id: string) => void; opacity?: number; title: string }) {
  return (
    <circle cx={x} cy={y} r={r} fill={color} opacity={opacity} className="cursor-pointer outline-none hover:stroke-foreground focus-visible:stroke-foreground" strokeWidth={1.5}
      role="button" tabIndex={0} aria-label={title} onClick={() => open(p.id)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(p.id); } }}>
      <title>{title}</title>
    </circle>
  );
}

function pct(v?: number) { return v === undefined ? "–" : String(Math.round(v * 100)); }

function Orbit({ points, rings, width, open }: DrawProps) {
  const cx = width / 2, cy = HEIGHT / 2, R = Math.min(width, HEIGHT) / 2 - 8;
  const band = (R - 18) / Math.max(rings.length, 1);
  return (
    <svg width={width} height={HEIGHT} className="absolute inset-0" role="img" aria-label="Orbit: closest records in the centre">
      {rings.map((_, i) => <circle key={i} cx={cx} cy={cy} r={18 + band * (i + 1)} fill="none" stroke="var(--border)" />)}
      {points.map((p) => {
        const a = spin(p.id) * Math.PI * 2, rad = 18 + band * (p.ring + 0.15 + 0.7 * spin(p.id, 7));
        return <Dot key={p.id} p={p} x={cx + Math.cos(a) * rad} y={cy + Math.sin(a) * rad} r={radius(p, 0.8)} color={rings[p.ring]?.color ?? "var(--muted-foreground)"}
          opacity={p.fit === undefined ? 0.8 : 0.3 + 0.7 * p.fit} open={open} title={`${p.name} · ${rings[p.ring]?.label ?? ""}${p.fit === undefined ? "" : ` · fit ${pct(p.fit)}`}`} />;
      })}
      <circle cx={cx} cy={cy} r={12} fill="var(--foreground)" />
      <text x={cx} y={cy + 3.5} textAnchor="middle" fontSize={10} fontWeight={700} fill="var(--background)">You</text>
    </svg>
  );
}

function FitHeat({ points, rings, width, open, fitNote }: DrawProps & { fitNote?: string }) {
  const placed = points.filter((p) => p.fit !== undefined && p.heat !== undefined);
  if (!placed.length) return <p className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">{fitNote ?? "No records here have both a fit and a heat score yet."}</p>;
  const l = 24, r = 8, t = 6, b = 22, w = width - l - r, h = HEIGHT - t - b;
  const missing = points.length - placed.length;
  const corner = "fill-muted-foreground text-xs";
  return (
    <svg width={width} height={HEIGHT} className="absolute inset-0" role="img" aria-label="Fit across, heat up">
      <rect x={l + w / 2} y={t} width={w / 2} height={h / 2} fill="var(--stage-won)" opacity={0.08} />
      <line x1={l + w / 2} y1={t} x2={l + w / 2} y2={t + h} stroke="var(--border)" />
      <line x1={l} y1={t + h / 2} x2={l + w} y2={t + h / 2} stroke="var(--border)" />
      <line x1={l} y1={t + h} x2={l + w} y2={t + h} stroke="var(--muted-foreground)" />
      <text x={l + w - 4} y={t + 14} textAnchor="end" className="fill-foreground text-xs font-semibold">Work now</text>
      <text x={l + 6} y={t + 14} className={corner}>Hot, poor fit</text>
      <text x={l + w - 4} y={t + h - 6} textAnchor="end" className="fill-foreground text-xs font-semibold">Wake up</text>
      <text x={l + 6} y={t + h - 6} className={corner}>Let go</text>
      {placed.map((p) => <Dot key={p.id} p={p} x={l + p.fit! * w} y={t + (1 - p.heat!) * h} r={radius(p, 0.7)} color={rings[p.ring]?.color ?? "var(--muted-foreground)"} open={open}
        title={`${p.name} · fit ${pct(p.fit)} · heat ${pct(p.heat)}`} />)}
      <text x={l + w} y={HEIGHT - 4} textAnchor="end" className={corner}>ICP fit →{missing ? ` (${missing} without heat or fit not shown)` : ""}</text>
      <text x={12} y={t + h / 2} textAnchor="middle" transform={`rotate(-90 12 ${t + h / 2})`} className={corner}>Heat →</text>
    </svg>
  );
}

function Cold({ points, rings, width, open, now, touchLabel }: DrawProps & { now: number; touchLabel: string }) {
  // Only rings that hold a record get a lane, so a long pipeline with a few deals stays readable.
  const used = rings.map((_, i) => i).filter((i) => points.some((p) => p.ring === i));
  const laneOf = new Map(used.map((ring, lane) => [ring, lane]));
  const label = Math.min(110, Math.max(70, width * 0.2)), r = 76, b = 20, lane = (HEIGHT - b) / Math.max(used.length, 1);
  const span = width - label - r;
  const X = (days: number) => label + (Math.log(Math.min(days, MAX_DAYS) + 1) / Math.log(MAX_DAYS + 1)) * span;
  const never = width - r / 2;
  const marks = useMemo(() => [1, 7, 30, 90, 365], []);
  return (
    <svg width={width} height={HEIGHT} className="absolute inset-0" role="img" aria-label={`Days since ${touchLabel}, one lane per ring`}>
      {marks.map((d) => (
        <g key={d}>
          <line x1={X(d)} y1={0} x2={X(d)} y2={HEIGHT - b} stroke={d === 90 ? "var(--destructive)" : "var(--border)"} strokeDasharray={d === 90 ? "3 3" : undefined} />
          <text x={X(d)} y={HEIGHT - 5} textAnchor="middle" className="fill-muted-foreground text-xs">{d === 365 ? "1y+" : `${d}d`}</text>
        </g>
      ))}
      <text x={never} y={HEIGHT - 5} textAnchor="middle" className="fill-muted-foreground text-xs">never</text>
      {used.map((ring, i) => (
        <g key={rings[ring].label}>
          <line x1={0} y1={lane * (i + 1)} x2={width} y2={lane * (i + 1)} stroke="var(--border)" opacity={0.5} />
          <text x={0} y={lane * i + lane / 2 + 4} className="fill-foreground text-xs">{rings[ring].label}</text>
        </g>
      ))}
      {points.map((p) => {
        const days = p.touchedAt === undefined ? undefined : Math.max(0, (now - p.touchedAt) / DAY);
        const y = lane * (laneOf.get(p.ring) ?? 0) + lane / 2 + (spin(p.id, 3) - 0.5) * lane * 0.7;
        return <Dot key={p.id} p={p} x={days === undefined ? never + (spin(p.id, 5) - 0.5) * 16 : X(days)} y={y} r={Math.min(radius(p, 0.5), lane / 3)}
          color={rings[p.ring]?.color ?? "var(--muted-foreground)"} open={open}
          title={`${p.name} · ${days === undefined ? `no ${touchLabel}` : `${Math.round(days)} days since ${touchLabel}`}`} />;
      })}
    </svg>
  );
}
