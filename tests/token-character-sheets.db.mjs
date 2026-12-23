// Private sheet links must never follow the room-wide token visibility policy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const dm = randomUUID(), owner = randomUUID(), other = randomUUID(), stranger = randomUUID();
const room = randomUUID(), scene = randomUUID(), token = randomUUID(), secondToken = randomUUID();
const query = async (sql, params = []) => (await db.query(sql, params)).rows;
async function as(id) {
  await db.exec("reset role; set role authenticated");
  await query("select set_config('request.jwt.claim.sub',$1,false)", [id]);
}
try {
  await db.exec(`
    create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated,anon;
    create function public.gen_random_bytes(integer) returns bytea language sql as $$select decode(repeat('ab',$1),'hex')$$;
    create publication supabase_realtime;
  `);
  for (const filename of ["0001_init.sql", "0002_combat_tokens_realtime.sql", "20261223010000_token_character_sheets.sql"]) {
    await db.exec(readFileSync(new URL(`../supabase/migrations/${filename}`, import.meta.url), "utf8").replace("create extension if not exists pgcrypto;", ""));
  }
  await db.exec(`
    grant select,insert,update,delete on public.tokens,public.room_members,public.rooms to authenticated;
    insert into auth.users(id,email) values ('${dm}','dm'),('${owner}','owner'),('${other}','other'),('${stranger}','stranger');
    insert into public.rooms(id,name,dm_id,invite_code) values ('${room}','One','${dm}','ROOMONE');
    insert into public.room_members(room_id,user_id,role) values ('${room}','${dm}','dm'),('${room}','${owner}','player'),('${room}','${other}','player');
    insert into public.scenes(id,room_id,name) values ('${scene}','${room}','Scene');
    insert into public.tokens(id,room_id,scene_id,label,x,y,owner_user_id) values
      ('${token}','${room}','${scene}','Owner',0,0,'${owner}'),
      ('${secondToken}','${room}','${scene}','Other',1,1,'${other}');
  `);
  await as(owner);
  await query("insert into public.token_character_sheets(token_id,url) values($1,$2)", [token, "https://example.com/sheet"]);
  await assert.rejects(query("insert into public.token_character_sheets(token_id,url) values($1,$2)", [secondToken, "https://example.com/other"]));
  await assert.rejects(query("update public.token_character_sheets set url='javascript:alert(1)' where token_id=$1", [token]));
  assert.equal((await query("select url from public.token_character_sheets"))[0].url, "https://example.com/sheet");
  await as(other);
  assert.equal((await query("select * from public.token_character_sheets")).length, 0);
  assert.equal((await query("update public.token_character_sheets set url='https://example.com/no' where token_id=$1 returning token_id", [token])).length, 0);
  await as(stranger);
  assert.equal((await query("select * from public.token_character_sheets")).length, 0);
  await as(dm);
  await query("update public.token_character_sheets set url='https://example.com/new' where token_id=$1", [token]);
  await as(owner);
  assert.equal((await query("select url from public.token_character_sheets"))[0].url, "https://example.com/new");
  await as(dm);
  await query("delete from public.tokens where id=$1", [token]);
  assert.equal((await query("select * from public.token_character_sheets")).length, 0);
  console.log("Character sheet ownership, write authorization, validation, and cascade passed.");
} finally {
  await db.close();
}
