# Parking Attendant / PropertyBoss API map

Found by reading the public `somont.parkingattendant.com` web app JavaScript and by recording its live network calls. Unofficial and undocumented: it may change without notice.

Base URL: `https://api.propertyboss.io/v1/`

## Required headers

The API sits behind a firewall that rejects requests without browser-like headers (HTML 403). Send what the web app sends:

```
User-Agent: Mozilla/5.0 (...) Chrome/... Safari/537.36
Origin:     https://<site>.parkingattendant.com
Referer:    https://<site>.parkingattendant.com/
Accept:     application/json, text/plain, */*
```

Most calls add `viewpoint=<ISO time>` to the query string.

## IDs (SoMont)

| What | Value |
|---|---|
| Site slug | `somont` |
| Location id | `dt6bff9y0d7kx5vbpqe00gk5j8` |
| Guest policy id | `6yzx3t97811m7ba90x5qksvdcc` |
| Guest space | `GUEST` |
| Unit key format | `BLD14UNIT20` (display `BLD14 UNIT#20`) |

The MCP resolves these at runtime from the attendant call below, so other parkingattendant.com sites should work by changing `SITE_SLUG`.

## Public (no auth)

| MCP tool | Method & path | Notes |
|---|---|---|
| `get_parking_rules` | `GET locations/{slug}/attendant?viewpoint=` | Location, policies (durations, rules, limits), unit list. |
| `get_safelist` | `GET locations/{location}/permits/vehicles/temporary?viewpoint=` | Plates with a valid temporary permit now. |
| `check_vehicle` | `GET locations/{location}/vehicles/{plate}?viewpoint=` | Which permit (if any) covers the plate now. (`vehicles/{plate}/permits/temporary/usage`, still in the site JS, returns 404.) |
| `get_permit` | `GET permits/{id}?viewpoint=` | One permit. |

## Authentication

Two token types, both from the same endpoint.

**Resident token (read access)** — the "Check Your Usage" page:

```
POST accounts/auth/tokens?viewpoint=&location={location}&tenant={unitKey}&password={passcode}
(empty body)
→ { token, subject: <tenantId>, expires (24 h), accounts: {...} }
```

Send it as `Authorization=bearer%20<token>` in the query string (the `bearer ` prefix is required).

**Permit token (issue only)** — the registration form:

```
POST accounts/auth/tokens?viewpoint=&operation=exchange&for=issue&auth_method=resident&log.client=parkingattendant-v1&log.limit=permits
Content-Type: application/x-www-form-urlencoded
location={location}&tenant={unitKey}&password={passcode}&limit=permits&context={policy}[&lifetime=PT24H]
→ { token, expires }
```

This token cannot read permits (401). With a `lifetime` it is the "Preauthorize" guest link (`create_guest_link`).

## Resident (token)

| MCP tool | Method & path |
|---|---|
| `list_permits` | `GET locations/{location}/tenants/{tenantId}/permits?viewpoint=&valid=<from>/<to>&Authorization=bearer%20<t>` |
| `get_usage` | `GET locations/{location}/tenants/{tenantId}/permits/temporary/usage?sample=PT24H&viewpoint=&Authorization=…` |
| `list_violations` | `GET locations/{location}/tenants/{tenantId}/violations?viewpoint=&valid=<from>/<to>&Authorization=…` |
| `sync_passcode` | `GET accounts/{tenantId}/auth/code?viewpoint=&Authorization=…` (returns the unit's current passcode) |
| `api_get` | Any other `GET`, e.g. `locations/{location}/tenants/{tenantId}`, `units/tenants`, `authorizations` |

## Writes

### Book — `book_guest_parking`

```
POST permits/temporary?location=&policy=&issue=true&vehicle=&space=GUEST&log.tenant=<unit display>
     &tel=&email=&name=&viewpoint=&operation=issue&auth_method=resident
     &log.client=parkingattendant-v1&log.startDate=&log.valid.min.time=&duration=PT2H
Content-Type: multipart/form-data
  location, policy, vehicle, tenant=<permit token>, space=GUEST,
  startDate=<YYYY-MM-DD local or empty for now>, valid.min.time=<HH:MM, 15-min steps>,
  duration=<PT1H … PT48H>, name, email, tel
```

Guest policy limits (SoMont): 1–48 h in 1 h steps; start up to 7 days ahead; 50 h per calendar week (Sun–Sat) and 100 h per calendar month per unit. `issue=false` with `operation=quote` asks for a quote without issuing.

### Cancel — `cancel_permit`

The permit page's "Cancel Parking" form:

```
PUT permits/{id}/expires?viewpoint=&_method=PUT&permit={id}&to=<email or phone for confirmation>
```

The permit ends now. The response is the updated permit with `revoked: { by: <tenantId>, datetime }`.

### Other

| MCP tool | Call |
|---|---|
| `send_permit_link` | `POST send?viewpoint=&container={permitId}&to=<email or phone>` |
| `email_passcode_link` | `POST account/auth/tokens/email?viewpoint=&scope={slug}&subject=<unit>&email=` ("Forgot Passcode") |

## Not exposed

`permits/continuous` (resident permits, managed by the office), `POST observations` (enforcement), media/smart-decal endpoints, Stripe payments (guest parking here is free).
