---
title: REST API
description: Read and change calls, contacts and appointments over HTTP with an API key. Every change is an action, described in OpenAPI.
topic: dev-api
order: 1
app: integrations/rest-api
updated: 2026-12-05
---

The REST API uses the same write path as the app: every change is an action, sent as `POST /v1/actions/<name>` with a JSON body. Use it from your CRM, a script or your own server.

## Base URL

The base URL is the address of your Linedesk: `https://app.linedesk.ai` on Linedesk Cloud, or your own server's address. [Integrations › REST API](app:integrations/rest-api) shows it as **Server address**, with the **OpenAPI file** and a first request to copy.

## Get a key

There are two kinds of key. Send either one as `Authorization: Bearer <key>`.

| Key | Starts with | Where | What it can do |
| --- | --- | --- | --- |
| Workspace API key | `ld_` | [Integrations › API keys](app:integrations/api-keys) | The public actions, in one workspace, with the **Access** you pick (**Member** or **Admin**). For integrations such as Zapier. |
| Personal API key | `ldp_` | [User settings › Personal API keys](app:account/apiKeys) | Everything you can do in the app, in every workspace you belong to. For the command line, scripts and AI tools. |

To create a workspace key:

1. Open [Integrations › API keys](app:integrations/api-keys). Only owners and admins can manage API keys.
2. Click **Create key**.
3. Enter a **Name** and pick the **Access**: **Member** (calls, contacts and bookings) or **Admin** (also deleting, cancelling, blocking and spam in MCP tools, and outbound calls).
4. Click **Create** and copy the key. It is shown only once.

A personal key needs a sign-in (or passkey confirmation) from the last 10 minutes. With a personal key, the header `x-workspace-id: <id>` picks the workspace; without it, your first workspace is used.

## First request

Check which workspace a workspace key belongs to:

```sh
curl "$LINEDESK_URL/v1/api-key" \
  -H "Authorization: Bearer $LINEDESK_KEY"
```

The answer names the workspace (`id`, `name`) and the key (`id`, `name`, `prefix`, `role`).

## Run an action

`member.list` is read-only and needs no input. It lists the members calls can be assigned to:

```sh
curl -X POST "$LINEDESK_URL/v1/actions/member.list" \
  -H "Authorization: Bearer $LINEDESK_KEY" \
  -H "content-type: application/json" \
  -d '{}'
```

```json
{ "ok": true, "rows": {}, "data": { "members": [{ "userId": "…", "name": "Mike Brennan", "role": "owner" }] } }
```

A write, with an idempotency key so that a retry does not act twice:

```sh
curl -X POST "$LINEDESK_URL/v1/actions/call.markDone" \
  -H "Authorization: Bearer $LINEDESK_KEY" \
  -H "content-type: application/json" \
  -H "idempotency-key: $(uuidgen)" \
  -d '{"callId":"call_123"}'
```

A retry with the same `idempotency-key` returns the first result. The same key with other input is refused with 409.

## OpenAPI

`GET /v1/openapi.json` (OpenAPI 3.1) needs no sign-in. It lists every public action with its input schema, and the three webhook requests. It is generated from the action registry, so it always matches the server you call.

Public actions include `call.markDone`, `call.remind`, `call.assign`, `call.setUrgency`, `call.export`, `call.delete`, `contact.create`, `contact.update`, `contact.block`, `calendar.findSlots`, `appointment.book`, `appointment.reschedule`, `appointment.cancel`, `member.list` and `call.dial`.

## Read data

- With a workspace key: `GET /v1/integrations/calls?limit=3` (the newest finished phone calls, or one with `?id=<call id>`) and `GET /v1/integrations/contacts?phone=<number>&country=US` (contacts with that number). The MCP server has more read tools: see [MCP server](mcp.md).
- With a personal key: `GET /v1/me`, `GET /v1/me/workspaces`, `GET /v1/me/actions` (the actions this key may run, with their input schema), and the `records.list` action for table rows (`{"table":"calls","limit":20}`; pass the `next` it returns as `after`).

## Results and errors

Success is `200 { "ok": true, "rows": …, "data": … }`. A refusal is `{ "ok": false, "error": "…" }` with one of these codes:

| Code | Meaning |
| --- | --- |
| 401 | Missing, unknown or revoked key, or an agent's sign-in key unused for 180 days. |
| 403 | The key may not run this action. A workspace key runs only public actions, also with **Admin** access. |
| 404 | Unknown action. |
| 409 | Refused by the data, for example an unknown call. |
| 413 | Body too large (4 MB for most actions). |
| 422 | Invalid input. The error names the field. |
| 429 | Rate limit. Wait for the `retry-after` header. |

## Rate limits

- 300 requests a minute per key, across every endpoint the key reaches (REST and MCP).
- Too many refused keys from one address in 10 minutes: further unknown keys from it get 429 for a while.

## Command line

In a checkout of the repository, `pnpm linedesk` runs any action with a personal key:

```sh
pnpm linedesk login --url https://app.linedesk.ai
pnpm linedesk actions call
pnpm linedesk call.markDone --callId call_123
```

`LINEDESK_URL` and `LINEDESK_API_KEY` replace `login` in scripts. The CLI asks before a destructive action; `--yes` skips the question.

## Good to know

- A workspace key cannot change the carrier, numbers, transfer numbers, webhooks or calendars. A leaked key stays limited.
- Revoking a key stops every tool that uses it at once. Changing your password or signing out your other sessions revokes all your personal keys.
- Full reference: [docs/api.md](https://github.com/linedesk/linedesk/blob/main/docs/api.md).

## Related

- [MCP server](mcp.md)
- [Webhooks](webhooks.md)
- [Outbound calls API](outbound-calls-api.md)
- [Zapier, Make and n8n](../zapier-make-n8n.md)
