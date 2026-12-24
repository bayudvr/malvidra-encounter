"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useToast } from "@/components/toast";
import { isDiscordActivity } from "@/lib/activity-discord-client";
import { externalSheetProvider, providerPreviewDocument, safeSheetUrl } from "@/lib/character-sheet-url";
import type { RoomStore } from "@/lib/room/useRoomState";
import type { Token } from "@/lib/room/types";

type Bounds = { x: number; y: number; w: number; h: number };
const MARGIN = 8;
function fit(bounds: Bounds): Bounds {
  const maxW = Math.max(1, window.innerWidth - 2 * MARGIN);
  const maxH = Math.max(1, window.innerHeight - 2 * MARGIN);
  const w = Math.min(maxW, Math.max(Math.min(280, maxW), bounds.w));
  const h = Math.min(maxH, Math.max(Math.min(220, maxH), bounds.h));
  return {
    w, h,
    x: Math.min(Math.max(MARGIN, bounds.x), Math.max(MARGIN, window.innerWidth - w - MARGIN)),
    y: Math.min(Math.max(MARGIN, bounds.y), Math.max(MARGIN, window.innerHeight - h - MARGIN)),
  };
}

function initialBounds(): Bounds {
  const w = Math.min(700, Math.round(window.innerWidth * (window.innerWidth < 640 ? 0.88 : 0.55)));
  const h = Math.min(760, Math.round(window.innerHeight * 0.78));
  return fit({ x: window.innerWidth - w - 28, y: 64, w, h });
}

/** Non-modal, viewport-bound window. Link storage remains private and RLS-gated. */
export function TokenCharacterSheet({ room, token, onClose }: { room: RoomStore; token: Token; onClose: () => void }) {
  const toast = useToast();
  const [bounds, setBounds] = useState(initialBounds);
  const [minimized, setMinimized] = useState(false);
  const [moving, setMoving] = useState(false);
  const [preview, setPreview] = useState(true);
  const gesture = useRef<{ kind: "move" | "resize"; startX: number; startY: number; bounds: Bounds; pointerId: number } | null>(null);
  const shareLink = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const supabase = room.supabase;
  const tokenId = token.id;
  const provider = url ? externalSheetProvider(url) : null;
  const providerDocument = url && provider ? providerPreviewDocument(url) : null;
  const canPreview = !isDiscordActivity() && (!provider || Boolean(providerDocument));

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    setUrl(null);
    setDraft("");
    setEditing(false);
    const { data, error } = await supabase.from("token_character_sheets")
      .select("url").eq("token_id", tokenId).maybeSingle();
    if (error) {
      setFailed(true);
    } else {
      const next = data?.url ? safeSheetUrl(data.url) : null;
      setUrl(next);
      setDraft(next ?? "");
      setEditing(!next);
    }
    setLoading(false);
  }, [supabase, tokenId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const clamp = () => setBounds(previous => fit(previous));
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, []);

  function startGesture(event: ReactPointerEvent<HTMLElement>, kind: "move" | "resize") {
    if (event.button !== 0 || gesture.current) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { kind, startX: event.clientX, startY: event.clientY, bounds, pointerId: event.pointerId };
    setMoving(true);
  }

  function moveGesture(event: ReactPointerEvent<HTMLElement>) {
    const active = gesture.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    setBounds(fit(active.kind === "move"
      ? { ...active.bounds, x: active.bounds.x + dx, y: active.bounds.y + dy }
      : { ...active.bounds, w: Math.min(window.innerWidth - active.bounds.x - MARGIN, active.bounds.w + dx), h: Math.min(window.innerHeight - active.bounds.y - MARGIN, active.bounds.h + dy) }));
  }

  function endGesture(event: ReactPointerEvent<HTMLElement>) {
    if (gesture.current?.pointerId !== event.pointerId) return;
    gesture.current = null;
    setMoving(false);
  }

  async function save(value: string) {
    const trimmed = value.trim();
    const next = trimmed ? safeSheetUrl(trimmed) : null;
    if (trimmed && !next) {
      toast.error("Enter a valid HTTPS character sheet link.");
      return;
    }
    setBusy(true);
    const { error } = next
      ? await supabase.from("token_character_sheets").upsert({ token_id: tokenId, url: next })
      : await supabase.from("token_character_sheets").delete().eq("token_id", tokenId);
    setBusy(false);
    if (error) return toast.error(error.message);
    setUrl(next);
    setDraft(next ?? "");
    setEditing(!next);
    setPreview(true);
  }

  async function copySheetLink() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Character sheet link copied.");
    } catch {
      shareLink.current?.focus();
      shareLink.current?.select();
      toast.info("Copy the selected link and open it in your browser.");
    }
  }

  if (room.role !== "dm" && (room.role !== "player" || token.owner_user_id !== room.userId)) return null;

  return createPortal(
    <section className="fixed z-[100] flex flex-col overflow-hidden rounded-xl border border-amber-900/80 bg-neutral-950 text-neutral-100 shadow-2xl shadow-black/70"
      style={{ left: bounds.x, top: bounds.y, width: bounds.w, height: minimized ? undefined : bounds.h }}
      aria-label={`${token.label} character sheet`} role="dialog" aria-modal={false}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
      onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") onClose(); }}
      onKeyUp={event => event.stopPropagation()}>
      <div className="flex shrink-0 items-center gap-1 border-b border-neutral-700 bg-neutral-900 p-1.5">
        <button type="button" aria-label="Drag character sheet window" title="Drag to move; arrow keys also move"
          className="min-w-0 flex-1 touch-none select-none cursor-grab truncate px-2 py-2 text-left text-sm font-semibold active:cursor-grabbing"
          onPointerDown={event => startGesture(event, "move")} onPointerMove={moveGesture}
          onPointerUp={endGesture} onPointerCancel={endGesture} onLostPointerCapture={endGesture}
          onKeyDown={event => {
            const deltas: Record<string, [number, number]> = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
            const delta = deltas[event.key];
            if (delta) { event.preventDefault(); setBounds(previous => fit({ ...previous, x: previous.x + delta[0], y: previous.y + delta[1] })); }
          }}>
          ⠿ {token.label} · Character sheet
        </button>
        <button type="button" onClick={() => setMinimized(!minimized)} className="grid h-9 w-9 shrink-0 place-items-center rounded bg-neutral-800" aria-label={minimized ? "Restore character sheet" : "Minimize character sheet"}>{minimized ? "□" : "−"}</button>
        <button type="button" onClick={onClose} className="grid h-9 w-9 shrink-0 place-items-center rounded bg-neutral-800" aria-label="Close character sheet">✕</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-2" style={{ display: minimized ? "none" : undefined }}>
        {url && <div className="flex shrink-0 flex-wrap items-center gap-2">
          <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="rounded bg-amber-500 px-3 py-2 text-xs font-semibold text-neutral-950">{provider ? `Open in ${provider}` : "Open in browser"} ↗</a>
          {canPreview && <button type="button" className="rounded border border-neutral-700 px-3 py-2 text-xs" title="Open a separate browser window" onClick={() => window.open(url, "_blank", "popup,noopener,noreferrer,width=760,height=800,resizable=yes,scrollbars=yes")}>Pop-up ↗</button>}
          {!editing && <button type="button" className="rounded border border-neutral-700 px-3 py-2 text-xs" onClick={() => setEditing(true)}>Edit link</button>}
          {canPreview && !editing && <button type="button" className="rounded border border-neutral-700 px-3 py-2 text-xs" onClick={() => setPreview(!preview)}>{preview ? "Hide preview" : "Show preview"}</button>}
        </div>}
        {loading ? <p className="text-sm text-neutral-400">Loading…</p> : failed ? (
          <button type="button" onClick={() => void load()} className="rounded border border-neutral-700 p-2 text-sm">Unable to load link. Retry</button>
        ) : (
          <>
            {editing && (
              <form onSubmit={(event) => { event.preventDefault(); void save(draft); }} className="min-h-0 space-y-2 overflow-y-auto rounded-lg border border-neutral-700 p-3">
                <label className="block text-xs text-neutral-400">Character sheet HTTPS link
                  <input type="url" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="https://…" maxLength={2048} className="mt-1 min-h-11 w-full rounded border border-neutral-700 bg-neutral-900 px-2 text-base" />
                </label>
                <p className="text-xs text-neutral-400">The DM and token owner can see this link. The sheet provider controls access to the sheet.</p>
                <div className="flex flex-wrap gap-2">
                  <button type="submit" disabled={busy} className="rounded bg-amber-500 px-3 py-2 font-semibold text-neutral-950 disabled:opacity-50">Save link</button>
                  {url && <button type="button" disabled={busy} onClick={() => void save("")} className="rounded border border-red-800 px-3 py-2 text-red-300">Remove link</button>}
                  {url && <button type="button" disabled={busy} onClick={() => { setDraft(url); setEditing(false); }} className="rounded border border-neutral-700 px-3 py-2">Cancel</button>}
                </div>
              </form>
            )}
            {url && !editing && canPreview && preview && (
              <>
                <p className="shrink-0 text-xs text-neutral-400">If the preview is blank or asks you to sign in, open the sheet in your browser.</p>
                <iframe
                  title={`${token.label} character sheet`}
                  src={providerDocument ? undefined : url}
                  srcDoc={providerDocument ?? undefined}
                  sandbox={providerDocument ? "allow-scripts allow-forms allow-same-origin" : "allow-scripts allow-forms"}
                  referrerPolicy="no-referrer"
                  className="min-h-0 w-full flex-1 rounded-lg border border-neutral-700 bg-white"
                  style={{ pointerEvents: moving ? "none" : undefined }}
                />
              </>
            )}
            {url && !editing && (!canPreview || provider) && (
              <div className="shrink-0 space-y-2 rounded-lg border border-neutral-700 p-2">
                {!canPreview && (
                  <p className="text-xs text-neutral-300">Open the sheet in your browser to use your account and the provider’s sharing permissions.</p>
                )}
                <div className="flex flex-wrap gap-2">
                  <input ref={shareLink} aria-label="Saved character sheet link" readOnly
                    value={url} onFocus={(event) => event.currentTarget.select()}
                    className="min-h-10 min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 text-base" />
                  <button type="button" onClick={() => void copySheetLink()} className="min-h-10 rounded border border-neutral-700 px-3 py-2 text-xs">Copy link</button>
                </div>
              </div>
            )}
          </>
        )}
        <button type="button" aria-label="Resize character sheet window" title="Drag to resize"
          className="absolute bottom-0 right-0 h-5 w-5 cursor-nwse-resize touch-none select-none rounded-tl bg-neutral-800 text-xs text-neutral-400"
          onPointerDown={event => startGesture(event, "resize")} onPointerMove={moveGesture}
          onPointerUp={endGesture} onPointerCancel={endGesture} onLostPointerCapture={endGesture}>◢</button>
      </div>
    </section>,
    document.body,
  );
}
