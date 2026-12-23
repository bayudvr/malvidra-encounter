"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Circle,
  Group,
  Image as KonvaImage,
  Layer,
  Line,
  Rect,
  Stage,
  Text,
} from "react-konva";
import type Konva from "konva";
import type { RealtimeChannel } from "@supabase/supabase-js";

import { useImage } from "@/lib/useImage";
import { useToast } from "@/components/toast";
import { TokenBattleStats } from "@/components/scene/TokenBattleStats";
import { TokenCharacterSheet } from "@/components/scene/TokenCharacterSheet";
import { rollLoot, type LootResult } from "@/lib/loot";
import { stripTags } from "@/lib/reference/render";
import type { RoomStore } from "@/lib/room/useRoomState";
import type {
  Combatant,
  FogDoor,
  Scene,
  SceneDrawing,
  Token,
  TokenCounter,
  TokenUpdate,
} from "@/lib/room/types";
import { TokenSprite } from "@/components/scene/TokenSprite";
import { shouldRevealTokenStats } from "@/lib/scene/combatVisuals";

type ActiveAoe = {
  id: string;
  userId: string;
  sceneId: string;
  authorName: string;
  mode: "cone" | "line" | "cube" | "circle";
  aoe: { originX: number; originY: number; x: number; y: number };
  lineWidthFt: number;
};

const MIN_SCALE = 0.15;
const MAX_SCALE = 4;
// How long a speech bubble (chat message spoken "as" a token) stays visible.
const BUBBLE_TTL_MS = 8000;
// Live token drag broadcast: send rate while moving, keep-alive while held still, and how
// long a receiver keeps a remote drag with no update before assuming the dragger vanished.
const TOKEN_DRAG_SEND_MS = 66;
const TOKEN_DRAG_HEARTBEAT_MS = 1000;
const TOKEN_DRAG_STALE_MS = 3000;
// Longer than TokenSprite's glide (0.1s) so the final glide finishes before handing back.
const TOKEN_DRAG_SETTLE_MS = 150;
// Pen colors for freehand drawing (Draw tool).
const DRAW_COLORS = ["#f59e0b", "#ef4444", "#22c55e", "#38bdf8", "#e879f9", "#f5f5f5"];
// Pen thickness in screen px — converted to map px at the drawer's zoom when the stroke starts.
const DRAW_WIDTH_PX = 3;
// Live pen strokes are broadcast while drawing; the completed stroke is still persisted once.
const DRAW_LIVE_SEND_MS = 50;
const DRAW_LIVE_STALE_MS = 3000;
// How long a right-click ping stays on screen.
const PING_MS = 2500;
const LASER_SEND_MS = 50;
const LASER_STALE_MS = 2000;
const TARGET_STALE_MS = 120000;
// Pings are colored per person — a fixed palette (not colorFromString's hsl(), which Konva
// doesn't parse in its space-separated form) picked by a hash of the user id.
const PING_COLORS = ["#f59e0b", "#38bdf8", "#22c55e", "#e879f9", "#ef4444", "#facc15", "#2dd4bf"];

function pingColorFor(userId: string) {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  return PING_COLORS[Math.abs(hash) % PING_COLORS.length];
}

type Ping = { id: string; x: number; y: number; color: string; name: string };
type LaserPointer = {
  x: number;
  y: number;
  color: string;
  name: string;
  at: number;
};

type TargetLock = {
  sourceId: string;
  targetId: string;
  name: string;
  color: string;
  at: number;
  normalRangeFt?: number | null;
  longRangeFt?: number | null;
  attackModifier?: number;
};

type CoverHint = {
  level: "none" | "half" | "full";
  label: string;
  blockers: string[];
};

// Splits a trailing " <number>" off a label, e.g. "Goblin 2" -> ("Goblin", 2).
// A label with no trailing number is its own base with an implicit 0.
function splitLabel(label: string): { base: string; num: number } {
  const m = label.match(/^(.*\S)\s+(\d+)$/);
  return m ? { base: m[1], num: parseInt(m[2], 10) } : { base: label, num: 0 };
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Next default name for a duplicate: strips any existing " N" suffix off the
// source label, then picks one past the highest " N" already used on a token
// sharing that base name in the scene — so "Goblin" -> "Goblin 1" -> "Goblin 2".
function nextDuplicateLabel(sourceLabel: string, tokens: Token[]): string {
  const { base } = splitLabel(sourceLabel);
  const re = new RegExp(`^${escapeRegExp(base)}(?:\\s+(\\d+))?$`);
  let max = 0;
  for (const t of tokens) {
    const m = t.label.match(re);
    if (!m) continue;
    const n = m[1] ? parseInt(m[1], 10) : 0;
    if (n > max) max = n;
  }
  return `${base} ${max + 1}`;
}

type Pt = { x: number; y: number };

function cross(o: Pt, a: Pt, b: Pt) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

// Do segments p1-p2 and p3-p4 cross? (proper-intersection test; touching
// endpoints/collinear overlap are edge cases this ignores — fine for
// "did the token's drag path cross this door" purposes.)
function segmentsIntersect(p1: Pt, p2: Pt, p3: Pt, p4: Pt) {
  const d1 = cross(p3, p4, p1);
  const d2 = cross(p3, p4, p2);
  const d3 = cross(p1, p2, p3);
  const d4 = cross(p1, p2, p4);
  return (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  );
}

function segmentPassesThroughCircle(a: Pt, b: Pt, center: Pt, radius: number) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  if (len2 <= 0.0001) return false;
  const t = ((center.x - a.x) * abx + (center.y - a.y) * aby) / len2;
  // Ignore circles effectively sitting on the attacker/target endpoint.
  if (t <= 0.04 || t >= 0.96) return false;
  const x = a.x + abx * t;
  const y = a.y + aby * t;
  return Math.hypot(center.x - x, center.y - y) < radius;
}

function coverHintBetween(
  source: Token,
  target: Token,
  tokens: Token[],
  walls: { points: [number, number][] }[],
  doors: FogDoor[],
  gridSize: number,
): CoverHint {
  const targetRadius = (target.size * gridSize) / 2;
  const sampleOffset = targetRadius * 0.58;
  const samples: Pt[] = [
    { x: target.x, y: target.y },
    { x: target.x - sampleOffset, y: target.y },
    { x: target.x + sampleOffset, y: target.y },
    { x: target.x, y: target.y - sampleOffset },
    { x: target.x, y: target.y + sampleOffset },
  ];
  const sourcePoint = { x: source.x, y: source.y };
  const creatureBlockers = new Set<string>();
  let hardBlockedRays = 0;
  let anyBlockedRay = false;

  function hardObstacleBlocks(end: Pt) {
    for (const wall of walls) {
      const pts = wall.points;
      for (let i = 0; i < pts.length; i++) {
        const a = { x: pts[i][0], y: pts[i][1] };
        const b = { x: pts[(i + 1) % pts.length][0], y: pts[(i + 1) % pts.length][1] };
        if (segmentsIntersect(sourcePoint, end, a, b)) return true;
      }
    }
    return doors.some(
      (door) =>
        !door.is_open &&
        segmentsIntersect(
          sourcePoint,
          end,
          { x: door.x1, y: door.y1 },
          { x: door.x2, y: door.y2 },
        ),
    );
  }

  for (const sample of samples) {
    const hardBlocked = hardObstacleBlocks(sample);
    if (hardBlocked) {
      hardBlockedRays += 1;
      anyBlockedRay = true;
      continue;
    }

    for (const blocker of tokens) {
      if (
        blocker.id === source.id ||
        blocker.id === target.id ||
        blocker.is_hidden
      ) {
        continue;
      }
      // Tokens are circular on the canvas. Slightly shrink the visual radius so a
      // line merely grazing the ring doesn't claim cover.
      const blockerRadius = (blocker.size * gridSize) / 2 * 0.82;
      if (
        segmentPassesThroughCircle(
          sourcePoint,
          sample,
          { x: blocker.x, y: blocker.y },
          blockerRadius,
        )
      ) {
        creatureBlockers.add(blocker.label);
        anyBlockedRay = true;
        break;
      }
    }
  }

  // Creatures grant a cover hint but never total cover here. Total cover is reserved
  // for every sampled ray being cut by a hard wall / closed door.
  if (hardBlockedRays === samples.length) {
    return { level: "full", label: "Full Cover", blockers: [] };
  }
  if (anyBlockedRay) {
    return {
      level: "half",
      label: "Half Cover",
      blockers: [...creatureBlockers],
    };
  }
  return { level: "none", label: "No Cover", blockers: [] };
}

// Distance along a ray from `origin` in direction `dir` (unit vector, but
// doesn't need to be — only its direction matters) to where it crosses
// segment a-b, or null if it doesn't. Standard ray/segment intersection via
// the "2D visibility" formulation: v3 is dir rotated 90°, so both v2·v3 and
// v1·v3 reduce to plain dot products instead of a full 2x2 solve.
function rayIntersectSegment(
  origin: Pt,
  dir: Pt,
  a: Pt,
  b: Pt,
): number | null {
  const v1 = { x: origin.x - a.x, y: origin.y - a.y };
  const v2 = { x: b.x - a.x, y: b.y - a.y };
  const v3 = { x: -dir.y, y: dir.x };
  const denom = v2.x * v3.x + v2.y * v3.y;
  if (Math.abs(denom) < 1e-10) return null; // ray parallel to segment
  const t1 = (v2.x * v1.y - v2.y * v1.x) / denom; // distance along the ray
  const t2 = (v1.x * v3.x + v1.y * v3.y) / denom; // fraction along the segment
  if (t1 < 0 || t2 < 0 || t2 > 1) return null;
  return t1;
}

// A token's line-of-sight vision area: a fan of rays from `origin` out to
// `radius`, stopped short by whichever occluder segment (wall/room edge)
// each ray hits first. Sampling every occluder endpoint (±epsilon, to catch
// the sliver of visibility just past a corner) gives the polygon a sharp
// edge exactly at each wall corner; the coarse circle samples fill in the
// open space between occluders so it reads as a circle, not a jagged
// few-sided fan, when nothing is nearby to block it. Result is always a
// valid simple polygon (star-shaped from `origin` by construction — points
// are emitted in angle order around it).
function computeVisibilityPolygon(
  origin: Pt,
  radius: number,
  occluders: [Pt, Pt][],
): Pt[] {
  const EPS = 0.0001;
  const angles = new Set<number>();
  const CIRCLE_SAMPLES = 90;
  for (let i = 0; i < CIRCLE_SAMPLES; i++) {
    angles.add((i / CIRCLE_SAMPLES) * Math.PI * 2);
  }
  for (const [a, b] of occluders) {
    for (const p of [a, b]) {
      const ang = Math.atan2(p.y - origin.y, p.x - origin.x);
      angles.add(ang);
      angles.add(ang + EPS);
      angles.add(ang - EPS);
    }
  }
  return Array.from(angles)
    .sort((a, b) => a - b)
    .map((ang) => {
      const dir = { x: Math.cos(ang), y: Math.sin(ang) };
      let dist = radius;
      for (const [a, b] of occluders) {
        const t = rayIntersectSegment(origin, dir, a, b);
        if (t != null && t < dist) dist = t;
      }
      return { x: origin.x + dir.x * dist, y: origin.y + dir.y * dist };
    });
}

function closestPointOnSegment(p: Pt, a: Pt, b: Pt) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2;
  t = Math.max(0, Math.min(1, t));
  return { x: a.x + t * abx, y: a.y + t * aby, t };
}

// A door isn't stored with a polygon id on purpose (migration 0012), so
// "which room does this door belong to" is recomputed: a door belongs to a
// polygon when its midpoint sits on one of that polygon's edges. Doors are
// placed exactly on an edge by placeDoorNear, so the tolerance only absorbs
// floating-point drift.
function doorOnPolygon(
  door: { x1: number; y1: number; x2: number; y2: number },
  points: [number, number][],
  tol: number,
) {
  const mid = { x: (door.x1 + door.x2) / 2, y: (door.y1 + door.y2) / 2 };
  for (let i = 0; i < points.length; i++) {
    const a = { x: points[i][0], y: points[i][1] };
    const b = {
      x: points[(i + 1) % points.length][0],
      y: points[(i + 1) % points.length][1],
    };
    const c = closestPointOnSegment(mid, a, b);
    if (Math.hypot(mid.x - c.x, mid.y - c.y) <= tol) return true;
  }
  return false;
}

// D&D 5e size categories -> grid-square footprint. Small and Medium are
// mechanically identical (1 square) per the rules — that's not a bug here.
const DND_SIZES = [
  { label: "Tiny", value: 0.5 },
  { label: "Small", value: 1 },
  { label: "Medium", value: 1 },
  { label: "Large", value: 2 },
  { label: "Huge", value: 3 },
  { label: "Gargantuan", value: 4 },
];

export function SceneCanvas({
  room,
  scene,
  castMode = false,
}: {
  room: RoomStore;
  scene: Scene;
  /**
   * Projector / "Cast" screen: renders the player's perspective (fog opaque,
   * hidden tokens gone, no DM stats), all local interaction is disabled, and
   * the viewport mirrors whatever the DM is looking at via a Realtime
   * broadcast channel instead of panning/zooming on its own.
   */
  castMode?: boolean;
}) {
  const toast = useToast();
  const isDM = room.role === "dm";
  const readOnly = castMode || room.role === "spectator";

  // Speech bubbles (TokenSprite) — latest still-fresh chat message spoken as
  // each token. room.chatMessages is oldest-first and room-wide (not
  // scene-scoped), so this naturally only surfaces tokens that exist in the
  // currently-viewed scene; a message for a token on another scene just never
  // matches anything here. Ticks every second purely to expire old bubbles —
  // nothing re-renders this on its own once BUBBLE_TTL_MS has passed.
  const [bubbleNow, setBubbleNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setBubbleNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const speechByToken = useMemo(() => {
    const latest = new Map<string, { body: string; createdAt: number }>();
    for (const m of room.chatMessages) {
      if (!m.token_id) continue;
      latest.set(m.token_id, { body: m.body, createdAt: new Date(m.created_at).getTime() });
    }
    const active = new Map<string, string>();
    for (const [tokenId, msg] of latest) {
      if (bubbleNow - msg.createdAt < BUBBLE_TTL_MS) active.set(tokenId, msg.body);
    }
    return active;
  }, [room.chatMessages, bubbleNow]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [view, setView] = useState({ scale: 0.6, x: 40, y: 40 });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const forceFollow = !isDM && !castMode && !!room.room?.force_view_sync;
  // Token selection is a set — one token shows the inspector, several show the
  // bulk-action bar and drag/hide together. DM only.
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [sheetTokenId, setSheetTokenId] = useState<string | null>(null);
  // Shift held: suppresses stage panning so a shift-drag on empty map draws a
  // marquee instead. Reset on blur so it can't get stuck.
  const [shiftHeld, setShiftHeld] = useState(false);
  // Select tool (DM): the same marquee/additive-click as holding Shift, but as a toggle — for
  // tablets and for anyone who doesn't know the Shift shortcut.
  const [selectMode, setSelectMode] = useState(false);
  const selecting = shiftHeld || selectMode;
  const [marquee, setMarquee] = useState<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  } | null>(null);
  const marqueeDrawing = useRef(false);
  // Set on drag-start when the grabbed token is part of a multi-selection —
  // every selected token then moves by the same delta.
  const multiDragRef = useRef<{
    anchorId: string;
    anchorStart: Pt;
    positions: Map<string, { x: number; y: number; size: number }>;
  } | null>(null);
  const [ruler, setRuler] = useState<{
    startX: number;
    startY: number;
    x: number;
    y: number;
  } | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [measureMenu, setMeasureMenu] = useState(false);
  const [mobileToolMore, setMobileToolMore] = useState(false);
  const measureDrawing = useRef(false);
  const lastPinch = useRef<{ dist: number; cx: number; cy: number } | null>(null);
  const didPinch = useRef(false);

  const [fogMenu, setFogMenu] = useState(false);
  const [drawingPolygon, setDrawingPolygon] = useState(false);
  const [polygonPoints, setPolygonPoints] = useState<Pt[]>([]);
  const [polyCursor, setPolyCursor] = useState<Pt | null>(null);
  const [addingDoor, setAddingDoor] = useState(false);
  // Fog/door/wall rows this session created, newest last — Ctrl+Z pops and deletes.
  const fogUndo = useRef<{ kind: "polygon" | "door" | "wall"; id: string }[]>([]);

  // Inner walls: same freehand-polygon authoring as fog rooms above, but the
  // shape is never filled/revealed — its edges just block token movement.
  const [drawingWall, setDrawingWall] = useState(false);
  const [wallPoints, setWallPoints] = useState<Pt[]>([]);
  const [wallCursor, setWallCursor] = useState<Pt | null>(null);
  // Per-token last-known-valid position during a drag, seeded on drag-start —
  // advances a tick at a time as long as the step doesn't cross a wall, so a
  // token dragged fast still stops right at the wall instead of tunnelling
  // through between two sampled positions.
  const dragOrigin = useRef<Map<string, Pt>>(new Map());

  const [aoeMenu, setAoeMenu] = useState(false);
  const [aoeMode, setAoeMode] = useState<
    "cone" | "line" | "cube" | "circle" | null
  >(null);
  const [aoeLineWidthFt, setAoeLineWidthFt] = useState(5);
  const aoeRef = useRef<ActiveAoe["aoe"] | null>(null);
  const aoeDrawing = useRef(false);

  // Each template has its own id, so drawing another never replaces an active area.
  const [remoteAoes, setRemoteAoes] = useState<Map<string, ActiveAoe>>(new Map());
  const activeAoesRef = useRef(new Map<string, ActiveAoe>());
  const aoeIdRef = useRef<string | null>(null);
  const removedAoesRef = useRef(new Set<string>());
  const [aoeListOpen, setAoeListOpen] = useState(false);
  const aoeChannelRef = useRef<RealtimeChannel | null>(null);

  // Freehand drawing (Owlbear-style pen) — everyone can draw, strokes are saved to
  // scene_drawings and stay until erased. `stroke` is the one in progress (flat [x, y, ...]).
  const [drawMode, setDrawMode] = useState<"pen" | "eraser" | null>(null);
  const [drawColor, setDrawColor] = useState(DRAW_COLORS[0]);
  const [stroke, setStroke] = useState<{ points: number[]; width: number } | null>(null);
  const strokeDrawing = useRef(false);

  // In-progress freehand strokes from other connected users. These are broadcast-only:
  // once the drawer releases, the persisted scene_drawings row replaces this preview.
  const [remoteStrokes, setRemoteStrokes] = useState<
    Map<string, { points: number[]; color: string; width: number; at: number }>
  >(new Map());
  const drawLiveChannelRef = useRef<RealtimeChannel | null>(null);
  const drawLiveLastSent = useRef(0);

  // Right-click pings + shared laser pointer use one ephemeral room channel.
  const [pings, setPings] = useState<Ping[]>([]);
  const pingChannelRef = useRef<RealtimeChannel | null>(null);
  const [remoteLasers, setRemoteLasers] = useState<Map<string, LaserPointer>>(new Map());
  const [localLaser, setLocalLaser] = useState<Pt | null>(null);
  const [laserMode, setLaserMode] = useState(false);
  const [laserKeyHeld, setLaserKeyHeld] = useState(false);
  const laserDrawing = useRef(false);
  const laserLastSent = useRef(0);
  const laserActive = laserMode || laserKeyHeld;

  // Shared targeting is ephemeral. Target mode is a two-tap flow: choose attacker, then target.
  const [targetMode, setTargetMode] = useState(false);
  const [targetSourceId, setTargetSourceId] = useState<string | null>(null);
  const [localTargetLock, setLocalTargetLock] = useState<TargetLock | null>(null);
  const [remoteTargetLocks, setRemoteTargetLocks] = useState<Map<string, TargetLock>>(new Map());
  const [attackNormalRange, setAttackNormalRange] = useState("");
  const [attackLongRange, setAttackLongRange] = useState("");
  const [attackModifier, setAttackModifier] = useState("0");

  const [mapImage, mapImageStatus] = useImage(scene.map_url);

  // Reset selection and any in-progress map tool when scene changes
  useEffect(() => {
    setSelectedIds([]);
    setDrawingPolygon(false);
    setPolygonPoints([]);
    setAddingDoor(false);
    setDrawingWall(false);
    setWallPoints([]);
    setAoeMode(null);
    aoeRef.current = null;
    aoeIdRef.current = null;
    aoeDrawing.current = false;
    setAoeListOpen(false);
    setDrawMode(null);
    setSelectMode(false);
    setStroke(null);
    strokeDrawing.current = false;
    setPings([]);
    setRemoteLasers(new Map());
    setLocalLaser(null);
    setLaserMode(false);
    setLaserKeyHeld(false);
    laserDrawing.current = false;
    setTargetMode(false);
    setTargetSourceId(null);
    setLocalTargetLock(null);
    setRemoteTargetLocks(new Map());
    setAttackNormalRange("");
    setAttackLongRange("");
    setAttackModifier("0");
    fogUndo.current = [];
  }, [scene.id]);

  // Ctrl/Cmd-Z: while drawing, drop the last point; otherwise undo the last
  // fog polygon, door, or wall this session added.
  useEffect(() => {
    if (!isDM) return;
    function onKey(e: KeyboardEvent) {
      if (e.shiftKey || !(e.metaKey || e.ctrlKey)) return;
      if (e.key.toLowerCase() !== "z") return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable)
      )
        return;
      if (drawingPolygon && polygonPoints.length > 0) {
        e.preventDefault();
        undoPolygonPoint();
        return;
      }
      if (drawingWall && wallPoints.length > 0) {
        e.preventDefault();
        undoWallPoint();
        return;
      }
      const last = fogUndo.current.pop();
      if (!last) return;
      e.preventDefault();
      if (last.kind === "polygon") void deletePolygon(last.id);
      else if (last.kind === "wall") void deleteWall(last.id);
      else void deleteDoor(last.id);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // deletePolygon/deleteDoor/deleteWall/undoPolygonPoint/undoWallPoint are
    // recreated each render but don't close over anything stale that matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDM, drawingPolygon, polygonPoints.length, drawingWall, wallPoints.length]);

  // Track the Shift key so a shift-drag on empty map draws a selection
  // marquee rather than panning the stage.
  useEffect(() => {
    if (!isDM) return;
    function onDown(e: KeyboardEvent) {
      if (e.key === "Shift") setShiftHeld(true);
    }
    function onUp(e: KeyboardEvent) {
      if (e.key === "Shift") setShiftHeld(false);
    }
    function onBlur() {
      setShiftHeld(false);
    }
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [isDM]);

  // Desktop shortcut: hold L to use the shared laser without switching tools.
  useEffect(() => {
    if (readOnly) return;
    function editableTarget(target: EventTarget | null) {
      const el = target as HTMLElement | null;
      return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
    }
    function onDown(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== "l" || editableTarget(e.target) || e.repeat) return;
      setLaserKeyHeld(true);
    }
    function onUp(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== "l") return;
      setLaserKeyHeld(false);
      laserDrawing.current = false;
      setLocalLaser(null);
      pingChannelRef.current?.send({
        type: "broadcast",
        event: "laser-clear",
        payload: { userId: room.userId, sceneId: scene.id },
      });
    }
    function onBlur() {
      setLaserKeyHeld(false);
      laserDrawing.current = false;
      setLocalLaser(null);
      pingChannelRef.current?.send({
        type: "broadcast",
        event: "laser-clear",
        payload: { userId: room.userId, sceneId: scene.id },
      });
    }
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [readOnly, room.userId, scene.id]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // --- Cast screen viewport mirroring -------------------------------------
  // The DM broadcasts its viewport on every pan/zoom; a cast screen applies it
  // verbatim. Ephemeral broadcast (no DB writes) on a per-room channel.
  const castChannelRef = useRef<RealtimeChannel | null>(null);
  const viewRef = useRef(view);
  const sizeRef = useRef(size);
  const followRef = useRef(forceFollow);
  const sceneIdRef = useRef(scene.id);
  useEffect(() => { followRef.current = forceFollow; }, [forceFollow]);
  useEffect(() => { sizeRef.current = size; }, [size]);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    sceneIdRef.current = scene.id;
  }, [scene.id]);

  // Broadcast the DM's map centre to cast screens and force-follow players.
  // A persisted room flag (DM-write RLS) authorizes player camera following.
  useEffect(() => {
    const channel = room.supabase.channel(`cast:${scene.room_id}`, {
      config: { broadcast: { self: false } },
    });
    castChannelRef.current = channel;
    channel.on("broadcast", { event: "view" }, ({ payload }) => {
      if (isDM || (!castMode && !followRef.current)) return;
      const p = payload as { sceneId?: string; scale?: number; x?: number; y?: number; centerX?: number; centerY?: number };
      if (p.sceneId !== sceneIdRef.current || typeof p.scale !== "number" || !Number.isFinite(p.scale)) return;
      if (p.scale < MIN_SCALE || p.scale > MAX_SCALE) return;
      if (typeof p.centerX === "number" && Number.isFinite(p.centerX) && typeof p.centerY === "number" && Number.isFinite(p.centerY)) {
        const { w, h } = sizeRef.current;
        setView({ scale: p.scale, x: w / 2 - p.centerX * p.scale, y: h / 2 - p.centerY * p.scale });
      } else if (typeof p.x === "number" && Number.isFinite(p.x) && typeof p.y === "number" && Number.isFinite(p.y)) {
        setView({ scale: p.scale, x: p.x, y: p.y });
      }
    });
    if (isDM) {
      const resend = () => {
        const v = viewRef.current;
        const { w, h } = sizeRef.current;
        channel.send({ type: "broadcast", event: "view", payload: {
          sceneId: sceneIdRef.current, ...v,
          centerX: (w / 2 - v.x) / v.scale,
          centerY: (h / 2 - v.y) / v.scale,
        } });
      };
      channel.on("broadcast", { event: "cast-hello" }, resend);
      channel.on("broadcast", { event: "player-view-hello" }, resend);
      channel.subscribe();
    } else {
      channel.subscribe((status) => {
        if (status === "SUBSCRIBED") channel.send({
          type: "broadcast", event: castMode ? "cast-hello" : "player-view-hello", payload: {},
        });
      });
    }
    return () => {
      castChannelRef.current = null;
      room.supabase.removeChannel(channel);
    };
  }, [isDM, castMode, room.supabase, scene.room_id]);

  useEffect(() => {
    if (!forceFollow) return;
    castChannelRef.current?.send({ type: "broadcast", event: "player-view-hello", payload: {} });
  }, [forceFollow, scene.id, size.w, size.h]);

  useEffect(() => {
    if (castMode || !isDM) return;
    const channel = castChannelRef.current;
    if (!channel) return;
    const id = setTimeout(() => channel.send({ type: "broadcast", event: "view", payload: {
      sceneId: scene.id, scale: view.scale, x: view.x, y: view.y,
      centerX: (size.w / 2 - view.x) / view.scale,
      centerY: (size.h / 2 - view.y) / view.scale,
    } }), 65);
    return () => clearTimeout(id);
  }, [castMode, isDM, view, scene.id, size.w, size.h]);

  async function toggleFollow() {
    if (!isDM || !room.room || room.room.active_scene_id !== scene.id) return;
    const next = !room.room.force_view_sync;
    const { error } = await room.supabase.from("rooms")
      .update({ force_view_sync: next }).eq("id", room.room.id);
    if (error) toast.error(error.message);
    else toast.info(next ? "Players now follow your camera" : "Players can pan and zoom independently");
  }

  // Retain areas until explicitly removed. Connected peers can restore areas for a
  // late joiner/reconnecting client; this remains session state, not database storage.
  useEffect(() => {
    if (castMode) return;
    const areas = activeAoesRef.current;
    const removed = removedAoesRef.current;
    const channel = room.supabase.channel(`aoe:${scene.room_id}`, {
      config: { broadcast: { self: false } },
    });
    aoeChannelRef.current = channel;
    channel.on("broadcast", { event: "update" }, ({ payload }) => {
      const p = payload as ActiveAoe;
      if (p.sceneId !== scene.id || !p.id || removed.has(p.id)) return;
      areas.set(p.id, p);
      setRemoteAoes(new Map(areas));
    });
    channel.on("broadcast", { event: "clear" }, ({ payload }) => {
      if (payload.sceneId !== scene.id) return;
      removed.add(payload.id);
      areas.delete(payload.id);
      setRemoteAoes(new Map(areas));
    });
    channel.on("broadcast", { event: "sync" }, ({ payload }) => {
      if (payload.sceneId !== scene.id) return;
      for (const id of removed) {
        void channel.send({ type: "broadcast", event: "clear", payload: { id, sceneId: scene.id } });
      }
      for (const area of areas.values()) {
        void channel.send({ type: "broadcast", event: "update", payload: area });
      }
    });
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") {
        void channel.send({ type: "broadcast", event: "sync", payload: { sceneId: scene.id } });
      }
    });
    return () => {
      aoeChannelRef.current = null;
      areas.clear();
      removed.clear();
      setRemoteAoes(new Map());
      room.supabase.removeChannel(channel);
    };
  }, [castMode, room.supabase, scene.room_id, scene.id]);

  // --- Live freehand drawing -------------------------------------------------
  // Persisted drawings still use scene_drawings; this channel only makes the stroke visible
  // to everyone else while the pointer is still moving.
  useEffect(() => {
    const channel = room.supabase.channel(`draw-live:${scene.room_id}`, {
      config: { broadcast: { self: false } },
    });
    drawLiveChannelRef.current = channel;

    channel.on("broadcast", { event: "stroke" }, ({ payload }) => {
      const p = payload as {
        userId: string;
        sceneId: string;
        points: number[];
        color: string;
        width: number;
      };
      if (p.sceneId !== scene.id) return;
      setRemoteStrokes((m) => {
        const next = new Map(m);
        next.set(p.userId, {
          points: p.points,
          color: p.color,
          width: p.width,
          at: Date.now(),
        });
        return next;
      });
    });

    channel.on("broadcast", { event: "clear" }, ({ payload }) => {
      const p = payload as { userId: string; sceneId: string };
      if (p.sceneId !== scene.id) return;
      setRemoteStrokes((m) => {
        if (!m.has(p.userId)) return m;
        const next = new Map(m);
        next.delete(p.userId);
        return next;
      });
    });

    channel.subscribe();

    // If a browser disappears halfway through a stroke there is no clear event.
    const sweep = setInterval(() => {
      const cutoff = Date.now() - DRAW_LIVE_STALE_MS;
      setRemoteStrokes((m) => {
        if (![...m.values()].some((s) => s.at < cutoff)) return m;
        return new Map([...m].filter(([, s]) => s.at >= cutoff));
      });
    }, 1000);

    return () => {
      clearInterval(sweep);
      drawLiveChannelRef.current = null;
      setRemoteStrokes(new Map());
      room.supabase.removeChannel(channel);
    };
  }, [room.supabase, scene.room_id, scene.id]);

  function broadcastLiveStroke(points: number[], width: number, force = false) {
    const now = Date.now();
    if (!force && now - drawLiveLastSent.current < DRAW_LIVE_SEND_MS) return;
    drawLiveLastSent.current = now;
    drawLiveChannelRef.current?.send({
      type: "broadcast",
      event: "stroke",
      payload: {
        userId: room.userId,
        sceneId: scene.id,
        points,
        color: drawColor,
        width,
      },
    });
  }

  function clearLiveStroke() {
    drawLiveChannelRef.current?.send({
      type: "broadcast",
      event: "clear",
      payload: { userId: room.userId, sceneId: scene.id },
    });
  }

  // --- Pings ----------------------------------------------------------------
  // Right-click anywhere on the map pings that spot for everyone in the room. Cast screens
  // listen too (no castMode guard) but never send — they can't right-click anything.
  const addPing = useCallback((ping: Ping) => {
    setPings((prev) => [...prev, ping]);
    setTimeout(() => setPings((prev) => prev.filter((p) => p.id !== ping.id)), PING_MS);
  }, []);

  useEffect(() => {
    const channel = room.supabase.channel(`ping:${scene.room_id}`, {
      config: { broadcast: { self: false } },
    });
    pingChannelRef.current = channel;
    channel.on("broadcast", { event: "ping" }, ({ payload }) => {
      const p = payload as Ping & { sceneId: string };
      if (p.sceneId !== scene.id) return;
      addPing({ id: p.id, x: p.x, y: p.y, color: p.color, name: p.name });
    });
    channel.on("broadcast", { event: "laser" }, ({ payload }) => {
      const p = payload as {
        userId: string;
        sceneId: string;
        x: number;
        y: number;
        color: string;
        name: string;
      };
      if (p.sceneId !== scene.id) return;
      setRemoteLasers((m) => {
        const next = new Map(m);
        next.set(p.userId, {
          x: p.x,
          y: p.y,
          color: p.color,
          name: p.name,
          at: Date.now(),
        });
        return next;
      });
    });
    channel.on("broadcast", { event: "laser-clear" }, ({ payload }) => {
      const p = payload as { userId: string; sceneId: string };
      if (p.sceneId !== scene.id) return;
      setRemoteLasers((m) => {
        if (!m.has(p.userId)) return m;
        const next = new Map(m);
        next.delete(p.userId);
        return next;
      });
    });
    channel.on("broadcast", { event: "target-set" }, ({ payload }) => {
      const p = payload as TargetLock & { userId: string; sceneId: string };
      if (p.sceneId !== scene.id) return;
      setRemoteTargetLocks((m) => {
        const next = new Map(m);
        next.set(p.userId, { ...p, at: Date.now() });
        return next;
      });
    });
    channel.on("broadcast", { event: "target-clear" }, ({ payload }) => {
      const p = payload as { userId: string; sceneId: string };
      if (p.sceneId !== scene.id) return;
      setRemoteTargetLocks((m) => {
        if (!m.has(p.userId)) return m;
        const next = new Map(m);
        next.delete(p.userId);
        return next;
      });
    });
    channel.subscribe();

    const sweep = setInterval(() => {
      const laserCutoff = Date.now() - LASER_STALE_MS;
      setRemoteLasers((m) => {
        if (![...m.values()].some((laser) => laser.at < laserCutoff)) return m;
        return new Map([...m].filter(([, laser]) => laser.at >= laserCutoff));
      });
      const targetCutoff = Date.now() - TARGET_STALE_MS;
      setRemoteTargetLocks((m) => {
        if (![...m.values()].some((lock) => lock.at < targetCutoff)) return m;
        return new Map([...m].filter(([, lock]) => lock.at >= targetCutoff));
      });
    }, 750);

    return () => {
      clearInterval(sweep);
      pingChannelRef.current = null;
      setRemoteLasers(new Map());
      setRemoteTargetLocks(new Map());
      room.supabase.removeChannel(channel);
    };
  }, [room.supabase, scene.room_id, scene.id, addPing]);

  // --- Live token drag ------------------------------------------------------
  // Everyone else sees a token move while it's being dragged instead of jumping on drop.
  // Ephemeral like AOE: the DB write still only happens on drop (moveToken /
  // commitMultiMove), which also sends `end` with the final spot. Broadcast bypasses RLS, so
  // hidden tokens are never sent. Cast screens listen too (no castMode guard).
  const [remoteDrags, setRemoteDrags] = useState<
    Map<string, { x: number; y: number; at: number }>
  >(new Map());
  const tokenDragChannelRef = useRef<RealtimeChannel | null>(null);
  // This client's in-flight drag: latest position per token, flushed on a fixed interval.
  const dragOutbox = useRef<Map<string, Pt>>(new Map());
  const dragDirty = useRef(false);
  const dragLastSent = useRef(0);
  const dragTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const patchTokenLocal = room.patchTokenLocal;

  useEffect(() => {
    const channel = room.supabase.channel(`token-drag:${scene.room_id}`, {
      config: { broadcast: { self: false } },
    });
    tokenDragChannelRef.current = channel;
    type DragPayload = {
      sceneId: string;
      tokens: { id: string; x: number; y: number }[];
    };

    channel.on("broadcast", { event: "move" }, ({ payload }) => {
      const p = payload as DragPayload;
      if (p.sceneId !== scene.id) return;
      const at = Date.now();
      setRemoteDrags((m) => {
        const next = new Map(m);
        for (const t of p.tokens) next.set(t.id, { x: t.x, y: t.y, at });
        return next;
      });
    });
    channel.on("broadcast", { event: "end" }, ({ payload }) => {
      const p = payload as DragPayload;
      if (p.sceneId !== scene.id) return;
      // Glide to the final spot as one last remote position, then hand the token back to
      // room state with that spot applied — without waiting on the DB round-trip. Patching
      // straight away would have react-konva set x/y before TokenSprite can tween (a jump).
      const at = Date.now();
      setRemoteDrags((m) => {
        const next = new Map(m);
        for (const t of p.tokens) next.set(t.id, { x: t.x, y: t.y, at });
        return next;
      });
      setTimeout(() => {
        for (const t of p.tokens) patchTokenLocal(t.id, { x: t.x, y: t.y });
        setRemoteDrags((m) => {
          const next = new Map(m);
          // A new drag of the same token may have started meanwhile — leave that one.
          for (const t of p.tokens)
            if (next.get(t.id)?.at === at) next.delete(t.id);
          return next;
        });
      }, TOKEN_DRAG_SETTLE_MS);
    });
    channel.subscribe();

    // Dragger closed the tab / lost connection mid-drag: no `end` is coming.
    const sweep = setInterval(() => {
      const cutoff = Date.now() - TOKEN_DRAG_STALE_MS;
      setRemoteDrags((m) => {
        if (![...m.values()].some((d) => d.at < cutoff)) return m;
        return new Map([...m].filter(([, d]) => d.at >= cutoff));
      });
    }, 1000);

    return () => {
      clearInterval(sweep);
      tokenDragChannelRef.current = null;
      setRemoteDrags(new Map());
      room.supabase.removeChannel(channel);
    };
  }, [room.supabase, patchTokenLocal, scene.room_id, scene.id]);

  useEffect(
    () => () => {
      if (dragTimer.current) clearInterval(dragTimer.current);
    },
    [],
  );

  function startDragBroadcast() {
    dragOutbox.current = new Map();
    dragDirty.current = false;
    dragLastSent.current = 0;
    if (dragTimer.current) clearInterval(dragTimer.current);
    const sceneId = scene.id;
    dragTimer.current = setInterval(() => {
      const outbox = dragOutbox.current;
      if (!outbox.size) return;
      const now = Date.now();
      if (
        !dragDirty.current &&
        now - dragLastSent.current < TOKEN_DRAG_HEARTBEAT_MS
      )
        return;
      dragDirty.current = false;
      dragLastSent.current = now;
      tokenDragChannelRef.current?.send({
        type: "broadcast",
        event: "move",
        payload: {
          sceneId,
          tokens: Array.from(outbox, ([id, p]) => ({ id, ...p })),
        },
      });
    }, TOKEN_DRAG_SEND_MS);
  }

  function queueDragPosition(id: string, pos: Pt) {
    if (room.tokens.find((t) => t.id === id)?.is_hidden) return;
    dragOutbox.current.set(id, { x: pos.x, y: pos.y });
    dragDirty.current = true;
  }

  function endDragBroadcast(finals: { id: string; x: number; y: number }[]) {
    if (dragTimer.current) clearInterval(dragTimer.current);
    dragTimer.current = null;
    const sent = dragOutbox.current;
    dragOutbox.current = new Map();
    // Only tokens receivers actually saw moving — a hidden one never went out.
    const tokens = finals.filter((f) => sent.has(f.id));
    if (!tokens.length) return;
    tokenDragChannelRef.current?.send({
      type: "broadcast",
      event: "end",
      payload: { sceneId: scene.id, tokens },
    });
  }

  const actorDisplayName =
    room.members.find((m) => m.user_id === room.userId)?.display_name ?? "Someone";

  function broadcastAoe(
    mode: "cone" | "line" | "cube" | "circle",
    shape: { originX: number; originY: number; x: number; y: number },
    lineWidthFt: number,
  ) {
    const id = aoeIdRef.current;
    if (!id) return;
    const area: ActiveAoe = {
      id, userId: room.userId, authorName: actorDisplayName,
      sceneId: scene.id, mode, aoe: shape, lineWidthFt,
    };
    activeAoesRef.current.set(id, area);
    setRemoteAoes(new Map(activeAoesRef.current));
    void aoeChannelRef.current?.send({ type: "broadcast", event: "update", payload: area });
  }

  function sendPing(e: Konva.KonvaEventObject<PointerEvent>) {
    e.evt.preventDefault();
    if (readOnly) return;
    const p = worldPointer(e);
    if (!p) return;
    const ping: Ping = {
      id: crypto.randomUUID(),
      x: p.x,
      y: p.y,
      color: pingColorFor(room.userId),
      name: actorDisplayName,
    };
    addPing(ping);
    pingChannelRef.current?.send({
      type: "broadcast",
      event: "ping",
      payload: { ...ping, sceneId: scene.id },
    });
  }

  function sendLaserAt(p: Pt, force = false) {
    const now = Date.now();
    if (!force && now - laserLastSent.current < LASER_SEND_MS) return;
    laserLastSent.current = now;
    setLocalLaser(p);
    pingChannelRef.current?.send({
      type: "broadcast",
      event: "laser",
      payload: {
        userId: room.userId,
        sceneId: scene.id,
        x: p.x,
        y: p.y,
        color: pingColorFor(room.userId),
        name: actorDisplayName,
      },
    });
  }

  function clearLaser() {
    laserDrawing.current = false;
    setLocalLaser(null);
    pingChannelRef.current?.send({
      type: "broadcast",
      event: "laser-clear",
      payload: { userId: room.userId, sceneId: scene.id },
    });
  }

  function exitLaser() {
    setLaserMode(false);
    clearLaser();
  }

  function clearTargetLock() {
    setLocalTargetLock(null);
    setTargetMode(false);
    setTargetSourceId(null);
    pingChannelRef.current?.send({
      type: "broadcast",
      event: "target-clear",
      payload: { userId: room.userId, sceneId: scene.id },
    });
  }

  function beginTargetMode() {
    setAttackNormalRange("");
    setAttackLongRange("");
    setAttackModifier("0");
    exitLaser();
    exitMeasure();
    exitDraw();
    cancelPolygon();
    setAddingDoor(false);
    cancelWall();
    exitAoe();
    setSelectMode(false);
    setMobileToolMore(false);

    const selected =
      selectedIds.length === 1
        ? room.tokens.find((token) => token.id === selectedIds[0]) ?? null
        : null;
    const usableSelected =
      selected && (isDM || selected.owner_user_id === room.userId) ? selected : null;

    setTargetSourceId(usableSelected?.id ?? null);
    setTargetMode(true);
    toast.info(
      usableSelected
        ? `Targeting from ${usableSelected.label} — tap a target`
        : "Target mode — tap your attacker, then tap the target",
    );
  }

  function numericOrNull(value: string) {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function updateAttackAssist(next?: {
    normalRangeFt?: number | null;
    longRangeFt?: number | null;
    attackModifier?: number;
  }) {
    setLocalTargetLock((lock) => {
      if (!lock) return lock;
      const updated: TargetLock = {
        ...lock,
        ...next,
        at: Date.now(),
      };
      pingChannelRef.current?.send({
        type: "broadcast",
        event: "target-set",
        payload: {
          ...updated,
          userId: room.userId,
          sceneId: scene.id,
        },
      });
      return updated;
    });
  }

  function attackRangeStatus(distanceFt: number, lock: TargetLock) {
    const normal = lock.normalRangeFt ?? null;
    const long = lock.longRangeFt ?? null;
    if (normal == null || normal <= 0) {
      return { label: "Range not set", tone: "#a3a3a3", advMode: "normal" as const };
    }
    if (distanceFt <= normal) {
      return { label: "In Range", tone: "#22c55e", advMode: "normal" as const };
    }
    if (long != null && long > normal && distanceFt <= long) {
      return { label: "Long Range", tone: "#f59e0b", advMode: "dis" as const };
    }
    return { label: "Out of Range", tone: "#ef4444", advMode: "normal" as const };
  }

  function openAttackRoll() {
    if (!localTargetLock) return;
    const source = room.tokens.find((t) => t.id === localTargetLock.sourceId);
    const target = room.tokens.find((t) => t.id === localTargetLock.targetId);
    if (!source || !target) return;
    const distance = feetBetween(source.x, source.y, target.x, target.y);
    const range = attackRangeStatus(distance, localTargetLock);
    const modifier = Number(localTargetLock.attackModifier ?? 0);
    window.dispatchEvent(
      new CustomEvent("mv:dice-prefill", {
        detail: {
          sides: 20,
          count: 1,
          modifier: Number.isFinite(modifier) ? modifier : 0,
          advMode: range.advMode,
        },
      }),
    );
  }

  function handleTargetToken(token: Token) {
    if (!targetMode) return false;

    if (!targetSourceId) {
      if (!isDM && token.owner_user_id !== room.userId) {
        toast.error("Choose a token you own as the attacker");
        return true;
      }
      setTargetSourceId(token.id);
      toast.info(`${token.label} selected — now tap the target`);
      return true;
    }

    if (token.id === targetSourceId) {
      setTargetSourceId(null);
      toast.info("Attacker cleared — choose another token");
      return true;
    }

    const source = room.tokens.find((candidate) => candidate.id === targetSourceId);
    if (!source) {
      setTargetSourceId(null);
      return true;
    }

    const lock: TargetLock = {
      sourceId: source.id,
      targetId: token.id,
      name: actorDisplayName,
      color: pingColorFor(room.userId),
      at: Date.now(),
      normalRangeFt: null,
      longRangeFt: null,
      attackModifier: 0,
    };
    setLocalTargetLock(lock);
    setTargetMode(false);
    setTargetSourceId(null);
    setSelectedIds([]);
    pingChannelRef.current?.send({
      type: "broadcast",
      event: "target-set",
      payload: { ...lock, userId: room.userId, sceneId: scene.id },
    });
    return true;
  }

  function removeAoe(id: string) {
    const area = activeAoesRef.current.get(id);
    if (readOnly || !area || (!isDM && area.userId !== room.userId)) return;
    removedAoesRef.current.add(id);
    activeAoesRef.current.delete(id);
    setRemoteAoes(new Map(activeAoesRef.current));
    void aoeChannelRef.current?.send({
      type: "broadcast", event: "clear", payload: { id, sceneId: scene.id },
    });
  }

  const bounds = useMemo(() => {
    if (mapImage) return { w: mapImage.width, h: mapImage.height };
    return { w: scene.grid_size * 30, h: scene.grid_size * 20 };
  }, [mapImage, scene.grid_size]);

  const gridLines = useMemo(() => {
    if (!scene.grid_enabled) return [];
    const g = scene.grid_size;
    const lines: number[][] = [];
    for (let x = 0; x <= bounds.w; x += g) lines.push([x, 0, x, bounds.h]);
    for (let y = 0; y <= bounds.h; y += g) lines.push([0, y, bounds.w, y]);
    return lines;
  }, [scene.grid_enabled, scene.grid_size, bounds]);

  function handleWheel(e: Konva.KonvaEventObject<WheelEvent>) {
    if (castMode || forceFollow) { e.evt.preventDefault(); return; }
    e.evt.preventDefault();
    const stage = e.target.getStage();
    if (!stage) return;
    const pointer = stage.getPointerPosition();
    if (!pointer) return;
    const oldScale = view.scale;
    const mousePoint = {
      x: (pointer.x - view.x) / oldScale,
      y: (pointer.y - view.y) / oldScale,
    };
    const direction = e.evt.deltaY > 0 ? -1 : 1;
    const factor = 1.08;
    let newScale = direction > 0 ? oldScale * factor : oldScale / factor;
    newScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, newScale));
    setView({
      scale: newScale,
      x: pointer.x - mousePoint.x * newScale,
      y: pointer.y - mousePoint.y * newScale,
    });
  }

  // Snaps a point to the nearest cell CENTER (same formula a size-1 token's
  // footprint snaps to) — used by Measure/AOE so they land on the same grid
  // spots a token would. Fog polygons/doors stay freehand on purpose.
  const snapToCell = useCallback(
    (p: Pt): Pt => {
      if (!scene.snap_to_grid) return p;
      const g = scene.grid_size;
      const half = g / 2;
      return {
        x: Math.round((p.x - half) / g) * g + half,
        y: Math.round((p.y - half) / g) * g + half,
      };
    },
    [scene.snap_to_grid, scene.grid_size],
  );

  // Distance in feet — D&D "every square counts the same" (Chebyshev) metric.
  const feetBetween = useCallback(
    (ax: number, ay: number, bx: number, by: number) => {
      const squares =
        Math.max(Math.abs(bx - ax), Math.abs(by - ay)) / scene.grid_size;
      return Math.round(squares * scene.feet_per_square);
    },
    [scene.grid_size, scene.feet_per_square],
  );
  const rulerFeet = ruler
    ? feetBetween(ruler.startX, ruler.startY, ruler.x, ruler.y)
    : 0;

  // Straight-line (Euclidean) feet, for AOE template sizes — a cone's reach
  // or a circle's radius isn't grid-diagonal token movement, so it doesn't
  // use feetBetween's Chebyshev metric.
  const feetFromPixels = useCallback(
    (pixels: number) =>
      Math.round((pixels / scene.grid_size) * scene.feet_per_square),
    [scene.grid_size, scene.feet_per_square],
  );

  const worldPointer = (e: Konva.KonvaEventObject<unknown>) =>
    e.target.getStage()?.getRelativePointerPosition() ?? null;

  function exitMeasure() {
    setMeasuring(false);
    setMeasureMenu(false);
    measureDrawing.current = false;
    setRuler(null);
  }

  function exitDraw() {
    if (strokeDrawing.current) clearLiveStroke();
    setDrawMode(null);
    setStroke(null);
    strokeDrawing.current = false;
  }

  async function finishStroke() {
    strokeDrawing.current = false;
    const done = stroke;
    setStroke(null);
    // A plain click leaves a single point — draw it as a dot rather than dropping it.
    if (!done || done.points.length < 2) {
      clearLiveStroke();
      return;
    }
    // Ensure receivers get the final sampled points even if the last move fell inside the throttle.
    broadcastLiveStroke(done.points, done.width, true);
    const points =
      done.points.length === 2 ? [...done.points, done.points[0] + 0.01, done.points[1]] : done.points;
    const drawing: SceneDrawing = {
      id: crypto.randomUUID(),
      scene_id: scene.id,
      room_id: scene.room_id,
      user_id: room.userId,
      points,
      color: drawColor,
      width: done.width,
      created_at: new Date().toISOString(),
    };
    room.addDrawingLocal(drawing);
    const { error } = await room.supabase.from("scene_drawings").insert({
      id: drawing.id,
      scene_id: drawing.scene_id,
      room_id: drawing.room_id,
      points: drawing.points,
      color: drawing.color,
      width: drawing.width,
    });
    if (error) {
      room.removeDrawingsLocal([drawing.id]);
      toast.error(error.message);
    }
    clearLiveStroke();
  }

  const canErase = (d: SceneDrawing) => isDM || d.user_id === room.userId;

  async function deleteDrawings(ids: string[]) {
    if (ids.length === 0) return;
    room.removeDrawingsLocal(ids);
    const { error } = await room.supabase.from("scene_drawings").delete().in("id", ids);
    if (error) {
      toast.error(error.message);
      room.reloadScene();
    }
  }

  function undoMyDrawing() {
    const mine = room.drawings.filter((d) => d.user_id === room.userId);
    const last = mine[mine.length - 1];
    if (last) void deleteDrawings([last.id]);
  }

  function clearDrawings(all: boolean) {
    const ids = room.drawings
      .filter((d) => (all ? canErase(d) : d.user_id === room.userId))
      .map((d) => d.id);
    if (ids.length === 0) return;
    if (all && !confirm(`Erase all ${ids.length} drawings on this scene?`)) return;
    void deleteDrawings(ids);
  }

  function exitAoe() {
    setAoeMode(null);
    setAoeMenu(false);
    aoeDrawing.current = false;
    aoeRef.current = null;
    aoeIdRef.current = null;
  }

  // Pinch-to-zoom (two-finger) on touch devices.
  function pinchMove(e: Konva.KonvaEventObject<TouchEvent>) {
    if (forceFollow) return;
    const t1 = e.evt.touches[0];
    const t2 = e.evt.touches[1];
    if (!t1 || !t2) return;
    e.evt.preventDefault();
    const stage = e.target.getStage();
    if (!stage) return;
    if (stage.isDragging()) stage.stopDrag();

    const rect = stage.container().getBoundingClientRect();
    const x1 = t1.clientX - rect.left;
    const y1 = t1.clientY - rect.top;
    const x2 = t2.clientX - rect.left;
    const y2 = t2.clientY - rect.top;
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;

    const prev = lastPinch.current;
    lastPinch.current = { dist, cx, cy };
    if (!prev) return;
    didPinch.current = true;

    setView((v) => {
      let scale = (v.scale * dist) / prev.dist;
      scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
      const worldX = (cx - v.x) / v.scale;
      const worldY = (cy - v.y) / v.scale;
      return {
        scale,
        x: cx - worldX * scale + (cx - prev.cx),
        y: cy - worldY * scale + (cy - prev.cy),
      };
    });
  }

  function stagePointerDown(e: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    if (readOnly) return;
    // Right-click is the ping (onContextMenu) — keep it from also acting as a tool click.
    if ("button" in e.evt && e.evt.button !== 0) return;
    if ("touches" in e.evt && e.evt.touches.length > 1) {
      lastPinch.current = null;
      if (strokeDrawing.current) clearLiveStroke();
      strokeDrawing.current = false;
      setStroke(null);
      return;
    }
    if (laserActive) {
      e.evt.preventDefault();
      const p = worldPointer(e);
      if (!p) return;
      laserDrawing.current = true;
      laserLastSent.current = 0;
      sendLaserAt(p, true);
      return;
    }
    if (drawMode === "pen") {
      e.evt.preventDefault();
      const p = worldPointer(e);
      if (!p) return;
      strokeDrawing.current = true;
      const nextStroke = { points: [p.x, p.y], width: DRAW_WIDTH_PX / view.scale };
      setStroke(nextStroke);
      drawLiveLastSent.current = 0;
      broadcastLiveStroke(nextStroke.points, nextStroke.width, true);
      return;
    }
    if (drawMode === "eraser") return;
    if (drawingPolygon) {
      e.evt.preventDefault();
      const p = worldPointer(e);
      if (p) addPolygonPoint(p);
      return;
    }
    if (drawingWall) {
      e.evt.preventDefault();
      const p = worldPointer(e);
      if (p) addWallPoint(p);
      return;
    }
    if (addingDoor) {
      e.evt.preventDefault();
      const p = worldPointer(e);
      if (p) placeDoorNear(p);
      return;
    }
    if (aoeMode) {
      e.evt.preventDefault();
      const raw = worldPointer(e);
      if (!raw) return;
      const p = snapToCell(raw);
      aoeDrawing.current = true;
      aoeIdRef.current = crypto.randomUUID();
      const shape = { originX: p.x, originY: p.y, x: p.x, y: p.y };
      aoeRef.current = shape;
      broadcastAoe(aoeMode, shape, aoeLineWidthFt);
      return;
    }
    if (measuring) {
      e.evt.preventDefault();
      const raw = worldPointer(e);
      if (!raw) return;
      const p = snapToCell(raw);
      measureDrawing.current = true;
      setRuler({ startX: p.x, startY: p.y, x: p.x, y: p.y });
      return;
    }
    if (e.target === e.target.getStage()) {
      if (isDM && selecting) {
        const p = worldPointer(e);
        if (p) {
          marqueeDrawing.current = true;
          setMarquee({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
        }
        return;
      }
      setSelectedIds([]);
    }
  }

  function stagePointerMove(e: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    if (castMode) return;
    if ("touches" in e.evt && e.evt.touches.length > 1) {
      pinchMove(e as Konva.KonvaEventObject<TouchEvent>);
      return;
    }
    if (readOnly) return;
    if (laserActive && (laserKeyHeld || laserDrawing.current)) {
      const p = worldPointer(e);
      if (p) sendLaserAt(p);
      return;
    }
    if (marqueeDrawing.current) {
      const p = worldPointer(e);
      if (p) setMarquee((m) => (m ? { ...m, x1: p.x, y1: p.y } : m));
      return;
    }
    if (strokeDrawing.current) {
      const p = worldPointer(e);
      if (!p) return;
      setStroke((s) => {
        if (!s) return s;
        const n = s.points.length;
        // Skip points closer than ~2 screen px to the last one — keeps rows small.
        if (Math.hypot(p.x - s.points[n - 2], p.y - s.points[n - 1]) < 2 / view.scale) return s;
        const next = { ...s, points: [...s.points, p.x, p.y] };
        broadcastLiveStroke(next.points, next.width);
        return next;
      });
      return;
    }
    if (drawingPolygon) {
      const p = worldPointer(e);
      if (p) setPolyCursor(p);
      return;
    }
    if (drawingWall) {
      const p = worldPointer(e);
      if (p) setWallCursor(p);
      return;
    }
    if (aoeMode && aoeDrawing.current) {
      const raw = worldPointer(e);
      if (raw) {
        const p = snapToCell(raw);
        if (aoeRef.current) {
          const next = { ...aoeRef.current, x: p.x, y: p.y };
          aoeRef.current = next;
          broadcastAoe(aoeMode, next, aoeLineWidthFt);
        }
      }
      return;
    }
    if (!measuring || !measureDrawing.current) return;
    const raw = worldPointer(e);
    if (raw) {
      const p = snapToCell(raw);
      setRuler((r) => (r ? { ...r, x: p.x, y: p.y } : r));
    }
  }

  function stagePointerUp() {
    if (readOnly) return;
    if (laserDrawing.current) {
      if (laserMode) clearLaser();
      else laserDrawing.current = false;
      return;
    }
    if (strokeDrawing.current) {
      void finishStroke();
      return;
    }
    if (marqueeDrawing.current) {
      marqueeDrawing.current = false;
      if (marquee) {
        const minX = Math.min(marquee.x0, marquee.x1);
        const maxX = Math.max(marquee.x0, marquee.x1);
        const minY = Math.min(marquee.y0, marquee.y1);
        const maxY = Math.max(marquee.y0, marquee.y1);
        // A drag of any real size selects every token whose center lands in
        // the box; a stray click (near-zero box) leaves the selection alone.
        if (maxX - minX > 3 || maxY - minY > 3) {
          setSelectedIds(
            room.tokens
              .filter(
                (t) =>
                  t.x >= minX && t.x <= maxX && t.y >= minY && t.y <= maxY,
              )
              .map((t) => t.id),
          );
        }
      }
      setMarquee(null);
      return;
    }
    if (aoeMode) {
      const shape = aoeRef.current;
      if (shape && aoeIdRef.current && Math.hypot(shape.x - shape.originX, shape.y - shape.originY) < 1) {
        removeAoe(aoeIdRef.current);
      }
      aoeDrawing.current = false;
      aoeRef.current = null;
      aoeIdRef.current = null;
      return;
    }
    // The ruler only lives during the interaction — clear it on release.
    measureDrawing.current = false;
    lastPinch.current = null;
    setRuler(null);
  }

  // Zoom around the centre of the viewport (used by the on-screen buttons).
  function zoomBy(factor: number) {
    if (forceFollow) return;
    setView((v) => {
      let scale = v.scale * factor;
      scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
      const cx = size.w / 2;
      const cy = size.h / 2;
      const worldX = (cx - v.x) / v.scale;
      const worldY = (cy - v.y) / v.scale;
      return { scale, x: cx - worldX * scale, y: cy - worldY * scale };
    });
  }

  // A closed door physically blocks a token from being dragged across it —
  // checked against the straight line from its old to its new position.
  function crossesClosedDoor(a: Pt, b: Pt) {
    return room.fogDoors.some(
      (d) =>
        !d.is_open &&
        segmentsIntersect(a, b, { x: d.x1, y: d.y1 }, { x: d.x2, y: d.y2 }),
    );
  }

  // A wall always blocks — unlike a door, it has no open/closed state.
  // Checked edge-by-edge across every wall polygon in the scene.
  function crossesWall(a: Pt, b: Pt) {
    return room.walls.some((w) => {
      const pts = w.points;
      for (let i = 0; i < pts.length; i++) {
        const c = { x: pts[i][0], y: pts[i][1] };
        const d = { x: pts[(i + 1) % pts.length][0], y: pts[(i + 1) % pts.length][1] };
        if (segmentsIntersect(a, b, c, d)) return true;
      }
      return false;
    });
  }

  // Per-token wall-collision step used live during a drag (see dragOrigin):
  // if the step from the token's last valid spot to (x, y) would cross a
  // wall, the token stays put at that last valid spot instead. Otherwise the
  // checkpoint advances to (x, y) and the move is allowed.
  function resolveWallStep(id: string, x: number, y: number): Pt {
    const from = dragOrigin.current.get(id) ?? { x, y };
    if (crossesWall(from, { x, y })) return from;
    dragOrigin.current.set(id, { x, y });
    return { x, y };
  }

  async function moveToken(id: string, rawX: number, rawY: number) {
    const before = room.tokens.find((t) => t.id === id);
    let x = rawX;
    let y = rawY;
    if (scene.snap_to_grid) {
      const g = scene.grid_size;
      const size = before?.size ?? 1;
      const half = (size * g) / 2;
      // Snap the token's footprint (not its center point) to the grid, so
      // it sits centered inside its cell(s) with grid lines forming a clean
      // border around it, instead of a line cutting through its middle.
      x = Math.round((rawX - half) / g) * g + half;
      y = Math.round((rawY - half) / g) * g + half;
    }
    // Check against the raw (pre-snap) drop point, not the grid-snapped one —
    // snapping can land the token's final resting spot on the far side of a
    // door/wall whose freehand position doesn't line up with a grid
    // intersection, which would let a blocked drag sneak through undetected.
    // Belt-and-suspenders alongside the live per-tick wall stop in
    // resolveWallStep — that already keeps a normal drag off a wall, this
    // catches anything that moved a token some other way.
    if (before) {
      const from = { x: before.x, y: before.y };
      const to = { x: rawX, y: rawY };
      if (crossesClosedDoor(from, to)) {
        // Snap it back — the visual drag already moved it, so without this
        // patch it'd stay wherever the drag dropped it.
        room.patchTokenLocal(id, from);
        endDragBroadcast([{ id, ...from }]);
        toast.error("Blocked by a closed door");
        return;
      }
      if (crossesWall(from, to)) {
        room.patchTokenLocal(id, from);
        endDragBroadcast([{ id, ...from }]);
        toast.error("Blocked by a wall");
        return;
      }
    }
    room.patchTokenLocal(id, { x, y });
    endDragBroadcast([{ id, x, y }]);
    const inserting = pendingInserts.current.get(id);
    if (inserting && !(await inserting)) return;
    const { error } = await room.supabase
      .from("tokens")
      .update({ x, y })
      .eq("id", id);
    if (error) toast.error(error.message);
  }

  // Commit a multi-selection drag: every token captured on drag-start moves by
  // the same (dx, dy), each snapping its own footprint and each checked
  // against closed doors independently.
  async function commitMultiMove(dx: number, dy: number) {
    const origin = multiDragRef.current;
    multiDragRef.current = null;
    if (!origin) {
      endDragBroadcast([]);
      return;
    }
    const g = scene.grid_size;
    const updates: { id: string; x: number; y: number }[] = [];
    const finals: { id: string; x: number; y: number }[] = [];
    let blocked = false;
    for (const [id, o] of origin.positions) {
      const rawX = o.x + dx;
      const rawY = o.y + dy;
      const from = { x: o.x, y: o.y };
      const to = { x: rawX, y: rawY };
      if (crossesClosedDoor(from, to) || crossesWall(from, to)) {
        room.patchTokenLocal(id, from);
        finals.push({ id, ...from });
        blocked = true;
        continue;
      }
      let x = rawX;
      let y = rawY;
      if (scene.snap_to_grid) {
        const half = (o.size * g) / 2;
        x = Math.round((rawX - half) / g) * g + half;
        y = Math.round((rawY - half) / g) * g + half;
      }
      room.patchTokenLocal(id, { x, y });
      updates.push({ id, x, y });
    }
    endDragBroadcast([...finals, ...updates]);
    if (blocked) toast.error("Some tokens blocked by a closed door or wall");
    const results = await Promise.all(
      updates.map((u) =>
        room.supabase.from("tokens").update({ x: u.x, y: u.y }).eq("id", u.id),
      ),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) toast.error(failed.error.message);
  }

  // Alt-drag a token to duplicate it: the original stays put, a new token is
  // inserted at the same spot with an auto-numbered label ("Goblin" ->
  // "Goblin 1", next one "Goblin 2", ...), and the drag carries on with the
  // new token under the cursor.
  // Resolves once an alt-drag duplicate's row exists (false if the insert failed) —
  // moveToken waits on it so the drop's UPDATE can't race ahead of the INSERT.
  const pendingInserts = useRef<Map<string, Promise<boolean>>>(new Map());

  function duplicateToken(source: Token, grab: Pt | null) {
    const label = nextDuplicateLabel(source.label, room.tokens);
    // Created locally first with a client-side id, so the drag carries on this very frame.
    // Waiting on the INSERT let the mouse run ahead, and startDrag() then kept that gap as
    // its grab offset — the copy trailed behind the cursor for the rest of the drag.
    const copy: Token = { ...source, id: crypto.randomUUID(), label };
    room.addTokenLocal(copy);
    setSelectedIds([copy.id]);
    setRuler({ startX: copy.x, startY: copy.y, x: copy.x, y: copy.y });

    // Promise.resolve: the query builder is only a PromiseLike.
    const insert = Promise.resolve(
      room.supabase
        .from("tokens")
        .insert({
          id: copy.id,
          scene_id: source.scene_id,
          room_id: source.room_id,
          asset_id: source.asset_id,
          label,
          image_url: source.image_url,
          x: source.x,
          y: source.y,
          size: source.size,
          color: source.color,
          owner_user_id: source.owner_user_id,
          is_hidden: source.is_hidden,
          hp: source.hp,
          ac: source.ac,
        })
        .then(({ error }) => {
          pendingInserts.current.delete(copy.id);
          if (!error) return true;
          room.removeTokenLocal(copy.id);
          toast.error(error.message);
          return false;
        }),
    );
    pendingInserts.current.set(copy.id, insert);

    // The copy's Group hasn't mounted yet this tick — grab it once it has, placed so the
    // cursor holds it at the same spot it held the original.
    requestAnimationFrame(() => {
      const stage = stageRef.current;
      const node = stage?.findOne(`#${copy.id}`);
      const pointer = stage?.getPointerPosition();
      if (!node) return;
      if (grab && pointer) {
        node.absolutePosition({ x: pointer.x - grab.x, y: pointer.y - grab.y });
      }
      node.startDrag();
    });
  }

  // Drop target for a token portrait dragged out of the library panel. The
  // token lands where the cursor is (snapped like any other token) and starts
  // hidden so the DM can place/adjust it before revealing it to players.
  async function handleAssetDrop(e: React.DragEvent) {
    e.preventDefault();
    if (!isDM) return;
    const raw = e.dataTransfer.getData("application/x-mv-asset");
    if (!raw) return;
    let payload: { assetId: string; label: string; imageUrl: string | null };
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const world = snapToCell({
      x: (e.clientX - rect.left - view.x) / view.scale,
      y: (e.clientY - rect.top - view.y) / view.scale,
    });
    // Same transaction as the Token library's "+ Scene" action. Reuses the
    // latest combat state and counters if continuity is enabled on this asset.
    const { data, error } = await room.supabase
      .rpc("spawn_asset_token", {
        p_scene: scene.id,
        p_asset: payload.assetId,
        p_x: world.x,
        p_y: world.y,
      });
    if (error || !data) {
      toast.error(error?.message ?? "Couldn't add token");
      return;
    }
    room.addTokenLocal(data);
    setSelectedIds([data.id]);
  }

  function handleTokenDragStart(
    t: Token,
    e: Konva.KonvaEventObject<DragEvent>,
  ) {
    if (isDM && e.evt?.altKey) {
      // Where on the token the cursor grabbed it, in screen px (the view's pan/zoom included).
      const pointer = e.target.getStage()?.getPointerPosition();
      const abs = e.target.getAbsolutePosition();
      e.target.stopDrag();
      duplicateToken(
        t,
        pointer ? { x: pointer.x - abs.x, y: pointer.y - abs.y } : null,
      );
      return;
    }
    startDragBroadcast();
    if (isDM && selectedIds.length > 1 && selectedIds.includes(t.id)) {
      const positions = new Map<
        string,
        { x: number; y: number; size: number }
      >();
      for (const id of selectedIds) {
        const tk = room.tokens.find((x) => x.id === id);
        if (tk) positions.set(id, { x: tk.x, y: tk.y, size: tk.size ?? 1 });
      }
      multiDragRef.current = {
        anchorId: t.id,
        anchorStart: { x: t.x, y: t.y },
        positions,
      };
      // Every token in the multi-drag gets its own wall checkpoint, seeded
      // at its own current position (not the anchor's).
      dragOrigin.current = new Map(
        Array.from(positions, ([id, o]) => [id, { x: o.x, y: o.y }]),
      );
    } else {
      multiDragRef.current = null;
      dragOrigin.current = new Map([[t.id, { x: t.x, y: t.y }]]);
      // Dragging a token that wasn't part of the selection makes it the
      // selection (unless Shift is held to extend it).
      if (isDM && !e.evt?.shiftKey && !selectedIds.includes(t.id)) {
        setSelectedIds([t.id]);
      }
    }
    setRuler({ startX: t.x, startY: t.y, x: t.x, y: t.y });
  }

  // Adds a vertex, or — once there are >=3 and the click lands back near the
  // first one — closes and saves the room shape.
  function addPolygonPoint(p: Pt) {
    if (polygonPoints.length >= 3) {
      const first = polygonPoints[0];
      const closeThreshold = 16 / view.scale;
      if (Math.hypot(p.x - first.x, p.y - first.y) <= closeThreshold) {
        void finishPolygon();
        return;
      }
    }
    setPolygonPoints((pts) => [...pts, p]);
  }

  function undoPolygonPoint() {
    setPolygonPoints((pts) => pts.slice(0, -1));
  }

  function cancelPolygon() {
    setDrawingPolygon(false);
    setPolygonPoints([]);
  }

  async function finishPolygon() {
    if (polygonPoints.length < 3) {
      toast.error("Need at least 3 points to close a room");
      return;
    }
    const points: [number, number][] = polygonPoints.map((p) => [p.x, p.y]);
    setPolygonPoints([]);
    setDrawingPolygon(false);
    const { data, error } = await room.supabase
      .from("fog_polygons")
      .insert({ scene_id: scene.id, room_id: scene.room_id, points })
      .select()
      .single();
    if (error || !data) {
      toast.error(error?.message ?? "Couldn't add room");
      return;
    }
    room.addFogPolygonLocal(data);
    fogUndo.current.push({ kind: "polygon", id: data.id });
  }

  async function deletePolygon(id: string) {
    fogUndo.current = fogUndo.current.filter((e) => e.id !== id);
    room.removeFogPolygonLocal(id);
    const { error } = await room.supabase.from("fog_polygons").delete().eq("id", id);
    if (error) toast.error(error.message);
  }

  // Same authoring gesture as addPolygonPoint/finishPolygon above, saved to
  // "walls" instead of "fog_polygons".
  function addWallPoint(p: Pt) {
    if (wallPoints.length >= 3) {
      const first = wallPoints[0];
      const closeThreshold = 16 / view.scale;
      if (Math.hypot(p.x - first.x, p.y - first.y) <= closeThreshold) {
        void finishWall();
        return;
      }
    }
    setWallPoints((pts) => [...pts, p]);
  }

  function undoWallPoint() {
    setWallPoints((pts) => pts.slice(0, -1));
  }

  function cancelWall() {
    setDrawingWall(false);
    setWallPoints([]);
  }

  async function finishWall() {
    if (wallPoints.length < 3) {
      toast.error("Need at least 3 points to close a wall");
      return;
    }
    const points: [number, number][] = wallPoints.map((p) => [p.x, p.y]);
    setWallPoints([]);
    setDrawingWall(false);
    const { data, error } = await room.supabase
      .from("walls")
      .insert({ scene_id: scene.id, room_id: scene.room_id, points })
      .select()
      .single();
    if (error || !data) {
      toast.error(error?.message ?? "Couldn't add wall");
      return;
    }
    room.addWallLocal(data);
    fogUndo.current.push({ kind: "wall", id: data.id });
  }

  async function deleteWall(id: string) {
    fogUndo.current = fogUndo.current.filter((e) => e.id !== id);
    room.removeWallLocal(id);
    const { error } = await room.supabase.from("walls").delete().eq("id", id);
    if (error) toast.error(error.message);
  }

  // Finds the nearest edge (across every room polygon) to the click and
  // drops a fixed-width door segment centered on that edge there.
  function placeDoorNear(p: Pt) {
    let best: { dist: number; a: Pt; b: Pt } | null = null;
    for (const poly of room.fogPolygons) {
      const pts = poly.points;
      for (let i = 0; i < pts.length; i++) {
        const a = { x: pts[i][0], y: pts[i][1] };
        const b = { x: pts[(i + 1) % pts.length][0], y: pts[(i + 1) % pts.length][1] };
        const c = closestPointOnSegment(p, a, b);
        const dist = Math.hypot(p.x - c.x, p.y - c.y);
        if (!best || dist < best.dist) best = { dist, a, b };
      }
    }
    const threshold = 20 / view.scale;
    if (!best || best.dist > threshold) {
      toast.error("Click closer to a room's edge to place a door");
      return;
    }
    const { a, b } = best;
    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const dirX = (b.x - a.x) / edgeLen;
    const dirY = (b.y - a.y) / edgeLen;
    const c = closestPointOnSegment(p, a, b);
    const tCenter = Math.hypot(c.x - a.x, c.y - a.y);
    const half = Math.min(edgeLen, scene.grid_size * 0.8) / 2;
    const start = Math.max(0, tCenter - half);
    const end = Math.min(edgeLen, tCenter + half);
    void createDoor({
      x1: a.x + dirX * start,
      y1: a.y + dirY * start,
      x2: a.x + dirX * end,
      y2: a.y + dirY * end,
    });
  }

  async function createDoor(seg: {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }) {
    const { data, error } = await room.supabase
      .from("fog_doors")
      .insert({ scene_id: scene.id, room_id: scene.room_id, ...seg })
      .select()
      .single();
    if (error || !data) {
      toast.error(error?.message ?? "Couldn't add door");
      return;
    }
    room.addFogDoorLocal(data);
    fogUndo.current.push({ kind: "door", id: data.id });
    setAddingDoor(false);
  }

  async function toggleDoor(door: FogDoor) {
    room.patchFogDoorLocal(door.id, { is_open: !door.is_open });
    const { error } = await room.supabase
      .from("fog_doors")
      .update({ is_open: !door.is_open })
      .eq("id", door.id);
    if (error) toast.error(error.message);
  }

  async function deleteDoor(id: string) {
    fogUndo.current = fogUndo.current.filter((e) => e.id !== id);
    const { error } = await room.supabase.from("fog_doors").delete().eq("id", id);
    if (error) toast.error(error.message);
    room.reloadScene();
  }

  const selectedToken =
    selectedIds.length === 1
      ? (room.tokens.find((t) => t.id === selectedIds[0]) ?? null)
      : null;
  const selectedTokens = room.tokens.filter((t) => selectedIds.includes(t.id));
  const sheetToken = room.tokens.find((t) => t.id === sheetTokenId) ?? null;

  function toggleTokenSelection(id: string, additive: boolean) {
    setSelectedIds((prev) => {
      if (additive) {
        return prev.includes(id)
          ? prev.filter((x) => x !== id)
          : [...prev, id];
      }
      return [id];
    });
  }

  // A hidden room drops its fog once any door on its wall is opened.
  const polygonRevealed = useCallback(
    (points: [number, number][]) => {
      const tol = Math.max(4, scene.grid_size * 0.3);
      return room.fogDoors.some(
        (d) => d.is_open && doorOnPolygon(d, points, tol),
      );
    },
    [room.fogDoors, scene.grid_size],
  );

  // Occluders for token vision: every wall edge, plus every edge of a
  // fog room that ISN'T currently revealed. A revealed room's edges are
  // skipped — its fog is already fully gone, so there's nothing left for
  // vision to occlude there; an unrevealed room has no open door on it by
  // definition, so its full boundary blocking sight is exactly right (no
  // per-door gap to carve out of it).
  const visionOccluders = useMemo((): [Pt, Pt][] => {
    const segs: [Pt, Pt][] = [];
    const addEdges = (points: [number, number][]) => {
      for (let i = 0; i < points.length; i++) {
        const a = { x: points[i][0], y: points[i][1] };
        const b = {
          x: points[(i + 1) % points.length][0],
          y: points[(i + 1) % points.length][1],
        };
        segs.push([a, b]);
      }
    };
    for (const w of room.walls) addEdges(w.points);
    for (const p of room.fogPolygons) {
      if (!polygonRevealed(p.points)) addEdges(p.points);
    }
    return segs;
  }, [room.walls, room.fogPolygons, polygonRevealed]);

  // One visibility polygon per player-owned token with a vision radius set —
  // only player-owned, so a DM-only monster with a radius (if one were ever
  // set) can't leak the map to players through its own vision.
  const visionPolygons = useMemo(() => {
    if (!scene.fog_enabled) return [];
    return room.tokens
      .filter((t) => t.owner_user_id && t.vision_radius_ft && t.vision_radius_ft > 0)
      .map((t) => {
        const radiusPx =
          (t.vision_radius_ft! / scene.feet_per_square) * scene.grid_size;
        return {
          id: t.id,
          points: computeVisibilityPolygon({ x: t.x, y: t.y }, radiusPx, visionOccluders),
        };
      });
  }, [room.tokens, visionOccluders, scene.fog_enabled, scene.feet_per_square, scene.grid_size]);

  const combatantByToken = useMemo(() => {
    const map = new Map<string, Combatant>();
    for (const c of room.combatants) if (c.token_id) map.set(c.token_id, c);
    return map;
  }, [room.combatants]);

  // Ping/laser targets may be outside another viewer's current pan/zoom.
  // Feed them to an HTML edge overlay so "over here" still has a direction.
  const sharedPointerTargets = useMemo(() => {
    const targets: {
      id: string;
      x: number;
      y: number;
      color: string;
      name: string;
      kind: "ping" | "laser";
    }[] = pings.map((p) => ({
      id: `ping-${p.id}`,
      x: p.x,
      y: p.y,
      color: p.color,
      name: p.name,
      kind: "ping" as const,
    }));

    for (const [userId, laser] of remoteLasers) {
      targets.push({
        id: `laser-${userId}`,
        x: laser.x,
        y: laser.y,
        color: laser.color,
        name: laser.name,
        kind: "laser",
      });
    }
    return targets;
  }, [pings, remoteLasers]);

  // Desktop map shortcuts. Never intercept editing, browser/system shortcuts
  // or key presses from a modal/form. L is the existing hold-to-laser tool.
  useEffect(() => {
    if (readOnly) return;
    function onShortcut(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (key === "?") {
        event.preventDefault();
        setShowShortcuts((old) => !old);
        return;
      }
      if (key === "escape") {
        setShowShortcuts(false);
        exitMeasure(); exitAoe(); exitDraw(); exitLaser();
        cancelPolygon(); cancelWall(); setAddingDoor(false);
        setSelectMode(false); setFogMenu(false); setMeasureMenu(false);
        clearTargetLock();
        return;
      }
      if (aoeMode && ["1","2","3","4"].includes(key)) {
        event.preventDefault();
        setAoeMode((["cone","line","cube","circle"] as const)[Number(key)-1]);
        return;
      }
      if (!["v","m","a","t","d","f"].includes(key)) return;
      if (key === "v" && !isDM) return;
      if (key === "f" && (!isDM || !scene.fog_enabled)) return;
      event.preventDefault();
      if (key === "t") {
        if (targetMode || localTargetLock) clearTargetLock();
        else beginTargetMode();
        return;
      }
      if (key === "v") {
        exitMeasure(); exitAoe(); exitDraw(); exitLaser();
        cancelPolygon(); cancelWall(); setAddingDoor(false);
        setSelectMode((v) => !v);
      } else if (key === "m") {
        const next = !measuring;
        exitMeasure(); exitAoe(); exitDraw(); exitLaser();
        cancelPolygon(); cancelWall(); setAddingDoor(false); setSelectMode(false);
        setMeasuring(next);
      } else if (key === "a") {
        const next = !aoeMode;
        exitMeasure(); exitAoe(); exitDraw(); exitLaser();
        cancelPolygon(); cancelWall(); setAddingDoor(false); setSelectMode(false);
        if (next) setAoeMode("circle");
      } else if (key === "d") {
        const next = !drawMode;
        exitMeasure(); exitAoe(); exitDraw(); exitLaser();
        cancelPolygon(); cancelWall(); setAddingDoor(false); setSelectMode(false);
        if (next) setDrawMode("pen");
      } else if (key === "f") {
        const next = !drawingPolygon;
        exitMeasure(); exitAoe(); exitDraw(); exitLaser();
        cancelPolygon(); cancelWall(); setAddingDoor(false); setSelectMode(false);
        if (next) { setPolygonPoints([]); setDrawingPolygon(true); }
      }
    }
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
    // The handler must follow the current active tool modes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly, isDM, scene.fog_enabled, measuring, aoeMode, drawMode, drawingPolygon, targetMode, localTargetLock]);

  return (
    <div
      ref={wrapRef}
      className="relative h-full w-full overflow-hidden"
      onDragOver={(e) => {
        if (isDM && e.dataTransfer.types.includes("application/x-mv-asset")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={handleAssetDrop}
    >
      {/* One flow for camera, tool help and active areas avoids overlapping map controls. */}
      <div className="pointer-events-none absolute left-2 top-2 z-[35] flex max-h-[calc(100%-1rem)] max-w-[calc(100%-1rem)] flex-col items-start gap-2 overflow-y-auto [&>*]:shrink-0">
        {scene.map_url && mapImageStatus === "failed" && (
          <p role="status" className="rounded border border-neutral-700 bg-neutral-950/90 px-2 py-1 text-xs text-neutral-300">
            Map image unavailable. Showing grid.
          </p>
        )}
        {isDM && (
          <button type="button" onClick={() => void toggleFollow()}
            disabled={room.room?.active_scene_id !== scene.id}
            aria-pressed={!!room.room?.force_view_sync}
            title="Force player camera to follow pan and zoom. Activate the scene before using it."
            className={`pointer-events-auto max-w-full rounded-lg border px-3 py-2 text-xs font-semibold shadow-lg disabled:opacity-50 ${room.room?.force_view_sync ? "border-amber-400 bg-amber-400/20 text-amber-200" : "border-neutral-700 bg-neutral-950/90 text-neutral-300"}`}
          >
            {room.room?.force_view_sync ? "🔒 Player View: Following" : "🔓 Force Follow View"}
          </button>
        )}
        {forceFollow && <div className="pointer-events-none max-w-full rounded border border-amber-600/60 bg-neutral-950/90 px-3 py-2 text-xs text-amber-300">🔒 Camera follows DM</div>}
        {!readOnly && <button type="button" onClick={() => setShowShortcuts((v) => !v)}
          aria-expanded={showShortcuts} aria-label="Show keyboard shortcuts"
          className={`pointer-events-auto max-w-full rounded border px-2 py-1 text-xs ${showShortcuts ? "border-amber-500 bg-amber-500/20 text-amber-200" : "border-neutral-700 bg-neutral-950/90 text-neutral-300"}`}>⌨ Shortcuts (?)</button>}
        {remoteAoes.size > 0 && (
          <div className="pointer-events-auto w-full max-w-64 rounded-lg border border-purple-700 bg-neutral-950/95 p-2 text-xs text-neutral-200 shadow-xl">
            <button type="button" aria-expanded={aoeListOpen} onClick={() => setAoeListOpen((open) => !open)} className="min-h-11 px-2 font-semibold">
              Active AOE ({remoteAoes.size}) {aoeListOpen ? "▴" : "▾"}
            </button>
            {aoeListOpen && <ul className="max-h-48 space-y-1 overflow-y-auto">
              {[...remoteAoes.values()].map((area, index) => (
                <li key={area.id} className="flex items-center gap-2 border-t border-neutral-800 px-2">
                  <span className="min-w-0 flex-1 truncate">{index + 1}. {area.mode} · {area.authorName}</span>
                  {!readOnly && (isDM || area.userId === room.userId) && (
                    <button type="button" aria-label={`Delete AOE ${index + 1}: ${area.mode} by ${area.authorName}`} onClick={() => removeAoe(area.id)} className="min-h-11 px-2 text-red-300">Delete</button>
                  )}
                </li>
              ))}
            </ul>}
          </div>
        )}
        {showShortcuts && !readOnly && (
          <div className="pointer-events-auto max-w-[min(100%,22rem)] rounded-xl border border-neutral-700 bg-neutral-950/95 p-3 text-xs text-neutral-200 shadow-2xl" role="dialog" aria-label="Keyboard shortcuts">
            <div className="mb-2 flex items-center justify-between gap-3"><strong>Map shortcuts</strong><button type="button" onClick={() => setShowShortcuts(false)} aria-label="Close keyboard shortcuts">✕</button></div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2">
              {[
                ["V","Select (DM)"],["M","Measure"],["A","AOE circle"],["1–4","AOE shapes"],
                ["T","Target"],["D","Draw"],["F","Fog (DM)"],["L hold","Laser"],["Esc","Clear tools"],["?","Toggle help"],
              ].map(([key,label]) => <div key={key}><kbd className="rounded bg-neutral-800 px-1.5 py-0.5 text-amber-300">{key}</kbd> {label}</div>)}
            </div>
            <p className="mt-3 text-neutral-500">Shortcuts pause while you type in a field.</p>
          </div>
        )}
      </div>
      <Stage
        ref={stageRef}
        width={size.w}
        height={size.h}
        draggable={
          !castMode &&
          !forceFollow &&
          !measuring &&
          !laserActive &&
          !drawingPolygon &&
          !addingDoor &&
          !drawingWall &&
          !aoeMode &&
          !drawMode &&
          !selecting &&
          !marquee
        }
        x={view.x}
        y={view.y}
        scaleX={view.scale}
        scaleY={view.scale}
        onWheel={handleWheel}
        onDragEnd={(e) => {
          if (forceFollow) return;
          // A pinch stops the drag mid-flight — don't clobber the pinched view.
          if (didPinch.current) {
            didPinch.current = false;
            return;
          }
          // Only the stage itself, not a token bubbling up
          if (e.target === e.target.getStage()) {
            setView((v) => ({ ...v, x: e.target.x(), y: e.target.y() }));
          }
        }}
        onMouseDown={stagePointerDown}
        onMouseMove={stagePointerMove}
        onMouseUp={stagePointerUp}
        onTouchStart={stagePointerDown}
        onTouchMove={stagePointerMove}
        onTouchEnd={stagePointerUp}
        onContextMenu={sendPing}
        style={
          laserActive
            ? { cursor: "none" }
            : measuring || drawingPolygon || addingDoor || drawingWall || aoeMode || drawMode
              ? { cursor: "crosshair" }
            : undefined
        }
      >
        <Layer listening={false}>
          {mapImage && (
            <KonvaImage image={mapImage} width={bounds.w} height={bounds.h} />
          )}
          {!mapImage && (
            <Line
              points={[0, 0, bounds.w, 0, bounds.w, bounds.h, 0, bounds.h, 0, 0]}
              stroke="#1f1f1f"
              closed
              fill="#111"
            />
          )}
          {gridLines.map((pts, i) => (
            <Line
              key={i}
              points={pts}
              stroke={scene.grid_color}
              strokeWidth={scene.grid_thickness}
              opacity={scene.grid_opacity}
            />
          ))}
        </Layer>

        <Layer>
          {/* Auras render underneath tokens (painted first, same layer) and simply read the
              token's live x/y every frame — that's the entire "follows the token" mechanism,
              no offset tracking needed. */}
          {room.tokenAuras.map((aura) => {
            const token = room.tokens.find((t) => t.id === aura.token_id);
            if (!token || (token.is_hidden && !isDM)) return null;
            const radiusPx = (aura.radius_ft / scene.feet_per_square) * scene.grid_size;
            const pos = remoteDrags.get(token.id) ?? token;
            return (
              <Circle
                key={aura.id}
                x={pos.x}
                y={pos.y}
                radius={radiusPx}
                fill={`${aura.color}48`}
                stroke={aura.color}
                strokeWidth={2}
                listening={false}
              />
            );
          })}

          {room.tokens
            .filter((t) => isDM || !t.is_hidden)
            .map((t) => {
              const owned = room.role === "player" && t.owner_user_id === room.userId;
              // Render battle stats throughout the adventure, including trap
              // damage in exploration. Stored combatant state survives modes.
              const combatant = combatantByToken.get(t.id) ?? null;
              return (
                <TokenSprite
                  key={t.id}
                  token={t}
                  gridSize={scene.grid_size}
                  draggable={
                    !readOnly &&
                    (isDM || owned) &&
                    !measuring &&
                    !targetMode &&
                    !drawingPolygon &&
                    !addingDoor &&
                    !drawingWall &&
                    !aoeMode &&
                    !drawMode
                  }
                  owned={owned}
                  selected={selectedIds.includes(t.id)}
                  activeTurn={
                    scene.mode === "combat" &&
                    !!combatant &&
                    combatant.id === scene.active_combatant_id
                  }
                  combatant={combatant}
                  revealStats={shouldRevealTokenStats(scene.mode, isDM, owned)}
                  speechText={speechByToken.get(t.id) ?? null}
                  remotePos={remoteDrags.get(t.id) ?? null}
                  onSelect={(e) => {
                    if (handleTargetToken(t)) return;
                    // Non-DM selection is only meaningful for a player's own token (opens
                    // TokenAuraPanel) — everything else here (multi-select, DM tools) stays
                    // DM-only, same as before.
                    if (
                      (!isDM && !owned) ||
                      drawingPolygon ||
                      addingDoor ||
                      drawingWall ||
                      aoeMode ||
                      drawMode
                    )
                      return;
                    const evt = e?.evt as
                      | MouseEvent
                      | TouchEvent
                      | undefined;
                    const additive =
                      selectMode ||
                      !!(
                        evt &&
                        "shiftKey" in evt &&
                        (evt.shiftKey || evt.metaKey || evt.ctrlKey)
                      );
                    toggleTokenSelection(t.id, additive);
                  }}
                  onDragStart={(e) => handleTokenDragStart(t, e)}
                  onDragMove={(x, y) => {
                    // Stops the token dead at a wall instead of dragging
                    // through it — resolved is the raw (x, y) unless a wall
                    // crossing pinned it back to its last valid spot.
                    const resolved = resolveWallStep(t.id, x, y);
                    queueDragPosition(t.id, resolved);
                    setRuler((r) =>
                      r ? { ...r, x: resolved.x, y: resolved.y } : r,
                    );
                    const origin = multiDragRef.current;
                    if (origin && origin.anchorId === t.id) {
                      const dx = resolved.x - origin.anchorStart.x;
                      const dy = resolved.y - origin.anchorStart.y;
                      for (const [id, o] of origin.positions) {
                        if (id === origin.anchorId) continue;
                        const followerResolved = resolveWallStep(
                          id,
                          o.x + dx,
                          o.y + dy,
                        );
                        room.patchTokenLocal(id, followerResolved);
                        queueDragPosition(id, followerResolved);
                      }
                    }
                    return resolved.x === x && resolved.y === y
                      ? undefined
                      : resolved;
                  }}
                  onDragEnd={(x, y) => {
                    setRuler(null);
                    if (
                      multiDragRef.current &&
                      multiDragRef.current.anchorId === t.id
                    ) {
                      const o = multiDragRef.current.anchorStart;
                      void commitMultiMove(x - o.x, y - o.y);
                    } else {
                      void moveToken(t.id, x, y);
                    }
                  }}
                />
              );
            })}
          {/* ping marker at origin for orientation */}
          <Circle x={0} y={0} radius={3} fill="#f59e0b" listening={false} />
        </Layer>

        {/* Freehand drawings sit above tokens but under fog, so a sketch never reveals a
            hidden area. Only listens in eraser mode, and then only on strokes this user
            may erase (their own, or any for the DM). */}
        <Layer listening={drawMode === "eraser"}>
          {room.drawings.map((d) => (
            <Line
              key={d.id}
              points={d.points}
              stroke={d.color}
              strokeWidth={d.width}
              hitStrokeWidth={Math.max(d.width, 12 / view.scale)}
              lineCap="round"
              lineJoin="round"
              tension={0.3}
              listening={drawMode === "eraser" && canErase(d)}
              onMouseDown={() => void deleteDrawings([d.id])}
              onTouchStart={() => void deleteDrawings([d.id])}
              onMouseEnter={(e) => {
                // Drag-erase: sweeping over strokes with the button held erases each one.
                if (e.evt.buttons === 1) void deleteDrawings([d.id]);
              }}
            />
          ))}
          {[...remoteStrokes.entries()].map(([userId, live]) => (
            <Line
              key={`live-${userId}`}
              points={live.points}
              stroke={live.color}
              strokeWidth={live.width}
              lineCap="round"
              lineJoin="round"
              tension={0.3}
              listening={false}
            />
          ))}
          {stroke && (
            <Line
              points={stroke.points}
              stroke={drawColor}
              strokeWidth={stroke.width}
              lineCap="round"
              lineJoin="round"
              tension={0.3}
              listening={false}
            />
          )}
        </Layer>

        {scene.fog_enabled && (
          <Layer listening={false}>
            {/* Region fog: the map stays visible, and each "room" polygon
                fills its OWN interior with fog to hide it. A polygon whose
                wall has an open door drops out (revealed). Players see solid
                fog; the DM sees it at fog_dm_opacity. */}
            {room.fogPolygons.map((p) =>
              polygonRevealed(p.points) ? null : (
                <Line
                  key={p.id}
                  points={p.points.flat()}
                  closed
                  fill={scene.fog_color}
                  opacity={isDM ? scene.fog_dm_opacity : 1}
                  listening={false}
                />
              ),
            )}
            {/* Token vision: punches a hole through whatever fog was just
                drawn above, in the exact shape of what each player token can
                see (occluded by walls/unrevealed rooms) — same layer/canvas,
                so destination-out only erases the fog, nothing else. Full
                opacity regardless of fog_dm_opacity so it reveals fully for
                both DM and players alike. */}
            {visionPolygons.map((v) => (
              <Line
                key={v.id}
                points={v.points.flatMap((p) => [p.x, p.y])}
                closed
                fill="black"
                globalCompositeOperation="destination-out"
                listening={false}
              />
            ))}
          </Layer>
        )}

        {isDM && scene.fog_enabled && (
          <Layer>
            {room.fogPolygons.map((p) => {
              const cx =
                p.points.reduce((s, pt) => s + pt[0], 0) / p.points.length;
              const cy =
                p.points.reduce((s, pt) => s + pt[1], 0) / p.points.length;
              const revealed = polygonRevealed(p.points);
              const r = 13 / view.scale;
              return (
                <Group key={p.id}>
                  <Line
                    points={p.points.flat()}
                    closed
                    stroke="#38bdf8"
                    strokeWidth={1.5 / view.scale}
                    dash={[6 / view.scale, 4 / view.scale]}
                    opacity={revealed ? 0.35 : 1}
                    listening={false}
                  />
                  {/* Round hit target so the delete button stays clickable
                      when zoomed out (the old bare ✕ glyph did not). */}
                  <Circle
                    x={cx}
                    y={cy}
                    radius={r}
                    fill="#f87171"
                    stroke="#450a0a"
                    strokeWidth={1 / view.scale}
                    onClick={(e) => {
                      e.cancelBubble = true;
                      void deletePolygon(p.id);
                    }}
                    onTap={(e) => {
                      e.cancelBubble = true;
                      void deletePolygon(p.id);
                    }}
                  />
                  <Text
                    text="✕"
                    x={cx - r}
                    y={cy - r * 0.72}
                    width={r * 2}
                    align="center"
                    fontSize={r * 1.25}
                    fontStyle="bold"
                    fill="#450a0a"
                    listening={false}
                  />
                </Group>
              );
            })}

            {room.fogDoors.map((d) => (
              <Group key={d.id}>
                <Line
                  points={[d.x1, d.y1, d.x2, d.y2]}
                  stroke={d.is_open ? "#4ade80" : "#f87171"}
                  strokeWidth={6 / view.scale}
                  lineCap="round"
                  hitStrokeWidth={16 / view.scale}
                  onClick={() => void toggleDoor(d)}
                  onTap={() => void toggleDoor(d)}
                />
                <Text
                  text="✕"
                  x={(d.x1 + d.x2) / 2 - 6}
                  y={(d.y1 + d.y2) / 2 - 22 / view.scale}
                  fontSize={12 / view.scale}
                  fill="#f87171"
                  onClick={(e) => {
                    e.cancelBubble = true;
                    void deleteDoor(d.id);
                  }}
                  onTap={(e) => {
                    e.cancelBubble = true;
                    void deleteDoor(d.id);
                  }}
                />
              </Group>
            ))}

            {drawingPolygon && polygonPoints.length > 0 && (
              <Line
                points={[
                  ...polygonPoints.flatMap((p) => [p.x, p.y]),
                  ...(polyCursor ? [polyCursor.x, polyCursor.y] : []),
                ]}
                stroke="#f59e0b"
                strokeWidth={2 / view.scale}
                dash={[8 / view.scale, 5 / view.scale]}
                listening={false}
              />
            )}
            {drawingPolygon &&
              polygonPoints.map((p, i) => (
                <Circle
                  key={i}
                  x={p.x}
                  y={p.y}
                  radius={4 / view.scale}
                  fill="#f59e0b"
                  listening={false}
                />
              ))}
          </Layer>
        )}

        {/* Wall editing — DM-only, independent of fog_enabled (a scene with
            fog off can still use walls for collision). Never rendered to
            players: the wall IS the map art, this is purely a management
            overlay for the DM. */}
        {isDM && (
          <Layer>
            {room.walls.map((w) => {
              const cx = w.points.reduce((s, pt) => s + pt[0], 0) / w.points.length;
              const cy = w.points.reduce((s, pt) => s + pt[1], 0) / w.points.length;
              const r = 13 / view.scale;
              return (
                <Group key={w.id}>
                  <Line
                    points={w.points.flat()}
                    closed
                    stroke="#ea580c"
                    strokeWidth={2 / view.scale}
                    dash={[6 / view.scale, 4 / view.scale]}
                    listening={false}
                  />
                  <Circle
                    x={cx}
                    y={cy}
                    radius={r}
                    fill="#f87171"
                    stroke="#450a0a"
                    strokeWidth={1 / view.scale}
                    onClick={(e) => {
                      e.cancelBubble = true;
                      void deleteWall(w.id);
                    }}
                    onTap={(e) => {
                      e.cancelBubble = true;
                      void deleteWall(w.id);
                    }}
                  />
                  <Text
                    text="✕"
                    x={cx - r}
                    y={cy - r * 0.72}
                    width={r * 2}
                    align="center"
                    fontSize={r * 1.25}
                    fontStyle="bold"
                    fill="#450a0a"
                    listening={false}
                  />
                </Group>
              );
            })}

            {drawingWall && wallPoints.length > 0 && (
              <Line
                points={[
                  ...wallPoints.flatMap((p) => [p.x, p.y]),
                  ...(wallCursor ? [wallCursor.x, wallCursor.y] : []),
                ]}
                stroke="#ea580c"
                strokeWidth={2 / view.scale}
                dash={[8 / view.scale, 5 / view.scale]}
                listening={false}
              />
            )}
            {drawingWall &&
              wallPoints.map((p, i) => (
                <Circle
                  key={i}
                  x={p.x}
                  y={p.y}
                  radius={4 / view.scale}
                  fill="#ea580c"
                  listening={false}
                />
              ))}
          </Layer>
        )}

        {marquee && (
          <Layer listening={false}>
            <Rect
              x={Math.min(marquee.x0, marquee.x1)}
              y={Math.min(marquee.y0, marquee.y1)}
              width={Math.abs(marquee.x1 - marquee.x0)}
              height={Math.abs(marquee.y1 - marquee.y0)}
              fill="rgba(56,189,248,0.12)"
              stroke="#38bdf8"
              strokeWidth={1 / view.scale}
              dash={[4 / view.scale, 3 / view.scale]}
            />
          </Layer>
        )}

        {ruler && (
          <Layer listening={false}>
            <Line
              points={[ruler.startX, ruler.startY, ruler.x, ruler.y]}
              stroke="#f59e0b"
              strokeWidth={2 / view.scale}
              dash={[10 / view.scale, 6 / view.scale]}
            />
            <Circle
              x={ruler.startX}
              y={ruler.startY}
              radius={4 / view.scale}
              fill="#f59e0b"
            />
            <Group x={ruler.x} y={ruler.y} scaleX={1 / view.scale} scaleY={1 / view.scale}>
              <Rect
                x={14}
                y={-30}
                width={Math.max(46, 12 + String(rulerFeet).length * 11)}
                height={22}
                cornerRadius={4}
                fill="#0a0a0a"
                stroke="#f59e0b"
                strokeWidth={1}
              />
              <Text
                x={14}
                y={-30}
                width={Math.max(46, 12 + String(rulerFeet).length * 11)}
                height={22}
                text={`${rulerFeet} ft`}
                fontSize={13}
                fontStyle="bold"
                fill="#f5f5f5"
                align="center"
                verticalAlign="middle"
              />
            </Group>
          </Layer>
        )}

        {remoteAoes.size > 0 && (
          <Layer listening={false}>
            {[...remoteAoes.entries()].map(([id, r], index) => (
              <Group key={id}>
                <AoeShape
                  mode={r.mode}
                  aoe={r.aoe}
                  lineWidthPx={(r.lineWidthFt / scene.feet_per_square) * scene.grid_size}
                  feetFromPixels={feetFromPixels}
                  viewScale={view.scale}
                />
                <Text
                  text={`${index + 1}. ${r.authorName}`}
                  x={r.aoe.originX}
                  y={r.aoe.originY - 16 / view.scale}
                  fontSize={11 / view.scale}
                  fontStyle="bold"
                  fill="#f59e0b"
                  listening={false}
                />
              </Group>
            ))}
          </Layer>
        )}

        {(localTargetLock || remoteTargetLocks.size > 0) && (
          <Layer listening={false}>
            {[
              ...(localTargetLock ? [[room.userId, localTargetLock] as const] : []),
              ...remoteTargetLocks.entries(),
            ].map(([userId, lock]) => {
              const source = room.tokens.find((token) => token.id === lock.sourceId);
              const target = room.tokens.find((token) => token.id === lock.targetId);
              if (!source || !target) return null;
              if (!isDM && (source.is_hidden || target.is_hidden)) return null;
              const hint = coverHintBetween(
                source,
                target,
                room.tokens,
                room.walls,
                room.fogDoors,
                scene.grid_size,
              );
              const color =
                hint.level === "full"
                  ? "#ef4444"
                  : hint.level === "half"
                    ? "#f59e0b"
                    : "#22c55e";
              return (
                <TargetLine
                  key={userId}
                  source={source}
                  target={target}
                  color={color}
                  authorColor={lock.color}
                  authorName={lock.name}
                  cover={hint}
                  feet={feetBetween(source.x, source.y, target.x, target.y)}
                  rangeLabel={
                    lock.normalRangeFt
                      ? attackRangeStatus(
                          feetBetween(source.x, source.y, target.x, target.y),
                          lock,
                        ).label
                      : undefined
                  }
                  viewScale={view.scale}
                  gridSize={scene.grid_size}
                />
              );
            })}
          </Layer>
        )}

        {pings.length > 0 && (
          <Layer listening={false}>
            {pings.map((p) => (
              <PingMarker key={p.id} ping={p} viewScale={view.scale} />
            ))}
          </Layer>
        )}

        {(remoteLasers.size > 0 || localLaser) && (
          <Layer listening={false}>
            {[...remoteLasers.entries()].map(([userId, laser]) => (
              <LaserMarker
                key={userId}
                laser={laser}
                viewScale={view.scale}
              />
            ))}
            {localLaser && (
              <LaserMarker
                laser={{
                  ...localLaser,
                  color: pingColorFor(room.userId),
                  name: actorDisplayName,
                  at: Date.now(),
                }}
                viewScale={view.scale}
              />
            )}
          </Layer>
        )}
      </Stage>

      <OffscreenPointerIndicators
        targets={sharedPointerTargets}
        view={view}
        width={size.w}
        height={size.h}
      />

      {!readOnly && (
      <div className="absolute bottom-2 left-2 z-20 flex items-end gap-1 sm:gap-2">
        <div className="relative">
          <button
            type="button"
            onClick={() => {
              setMeasureMenu((o) => !o);
              setFogMenu(false);
              setMobileToolMore(false);
              if (!measureMenu) {
                exitDraw();
                exitLaser();
                setSelectMode(false);
              }
            }}
            className={`min-h-11 min-w-11 rounded-md border px-2 py-1 text-xs font-medium shadow sm:min-h-0 sm:min-w-0 ${
              measuring
                ? "border-amber-400 bg-amber-400/20 text-amber-200"
                : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
            }`}
          >
            <span aria-hidden="true">📏</span><span className="hidden sm:inline"> {measuring ? "Measuring…" : "Measure"}</span>
          </button>

          {measureMenu && (
            <div className="absolute bottom-full left-0 mb-1 hidden w-48 overflow-hidden rounded-lg border border-neutral-700 bg-neutral-900 text-xs shadow-xl sm:block">
              <button
                type="button"
                onClick={() => {
                  exitMeasure();
                  toast.info("Drag a token — the ruler shows its move in ft");
                }}
                className="block w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800"
              >
                Measure movement
                <span className="block text-[10px] text-neutral-500">
                  while dragging a token
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setRuler(null);
                  setMeasuring(true);
                  setMeasureMenu(false);
                  exitDraw();
                  setSelectMode(false);
                  cancelPolygon();
                  setAddingDoor(false);
                  cancelWall();
                  exitAoe();
                }}
                className="block w-full border-t border-neutral-800 px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800"
              >
                Free distance
                <span className="block text-[10px] text-neutral-500">
                  drag a line anywhere on the map
                </span>
              </button>
            </div>
          )}
        </div>

        {measuring && (
          <button
            type="button"
            onClick={exitMeasure}
            className="hidden rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800 sm:block"
          >
            Done
          </button>
        )}

        {isDM && scene.fog_enabled && (
          <div className="relative flex items-end gap-1">
            <button
              type="button"
              onClick={() => {
                setFogMenu((o) => !o);
                setMeasureMenu(false);
                setMobileToolMore(false);
                exitMeasure();
                cancelWall();
                exitAoe();
                exitDraw();
                exitLaser();
                setSelectMode(false);
              }}
              className={`min-h-11 min-w-11 rounded-md border px-2 py-1 text-xs font-medium shadow sm:min-h-0 sm:min-w-0 ${
                drawingPolygon || addingDoor
                  ? "border-amber-400 bg-amber-400/20 text-amber-200"
                  : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
              }`}
            >
              <span aria-hidden="true">🌫️</span>
              <span className="hidden sm:inline">
                {" "}
                {drawingPolygon
                  ? "Outlining area…"
                  : addingDoor
                    ? "Click an edge…"
                    : "Fog"}
              </span>
            </button>

            {fogMenu && (
              <div className="absolute bottom-full left-0 mb-1 hidden w-48 overflow-hidden rounded-lg border border-neutral-700 bg-neutral-900 text-xs shadow-xl sm:block">
                <button
                  type="button"
                  onClick={() => {
                    setDrawingPolygon(true);
                    setPolygonPoints([]);
                    setAddingDoor(false);
                    cancelWall();
                    setFogMenu(false);
                  }}
                  className="block w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800"
                >
                  Hide an area
                  <span className="block text-[10px] text-neutral-500">
                    outline it — inside becomes fog. Click the first point to
                    close.
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddingDoor(true);
                    cancelPolygon();
                    cancelWall();
                    setFogMenu(false);
                  }}
                  className="block w-full border-t border-neutral-800 px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800"
                >
                  Add door / window
                  <span className="block text-[10px] text-neutral-500">
                    click a hidden area&apos;s edge — opening it reveals inside
                  </span>
                </button>
              </div>
            )}

            {drawingPolygon && polygonPoints.length > 0 && (
              <button
                type="button"
                onClick={undoPolygonPoint}
                className="hidden rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800 sm:block"
              >
                Undo point
              </button>
            )}
            {drawingPolygon && polygonPoints.length >= 3 && (
              <button
                type="button"
                onClick={() => void finishPolygon()}
                className="hidden rounded-md border border-emerald-600 bg-emerald-600/20 px-2 py-1 text-xs text-emerald-300 hover:bg-emerald-600/30 sm:block"
              >
                Finish
              </button>
            )}
            {(drawingPolygon || addingDoor) && (
              <button
                type="button"
                onClick={() => {
                  cancelPolygon();
                  setAddingDoor(false);
                }}
                className="hidden rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800 sm:block"
              >
                {drawingPolygon ? "Cancel" : "Done"}
              </button>
            )}
          </div>
        )}

        <div className="relative hidden items-end gap-1 sm:flex">
          <button
            type="button"
            onClick={() => {
              setAoeMenu((o) => !o);
              exitMeasure();
              cancelPolygon();
              setAddingDoor(false);
              cancelWall();
              exitDraw();
              exitLaser();
              setSelectMode(false);
            }}
            className={`min-h-11 min-w-11 rounded-md border px-2 py-1 text-xs font-medium shadow sm:min-h-0 sm:min-w-0 ${
              aoeMode
                ? "border-amber-400 bg-amber-400/20 text-amber-200"
                : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
            }`}
          >
            📐 {aoeMode ? `${aoeMode[0].toUpperCase()}${aoeMode.slice(1)}…` : "AOE"}
          </button>

          {aoeMenu && (
            <div className="absolute bottom-full left-0 mb-1 w-44 overflow-hidden rounded-lg border border-neutral-700 bg-neutral-900 text-xs shadow-xl">
              {(["cone", "line", "cube", "circle"] as const).map((shape) => (
                <button
                  key={shape}
                  type="button"
                  onClick={() => {
                    setAoeMode(shape);
                    setAoeMenu(false);
                  }}
                  className="block w-full border-t border-neutral-800 px-3 py-2 text-left capitalize text-neutral-200 first:border-t-0 hover:bg-neutral-800"
                >
                  {shape}
                  {shape === "circle" ? " (radius)" : ""}
                </button>
              ))}
            </div>
          )}

          {aoeMode === "line" && (
            <label className="flex items-center gap-1 rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-300">
              width
              <input
                type="number"
                min={5}
                step={5}
                value={aoeLineWidthFt}
                onChange={(e) =>
                  setAoeLineWidthFt(Math.max(5, Number(e.target.value) || 5))
                }
                className="w-10 rounded border border-neutral-700 bg-neutral-950 px-1 text-center"
              />
              ft
            </label>
          )}

          {aoeMode && (
            <button
              type="button"
              onClick={exitAoe}
              className="rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800"
            >
              Done
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={targetMode || localTargetLock ? clearTargetLock : beginTargetMode}
          title="Target: choose attacker then target"
          className={`hidden rounded-md border px-2 py-1 text-xs font-medium shadow sm:block ${
            targetMode || localTargetLock
              ? "border-amber-400 bg-amber-400/20 text-amber-200"
              : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
          }`}
        >
          🎯 {targetMode ? "Choose…" : localTargetLock ? "Clear target" : "Target"}
        </button>

        {isDM && (
          <button
            type="button"
            onClick={() => {
              const next = !selectMode;
              exitMeasure();
              cancelPolygon();
              setAddingDoor(false);
              cancelWall();
              exitAoe();
              exitDraw();
              setSelectMode(next);
              if (next) toast.info("Drag a box or tap tokens to select several");
            }}
            title="Select several tokens (or hold Shift)"
            className={`min-h-11 min-w-11 rounded-md border px-2 py-1 text-xs font-medium shadow sm:min-h-0 sm:min-w-0 ${
              selectMode
                ? "border-amber-400 bg-amber-400/20 text-amber-200"
                : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
            }`}
          >
            <span aria-hidden="true">⬚</span><span className="hidden sm:inline"> {selectMode ? "Selecting…" : "Select"}</span>
          </button>
        )}

        <div className="flex flex-wrap items-end gap-1">
          <button
            type="button"
            onClick={() => {
              if (drawMode) {
                exitDraw();
                return;
              }
              setMeasureMenu(false);
              setFogMenu(false);
              setMobileToolMore(false);
              exitMeasure();
              cancelPolygon();
              setAddingDoor(false);
              cancelWall();
              exitAoe();
              setSelectMode(false);
              setDrawMode("pen");
            }}
            className={`rounded-md border px-2 py-1 text-xs font-medium shadow ${
              drawMode
                ? "border-amber-400 bg-amber-400/20 text-amber-200"
                : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
            }`}
          >
            <span aria-hidden="true">✏️</span><span className="hidden sm:inline"> {drawMode ? "Drawing…" : "Draw"}</span>
          </button>

          {drawMode && (
            <div className="hidden items-end gap-1 sm:flex">
              <div className="flex items-center overflow-hidden rounded-md border border-neutral-700 bg-neutral-900/90 text-xs">
                {(["pen", "eraser"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDrawMode(m)}
                    className={`px-2 py-1 capitalize ${
                      drawMode === m
                        ? "bg-amber-400/20 text-amber-200"
                        : "text-neutral-300 hover:bg-neutral-800"
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
              {drawMode === "pen" && (
                <div className="flex items-center gap-1 rounded-md border border-neutral-700 bg-neutral-900/90 px-1.5 py-1">
                  {DRAW_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`Pen color ${c}`}
                      onClick={() => setDrawColor(c)}
                      style={{ background: c }}
                      className={`h-4 w-4 rounded-full ${
                        drawColor === c ? "ring-2 ring-white ring-offset-1 ring-offset-neutral-900" : ""
                      }`}
                    />
                  ))}
                </div>
              )}
              <button type="button" onClick={undoMyDrawing} className="rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800">
                Undo
              </button>
              <button type="button" onClick={() => clearDrawings(false)} className="rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800">
                Clear mine
              </button>
              {isDM && (
                <button type="button" onClick={() => clearDrawings(true)} className="rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800">
                  Clear all
                </button>
              )}
              <button type="button" onClick={exitDraw} className="rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800">
                Done
              </button>
            </div>
          )}
        </div>

        {isDM && (
          <div className="relative hidden items-end gap-1 sm:flex">
            <button
              type="button"
              onClick={() => {
                if (drawingWall) {
                  cancelWall();
                  return;
                }
                exitMeasure();
                cancelPolygon();
                setAddingDoor(false);
                exitAoe();
                exitDraw();
                exitLaser();
                setSelectMode(false);
                setDrawingWall(true);
                setWallPoints([]);
                toast.info("Click points to outline a wall — click the first point to close");
              }}
              className={`rounded-md border px-2 py-1 text-xs font-medium shadow ${
                drawingWall
                  ? "border-amber-400 bg-amber-400/20 text-amber-200"
                  : "border-neutral-700 bg-neutral-900/90 text-neutral-200 hover:bg-neutral-800"
              }`}
            >
              🧱 {drawingWall ? "Outlining wall…" : "Wall"}
            </button>

            {drawingWall && wallPoints.length > 0 && (
              <button
                type="button"
                onClick={undoWallPoint}
                className="hidden rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800 sm:block"
              >
                Undo point
              </button>
            )}
            {drawingWall && wallPoints.length >= 3 && (
              <button
                type="button"
                onClick={() => void finishWall()}
                className="hidden rounded-md border border-emerald-600 bg-emerald-600/20 px-2 py-1 text-xs text-emerald-300 hover:bg-emerald-600/30 sm:block"
              >
                Finish
              </button>
            )}
            {drawingWall && (
              <button
                type="button"
                onClick={cancelWall}
                className="rounded-md border border-neutral-700 bg-neutral-900/90 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800"
              >
                Cancel
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          aria-label="More map tools"
          aria-expanded={mobileToolMore}
          onClick={() => {
            const next = !mobileToolMore;
            setMobileToolMore(next);
            setMeasureMenu(false);
            setFogMenu(false);
            if (next) {
              exitDraw();
              exitLaser();
              setSelectMode(false);
            }
          }}
          className={`min-h-11 min-w-11 rounded-md border px-2 text-sm font-bold shadow sm:hidden ${
            mobileToolMore
              ? "border-amber-400 bg-amber-400/20 text-amber-200"
              : "border-neutral-700 bg-neutral-900/90 text-neutral-200"
          }`}
        >
          •••
        </button>

        <div className="hidden items-center overflow-hidden rounded-md border border-neutral-700 bg-neutral-900/90 text-neutral-200 sm:flex">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => zoomBy(1 / 1.25)}
            className="px-2 py-1 text-sm hover:bg-neutral-800"
          >
            −
          </button>
          <span className="min-w-[3rem] px-1 text-center text-[10px] text-neutral-400">
            {Math.round(view.scale * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => zoomBy(1.25)}
            className="px-2 py-1 text-sm hover:bg-neutral-800"
          >
            +
          </button>
        </div>
      </div>
      )}

      {!readOnly && (
        <div className="pointer-events-none absolute inset-x-2 bottom-16 z-30 sm:hidden">
          {measureMenu && (
            <div className="pointer-events-auto rounded-xl border border-neutral-700 bg-neutral-950/95 p-2 shadow-2xl backdrop-blur">
              <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">Measure</div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    exitMeasure();
                    toast.info("Drag a token — the ruler shows its move in ft");
                  }}
                  className="min-h-12 rounded-lg bg-neutral-900 px-3 text-left text-sm text-neutral-200"
                >
                  Token movement
                  <span className="block text-[10px] text-neutral-500">ruler while dragging</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRuler(null);
                    setMeasuring(true);
                    setMeasureMenu(false);
                    exitDraw();
                    setSelectMode(false);
                    cancelPolygon();
                    setAddingDoor(false);
                    cancelWall();
                    exitAoe();
                  }}
                  className="min-h-12 rounded-lg bg-neutral-900 px-3 text-left text-sm text-neutral-200"
                >
                  Free distance
                  <span className="block text-[10px] text-neutral-500">drag anywhere</span>
                </button>
              </div>
            </div>
          )}

          {fogMenu && isDM && scene.fog_enabled && (
            <div className="pointer-events-auto rounded-xl border border-neutral-700 bg-neutral-950/95 p-2 shadow-2xl backdrop-blur">
              <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">Fog</div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDrawingPolygon(true);
                    setPolygonPoints([]);
                    setAddingDoor(false);
                    cancelWall();
                    setFogMenu(false);
                  }}
                  className="min-h-12 rounded-lg bg-neutral-900 px-3 text-left text-sm text-neutral-200"
                >
                  🌫️ Hide area
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddingDoor(true);
                    cancelPolygon();
                    cancelWall();
                    setFogMenu(false);
                  }}
                  className="min-h-12 rounded-lg bg-neutral-900 px-3 text-left text-sm text-neutral-200"
                >
                  🚪 Door / window
                </button>
              </div>
            </div>
          )}

          {drawMode && (
            <div className="pointer-events-auto rounded-xl border border-neutral-700 bg-neutral-950/95 p-2 shadow-2xl backdrop-blur">
              <div className="mb-2 flex items-center justify-between">
                <span className="px-1 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">Draw</span>
                <button type="button" onClick={exitDraw} className="min-h-10 rounded-lg px-3 text-xs text-neutral-300">Done</button>
              </div>
              <div className="mb-2 grid grid-cols-2 gap-2">
                {(["pen", "eraser"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDrawMode(m)}
                    className={`min-h-11 rounded-lg capitalize ${
                      drawMode === m ? "bg-amber-400/20 text-amber-200" : "bg-neutral-900 text-neutral-300"
                    }`}
                  >
                    {m === "pen" ? "✏️ Pen" : "⌫ Eraser"}
                  </button>
                ))}
              </div>
              {drawMode === "pen" && (
                <div className="mb-2 flex flex-wrap gap-3 rounded-lg bg-neutral-900 p-3">
                  {DRAW_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      aria-label={`Pen color ${color}`}
                      onClick={() => setDrawColor(color)}
                      style={{ background: color }}
                      className={`h-9 w-9 rounded-full ${
                        drawColor === color ? "ring-2 ring-white ring-offset-2 ring-offset-neutral-950" : ""
                      }`}
                    />
                  ))}
                </div>
              )}
              <div className="grid grid-cols-3 gap-2">
                <button type="button" onClick={undoMyDrawing} className="min-h-11 rounded-lg bg-neutral-900 text-xs text-neutral-300">Undo</button>
                <button type="button" onClick={() => clearDrawings(false)} className="min-h-11 rounded-lg bg-neutral-900 text-xs text-neutral-300">Clear mine</button>
                {isDM ? (
                  <button type="button" onClick={() => clearDrawings(true)} className="min-h-11 rounded-lg bg-neutral-900 text-xs text-red-300">Clear all</button>
                ) : <span />}
              </div>
            </div>
          )}

          {mobileToolMore && (
            <div className="pointer-events-auto rounded-xl border border-neutral-700 bg-neutral-950/95 p-2 shadow-2xl backdrop-blur">
              <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">More tools</div>
              <div className="grid grid-cols-3 gap-2">
                {(["cone", "line", "cube", "circle"] as const).map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    onClick={() => {
                      exitMeasure();
                      cancelPolygon();
                      setAddingDoor(false);
                      cancelWall();
                      exitDraw();
                      setSelectMode(false);
                      setAoeMode(shape);
                      setMobileToolMore(false);
                    }}
                    className="min-h-11 rounded-lg bg-neutral-900 px-2 text-xs capitalize text-neutral-300"
                  >
                    📐 {shape}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={beginTargetMode}
                  className={`min-h-11 rounded-lg px-2 text-xs ${
                    targetMode || localTargetLock
                      ? "bg-amber-400/20 text-amber-200"
                      : "bg-neutral-900 text-neutral-300"
                  }`}
                >
                  🎯 Target
                </button>
                <button
                  type="button"
                  onClick={() => {
                    exitMeasure();
                    cancelPolygon();
                    setAddingDoor(false);
                    cancelWall();
                    exitAoe();
                    exitDraw();
                    setSelectMode(false);
                    setLaserMode(true);
                    setMobileToolMore(false);
                    toast.info("Laser on — drag anywhere on the map");
                  }}
                  className={`min-h-11 rounded-lg px-2 text-xs ${
                    laserMode ? "bg-amber-400/20 text-amber-200" : "bg-neutral-900 text-neutral-300"
                  }`}
                >
                  🔴 Laser
                </button>
                {isDM && (
                  <button
                    type="button"
                    onClick={() => {
                      exitMeasure();
                      cancelPolygon();
                      setAddingDoor(false);
                      exitAoe();
                      exitDraw();
                      setSelectMode(false);
                      setDrawingWall(true);
                      setWallPoints([]);
                      setMobileToolMore(false);
                      toast.info("Tap points to outline a wall");
                    }}
                    className="min-h-11 rounded-lg bg-neutral-900 px-2 text-xs text-neutral-300"
                  >
                    🧱 Wall
                  </button>
                )}
                <button type="button" onClick={() => zoomBy(1 / 1.25)} className="min-h-11 rounded-lg bg-neutral-900 text-sm text-neutral-300">− Zoom</button>
                <button type="button" onClick={() => zoomBy(1.25)} className="min-h-11 rounded-lg bg-neutral-900 text-sm text-neutral-300">+ Zoom</button>
              </div>
            </div>
          )}

          {(drawingPolygon || addingDoor || drawingWall || aoeMode || measuring || laserMode || targetMode || localTargetLock) && !measureMenu && !fogMenu && !drawMode && !mobileToolMore && (
            <div className="pointer-events-auto flex flex-wrap gap-2 rounded-xl border border-neutral-700 bg-neutral-950/95 p-2 shadow-2xl backdrop-blur">
              {drawingPolygon && polygonPoints.length > 0 && (
                <button type="button" onClick={undoPolygonPoint} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Undo point</button>
              )}
              {drawingPolygon && polygonPoints.length >= 3 && (
                <button type="button" onClick={() => void finishPolygon()} className="min-h-11 rounded-lg bg-emerald-900/40 px-3 text-xs text-emerald-300">Finish area</button>
              )}
              {drawingPolygon && (
                <button type="button" onClick={cancelPolygon} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Cancel</button>
              )}
              {addingDoor && (
                <button type="button" onClick={() => setAddingDoor(false)} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Done door</button>
              )}
              {drawingWall && wallPoints.length > 0 && (
                <button type="button" onClick={undoWallPoint} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Undo point</button>
              )}
              {drawingWall && wallPoints.length >= 3 && (
                <button type="button" onClick={() => void finishWall()} className="min-h-11 rounded-lg bg-emerald-900/40 px-3 text-xs text-emerald-300">Finish wall</button>
              )}
              {drawingWall && (
                <button type="button" onClick={cancelWall} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Cancel wall</button>
              )}
              {aoeMode && (
                <button type="button" onClick={exitAoe} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Done AOE</button>
              )}
              {measuring && (
                <button type="button" onClick={exitMeasure} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-neutral-300">Done measure</button>
              )}
              {laserMode && (
                <button type="button" onClick={exitLaser} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-red-300">Done laser</button>
              )}
              {targetMode && (
                <>
                  <span className="flex min-h-11 items-center px-2 text-xs text-neutral-400">
                    {targetMode
                      ? targetSourceId
                        ? "Tap a target"
                        : "Tap your attacker"
                      : "Target locked"}
                  </span>
                  <button type="button" onClick={clearTargetLock} className="min-h-11 rounded-lg bg-neutral-900 px-3 text-xs text-red-300">
                    Clear target
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {localTargetLock && (() => {
        const source = room.tokens.find((t) => t.id === localTargetLock.sourceId);
        const target = room.tokens.find((t) => t.id === localTargetLock.targetId);
        if (!source || !target) return null;
        const distance = feetBetween(source.x, source.y, target.x, target.y);
        const cover = coverHintBetween(
          source,
          target,
          room.tokens,
          room.walls,
          room.fogDoors,
          scene.grid_size,
        );
        const range = attackRangeStatus(distance, localTargetLock);
        return (
          <div className="absolute inset-x-2 bottom-16 z-[32] rounded-xl border border-neutral-700 bg-neutral-950/95 p-3 shadow-2xl backdrop-blur sm:inset-x-auto sm:bottom-16 sm:right-16 sm:w-80">
            <div className="mb-2 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-neutral-100">
                  🎯 {source.label} → {target.label}
                </div>
                <div className="mt-0.5 text-[11px] text-neutral-500">
                  {distance} ft · {cover.label}
                  {cover.level === "half" ? " · Target AC +2" : ""}
                </div>
              </div>
              <button
                type="button"
                onClick={clearTargetLock}
                aria-label="Clear target"
                className="grid min-h-9 min-w-9 place-items-center rounded-lg text-neutral-500 hover:bg-neutral-800 hover:text-red-300"
              >
                ✕
              </button>
            </div>

            {cover.level === "full" && (
              <div className="mb-2 rounded-lg border border-red-900/70 bg-red-950/40 px-2 py-1.5 text-[11px] text-red-300">
                Full Cover hint: no clear attack line. DM can still adjudicate manually.
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <label className="text-[10px] text-neutral-500">
                Normal ft
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  value={attackNormalRange}
                  onChange={(e) => {
                    const value = e.target.value;
                    setAttackNormalRange(value);
                    updateAttackAssist({ normalRangeFt: numericOrNull(value) });
                  }}
                  placeholder="60"
                  className="mt-1 min-h-10 w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2 text-base text-neutral-100"
                />
              </label>
              <label className="text-[10px] text-neutral-500">
                Long ft
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  value={attackLongRange}
                  onChange={(e) => {
                    const value = e.target.value;
                    setAttackLongRange(value);
                    updateAttackAssist({ longRangeFt: numericOrNull(value) });
                  }}
                  placeholder="120"
                  className="mt-1 min-h-10 w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2 text-base text-neutral-100"
                />
              </label>
              <label className="text-[10px] text-neutral-500">
                Attack mod
                <input
                  type="number"
                  inputMode="numeric"
                  value={attackModifier}
                  onChange={(e) => {
                    const value = e.target.value;
                    setAttackModifier(value);
                    const parsed = Number(value);
                    updateAttackAssist({
                      attackModifier: Number.isFinite(parsed) ? parsed : 0,
                    });
                  }}
                  className="mt-1 min-h-10 w-full rounded-lg border border-neutral-700 bg-neutral-900 px-2 text-base text-neutral-100"
                />
              </label>
            </div>

            <div className="mt-2 flex items-center gap-2">
              <span
                className="flex min-h-10 flex-1 items-center rounded-lg border border-neutral-800 bg-neutral-900 px-3 text-xs font-semibold"
                style={{ color: range.tone }}
              >
                {range.label}
                {range.label === "Long Range" ? " · disadvantage" : ""}
              </span>
              <button
                type="button"
                onClick={openAttackRoll}
                className="min-h-10 rounded-lg bg-amber-500 px-4 text-xs font-bold text-neutral-950"
              >
                🎲 Attack
              </button>
            </div>
          </div>
        );
      })()}

      {!readOnly && isDM && selectedToken && (
        <TokenInspector
          key={selectedToken.id}
          room={room}
          token={selectedToken}
          onClose={() => setSelectedIds([])}
          onOpenSheet={() => setSheetTokenId(selectedToken.id)}
        />
      )}

      {!readOnly && room.role === "player" && selectedToken && selectedToken.owner_user_id === room.userId && (
        <PlayerTokenPanel
          key={selectedToken.id}
          room={room}
          token={selectedToken}
          onClose={() => setSelectedIds([])}
          onOpenSheet={() => setSheetTokenId(selectedToken.id)}
        />
      )}

      {!readOnly && sheetToken && (isDM || (room.role === "player" && sheetToken.owner_user_id === room.userId)) && (
        <TokenCharacterSheet key={`sheet-${sheetToken.id}`} room={room} token={sheetToken} onClose={() => setSheetTokenId(null)} />
      )}

      {isDM && selectedTokens.length > 1 && (
        <MultiTokenBar
          room={room}
          tokens={selectedTokens}
          onClose={() => setSelectedIds([])}
        />
      )}
    </div>
  );
}

function TargetLine({
  source,
  target,
  color,
  authorColor,
  authorName,
  cover,
  feet,
  rangeLabel,
  viewScale,
  gridSize,
}: {
  source: Token;
  target: Token;
  color: string;
  authorColor: string;
  authorName: string;
  cover: CoverHint;
  feet: number;
  rangeLabel?: string;
  viewScale: number;
  gridSize: number;
}) {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const dist = Math.max(1, Math.hypot(dx, dy));
  const sourceRadius = (source.size * gridSize) / 2;
  const targetRadius = (target.size * gridSize) / 2;
  const ux = dx / dist;
  const uy = dy / dist;
  const startX = source.x + ux * Math.min(sourceRadius, dist * 0.2);
  const startY = source.y + uy * Math.min(sourceRadius, dist * 0.2);
  const endX = target.x - ux * Math.min(targetRadius, dist * 0.2);
  const endY = target.y - uy * Math.min(targetRadius, dist * 0.2);
  const midX = (startX + endX) / 2;
  const midY = (startY + endY) / 2;
  const k = 1 / viewScale;
  const blockerText =
    cover.blockers.length > 0
      ? ` · ${cover.blockers.slice(0, 2).join(", ")} blocking`
      : "";
  const rangeText = rangeLabel ? ` · ${rangeLabel}` : "";
  const label = `${cover.label} · ${feet} ft${rangeText}${blockerText}`;
  const width = Math.min(250, Math.max(120, label.length * 6.4));

  return (
    <>
      <Line
        points={[startX, startY, endX, endY]}
        stroke={color}
        strokeWidth={2.5 * k}
        dash={[9 * k, 6 * k]}
        opacity={0.9}
      />
      <Circle
        x={target.x}
        y={target.y}
        radius={(target.size * gridSize) / 2 + 7 * k}
        stroke={color}
        strokeWidth={3 * k}
        dash={[7 * k, 4 * k]}
      />
      <Group x={midX} y={midY} scaleX={k} scaleY={k}>
        <Rect
          x={-width / 2}
          y={-15}
          width={width}
          height={30}
          cornerRadius={8}
          fill="#09090b"
          stroke={color}
          strokeWidth={1.5}
          opacity={0.94}
        />
        <Text
          x={-width / 2 + 8}
          y={-10}
          width={width - 16}
          height={20}
          text={label}
          fontSize={11}
          fontStyle="bold"
          fill={color}
          align="center"
          verticalAlign="middle"
        />
        <Circle x={-width / 2 + 7} y={-15} radius={3} fill={authorColor} />
        <Text
          x={-width / 2 + 13}
          y={-26}
          width={width - 12}
          text={authorName}
          fontSize={9}
          fill={authorColor}
        />
      </Group>
    </>
  );
}

// Shared laser marker. Screen-sized so it stays readable regardless of map zoom.
function LaserMarker({
  laser,
  viewScale,
}: {
  laser: LaserPointer;
  viewScale: number;
}) {
  const k = 1 / viewScale;
  return (
    <Group x={laser.x} y={laser.y} listening={false}>
      <Circle
        radius={8 * k}
        fill={laser.color}
        opacity={0.22}
      />
      <Circle
        radius={4 * k}
        fill={laser.color}
        stroke="#ffffff"
        strokeWidth={1.5 * k}
      />
      <Circle
        radius={13 * k}
        stroke={laser.color}
        strokeWidth={1.5 * k}
        opacity={0.65}
      />
      <Text
        text={laser.name}
        x={12 * k}
        y={-18 * k}
        fontSize={11 * k}
        fontStyle="bold"
        fill={laser.color}
      />
    </Group>
  );
}

function OffscreenPointerIndicators({
  targets,
  view,
  width,
  height,
}: {
  targets: {
    id: string;
    x: number;
    y: number;
    color: string;
    name: string;
    kind: "ping" | "laser";
  }[];
  view: { x: number; y: number; scale: number };
  width: number;
  height: number;
}) {
  const margin = 30;
  const cx = width / 2;
  const cy = height / 2;

  const indicators = targets.flatMap((target) => {
    const screenX = target.x * view.scale + view.x;
    const screenY = target.y * view.scale + view.y;

    // Once the actual marker is comfortably visible, the edge hint disappears.
    if (
      screenX >= margin &&
      screenX <= width - margin &&
      screenY >= margin &&
      screenY <= height - margin
    ) {
      return [];
    }

    const dx = screenX - cx;
    const dy = screenY - cy;
    if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return [];

    const tx = Math.abs(dx) > 0.001 ? Math.max(0, (cx - margin) / Math.abs(dx)) : Infinity;
    const ty = Math.abs(dy) > 0.001 ? Math.max(0, (cy - margin) / Math.abs(dy)) : Infinity;
    const t = Math.min(tx, ty, 1);
    const x = cx + dx * t;
    const y = cy + dy * t;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;

    return [{ ...target, edgeX: x, edgeY: y, angle }];
  });

  if (indicators.length === 0) return null;

  return (
    <div className="pointer-events-none absolute inset-0 z-[18] overflow-hidden">
      {indicators.map((target) => (
        <div
          key={target.id}
          className="absolute flex max-w-[9rem] items-center gap-1.5 rounded-full border bg-neutral-950/90 px-2 py-1 text-[10px] font-semibold shadow-lg backdrop-blur"
          style={{
            left: target.edgeX,
            top: target.edgeY,
            color: target.color,
            borderColor: target.color,
            transform: "translate(-50%, -50%)",
          }}
        >
          <span
            aria-hidden="true"
            className="inline-block text-sm leading-none"
            style={{ transform: `rotate(${target.angle}deg)` }}
          >
            ➤
          </span>
          <span className="truncate">
            {target.kind === "laser" ? "🔴 " : "📍 "}
            {target.name}
          </span>
        </div>
      ))}
    </div>
  );
}

// Foundry-style ping: three rings expanding out from the spot and fading, plus who pinged.
// Sized in screen px (divided by the view scale) so it reads the same at any zoom.
function PingMarker({ ping, viewScale }: { ping: Ping; viewScale: number }) {
  const [t, setT] = useState(0);
  useEffect(() => {
    const start = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const next = Math.min(1, (now - start) / PING_MS);
      setT(next);
      if (next < 1) frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const k = 1 / viewScale;
  return (
    <Group x={ping.x} y={ping.y} listening={false}>
      {[0, 0.33, 0.66].map((offset) => {
        // Each ring loops twice over the ping's lifetime, staggered by `offset`.
        const phase = (t * 2 + offset) % 1;
        return (
          <Circle
            key={offset}
            radius={(10 + phase * 50) * k}
            stroke={ping.color}
            strokeWidth={3 * k}
            opacity={(1 - phase) * (1 - t * 0.5)}
          />
        );
      })}
      <Circle radius={5 * k} fill={ping.color} opacity={1 - t * t} />
      <Text
        text={ping.name}
        x={10 * k}
        y={-24 * k}
        fontSize={12 * k}
        fontStyle="bold"
        fill={ping.color}
        opacity={1 - t * t}
      />
    </Group>
  );
}

// Bulk actions for a multi-token selection — drag-together is handled on the
// canvas; this bar covers hide/reveal, adding everyone to combat, and delete.
function MultiTokenBar({
  room,
  tokens,
  onClose,
}: {
  room: RoomStore;
  tokens: Token[];
  onClose: () => void;
}) {
  const toast = useToast();
  const ids = tokens.map((t) => t.id);
  const inCombat = room.activeScene?.mode === "combat";
  const combatantTokenIds = new Set(
    room.combatants.map((c) => c.token_id).filter(Boolean) as string[],
  );
  const notInCombat = tokens.filter((t) => !combatantTokenIds.has(t.id));

  async function setHidden(is_hidden: boolean) {
    for (const id of ids) room.patchTokenLocal(id, { is_hidden });
    const { error } = await room.supabase
      .from("tokens")
      .update({ is_hidden })
      .in("id", ids);
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  async function addAllToCombat() {
    if (notInCombat.length === 0) return;
    const base = room.combatants.length;
    const { error } = await room.supabase.from("combatants").insert(
      notInCombat.map((t, i) => ({
        scene_id: t.scene_id,
        room_id: t.room_id,
        name: t.label,
        is_player: !!t.owner_user_id,
        user_id: t.owner_user_id,
        token_id: t.id,
        is_hidden: t.is_hidden,
        hp: t.hp,
        max_hp: t.hp,
        ac: t.ac,
        sort_order: base + i,
      })),
    );
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  async function removeAll() {
    if (!confirm(`Remove ${ids.length} tokens from this scene?`)) return;
    const { error } = await room.supabase.from("tokens").delete().in("id", ids);
    if (error) toast.error(error.message);
    else room.reloadScene();
    onClose();
  }

  return (
    <div className="absolute right-2 top-2 w-52 rounded-lg border border-neutral-700 bg-neutral-900 p-3 text-sm shadow-xl">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
          {ids.length} tokens
        </span>
        <button
          className="text-neutral-500 hover:text-neutral-200"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      <div className="space-y-1.5">
        <div className="flex gap-1.5">
          <button
            onClick={() => setHidden(true)}
            className="flex-1 rounded bg-neutral-800 px-2 py-1 text-xs text-neutral-100 hover:bg-neutral-700"
          >
            Hide
          </button>
          <button
            onClick={() => setHidden(false)}
            className="flex-1 rounded bg-neutral-800 px-2 py-1 text-xs text-neutral-100 hover:bg-neutral-700"
          >
            Reveal
          </button>
        </div>

        {inCombat && notInCombat.length > 0 && (
          <button
            onClick={addAllToCombat}
            className="w-full rounded bg-emerald-600 px-2 py-1 text-xs text-white hover:bg-emerald-500"
          >
            Add {notInCombat.length} to combat
          </button>
        )}

        <button
          onClick={removeAll}
          className="w-full rounded bg-red-600 px-2 py-1 text-xs text-white hover:bg-red-500"
        >
          Remove tokens
        </button>
      </div>
    </div>
  );
}

// Renders a live or retained AOE template.
function AoeShape({
  mode,
  aoe,
  lineWidthPx,
  feetFromPixels,
  viewScale,
}: {
  mode: "cone" | "line" | "cube" | "circle" | null;
  aoe: { originX: number; originY: number; x: number; y: number };
  lineWidthPx: number;
  feetFromPixels: (pixels: number) => number;
  viewScale: number;
}) {
  if (!mode) return null;

  const dx = aoe.x - aoe.originX;
  const dy = aoe.y - aoe.originY;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return null;

  const stroke = "#c084fc";
  const fill = "rgba(192,132,252,0.28)";

  function label(x: number, y: number, text: string) {
    const w = 16 + text.length * 8;
    return (
      <Group x={x} y={y} scaleX={1 / viewScale} scaleY={1 / viewScale}>
        <Rect
          x={8}
          y={-12}
          width={w}
          height={24}
          cornerRadius={4}
          fill="#000000"
          stroke={stroke}
          strokeWidth={1.5}
        />
        <Text
          x={8}
          y={-12}
          width={w}
          height={24}
          text={text}
          fontSize={14}
          fontStyle="bold"
          fill="#ffffff"
          align="center"
          verticalAlign="middle"
        />
      </Group>
    );
  }

  if (mode === "circle") {
    return (
      <>
        <Circle
          x={aoe.originX}
          y={aoe.originY}
          radius={dist}
          fill={fill}
          stroke={stroke}
          strokeWidth={2 / viewScale}
        />
        {label(aoe.x, aoe.y, `${feetFromPixels(dist)} ft`)}
      </>
    );
  }

  if (mode === "cube") {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    const x0 = dx >= 0 ? aoe.originX : aoe.originX - side;
    const y0 = dy >= 0 ? aoe.originY : aoe.originY - side;
    return (
      <>
        <Rect
          x={x0}
          y={y0}
          width={side}
          height={side}
          fill={fill}
          stroke={stroke}
          strokeWidth={2 / viewScale}
        />
        {label(aoe.x, aoe.y, `${feetFromPixels(side)} ft`)}
      </>
    );
  }

  const dirX = dx / dist;
  const dirY = dy / dist;

  if (mode === "line") {
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    return (
      <>
        <Group x={aoe.originX} y={aoe.originY} rotation={angle}>
          <Rect
            x={0}
            y={-lineWidthPx / 2}
            width={dist}
            height={lineWidthPx}
            fill={fill}
            stroke={stroke}
            strokeWidth={2 / viewScale}
          />
        </Group>
        {label(aoe.x, aoe.y, `${feetFromPixels(dist)} ft`)}
      </>
    );
  }

  // Cone — D&D 5e RAW: a cone's width at a point along its length equals
  // that point's distance from the origin (a fixed ~53° apex angle).
  const perpX = -dirY;
  const perpY = dirX;
  const halfWidth = dist / 2;
  const p2x = aoe.originX + dirX * dist + perpX * halfWidth;
  const p2y = aoe.originY + dirY * dist + perpY * halfWidth;
  const p3x = aoe.originX + dirX * dist - perpX * halfWidth;
  const p3y = aoe.originY + dirY * dist - perpY * halfWidth;
  return (
    <>
      <Line
        points={[aoe.originX, aoe.originY, p2x, p2y, p3x, p3y]}
        closed
        fill={fill}
        stroke={stroke}
        strokeWidth={2 / viewScale}
      />
      {label(aoe.x, aoe.y, `${feetFromPixels(dist)} ft`)}
    </>
  );
}

// Drag-to-move for a floating HTML panel (TokenInspector / TokenAuraPanel) — they're
// absolute-positioned near the token toolbar and can end up covering the thing you just
// clicked. Pointer capture means the header keeps receiving move/up events even once the
// cursor leaves it, so no document-level listener/cleanup is needed. Resets to (0, 0)
// (the panel's default corner) whenever `resetKey` changes — i.e. a new token selected.
function usePanelDrag(resetKey: string) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; startOffset: { x: number; y: number } } | null>(
    null,
  );

  useEffect(() => setOffset({ x: 0, y: 0 }), [resetKey]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      dragRef.current = { startX: e.clientX, startY: e.clientY, startOffset: offset };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [offset],
  );
  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const { startX, startY, startOffset } = dragRef.current;
    setOffset({ x: startOffset.x + (e.clientX - startX), y: startOffset.y + (e.clientY - startY) });
  }, []);
  const onPointerUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  return {
    style: { transform: `translate(${offset.x}px, ${offset.y}px)` },
    dragHandleProps: { onPointerDown, onPointerMove, onPointerUp },
  };
}

function TokenInspector({
  room,
  token,
  onClose,
  onOpenSheet,
}: {
  room: RoomStore;
  token: RoomStore["tokens"][number];
  onClose: () => void;
  onOpenSheet: () => void;
}) {
  const toast = useToast();
  const { style: dragStyle, dragHandleProps } = usePanelDrag(token.id);
  const [label, setLabel] = useState(token.label);
  const [visionFt, setVisionFt] = useState(token.vision_radius_ft ?? "");
  const [counters, setCounters] = useState<TokenCounter[]>([]);
  const [lootResult, setLootResult] = useState<LootResult | null>(null);
  const [rollingLoot, setRollingLoot] = useState(false);
  const auras = room.tokenAuras.filter((a) => a.token_id === token.id);

  // Only meaningful for a token spawned from the encounter builder (monster_cr set at spawn
  // time, see supabase/migrations/0022_token_monster_ref.sql) — a manually-dropped asset/prop
  // token has no CR to roll treasure against.
  async function handleLoot() {
    if (!token.monster_cr) return;
    setRollingLoot(true);
    try {
      setLootResult(await rollLoot(token.monster_cr, "individual"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't roll loot");
    } finally {
      setRollingLoot(false);
    }
  }

  async function update(patch: TokenUpdate) {
    const { error } = await room.supabase
      .from("tokens")
      .update(patch)
      .eq("id", token.id);
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  // DM-only generic counters (legendary resistances, lair actions, recharge, ...) — same idea
  // as 5etools' DM Screen "custom counter" widget. Players track their own resources (spell
  // slots included) on their own character sheet, so this never needs owner-editable access.
  useEffect(() => {
    room.supabase
      .from("token_counters")
      .select("*")
      .eq("token_id", token.id)
      .order("sort_order", { ascending: true })
      .then(({ data }) => setCounters((data as TokenCounter[]) ?? []));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token.id]);

  type CounterPatch = Partial<Pick<TokenCounter, "name" | "current" | "max">>;

  function setCounterLocal(id: string, patch: CounterPatch) {
    setCounters((cs) => cs.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }

  async function commitCounter(id: string, patch: CounterPatch) {
    setCounterLocal(id, patch);
    const { error } = await room.supabase.from("token_counters").update(patch).eq("id", id);
    if (error) toast.error(error.message);
  }

  async function addCounter() {
    const { data, error } = await room.supabase
      .from("token_counters")
      .insert({
        token_id: token.id,
        room_id: token.room_id,
        name: "Counter",
        sort_order: counters.length,
      })
      .select()
      .single();
    if (error || !data) return toast.error(error?.message ?? "Couldn't add counter");
    setCounters((cs) => [...cs, data as TokenCounter]);
  }

  // "aku butuh jenis counter yang sama tapi beda [nilai], tambahin duplikat aja" — clone
  // name/current/max into a new row rather than retyping from scratch.
  async function duplicateCounter(c: TokenCounter) {
    const { data, error } = await room.supabase
      .from("token_counters")
      .insert({
        token_id: token.id,
        room_id: token.room_id,
        name: c.name,
        current: c.current,
        max: c.max,
        sort_order: counters.length,
      })
      .select()
      .single();
    if (error || !data) return toast.error(error?.message ?? "Couldn't duplicate counter");
    setCounters((cs) => [...cs, data as TokenCounter]);
  }

  async function removeCounter(id: string) {
    setCounters((cs) => cs.filter((c) => c.id !== id));
    const { error } = await room.supabase.from("token_counters").delete().eq("id", id);
    if (error) toast.error(error.message);
  }

  // Persistent circle AoE attached to this token — see supabase/migrations/0025_token_auras.sql.
  // room.tokenAuras is already live scene-scoped state, so no separate fetch here (unlike
  // counters, which aren't part of the central store).
  async function addAura() {
    const { error } = await room.supabase.from("token_auras").insert({
      token_id: token.id,
      scene_id: token.scene_id,
      room_id: token.room_id,
      radius_ft: 10,
      color: "#c084fc",
    });
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  async function updateAura(id: string, patch: { radius_ft?: number; color?: string }) {
    const { error } = await room.supabase.from("token_auras").update(patch).eq("id", id);
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  async function removeAura(id: string) {
    const { error } = await room.supabase.from("token_auras").delete().eq("id", id);
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  const players = room.members.filter((m) => m.role === "player");
  const inCombat = room.activeScene?.mode === "combat";
  const existingCombatant = room.combatants.find(
    (c) => c.token_id === token.id,
  );

  async function addToCombat() {
    const { error } = await room.supabase.from("combatants").insert({
      scene_id: token.scene_id,
      room_id: token.room_id,
      name: token.label,
      is_player: !!token.owner_user_id,
      user_id: token.owner_user_id,
      token_id: token.id,
      is_hidden: token.is_hidden,
      sort_order: room.combatants.length,
      // token.hp doubles as max_hp — nothing has depleted it yet, same as
      // seed_scene_combatants (supabase/migrations/0015_token_battle_stats.sql).
      hp: token.hp,
      max_hp: token.hp,
      ac: token.ac,
    });
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  return (
    <div
      style={dragStyle}
      className="absolute right-2 top-2 w-60 rounded-lg border border-neutral-700 bg-neutral-900 p-3 text-sm shadow-xl"
    >
      <div
        {...dragHandleProps}
        className="mb-2 flex cursor-move touch-none items-center justify-between"
      >
        <span className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
          Token
        </span>
        <button className="text-neutral-500 hover:text-neutral-200" onClick={onClose}>
          ✕
        </button>
      </div>

      <button type="button" onClick={onOpenSheet} className="mb-2 min-h-10 w-full rounded-lg border border-amber-800 bg-amber-950/40 px-2 py-1 text-xs font-semibold text-amber-200 hover:bg-amber-900/40">View charsheet</button>

      <label className="mb-1 block text-xs text-neutral-500">Label</label>
      <input
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        onBlur={() => label !== token.label && update({ label })}
        className="mb-2 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1"
      />

      <label className="mb-1 block text-xs text-neutral-500">Owner</label>
      <select
        value={token.owner_user_id ?? ""}
        onChange={(e) => update({ owner_user_id: e.target.value || null })}
        className="mb-2 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1"
      >
        <option value="">Unassigned</option>
        {players.map((p) => (
          <option key={p.user_id} value={p.user_id}>
            {p.display_name}
          </option>
        ))}
      </select>

      {/* Only meaningful once the token has an owner — vision only reveals
          fog for owned (player) tokens, so an unowned monster's radius (if
          it even had one) can't leak the map to players. */}
      {token.owner_user_id && (
        <label className="mb-2 flex items-center justify-between gap-2 text-xs text-neutral-500">
          Vision (ft)
          <input
            type="number"
            min={0}
            step={5}
            value={visionFt}
            onChange={(e) => setVisionFt(e.target.value)}
            onBlur={() => {
              const n = visionFt === "" ? null : Number(visionFt);
              if (n !== (token.vision_radius_ft ?? null)) {
                update({ vision_radius_ft: n });
              }
            }}
            placeholder="none"
            className="w-16 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-right text-neutral-200"
          />
        </label>
      )}

      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs text-neutral-500">Size</span>
        <select
          value={token.size}
          onChange={(e) => update({ size: Number(e.target.value) })}
          className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs"
        >
          {DND_SIZES.map((s) => (
            <option key={s.label} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>

      <TokenBattleStats room={room} token={token} combatant={existingCombatant ?? null} />

      <label className="mb-2 flex items-center gap-2 text-xs text-neutral-300">
        <input
          type="checkbox"
          checked={token.is_hidden}
          onChange={(e) => update({ is_hidden: e.target.checked })}
        />
        Hidden from players
      </label>

      <div className="mb-2">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs text-neutral-500">Counters</span>
          <button
            type="button"
            onClick={addCounter}
            className="text-xs text-amber-300 hover:text-amber-200"
          >
            + Add
          </button>
        </div>
        {counters.map((c) => (
          <div key={c.id} className="mb-1 flex items-center gap-1">
            <input
              value={c.name}
              onChange={(e) => setCounterLocal(c.id, { name: e.target.value })}
              onBlur={(e) => commitCounter(c.id, { name: e.target.value })}
              className="w-16 flex-1 truncate rounded border border-neutral-700 bg-neutral-950 px-1 py-0.5 text-xs text-neutral-200"
            />
            <button
              type="button"
              onClick={() => commitCounter(c.id, { current: Math.max(0, c.current - 1) })}
              className="rounded border border-neutral-700 px-1 text-xs text-neutral-300 hover:bg-neutral-800"
            >
              −
            </button>
            <input
              type="number"
              value={c.current}
              onChange={(e) => setCounterLocal(c.id, { current: Number(e.target.value) })}
              onBlur={(e) => commitCounter(c.id, { current: Number(e.target.value) })}
              className="w-8 rounded border border-neutral-700 bg-neutral-950 px-0.5 py-0.5 text-center text-xs text-neutral-200"
            />
            <span className="text-xs text-neutral-500">/</span>
            <input
              type="number"
              value={c.max}
              onChange={(e) => setCounterLocal(c.id, { max: Number(e.target.value) })}
              onBlur={(e) => commitCounter(c.id, { max: Number(e.target.value) })}
              className="w-8 rounded border border-neutral-700 bg-neutral-950 px-0.5 py-0.5 text-center text-xs text-neutral-200"
            />
            <button
              type="button"
              onClick={() =>
                commitCounter(c.id, {
                  current: c.max > 0 ? Math.min(c.max, c.current + 1) : c.current + 1,
                })
              }
              className="rounded border border-neutral-700 px-1 text-xs text-neutral-300 hover:bg-neutral-800"
            >
              +
            </button>
            <button
              type="button"
              onClick={() => duplicateCounter(c)}
              title="Duplicate"
              className="text-neutral-500 hover:text-neutral-200"
            >
              ⧉
            </button>
            <button
              type="button"
              onClick={() => removeCounter(c.id)}
              title="Remove"
              className="text-neutral-500 hover:text-red-400"
            >
              ✕
            </button>
          </div>
        ))}
      </div>

      <div className="mb-2">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs text-neutral-500">Aura</span>
          <button
            type="button"
            onClick={addAura}
            className="text-xs text-amber-300 hover:text-amber-200"
          >
            + Add
          </button>
        </div>
        {auras.map((a) => (
          <div key={a.id} className="mb-1 flex items-center gap-1">
            <input
              type="color"
              value={a.color}
              onChange={(e) => updateAura(a.id, { color: e.target.value })}
              className="h-6 w-6 shrink-0 rounded border border-neutral-700 bg-neutral-950"
              aria-label="Aura color"
            />
            <input
              type="number"
              min={0}
              step={5}
              value={a.radius_ft}
              onChange={(e) => updateAura(a.id, { radius_ft: Number(e.target.value) })}
              className="w-14 rounded border border-neutral-700 bg-neutral-950 px-1 py-0.5 text-xs text-neutral-200"
            />
            <span className="text-xs text-neutral-500">ft</span>
            <button
              type="button"
              onClick={() => removeAura(a.id)}
              title="Remove"
              className="ml-auto text-neutral-500 hover:text-red-400"
            >
              ✕
            </button>
          </div>
        ))}
      </div>

      {inCombat &&
        (existingCombatant ? (
          <p className="mb-2 text-center text-xs text-neutral-500">
            Already in combat
          </p>
        ) : (
          <button
            onClick={addToCombat}
            className="mb-2 w-full rounded bg-emerald-600 px-2 py-1 text-xs text-white hover:bg-emerald-500"
          >
            Add to combat
          </button>
        ))}

      {token.monster_cr && (
        <div className="mb-2">
          <button
            type="button"
            onClick={handleLoot}
            disabled={rollingLoot}
            className="w-full rounded border border-amber-700 px-2 py-1 text-xs text-amber-300 hover:bg-amber-900/30 disabled:opacity-50"
          >
            🎲 {rollingLoot ? "Rolling…" : "Loot"}
          </button>
          {lootResult && (
            <div className="mt-1 space-y-0.5 rounded border border-neutral-800 bg-neutral-950 p-2 text-xs text-neutral-300">
              {Object.keys(lootResult.coins).length === 0 &&
              lootResult.gems.length === 0 &&
              lootResult.artObjects.length === 0 &&
              lootResult.magicItems.length === 0 ? (
                <p className="text-neutral-500">Nothing.</p>
              ) : (
                <>
                  {Object.keys(lootResult.coins).length > 0 && (
                    <p>
                      {Object.entries(lootResult.coins)
                        .map(([denom, amount]) => `${amount} ${denom}`)
                        .join(", ")}
                    </p>
                  )}
                  {[...lootResult.gems, ...lootResult.artObjects, ...lootResult.magicItems].map(
                    (line, i) => (
                      <p key={i}>{stripTags(line)}</p>
                    ),
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      <button
        onClick={async () => {
          await room.supabase.from("tokens").delete().eq("id", token.id);
          room.reloadScene();
          onClose();
        }}
        className="w-full rounded bg-red-600 px-2 py-1 text-xs text-white hover:bg-red-500"
      >
        Remove token
      </button>
    </div>
  );
}

// Player-owned token controls. Mobile-first: on narrow screens this is a bottom sheet with
// large tap targets; at sm+ it becomes a compact floating panel. Combat mutations go through
// SECURITY DEFINER RPCs from migration 0028 so a player never gets broad UPDATE access to the
// combatants table.
function PlayerTokenPanel({
  room,
  token,
  onClose,
  onOpenSheet,
}: {
  room: RoomStore;
  token: RoomStore["tokens"][number];
  onClose: () => void;
  onOpenSheet: () => void;
}) {
  const toast = useToast();
  const auras = room.tokenAuras.filter((a) => a.token_id === token.id);
  const combatant = room.combatants.find((c) => c.token_id === token.id) ?? null;
  const [hpDelta, setHpDelta] = useState("");

  async function adjustHp(delta: number) {
    if (delta === 0) return;
    const { error } = await room.supabase.rpc("adjust_token_hp", {
      p_token: token.id,
      p_delta: delta,
    });
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  async function commitHpDelta() {
    const raw = hpDelta.trim();
    if (!raw) return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed === 0) {
      toast.error("Enter a number like -7 or 5");
      return;
    }
    setHpDelta("");
    await adjustHp(Math.trunc(parsed));
  }

  async function addAura() {
    const { error } = await room.supabase.from("token_auras").insert({
      token_id: token.id,
      scene_id: token.scene_id,
      room_id: token.room_id,
      radius_ft: 10,
      color: "#38bdf8",
    });
    if (error) toast.error(error.message);
    else room.reloadScene();
  }

  async function updateAura(id: string, patch: { radius_ft?: number; color?: string }) {
    const { error } = await room.supabase.from("token_auras").update(patch).eq("id", id);
    if (error) toast.error(error.message);
  }

  async function removeAura(id: string) {
    const { error } = await room.supabase.from("token_auras").delete().eq("id", id);
    if (error) toast.error(error.message);
  }

  const hp = combatant?.hp ?? token.hp;
  const maxHp = combatant?.max_hp ?? token.hp;
  const tempHp = combatant?.temp_hp ?? 0;
  const hpPct =
    hp != null && maxHp != null && maxHp > 0
      ? Math.max(0, Math.min(100, (hp / maxHp) * 100))
      : 0;

  return (
    <div className="absolute inset-x-2 bottom-2 z-30 max-h-[72%] overflow-y-auto rounded-xl border border-neutral-700 bg-neutral-900/95 p-3 text-sm shadow-xl backdrop-blur sm:inset-x-auto sm:bottom-auto sm:right-2 sm:top-2 sm:w-72 sm:max-h-[calc(100%-1rem)]">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-semibold text-neutral-100">{token.label}</div>
          <div className="text-xs text-neutral-500">Your token</div>
        </div>
        <button
          type="button"
          aria-label="Close token controls"
          onClick={onClose}
          className="grid min-h-11 min-w-11 place-items-center rounded-lg text-lg text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100"
        >
          ✕
        </button>
      </div>

      <button type="button" onClick={onOpenSheet} className="mb-2 min-h-10 w-full rounded-lg border border-amber-800 bg-amber-950/40 px-2 py-1 text-xs font-semibold text-amber-200 hover:bg-amber-900/40">View charsheet</button>

      <TokenBattleStats room={room} token={token} combatant={combatant} />

      <section className="mb-4 rounded-lg border border-neutral-800 bg-neutral-950/70 p-3">
          <div className="mb-2 flex items-end justify-between gap-2">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
                Hit points
              </div>
              <div className="text-xl font-bold text-neutral-100">
                {hp ?? "?"}
                {maxHp != null && <span className="text-sm font-normal text-neutral-500"> / {maxHp}</span>}
                {tempHp > 0 && <span className="ml-2 text-sm text-sky-300">+{tempHp} THP</span>}
              </div>
            </div>
          </div>

          {maxHp != null && hp != null && (
            <div className="mb-3 h-2 overflow-hidden rounded-full bg-neutral-800">
              <div
                className="h-full rounded-full bg-emerald-500 transition-[width]"
                style={{ width: `${hpPct}%` }}
              />
            </div>
          )}

          <div className="grid grid-cols-4 gap-2">
            {[-5, -1, 1, 5].map((delta) => (
              <button
                key={delta}
                type="button"
                onClick={() => adjustHp(delta)}
                className={`min-h-11 rounded-lg border px-2 text-sm font-semibold active:scale-[0.98] ${
                  delta < 0
                    ? "border-red-900/70 bg-red-950/40 text-red-300"
                    : "border-emerald-900/70 bg-emerald-950/40 text-emerald-300"
                }`}
              >
                {delta > 0 ? `+${delta}` : delta}
              </button>
            ))}
          </div>

          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void commitHpDelta();
            }}
          >
            <input
              type="text"
              inputMode="numeric"
              value={hpDelta}
              onChange={(e) => setHpDelta(e.target.value)}
              placeholder="-7 damage / 5 heal"
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-neutral-700 bg-neutral-900 px-3 text-base text-neutral-100 placeholder:text-neutral-600"
            />
            <button
              type="submit"
              className="min-h-11 rounded-lg bg-amber-500 px-4 font-semibold text-neutral-950"
            >
              Apply
            </button>
          </form>
          <p className="mt-1 text-[11px] text-neutral-600">
            Damage uses temporary HP first. Healing stops at max HP.
          </p>
        </section>


      <section>
        <div className="mb-2 flex items-center justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
            Aura
          </div>
          <button
            type="button"
            onClick={addAura}
            className="min-h-11 rounded-lg border border-neutral-700 px-3 text-xs font-medium text-amber-300"
          >
            + Add aura
          </button>
        </div>

        {auras.length === 0 && (
          <p className="text-xs text-neutral-600">No aura attached.</p>
        )}

        <div className="space-y-2">
          {auras.map((a) => (
            <div key={a.id} className="flex items-center gap-2 rounded-lg border border-neutral-800 bg-neutral-950 p-2">
              <input
                type="color"
                value={a.color}
                onChange={(e) => updateAura(a.id, { color: e.target.value })}
                className="h-11 w-11 shrink-0 rounded border border-neutral-700 bg-neutral-950"
                aria-label="Aura color"
              />
              <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-neutral-500">
                Radius
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={5}
                  value={a.radius_ft}
                  onChange={(e) => updateAura(a.id, { radius_ft: Number(e.target.value) })}
                  className="min-h-11 min-w-0 w-full rounded border border-neutral-700 bg-neutral-900 px-2 text-base text-neutral-200"
                />
                ft
              </label>
              <button
                type="button"
                onClick={() => removeAura(a.id)}
                aria-label="Remove aura"
                className="grid min-h-11 min-w-11 place-items-center rounded-lg text-neutral-500 hover:bg-neutral-800 hover:text-red-400"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

