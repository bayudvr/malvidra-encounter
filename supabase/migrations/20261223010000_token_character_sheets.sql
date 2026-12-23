-- Private character-sheet links. Keep out of the room-wide tokens feed and public casts.
create table if not exists public.token_character_sheets (
  token_id uuid primary key references public.tokens(id) on delete cascade,
  url text not null check (char_length(url) between 9 and 2048 and url ~ '^https://[^[:space:]]+$')
);

alter table public.token_character_sheets enable row level security;
revoke all on public.token_character_sheets from anon;
grant select, insert, update, delete on public.token_character_sheets to authenticated;

-- Authorize from the actual token's room, not a caller-supplied room ID.
-- A member must still be a player in that room and own the token.
drop policy if exists token_character_sheets_owner_or_dm on public.token_character_sheets;
create policy token_character_sheets_owner_or_dm
  on public.token_character_sheets for all to authenticated
  using (
    exists (
      select 1 from public.tokens t
      where t.id = token_character_sheets.token_id
        and (public.is_room_dm(t.room_id)
          or (t.owner_user_id = auth.uid() and exists (
            select 1 from public.room_members m
            where m.room_id = t.room_id and m.user_id = auth.uid() and m.role = 'player'
          )))
    )
  )
  with check (
    exists (
      select 1 from public.tokens t
      where t.id = token_character_sheets.token_id
        and (public.is_room_dm(t.room_id)
          or (t.owner_user_id = auth.uid() and exists (
            select 1 from public.room_members m
            where m.room_id = t.room_id and m.user_id = auth.uid() and m.role = 'player'
          )))
    )
  );
