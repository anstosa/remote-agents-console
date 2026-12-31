import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { ResvgRenderOptions } from '@resvg/resvg-js';
import { validateSvg } from './instance-icon-svg.js';
import { loadInstanceIconSvg } from './instance-icon.js';

const size = 256;
const requireRenderer = createRequire(import.meta.url);
const renderOptions = { font: { loadSystemFonts: false }, logLevel: 'off' } satisfies ResvgRenderOptions;
let cached: { svg: string; png: Buffer } | undefined;

// skip blocking reverse dns while the native binding identifies libc
function loadRenderer(): typeof import('@resvg/resvg-js') {
  const report = process.report as typeof process.report & { excludeNetwork?: boolean };
  const previous = report?.excludeNetwork;
  try {
    // older runtimes retain their existing report behavior
    if (typeof previous === 'boolean') report.excludeNetwork = true;
    // resolve native siblings beside the physical package in symlinked installations
    return requireRenderer(realpathSync.native(requireRenderer.resolve('@resvg/resvg-js'))) as typeof import('@resvg/resvg-js');
  } finally {
    // restore the process setting before returning to request handling
    if (typeof previous === 'boolean') report.excludeNetwork = previous;
  }
}

// rasterize the current server artwork for clients that need a png
export async function loadInstanceIconPng(icon?: string): Promise<Buffer> {
  const svg = await loadInstanceIconSvg(icon);
  // reuse the last render while the source bytes match
  if (cached?.svg === svg) return cached.png;
  try {
    validateSvg(svg);
    // load commonjs exports lazily without esm named-export inference
    const { Resvg } = loadRenderer();
    // resolve root offsets and percentage dimensions as standalone artwork
    const normalized = new Resvg(svg, renderOptions).toString();
    const root = normalized.slice(0, normalized.indexOf('>'));
    const width = Number(/\swidth="([^"]+)"/u.exec(root)?.[1]);
    const height = Number(/\sheight="([^"]+)"/u.exec(root)?.[1]);
    // use the exact viewport instead of the renderer's rounded getters
    if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) throw new Error('invalid icon viewport');
    // fit the source viewport inside a fixed transparent square
    const bounded = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${width} ${height}">${normalized}</svg>`;
    const png = new Resvg(bounded, renderOptions).render().asPng();
    cached = { svg, png };
    return png;
  } catch (cause) {
    throw new Error('icon unavailable', { cause });
  }
}
