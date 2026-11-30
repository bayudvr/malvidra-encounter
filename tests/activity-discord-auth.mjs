import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import ts from "typescript";
const req=createRequire(import.meta.url);
function load(path, imports={},globals={}) {
 const code=ts.transpileModule(readFileSync(new URL(path,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const mod={exports:{}};
 new Function("require","module","exports",...Object.keys(globals),code)(name=>name in imports?imports[name]:req(name),mod,mod.exports,...Object.values(globals));
 return mod.exports;
}
const identity=load("../src/lib/activity-discord-auth.ts");
const discordId="123456789012345678";
const user={id:"11111111-1111-4111-8111-111111111111",role:"authenticated",email:"test@example.invalid",email_confirmed_at:"2026-01-01",identities:[{provider:"discord",id:discordId,user_id:"11111111-1111-4111-8111-111111111111"}],app_metadata:{providers:["email","discord"]}};
const auth={application:{id:identity.activityAppId},scopes:["identify"],expires:"2099-01-01T00:00:00Z",user:{id:discordId}};
test("Discord identity must be verified for this application, scope and expiry",()=>{
 assert.equal(identity.verifiedDiscordId(auth),discordId);
 for(const invalid of [{...auth,application:{id:"987"}},{...auth,scopes:[]},{...auth,expires:"2020-01-01"},{...auth,user:{id:123}}])assert.equal(identity.verifiedDiscordId(invalid),null);
});
test("only existing confirmed, nonanonymous, linked users without verified MFA are eligible",()=>{
 assert.equal(identity.eligibleLinkedUser(user,discordId),true);
 for(const invalid of [{...user,identities:[]},{...user,is_anonymous:true},{...user,email_confirmed_at:null},{...user,banned_until:"2099-01-01"},{...user,factors:[{status:"verified"}]},{...user,new_email:"pending@example.invalid"},{...user,role:"service_role"}])assert.equal(identity.eligibleLinkedUser(invalid,discordId),false);
});
function fixture({enabled=true,authorization=auth,linked=user,factors=[],grantUser=user,existing=null}={}){
 let calls=[];
 const admin={auth:{admin:{
  listUsers:async()=>({data:{users:linked?[linked]:[]}}),
  getUserById:async()=>({data:{user:linked}}),
  mfa:{listFactors:async()=>({data:{factors}})},
  generateLink:async()=>{calls.push("grant");return {data:{user:grantUser,properties:{hashed_token:"test-token"}}};},
 }}};
 const verifier={auth:{verifyOtp:async()=>{calls.push("verify");return {data:{user,session:{access_token:"test-access",refresh_token:"test-refresh"}}};}}};
 const sessionClient={auth:{getUser:async()=>({data:{user:existing}}),setSession:async()=>{calls.push("session");return {data:{user}};}}};
 const route=load("../src/app/auth/activity-discord/route.ts",{
  "@supabase/supabase-js":{createClient:(_url,key)=>key==="test-server-secret"?admin:verifier},
  "next/server":{NextResponse:{json:(data,options)=>({data,status:options.status})}},
  "@/lib/supabase/server":{createClient:async()=>sessionClient},
  "@/lib/encounter-activity":{encounterBase:"/encounter"},
  "@/lib/activity-discord-auth":identity
 },{process:{env:{ENCOUNTER_DISCORD_SSO_SECRET_KEY:"test-server-secret",ENCOUNTER_DISCORD_SSO_ENABLED:enabled?"true":"false",NEXT_PUBLIC_SUPABASE_URL:"https://example.invalid",NEXT_PUBLIC_SUPABASE_ANON_KEY:"test-public"}},fetch:async()=>({ok:true,json:async()=>authorization})});
 const request=(origin=identity.activityOrigin)=>new Request(origin+"/encounter/auth/activity-discord",{method:"POST",headers:{Origin:origin,Authorization:"Bearer test-discord-token"}});
 return {route,request,calls};
}
test("SSO fails closed when disabled or requested by another origin",async()=>{
 const a=fixture({enabled:false});
 assert.equal((await a.route.POST(a.request())).status,503);assert.deepEqual(a.calls,[]);
 const b=fixture();assert.equal((await b.route.POST(b.request("https://example.invalid"))).status,403);assert.deepEqual(b.calls,[]);
});
test("wrong app, unlinked account, MFA or mismatched grant cannot establish a session",async()=>{
 for(const options of [{authorization:{...auth,application:{id:"wrong"}}},{linked:null},{factors:[{status:"verified"}]},{grantUser:{...user,id:"wrong"}}]){
  const a=fixture(options);const result=await a.route.POST(a.request());assert.ok(result.status>=400);assert.ok(!a.calls.includes("session"));
 }
});
test("valid linked account gets ordinary session; an existing account is not replaced",async()=>{
 const a=fixture();assert.equal((await a.route.POST(a.request())).data.result,"signed_in");assert.deepEqual(a.calls,["grant","verify","session"]);
 const b=fixture({existing:user});assert.equal((await b.route.POST(b.request())).data.result,"already_signed_in");assert.deepEqual(b.calls,[]);
});
