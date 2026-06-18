# Ops Dashboard — Project Context

## Project doel
Multi-store Shopify product import tool voor dropshipping ondernemer met 4+ fashion/lifestyle stores.
Voor: Stan Hendrix (operator, niet developer).
Stack: Node.js + Express + vanilla JS frontend + Anthropic API + Shopify API + Slack API + sharp.

## Architectuur
- `src/server.js` — Express + SSE op port 3002
- `src/public/index.html` — single-page UI (macOS-stijl, dark mode auto)
- `src/modules/` — scraper, content-generator, image-handler, image-resizer, shopify-uploader, shopify-auth, shopify-collections, slack-notifier, collection-resolver, type-detector, variant-translator, run-tracker, run-history, queue, normalizer
- `src/stores/{slug}/` — per-store config.json + tone.md
- `src/utils/` — priceRounding, api-pricing
- `data/run-history.json` — persistente run-log (gitignored)

## Stores
<!-- AUTO-START:stores -->
| Store | Slug | Lang | SKU | Audience | Collections | Sizing | Image | Slack |
|---|---|---|---|---|---|---|---|---|
| Clément Paris | `clement-paris` | fr | `CP-…` | detect | ai_match | passthrough | 1200×1200 | ⏳ pending |
| Luna Mae | `luna-mae` | en | `LM-…` | women (skip detect) | ai_match | uk_au_with_letter | 960×1200 | ✓ configured |
| Monta Living | `monta-living` | nl | `ML-…` | detect | ai_match | passthrough | no resize | ⏳ pending |
| Refined Amsterdam | `refined-amsterdam` | nl | `RA-…` | detect | gender_plus_ai_match | passthrough | 1200×1200 | ✓ configured |
| Viva Fashion | `viva-fashion` | en | `VF-…` | detect | gender_plus_ai_match | passthrough | 1200×1200 | ⏳ pending |
<!-- AUTO-END:stores -->

## Belangrijke design-keuzes
- **Multi-language support** (NL/EN/FR) — bron-talen worden door AI vertaald naar store-taal, geen hardcoded mappings
- **Type-detection met AI-fallback** — keyword-mapping eerst, AI als fallback voor onbekende termen, hard default per taal als laatste vangnet
- **Collection-modes per store**: `by_audience` (legacy), `ai_match` (Luna Mae, Clément Paris — AI matcht producttype tegen Shopify collection-lijst), `gender_plus_ai_match` (Refined, Viva — gender-handles + AI producttype-handles, max 3)
- **Image resize centered crop** per store-resolutie (1200x1200 standaard, Luna Mae 960x1200 portrait)
- **Live current-run monitor** in stats-widget — Duration / Products N/M / API cost / Cost per product, live timer + cost-update SSE events
- **Originality enforcement** in description AI-prompts — geen 5+ word sequences uit bron-tekst
- **Per-language Title Case rules** — `dutch_smart` (Refined), `english_smart` (Luna Mae), `strict_capitalize_all` (Viva), `french_standard` (Clément)
- **Bullet style per store** — `markdown_asterisk` (Refined, Luna Mae) of `unicode_dot` (Viva, Clément Paris)
- **Slack quote** met @-mention naar Stan en clickable launch sheet link, per-store channel
- **Variant-translator** met in-memory cache zodat dezelfde palette over meerdere products maar één AI-call kost
- **Cost tracking per run** via onUsage callback chain → run-tracker → run-history `costUSD` + `tokens`
- **Tone.md getracked** in git (geen secrets), `config.json` ook (envPrefix mapping is operator-specifiek maar niet geheim)

## AI Lister (Monta Living)
**Status**: Fase 3 complete (UI met live progress cards in dashboard).
**Path**: [src/modules/ai-lister/](src/modules/ai-lister/) — README.md beschrijft de modules. Orchestrator zit in [pipeline.js](src/modules/ai-lister/pipeline.js).
**Pipeline**: scrape (Playwright + Claude Sonnet 4.6) → reference download → primary-color validation (sharp) → content (2× Claude Sonnet 4.6) → product analysis (1× Claude Sonnet 4.6 per color, safe mode — extracts shape/materials/proportions) → images (4× OpenAI `gpt-image-2` per colour, sequential-then-parallel: hero_on first as anchor, then hero_off + close_up + lifestyle in parallel using hero_on output as reference) → upload to Shopify (draft, Monta Living = `SHOPIFY_STORE_5_*`).
**AI calls per product**: 3-4 Claude (extraction + content + lamp description + product analysis per color) + 4 image edits per colour × N colours.
**Vendor + opt-in flag**: in `src/stores/monta-living/config.json` (`vendor: "Monta Living"`, `aiListingEnabled: true`). Bestaande Lister blijft `listingEnabled: false` voor deze store.
**Endpoints**:
  - `POST /api/ai-lister/run` — body `{ url }`. Validates url + store flag + creds, returns `{ runId, status: 'started' }`. 409 als er al een run loopt.
  - `GET  /api/ai-lister/run/:runId/stream` — SSE met events `step` / `progress` / `image` / `complete` / `error`. Replay van gebufferde events bij late connect.
  - `GET  /api/ai-lister/run/:runId/status` — polling fallback (zelfde info, geen stream).
  - `GET  /api/ai-lister/status` — health check (`openaiConfigured`, `anthropicConfigured`, `monta_living_credentials`, `storeEnabled`, `inFlight`).
  - `GET  /api/ai-lister/output/:runId/:filename` — static file serving voor de gegenereerde images (zo kan de browser thumbnails laden zodra ze klaar zijn).
**UI**: sidebar tab "AI Lister" (Lucide sparkles icon) tussen Lister en Finance, hash route `#ai-lister`. View bevat:
  - Health-dot + tooltip die toont welke env-keys / credentials / store-flag ontbreken.
  - URL textarea + Start-knop (disabled tot URL valid + alle health-flags groen).
  - 4 step-cards (Scrape / Content / Images / Upload) die live updaten via één `EventSource` subscription. State badge per card (Waiting / In progress / Done / Error / Skipped).
  - Per kleur × type een 96px thumbnail in de Images-card; verschijnen real-time naarmate `image` events binnenkomen.
  - "Open in Shopify admin →" link in de Upload-card zodra de draft is aangemaakt.
  - Try-again knop bij error of na completion.
**Concurrency**: 1 run tegelijk, in-memory state (`aiListerRuns` Map + `aiListerInFlight` flag in server.js). Run-record blijft 30 min bewaard na completion. Browser sluit z'n SSE-stream automatisch bij navigatie weg of `beforeunload`.
**Smoke-tests**:
  - `node scripts/test-ai-lister.mjs` — Phase 1, geen Shopify upload, ~1 image.
  - `node scripts/test-ai-lister-api.mjs` — Phase 2, full HTTP + SSE end-to-end, **wel** Shopify upload (draft).
  - Browser: open `http://localhost:3002/#ai-lister`, paste een URL, klik Start.
**Pending**: Fase 4 (bulk URLs + run history). Tot dan: 1 URL per run, geen persistent run-archive.

## Wat NIET aanraken
- **Geen AI-image generation in de bestaande Lister** — geparkeerd, te duur en te complex voor de andere stores. AI Lister hierboven is een aparte module, alleen voor Monta Living, opt-in via `aiListingEnabled`.
- **Geen multi-user / hosting** — single-user op localhost is voldoende voor nu.
- **Geen hardcoded color/variant-name mappings** — gebruik AI-translate (de oude maps zijn verwijderd).
- **Geen Shopify Category-ID koppeling** — handmatig "suggested category" aanklikken in Shopify admin volstaat.
- **Refined Amsterdam gedrag niet breken** bij multi-language uitbreidingen — altijd backward-compat verifieren.
- **Sizing mapping (UK/AU "10 (M)" voor Luna Mae)** — blijft hardcoded per-store regel, geen vertaling.
- **Slack channelId per store + envPrefix in config.json** — non-secret maar operator-specifiek; `.env` houdt de echte secrets.

## Pending Ideas
- Supply Chain module (placeholder in sidebar)
- Desktop notifications bij run-completion
- CSV export run-history
- Image quality validation (te kleine images afkeuren)
- Auto-cleanup van `output/` folder na X dagen
- Per-store cost-per-product budget alert
- **`read_all_orders` scope upgrade** — currently using 60-day rolling window (Shopify's `read_orders` default). `read_all_orders` requires app re-install + Shopify approval voor public apps; voor custom apps geïnstalleerd door de merchant zelf is approval auto-granted. Park until needed (Finance + Supply Chain views werken voor nu prima met 60d). Bij activeren: bump `SYNC_HISTORY_DAYS` in `.env`, re-install app op elke store, server restart, `rm data/shopify-cache.db`. Code-pointer: [src/modules/sync/shopify-sync.js → defaultHistoryDays()](src/modules/sync/shopify-sync.js).
- **ParcelWill API integration** — Supply Chain dashboard draait nu op een tijd-gebaseerde heuristiek (info_received <2d / in_transit 2-14d / delivered >14d) omdat 100% van de fulfillments `shipment_status=null` heeft (manual upload + tracking_company "Other"). ParcelWill schrijft géén per-order metafields die we kunnen lezen — dus voor échte carrier-checkpoints moet z'n eigen API aangeroepen worden. Per-store API keys placeholders staan al in `.env.example` (`{envPrefix}_PARCELWILL_API_KEY`), en [src/modules/parcelwill.js](src/modules/parcelwill.js) heeft de exacte integration recipe in z'n header. Bij activeren: keys invullen in `.env`, `getLastCheckpoint()` body vervangen door echte call (docs.parcelpanel.com, POST /api/v2/track/get), en in `supply-chain-aggregator.js → fetchStore()` voor elke order met tracking de checkpoint folden in `determineStatus()` Layer 1. Layer 2 heuristiek blijft dan fallback voor stores zonder ParcelWill key.

## Communicatie-voorkeuren (voor toekomstige AI-sessies)
- Nederlands antwoorden
- Concrete stap-voor-stap instructies (één tegelijk bij multi-step terminal commands)
- Multiple choice questions bij keuzes
- Pragmatisch over operator-decisies (geen over-engineering)
- Eerlijk over voor- en nadelen voor beslissingen worden genomen
- Tone: warm maar to-the-point, niet bullet-overloaded

## Hoe te runnen
1. `cd /Users/stanhendrix/business-projects/ops-dashboard`
2. `npm start`
3. Open `http://localhost:3002`

Bij issues:
- Check terminal-log voor `[collections] Loaded` regels (alle stores moeten geladen zijn)
- Check `.env` heeft alle `SHOPIFY_STORE_N_*` variabelen + `ANTHROPIC_API_KEY` + `SLACK_BOT_TOKEN`
- Check `data/run-history.json` bestaat (wordt automatisch aangemaakt bij eerste run)
- Zoek in terminal naar `[collections] Skipping` voor missing-env diagnose

## Recent Commits
<!-- AUTO-START:recent-commits -->
- `565c5b7` — fix(automations): suppress link unfurls in Slack broadcasts
- `697ae60` — fix(automations): Delayed Orders Alert polish + clickable order numbers
- `03e9734` — feat(automations): per-store routing for Delayed Orders Alert
- `7d13c4e` — feat(automations): Delayed Orders Alert handler
- `97de719` — fix(supply-chain): hide stores without a Parcel Panel API key
- `f7c6261` — feat(home,team): Hubstaff payroll + premium Home dashboard
- `2415d96` — feat(settings): user management + per-user permissions + owner role
- `1a43212` — feat(ui): mobile-responsive layout with hamburger drawer
- `6d0f299` — feat(supabase): complete migration - sync, aggregators, refunds, 120d window
- `86b0fc1` — feat(supply-chain): hide stores without Parcel Panel, styling updates, channel multi-select
- `95dbb24` — feat(automations): add automations module with Zoom, Slack, channel selector, and per-channel user tagging
- `31c94b8` — feat(auth): add Supabase auth with login page, roles, and tab locking
- `1e4db35` — feat(supabase): add @supabase/supabase-js client + env config
- `8ad9c69` — feat(ai-lister): Gemini Nano Banana 2 image gen + preprocessing pipeline
- `31e04d4` — fix(ai-lister): use original variant name in hero color prompts
- `5978ff6` — feat(ai-lister): cost/duration widget + specs block + hide SEO meta
- `7b673e4` — fix(ai-lister): runtime behavior parity with standalone pipeline
- `33a56ba` — test(ai-lister): runtime parity verifier vs standalone pipeline
- `0a5ec5b` — fix(ai-lister): align reference-sort with source pipeline
- `b697a0a` — fix(ai-lister): SSE auto-reconnect + stale watchdog + loading shimmer
<!-- AUTO-END:recent-commits -->
