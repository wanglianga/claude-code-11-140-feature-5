import { keyOf } from './coords';
import { OctreeVolume, ProjectImportError } from './octree';
import { parseAndBuild } from './project';
import {
  LightFieldError,
  LightFieldSystem,
  MAX_ATTENUATION,
  MAX_BOX_EDGE,
  RESIDUAL_TOLERANCE,
  sameCell,
  serializeField,
  toTriple,
  type AnalysisBox,
  type BakeFaceColor,
  type BakeResult,
  type LampDef,
  type SerializedField,
  type SolveMethod,
  type SolveStats,
} from './lightfield';
import type { Coord3, ProjectDoc } from './types';

/**
 * Persistence + strict file format for the fictional grid light-field bake.
 *
 * The bake block is stored *separately* from the volume: lamp positions, air
 * attenuation, solve-job state and the confirmed derived face colours each
 * have their own section. A confirmed field always records the exact
 * structural signature, volume checksum and lamp signature it was solved for,
 * so after reopening the app the old confirmed field can be told apart from
 * the current pending inputs — and an out-of-date field can never become the
 * current product after a box / wall / lamp change.
 */

export const BAKE_BLOCK_VERSION = 1;

export interface AttenuationOverride {
  cell: Coord3;
  a: number;
}

export interface PreparedInfo {
  structureSignature: string;
  volumeChecksum: number;
  lampSignature: string;
  preparedAt: string;
}

export interface SerializedBakeFace {
  cell: Coord3;
  normal: Coord3;
  lightCell: Coord3;
  L: [number, number, number];
  rgb01: [number, number, number];
}

export interface ConfirmedBake {
  structureSignature: string;
  volumeChecksum: number;
  lampSignature: string;
  confirmedAt: string;
  field: SerializedField;
  faces: SerializedBakeFace[];
  residual: [number, number, number];
  iterations: number;
  method: SolveMethod;
  stats: [SolveStats, SolveStats, SolveStats];
}

/** Unfinished state retained after a cancel (or a mid-solve page teardown). */
export interface DraftJob {
  startedAt: string;
  cancelledAt: string | null;
  channel: number;
  perChannelIterations: [number, number, number];
  residual: [number, number, number];
  L: [number[], number[], number[]];
}

export interface BakeBlock {
  version: 1;
  box: AnalysisBox | null;
  lamps: LampDef[];
  defaultAttenuation: number;
  attenuationOverrides: AttenuationOverride[];
  method: SolveMethod;
  invalidLampIds: number[];
  prepared: PreparedInfo | null;
  /** Old confirmed field; retained for inspection but read-only once stale. */
  confirmed: ConfirmedBake | null;
  draftJob: DraftJob | null;
}

export function emptyBakeBlock(): BakeBlock {
  return {
    version: BAKE_BLOCK_VERSION,
    box: null,
    lamps: [],
    defaultAttenuation: 0.6,
    attenuationOverrides: [],
    method: 'jacobi',
    invalidLampIds: [],
    prepared: null,
    confirmed: null,
    draftJob: null,
  };
}

/** Standalone export file: analysis box, original volume doc, lamps, params, field and faces. */
export interface BakeDoc {
  format: 'voxel-light-field-bake';
  formatVersion: 1;
  exportedAt: string;
  note: string;
  analysisBox: AnalysisBox;
  parameters: {
    method: SolveMethod;
    residualTolerance: number;
    maxAttenuation: number;
    maxBoxEdge: number;
    defaultAttenuation: number;
    attenuationOverrides: AttenuationOverride[];
  };
  lamps: LampDef[];
  sourceProject: ProjectDoc;
  bake: ConfirmedBake | null;
  draftJob: DraftJob | null;
}

export class BakeImportError extends Error {
  constructor(message: string, public readonly path: string) {
    super(message);
    this.name = 'BakeImportError';
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isCoord3(v: unknown): v is Coord3 {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isInteger(n));
}

function lampSignature(lamps: readonly LampDef[]): string {
  const sorted = [...lamps]
    .map((l) => ({ id: l.id, cell: [l.cell[0], l.cell[1], l.cell[2]], rgb: [l.rgb[0], l.rgb[1], l.rgb[2]] }))
    .sort((a, b) => a.id - b.id);
  return JSON.stringify(sorted);
}

export { lampSignature };

export function buildBakeDoc(
  block: BakeBlock,
  sourceDoc: ProjectDoc,
  exportedAt = new Date().toISOString(),
): BakeDoc {
  if (!block.box) throw new LightFieldError('尚未选择分析盒，无法导出', 'box');
  return {
    format: 'voxel-light-field-bake',
    formatVersion: 1,
    exportedAt,
    note: '虚构格光场烘焙导出：盒外恒黑，不宣称物理渲染；读入页会由文件重新计算残差与面色。',
    analysisBox: {
      lo: [block.box.lo[0], block.box.lo[1], block.box.lo[2]],
      hi: [block.box.hi[0], block.box.hi[1], block.box.hi[2]],
    },
    parameters: {
      method: block.method,
      residualTolerance: RESIDUAL_TOLERANCE,
      maxAttenuation: MAX_ATTENUATION,
      maxBoxEdge: MAX_BOX_EDGE,
      defaultAttenuation: block.defaultAttenuation,
      attenuationOverrides: block.attenuationOverrides.map((o) => ({
        cell: [o.cell[0], o.cell[1], o.cell[2]],
        a: o.a,
      })),
    },
    lamps: block.lamps.map((l) => ({
      id: l.id,
      cell: [l.cell[0], l.cell[1], l.cell[2]],
      rgb: [l.rgb[0], l.rgb[1], l.rgb[2]],
    })),
    sourceProject: sourceDoc,
    bake: block.confirmed,
    draftJob: block.draftJob,
  };
}

export function serializeBakeFace(f: BakeFaceColor): SerializedBakeFace {
  return {
    cell: [f.cell[0], f.cell[1], f.cell[2]],
    normal: [f.normal[0], f.normal[1], f.normal[2]],
    lightCell: [f.lightCell[0], f.lightCell[1], f.lightCell[2]],
    L: [f.L[0], f.L[1], f.L[2]],
    rgb01: [f.rgb01[0], f.rgb01[1], f.rgb01[2]],
  };
}

// ---------------------------------------------------------------------------
// Strict parsing
// ---------------------------------------------------------------------------

function parseCoord(v: unknown, path: string): Coord3 {
  if (!isCoord3(v)) throw new BakeImportError('必须是三个整数坐标', path);
  return [v[0], v[1], v[2]];
}

function parseRgb01(v: unknown, path: string): [number, number, number] {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === 'number' && n >= 0 && n <= 1)) {
    throw new BakeImportError('必须是三个 0..1 的数', path);
  }
  return [v[0], v[1], v[2]];
}

function parseBox(v: unknown, path: string): AnalysisBox {
  if (!isPlainObject(v)) throw new BakeImportError('分析盒必须是对象', path);
  const lo = parseCoord(v.lo, `${path}.lo`);
  const hi = parseCoord(v.hi, `${path}.hi`);
  for (let axis = 0; axis < 3; axis++) {
    const edge = hi[axis] - lo[axis];
    if (edge < 1 || edge > MAX_BOX_EDGE) {
      throw new BakeImportError(`第 ${axis} 轴边长 ${edge} 不在 1..${MAX_BOX_EDGE}`, `${path}.edge${axis}`);
    }
  }
  return { lo, hi };
}

function parseLamps(v: unknown, path: string): LampDef[] {
  if (!Array.isArray(v) || v.length > 256) throw new BakeImportError('灯列表必须是 0..256 项数组', path);
  const ids = new Set<number>();
  const lamps: LampDef[] = [];
  for (let i = 0; i < v.length; i++) {
    const raw = v[i];
    const p = `${path}[${i}]`;
    if (!isPlainObject(raw)) throw new BakeImportError('灯必须是对象', p);
    if (typeof raw.id !== 'number' || !Number.isInteger(raw.id) || raw.id < 0) {
      throw new BakeImportError('灯 id 必须是非负整数', `${p}.id`);
    }
    if (ids.has(raw.id)) throw new BakeImportError(`灯 id 重复: ${raw.id}`, `${p}.id`);
    ids.add(raw.id);
    const cell = parseCoord(raw.cell, `${p}.cell`);
    const rgb = parseRgb01(raw.rgb, `${p}.rgb`);
    lamps.push({ id: raw.id, cell, rgb });
  }
  return lamps;
}

function parseOverrides(v: unknown, path: string): AttenuationOverride[] {
  if (!Array.isArray(v)) throw new BakeImportError('衰减覆盖必须是数组', path);
  const out: AttenuationOverride[] = [];
  for (let i = 0; i < v.length; i++) {
    const raw = v[i];
    const p = `${path}[${i}]`;
    if (!isPlainObject(raw)) throw new BakeImportError('覆盖项必须是对象', p);
    const cell = parseCoord(raw.cell, `${p}.cell`);
    if (typeof raw.a !== 'number' || raw.a < 0 || raw.a > MAX_ATTENUATION) {
      throw new BakeImportError(`衰减必须在 0..${MAX_ATTENUATION}`, `${p}.a`);
    }
    out.push({ cell, a: raw.a });
  }
  return out;
}

function parseField(v: unknown, path: string): SerializedField {
  if (!isPlainObject(v)) throw new BakeImportError('格场必须是对象', path);
  if (!Array.isArray(v.airCells) || !v.airCells.every((c) => isCoord3(c))) {
    throw new BakeImportError('airCells 必须是整数坐标数组', `${path}.airCells`);
  }
  const airCells = (v.airCells as unknown[]).map((c) => parseCoord(c, `${path}.airCells`));
  if (!Array.isArray(v.attenuation) || v.attenuation.length !== airCells.length) {
    throw new BakeImportError('attenuation 长度必须与 airCells 一致', `${path}.attenuation`);
  }
  for (const a of v.attenuation as unknown[]) {
    if (typeof a !== 'number' || a < 0 || a > MAX_ATTENUATION) {
      throw new BakeImportError('空气衰减超出 0..0.8', `${path}.attenuation`);
    }
  }
  const triplets = ['emission', 'L'] as const;
  const parsed: Record<string, [number[], number[], number[]]> = {};
  for (const name of triplets) {
    const t = v[name];
    if (!Array.isArray(t) || t.length !== 3 || !t.every((arr) => Array.isArray(arr) && arr.length === airCells.length)) {
      throw new BakeImportError(`${name} 必须是三个与 airCells 等长的通道数组`, `${path}.${name}`);
    }
    parsed[name] = [
      (t[0] as unknown[]).map((n) => numberOrThrow(n, `${path}.${name}[0]`)),
      (t[1] as unknown[]).map((n) => numberOrThrow(n, `${path}.${name}[1]`)),
      (t[2] as unknown[]).map((n) => numberOrThrow(n, `${path}.${name}[2]`)),
    ];
  }
  for (const arr of parsed.L) for (const x of arr) if (x < 0) throw new BakeImportError('光场 L 必须非负', `${path}.L`);
  for (const arr of parsed.emission) for (const x of arr) if (x < -1e-9 || x > 1 + 1e-9) {
    throw new BakeImportError('发光 E 必须在 [0,1]', `${path}.emission`);
  }
  if (!Array.isArray(v.residual) || v.residual.length !== 3) {
    throw new BakeImportError('residual 必须是三项', `${path}.residual`);
  }
  const residual = (v.residual as unknown[]).map((n) => numberOrThrow(n, `${path}.residual`)) as [number, number, number];
  if (v.method !== 'lu' && v.method !== 'jacobi') throw new BakeImportError('未知求解方法', `${path}.method`);
  return {
    airCells,
    attenuation: (v.attenuation as number[]).slice(),
    emission: parsed.emission,
    L: parsed.L,
    residual,
    iterations: typeof v.iterations === 'number' && v.iterations >= 0 ? v.iterations : 0,
    method: v.method,
  };
}

function numberOrThrow(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new BakeImportError('必须是有限数', path);
  return v;
}

function parseConfirmed(v: unknown, path: string): ConfirmedBake {
  if (!isPlainObject(v)) throw new BakeImportError('确认光场必须是对象', path);
  const field = parseField(v.field, `${path}.field`);
  if (typeof v.structureSignature !== 'string' || v.structureSignature.length === 0) {
    throw new BakeImportError('缺少 structureSignature', `${path}.structureSignature`);
  }
  if (typeof v.lampSignature !== 'string') throw new BakeImportError('缺少 lampSignature', `${path}.lampSignature`);
  if (typeof v.volumeChecksum !== 'number' || !Number.isInteger(v.volumeChecksum)) {
    throw new BakeImportError('缺少 volumeChecksum', `${path}.volumeChecksum`);
  }
  if (!Array.isArray(v.faces)) throw new BakeImportError('faces 必须是数组', `${path}.faces`);
  const faces: SerializedBakeFace[] = [];
  for (let i = 0; i < v.faces.length; i++) {
    const raw = v.faces[i];
    const p = `${path}.faces[${i}]`;
    if (!isPlainObject(raw)) throw new BakeImportError('面色必须是对象', p);
    faces.push({
      cell: parseCoord(raw.cell, `${p}.cell`),
      normal: parseCoord(raw.normal, `${p}.normal`),
      lightCell: parseCoord(raw.lightCell, `${p}.lightCell`),
      L: parseRgb01(raw.L, `${p}.L`) as [number, number, number],
      rgb01: parseRgb01(raw.rgb01, `${p}.rgb01`) as [number, number, number],
    });
  }
  if (!Array.isArray(v.residual) || v.residual.length !== 3) {
    throw new BakeImportError('residual 必须是三项', `${path}.residual`);
  }
  return {
    structureSignature: v.structureSignature,
    lampSignature: v.lampSignature,
    volumeChecksum: v.volumeChecksum,
    confirmedAt: typeof v.confirmedAt === 'string' ? v.confirmedAt : '',
    field,
    faces,
    residual: (v.residual as unknown[]).map((n) => numberOrThrow(n, `${path}.residual`)) as [number, number, number],
    iterations: typeof v.iterations === 'number' ? v.iterations : field.iterations,
    method: v.method === 'lu' ? 'lu' : 'jacobi',
    stats: Array.isArray(v.stats) && v.stats.length === 3 ? (v.stats as ConfirmedBake['stats']) : [
      blankStats(field.method, field.airCells.length),
      blankStats(field.method, field.airCells.length),
      blankStats(field.method, field.airCells.length),
    ],
  };
}

function blankStats(method: SolveMethod, unknowns: number): SolveStats {
  return {
    method, unknowns, couplings: 0, directedCouplings: 0, iterations: 0,
    residual: 0, prepareMs: 0, solveMs: 0, accepted: true,
  };
}

function parseDraftJob(v: unknown, path: string): DraftJob {
  if (!isPlainObject(v)) throw new BakeImportError('未完成作业必须是对象', path);
  if (!Array.isArray(v.L) || v.L.length !== 3 || !v.L.every((a) => Array.isArray(a))) {
    throw new BakeImportError('draftJob.L 必须是三个通道数组', `${path}.L`);
  }
  const L = (v.L as unknown[][]).map((arr) =>
    (arr as unknown[]).map((n) => numberOrThrow(n, `${path}.L`)),
  ) as [number[], number[], number[]];
  const residual = Array.isArray(v.residual) && v.residual.length === 3
    ? (v.residual as unknown[]).map((n) => numberOrThrow(n, `${path}.residual`)) as [number, number, number]
    : [0, 0, 0] as [number, number, number];
  const per = Array.isArray(v.perChannelIterations) && v.perChannelIterations.length === 3
    ? (v.perChannelIterations as number[])
    : [0, 0, 0];
  return {
    startedAt: typeof v.startedAt === 'string' ? v.startedAt : '',
    cancelledAt: typeof v.cancelledAt === 'string' ? v.cancelledAt : null,
    channel: typeof v.channel === 'number' ? v.channel : 0,
    perChannelIterations: [per[0], per[1], per[2]],
    residual,
    L,
  };
}

/**
 * Strictly validate the bake block embedded in a project document. Called by
 * the project parser so a corrupt bake block rejects the whole import (no
 * half import), exactly like a corrupt volume.
 */
export function parseBakeBlock(raw: unknown): BakeBlock {
  if (!isPlainObject(raw)) throw new BakeImportError('烘焙块必须是对象', 'bakeBlock');
  if (raw.version !== BAKE_BLOCK_VERSION) {
    throw new BakeImportError(`不支持的烘焙块版本: ${String(raw.version)}`, 'bakeBlock.version');
  }
  const block = emptyBakeBlock();
  block.box = raw.box == null ? null : parseBox(raw.box, 'bakeBlock.box');
  block.lamps = parseLamps(raw.lamps ?? [], 'bakeBlock.lamps');
  const da = numberOrThrow(raw.defaultAttenuation ?? 0.6, 'bakeBlock.defaultAttenuation');
  if (da < 0 || da > MAX_ATTENUATION) {
    throw new BakeImportError('默认衰减超出 0..0.8', 'bakeBlock.defaultAttenuation');
  }
  block.defaultAttenuation = da;
  block.attenuationOverrides = parseOverrides(
    raw.attenuationOverrides ?? [],
    'bakeBlock.attenuationOverrides',
  );
  block.method = raw.method === 'lu' ? 'lu' : 'jacobi';
  if (Array.isArray(raw.invalidLampIds)) {
    block.invalidLampIds = raw.invalidLampIds.map((x) => {
      if (typeof x !== 'number' || !Number.isInteger(x)) {
        throw new BakeImportError('invalidLampIds 必须是整数数组', 'bakeBlock.invalidLampIds');
      }
      return x;
    });
  }
  if (raw.prepared !== undefined && raw.prepared !== null) {
    if (!isPlainObject(raw.prepared)) throw new BakeImportError('prepared 必须是对象', 'bakeBlock.prepared');
    block.prepared = {
      structureSignature: String(raw.prepared.structureSignature ?? ''),
      volumeChecksum: numberOrThrow(raw.prepared.volumeChecksum, 'bakeBlock.prepared.volumeChecksum'),
      lampSignature: String(raw.prepared.lampSignature ?? ''),
      preparedAt: String(raw.prepared.preparedAt ?? ''),
    };
  }
  block.confirmed = raw.confirmed == null ? null : parseConfirmed(raw.confirmed, 'bakeBlock.confirmed');
  block.draftJob = raw.draftJob == null ? null : parseDraftJob(raw.draftJob, 'bakeBlock.draftJob');
  return block;
}

/** Parse the standalone bake export file (the embedded project is validated too). */
export function parseBakeDoc(raw: unknown): BakeDoc {
  if (!isPlainObject(raw)) throw new BakeImportError('烘焙 JSON 根必须是对象', '$');
  if (raw.format !== 'voxel-light-field-bake') {
    throw new BakeImportError(`不是烘焙导出文件 (format=${String(raw.format)})`, 'format');
  }
  if (raw.formatVersion !== 1) throw new BakeImportError('不支持的烘焙版本', 'formatVersion');
  const analysisBox = parseBox(raw.analysisBox, 'analysisBox');
  const lamps = parseLamps(raw.lamps, 'lamps');
  if (!isPlainObject(raw.parameters)) throw new BakeImportError('缺少 parameters', 'parameters');
  const defaultAttenuation = numberOrThrow(raw.parameters.defaultAttenuation, 'parameters.defaultAttenuation');
  if (defaultAttenuation < 0 || defaultAttenuation > MAX_ATTENUATION) {
    throw new BakeImportError('默认衰减超出 0..0.8', 'parameters.defaultAttenuation');
  }
  const attenuationOverrides = parseOverrides(
    raw.parameters.attenuationOverrides ?? [],
    'parameters.attenuationOverrides',
  );
  const method: SolveMethod = raw.parameters.method === 'lu' ? 'lu' : 'jacobi';
  // Strictly validate + rebuild the embedded original volume.
  const { doc } = parseAndBuild(raw.sourceProject);
  const bake = raw.bake == null ? null : parseConfirmed(raw.bake, 'bake');
  return {
    format: 'voxel-light-field-bake',
    formatVersion: 1,
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
    note: typeof raw.note === 'string' ? raw.note : '',
    analysisBox,
    parameters: {
      method,
      residualTolerance: RESIDUAL_TOLERANCE,
      maxAttenuation: MAX_ATTENUATION,
      maxBoxEdge: MAX_BOX_EDGE,
      defaultAttenuation,
      attenuationOverrides,
    },
    lamps,
    sourceProject: doc,
    bake,
    draftJob: null,
  };
}

// ---------------------------------------------------------------------------
// Recomputation from a file (the reader page)
// ---------------------------------------------------------------------------

export interface RecomputeReport {
  ok: boolean;
  problems: string[];
  unknowns: number;
  couplings: number;
  structureSignature: string;
  lampSignature: string;
  volumeChecksum: number;
  signatureMatchesFile: boolean;
  /** Residual inf-norm recomputed from the file's stored L. */
  recomputedResidual: [number, number, number] | null;
  storedResidual: [number, number, number] | null;
  residualWithinTolerance: boolean;
  /** Max |L_recomputed_solve − L_file| per channel from a fresh independent solve. */
  freshSolveDelta: [number, number, number] | null;
  faceCount: number;
  faceMismatches: number;
  emissionWithinBounds: boolean;
  invalidLampIds: number[];
}

function buildSystemFrom(
  vol: OctreeVolume,
  box: AnalysisBox,
  defaultAttenuation: number,
  overrides: AttenuationOverride[],
): { sys: LightFieldSystem; attenuationOf: (cell: Coord3) => number } {
  const overrideMap = new Map<number, number>();
  for (const o of overrides) overrideMap.set(keyOf(vol.size, o.cell[0], o.cell[1], o.cell[2]), o.a);
  const attenuationOf = (cell: Coord3): number =>
    overrideMap.get(keyOf(vol.size, cell[0], cell[1], cell[2])) ?? defaultAttenuation;
  const sys = new LightFieldSystem(
    box,
    (cell) => vol.get(cell[0], cell[1], cell[2]) !== 0,
    attenuationOf,
  );
  return { sys, attenuationOf };
}

/**
 * Rebuild the system described by a parsed bake file, recompute every residual
 * against the stored field and re-derive every face colour. A fresh
 * independent solve is run as well so the file's numbers are checked against
 * a recomputed answer rather than trusted.
 */
export function recomputeFromBakeDoc(doc: BakeDoc): RecomputeReport {
  const problems: string[] = [];
  const { volume } = parseAndBuild(JSON.parse(JSON.stringify(doc.sourceProject)));
  const { sys } = buildSystemFrom(
    volume,
    doc.analysisBox,
    doc.parameters.defaultAttenuation,
    doc.parameters.attenuationOverrides,
  );

  const invalidLampIds: number[] = [];
  for (const lamp of doc.lamps) {
    if (!sys.isAirCell(lamp.cell)) invalidLampIds.push(lamp.id);
  }

  let emissionWithinBounds = true;
  let E: ReturnType<LightFieldSystem['buildEmission']> | null = null;
  try {
    E = sys.buildEmission(doc.lamps);
  } catch (e) {
    emissionWithinBounds = false;
    problems.push(e instanceof Error ? e.message : String(e));
  }

  const structureSignature = sys.structureSignature();
  const ls = lampSignature(doc.lamps);
  const volumeChecksum = volume.checksum();
  const signatureMatchesFile =
    !!doc.bake && doc.bake.structureSignature === structureSignature &&
    doc.bake.lampSignature === ls && doc.bake.volumeChecksum === volumeChecksum;
  if (doc.bake && !signatureMatchesFile) {
    problems.push('文件内确认光场的结构/灯/校验和签名与当前重建结果不一致，属于旧光场');
  }

  let recomputedResidual: [number, number, number] | null = null;
  let residualWithinTolerance = false;
  let freshSolveDelta: [number, number, number] | null = null;
  let faceCount = 0;
  let faceMismatches = 0;

  if (doc.bake && E) {
    const field = doc.bake.field;
    // The file's air-cell ordering must match the freshly built system.
    let orderingOk = field.airCells.length === sys.airCells.length;
    if (orderingOk) {
      for (let i = 0; i < sys.airCells.length; i++) {
        if (!sameCell(field.airCells[i], sys.airCells[i])) {
          orderingOk = false;
          break;
        }
      }
    }
    if (!orderingOk) {
      problems.push('文件格场的空气格顺序/数量与重建系统不一致');
    } else {
      recomputedResidual = [0, 0, 0];
      const Lfile: [Float64Array, Float64Array, Float64Array] = [
        Float64Array.from(field.L[0]),
        Float64Array.from(field.L[1]),
        Float64Array.from(field.L[2]),
      ];
      for (let c = 0; c < 3; c++) {
        recomputedResidual[c] = sys.residualNorm(Lfile[c], E[c]);
      }
      residualWithinTolerance = recomputedResidual.every((r) => r <= RESIDUAL_TOLERANCE);
      if (!residualWithinTolerance) problems.push('重算残差超过 2e-7，文件中的光场不能确认');

      // Fresh independent Jacobi solve, then compare against the stored field.
      freshSolveDelta = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const out = sys.solveJacobi(E[c]);
        let maxDelta = 0;
        for (let i = 0; i < sys.n; i++) {
          maxDelta = Math.max(maxDelta, Math.abs(out.L[i] - Lfile[c][i]));
        }
        freshSolveDelta[c] = maxDelta;
        if (maxDelta > 1e-6) problems.push(`通道 ${c} 重新求解与文件 L 的最大差 ${maxDelta} 超过 1e-6`);
      }

      // Re-derive face colours and compare.
      const material01Of = (cell: Coord3): [number, number, number] => {
        const matId = volume.get(cell[0], cell[1], cell[2]);
        const mat = doc.sourceProject.materials.find((m) => m.id === matId);
        if (!mat) return [0, 0, 0];
        return [mat.rgb[0] / 255, mat.rgb[1] / 255, mat.rgb[2] / 255];
      };
      const freshFaces = sys.deriveFaceColors(Lfile, material01Of, () => undefined);
      faceCount = freshFaces.length;
      const fileFaceKey = new Map<string, SerializedBakeFace>();
      for (const f of doc.bake.faces) {
        fileFaceKey.set(`${f.cell.join(',')}|${f.normal.join(',')}`, f);
      }
      for (const f of freshFaces) {
        const key = `${f.cell.join(',')}|${f.normal.join(',')}`;
        const old = fileFaceKey.get(key);
        if (!old) {
          faceMismatches++;
          continue;
        }
        for (let c = 0; c < 3; c++) {
          if (Math.abs(old.rgb01[c] - f.rgb01[c]) > 1e-9) faceMismatches++;
          if (Math.abs(old.L[c] - f.L[c]) > 1e-6) faceMismatches++;
        }
      }
      if (faceMismatches > 0) problems.push(`面色重算有 ${faceMismatches} 项不一致`);
      if (freshFaces.length !== doc.bake.faces.length) {
        problems.push(`面色数量不一致：文件 ${doc.bake.faces.length} / 重算 ${freshFaces.length}`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    unknowns: sys.n,
    couplings: sys.countCouplings().undirected,
    structureSignature,
    lampSignature: ls,
    volumeChecksum,
    signatureMatchesFile,
    recomputedResidual,
    storedResidual: doc.bake ? [...doc.bake.residual] as [number, number, number] : null,
    residualWithinTolerance,
    freshSolveDelta,
    faceCount,
    faceMismatches,
    emissionWithinBounds,
    invalidLampIds,
  };
}

/** Rebuild a system + field view from a BakeBlock (used when reopening a project). */
export function restoreSystem(
  vol: OctreeVolume,
  block: BakeBlock,
): { sys: LightFieldSystem; attenuationOf: (cell: Coord3) => number } | null {
  if (!block.box) return null;
  return buildSystemFrom(vol, block.box, block.defaultAttenuation, block.attenuationOverrides);
}

export function fieldToResult(confirmed: ConfirmedBake): BakeResult {
  const f = confirmed.field;
  const L: [Float64Array, Float64Array, Float64Array] = [
    Float64Array.from(f.L[0]),
    Float64Array.from(f.L[1]),
    Float64Array.from(f.L[2]),
  ];
  const E: [Float64Array, Float64Array, Float64Array] = [
    Float64Array.from(f.emission[0]),
    Float64Array.from(f.emission[1]),
    Float64Array.from(f.emission[2]),
  ];
  return {
    L,
    E,
    stats: confirmed.stats,
    faces: confirmed.faces.map((sf) => ({
      cell: sf.cell,
      normal: sf.normal,
      lightCell: sf.lightCell,
      L: sf.L,
      rgb01: sf.rgb01,
    })),
    iterations: confirmed.iterations,
    residual: toTriple(confirmed.residual),
    accepted: confirmed.residual.every((r) => r <= RESIDUAL_TOLERANCE),
  };
}

export { serializeField };
export { ProjectImportError };
