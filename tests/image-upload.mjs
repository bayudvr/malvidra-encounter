import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { PGlite } from "@electric-sql/pglite";

const roomId = "11111111-1111-4111-8111-111111111111";
const url = `http://localhost:3000/api/rooms/${roomId}/images`;
const png = Buffer.from("89504e470d0a1a0a00000000", "hex");

function loadModule(path, imports, globals = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: (id) => {
      assert.ok(id in imports, `Unexpected import: ${id}`);
      return imports[id];
    },
    Buffer, File, FormData, Request, Response, URL, AbortSignal, Uint8Array,
    ...globals,
  }, { filename: path });
  return exports;
}

const validation = loadModule("../src/lib/image-upload.ts", {});
const webPaths = loadModule("../src/lib/encounter-activity.ts", {}, { process: { env: {} } });
const activityPaths = loadModule("../src/lib/encounter-activity.ts", {}, { process: { env: { NEXT_PUBLIC_ENCOUNTER_BASE_PATH: "/encounter" } } });
test("upload paths preserve ordinary routes and prefix Activity routes", () => {
  assert.equal(webPaths.encounterPath(`/api/rooms/${roomId}/images`), `/api/rooms/${roomId}/images`);
  assert.equal(activityPaths.encounterPath(`/api/rooms/${roomId}/images`), `/encounter/api/rooms/${roomId}/images`);
});

test("file drops accept only one supported image at a time", () => {
  const good = new File([png], "map.png", { type: "image/png" });
  assert.equal(validation.droppedImageError([good]), null);
  assert.match(validation.droppedImageError([]), /one image at a time/i);
  assert.match(validation.droppedImageError([good, good]), /one image at a time/i);
  assert.match(validation.droppedImageError([
    new File([Buffer.from("<svg></svg>")], "token.svg", { type: "image/svg+xml" }),
  ]), /jpg.*png.*webp.*gif/i);
  assert.match(validation.droppedImageError([
    new File([Buffer.alloc(validation.MAX_IMAGE_BYTES + 1)], "big.png", { type: "image/png" }),
  ]), /4 MB/i);
});

test("shared image uploader exposes both drag-drop and file picker", () => {
  const { ImageUploadButton } = loadModule("../src/components/room/ImageUploadButton.tsx", {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@/components/ui": {
      Button: ({ children, disabled, type }) => React.createElement("button", { disabled, type }, children),
    },
    "@/components/toast": { useToast: () => ({ error() {} }) },
    "@/lib/image-upload": validation,
    "@/lib/encounter-activity": webPaths,
  });
  const render = (disabled = false) => renderToStaticMarkup(
    React.createElement(ImageUploadButton, { roomId, disabled, onUploaded() {} }),
  );
  const active = render();
  assert.match(active, /aria-label="Image upload drop zone"/);
  assert.match(active, /Drag &amp; drop image here/);
  assert.match(active, /Choose image/);
  assert.match(active, /type="file"/);
  assert.match(active, /image\/png/);
  assert.match(render(true), /disabled=""/);
});

const uiImports = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "@/components/ui": {
    Panel: ({ children }) => React.createElement("section", null, children),
    Button: ({ children, disabled, type }) => React.createElement("button", { disabled, type }, children),
    Input: (props) => React.createElement("input", props),
    Label: (props) => React.createElement("label", props),
  },
  "@/components/toast": { useToast: () => ({ error() {} }) },
  "@/components/ResilientImage": { ResilientImage: () => null },
  "@/components/room/ImageUploadButton": {
    ImageUploadButton: ({ roomId }) => {
      assert.ok(roomId, "Upload must have a loaded room ID");
      return React.createElement("button", { "data-upload-room": roomId }, "Choose image");
    },
  },
  "@/components/room/TokenFolderManager": {
    TokenFolderManager: () => null,
  },
  "@/lib/utils": {},
  "@/lib/encounter-activity": webPaths,
};

test("scene form waits for the room to load before rendering its upload control", () => {
  const { SceneList } = loadModule("../src/components/room/SceneList.tsx", uiImports);
  const room = { room: null, role: "dm", scenes: [] };
  const loading = renderToStaticMarkup(React.createElement(SceneList, { room }));
  assert.ok(!loading.includes("Choose image"));
  const ready = renderToStaticMarkup(React.createElement(SceneList, {
    room: { ...room, room: { id: roomId } },
  }));
  assert.ok(ready.includes(`data-upload-room="${roomId}"`));
  assert.ok(ready.includes("Add scene"));
});

test("new-token control stays disabled until its room is loaded", () => {
  const { AssetPanel } = loadModule("../src/components/room/AssetPanel.tsx", uiImports);
  const room = { room: null, assets: [], members: [] };
  const loading = renderToStaticMarkup(React.createElement(AssetPanel, { room }));
  assert.match(loading, /<button[^>]*disabled[^>]*>\+ New token<\/button>/);
  const ready = renderToStaticMarkup(React.createElement(AssetPanel, {
    room: { ...room, room: { id: roomId } },
  }));
  assert.ok(!ready.includes("disabled"));
});

test("folder controls handle loading, saved folders, and a pending database update", () => {
  const { TokenFolderManager } = loadModule("../src/components/room/TokenFolderManager.tsx", uiImports);
  const room = { room: null, assets: [], assetFolders: [], loading: true };
  const render = (state) => renderToStaticMarkup(React.createElement(TokenFolderManager, {
    room: state, selected: "all", onSelect() {},
  }));
  assert.match(render(room), /\sdisabled=""/);
  const ready = {
    ...room, room: { id: roomId }, loading: false,
    assetFolders: [{ id: "party", room_id: roomId, name: "Party" }],
    assets: [{ folder_id: "party" }, { folder_id: null }],
  };
  const html = render(ready);
  assert.ok(html.includes("All tokens (2)"));
  assert.ok(html.includes("Unfiled (1)"));
  assert.ok(html.includes("Party (1)"));
  assert.doesNotMatch(html, /\sdisabled=""/);
  const pending = render({ ...ready, assetFoldersError: "Database update pending" });
  assert.ok(pending.includes("Database update pending"));
  assert.match(pending, /\sdisabled=""/);
});

function setup({ role = "dm", user = { id: "dm-user" }, memberError = null,
  storageError = null, networkError = false } = {}) {
  const uploads = [];
  const supabase = {
    auth: { getUser: async () => ({ data: { user }, error: null }) },
    storage: {
      from(bucket) {
        assert.equal(bucket, "encounter-images");
        return {
          async upload(path, bytes, options) {
            uploads.push({ path, bytes, options });
            if (networkError) throw new Error("storage network failed");
            return { error: storageError };
          },
          getPublicUrl(path) {
            return { data: { publicUrl: `https://project.supabase.co/storage/v1/object/public/${bucket}/${path}` } };
          },
        };
      },
    },
    from(table) {
      assert.equal(table, "room_members");
      const filters = {};
      return {
        select(columns) { assert.equal(columns, "role"); return this; },
        eq(key, value) { filters[key] = value; return this; },
        async maybeSingle() {
          assert.deepEqual(filters, { room_id: roomId, user_id: user.id });
          return { data: role ? { role } : null, error: memberError };
        },
      };
    },
  };
  const { POST } = loadModule("../src/app/api/rooms/[roomId]/images/route.ts", {
    "@/lib/supabase/server": { createClient: async () => supabase },
    "@/lib/image-upload": validation,
    "@/lib/encounter-activity": webPaths,
    "node:crypto": { randomUUID },
  });
  return { uploads, send: (request = imageRequest()) => POST(request, { params: Promise.resolve({ roomId }) }) };
}

function imageRequest({ bytes = png, type = "image/png", headers } = {}) {
  const form = new FormData();
  form.set("image", new File([bytes], "test.png", { type }));
  return new Request(url, { method: "POST", body: form, headers });
}

for (const [name, options, status] of [
  ["requires login", { user: null }, 401],
  ["rejects players", { role: "player" }, 403],
  ["rejects spectators", { role: "spectator" }, 403],
  ["rejects users outside this room", { role: null }, 403],
  ["fails closed on membership lookup errors", { memberError: { message: "unavailable" } }, 503],
]) {
  test(name, async () => {
    const app = setup(options);
    assert.equal((await app.send()).status, status);
    assert.equal(app.uploads.length, 0);
  });
}

test("Storage policy lets a DM write new images only in their own room", async () => {
  const db = new PGlite();
  const dm = randomUUID();
  const player = randomUUID();
  const foreignRoom = randomUUID();
  const key = `${roomId}/${randomUUID()}.png`;
  const insert = (path) => db.query("insert into storage.objects values ($1, $2)", ["encounter-images", path]);
  try {
    await db.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as
        $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
      create function public.gen_random_bytes(integer) returns bytea language sql as
        $$ select decode(repeat('ab',$1),'hex') $$;
      create publication supabase_realtime;
      create schema storage;
      create table storage.buckets (
        id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]
      );
      create table storage.objects (bucket_id text references storage.buckets, name text, primary key (bucket_id, name));
      alter table storage.objects enable row level security;
      grant usage on schema storage to authenticated, anon;
      grant select, insert, update, delete on storage.objects to authenticated, anon;
    `);
    const migrations = new URL("../supabase/migrations/", import.meta.url);
    const initial = readFileSync(new URL("0001_init.sql", migrations), "utf8");
    await db.exec(initial.replace("create extension if not exists pgcrypto;", ""));
    const storage = readFileSync(new URL("20261223080621_room_image_storage.sql", migrations), "utf8");
    await db.exec(storage);
    await db.exec(storage);
    await db.query("insert into auth.users (id, email) values ($1, 'dm@test'), ($2, 'player@test')", [dm, player]);
    await db.query(
      "insert into public.rooms (id, name, dm_id, invite_code) values ($1, 'DM room', $2, 'ROOM1'), ($3, 'Other room', $4, 'ROOM2')",
      [roomId, dm, foreignRoom, player],
    );
    await db.query("insert into public.room_members (room_id, user_id, role) values ($1, $2, 'player')", [roomId, player]);
    assert.deepEqual((await db.query("select public, file_size_limit, allowed_mime_types from storage.buckets")).rows, [{
      public: true,
      file_size_limit: validation.MAX_IMAGE_BYTES,
      allowed_mime_types: ["image/jpeg", "image/png", "image/webp", "image/gif"],
    }]);

    await db.exec("set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [dm]);
    await insert(key);
    await assert.rejects(insert(`${foreignRoom}/${randomUUID()}.png`), /row-level security/);
    await assert.rejects(insert("invalid/path.svg"), /row-level security/);
    assert.deepEqual((await db.query("select name from storage.objects")).rows, []);
    await db.query("update storage.objects set name = 'updated'");

    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [player]);
    await assert.rejects(insert(`${roomId}/${randomUUID()}.png`), /row-level security/);
    await db.exec("reset role; set role anon");
    await assert.rejects(insert(`${roomId}/${randomUUID()}.png`), /row-level security/);
    await db.exec("reset role");
    assert.deepEqual((await db.query("select name from storage.objects")).rows, [{ name: key }]);
  } finally {
    await db.close();
  }
});

for (const [name, request, status] of [
  ["rejects cross-origin uploads", () => imageRequest({ headers: { origin: "https://other.example" } }), 403],
  ["rejects SVG", () => imageRequest({ type: "image/svg+xml" }), 400],
  ["rejects disguised non-images", () => imageRequest({ bytes: Buffer.from("<script>bad</script>") }), 400],
  ["rejects empty images", () => imageRequest({ bytes: Buffer.alloc(0) }), 400],
  ["rejects images larger than 4 MB", () => imageRequest({ bytes: Buffer.alloc(validation.MAX_IMAGE_BYTES + 1) }), 413],
  ["rejects missing file", () => new Request(url, { method: "POST", body: new FormData() }), 400],
  ["rejects malformed multipart requests", () => new Request(url, { method: "POST", body: "broken" }), 400],
]) {
  test(name, async () => {
    const app = setup();
    assert.equal((await app.send(request())).status, status);
    assert.equal(app.uploads.length, 0);
  });
}

test("DM upload stores validated bytes under a unique room path and returns the public URL", async () => {
  const app = setup();
  const response = await app.send();
  assert.equal(response.status, 200);
  assert.equal(app.uploads.length, 1);
  const { path, options, bytes } = app.uploads[0];
  assert.match(path, new RegExp(`^${roomId}/[a-f0-9-]{36}\\.png$`));
  assert.deepEqual(await response.json(), {
    url: `https://project.supabase.co/storage/v1/object/public/encounter-images/${path}`,
  });
  assert.equal(options.contentType, "image/png");
  assert.equal(options.upsert, false);
  assert.deepEqual(Buffer.from(bytes), png);
  assert.equal((await app.send()).status, 200);
  assert.notEqual(app.uploads[1].path, path);
});

for (const [name, options, status] of [
  ["handles rejected uploads", { storageError: { message: "bucket details" } }, 502],
  ["handles network failures", { networkError: true }, 502],
]) {
  test(name, async () => {
    const app = setup(options);
    const response = await app.send();
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(typeof body.error, "string");
    assert.doesNotMatch(body.error, /bucket details|storage network failed/);
  });
}
