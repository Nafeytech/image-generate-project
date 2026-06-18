# Ops Dashboard

Multi-store Shopify product listing tool. Paste a list of competitor product URLs,
pick one of your Shopify stores, and the tool will:

1. **Scrape** title, price, images, and variants from each URL.
2. **Generate** a new title, description, and SEO meta description with Claude in
   the voice of the selected store (`tone.md`).
3. **Rename** images for SEO (`{title-slug}-{n}.{ext}`).
4. **Upload** the result as a **draft** product to the right Shopify store.

URLs are processed one at a time so Shopify rate limits stay happy. A failure on
one URL doesn't stop the run — it's logged and the queue moves on.

## Setup

```bash
git clone <this-repo>
cd ops-dashboard
npm install
cp .env.example .env
# edit .env: fill in ANTHROPIC_API_KEY plus credentials for each store
npm start
```

Open http://localhost:3002.

## Auth model

Shopify auth uses the **Client Credentials Grant** flow (same pattern as the
lamp-listing-pipeline). Each store has a custom app in its Shopify Dev
Dashboard; the app's Client ID + Secret + the store's `*.myshopify.com` URL
live in `.env`. At runtime the tool POSTs to `/admin/oauth/access_token` and
caches the resulting 24h access token per store, refreshing 5 minutes before
expiry. There are **no Shopify tokens in any tracked file** — only in `.env`,
which is gitignored.

The per-store `config.json` holds non-sensitive metadata only (display name,
slug, currency, optional price markup) and an `envPrefix` field that tells the
uploader which env vars to read.

## Adding a New Store

A store is fully configured by one folder under `src/stores/{slug}/` plus a
matching credential block in `.env`. The general flow:

1. **Create the Shopify custom app** for that store (see "Creating a Shopify
   Admin API token" below). Copy the Client ID, Client Secret, and the
   `*.myshopify.com` URL.
2. **Copy the template** folder:
   ```bash
   cp -R src/stores/example-store src/stores/{your-slug}
   cd src/stores/{your-slug}
   mv config.example.json config.json
   ```
   `config.json` is gitignored so it stays local.
3. **Fill in `config.json`**:
   - `name` — display name shown in the dashboard and used as the Shopify
     vendor on every product the store creates.
   - `slug` — must match the folder name.
   - `envPrefix` — pick a unique prefix per store (e.g. `SHOPIFY_STORE_2`);
     the tool will read `${prefix}_URL`, `${prefix}_CLIENT_ID`, and
     `${prefix}_CLIENT_SECRET` from `.env`.
   - `language` — `"nl"` or `"en"`. Drives Title Case rules, colour
     normalisation (Dutch base list vs. English base list), alt-text format,
     and the option-name translation for Shopify (Color/Size/Design/Material
     vs. Kleur/Maat/Design/Materiaal).
   - `skuPrefix` — two-letter SKU prefix (e.g. `RA`, `LM`). Defaults to `XX`
     if omitted. SKUs are generated as `{prefix}-{6-char random}` and
     deduped within the process.
   - `priceMarkupPercent`, `priceRounding` — optional, see template.
   - `audience` — `{ default, skipDetection }`. Set `skipDetection: true`
     for single-gender stores so the detector is bypassed and `default`
     always wins.
   - `collections.mode` — `"by_audience"` (use `mapping` keyed by audience)
     or `"ai_match"` (Claude picks at most three matching collection
     handles after the per-store collection list is fetched and the
     `blacklist` titles are filtered out).
   - `slack.channelId` — optional Slack channel ID for the supplier-quote
     button.
4. **Write `tone.md`** with the store's voice. The file is loaded verbatim
   as Claude's system prompt for that store.
5. **Add credentials to `.env`**:
   ```
   SHOPIFY_STORE_N_URL=your-store.myshopify.com
   SHOPIFY_STORE_N_CLIENT_ID=...
   SHOPIFY_STORE_N_CLIENT_SECRET=...
   ```
6. **Restart the server.** On boot it preloads each ready store's Shopify
   collection list (used by `ai_match`); the dashboard's refresh button
   next to the store selector lets you re-pull the cache after creating new
   collections in Shopify.

## Adding a store

### 1. Create a custom app in Shopify

For each Shopify store:

1. Go to the [Shopify Dev Dashboard](https://shopify.dev/dashboard) (the
   "Partners" / Dev Dashboard, not the per-store admin).
2. **Create app** → name it e.g. "Ops Dashboard – {store name}".
3. Open the app → **Configuration** → **Admin API integration**. Grant scopes:
   - `write_products`
   - `read_products`
   - `read_orders` *(needed by the local order cache; powers the Finance
     dashboard and the Shopify sync foundation — see "Shopify sync"
     section below)*
   - `read_all_orders` *(optional — only needed if you want order
     history beyond 60 days. The default `read_orders` scope caps
     `/orders.json` to a 60-day rolling window, which is the design
     accepted for this dashboard. See CLAUDE.md → Pending Ideas if you
     ever want to lift the limit.)*
   - `read_fulfillments` *(carrier / tracking / shipment status — the
     `read_orders` scope already implies this on most Shopify plans, but
     enable it explicitly so the cache always has fulfillment data)*
   - `read_inventory` *(needed for `inventory_item.cost`, used as
     unit_cost in the line-items table for COGs and gross profit)*
4. Install the app on the target store.
5. Open the app's **API credentials** (or **Client credentials**) page and copy:
   - **Client ID**
   - **Client secret**
   - The shop URL (`*.myshopify.com`).

### 2. Add credentials to `.env`

Pick a unique prefix per store (e.g. `SHOPIFY_STORE_1`, `SHOPIFY_STORE_2`, …):

```
SHOPIFY_STORE_1_URL=your-store.myshopify.com
SHOPIFY_STORE_1_CLIENT_ID=...
SHOPIFY_STORE_1_CLIENT_SECRET=...
```

The prefix can be anything you want; the tool resolves `${prefix}_URL`,
`${prefix}_CLIENT_ID`, `${prefix}_CLIENT_SECRET`.

### 3. Create the store folder

```bash
cp -R src/stores/example-store src/stores/your-store-slug
cd src/stores/your-store-slug
mv config.example.json config.json
mv tone.example.md tone.md
```

Edit `config.json`:

```json
{
  "name": "Your Store",
  "slug": "your-store-slug",
  "envPrefix": "SHOPIFY_STORE_1",
  "currency": "EUR",
  "priceMarkupPercent": 0,
  "collections": {
    "heren": "heren",
    "dames": "dames",
    "uniseks": ["heren", "dames"]
  }
}
```

`envPrefix` must match the prefix you used in `.env`. `priceMarkupPercent` is
optional — `20` adds 20% on top of the scraped competitor price; leave at `0`
or omit to use the competitor price as-is.

`collections` is optional. When set, products are auto-added to a collection
based on the detected audience in the title (heren / dames / uniseks). Each
key maps to a single handle or an array of handles. Use the same handles
shown in your Shopify admin URLs (`/admin/collections/{handle}`).

- **Custom (manual) collections** are joined via the API.
- **Smart (rule-based) collections** are skipped with a warning — Shopify
  auto-includes products via tag/attribute rules, so the system can't add
  them directly. Either convert the collection to manual, or rely on tag-
  based rules.
- If a handle in `collections` doesn't exist in the store, the upload still
  succeeds — you'll just see a warning in the terminal pointing at the bad
  handle.

Then edit `tone.md` with the voice/style instructions for that store. This
file is loaded verbatim as Claude's system prompt for that store.

### 4. Restart

`config.json` and `tone.md` are gitignored — only the `.example` files are
tracked. Restart the server after adding a new store; the dropdown reflects
folders found at startup.

## Slack Supplier Quote Setup

After a successful batch import, the dashboard exposes a **Quote Supplier in
Slack** button that posts a single message listing every successful product
to a per-store Slack channel — typically the channel where you talk to a
supplier. The button is only enabled when the current store has a channel
configured, the global Slack bot token is set, and at least one product in
the current batch reached the `done` state. Failed products are skipped.

One global Slack bot serves all stores; each store points at its own channel
via `config.json`.

### One-time Slack setup

1. Go to https://api.slack.com/apps → **Create New App** → **From scratch**.
2. Pick a name (e.g. "Ops Dashboard") and a workspace.
3. Open **OAuth & Permissions** → **Scopes** → **Bot Token Scopes** → add
   `chat:write`.
4. Click **Install to Workspace** at the top of the same page and approve.
5. Copy the **Bot User OAuth Token** (starts with `xoxb-…`).
6. Add it to `.env`:

   ```
   SLACK_BOT_TOKEN=xoxb-...
   ```

### Per-store wiring

For each store you want quote-sending for:

1. In Slack, **invite the bot** to the supplier channel:
   `/invite @your-bot-name` (use the app's name from step 2 above).
2. Get the **channel ID** (not the channel name) from the channel's URL —
   it's the part starting with `C…` (or `G…` for private channels), e.g.
   `https://app.slack.com/client/T…/C0AQLFX6H0D` → channel ID is
   `C0AQLFX6H0D`.
3. Add a `slack` block to `src/stores/{slug}/config.json`:

   ```json
   "slack": {
     "channelId": "C0AQLFX6H0D"
   }
   ```

4. Restart the server so `/api/stores` reflects the new `slackConfigured`
   flag.

If the bot isn't invited, the channel ID is wrong, or the scope is missing,
the dashboard surfaces a readable error directly under the button (e.g.
"Bot is not invited to the channel, or channel ID is incorrect"). The
upstream product upload run is unaffected — Slack is purely a follow-up
notification.

## Shopify sync

Direct Shopify API calls don't scale past a few thousand orders, so the
dashboard maintains a local SQLite mirror of every connected store's
orders, fulfillments, and line items at `data/shopify-cache.db`
(gitignored, one file per operator).

The cache is populated by three triggers:

- **First-time bootstrap** — at server startup, any store with zero
  cached orders is bulk-synced automatically (default: last 2 years
  per `SYNC_HISTORY_DAYS`). The dashboard shows a banner with per-store
  progress until everything is ready.
- **15-min scheduler** — every store gets an incremental sync (only
  orders updated since the last successful sync) on a fixed cadence.
- **Manual** — the **sync chip** at the top of the dashboard opens a
  status dropdown with two buttons: **Refresh now** runs incremental
  for every ready store, **Full re-sync** does a fresh bulk
  (overwriting cached rows; takes 5–10 min per store).

Per-store rate limit is 4 calls/sec (well under Shopify's REST 40/sec
limit, leaving headroom for the rest of the dashboard's calls). 429
responses retry up to 3 times with exponential backoff.

### Required Shopify scopes

The custom app per store must grant these in addition to the listing
scopes (see "Adding a store" → step 3):

- `read_orders` — orders + fulfillments + line items, capped to a
  60-day rolling window (Shopify's default). The dashboard's
  `SYNC_HISTORY_DAYS` defaults to 60 to match.
- `read_fulfillments` — usually implied by `read_orders` but listing
  it explicitly avoids surprises on legacy Shopify plans.
- `read_inventory` — `inventory_item.cost` for COGs.
- `read_all_orders` — *optional*; only enable if you want history
  beyond 60 days. See CLAUDE.md → Pending Ideas for the rollout
  steps when you decide to flip this on.

Without these (or if a scope is silently dropped) the sync logs a
401/403 and the chip dot turns red. Reinstall the custom app on the
store after adding scopes, then restart the server so the cached
access token is dropped.

### Endpoints (used by the dashboard chip; also handy for `curl`)

- `GET /api/sync/status` — per-store sync state + order counts
- `POST /api/sync/incremental?store=<slug>` — trigger incremental sync now
- `POST /api/sync/bulk?store=<slug>` — trigger a full re-sync now

The response is fire-and-forget; poll `/api/sync/status` to watch progress.

### Manually wiping the cache

```bash
rm data/shopify-cache.db
npm start   # bootstrap will rebuild from Shopify
```

The DB is reproducible from Shopify, so dropping the file is the
intended recovery path if anything ever looks wrong.

## Project layout

```
ops-dashboard/
├── src/
│   ├── server.js              # Express + SSE
│   ├── public/index.html      # Vanilla JS dashboard
│   ├── modules/
│   │   ├── scraper.js
│   │   ├── content-generator.js
│   │   ├── image-handler.js
│   │   ├── shopify-auth.js          # Client Credentials Grant + per-store token cache
│   │   ├── shopify-uploader.js
│   │   ├── shopify-collections.js   # Per-store collection cache (GraphQL) + refresh
│   │   ├── collection-resolver.js   # by_audience + ai_match collection routing
│   │   ├── slack-notifier.js        # Posts batch quote requests to per-store Slack channels
│   │   └── queue.js
│   └── stores/{slug}/         # Per-store config.json (no secrets) + tone.md
├── output/                    # Per-run image downloads (gitignored, safe to delete)
├── .env / .env.example
├── package.json
├── README.md
└── CLAUDE.md
```

## Notes

- `output/` accumulates downloaded images per run. It is gitignored and safe to
  wipe between runs.
- Variants: `Voltage` is filtered out, `Light Color` is always ordered last.
- All variants of a product share the same image set (no per-variant images, no
  AI image generation).
- If you rotate a Client Secret, update `.env` and restart the server to drop
  the cached access token.
