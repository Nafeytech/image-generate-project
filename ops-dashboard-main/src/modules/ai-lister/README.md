# AI Lister — Phase 1

AI-powered product-listing pipeline for **Monta Living** (lamps).
Migrated from `automations/lamp-listing-pipeline` and adapted to the
ops-dashboard module layout. Functionally identical to the source —
same models, same prompts, same multi-reference image technique.

## Modules

| File | Purpose |
|---|---|
| `scraper.js` | Playwright + Claude Sonnet 4.6 — extract product data + reference images from a competitor URL. |
| `content-generator.js` | Two Claude calls: `generateContent` (title, description_html, SEO meta, specs) + `generateLampDescription` (visual blurb for image prompts). |
| `image-generator.js` | OpenAI `gpt-image-2` `images.edit` — produces 4 images per color (`hero_on`, `hero_off`, `close_up`, `lifestyle`) using the multi-reference + style-anchor technique. |
| `shopify-uploader.js` | Creates a draft product on Monta Living (`SHOPIFY_STORE_5`) with the generated content + images. Reads `vendor` from `src/stores/monta-living/config.json`. |
| `prompts/content-templates.js` | Three Claude system prompts (extraction, content generation, lamp description). |
| `prompts/image-templates.js` | Four image prompts (hero_on, hero_off, close_up, lifestyle) + image config. |

## Required env vars

```
ANTHROPIC_API_KEY=sk-ant-…       # already used by the rest of ops-dashboard
OPENAI_API_KEY=sk-…              # NEW for AI Lister
SHOPIFY_STORE_5_URL=…            # already used by sync foundation
SHOPIFY_STORE_5_CLIENT_ID=…
SHOPIFY_STORE_5_CLIENT_SECRET=…
```

The Shopify Client Credentials Grant flow is the same one the
existing sync uses — credentials are reused, not duplicated.

## Test

```
npm install
npx playwright install chromium
node scripts/test-ai-lister.mjs
```

The smoke test scrapes a sample lamp URL, runs both Claude calls, and
generates ONE image (hero_on, first color) so you pay for exactly one
OpenAI image call. **Shopify upload is intentionally skipped** in this
test — Phase 2 will wire it into a proper API endpoint.

Output lands in `data/ai-lister-runs/test-{timestamp}/`.

## Status

| Phase | Description | Status |
|---|---|---|
| 1 | Module migration + smoke test | **complete** |
| 2 | API endpoints (scrape / generate / upload) | pending |
| 3 | UI tab in the dashboard | pending |
| 4 | Bulk runs + history | pending |

## What this module does NOT do (yet)

- No HTTP endpoints — server.js is untouched in Phase 1.
- No UI — `index.html` is untouched in Phase 1.
- No DB schema — `data/shopify-cache.db` is untouched.
- No multi-store support — single-store token cache, `SHOPIFY_STORE_5_*`
  hardcoded. Generalizing to other stores is a Phase 4 concern.
- No bulk pipeline — one URL at a time.
- The `LIGHT_COLOURS` variant axis in `shopify-uploader.js` is
  hardcoded for lamps. Other product types will need a configurable
  variant axis (likely a future field on `monta-living/config.json`).
