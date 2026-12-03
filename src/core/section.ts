import type { OctreeVolume } from './octree';
import type { MaterialDef, SliceAxis } from './types';

/**
 * Layered cross-section rendering (observation only — never mutates the volume).
 *
 * The section is an S×S raster of the REAL material ids on one integer layer
 * along `axis` at coordinate `layer`. Pixel mapping (documented and tested):
 *
 *   axis 'y' (horizontal slice, plane XZ): canvas u(left→right) = x ascending,
 *       canvas v(top→bottom)           = z descending (+Z at top).
 *   axis 'z' (front slice, plane XY):    u = x ascending,
 *       v(top→bottom) = y descending (+Y at top, i.e. world-up is canvas-up).
 *   axis 'x' (side slice, plane YZ):     u = y ascending,
 *       v(top→bottom) = z descending (+Z at top).
 *
 * Empty cells are painted the background colour; every material id uses its
 * table RGB. The returned RGBA buffer can be putImageData onto an offscreen
 * canvas and scaled with nearest-neighbour filtering.
 */

export const SECTION_BG: [number, number, number] = [13, 18, 28];
export const SECTION_GRID: [number, number, number] = [38, 48, 68];

/**
 * Optional bake overlay for the section raster. Air cells show their actual
 * (non-negative) field L directly; solid cells inside the analysis box use a
 * derived tint from their air neighbours (black when they have none). This is
 * a section-only visualisation — confirmed face colours live on real exposed
 * faces, not on the cutting plane.
 */
export interface SectionBakeSource {
  isInBox(cell: [number, number, number]): boolean;
  /** Field L for an in-box air cell, per channel (values may exceed 1). */
  airL(cell: [number, number, number]): [number, number, number] | null;
  /** Derived 0..1 RGB for an in-box solid cell; null = black (no air neighbour). */
  solidTint(cell: [number, number, number]): [number, number, number] | null;
}

export interface SectionImage {
  size: number;
  axis: SliceAxis;
  layer: number;
  /** S*S*4 RGBA bytes in canvas pixel order (row 0 = top). */
  rgba: Uint8ClampedArray;
  /** Material id per pixel in the same order (0 = empty). */
  cellIds: Uint8Array;
  buildMs: number;
  /** Coordinate of the cell at pixel (u, v). */
  coordAtPixel(u: number, v: number): [number, number, number];
}

export function buildSectionImage(
  vol: OctreeVolume,
  axis: SliceAxis,
  layer: number,
  materials: MaterialDef[],
  bake?: SectionBakeSource | null,
): SectionImage {
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const S = vol.size;
  const O = S / 2; // min coordinate
  const rgbById = new Map<number, [number, number, number]>();
  for (const m of materials) rgbById.set(m.id, m.rgb);

  const rgba = new Uint8ClampedArray(S * S * 4);
  const cellIds = new Uint8Array(S * S);

  const coordAtPixel = (u: number, v: number): [number, number, number] => {
    // u, v are pixel indices 0..S-1.
    if (axis === 'y') {
      const x = u - O;
      const z = O - 1 - v; // v=0 top -> z = O-1 = S/2-1 (max)
      return [x, layer, z];
    }
    if (axis === 'z') {
      const x = u - O;
      const y = O - 1 - v;
      return [x, y, layer];
    }
    // axis 'x': plane YZ
    const y = u - O;
    const z = O - 1 - v;
    return [layer, y, z];
  };

  for (let v = 0; v < S; v++) {
    for (let u = 0; u < S; u++) {
      const [x, y, z] = coordAtPixel(u, v);
      const mat = vol.get(x, y, z);
      const p = (v * S + u) * 4;
      cellIds[v * S + u] = mat;
      if (mat === 0) {
        if (bake && bake.isInBox([x, y, z])) {
          // Air cell: show the actual non-negative field L, tone-curved with
          // the same L/(1+L) mapping used for faces; exact L is in the
          // per-cell inspector (no value is hidden by clipping).
          const Lv = bake.airL([x, y, z]);
          if (Lv) {
            rgba[p] = Math.round(255 * (Lv[0] / (1 + Lv[0])));
            rgba[p + 1] = Math.round(255 * (Lv[1] / (1 + Lv[1])));
            rgba[p + 2] = Math.round(255 * (Lv[2] / (1 + Lv[2])));
            rgba[p + 3] = 255;
            continue;
          }
        }
        rgba[p] = SECTION_BG[0];
        rgba[p + 1] = SECTION_BG[1];
        rgba[p + 2] = SECTION_BG[2];
        rgba[p + 3] = 255;
      } else {
        const rgb = rgbById.get(mat) ?? [255, 0, 255];
        if (bake && bake.isInBox([x, y, z])) {
          const tint = bake.solidTint([x, y, z]);
          if (tint) {
            rgba[p] = Math.round(255 * tint[0]);
            rgba[p + 1] = Math.round(255 * tint[1]);
            rgba[p + 2] = Math.round(255 * tint[2]);
            rgba[p + 3] = 255;
            continue;
          }
          // In-box solid cell with no adjacent air → black by the rule.
          rgba[p] = 0;
          rgba[p + 1] = 0;
          rgba[p + 2] = 0;
          rgba[p + 3] = 255;
          continue;
        }
        rgba[p] = rgb[0];
        rgba[p + 1] = rgb[1];
        rgba[p + 2] = rgb[2];
        rgba[p + 3] = 255;
      }
    }
  }

  return {
    size: S,
    axis,
    layer,
    rgba,
    cellIds,
    buildMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
    coordAtPixel,
  };
}

/** Inverse mapping: canvas pixel (u,v) -> the slice-axis coordinate at that pixel. */
export function pixelFromCoord(
  S: number,
  axis: SliceAxis,
  coord: [number, number, number],
): { u: number; v: number } {
  const O = S / 2;
  if (axis === 'y') return { u: coord[0] + O, v: O - 1 - coord[2] };
  if (axis === 'z') return { u: coord[0] + O, v: O - 1 - coord[1] };
  return { u: coord[1] + O, v: O - 1 - coord[2] };
}
