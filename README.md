# Guest Parking MCP for parkingattendant.com

A remote [MCP](https://modelcontextprotocol.io) server that lets an AI assistant book, list and cancel **guest parking permits** on a `*.parkingattendant.com` site (built for SoMont, `somont.parkingattendant.com`). It runs as a Cloudflare Worker with OAuth, and many residents can use one deployment.

> Unofficial. Not affiliated with Parking Attendant, ParkIQ or PropertyBoss. The API is undocumented and may change. See [docs/API.md](docs/API.md).

## What a resident can say

- "Save my mustang, plate 7ABC123, red Ford Mustang."
- "Book guest parking for the yellow car tonight from 7 pm for 4 hours."
- "What guest permits are active?" / "How many hours do I have left this week?"
- "Cancel the permit for my mustang."

Booking, cancelling and sending always return a **preview first**. The assistant must show it and get a yes before it calls again with `confirm: true`.

Every tool carries accurate MCP annotations. Reads and the two preview tools are marked read-only, so clients that ask before every write (such as Gemini) do not ask for them. Writes that change or remove data are marked destructive.

## Web app

`https://parking.sushruth.dev` is also a small installable web app (PWA) for one-tap parking:

- Sign in once with unit, passcode and email. The session never expires while you use the app; only **Sign out** ends it.
- Each saved car has **1h · 2h · 3h · 5h · overnight** (to 7 AM). One tap books from now. An active permit shows its end time and a **Cancel** button.
- **+** adds a car (name, plate, other names). **Edit** to rename or delete cars.
- Light and dark mode follow the device. Add it to the home screen to use it like an app.

Cars are the same unit-shared list the MCP tools use. Ten wrong passcodes for a unit lock sign-in (web and MCP) for an hour.

## Connect

Add the server URL to any MCP client that supports remote servers with OAuth:

```
https://<your-worker>.workers.dev/mcp
```

The client opens a sign-in page. Enter:

| Field | Why |
|---|---|
| Unit | e.g. `Building 14 unit 20` (any form: `BLD14 UNIT#20`, `14-20`) |
| Resident passcode | The site's unit passcode. Checked live with the parking site. |
| Name, email, phone | The site requires them on every permit. |

You sign in once. The client keeps a refresh token that does not expire, so you are not asked again unless you remove the server from your client (or the client loses its tokens). Signing in again needs only the passcode; your profile and vehicles are kept.

## Tools

| Tool | What it does |
|---|---|
| `get_profile`, `update_profile` | Show or change name, email, phone, passcode (passcode is never shown) |
| `sync_passcode` | Re-read the unit's current passcode from the site and re-store it |
| `list_vehicles`, `save_vehicle`, `remove_vehicle` | Saved vehicles with nicknames, descriptions and aliases, shared by the unit |
| `get_parking_rules` | Hours, limits, booking window |
| `get_usage` | Hours used and left this week and month |
| `list_permits`, `get_permit` | Active, upcoming and past permits |
| `list_violations` | Violations on the unit |
| `check_vehicle` | Is this plate permitted right now? |
| `get_safelist` | The site's public current safelist |
| `preview_booking`, `book_guest_parking` | Preview, then book a permit |
| `preview_cancel`, `cancel_permit` | Preview, then end a permit now |
| `send_permit_link` | Text or email a permit link to a guest (confirm) |
| `create_guest_link` | Private link a guest uses to register their own car (confirm) |
| `email_passcode_link` | The site's "Forgot passcode" email (confirm) |
| `delete_my_account` | Delete your stored data (confirm) |
| `api_get` | Read-only raw GET to any API path, for anything not covered above |

Vehicle references are matched by plate, nickname, alias, or description words: "yellow car" finds a vehicle described as "yellow Honda Fit". If two vehicles match, the tool asks which one.

## How data is stored

- **Identity:** a resident is `site + unit + email`, hashed into a user id. Proof is the unit passcode, verified with the parking site at sign-in.
- **Storage:** Workers KV (`USERS` namespace). One record per user: unit, name, email, phone, encrypted passcode. One record per unit: saved vehicles, shared by everyone in the unit (for example, two people in one household).
- **Passcode encryption:** AES-256-GCM. The key is derived per user with HKDF-SHA256 from the `ENCRYPTION_KEY` Worker secret and the user id. KV contents alone cannot decrypt it.
- **OAuth:** grants and tokens are kept by [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) in the `OAUTH_KV` namespace (stored hashed).
- **Never in the repo:** no passcodes, keys, tokens or account ids. The only secret is `ENCRYPTION_KEY`, set with `wrangler secret put`.

If you lose `ENCRYPTION_KEY`, stored passcodes cannot be read; users just sign in again.

## Deploy your own

```sh
npm install
npx wrangler kv namespace create OAUTH_KV
npx wrangler kv namespace create USERS
# in wrangler.jsonc: replace both ids, PUBLIC_URL and the routes domain with yours
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
npx wrangler deploy
```

Another parkingattendant.com property: change `SITE_SLUG` and `SITE_ORIGIN` in `wrangler.jsonc`. Location, guest policy and unit list are read from the site at runtime.

## Develop

```sh
npm test            # unit tests (vehicle matching, units, time zones, schemas)
npm run typecheck
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" > .dev.vars
npx wrangler dev    # set PUBLIC_URL=http://localhost:8787 for local OAuth
```

### Design notes

- No MCP SDK: `src/mcp.ts` is a small stateless Streamable HTTP server (JSON responses). `src/schema.ts` is a tiny zod-like validator that also emits JSON Schema. The bundle is about 300 KB (70 KB gzip), with one runtime dependency.
- The parking API rejects requests without browser-like headers, so `src/propertyboss.ts` sends a normal browser `User-Agent` plus the site's `Origin` and `Referer`.
- Times are in the property's time zone. Start times round up to 15 minutes, as on the site.
