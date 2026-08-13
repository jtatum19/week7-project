# FieldPulse

Field service management for trade contractors — HVAC, plumbing, electrical, refrigeration.
Customer database, estimating, work orders, invoicing, dispatch with route optimization, and
email marketing in one application.

Runs on Node with **zero runtime dependencies**. No build step, no bundler, no database server.

```bash
npm start          # http://localhost:3000 — seeds a demo company on first run
```

Sign in with **`dana@lonestarmech.example` / `demo1234`**.

| Account | Role | What they can do |
| --- | --- | --- |
| `dana@lonestarmech.example` | Admin | Everything, including settings, team, and voiding invoices |
| `marcus@lonestarmech.example` | Dispatcher | Schedule, price, invoice, run campaigns |
| `luis@lonestarmech.example` | Technician | Only their own work orders |

```bash
npm test           # 122 tests
npm run seed       # regenerate the demo company from scratch
npm run dev        # restart on file change
```

---

## What it does

### Customers
Residential and commercial records with multiple service locations per customer, equipment
history at each location (make, model, serial, install date, warranty, filter size), tags,
lead source, payment terms, and a full timeline of jobs, estimates, invoices, and email.
Derived metrics — lifetime value, open balance, days since last service — are computed from
the underlying records rather than stored, so they can never drift.

### Estimating
Line items priced from a catalog with cost tracking, so every estimate shows its gross margin
before it goes out. Good-better-best option groups, percentage or fixed discounts, deposit
percentages, expiry dates, and e-signature capture. Approved estimates convert to a work order
carrying the priced scope across, and the job's duration is derived from the labour minutes on
the line items rather than guessed.

### Work orders
A status flow the system actually enforces — `unscheduled → scheduled → dispatched → en route →
in progress → completed → invoiced` — with checklists, technician notes (internal or shared with
the customer), time entries, required-skill tags, promised arrival windows, and customer signature
on completion. Completed jobs bill straight to an invoice.

### Dispatch board
One lane per technician per day, drag-and-drop assignment, live utilization bars, and a pool of
unscheduled work alongside. Jobs scheduled without a technician are called out separately, because
that is the failure mode that ruins a morning.

### Route optimization
See [How the routing works](#how-the-routing-works). Per-technician or whole-day, always shown as
a preview with the savings before anything moves.

### Invoicing
Invoices from a work order or standalone, partial payments across multiple methods, automatic
status derivation, A/R aging (current / 1-30 / 31-60 / 61-90 / 90+), and void with re-billing.
An invoice with payments applied cannot be edited — it must be voided and reissued, which is how
accounting integrity is kept.

### Service agreements
Recurring maintenance plans with visit frequency, included benefits, member discounts, renewal
dates, and one-click generation of the next visit as a work order. The recurring-revenue total is
surfaced because it is the number that makes these businesses sellable.

### Email marketing
A segment builder over derived customer data ("no service in 12 months AND lifetime value over
$3,000"), merge-field templating, audience preview with live counts before you send, open and
click tracking, unsubscribe handling with a suppression list, and per-campaign performance.

Plus six lifecycle automations that run without anyone remembering to: appointment reminders,
technician-en-route notices, review requests, invoice chasing at 3/14/30 days, estimate follow-ups,
and maintenance-due reminders.

### Reporting
Revenue trend (collected vs invoiced), revenue by job type and lead source, A/R aging, technician
utilization and estimate accuracy, estimate pipeline and close rate, top customers, and marketing
performance. CSV export for customers, invoices, and work orders.

---

## How the routing works

Sequencing a technician's day is a Travelling Salesman Problem with time windows. Exact solutions
are intractable beyond a handful of stops, so `server/lib/routing.js` uses the standard heuristic
pair:

1. **Nearest-neighbour construction** builds a reasonable starting tour.
2. **2-opt local search** repeatedly reverses route segments whenever doing so lowers the
   objective. This is what removes the crossing paths that make a naive route look obviously
   wrong on a map.

The objective is deliberately **not** shortest distance:

```
cost = drive minutes
     + 4 × minutes late to a promised window
     + priority weight × hours the customer waits
```

A route that saves six minutes of driving but blows a promised arrival window is a worse route.
Likewise, an emergency call does not get pushed to the afternoon because a low-priority stop
happened to be closer to the shop — the priority term is proportional to how long the urgent
customer waits, so the optimizer will accept extra driving to get there sooner. On the demo data
this recovers **10–22% of drive time per technician** while keeping promised windows.

Drive times come from great-circle distance multiplied by a **1.28 circuity factor** (the usual
approximation for US metro street grids) at a speed that varies with trip length — 22 mph for
short surface-street hops up to 55 mph for long highway runs. That is accurate enough to sequence
a day, needs no routing API, no API key, and no network call.

**Auto-dispatch** (`server/lib/dispatch.js`) extends this to the whole crew: greedy
cheapest-insertion takes jobs in urgency order and drops each into the technician-and-position
whose route grows least, subject to skill matching and day capacity. Each route is then
re-optimized once its full stop list is known. Every job it cannot place comes back with a
specific reason — *"Grant Mitchell: missing gas-line; Luis Herrera: day is full (would finish
95m late)"* — because "3 jobs unassigned" with no explanation is not something a dispatcher can act on.

---

## Design decisions worth knowing

**Money is integer cents, everywhere.** Floating-point dollars accumulate rounding error across
line items, tax, and payments, and a one-cent drift on an invoice is a support ticket.

**Discounts are spread proportionally across taxable and non-taxable lines.** Taxing the
pre-discount amount overcharges the customer; applying the full discount off the top before tax
undercharges the state. Both are covered by tests.

**Status is derived, not stored, where money is involved.** An invoice paid at the door before
anyone sent it reads as *paid*, not *draft* — money received outranks workflow state.

**Catalog prices are authoritative.** When a line item references a price book entry, the name,
cost, and duration come from the catalog so a stale client cannot sell a $400 part for $4. A
deliberate price override is still allowed, because field pricing adjustments are real.

**Transactional email ignores marketing opt-out.** Appointment reminders and receipts are not
marketing. Campaigns respect the suppression list absolutely; service notices do not.

**Automations are idempotent.** Every send is recorded on the source record, so the sweep can run
every ten minutes for a week without emailing the same customer twice for the same event.

**Deletes refuse rather than orphan.** A customer with open work orders or unpaid invoices cannot
be deleted; a catalog item referenced by historical documents is deactivated instead of removed,
so past invoices keep their meaning.

**Writes are atomic.** The JSON store writes to a temp file and renames — `rename()` is atomic on
POSIX, so a crash mid-write leaves the previous database intact rather than a truncated file.
Writes within a request are coalesced into one flush.

---

## Architecture

```
server/
  index.js            HTTP server, routing table, email tracking endpoints
  db.js               JSON store — atomic writes, coalesced flushes
  seed.js             Demo company generator (seeded PRNG, identical every run)
  services.js         Read models: joins records into what screens need
  lib/
    routing.js        Nearest-neighbour + 2-opt with time windows
    dispatch.js       Greedy cheapest-insertion across the crew
    pricing.js        Line totals, tax, discounts, invoice status, aging
    segments.js       Marketing rule engine over derived customer profiles
    templates.js      Merge fields, HTML escaping, email shell
    email.js          Queue, transports, open/click tracking, suppression
    automation.js     Six lifecycle rules, idempotent
    money.js geo.js auth.js http.js validate.js lineitems.js defaults.js
  routes/             crm, jobs, sales, catalog, schedule, marketing, reports, admin
public/
  app.js              SPA shell, hash router, global search
  lib/                api client, DOM helpers, formatters, charts, line editor
  views/              one module per screen
test/                 122 tests
```

**Frontend** is vanilla ES modules — no framework, no build step. Charts and the route map are
hand-rolled SVG, so there are no CDN requests and the whole app works offline. Light and dark
themes are both first-class.

**Security.** Passwords are scrypt-hashed with per-user salts and compared in constant time.
Sessions are bearer tokens with a 12-hour expiry. Roles are cumulative (admin > dispatcher > tech)
and a technician can only see their own jobs. All rendering goes through `textContent`, never
`innerHTML`; the one place raw HTML is displayed — email previews — is rendered in a sandboxed
iframe. Merge fields are HTML-escaped, the click tracker refuses to redirect anywhere but
http(s), and static file serving cannot escape the public directory.

---

## Data & configuration

State lives in `data/db.json`, created on first run. Delete it (or `npm run seed`) to start over.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `FIELDPULSE_DATA_DIR` | `server/../data` | Where `db.json` lives |

### Sending real email

The default `outbox` transport records every message without sending it — the right behaviour for
development and demos, and it makes the outbox a complete audit trail. To send for real, set the
transport to `webhook` in **Settings → Company** and point it at your provider (Postmark, SES,
SendGrid). Messages POST as JSON with `from`, `to`, `subject`, `html`, and tags; the auth header is
stored server-side and never returned to the browser.

### Swapping the datastore

Everything goes through the small surface in `server/db.js` (`find`, `where`, `insert`, `update`,
`remove`, `save`). Moving to SQLite or Postgres means reimplementing that file, not rewriting the
application. The JSON store is appropriate up to roughly the scale of the demo data (a thousand
work orders, six months of history); past that, the whole database is re-serialized on write and
you would want a real one.
