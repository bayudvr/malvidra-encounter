"use client";

import { useRef, useState } from "react";
import { useToast } from "@/components/toast";
import type { RoomStore } from "@/lib/room/useRoomState";
import type { Token } from "@/lib/room/types";

function safeSheetUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href.length > 2048) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** The link lives in a private, RLS-gated table, not the room's shared token payload. */
export function TokenCharacterSheet({ room, token }: { room: RoomStore; token: Token }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const toast = useToast();
  const [opened, setOpened] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function load() {
    setLoading(true);
    setFailed(false);
    setUrl(null);
    setDraft("");
    setEditing(false);
    const { data, error } = await room.supabase.from("token_character_sheets")
      .select("url").eq("token_id", token.id).maybeSingle();
    if (error) {
      setFailed(true);
      toast.error(error.message);
    } else {
      const next = data?.url ? safeSheetUrl(data.url) : null;
      setUrl(next);
      setDraft(next ?? "");
      setEditing(!next);
    }
    setLoading(false);
  }

  async function open() {
    if (!dialog.current?.open) dialog.current?.showModal();
    setOpened(true);
    await load();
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
      ? await room.supabase.from("token_character_sheets").upsert({ token_id: token.id, url: next })
      : await room.supabase.from("token_character_sheets").delete().eq("token_id", token.id);
    setBusy(false);
    if (error) return toast.error(error.message);
    setUrl(next);
    setDraft(next ?? "");
    setEditing(!next);
  }

  if (room.role !== "dm" && (room.role !== "player" || token.owner_user_id !== room.userId)) return null;

  return (
    <>
      <button type="button" onClick={() => void open()} className="mb-2 min-h-10 w-full rounded-lg border border-amber-800 bg-amber-950/40 px-2 py-1 text-xs font-semibold text-amber-200 hover:bg-amber-900/40">
        View charsheet
      </button>
      <dialog ref={dialog} className="m-auto h-[92dvh] w-[min(96vw,70rem)] max-w-none rounded-xl border border-neutral-700 bg-neutral-950 p-0 text-neutral-100 backdrop:bg-black/70" aria-label={`${token.label} character sheet`}
        role="dialog" onKeyDown={(e) => e.stopPropagation()} onKeyUp={(e) => e.stopPropagation()}
        onClose={() => { setOpened(false); setUrl(null); setDraft(""); setEditing(false); }}>
        <div className="flex h-full min-h-0 flex-col gap-2 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 flex-1 truncate font-semibold">{token.label} · Character sheet</h2>
            {url && <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="rounded border border-neutral-700 px-3 py-2 text-sm text-amber-300">Open externally ↗</a>}
            <button type="button" onClick={() => dialog.current?.close()} className="grid min-h-11 min-w-11 place-items-center rounded bg-neutral-800" aria-label="Close character sheet">✕</button>
          </div>
          {loading ? <p className="text-sm text-neutral-400">Loading…</p> : failed ? (
            <button type="button" onClick={() => void load()} className="rounded border border-neutral-700 p-2 text-sm">Unable to load link. Retry</button>
          ) : (
            <>
              {editing ? (
                <form onSubmit={(e) => { e.preventDefault(); void save(draft); }} className="space-y-2 rounded-lg border border-neutral-700 p-3">
                  <label className="block text-xs text-neutral-400">Character sheet HTTPS link
                    <input type="url" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="https://…" maxLength={2048} className="mt-1 min-h-11 w-full rounded border border-neutral-700 bg-neutral-900 px-2 text-base" />
                  </label>
                  <p className="text-xs text-neutral-400">Visible to the DM and this token's owner only. The sheet provider's sharing settings still apply.</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="submit" disabled={busy} className="rounded bg-amber-500 px-3 py-2 font-semibold text-neutral-950 disabled:opacity-50">Save link</button>
                    {url && <button type="button" disabled={busy} onClick={() => void save("")} className="rounded border border-red-800 px-3 py-2 text-red-300">Remove link</button>}
                    {url && <button type="button" disabled={busy} onClick={() => { setDraft(url); setEditing(false); }} className="rounded border border-neutral-700 px-3 py-2">Cancel</button>}
                  </div>
                </form>
              ) : <button type="button" className="self-start rounded border border-neutral-700 px-3 py-2 text-sm" onClick={() => setEditing(true)}>Edit link</button>}
              {opened && url && !editing && (
                <>
                  <p className="text-xs text-neutral-400">If the sheet provider blocks embedding or needs sign-in, use Open externally.</p>
                  <iframe title={`${token.label} character sheet`} src={url} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" className="min-h-0 w-full flex-1 rounded-lg border border-neutral-700 bg-white" />
                </>
              )}
            </>
          )}
        </div>
      </dialog>
    </>
  );
}
