"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useRecordInspection } from "./record-context";
import { recordHref } from "./record-target";
import { cn } from "@/lib/utils";
import { majorityRing, type Band, type ChartBin } from "../../../convex/lib/chartBins";

/**
 * One list's records drawn as one picture (#universe-views): Orbit for people (rings from most to least senior),
 * Fit × size or heat for accounts (what to do), Going cold or Closing for deals (time on a lane per stage). Each page
 * draws one; a page can add its own chart as a second tab (accounts keep the market treemap).
 */
export type UniverseView = "orbit" | "fit" | "cold";
export type UniverseRing = { label: string; color: string };
export type UniversePoint = {
  id: string;
  name: string;
  /** Index into `rings`: 0 is the innermost (closest) ring and the top lane. */
  ring: number;
  /** 0–1. Missing values leave the point off Fit and fade it in Orbit. */
  fit?: number;
  /** 0–1, the Fit chart's vertical axis (heat, or size before any heat exists). */
  y?: number;
  /** Epoch ms the Going cold axis measures from (`since`) or to (`until`). */
  at?: number;
  /** Drives dot size on a log scale: employees, amount. */
  weight?: number;
  /** Extra tooltip text. */
  detail?: string;
};
/** Fit's vertical axis: its name and the four corner verbs (top left, top right, bottom left, bottom right). */
export type FitAxis = { label: string; corners: [string, string, string, string] };
/** Going cold's horizontal axis: days since a past time, or days until a due date (overdue on the left). */
export type TimeAxis = { mode: "since" | "until"; label: string };
type Extra = { id: string; label: string; node: ReactNode };
/** A whole list already folded into cells (lib/chartBins.ts): Fit draws one bubble per cell instead of a dot per record. */
export type FitBins = {
  bins: ChartBin[]; x: Band[]; y: Band[]; yUnit: string; noun: string;
  /** The bubble the list is filtered to, if any: it is outlined and the rest fade. */
  selected?: { x: number; y: number };
  /** Filter the list to a bubble's records (pressing the selected one again clears it). */
  pick?: (x: number, y: number) => void;
};

const DAY = 86_400_000;
const MAX_DAYS = 365;
const HEIGHT = 300;

/** A stable angle in [0, 1) from an id, so dots keep their place across loads. */
function spin(id: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

export function UniverseChart({ object, view, title, note, points, bins, rings, axis, time, pickLane, extra }: {
  object: "account" | "contact" | "deal";
  view: UniverseView;
  /** The chart's name, shown as its tab beside `extra`. */
  title: string;
  /** One line under the legend: what the picture shows and what will change it. */
  note?: string;
  points: UniversePoint[];
  /** Fit only: the whole filtered list as cells; `points` is then ignored. */
  bins?: FitBins;
  rings: UniverseRing[];
  axis?: FitAxis;
  time?: TimeAxis;
  /**
   * Going cold: filter the list to a bubble's records, by its ring and its time bucket as whole days from today
   * (`from` inclusive, `to` exclusive; either open). Without it, a bubble of one record opens that record.
   */
  pickLane?: (ring: number, days: { from?: number; to?: number } | null) => void;
  extra?: Extra;
}) {
  const key = `canon.universe.${object}`;
  const [tab, setTab] = useState("main");
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- read the browser preference after mount so hydration matches.
      setTab(window.localStorage.getItem(`${key}.tab`) ?? "main");
      setCollapsed(window.localStorage.getItem(`${key}.collapsed`) === "true");
    } catch { /* Storage may be disabled; keep the default. */ }
  }, [key]);
  const remember = (k: string, v: string) => { try { window.localStorage.setItem(k, v); } catch { /* still works this visit */ } };
  const pick = (v: string) => { setTab(v); remember(`${key}.tab`, v); };
  const toggle = () => { setCollapsed(!collapsed); remember(`${key}.collapsed`, String(!collapsed)); };
  const tabs = extra ? [{ id: "main", label: title }, { id: extra.id, label: extra.label }] : [];
  const active = extra && tab === extra.id ? extra.id : "main";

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
  const counts = rings.map((_, i) => bins && view === "fit" ? bins.bins.reduce((n, b) => n + (b.rings[i] ?? 0), 0) : points.filter((p) => p.ring === i).length);
  // Only rings that hold a record get a lane, so a long pipeline with a few deals stays readable.
  const lanes = counts.flatMap((count, ring) => count > 0 ? [{ ring, count }] : []);
  const Chevron = collapsed ? ChevronRight : ChevronDown;

  return (
    <section aria-label={title} className="mb-4 border border-border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" aria-expanded={!collapsed} aria-controls={`universe-${object}`} onClick={toggle}
          className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <Chevron className="size-3.5" aria-hidden />{collapsed ? "Show chart" : "Hide chart"}
          {!extra && <span className="ml-1 text-foreground">{title}</span>}
        </button>
        {!collapsed && tabs.length > 0 && (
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
            {/* Going cold names its lanes in place; the others key the rings that hold a record. */}
            {view !== "cold" && (
              <ul aria-label="Legend" className="mb-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {rings.map((r, i) => ({ ...r, count: counts[i] })).filter((r) => r.count > 0).map((r) => (
                  <li key={r.label} className="flex items-center gap-1.5">
                    <span aria-hidden className="size-2.5 rounded-full" style={{ background: r.color }} />
                    {r.label} <span className="tabular-nums">{r.count.toLocaleString()}</span>
                  </li>
                ))}
              </ul>
            )}
            {note && <p className="mb-1 text-xs text-muted-foreground">{note}</p>}
            <div ref={box} className="relative w-full" style={{ height: view === "cold" ? coldLayout(width, lanes.length).height : HEIGHT }}>
              {width > 0 && (
                view === "orbit" ? <Orbit {...{ points, rings, width, open }} />
                : view === "fit" ? <Fit {...{ points, bins, rings, width, open, axis: axis ?? { label: "Heat", corners: ["Hot, poor fit", "Work now", "Let go", "Wake up"] } }} />
                : <Cold {...{ points, rings, lanes, width, open, now, pickLane, time: time ?? { mode: "since", label: "last touch" } }} />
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
          opacity={p.fit === undefined ? 0.8 : 0.3 + 0.7 * p.fit} open={open} title={`${p.name} · ${rings[p.ring]?.label ?? ""}${p.fit === undefined ? "" : ` · fit ${pct(p.fit)}`}${p.detail ? ` · ${p.detail}` : ""}`} />;
      })}
      <circle cx={cx} cy={cy} r={12} fill="var(--foreground)" />
      <text x={cx} y={cy + 3.5} textAnchor="middle" fontSize={10} fontWeight={700} fill="var(--background)">You</text>
    </svg>
  );
}

/** A bubble's radius: area grows with its count, capped by the room its cell has. */
function bubbleRadius(count: number, max: number, room: number) {
  return Math.max(3.5, Math.min(room, 4 + Math.sqrt(count / Math.max(max, 1)) * (room - 4)));
}

function Bubble({ x, y, r, color, title, count, onOpen, selected, faded }: { x: number; y: number; r: number; color: string; title: string; count: number; onOpen?: () => void; selected?: boolean; faded?: boolean }) {
  return (
    <g>
    <circle cx={x} cy={y} r={r} fill={color} fillOpacity={faded ? 0.25 : 0.7} stroke={selected ? "var(--foreground)" : color} strokeWidth={selected ? 2.5 : 1}
      aria-pressed={onOpen && selected !== undefined ? selected : undefined}
      className={cn("outline-none hover:stroke-foreground focus-visible:stroke-foreground", onOpen && "cursor-pointer")}
      tabIndex={0} role={onOpen ? "button" : "img"} aria-label={title} onClick={onOpen}
      onKeyDown={onOpen ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } } : undefined}>
      <title>{title}</title>
    </circle>
    {count > 1 && r >= 10 && <text x={x} y={y + 3.5} textAnchor="middle" fontSize={10} fontWeight={600} className="pointer-events-none fill-foreground">{count >= 1000 ? `${Math.round(count / 100) / 10}k` : count}</text>}
    </g>
  );
}

/** "5 Qualified, 3 New": a cell's records by ring, largest first. */
function ringSplit(counts: readonly number[], rings: UniverseRing[]) {
  return counts.map((n, i) => [n, rings[i]?.label ?? ""] as const).filter(([n]) => n > 0).sort((a, b) => b[0] - a[0])
    .map(([n, label]) => `${n.toLocaleString()} ${label}`).join(", ");
}

function Fit({ points, bins, rings, width, open, axis }: DrawProps & { bins?: FitBins; axis: FitAxis }) {
  const placed = bins ? [] : points.filter((p) => p.fit !== undefined && p.y !== undefined);
  if (bins ? !bins.bins.length : !placed.length) return <p className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">No records here have a fit score yet.</p>;
  const l = 24, r = 8, t = 6, b = 22, w = width - l - r, h = HEIGHT - t - b;
  const corner = "fill-muted-foreground text-xs", strong = "fill-foreground text-xs font-semibold";
  const [tl, tr, bl, br] = axis.corners;
  const max = bins ? Math.max(...bins.bins.map((c) => c.count)) : 0;
  const room = bins ? Math.min(w / bins.x.length, h / bins.y.length) / 2 + 6 : 0;
  return (
    <svg width={width} height={HEIGHT} className="absolute inset-0" role="img" aria-label={`Fit across, ${axis.label.toLowerCase()} up`}>
      <rect x={l + w / 2} y={t} width={w / 2} height={h / 2} fill="var(--stage-won)" opacity={0.08} />
      <line x1={l + w / 2} y1={t} x2={l + w / 2} y2={t + h} stroke="var(--border)" />
      <line x1={l} y1={t + h / 2} x2={l + w} y2={t + h / 2} stroke="var(--border)" />
      <line x1={l} y1={t + h} x2={l + w} y2={t + h} stroke="var(--muted-foreground)" />
      <text x={l + 6} y={t + 14} className={corner}>{tl}</text>
      <text x={l + w - 4} y={t + 14} textAnchor="end" className={strong}>{tr}</text>
      <text x={l + 6} y={t + h - 6} className={corner}>{bl}</text>
      <text x={l + w - 4} y={t + h - 6} textAnchor="end" className={strong}>{br}</text>
      {bins ? [...bins.bins].sort((a, c) => c.count - a.count).map((c) => {
        const ring = majorityRing(c);
        const on = bins.selected?.x === c.x && bins.selected?.y === c.y;
        return <Bubble key={`${c.x}:${c.y}`} selected={on} faded={Boolean(bins.selected) && !on}
          onOpen={bins.pick ? () => bins.pick!(c.x, c.y) : undefined} x={l + ((c.x + 0.5) / bins.x.length) * w} y={t + (1 - (c.y + 0.5) / bins.y.length) * h}
          r={bubbleRadius(c.count, max, room)} count={c.count} color={rings[ring]?.color ?? "var(--muted-foreground)"}
          title={`${c.count.toLocaleString()} ${bins.noun} · fit ${bins.x[c.x]?.label} · ${bins.y[c.y]?.label} ${bins.yUnit} · ${ringSplit(c.rings, rings)}${bins.pick ? (on ? " · click to clear" : " · click to list them") : ""}`} />;
      }) : placed.map((p) => <Dot key={p.id} p={p} x={l + p.fit! * w} y={t + (1 - p.y!) * h} r={radius(p, 0.7)} color={rings[p.ring]?.color ?? "var(--muted-foreground)"} open={open}
        title={`${p.name} · fit ${pct(p.fit)}${p.detail ? ` · ${p.detail}` : ""}`} />)}
      <text x={l + w} y={HEIGHT - 4} textAnchor="end" className={corner}>ICP fit →</text>
      <text x={12} y={t + h / 2} textAnchor="middle" transform={`rotate(-90 12 ${t + h / 2})`} className={corner}>{axis.label} →</text>
    </svg>
  );
}

/** Going cold's time buckets, as [from, to) in days; `null` is the no-date bucket at the right edge. */
const SINCE_BUCKETS: [number, number, string][] = [[0, 1, "under a day"], [1, 7, "1–7 days"], [7, 30, "7–30 days"], [30, 90, "30–90 days"], [90, 365, "90 days–1 year"], [365, Infinity, "over a year"]];
const UNTIL_BUCKETS: [number, number, string][] = [[-Infinity, 0, "overdue"], [0, 7, "0–7 days"], [7, 30, "7–30 days"], [30, 90, "30–90 days"], [90, 365, "90 days–1 year"], [365, Infinity, "over a year"]];

/**
 * Going cold's sizes. A lane names its ring beside its bubbles, or above them on a phone, where a stage's name would
 * take half the width. Lanes keep a readable height, so a long pipeline makes the chart taller.
 */
function coldLayout(width: number, lanes: number) {
  const stacked = width < 560, axis = 20;
  const height = Math.max(stacked ? 0 : HEIGHT, lanes * (stacked ? 46 : 28) + axis);
  return { stacked, axis, height, lane: (height - axis) / Math.max(lanes, 1), label: stacked ? 8 : Math.min(200, width * 0.24), name: stacked ? 18 : 0 };
}

function Cold({ points, rings, lanes, width, open, now, time, pickLane }: DrawProps & { lanes: { ring: number; count: number }[]; now: number; time: TimeAxis; pickLane?: (ring: number, days: { from?: number; to?: number } | null) => void }) {
  const laneOf = new Map(lanes.map(({ ring }, lane) => [ring, lane]));
  const { stacked, axis: b, height, lane, label, name } = coldLayout(width, lanes.length);
  const r = 76;
  const span = width - label - r;
  const log = (d: number) => Math.log(Math.min(d, MAX_DAYS) + 1) / Math.log(MAX_DAYS + 1);
  // `until` keeps the first fifth for overdue (up to 90 days late), then today onward on the same log scale.
  const X = time.mode === "since" ? (d: number) => label + log(d) * span
    : (d: number) => d < 0 ? label + (1 - Math.min(-d, 90) / 90) * span * 0.18 : label + span * 0.2 + log(d) * span * 0.8;
  const none = width - r / 2;
  const marks: [number, string][] = time.mode === "since"
    ? [[1, "1d"], [7, "7d"], [30, "30d"], [90, "90d"], [365, "1y+"]]
    : [[-60, stacked ? "late" : "overdue"], [0, "today"], [7, "7d"], [30, "30d"], [90, "90d"], [365, "1y+"]];
  const alarm = time.mode === "since" ? 90 : 0;
  // Due dates count whole calendar days from local midnight, so a deal closing today sits on the today line.
  const today = new Date(now).setHours(0, 0, 0, 0);
  const buckets = time.mode === "since" ? SINCE_BUCKETS : UNTIL_BUCKETS;
  // One bubble per lane and time bucket: a pipeline of hundreds of deals reads as a few dozen bubbles.
  const cells = new Map<string, { ring: number; bucket: number; members: UniversePoint[]; weight: number }>();
  for (const p of points) {
    const days = p.at === undefined ? undefined : time.mode === "since" ? Math.max(0, (now - p.at) / DAY) : Math.round((p.at - today) / DAY);
    const bucket = days === undefined ? -1 : buckets.findIndex(([from, to]) => days >= from && days < to);
    const key = `${p.ring}:${bucket}`;
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = { ring: p.ring, bucket, members: [], weight: 0 });
    cell.members.push(p);
    cell.weight += p.weight ?? 0;
  }
  const max = Math.max(10, ...[...cells.values()].map((c) => c.members.length));
  const centre = (bucket: number) => {
    if (bucket < 0) return none;
    const [from, to] = buckets[bucket];
    if (from === -Infinity) return X(-45);
    return (X(from) + X(Number.isFinite(to) ? to : MAX_DAYS)) / 2;
  };
  const room = Math.min((lane - name) / 2 - 2, 26);
  return (
    <>
    <ul aria-label="Legend" className="pointer-events-none absolute inset-0 z-10 text-xs">
      {lanes.map(({ ring, count }, i) => (
        <li key={rings[ring].label} className="absolute left-0 flex items-center gap-1.5 bg-background pr-1" style={{ top: lane * i + 1, height: (name || lane) - 2, maxWidth: stacked ? width : label - 8 }}>
          <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ background: rings[ring].color }} />
          <span className="pointer-events-auto truncate" title={rings[ring].label}>{rings[ring].label}</span>
          <span className="tabular-nums text-muted-foreground">{count.toLocaleString()}</span>
        </li>
      ))}
    </ul>
    <svg width={width} height={height} className="absolute inset-0" role="img" aria-label={`Days ${time.mode} ${time.label}, one lane per ring`}>
      {time.mode === "until" && <rect x={label} y={0} width={span * 0.2} height={height - b} fill="var(--destructive)" opacity={0.06} />}
      {marks.map(([d, text]) => (
        <g key={d}>
          {d !== -60 && <line x1={X(d)} y1={0} x2={X(d)} y2={height - b} stroke={d === alarm ? "var(--destructive)" : "var(--border)"} strokeDasharray={d === alarm ? "3 3" : undefined} />}
          <text x={X(d)} y={height - 5} textAnchor="middle" className="fill-muted-foreground text-xs">{text}</text>
        </g>
      ))}
      <text x={none} y={height - 5} textAnchor="middle" className="fill-muted-foreground text-xs">{time.mode === "since" ? "never" : "no date"}</text>
      {lanes.map(({ ring }, i) => <line key={ring} x1={0} y1={lane * (i + 1)} x2={width} y2={lane * (i + 1)} stroke="var(--border)" opacity={0.5} />)}
      {[...cells.values()].sort((a, c) => c.members.length - a.members.length).map((c) => {
        const n = c.members.length;
        const when = c.bucket < 0 ? `no ${time.label}` : time.mode === "since" ? `${buckets[c.bucket][2]} since ${time.label}`
          : c.bucket === 0 ? `${time.label} date passed` : `${time.label} in ${buckets[c.bucket][2]}`;
        const names = c.members.slice(0, 5).map((p) => p.name).join(", ") + (n > 5 ? ` and ${n - 5} more` : "");
        const only = n === 1 ? c.members[0] : undefined;
        return <Bubble key={`${c.ring}:${c.bucket}`} x={centre(c.bucket)} y={lane * (laneOf.get(c.ring) ?? 0) + (lane + name) / 2}
          r={bubbleRadius(n, max, room)} count={n} color={rings[c.ring]?.color ?? "var(--muted-foreground)"}
          title={`${only ? only.name : `${n} · ${names}`} · ${rings[c.ring]?.label ?? ""} · ${when}${pickLane ? " · click to list them" : ""}`}
          onOpen={pickLane ? () => {
            const [from, to] = c.bucket < 0 ? [undefined, undefined] : buckets[c.bucket];
            pickLane(c.ring, c.bucket < 0 ? null : { ...(Number.isFinite(from) ? { from } : {}), ...(Number.isFinite(to) ? { to } : {}) });
          } : only ? () => open(only.id) : undefined} />;
      })}
    </svg>
    </>
  );
}
