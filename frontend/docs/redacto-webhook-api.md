# Consent Management — Redacto Integration API

This document covers the API surface used by the **Consent Management → Redacto Integration**
feature (Settings → Account Setup → Consent Management). It has two parts:

1. **Inbound webhook** — Redacto pushes consent/withdrawal events to this platform.
2. **Configuration API** — how this platform's own admin-settings store holds the
   integration config (API key, workspace ID, channels, etc.) that the UI reads/writes.

Outbound calls to Redacto's own **Consent Check API** (verifying a lead's consent before a
send) are made from Redacto's side of the integration and are documented in Redacto's own
developer docs — see https://redacto.ai/products/consent-management.

---

## 1. Inbound webhook

### `POST /api/redacto/webhook`

Called by Redacto whenever a contact's consent changes on any channel. Configure this exact
URL in **Redacto → Integrations → Webhooks**; it's also shown (with a Copy button) on the
Consent Management page once "Sync with Redacto" is enabled.

**Base URL**
| Environment | URL |
|---|---|
| Production | `https://system-uf5p.onrender.com/api/redacto/webhook` |
| Local dev  | `http://localhost:4000/api/redacto/webhook` |

#### Authentication

Send the API key configured on the Consent Management page as a bearer token:

```
Authorization: Bearer <redacto.apiKey>
```

The request is rejected if:
- Redacto sync is not enabled for this workspace (`403`), or
- the bearer token doesn't match the configured API key (`401`).

#### Request body

```json
{
  "event": "consent.granted",
  "channel": "WhatsApp",
  "workspace_id": "ws_meritto_prod",
  "consent_status": "opt-in",
  "contact": {
    "id": "lead_48213",
    "email": "jane.doe@example.com",
    "phone": "+919876543210"
  },
  "occurred_at": "2026-11-16T10:42:00Z"
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `event` | string | Yes | One of `consent.granted`, `consent.withdrawn`, `consent.updated` |
| `channel` | string | No | `Email`, `SMS`, `WhatsApp`, or `Voice / Call` — matches the channels configured on the Consent Management page |
| `workspace_id` | string | No | Redacto workspace the event originated from |
| `consent_status` | string | No | Free-form status string as recorded in Redacto (e.g. `opt-in`, `opt-out`) |
| `contact` | object | No | At least one of `id`, `email`, `phone` — used to resolve the lead/applicant on this side |
| `occurred_at` | string | No | ISO-8601 timestamp; if omitted, the event is timestamped on receipt |

#### Responses

| Status | Meaning |
|---|---|
| `200 { "ok": true }` | Event accepted and stored |
| `400` | `event` missing or not one of the supported types |
| `401` | Bearer token missing or doesn't match the configured API key |
| `403` | Redacto sync isn't enabled on this workspace's Consent Management settings |
| `500` | Unexpected server error |

#### Example

```bash
curl -X POST https://system-uf5p.onrender.com/api/redacto/webhook \
  -H "Authorization: Bearer rdt_live_xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
        "event": "consent.withdrawn",
        "channel": "Email",
        "workspace_id": "ws_meritto_prod",
        "consent_status": "opt-out",
        "contact": { "email": "jane.doe@example.com" }
      }'
```

### `GET /api/redacto/webhook/events`

Lists the most recently received events (for debugging/audit — not used by the current UI).

**Query params:** `limit` (default 50, max 200)

```json
{
  "ok": true,
  "events": [
    {
      "id": 42,
      "event_type": "consent.withdrawn",
      "channel": "Email",
      "contact_ref": "jane.doe@example.com",
      "consent_status": "opt-out",
      "workspace_id": "ws_meritto_prod",
      "raw_payload": { "...": "..." },
      "received_at": "2026-11-16T10:42:03.112Z"
    }
  ]
}
```

---

## 2. Configuration API

The Consent Management page (including the Redacto fields) reads and writes through the
platform's generic admin-settings store — the same endpoint every other Settings row uses.

### `GET /api/admin-settings`

Returns all admin settings keyed by section/row. The Consent Management config lives under
the key `sec-accsettings-extra::consent_management`:

```json
{
  "ok": true,
  "settings": {
    "sec-accsettings-extra::consent_management": {
      "enabled": true,
      "channels": ["Email", "SMS", "WhatsApp", "Voice / Call"],
      "defaultStatus": "Opt-out",
      "capturePoint": "Registration Form",
      "reminderDays": 180,
      "status": "Configured",
      "redacto": {
        "enabled": true,
        "environment": "Sandbox",
        "workspaceId": "ws_meritto_prod",
        "apiKey": "rdt_live_xxxxxxxx",
        "checkApiBeforeSend": true,
        "webhookUrl": "https://system-uf5p.onrender.com/api/redacto/webhook"
      }
    }
  }
}
```

### `POST /api/admin-settings`

Upserts one or more settings keys in one call:

```json
{
  "settings": {
    "sec-accsettings-extra::consent_management": { "...": "as above" }
  }
}
```

Returns `{ "ok": true }` on success.

---

## Data stored

| Table | Purpose |
|---|---|
| `admin_settings` | Generic key/value store — holds the Consent Management + Redacto config under the key above |
| `redacto_consent_events` | Raw log of every webhook event received from Redacto (event type, channel, contact reference, consent status, full payload, timestamp) |
