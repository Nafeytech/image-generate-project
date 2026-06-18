// Phase 2 end-to-end test for the AI Lister HTTP layer.
//
// Walks through:
//   1. GET  /api/ai-lister/status              — health / readiness
//   2. POST /api/ai-lister/run                  — start a pipeline run
//   3. GET  /api/ai-lister/run/:runId/stream    — subscribe to SSE
//   4. (terminal events: complete or error)     — print summary, exit
//
// Unlike the Phase-1 smoke test, this DOES upload a draft to Shopify
// (Monta Living). The product lands as `status: draft` so it's never
// public — but you'll see it in the admin and may want to clean up
// after testing.
//
// Run with:
//   # terminal 1: server
//   npm start
//
//   # terminal 2: test
//   node scripts/test-ai-lister-api.mjs
//
// Optional env:
//   AI_LISTER_TEST_URL   — override the test product URL
//   AI_LISTER_BASE       — override the dashboard base URL (default http://localhost:3002)

const BASE = process.env.AI_LISTER_BASE || "http://localhost:3002";
const TEST_URL =
  process.env.AI_LISTER_TEST_URL ||
  "https://lassonliving.com/collections/indoor/products/japanese-minimalist-wooden-pleated-fabric-led-table-lamp-1-light";

function fmt(d = new Date()) {
  return d.toISOString().slice(11, 23);
}

function log(label, ...rest) {
  console.log(`[${fmt()}] ${label}`, ...rest);
}

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.text();
  try { return { status: res.status, json: JSON.parse(body) }; }
  catch { return { status: res.status, json: null, body }; }
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  try { return { status: res.status, json: JSON.parse(body) }; }
  catch { return { status: res.status, json: null, body }; }
}

// SSE consumer: opens the stream and yields parsed event payloads.
async function* readSse(url) {
  const res = await fetch(url, { headers: { Accept: "text/event-stream" } });
  if (!res.ok) throw new Error(`SSE connect failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    // SSE messages are separated by blank lines; each line within a
    // message can be `data: …`, `event: …`, etc. We only look at data.
    let idx;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLines = block
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6));
      if (dataLines.length === 0) continue;
      try {
        yield JSON.parse(dataLines.join("\n"));
      } catch (err) {
        log("WARN: malformed SSE chunk", err.message);
      }
    }
  }
}

(async () => {
  log("AI Lister Phase 2 API test");
  log(`base: ${BASE}`);
  log(`url:  ${TEST_URL}`);

  // 1. Health check ----------------------------------------------------------
  const health = await getJson(`${BASE}/api/ai-lister/status?storeSlug=my-shopify-store`);
  if (health.status !== 200) {
    console.error(`health check failed: HTTP ${health.status}`, health.json || health.body);
    process.exit(1);
  }
  log("STATUS:", JSON.stringify(health.json));
  if (!health.json.openaiConfigured || !health.json.anthropicConfigured) {
    console.error("FATAL: API keys not configured. Add OPENAI_API_KEY + ANTHROPIC_API_KEY to .env");
    process.exit(1);
  }
  if (!health.json.storeCredentials) {
    console.error(`FATAL: Shopify creds missing for '${health.json.storeSlug}' (env-prefix vars in .env)`);
    process.exit(1);
  }
  if (!health.json.storeEnabled) {
    console.error("FATAL: aiListingEnabled is not true in src/stores/my-shopify-store/config.json");
    process.exit(1);
  }
  if (health.json.inFlight) {
    console.error(`FATAL: another run is in flight: ${health.json.inFlight}`);
    process.exit(1);
  }

  // 2. Start a run -----------------------------------------------------------
  log("POST /api/ai-lister/run …");
  const start = await postJson(`${BASE}/api/ai-lister/run`, { url: TEST_URL, storeSlug: "my-shopify-store" });
  if (start.status !== 200 || !start.json.ok) {
    console.error(`start failed: HTTP ${start.status}`, start.json || start.body);
    process.exit(1);
  }
  const runId = start.json.runId;
  log(`runId: ${runId}`);

  // 3. Stream SSE ------------------------------------------------------------
  log(`subscribing to /api/ai-lister/run/${runId}/stream …`);
  let imageCount = 0;
  let result = null;
  let errored = null;
  let last = Date.now();
  for await (const event of readSse(`${BASE}/api/ai-lister/run/${runId}/stream`)) {
    const gap = ((Date.now() - last) / 1000).toFixed(1);
    last = Date.now();
    switch (event.type) {
      case "step":
        log(`STEP ${event.step} → ${event.status}${event.message ? ` (${event.message})` : ""}${event.data?.title ? ` — ${event.data.title}` : ""}  +${gap}s`);
        break;
      case "progress":
        log(`  · progress ${event.step}: ${event.detail || event.message || ""}`);
        break;
      case "image":
        imageCount++;
        if (event.error) {
          log(`  ✗ image ${event.color}/${event.imageType}: ${event.error}`);
        } else {
          log(`  ✓ image ${event.color}/${event.imageType} → ${event.filename || "(no filename)"} (#${imageCount})`);
        }
        break;
      case "complete":
        result = { shopify: event.shopify, outputDir: event.outputDir };
        log(`COMPLETE → Shopify ${event.shopify?.id || "(skipped)"} | output ${event.outputDir}`);
        break;
      case "error":
        errored = event;
        log(`ERROR (${event.step}): ${event.error}`);
        break;
      default:
        log("?", JSON.stringify(event));
    }
  }

  // 4. Final status check ----------------------------------------------------
  const status = await getJson(`${BASE}/api/ai-lister/run/${runId}/status`);
  log("FINAL STATUS:", JSON.stringify(status.json));

  if (errored) {
    console.error(`\nFAIL — pipeline errored at ${errored.step}: ${errored.error}`);
    process.exit(1);
  }
  if (!result) {
    console.error("\nFAIL — stream ended without a complete event");
    process.exit(1);
  }

  log(`\nOK — ${imageCount} image events, draft ${result.shopify?.id || "(no upload)"}`);
  if (result.shopify?.admin_url) {
    log(`Shopify admin: ${result.shopify.admin_url}`);
  }
  log(`Output: ${result.outputDir}`);
})().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
