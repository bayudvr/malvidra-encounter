import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import ts from "typescript";
const req=createRequire(import.meta.url);
function load(path, imports={}, globals={}) {
 const code=ts.transpileModule(readFileSync(new URL(path,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const mod={exports:{}};
 new Function("require","module","exports",...Object.keys(globals),code)(
   name=>name in imports?imports[name]:req(name),mod,mod.exports,...Object.values(globals),
 );
 return mod.exports;
}
const activity=load("../src/lib/encounter-activity.ts");
const media=load("../src/lib/activity-media.ts",{"@/lib/encounter-activity":activity});
test("media accepts only known HTTPS hosts and rejects credentials, ports, arbitrary hosts",()=>{
 assert.ok(activity.allowedImage("https://i.imgur.com/a.png"));
 for(const url of ["http://i.imgur.com/a.png","https://i.imgur.com.evil.test/a.png","https://i.imgur.com:444/a.png","https://x@i.imgur.com/a.png","https://127.0.0.1/","file:///etc/passwd"])assert.equal(activity.allowedImage(url),null);
});
test("reference paths are confined to fixed upstream JSON directory",()=>{
 assert.match(media.allowedReference(["bestiary","bestiary-xmm.json"]).href,/\/main\/data\/bestiary\/bestiary-xmm.json$/);
 for(const path of [["..","a.json"],["%2e%2e","a.json"],["http:","a.json"],["x.js"],["x/y.json"]])assert.equal(media.allowedReference(path),null);
});
test("proxy rejects executable content and disables sniffing",()=>{
 assert.equal(media.IMAGE_TYPES.has("image/svg+xml"),false);
 assert.equal(media.IMAGE_TYPES.has("text/html"),false);
 assert.equal(media.safeHeaders("image/png")["X-Content-Type-Options"],"nosniff");
 assert.match(media.safeHeaders("image/png")["Content-Security-Policy"],/sandbox/);
});

test("web and Cast retry known images on their own origin and Activity uses the proxy first", () => {
 const url = "https://i.imgur.com/a.png?x=1&y=2";
 const token = "0123456789abcdef0123456789abcdef";
 const query = "?" + new URLSearchParams({ url });
 assert.deepEqual(activity.imageSources(url), [url, "/api/activity-image" + query]);
 assert.deepEqual(activity.imageSources(url, activity.imageProxyPath(token)), [url, `/cast/${token}/image` + query]);
 assert.deepEqual(activity.imageSources("https://example.test/a.png"), ["https://example.test/a.png"]);
 assert.deepEqual(activity.imageSources("/local.png"), ["/local.png"]);

 const embedded = load("../src/lib/encounter-activity.ts", {}, {
   process: { env: { NEXT_PUBLIC_ENCOUNTER_BASE_PATH: "/encounter" } },
 });
 assert.deepEqual(embedded.imageSources(url), ["/encounter/api/activity-image" + query, url]);
});

test("only uploaded objects in the configured project's bucket get an app fallback", () => {
 const project = "https://project.supabase.co";
 const withStorage = load("../src/lib/encounter-activity.ts", {}, {
   process: { env: { NEXT_PUBLIC_SUPABASE_URL: project } },
 });
 const key = "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.png";
 const image = `${project}/storage/v1/object/public/encounter-images/${key}`;
 assert.ok(withStorage.allowedImage(image));
 assert.equal(withStorage.imageSources(image).length, 2);
 for (const url of [
   image.replace("project.supabase.co", "other.supabase.co"),
   image.replace("encounter-images", "other-bucket"),
   image.replace("/public/", "/authenticated/"),
   image.replace(".png", ".svg"),
   image.replace(key, "nested/" + key),
   project + "/rest/v1/assets",
 ]) assert.equal(withStorage.allowedImage(url), null);
 assert.ok(withStorage.allowedImage("https://i.imgur.com/OldToken.png"));
});

test("web image route requires a session and streams the allowed raster response", async () => {
 const url = "https://i.imgur.com/a.png";
 const image = Uint8Array.of(1, 2, 3);
 let user = null;
 let upstreamCalls = 0;
 const provider = load("../src/lib/activity-media.ts", { "@/lib/encounter-activity": activity }, {
   fetch: async (target, options) => {
     assert.equal(target.href, url);
     assert.equal(options.redirect, "error");
     upstreamCalls++;
     return new Response(image, { headers: { "Content-Type": "image/png" } });
   },
 });
 const route = load("../src/app/api/activity-image/route.ts", {
   "@/lib/activity-media": provider,
   "@/lib/encounter-activity": activity,
   "@/lib/supabase/server": { createClient: async () => ({
     auth: { getUser: async () => ({ data: { user } }) },
   }) },
 });
 const request = new Request("https://example.test/api/activity-image?" + new URLSearchParams({ url }));
 assert.equal((await route.GET(request)).status, 401);
 assert.equal(upstreamCalls, 0);
 user = { id: "user" };
 const response = await route.GET(request);
 assert.equal(response.status, 200);
 assert.equal(response.headers.get("content-type"), "image/png");
 assert.deepEqual(new Uint8Array(await response.arrayBuffer()), image);
 assert.equal(upstreamCalls, 1);
});

test("image proxy interrupts streamed bodies that exceed the byte limit", async () => {
 const provider = load("../src/lib/activity-media.ts", { "@/lib/encounter-activity": activity }, {
   fetch: async () => new Response(Uint8Array.of(1, 2, 3), { headers: { "Content-Type": "image/png" } }),
 });
 const { body } = await provider.fetchBoundedBody(new URL("https://i.imgur.com/a.png"), media.IMAGE_TYPES, 2);
 await assert.rejects(new Response(body).arrayBuffer(), /Response too large/);
});

test("Cast image route checks the stored URL and visible-token filter before proxying", async () => {
 const token = "0123456789abcdef0123456789abcdef";
 const url = "https://i.imgur.com/a.png";
 const request = new Request(`https://example.test/cast/${token}/image?` + new URLSearchParams({ url }));
 const checks = [];
 let matchingTable;
 let proxied = 0;
 const route = load("../src/app/cast/[token]/image/route.ts", {
   "@/lib/activity-media": { proxyImage: async () => { proxied++; return new Response(); } },
   "@/lib/encounter-activity": activity,
   "@supabase/supabase-js": { createClient: (_url, _key, options) => {
     assert.equal(options.global.headers["x-cast-token"], token);
     return { from(table) {
       const query = {
         select: () => query,
         eq(column, value) { checks.push([table, column, value]); return query; },
         limit: () => query,
         maybeSingle: async () => ({ data: matchingTable === table ? { id: "asset" } : null }),
       };
       return query;
     } };
   } },
 });
 const context = { params: Promise.resolve({ token }) };
 assert.equal((await route.GET(request, { params: Promise.resolve({ token: "invalid" }) })).status, 404);
 assert.equal((await route.GET(request, context)).status, 404);
 assert.equal(proxied, 0);
 assert.deepEqual(checks, [
   ["scenes", "map_url", url],
   ["tokens", "image_url", url],
   ["tokens", "is_hidden", false],
 ]);
 matchingTable = "tokens";
 assert.equal((await route.GET(request, context)).status, 200);
 assert.equal(proxied, 1);
});

test("failed reference requests retry through the site and do not poison the cache", async () => {
 const calls = [];
 const reference = load("../src/lib/reference/fetch.ts", { "@/lib/encounter-activity": activity }, {
   fetch: async (url) => {
     calls.push(url);
     if (calls.length < 4) throw new Error("Device could not reach source");
     return Response.json({ encounterShape: [{ name: "Boss" }] });
   },
 });
 await assert.rejects(reference.loadEncounterShapes());
 assert.deepEqual(await Promise.all([reference.loadEncounterShapes(), reference.loadEncounterShapes()]), [
   [{ name: "Boss" }], [{ name: "Boss" }],
 ]);
 assert.deepEqual(await reference.loadEncounterShapes(), [{ name: "Boss" }]);
 assert.deepEqual(calls, [
   activity.referenceSourceBase + "encounterbuilder.json",
   "/api/activity-reference/encounterbuilder.json",
   activity.referenceSourceBase + "encounterbuilder.json",
   "/api/activity-reference/encounterbuilder.json",
 ]);
});
