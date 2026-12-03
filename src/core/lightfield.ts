import { keyOf } from './coords';
import type { Coord3 } from './types';

/**
 * Fictional grid light-field baking.
 *
 * This is NOT a physical renderer. The author chooses an integer analysis box
 * with at most 8 cells on every edge. Everything outside the box is
 * permanently black: cells there simply do not participate in the system.
 *
 * Inside the box:
 *   - solid cells block light and contribute zero as neighbours;
 *   - air cells carry an attenuation a ∈ [0, 0.8] and may host RGB lamps;
 *   - for every colour channel c, the per-cell emission E_c(v) is the sum of
 *     lamp channel values placed in that air cell and must stay in [0, 1],
 *     otherwise the bake is rejected;
 *   - the scalar field L over the box's air cells solves
 *
 *        L(v) = E(v) + a(v)/6 * Σ_{u ∈ six-neighbour air cells} L(u)
 *
 *     Solid or outside-box neighbours contribute exactly 0. The divisor is
 *     always 6 — the equation is NEVER renormalised by the actual number of
 *     air neighbours.
 *
 * With max(a) = 0.8 the Jacobi iteration matrix B = a/6·A (A = 6-neighbour
 * adjacency between air cells) has row-sum norm ≤ 0.8. A residual inf-norm
 * bound of 2e-7 therefore implies a per-cell error of at most
 * 2e-7 / (1-0.8) = 1e-6, which is the acceptance criterion used here.
 */

export const LIGHTFIELD_FORMAT = 'voxel-light-field-bake';
export const LIGHTFIELD_FORMAT_VERSION = 1;

/** Hard bounds mandated by the brief. */
export const MAX_BOX_EDGE = 8;
export const MAX_ATTENUATION = 0.8;
/** Residual inf-norm acceptance threshold (per channel). */
export const RESIDUAL_TOLERANCE = 2e-7;
/** Guaranteed per-cell solution error bound given max a = 0.8. */
export const ERROR_BOUND = 1e-6;
/** Safety cap so a misconfigured solve can never spin forever. */
export const MAX_JACOBI_ITERATIONS = 200000;

export type SolveMethod = 'lu' | 'jacobi';
export type BakeStatus = 'draft' | 'running' | 'cancelled' | 'confirmed';

/** Half-open integer analysis box [lo, hi) on every axis. */
export interface AnalysisBox {
  lo: Coord3;
  hi: Coord3;
}

/** An RGB lamp placed in an air cell. All channels are in [0, 1]. */
export interface LampDef {
  id: number;
  cell: Coord3;
  rgb: [number, number, number];
}

/** Per-air-cell parameter record, keyed by canonical box-local index. */
export interface AirCellRecord {
  cell: Coord3;
  /** Local dense index inside the box. */
  localIndex: number;
  /** Air-cell index used by the linear system (-1 for non-air cells). */
  airIndex: number;
  attenuation: number;
}

export interface SolveStats {
  method: SolveMethod;
  /** Number of unknowns (air cells) per channel. */
  unknowns: number;
  /** Non-zero off-diagonal couplings (each undirected adjacency counted once). */
  couplings: number;
  /** Directed neighbour couplings actually written into matrix rows. */
  directedCouplings: number;
  /** Jacobi iteration count (0 for the LU path). */
  iterations: number;
  /** This channel's final residual inf-norm. */
  residual: number;
  /** LU preparation / Jacobi sweep wall time in ms. */
  prepareMs: number;
  solveMs: number;
  /** True when every channel meets RESIDUAL_TOLERANCE. */
  accepted: boolean;
}

export interface BakeFaceColor {
  /** Solid cell whose exposed face is coloured. */
  cell: Coord3;
  /** Outward normal of that face; the neighbour cell+normal is the lighting cell. */
  normal: Coord3;
  /** Lighting air cell (the solid cell's neighbour). */
  lightCell: Coord3;
  /** Per-channel L of the lighting air cell. */
  L: [number, number, number];
  /** Derived 0..1 RGB = material01 channel × L/(1+L); black when no air neighbour. */
  rgb01: [number, number, number];
}

export interface BakeResult {
  /** L per channel, indexed by air-cell index; always non-negative. */
  L: [Float64Array, Float64Array, Float64Array];
  /** E per channel (summed lamp emission per air cell), same indexing. */
  E: [Float64Array, Float64Array, Float64Array];
  /** Per-channel solve statistics. */
  stats: [SolveStats, SolveStats, SolveStats];
  faces: BakeFaceColor[];
  iterations: number;
  residual: [number, number, number];
  accepted: boolean;
}

/** Everything the linear algebra needs, independent of the octree. */
export class LightFieldSystem {
  readonly box: AnalysisBox;
  /** Edge length per axis, each in 1..8. */
  readonly dims: [number, number, number];
  /** Dense occupancy over the box: 1 = solid, 0 = air. */
  readonly solid: Uint8Array;
  /** Per-box-cell attenuation (only meaningful for air cells). */
  readonly attenuation: Float64Array;
  /** Map local box index -> air unknown index, -1 when the cell is solid. */
  readonly airIndexOf: Int32Array;
  /** Air-cell coordinates in unknown-index order. */
  readonly airCells: Coord3[];
  /** Attenuation per air unknown. */
  readonly airAttenuation: Float64Array;
  readonly n: number;

  constructor(
    box: AnalysisBox,
    isSolid: (cell: Coord3) => boolean,
    attenuationOf: (cell: Coord3) => number,
  ) {
    validateBox(box);
    this.box = { lo: [box.lo[0], box.lo[1], box.lo[2]], hi: [box.hi[0], box.hi[1], box.hi[2]] };
    const dims: [number, number, number] = [
      box.hi[0] - box.lo[0],
      box.hi[1] - box.lo[1],
      box.hi[2] - box.lo[2],
    ];
    this.dims = dims;
    const total = dims[0] * dims[1] * dims[2];
    this.solid = new Uint8Array(total);
    this.attenuation = new Float64Array(total);
    this.airIndexOf = new Int32Array(total).fill(-1);
    this.airCells = [];

    for (let ix = 0; ix < dims[0]; ix++) {
      for (let iy = 0; iy < dims[1]; iy++) {
        for (let iz = 0; iz < dims[2]; iz++) {
          const cell: Coord3 = [box.lo[0] + ix, box.lo[1] + iy, box.lo[2] + iz];
          const li = this.localIndex(ix, iy, iz);
          const s = isSolid(cell);
          this.solid[li] = s ? 1 : 0;
          if (s) continue;
          const a = attenuationOf(cell);
          if (!(a >= 0 && a <= MAX_ATTENUATION)) {
            throw new LightFieldError(
              `空气格 (${cell.join(', ')}) 的衰减 ${a} 超出 [0, ${MAX_ATTENUATION}]`,
              `attenuation@${cell.join(',')}`,
            );
          }
          this.attenuation[li] = a;
        }
      }
    }
    // Assign air unknown indices in canonical local order.
    let n = 0;
    for (let li = 0; li < total; li++) {
      if (this.solid[li] === 0) {
        this.airIndexOf[li] = n;
        const ix = li % dims[0];
        const rem = Math.floor(li / dims[0]);
        const iy = rem % dims[1];
        const iz = Math.floor(rem / dims[1]);
        this.airCells.push([box.lo[0] + ix, box.lo[1] + iy, box.lo[2] + iz]);
        n++;
      }
    }
    this.n = n;
    this.airAttenuation = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.airAttenuation[i] = this.attenuation[this.localIndexOfCell(this.airCells[i])];
    }
  }

  localIndex(ix: number, iy: number, iz: number): number {
    return (iz * this.dims[1] + iy) * this.dims[0] + ix;
  }

  localIndexOfCell(cell: Coord3): number {
    return this.localIndex(
      cell[0] - this.box.lo[0],
      cell[1] - this.box.lo[1],
      cell[2] - this.box.lo[2],
    );
  }

  containsCell(cell: Coord3): boolean {
    return (
      cell[0] >= this.box.lo[0] && cell[0] < this.box.hi[0] &&
      cell[1] >= this.box.lo[1] && cell[1] < this.box.hi[1] &&
      cell[2] >= this.box.lo[2] && cell[2] < this.box.hi[2]
    );
  }

  isAirCell(cell: Coord3): boolean {
    if (!this.containsCell(cell)) return false;
    return this.solid[this.localIndexOfCell(cell)] === 0;
  }

  airIndexAt(cell: Coord3): number {
    if (!this.containsCell(cell)) return -1;
    return this.airIndexOf[this.localIndexOfCell(cell)];
  }

  /**
   * Coupling coefficient B[i][j] = a(i)/6 when air unknown j is a six
   * neighbour of air unknown i, else 0. Solid and outside-box neighbours are
   * absent from the row entirely (they contribute 0).
   */
  coupling(i: number, j: number): number {
    if (i === j) return 0;
    const c = this.airCells[i];
    const d = this.airCells[j];
    const manhattan =
      Math.abs(c[0] - d[0]) + Math.abs(c[1] - d[1]) + Math.abs(c[2] - d[2]);
    if (manhattan !== 1) return 0;
    return this.airAttenuation[i] / 6;
  }

  /** Six neighbour air unknown indices of air cell i (fewer than 6 is normal). */
  airNeighbourIndices(i: number): number[] {
    const [x, y, z] = this.airCells[i];
    const out: number[] = [];
    const candidates: Coord3[] = [
      [x + 1, y, z], [x - 1, y, z],
      [x, y + 1, z], [x, y - 1, z],
      [x, y, z + 1], [x, y, z - 1],
    ];
    for (const c of candidates) {
      const j = this.airIndexAt(c);
      if (j >= 0) out.push(j);
    }
    return out;
  }

  /** Count undirected air-air adjacencies (matrix non-zeros below/above diag). */
  countCouplings(): { undirected: number; directed: number } {
    let undirected = 0;
    let directed = 0;
    for (let i = 0; i < this.n; i++) {
      const nb = this.airNeighbourIndices(i);
      directed += nb.length;
      for (const j of nb) if (j > i) undirected++;
    }
    return { undirected, directed };
  }

  /**
   * Structural signature: identical for "move the lamps without touching the
   * walls" (same box, same air/solid partition, same attenuation map). Any
   * wall change, box change or attenuation edit changes the signature.
   */
  structureSignature(): string {
    const parts: string[] = [];
    parts.push(`b[${this.box.lo.join(',')}|${this.box.hi.join(',')}]`);
    parts.push(`d[${this.dims.join(',')}]`);
    // Occupancy bit string (at most 512 cells).
    let occ = '';
    for (let i = 0; i < this.solid.length; i++) occ += this.solid[i] ? '1' : '0';
    parts.push(`s${occ}`);
    // Attenuation rounded to 9 digits so JSON round-trips stay stable.
    const av: string[] = [];
    for (let i = 0; i < this.n; i++) av.push(`${i}:${+this.airAttenuation[i].toFixed(9)}`);
    parts.push(`a{${av.join(';')}}`);
    return parts.join('');
  }

  /**
   * Build the per-channel emission vector from lamps. Lamps must sit in air
   * cells of the box. The summed per-channel emission must stay in [0, 1];
   * otherwise the bake is rejected (nothing is clamped).
   */
  buildEmission(lamps: readonly LampDef[]): [Float64Array, Float64Array, Float64Array] {
    const E: [Float64Array, Float64Array, Float64Array] = [
      new Float64Array(this.n),
      new Float64Array(this.n),
      new Float64Array(this.n),
    ];
    for (const lamp of lamps) {
      if (!this.containsCell(lamp.cell)) {
        throw new LightFieldError(
          `灯 #${lamp.id} 位于分析盒外 (${lamp.cell.join(', ')})，拒绝烘焙`,
          `lamps[${lamp.id}].cell`,
        );
      }
      const li = this.localIndexOfCell(lamp.cell);
      if (this.solid[li] === 1) {
        throw new LightFieldError(
          `灯 #${lamp.id} 所在格 (${lamp.cell.join(', ')}) 是实体格，拒绝烘焙`,
          `lamps[${lamp.id}].cell`,
        );
      }
      for (let c = 0; c < 3; c++) {
        const v = lamp.rgb[c];
        if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1)) {
          throw new LightFieldError(
            `灯 #${lamp.id} 的通道 ${c} 值 ${v} 不在 [0,1]`,
            `lamps[${lamp.id}].rgb[${c}]`,
          );
        }
      }
      const ai = this.airIndexOf[li];
      for (let c = 0; c < 3; c++) E[c][ai] += lamp.rgb[c];
    }
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < this.n; i++) {
        if (E[c][i] < -1e-12 || E[c][i] > 1 + 1e-9) {
          const cell = this.airCells[i];
          throw new LightFieldError(
            `空气格 (${cell.join(', ')}) 的通道 ${c} 叠加发光 E=${E[c][i]} 超出 [0,1]，拒绝烘焙`,
            `emission@${cell.join(',')}`,
          );
        }
        if (E[c][i] < 0) E[c][i] = 0;
        if (E[c][i] > 1) E[c][i] = 1;
      }
    }
    return E;
  }

  /** Residual r = E + B·L − L for one channel (inf-norm returned separately). */
  residualVector(channel: Float64Array, L: Float64Array, E: Float64Array): Float64Array {
    const r = new Float64Array(this.n);
    for (let i = 0; i < this.n; i++) {
      let sum = 0;
      const ai = this.airAttenuation[i] / 6;
      for (const j of this.airNeighbourIndices(i)) sum += L[j];
      r[i] = E[i] + ai * sum - L[i];
    }
    void channel;
    return r;
  }

  residualNorm(L: Float64Array, E: Float64Array): number {
    let max = 0;
    for (let i = 0; i < this.n; i++) {
      let sum = 0;
      const ai = this.airAttenuation[i] / 6;
      for (const j of this.airNeighbourIndices(i)) sum += L[j];
      const r = Math.abs(E[i] + ai * sum - L[i]);
      if (r > max) max = r;
    }
    return max;
  }

  /**
   * Dense LU decomposition with partial pivoting (row-major). The system
   * (I − B) L = E is strictly diagonally dominant because every row sum of B
   * is at most a(i) ≤ 0.8, so a unique non-negative solution always exists.
   * Returns the LU factors + pivot so later emission changes only need a
   * back-substitution while the walls stay unchanged.
   */
  factorizeLU(): { lu: Float64Array; pivot: Int32Array; prepareMs: number } {
    const t0 = nowMs();
    const n = this.n;
    const lu = new Float64Array(n * n);
    // A = I − B.
    for (let i = 0; i < n; i++) lu[i * n + i] = 1;
    for (let i = 0; i < n; i++) {
      const ai = this.airAttenuation[i] / 6;
      for (const j of this.airNeighbourIndices(i)) lu[i * n + j] = -ai;
    }
    const pivot = new Int32Array(n);
    for (let k = 0; k < n; k++) pivot[k] = k;
    for (let k = 0; k < n; k++) {
      // Partial pivot.
      let maxRow = k;
      let maxVal = Math.abs(lu[k * n + k]);
      for (let i = k + 1; i < n; i++) {
        const v = Math.abs(lu[i * n + k]);
        if (v > maxVal) {
          maxVal = v;
          maxRow = i;
        }
      }
      if (maxVal < 1e-15) {
        throw new LightFieldError(`LU 分解在第 ${k} 行遇到奇异主元`, 'lu');
      }
      if (maxRow !== k) {
        for (let c = 0; c < n; c++) {
          const tmp = lu[k * n + c];
          lu[k * n + c] = lu[maxRow * n + c];
          lu[maxRow * n + c] = tmp;
        }
        const tmpP = pivot[k];
        pivot[k] = pivot[maxRow];
        pivot[maxRow] = tmpP;
      }
      const pivotVal = lu[k * n + k];
      for (let i = k + 1; i < n; i++) {
        const factor = lu[i * n + k] / pivotVal;
        lu[i * n + k] = factor;
        for (let j = k + 1; j < n; j++) {
          lu[i * n + j] -= factor * lu[k * n + j];
        }
      }
    }
    return { lu, pivot, prepareMs: nowMs() - t0 };
  }

  /** Solve one channel against a previously factorised matrix. */
  solveLU(lu: Float64Array, pivot: Int32Array, E: Float64Array): Float64Array {
    const n = this.n;
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) b[i] = E[pivot[i]];
    // Forward substitution L y = b (unit lower triangular).
    for (let i = 1; i < n; i++) {
      let s = b[i];
      for (let j = 0; j < i; j++) s -= lu[i * n + j] * b[j];
      b[i] = s;
    }
    // Back substitution U x = y.
    const x = new Float64Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let s = b[i];
      for (let j = i + 1; j < n; j++) s -= lu[i * n + j] * x[j];
      x[i] = s / lu[i * n + i];
    }
    return x;
  }

  /** One synchronous Jacobi sweep: next = E + B·L, with the new residual. */
  jacobiSweep(E: Float64Array, L: Float64Array) {
    const next = new Float64Array(this.n);
    for (let i = 0; i < this.n; i++) {
      let sum = 0;
      const ai = this.airAttenuation[i] / 6;
      for (const j of this.airNeighbourIndices(i)) sum += L[j];
      next[i] = E[i] + ai * sum;
    }
    return { next, residual: this.residualNorm(next, E) };
  }

  /**
   * Synchronous Jacobi updates L^{(k+1)} = E + B L^{(k)} starting from L0 = E.
   * Stops on the residual inf-norm threshold. `shouldCancel` is polled once per
   * sweep so an UI cancel preserves the unfinished iterate.
   */
  solveJacobi(
    E: Float64Array,
    opts: { maxIterations?: number; shouldCancel?: () => boolean; onIteration?: (it: number, residual: number) => void } = {},
  ): { L: Float64Array; iterations: number; residual: number; cancelled: boolean; sweepsMs: number } {
    const t0 = nowMs();
    const maxIter = opts.maxIterations ?? MAX_JACOBI_ITERATIONS;
    let L = new Float64Array(this.n);
    L.set(E); // warm start from the emission (non-negative)
    let next = new Float64Array(this.n);
    let iterations = 0;
    let residual = this.residualNorm(L, E);
    if (residual <= RESIDUAL_TOLERANCE) {
      return { L, iterations, residual, cancelled: false, sweepsMs: nowMs() - t0 };
    }
    let cancelled = false;
    while (iterations < maxIter) {
      if (opts.shouldCancel?.()) {
        cancelled = true;
        break;
      }
      for (let i = 0; i < this.n; i++) {
        let sum = 0;
        const ai = this.airAttenuation[i] / 6;
        const nb = this.airNeighbourIndices(i);
        for (const j of nb) sum += L[j];
        next[i] = E[i] + ai * sum;
      }
      const tmp = L;
      L = next;
      next = tmp;
      iterations++;
      residual = this.residualNorm(L, E);
      opts.onIteration?.(iterations, residual);
      if (residual <= RESIDUAL_TOLERANCE) break;
    }
    return { L, iterations, residual, cancelled, sweepsMs: nowMs() - t0 };
  }

  /**
   * Derive the colours of solid exposed faces inside (or on the border of)
   * the analysis box. A face is lit by the air cell immediately across it.
   * Faces with no in-box air neighbour stay black. The derived RGB never
   * overwrites the source material — it is a view-only derivative.
   */
  deriveFaceColors(
    L: [Float64Array, Float64Array, Float64Array],
    material01Of: (cell: Coord3) => [number, number, number],
    faceVisitor: (solidCell: Coord3, normal: Coord3) => void,
  ): BakeFaceColor[] {
    const faces: BakeFaceColor[] = [];
    const normals: Coord3[] = [
      [1, 0, 0], [-1, 0, 0],
      [0, 1, 0], [0, -1, 0],
      [0, 0, 1], [0, 0, -1],
    ];
    for (let li = 0; li < this.solid.length; li++) {
      if (this.solid[li] === 0) continue;
      const ix = li % this.dims[0];
      const rem = Math.floor(li / this.dims[0]);
      const iy = rem % this.dims[1];
      const iz = Math.floor(rem / this.dims[1]);
      const cell: Coord3 = [this.box.lo[0] + ix, this.box.lo[1] + iy, this.box.lo[2] + iz];
      const mat = material01Of(cell);
      for (const n of normals) {
        const neighbour: Coord3 = [cell[0] + n[0], cell[1] + n[1], cell[2] + n[2]];
        const ai = this.airIndexAt(neighbour);
        if (ai < 0) continue; // solid or outside the box -> that face stays black
        faceVisitor(cell, n);
        const Lv: [number, number, number] = [L[0][ai], L[1][ai], L[2][ai]];
        const rgb01: [number, number, number] = [
          mat[0] * (Lv[0] / (1 + Lv[0])),
          mat[1] * (Lv[1] / (1 + Lv[1])),
          mat[2] * (Lv[2] / (1 + Lv[2])),
        ];
        faces.push({ cell, normal: [n[0], n[1], n[2]], lightCell: neighbour, L: Lv, rgb01 });
      }
    }
    return faces;
  }
}

export class LightFieldError extends Error {
  constructor(message: string, public readonly path: string) {
    super(message);
    this.name = 'LightFieldError';
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function blankStats(method: SolveMethod, unknowns: number): SolveStats {
  return {
    method, unknowns, couplings: 0, directedCouplings: 0, iterations: 0,
    residual: 0, prepareMs: 0, solveMs: 0, accepted: true,
  };
}

export function validateBox(box: AnalysisBox): void {
  const { lo, hi } = box;
  if (!Array.isArray(lo) || !Array.isArray(hi) || lo.length !== 3 || hi.length !== 3) {
    throw new LightFieldError('分析盒必须是各轴 [lo, hi) 的整数坐标', 'box');
  }
  for (let axis = 0; axis < 3; axis++) {
    if (!Number.isInteger(lo[axis]) || !Number.isInteger(hi[axis])) {
      throw new LightFieldError(`分析盒第 ${axis} 轴边界必须是整数`, `box.axis${axis}`);
    }
    const edge = hi[axis] - lo[axis];
    if (edge < 1 || edge > MAX_BOX_EDGE) {
      throw new LightFieldError(
        `分析盒第 ${axis} 轴边长 ${edge} 不在 1..${MAX_BOX_EDGE} 之间`,
        `box.axis${axis}`,
      );
    }
  }
}

export function sameCell(a: Coord3, b: Coord3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** Exact 3-tuple copy (Array.map is inferred as number[], breaking tuple types). */
export function toTriple(a: ArrayLike<number>): [number, number, number] {
  return [a[0], a[1], a[2]];
}

export function cellKey(size: number, cell: Coord3): number {
  return keyOf(size, cell[0], cell[1], cell[2]);
}

/** Full solve for all three channels. */
export function solveChannels(
  sys: LightFieldSystem,
  lamps: readonly LampDef[],
  method: SolveMethod,
  cancel: { cancelled: boolean },
  onIteration?: (channel: number, it: number, residual: number) => void,
): BakeResult {
  const E = sys.buildEmission(lamps);
  const L: [Float64Array, Float64Array, Float64Array] = [
    new Float64Array(sys.n),
    new Float64Array(sys.n),
    new Float64Array(sys.n),
  ];
  const stats: [SolveStats, SolveStats, SolveStats] = [
    blankStats('lu', sys.n), blankStats('lu', sys.n), blankStats('lu', sys.n),
  ];
  const { undirected, directed } = sys.countCouplings();
  let totalIter = 0;
  const residual: [number, number, number] = [0, 0, 0];
  let accepted = true;

  if (method === 'lu') {
    const { lu, pivot, prepareMs } = sys.factorizeLU();
    for (let c = 0; c < 3; c++) {
      const t0 = nowMs();
      L[c] = sys.solveLU(lu, pivot, E[c]);
      const solveMs = nowMs() - t0;
      const r = sys.residualNorm(L[c], E[c]);
      residual[c] = r;
      if (r > RESIDUAL_TOLERANCE) accepted = false;
      stats[c] = {
        method: 'lu', unknowns: sys.n, couplings: undirected, directedCouplings: directed,
        iterations: 0, residual: r, prepareMs: c === 0 ? prepareMs : 0, solveMs, accepted: r <= RESIDUAL_TOLERANCE,
      };
    }
  } else {
    for (let c = 0; c < 3; c++) {
      const out = sys.solveJacobi(E[c], {
        shouldCancel: () => cancel.cancelled,
        onIteration: (it, r) => onIteration?.(c, it, r),
      });
      if (out.cancelled) {
        throw new LightFieldError('烘焙已取消，仅保留未完成迭代状态', 'cancel');
      }
      L[c] = out.L;
      residual[c] = out.residual;
      totalIter += out.iterations;
      if (out.residual > RESIDUAL_TOLERANCE) accepted = false;
      stats[c] = {
        method: 'jacobi', unknowns: sys.n, couplings: undirected, directedCouplings: directed,
        iterations: out.iterations, residual: out.residual, prepareMs: 0, solveMs: out.sweepsMs,
        accepted: out.residual <= RESIDUAL_TOLERANCE,
      };
    }
  }

  // Guard: the mathematical solution is non-negative; clamp only -0-ish noise.
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < sys.n; i++) {
      if (L[c][i] < 0) {
        if (L[c][i] < -1e-9) {
          throw new LightFieldError(`求解出现负光场 L[${c}][${i}]=${L[c][i]}，拒绝确认`, 'solution');
        }
        L[c][i] = 0;
      }
    }
  }

  const faces: BakeFaceColor[] = [];
  return {
    L,
    E,
    stats,
    faces,
    iterations: totalIter,
    residual,
    accepted,
  };
}

/** Attach derived face colours to a solved result using a material lookup. */
export function attachFaceColors(
  sys: LightFieldSystem,
  result: BakeResult,
  material01Of: (cell: Coord3) => [number, number, number],
): BakeFaceColor[] {
  const seen = new Set<string>();
  const visitor = (cell: Coord3, n: Coord3): void => {
    seen.add(`${cell.join(',')}:${n.join(',')}`);
  };
  const faces = sys.deriveFaceColors(result.L, material01Of, visitor);
  result.faces = faces;
  return faces;
}

/** Compact serialisable form of a solved field (air cells only, in order). */
export interface SerializedField {
  airCells: Coord3[];
  attenuation: number[];
  emission: [number[], number[], number[]];
  L: [number[], number[], number[]];
  residual: [number, number, number];
  iterations: number;
  method: SolveMethod;
}

export function serializeField(sys: LightFieldSystem, result: BakeResult): SerializedField {
  return {
    airCells: sys.airCells.map((c) => [c[0], c[1], c[2]] as Coord3),
    attenuation: Array.from(sys.airAttenuation),
    emission: [
      Array.from(result.E[0]),
      Array.from(result.E[1]),
      Array.from(result.E[2]),
    ],
    L: [
      Array.from(result.L[0]),
      Array.from(result.L[1]),
      Array.from(result.L[2]),
    ],
    residual: [result.residual[0], result.residual[1], result.residual[2]],
    iterations: result.iterations,
    method: result.stats[0]?.method ?? 'jacobi',
  };
}
