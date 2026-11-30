# Encounter embedded build: experimental

The existing production website remains the canonical app. The Activity build is opt-in, using the same code, public Supabase project URL and publishable/anon key. Never add a service-role key or transfer an admin session from the hub.

## Build and route

Build a separate project from main only with NEXT_PUBLIC_ENCOUNTER_BASE_PATH=/encounter. Keep the normal website build unset. The Discord URL mapping must preserve /encounter in the destination (verify with a test GET before enabling). Do not expose arbitrary upstream HTML under the Activity origin. Add /encounter-supabase -> ldrpyeghbsbgbmqyvsbr.supabase.co for browser Auth, REST and Realtime connections, including WebSocket upgrades. The server continues to use the canonical Supabase URL.

Cookies use a separate storage key, /encounter path, Secure, SameSite=None, Partitioned. A scoped path is NOT a security boundary against scripts on the same Activity origin. This design uses top-level navigation to the VTT, so Hub scripts are not loaded alongside the privileged DM app, but both routes still share the Activity origin. Audit game adapters and third-party scripts, avoid arbitrary third-party JavaScript, and keep both Hub and VTT code trusted. If strict origin isolation is required, create a separate Discord Activity application with its own client ID and proxy origin rather than embedding a direct external iframe. Do not enable the embedded launcher publicly until this is verified.

## Asset security

Do not map third-party websites directly into the Activity origin. Existing assets are loaded through /encounter/api/activity-image, with exact HTTPS hostname allowlist, no redirect following, authenticated access, raster MIME allowlist, 10 MiB bound and sandbox/nosniff headers. Reference JSON uses /encounter/api/activity-reference with a fixed upstream directory, safe path segments, 12 MiB bound and JSON reserialization. No cookies, authorization headers or client-provided upstream headers are forwarded. Original stored URLs are not changed. Unsupported formats, redirects and non-allowlisted hosts can fail; test existing maps before enabling.

## Acceptance criteria before enabling

- Existing web login and OAuth still work; compare original user UUID, rooms, scenes and assets.
- In test Activity, existing password login creates the same Supabase user session; test cookie refresh and logout, and no cookie on unrelated game/media requests.
- Validate top-level mapped VTT navigation, the return-to-Hub link and all asset/API routes, then two clients in DM and guest/spectator roles: token movement, initiative, scene switching, dice assets, image display and RLS isolation.
- Validate invite and cast links point to the ordinary web app. Test unsupported browser APIs and CSP failures.
- SSO from Discord SDK is not implemented. OAuth access tokens are not Supabase ID tokens. Investigate a normal PKCE authorization handoff with a one-time challenge and proof of the linked identity; never authorize based on display name or email alone. The standalone OAuth login remains supported.

No migrations or database writes are needed for this build. No production embedded deployment or Discord mapping is enabled by this PR.

## Discord Activity navigation

Discord sandboxes Activities behind its own proxy and CSP. Do not load the Vercel host directly in a nested iframe: the external frame request can be blocked by the Activity CSP. Launch the VTT as a top-level Activity route by navigating to `/encounter/login`; the `/encounter` URL mapping forwards the route to `malvidra-encounter-activity.vercel.app/encounter`. This avoids a same-origin nested iframe and keeps the Hub document and its scripts unloaded while the privileged VTT is active. The VTT layout provides a plain `/` link back to the Hub.

Keep these Developer Portal URL mappings:

- `/encounter-supabase` -> `ldrpyeghbsbgbmqyvsbr.supabase.co`
- `/encounter` -> `malvidra-encounter-activity.vercel.app/encounter`
- `/` -> `malvidra-discord-activity.vercel.app` (Hub, last because it is the shortest prefix)

Discord matches URL mappings by prefix. Keep the more-specific `/encounter-supabase` and `/encounter` entries above `/`; otherwise the root mapping can capture their requests.

The browser Supabase client, Realtime WebSocket, reference assets and image API must use their mapped Discord proxy paths. For this Activity-only build, the Supabase cookie must use the full Activity origin as its Domain (`1575922929303294143.discordsays.com`), Path `/encounter`, Secure, SameSite=None and Partitioned. Keep the normal website build's cookie configuration unchanged. A cookie Path is not a security boundary against scripts on the same Activity origin, so keep the Hub and VTT code trusted, avoid arbitrary third-party scripts, and do not expose a privileged DM session through untrusted HTML.

## Invite players from the Activity

A DM can use Invite via Discord Activity in Members. The first-party Hub SDK bundle `/encounter-discord.js` opens Discord's shareLink dialog with a scoped `encounter-<8-character-invite-code>` custom ID. If sharing is unavailable, copy the visible Activity deep link. The Hub validates the format and routes incoming invitations to `/encounter/join/<code>`, where existing Supabase join_room rules apply. The code is an invitation capability; share it only with intended players. No Discord user ID or role is trusted as room authorization. New members remain spectators until promoted by the DM. Existing web invite links remain available. Verify the invite in a second Discord client before relying on it. The SDK bundle contains no server secrets. Discord SDK OAuth access tokens cannot be used as Supabase ID tokens; automatic linked-account SSO is not implemented by this change.

## Linked-account automatic sign-in (opt-in)

The Activity uses the pinned Discord SDK and existing Hub code exchange, then submits the short-lived Discord OAuth bearer token to `/encounter/auth/activity-discord` in a POST. The server verifies the application, identify scope, expiry and Discord user ID with Discord's authorization API. It resolves only an existing Supabase identity with an exact provider ID match, rejects unconfirmed, banned, anonymous and MFA-protected accounts, and refuses to replace an existing session. It uses the Auth Admin magic-link and OTP APIs server-side to establish an ordinary Supabase session; no Admin key, magic link, or Supabase token is returned by the endpoint. Existing RLS applies. This is a trusted identity broker, not native Supabase Discord OAuth, and its server credential has elevated permissions. Keep disabled until reviewed. Configure `ENCOUNTER_DISCORD_SSO_SECRET_KEY` as a Sensitive production-only variable on **malvidra-encounter-activity** and set `ENCOUNTER_DISCORD_SSO_ENABLED=true` only after review; never use NEXT_PUBLIC_ or copy the secret into chat. The current bounded lookup is suitable for a small project (at most 500 users, at most 50 Discord candidates per page); larger installations should use a narrowly scoped indexed lookup. No schema migration is required. If the exact identity or account status cannot be verified, use existing password login. New invite recipients can use anonymous guest auth with their Discord display name prefilled; it is not authorization. Explicit signout remains local and avoids auto-login loops. Verify real browser cookies and two Discord clients before declaring success.
