import * as cheerio from 'cheerio';
import { request } from 'undici';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0 Safari/537.36 OpsDashboard/0.1';

const VOLTAGE_RE = /^voltage$/i;
const LIGHT_COLOR_RE = /light\s*colou?r/i;

export async function scrapeProduct(url) {
  const u = new URL(url);
  const handleMatch = u.pathname.match(/\/products\/([^/?#]+)/);
  if (handleMatch) {
    try {
      const shopifyProduct = await fetchShopifyJson(u, handleMatch[1]);
      if (shopifyProduct) return normalizeShopify(shopifyProduct, url);
    } catch {
      // fall through to HTML
    }
  }
  return await scrapeHtml(url);
}

async function fetchShopifyJson(u, handle) {
  const jsonUrl = `${u.origin}${u.pathname.replace(/\/products\/[^/?#]+.*$/, `/products/${handle}.json`)}`;
  const res = await request(jsonUrl, { headers: baseHeaders() });
  if (res.statusCode !== 200) return null;
  const ct = String(res.headers['content-type'] || '');
  if (!ct.includes('json')) {
    res.body.dump?.();
    return null;
  }
  const body = await res.body.json();
  return body && body.product ? body.product : null;
}

function normalizeShopify(p, sourceUrl) {
  const sourceOptions = Array.isArray(p.options) ? p.options : [];

  const variants = (p.variants || []).map((v) => {
    const optionValues = {};
    for (const o of sourceOptions) {
      if (VOLTAGE_RE.test(o.name)) continue;
      const pos = o.position ?? 1;
      const val = v[`option${pos}`];
      if (val == null || val === 'Default Title') continue;
      optionValues[o.name] = val;
    }
    return {
      id: v.id ?? null,
      optionValues,
      price: toNumber(v.price),
      sku: v.sku || null,
      available: v.available !== false,
    };
  });

  const filteredOptions = sourceOptions
    .filter((o) => !VOLTAGE_RE.test(o.name))
    .map((o) => ({ name: o.name, values: Array.isArray(o.values) ? [...o.values] : [] }))
    .filter((o) => !(o.values.length === 1 && o.values[0] === 'Default Title'));

  const orderedOptions = orderOptions(filteredOptions);

  const images = (p.images || [])
    .map((im) => ({
      url: im.src,
      alt: im.alt || null,
      variantIds: Array.isArray(im.variant_ids) ? im.variant_ids : [],
    }))
    .filter((im) => !!im.url);

  const prices = variants.map((v) => v.price).filter((n) => Number.isFinite(n));
  const price = prices.length ? Math.min(...prices) : null;

  return {
    sourceUrl,
    title: String(p.title || '').trim(),
    descriptionHtml: p.body_html || '',
    vendor: p.vendor || null,
    price,
    images,
    options: orderedOptions,
    variants,
    raw: { source: 'shopify-json' },
  };
}

function orderOptions(options) {
  const lightColor = options.filter((o) => LIGHT_COLOR_RE.test(o.name));
  const rest = options.filter((o) => !LIGHT_COLOR_RE.test(o.name));
  return [...rest, ...lightColor];
}

async function scrapeHtml(url) {
  const res = await request(url, { headers: baseHeaders() });
  if (res.statusCode >= 400) {
    throw new Error(`HTTP ${res.statusCode} fetching ${url}`);
  }
  const html = await res.body.text();
  const $ = cheerio.load(html);

  const ld = findJsonLdProduct($);
  if (ld) return normalizeJsonLd(ld, url);

  const title =
    $('meta[property="og:title"]').attr('content') ||
    $('title').first().text().trim();
  if (!title) {
    throw new Error(`Could not extract product info from ${url}`);
  }
  const ogImage = $('meta[property="og:image"]').attr('content');
  const description =
    $('meta[property="og:description"]').attr('content') ||
    $('meta[name="description"]').attr('content') ||
    '';
  const priceRaw =
    $('meta[property="product:price:amount"]').attr('content') ||
    $('meta[property="og:price:amount"]').attr('content');
  const price = toNumber(priceRaw);

  return {
    sourceUrl: url,
    title,
    descriptionHtml: description,
    vendor: null,
    price,
    images: ogImage ? [{ url: ogImage, alt: null, variantIds: [] }] : [],
    options: [],
    variants: [{ id: null, optionValues: {}, price, sku: null, available: true }],
    raw: { source: 'html-fallback' },
  };
}

function findJsonLdProduct($) {
  for (const el of $('script[type="application/ld+json"]').toArray()) {
    let data;
    try {
      data = JSON.parse($(el).text());
    } catch {
      continue;
    }
    const items = Array.isArray(data) ? data : [data];
    for (const it of items) {
      const found = matchProduct(it);
      if (found) return found;
    }
  }
  return null;
}

function matchProduct(node) {
  if (!node || typeof node !== 'object') return null;
  const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
  if (types.includes('Product')) return node;
  if (Array.isArray(node['@graph'])) {
    for (const g of node['@graph']) {
      const found = matchProduct(g);
      if (found) return found;
    }
  }
  return null;
}

function normalizeJsonLd(p, sourceUrl) {
  const images = []
    .concat(p.image || [])
    .map((im) =>
      typeof im === 'string'
        ? { url: im, alt: null, variantIds: [] }
        : { url: im.url, alt: im.caption || null, variantIds: [] },
    )
    .filter((im) => im && im.url);

  const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
  const price = offer ? toNumber(offer.price ?? offer.lowPrice) : null;
  const vendor =
    p.brand && typeof p.brand === 'object' ? p.brand.name || null : p.brand || null;

  return {
    sourceUrl,
    title: String(p.name || '').trim(),
    descriptionHtml: p.description || '',
    vendor,
    price,
    images,
    options: [],
    variants: [
      { id: null, optionValues: {}, price, sku: p.sku || null, available: true },
    ],
    raw: { source: 'json-ld' },
  };
}

function toNumber(v) {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/[^\d.,-]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function baseHeaders() {
  return {
    'user-agent': UA,
    accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };
}
