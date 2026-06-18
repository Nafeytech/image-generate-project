import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import slugify from 'slugify';

import { resizeImage } from './image-resizer.js';

const OUTPUT_DIR = path.resolve(process.cwd(), 'output');

const EXT_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

const FORMAT_TO_EXT = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  avif: 'avif',
};

export function slugifyTitle(title, max = 60) {
  let s = slugify(String(title || ''), { lower: true, strict: true });
  if (s.length > max) s = s.slice(0, max).replace(/-+$/, '');
  return s || 'product';
}

export async function downloadAndRenameImages({
  images, title, runId, storeConfig,
}) {
  if (!Array.isArray(images) || images.length === 0) return [];
  if (!runId) throw new Error('downloadAndRenameImages: runId is required');

  const dir = path.join(OUTPUT_DIR, runId, 'images');
  await mkdir(dir, { recursive: true });

  const slug = slugifyTitle(title);
  const resizeCfg = storeConfig?.imageResize;
  const resizeEnabled = !!resizeCfg?.enabled;
  const storeSlug = storeConfig?.slug || '?';
  const resizeStartTotal = Date.now();

  const results = [];

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || !img.url) continue;
    const { buffer: rawBuffer, contentType } = await fetchImage(img.url);

    let buffer = rawBuffer;
    let extFromFormat = null;

    if (resizeEnabled) {
      const t0 = Date.now();
      try {
        const resized = await resizeImage(rawBuffer, resizeCfg);
        buffer = resized.buffer;
        extFromFormat = FORMAT_TO_EXT[resized.format] || null;
        const dt = Date.now() - t0;
        if (
          resized.sourceWidth === resized.targetWidth &&
          resized.sourceHeight === resized.targetHeight
        ) {
          console.log(
            `[image-resize] ${storeSlug}: skip image ${i + 1} — already ${resized.targetWidth}x${resized.targetHeight} (${dt}ms)`,
          );
        } else {
          console.log(
            `[image-resize] ${storeSlug}: resized image ${i + 1} from ${resized.sourceWidth}x${resized.sourceHeight} to ${resized.targetWidth}x${resized.targetHeight} (${resizeCfg.strategy || 'centered_crop'}, ${dt}ms)`,
          );
        }
      } catch (err) {
        console.warn(
          `[image-resize] ${storeSlug}: resize failed for image ${i + 1} — passing through original (${err.message})`,
        );
        buffer = rawBuffer;
      }
    }

    const ext = extFromFormat || pickExt(contentType, img.url);
    const filename = `${slug}-${i + 1}.${ext}`;
    const localPath = path.join(dir, filename);
    await writeFile(localPath, buffer);
    results.push({
      localPath,
      filename,
      contentType: contentType || `image/${ext}`,
      bytes: buffer.length,
      sourceUrl: img.url,
      alt: img.alt || null,
      sourceVariantIds: Array.isArray(img.variantIds) ? img.variantIds : [],
    });
  }

  if (resizeEnabled && results.length) {
    console.log(
      `[image-resize] ${storeSlug}: total ${results.length} image(s) processed in ${Date.now() - resizeStartTotal}ms`,
    );
  } else if (!resizeEnabled && results.length && storeConfig) {
    console.log(`[image-resize] ${storeSlug}: disabled — passthrough`);
  }

  return results;
}

async function fetchImage(url) {
  const res = await fetch(url, {
    headers: {
      'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 OpsDashboard/0.1',
      accept: 'image/*,*/*;q=0.8',
    },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`Failed to download image ${url}: HTTP ${res.status}`);
  }
  const contentType = String(res.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType };
}

function pickExt(contentType, url) {
  if (EXT_BY_TYPE[contentType]) return EXT_BY_TYPE[contentType];
  const cleanPath = String(url).split('?')[0].split('#')[0];
  const m = cleanPath.match(/\.([a-z0-9]{2,5})$/i);
  if (m) return m[1].toLowerCase();
  return 'jpg';
}
