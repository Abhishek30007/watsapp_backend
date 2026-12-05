# CelebrateMate — High-Level Design (HLD)

## 1. System Overview & Goals

**CelebrateMate** is a distributed, event-driven WhatsApp greeting scheduling and delivery platform. It lets users compose AI-assisted celebration messages, schedule individual or bulk CSV wishes, preview PNG greeting cards, and track end-to-end delivery statuses (`Pending` → `Sent` → `Delivered` → `Read` / `Failed`).

### Core Architectural Principle: Strict Producer / Consumer Separation
- **`backend/server.js` (API Producer & Webhook Receiver):** Handles incoming HTTP traffic, validates payloads, persists state to MongoDB, and publishes lightweight ingest events to Redis. It performs **no `node-cron` polling** and **no delayed job scheduling**.
- **`backend/worker.js` (Distributed Scheduler & Executor):** Owns all Redis scheduling, BullMQ queue consumption, retries with exponential backoff, external gateway dispatch (Twilio WhatsApp with Wappfly fallback), startup recovery, and periodic Twilio status reconciliation.

---

## 2. High-Level Architecture

```mermaid
flowchart LR
    UI["Frontend SPA (React + Vite)"] -->|"REST API (JSON / CSV)"| API["API Producer (backend/server.js)"]

    API -->|"Read / Write Wish & Logs"| DB[("MongoDB")]
    API -->|"Publish schedule / cancel event"| IngestQ[("Redis: event-ingest-queue")]

    subgraph WorkerProcess["Worker Service (backend/worker.js)"]
        IngestW["Ingest Worker"] -->|"Calculate delay & enqueue versioned job"| DispatchQ[("Redis: notification-dispatch-queue")]
        DispatchW["Dispatch Worker (lockDuration: 60s)"]
        ReconcileW["Reconcile Worker (every 5 min)"]
        Recovery["Startup Recovery"] -->|"Sync missed PENDING wishes"| DispatchQ
    end

    IngestQ --> IngestW
    DispatchQ --> DispatchW

    DispatchW -->|"Atomic claim + log updates"| DB
    DispatchW -->|"Primary: WhatsApp API (15s timeout)"| Twilio["Twilio Programmable Messaging"]
    DispatchW -->|"Fallback on non-timeout failure"| Wappfly["Wappfly API"]
    ReconcileW -->|"Poll non-terminal SIDs"| Twilio

    Twilio -->|"2 -> 1 StatusCallback Webhook (?logId=)"| API
    API -->|"Gemini 2.5 Flash"| Gemini["Google Gemini API"]
```

---

## 3. Component Breakdown

| Layer | Responsibility | Key Files |
| :--- | :--- | :--- |
| **Frontend (`frontend/`)** | Four-tab workspace (`Wishes`, `AI Writer`, `Bulk CSV`, `Delivery Log`), 4-step wish composer, CSV client preview via PapaParse, live API/Redis health status, and tabular delivery audit log. | `src/App.jsx`, `src/components/WishesScheduler.jsx`, `src/components/AIWishGenerator.jsx`, `src/components/BulkImport.jsx`, `src/components/HistoryLogs.jsx` |
| **API Producer (`backend/server.js`)** | Express 5 REST server on port `5000`. Validates requests, writes to MongoDB, emits Redis ingest events (`schedule` / `cancel`), serves PNG cards, and handles Twilio `status-callback` webhooks. | `server.js`, `routes/wishRoutes.js`, `routes/importRoutes.js`, `routes/aiRoutes.js`, `routes/cardRoutes.js`, `routes/whatsappRoutes.js`, `routes/logRoutes.js` |
| **Queue Topology (`backend/jobs/`)** | Defines 3 BullMQ queues backed by Redis (`ioredis`) plus timezone-safe delay calculation and versioned `jobId` cancellation/scheduling helpers. | `jobs/notificationQueue.js`, `jobs/wishQueue.js`, `config/redis.js` |
| **Worker Engine (`backend/worker.js`)** | Runs `ingestWorker` (concurrency `10`), `dispatchWorker` (concurrency `5`, `lockDuration: 60000ms`), `reconcileWorker` (BullMQ Job Scheduler every 5 min), and startup recovery. | `worker.js` |
| **Messaging & Services (`backend/services/`)** | Wraps Twilio WhatsApp (`15s` timeout + `?logId=` callback param) and Wappfly fallback, idempotent webhook rank updates, pull reconciliation, Gemini prompt drafting, and Canvas PNG card rendering. | `services/whatsappService.js`, `services/aiService.js`, `services/cardService.js` |
| **Persistence (`backend/models/`)** | MongoDB schemas via Mongoose (`Wish`, `NotificationLog`). | `models/Wish.js`, `models/NotificationLog.js`, `config/db.js` |

---

## 4. End-to-End Scheduling & Delivery Flow

```mermaid
sequenceDiagram
    autonumber
    participant Client as React Frontend
    participant API as server.js (API)
    participant DB as MongoDB
    participant Redis as Redis (BullMQ)
    participant Worker as worker.js
    participant Twilio as Twilio / WhatsApp

    Client->>API: POST /api/wishes (or /api/import/csv)
    API->>DB: Save Wish (status=PENDING, scheduleVersion=1)
    API->>Redis: Add job to event-ingest-queue
    API-->>Client: 201 Created

    Redis->>Worker: Ingest Worker picks event
    Worker->>DB: Fetch Wish & compute delay
    Worker->>Redis: Schedule delayed job "wish-<id>-v1" in notification-dispatch-queue

    Note over Redis,Worker: Delay expires at scheduled time
    Redis->>Worker: Dispatch Worker picks "wish-<id>-v1"
    Worker->>DB: Atomic claim (PENDING -> PROCESSING, claimedJobId=job.id)
    Worker->>DB: Create NotificationLog (status=Pending)
    Worker->>Twilio: messages.create(..., statusCallback="...?logId=<logId>")
    Twilio-->>Worker: 201 Created (SID, status=queued)
    Worker->>Redis: Persist twilioSid in job.data
    Worker->>DB: Save twilioSid on NotificationLog & mark Wish=FIRED

    Twilio->>API: POST /api/whatsapp/status-callback?logId=<logId> (sent/delivered/read)
    API->>DB: Idempotent rank update on NotificationLog
    API-->>Twilio: 200 OK
```

---

## 5. Redis / BullMQ Queue Topology

1. **`event-ingest-queue`**
   - **Producer:** `server.js` (`wishRoutes.js`, `importRoutes.js`).
   - **Consumer:** `ingestWorker` in `worker.js` (concurrency `10`, `5` attempts with exponential backoff starting at `1s`).
   - **Purpose:** Decouples HTTP intake from delay calculation and Redis scheduling/cancellation (`action: 'schedule' | 'cancel'`).

2. **`notification-dispatch-queue`**
   - **Producer:** `ingestWorker` and `recoverPendingEvents()` inside `worker.js`.
   - **Consumer:** `dispatchWorker` in `worker.js` (concurrency `5`, `lockDuration: 60000ms`, `3` attempts with exponential backoff `2s → 4s → 8s`).
   - **Job ID Versioning:** `wish-${wishId}-v${scheduleVersion}` so editing/rescheduling an active wish never collides with an existing job lock.

3. **`twilio-reconcile-queue`**
   - **Scheduler:** BullMQ `upsertJobScheduler('twilio-status-reconciliation', { every: 300000 })` registered by `worker.js`.
   - **Consumer:** `reconcileWorker` (concurrency `1`).
   - **Purpose:** Pull-reconciles non-terminal `NotificationLog` entries (`Pending` / `Sent`) via Twilio REST API in case `2 → 1` webhooks were missed during downtime.

---

## 6. Data Models & State Transitions

### `Wish` (`models/Wish.js`)
- Fields: `contactName`, `phoneNumber` (E.164 regex `^\+[1-9]\d{1,14}$`), `email`, `category`, `scheduledDate`, `scheduledTime` (`HH:mm` 24-hour), `generatedMessage`, `channels.whatsapp`, `status`, `scheduleVersion`, `claimedJobId`.
- Lifecycle: `PENDING` → `PROCESSING` → `FIRED` (or `FAILED` after retries exhaust / terminal Twilio failure webhook).

### `NotificationLog` (`models/NotificationLog.js`)
- Fields: `channel` (`WhatsApp`), `recipient`, `phoneNumber`, `message`, `status` (`Pending | Sent | Delivered | Read | Failed`), `twilioSid` (sparse index), `deliveryStatus`, `errorCode`, `errorDetails`, `lastWebhookAt`, `wishId`, `dispatchType`, `metadata`, `timestamp`.
- **Webhook Rank Guard (`DELIVERY_STATUS_RANK`):**
  `pending (0)` < `queued/accepted (1)` < `sending (2)` < `sent (3)` < `delivered (4)` < `read (5)` < `failed/undelivered/canceled (6)`.
  Incoming callbacks with a lower rank or identical status are ignored as stale/duplicate.

---

## 7. API Surface (`backend/server.js`)

| Route Group | Endpoints | Purpose |
| :--- | :--- | :--- |
| **Health** | `GET /api/health` | Reports API uptime, `scheduler` mode, live Redis `PING`, and Twilio/Wappfly config flags. |
| **Wishes** | `GET /api/wishes`, `POST /api/wishes`, `PUT /api/wishes/:id`, `DELETE /api/wishes/:id`, `POST /api/wishes/:id/test-whatsapp` | CRUD + Redis ingest handoff (`/api/contacts` mounted as compatibility alias) and manual WhatsApp test dispatch. |
| **Bulk Import** | `POST /api/import/csv`, `GET /api/import/sample` | Parses uploaded `.csv` in batches of 10, validates E.164 numbers, creates `Wish` docs, and publishes ingest events. |
| **AI & Cards** | `POST /api/ai/generate-wish`, `GET /api/card/generate` | Generates personalized wishes via Gemini (`gemini-2.5-flash`) and streams PNG greeting cards via `canvas`. |
| **WhatsApp & Webhooks** | `POST /api/whatsapp/send-test`, `POST /api/whatsapp/status-callback`, `POST /api/whatsapp/sync-statuses` | Manual dispatch, Twilio `2 → 1` callback handler (with optional `X-Twilio-Signature` check), and manual pull sync. |
| **Delivery Logs** | `GET /api/logs`, `DELETE /api/logs`, `POST /api/logs/:id/retry` | Paginated/filtered audit log queries, log clearing, and manual retry for `Failed`/`Pending` records. |

---

## 8. Reliability, Edge Cases & Failure Handling

| Scenario | Protection Implemented |
| :--- | :--- |
| **Duplicate Dispatch Across Workers / Retries** | Atomic MongoDB `findOneAndUpdate` claims `PENDING` (or matching `PROCESSING` with `claimedJobId === job.id`) and verifies `scheduleVersion`. |
| **Hung External API > BullMQ Lock** | External calls enforce a `15s` timeout (`withTimeout` / `axios` timeout), strictly below `dispatchWorker` `lockDuration` (`60s`). |
| **Duplicate Messages on Timeout + Fallback** | On timeout errors (`isTimeoutError`), `worker.js` does **not** fall back to Wappfly because Twilio may have already queued the message; fallback runs only on non-timeout errors when `WAPPFLY_API_TOKEN` is configured. |
| **MongoDB Failure After Twilio Accepts** | `twilioSid` is immediately saved in BullMQ `job.updateData()` before MongoDB writes; retries detect `alreadySentSid` and finalize the DB without re-calling Twilio. |
| **Webhook Arrives Before `twilioSid` Saved** | `statusCallback` appends `?logId=<NotificationLog._id>`, allowing `applyTwilioWebhookUpdate` to fall back to `findById(logId)` if `findOne({ twilioSid })` misses. |
| **Rescheduling an Active Job** | `PUT /api/wishes/:id` increments `scheduleVersion`, generating a new `jobId` (`wish-<id>-v<n>`), avoiding BullMQ active-job deduplication drops. |
| **Worker Crash / Redis Restart** | `recoverPendingEvents()` on worker boot re-queues upcoming/recent (`<= 15m` past-due) `PENDING` wishes while skipping stale historical records. |
| **Timezone / Midnight Offset Drift** | `getScheduledTimestamp()` extracts UTC calendar date parts (`YYYY-MM-DD`) and combines them with `HH:mm` in server local time or `SCHEDULE_TZ_OFFSET_MINUTES`. |

---

## 9. Tech Stack & Runtime Topology

- **Frontend:** React 19, Vite 8, Axios, PapaParse, Lucide Icons (`http://localhost:3000`)
- **Backend API & Worker:** Node.js, Express 5, BullMQ 6, `ioredis` 6, Mongoose 9, Twilio SDK 6, `@google/generative-ai`, `canvas`, `multer` (`http://127.0.0.1:5000`)
- **Backing Stores:** MongoDB (`MONGO_URI`) and Redis 7-compatible broker (Memurai Developer `4.1.2` / Redis `127.0.0.1:6379`)
