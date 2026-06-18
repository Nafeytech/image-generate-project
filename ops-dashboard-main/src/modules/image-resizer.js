// Per-store image resizer. Takes a downloaded buffer plus a target shape
// from storeConfig.imageResize ({ width, height, strategy }) and returns
// a new buffer at exactly width × height pixels.
//
// Only "centered_crop" is implemented today: sharp's fit:'cover' +
// position:'center' does the right thing — cropping the longer side
// equally on both edges before scaling to the exact output box.
//
// Format is preserved when possible (PNG → PNG, GIF → GIF) so the SEO
// filename's extension stays accurate. Anything else (JPEG, WebP, AVIF,
// or unrecognised types) round-trips as JPEG q90.

import sharp from 'sharp';

export async function resizeImage(buffer, options) {
  const cfg = options || {};
  const width = Number(cfg.width);
  const height = Number(cfg.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(
      `imageResize requires positive integer width + height; got ${JSON.stringify({ width, height })}`,
    );
  }
  const strategy = cfg.strategy || 'centered_crop';
  if (strategy !== 'centered_crop') {
    console.warn(
      `[image-resize] Unknown strategy '${strategy}' — falling back to centered_crop`,
    );
  }

  const meta = await sharp(buffer).metadata();
  const pipeline = sharp(buffer).resize(width, height, {
    fit: 'cover',
    position: 'center',
  });

  let outBuffer;
  switch (meta.format) {
    case 'png':
      outBuffer = await pipeline.png().toBuffer();
      break;
    case 'gif':
      outBuffer = await pipeline.gif().toBuffer();
      break;
    case 'webp':
      outBuffer = await pipeline.webp({ quality: 90 }).toBuffer();
      break;
    case 'avif':
      outBuffer = await pipeline.avif({ quality: 90 }).toBuffer();
      break;
    default:
      outBuffer = await pipeline.jpeg({ quality: 90 }).toBuffer();
  }

  return {
    buffer: outBuffer,
    sourceWidth: meta.width || null,
    sourceHeight: meta.height || null,
    targetWidth: width,
    targetHeight: height,
    format: meta.format || 'jpeg',
  };
}
