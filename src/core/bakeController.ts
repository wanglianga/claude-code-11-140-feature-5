import { keyOf } from './coords';
import type { ProjectController } from './controller';
import {
  attachFaceColors,
  blankStats,
  LightFieldError,
  LightFieldSystem,
  MAX_ATTENUATION,
  MAX_JACOBI_ITERATIONS,
  RESIDUAL_TOLERANCE,
  sameCell,
  toTriple,
  type BakeResult,
  type LampDef,
  type SolveMethod,
} from './lightfield';
import {
  buildBakeDoc,
  emptyBakeBlock,
  lampSignature,
  serializeBakeFace,
  type BakeBlock,
  type BakeDoc,
  type ConfirmedBake,
  type DraftJob,
} from './bakeDoc';
import type { Coord3, MaterialDef } from './types';

/**
 * Framework-agnostic bake state machine.
 *
 * Owns the analysis box, lamps, per-cell attenuation, the prepared linear
 * system, the cancelable solve job and the confirmed field. The confirmed
 * field is kept *separately* from the pending inputs: once the box, the walls,
 * the attenuation map or the lamps change, the old confirmation is retained
 * for inspection but marked stale and can never become the current product.
 * Lamps covered by a new wall are listed as invalid (never silently moved) and
 * block every new confirmation.
 */

export type BakePhase =
  | 'no-box'
  | 'draft'
  | 'prepared'
  | 'running'
  | 'cancelled'
  | 'confirmed'
  | 'stale-confirmed';

export interface CellInspection {
  cell: Coord3;
  inBox: boolean;
  solid: boolean;
  attenuation: number | null;
  airIndex: number;
  emission: [number, number, number] | null;
  L: [number, number, number] | null;
  /** Equation per channel: L = E + (a/6)·ΣL_neighbour, with the neighbour sum shown. */
  neighbourSum: [number, number, number] | null;
  rhs: [number, number, number] | null;
  residual: [number, number, number] | null;
  /** Solid-cell exposed faces: lighting air cell, its L, source and derived colour. */
  faces: Array<{
    normal: Coord3;
    lightCell: Coord3 | null;
    L: [number, number, number] | null;
    sourceRgb01: [number, number, number];
    derivedRgb01: [number, number, number];
  }>;
}

interface FactorCache {
  signature: string;
  lu: Float64Array;
  pivot: Int32Array;
}

interface RunningState {
  cancel: { cancelled: boolean };
  channel: number;
  iteration: number;
  lastResidual: number;
}

export class BakeController {
  private project: ProjectController;
  block: BakeBlock = emptyBakeBlock();
  private sys: LightFieldSystem | null = null;
  private factor: FactorCache | null = null;
  /** Last solved-but-not-confirmed result (running preview / cancelled draft). */
  private pendingResult: BakeResult | null = null;
  private running: RunningState | null = null;
  private listeners = new Set<() => void>();

  constructor(project: ProjectController) {
    this.project = project;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(): void {
    for (const fn of this.listeners) fn();
  }

  get volume(): ProjectController['vol'] {
    return this.project.vol;
  }

  get materials(): MaterialDef[] {
    return this.project.doc.materials;
  }

  get system(): LightFieldSystem | null {
    return this.sys;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /** Whether an LU factorisation is cached for the current wall structure. */
  get hasCachedFactor(): boolean {
    return !!this.factor && !!this.sys && this.factor.signature === this.sys.structureSignature();
  }

  get confirmed(): ConfirmedBake | null {
    return this.block.confirmed;
  }

  get pending(): BakeResult | null {
    return this.pendingResult;
  }

  // --------------------------------------------------------------- box / lamps

  setBox(lo: Coord3, hi: Coord3): void {
    this.assertNotRunning();
    this.block.box = {
      lo: [Math.min(lo[0], hi[0]), Math.min(lo[1], hi[1]), Math.min(lo[2], hi[2])],
      hi: [Math.max(lo[0], hi[0]), Math.max(lo[1], hi[1]), Math.max(lo[2], hi[2])],
    };
    this.block.prepared = null;
    this.block.draftJob = null;
    this.pendingResult = null;
    this.factor = null;
    this.sys = null;
    this.emit();
  }

  clearBox(): void {
    this.assertNotRunning();
    this.block = emptyBakeBlock();
    this.sys = null;
    this.factor = null;
    this.pendingResult = null;
    this.emit();
  }

  addLamp(cell: Coord3, rgb: [number, number, number]): number {
    this.assertNotRunning();
    if (!this.block.box) throw new LightFieldError('请先选择分析盒', 'box');
    const id = this.block.lamps.reduce((m, l) => Math.max(m, l.id), -1) + 1;
    this.block.lamps.push({ id, cell: [cell[0], cell[1], cell[2]], rgb: [rgb[0], rgb[1], rgb[2]] });
    this.block.draftJob = null;
    this.emit();
    return id;
  }

  updateLampRgb(id: number, rgb: [number, number, number]): void {
    this.assertNotRunning();
    const lamp = this.block.lamps.find((l) => l.id === id);
    if (!lamp) throw new LightFieldError(`灯 #${id} 不存在`, `lamps[${id}]`);
    lamp.rgb = [rgb[0], rgb[1], rgb[2]];
    this.block.draftJob = null;
    this.emit();
  }

  moveLamp(id: number, cell: Coord3): void {
    this.assertNotRunning();
    const lamp = this.block.lamps.find((l) => l.id === id);
    if (!lamp) throw new LightFieldError(`灯 #${id} 不存在`, `lamps[${id}]`);
    lamp.cell = [cell[0], cell[1], cell[2]];
    this.block.draftJob = null;
    this.emit();
  }

  removeLamp(id: number): void {
    this.assertNotRunning();
    this.block.lamps = this.block.lamps.filter((l) => l.id !== id);
    this.block.invalidLampIds = this.block.invalidLampIds.filter((x) => x !== id);
    this.block.draftJob = null;
    this.emit();
  }

  setMethod(method: SolveMethod): void {
    this.assertNotRunning();
    this.block.method = method;
    this.emit();
  }

  setDefaultAttenuation(a: number): void {
    this.assertNotRunning();
    if (!(a >= 0 && a <= MAX_ATTENUATION)) {
      throw new LightFieldError(`默认衰减必须在 0..${MAX_ATTENUATION}`, 'defaultAttenuation');
    }
    this.block.defaultAttenuation = a;
    this.block.prepared = null;
    this.block.draftJob = null;
    this.emit();
  }

  setCellAttenuation(cell: Coord3, a: number | null): void {
    this.assertNotRunning();
    const k = keyOf(this.volume.size, cell[0], cell[1], cell[2]);
    this.block.attenuationOverrides = this.block.attenuationOverrides.filter(
      (o) => keyOf(this.volume.size, o.cell[0], o.cell[1], o.cell[2]) !== k,
    );
    if (a !== null) {
      if (!(a >= 0 && a <= MAX_ATTENUATION)) {
        throw new LightFieldError(`格衰减必须在 0..${MAX_ATTENUATION}`, 'attenuation');
      }
      this.block.attenuationOverrides.push({ cell: [cell[0], cell[1], cell[2]], a });
    }
    this.block.prepared = null;
    this.block.draftJob = null;
    this.emit();
  }

  attenuationAt(cell: Coord3): number {
    const k = keyOf(this.volume.size, cell[0], cell[1], cell[2]);
    const ov = this.block.attenuationOverrides.find(
      (o) => keyOf(this.volume.size, o.cell[0], o.cell[1], o.cell[2]) === k,
    );
    return ov ? ov.a : this.block.defaultAttenuation;
  }

  // --------------------------------------------------------------- validity

  /** Lamps that do not currently sit in an in-box air cell (wall-covered etc.). */
  computeInvalidLampIds(sys: LightFieldSystem | null): number[] {
    if (!sys) return this.block.lamps.map((l) => l.id);
    const invalid: number[] = [];
    for (const lamp of this.block.lamps) {
      if (!sys.isAirCell(lamp.cell)) invalid.push(lamp.id);
    }
    return invalid;
  }

  /** Rebuild the system after any wall/box/attenuation change. */
  prepare(): LightFieldSystem {
    if (!this.block.box) throw new LightFieldError('尚未选择分析盒', 'box');
    const sys = new LightFieldSystem(
      this.block.box,
      (cell) => this.volume.get(cell[0], cell[1], cell[2]) !== 0,
      (cell) => this.attenuationAt(cell),
    );
    const signature = sys.structureSignature();
    if (this.factor && this.factor.signature !== signature) this.factor = null;
    this.sys = sys;
    this.block.invalidLampIds = this.computeInvalidLampIds(sys);
    this.block.prepared = {
      structureSignature: signature,
      volumeChecksum: this.volume.checksum(),
      lampSignature: lampSignature(this.block.lamps),
      preparedAt: new Date().toISOString(),
    };
    this.emit();
    return sys;
  }

  /** Called by the App whenever the volume changes (edit / undo / redo / load). */
  onVolumeChanged(): void {
    if (this.isRunning) {
      this.cancelBake();
    }
    if (this.block.box) {
      // Rebuild immediately so validity/staleness reflect the new walls.
      try {
        this.prepare();
      } catch {
        this.sys = null;
      }
    }
    this.block.invalidLampIds = this.computeInvalidLampIds(this.sys);
    this.pendingResult = null;
    this.block.draftJob = null;
    this.emit();
  }

  /** Structural signature of the currently prepared system, if any. */
  currentSignature(): string | null {
    return this.sys ? this.sys.structureSignature() : null;
  }

  /** True when the confirmed field matches the current walls, box, lamps. */
  get confirmedIsCurrent(): boolean {
    const c = this.block.confirmed;
    if (!c || !this.sys) return false;
    return (
      c.structureSignature === this.sys.structureSignature() &&
      c.lampSignature === lampSignature(this.block.lamps) &&
      c.volumeChecksum === this.volume.checksum()
    );
  }

  get confirmedIsStale(): boolean {
    return this.block.confirmed !== null && !this.confirmedIsCurrent;
  }

  get phase(): BakePhase {
    if (this.isRunning) return 'running';
    if (!this.block.box) return 'no-box';
    if (this.block.draftJob) return 'cancelled';
    if (this.block.confirmed) return this.confirmedIsCurrent ? 'confirmed' : 'stale-confirmed';
    if (this.block.prepared) return 'prepared';
    return 'draft';
  }

  get hasInvalidLamps(): boolean {
    return this.block.invalidLampIds.length > 0;
  }

  // --------------------------------------------------------------- solving

  private assertNotRunning(): void {
    if (this.isRunning) throw new LightFieldError('烘焙作业进行中，请先取消', 'running');
  }

  private material01Of(cell: Coord3): [number, number, number] {
    const matId = this.volume.get(cell[0], cell[1], cell[2]);
    const mat = this.materials.find((m) => m.id === matId);
    if (!mat) return [0, 0, 0];
    return [mat.rgb[0] / 255, mat.rgb[1] / 255, mat.rgb[2] / 255];
  }

  /** Run (or resume) the bake. Throws on invalid lamps / rejected emission. */
  async runBake(opts: { resume?: boolean; onProgress?: (channel: number, it: number, r: number) => void } = {}): Promise<ConfirmedBake> {
    if (this.isRunning) throw new LightFieldError('烘焙作业已在进行中', 'running');
    const sys = this.sys ?? this.prepare();
    this.block.invalidLampIds = this.computeInvalidLampIds(sys);
    if (this.block.invalidLampIds.length > 0) {
      throw new LightFieldError(
        `存在 ${this.block.invalidLampIds.length} 个无效灯（被墙覆盖或在盒外）：#${this.block.invalidLampIds.join(', ')}；请移动或删除后再烘焙，不会自动挪灯`,
        'invalidLamps',
      );
    }
    if (this.block.lamps.length === 0) {
      throw new LightFieldError('盒内没有灯，E 全为 0；请先在空气格放灯', 'lamps');
    }
    // Emission validation up front (rejects E outside [0,1]).
    sys.buildEmission(this.block.lamps);

    const cancel = { cancelled: false };
    this.running = { cancel, channel: 0, iteration: 0, lastResidual: Infinity };
    this.liveIterate = null;
    this.emit();

    let result: BakeResult;
    let reusedFactor = false;
    // Let the UI paint the running state before the (short, n ≤ 512) blocking work.
    await new Promise((r) => setTimeout(r, 0));
    if (this.block.method === 'lu') {
      if (this.factor && this.factor.signature === sys.structureSignature()) {
        reusedFactor = true;
        result = solveChannelsWithFactor(sys, this.block.lamps, this.factor, cancel, 0);
      } else {
        // Factorise once, cache it for later lamp-only re-bakes, then run the
        // three back substitutions against the cached factor.
        const f = sys.factorizeLU();
        this.factor = { signature: sys.structureSignature(), lu: f.lu, pivot: f.pivot };
        result = solveChannelsWithFactor(sys, this.block.lamps, this.factor, cancel, f.prepareMs);
      }
    } else {
      // Chunked synchronous sweeps driven from the event loop so the UI can
      // cancel at any chunk boundary and watch the residual fall in real time.
      result = await this.runJacobiChunked(sys, cancel, opts.onProgress);
    }

    if (cancel.cancelled) {
      this.running = null;
      this.pendingResult = result ?? null;
      this.persistDraft(result);
      this.emit();
      throw new LightFieldError('烘焙已取消，仅保留未完成状态', 'cancel');
    }
    if (!result.accepted) {
      this.running = null;
      throw new LightFieldError(
        `残差无穷范数 ${Math.max(...result.residual)} 超过 ${RESIDUAL_TOLERANCE}，不能确认`,
        'residual',
      );
    }

    attachFaceColors(sys, result, (cell) => this.material01Of(cell));
    const confirmed: ConfirmedBake = {
      structureSignature: sys.structureSignature(),
      volumeChecksum: this.volume.checksum(),
      lampSignature: lampSignature(this.block.lamps),
      confirmedAt: new Date().toISOString(),
      field: {
        airCells: sys.airCells.map((c) => [c[0], c[1], c[2]]),
        attenuation: Array.from(sys.airAttenuation),
        emission: [Array.from(result.E[0]), Array.from(result.E[1]), Array.from(result.E[2])],
        L: [Array.from(result.L[0]), Array.from(result.L[1]), Array.from(result.L[2])],
        residual: toTriple(result.residual),
        iterations: result.iterations,
        method: this.block.method,
      },
      faces: result.faces.map(serializeBakeFace),
      residual: [...result.residual] as [number, number, number],
      iterations: result.iterations,
      method: this.block.method,
      stats: result.stats,
    };
    this.block.confirmed = confirmed;
    this.block.draftJob = null;
    this.block.prepared = {
      structureSignature: sys.structureSignature(),
      volumeChecksum: this.volume.checksum(),
      lampSignature: lampSignature(this.block.lamps),
      preparedAt: this.block.prepared?.preparedAt ?? new Date().toISOString(),
    };
    this.pendingResult = null;
    this.running = null;
    this.liveIterate = null;
    if (reusedFactor) {
      for (const s of result.stats) s.prepareMs = 0;
    }
    this.emit();
    return confirmed;
  }

  cancelBake(): void {
    if (this.running) this.running.cancel.cancelled = true;
  }

  /** Live progress snapshot for the UI while a Jacobi job is running. */
  get progress(): { channel: number; iteration: number; residual: number } | null {
    if (!this.running) return null;
    return { channel: this.running.channel, iteration: this.running.iteration, residual: this.running.lastResidual };
  }

  private updateRunning(channel: number, iteration: number, residual: number): void {
    if (this.running) {
      this.running.channel = channel;
      this.running.iteration = iteration;
      this.running.lastResidual = residual;
    }
  }

  /**
   * Drive the synchronous Jacobi sweeps from the async job in chunks. Each
   * chunk is a fixed number of real equation updates; between chunks the job
   * yields to the event loop, emits progress and polls the cancel flag. On
   * cancel the unfinished iterate is retained as a draft (never confirmed).
   */
  private async runJacobiChunked(
    sys: LightFieldSystem,
    cancel: { cancelled: boolean },
    onProgress?: (channel: number, it: number, r: number) => void,
  ): Promise<BakeResult> {
    const CHUNK = 64;
    const E = sys.buildEmission(this.block.lamps);
    const L: [Float64Array, Float64Array, Float64Array] = [
      new Float64Array(sys.n), new Float64Array(sys.n), new Float64Array(sys.n),
    ];
    const stats: BakeResult['stats'] = [
      blankStats('jacobi', sys.n), blankStats('jacobi', sys.n), blankStats('jacobi', sys.n),
    ];
    const { undirected, directed } = sys.countCouplings();
    const residual: [number, number, number] = [0, 0, 0];
    const perIter: [number, number, number] = [0, 0, 0];
    const perMs: [number, number, number] = [0, 0, 0];
    const yieldFrame = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    // A retained cancelled draft with matching dimensions is a valid non-negative
    // warm start: resume from its iterate instead of restarting at L0 = E.
    const draft = this.block.draftJob;
    const warm =
      draft && draft.L.length === 3 && draft.L.every((arr) => arr.length === sys.n)
        ? (draft.L.map((arr) => {
            const a = Float64Array.from(arr);
            for (let i = 0; i < a.length; i++) if (a[i] < 0) a[i] = 0; // field must stay non-negative
            return a;
          }) as [Float64Array, Float64Array, Float64Array])
        : null;

    for (let c = 0; c < 3; c++) {
      const t0 = nowMs();
      let Lc = warm ? Float64Array.from(warm[c]) : Float64Array.from(E[c]);
      let it = 0;
      let r = sys.residualNorm(Lc, E[c]);
      this.updateRunning(c, it, r);
      onProgress?.(c, it, r);
      while (r > RESIDUAL_TOLERANCE && it < MAX_JACOBI_ITERATIONS) {
        if (cancel.cancelled) {
          L[c] = Lc;
          residual[c] = r;
          perIter[c] = it;
          perMs[c] = nowMs() - t0;
          for (let cc = c + 1; cc < 3; cc++) {
            L[cc] = Float64Array.from(E[cc]);
            residual[cc] = sys.residualNorm(L[cc], E[cc]);
          }
          for (let cc = 0; cc < 3; cc++) {
            stats[cc] = {
              method: 'jacobi', unknowns: sys.n, couplings: undirected, directedCouplings: directed,
              iterations: perIter[cc] ?? 0, residual: residual[cc], prepareMs: 0,
              solveMs: perMs[cc] ?? 0, accepted: residual[cc] <= RESIDUAL_TOLERANCE,
            };
          }
          const draft: BakeResult = {
            L, E, stats, faces: [],
            iterations: perIter.reduce((a, b) => a + b, 0) + it, residual, accepted: false,
          };
          this.running = null;
          // A wall/box change during the awaits replaces this.sys; never write
          // a draft computed against a superseded structure back as state.
          if (this.sys === sys) {
            this.pendingResult = draft;
            this.persistDraft(draft);
          }
          this.emit();
          throw new LightFieldError('烘焙已取消，仅保留未完成迭代状态', 'cancel');
        }
        for (let k = 0; k < CHUNK && r > RESIDUAL_TOLERANCE && it < MAX_JACOBI_ITERATIONS; k++) {
          const s = sys.jacobiSweep(E[c], Lc);
          Lc = s.next;
          r = s.residual;
          it++;
        }
        this.updateRunning(c, it, r);
        onProgress?.(c, it, r);
        this.liveIterate = { channel: c, L: Lc, E: E[c], residual: r, iterations: it };
        this.emit();
        await yieldFrame();
      }
      L[c] = Lc;
      residual[c] = r;
      perIter[c] = it;
      perMs[c] = nowMs() - t0;
      stats[c] = {
        method: 'jacobi', unknowns: sys.n, couplings: undirected, directedCouplings: directed,
        iterations: it, residual: r, prepareMs: 0, solveMs: perMs[c], accepted: r <= RESIDUAL_TOLERANCE,
      };
    }
    const accepted = residual.every((x) => x <= RESIDUAL_TOLERANCE);
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < sys.n; i++) {
        if (L[c][i] < 0) {
          if (L[c][i] < -1e-9) throw new LightFieldError('求解出现负光场，拒绝确认', 'solution');
          L[c][i] = 0;
        }
      }
    }
    return { L, E, stats, faces: [], iterations: perIter.reduce((a, b) => a + b, 0), residual, accepted };
  }

  /** Latest in-progress iterate (drives a live field view while solving). */
  liveIterate: { channel: number; L: Float64Array; E: Float64Array; residual: number; iterations: number } | null = null;

  private persistDraft(result: BakeResult | null): void {
    if (!result || !this.sys) {
      this.block.draftJob = null;
      return;
    }
    const draft: DraftJob = {
      startedAt: new Date().toISOString(),
      cancelledAt: new Date().toISOString(),
      channel: 0,
      perChannelIterations: [result.stats[0]?.iterations ?? 0, result.stats[1]?.iterations ?? 0, result.stats[2]?.iterations ?? 0],
      residual: [...result.residual] as [number, number, number],
      L: [Array.from(result.L[0]), Array.from(result.L[1]), Array.from(result.L[2])],
    };
    this.block.draftJob = draft;
  }

  // --------------------------------------------------------------- inspection

  inspectCell(cell: Coord3): CellInspection {
    const sys = this.sys;
    const inBox = !!sys && sys.containsCell(cell);
    const solid = this.volume.get(cell[0], cell[1], cell[2]) !== 0;
    const base: CellInspection = {
      cell: [cell[0], cell[1], cell[2]],
      inBox,
      solid,
      attenuation: null,
      airIndex: -1,
      emission: null,
      L: null,
      neighbourSum: null,
      rhs: null,
      residual: null,
      faces: [],
    };
    if (!sys || !inBox) return base;

    const view = this.activeResult();
    if (!solid) {
      const ai = sys.airIndexAt(cell);
      base.airIndex = ai;
      base.attenuation = sys.airAttenuation[ai];
      if (view) {
        const E = view.E;
        const L = view.L;
        base.emission = [E[0][ai], E[1][ai], E[2][ai]];
        base.L = [L[0][ai], L[1][ai], L[2][ai]];
        const nb = sys.airNeighbourIndices(ai);
        const sum: [number, number, number] = [0, 0, 0];
        for (const j of nb) for (let c = 0; c < 3; c++) sum[c] += L[c][j];
        base.neighbourSum = sum;
        const rhs: [number, number, number] = [0, 0, 0];
        const coef = sys.airAttenuation[ai] / 6;
        for (let c = 0; c < 3; c++) rhs[c] = E[c][ai] + coef * sum[c];
        base.rhs = rhs;
        base.residual = [
          Math.abs(rhs[0] - L[0][ai]),
          Math.abs(rhs[1] - L[1][ai]),
          Math.abs(rhs[2] - L[2][ai]),
        ];
      }
      return base;
    }

    // Solid cell: every exposed face and its derived colour.
    const normals: Coord3[] = [
      [1, 0, 0], [-1, 0, 0],
      [0, 1, 0], [0, -1, 0],
      [0, 0, 1], [0, 0, -1],
    ];
    const source = this.material01Of(cell);
    for (const n of normals) {
      const neighbour: Coord3 = [cell[0] + n[0], cell[1] + n[1], cell[2] + n[2]];
      const ai = sys.airIndexAt(neighbour);
      let Lv: [number, number, number] | null = null;
      let derived: [number, number, number] = [0, 0, 0];
      if (ai >= 0 && view) {
        Lv = [view.L[0][ai], view.L[1][ai], view.L[2][ai]];
        derived = [
          source[0] * (Lv[0] / (1 + Lv[0])),
          source[1] * (Lv[1] / (1 + Lv[1])),
          source[2] * (Lv[2] / (1 + Lv[2])),
        ];
      }
      base.faces.push({ normal: n, lightCell: ai >= 0 ? neighbour : null, L: Lv, sourceRgb01: source, derivedRgb01: derived });
    }
    return base;
  }

  /** The field used for display: a current confirmation, else a pending draft. */
  activeResult(): BakeResult | null {
    if (this.confirmedIsCurrent && this.block.confirmed) {
      return resultFromConfirmed(this.block.confirmed);
    }
    return this.pendingResult;
  }

  /** Confirmed field even when stale (read-only inspection). */
  staleResult(): BakeResult | null {
    if (!this.block.confirmed) return null;
    return resultFromConfirmed(this.block.confirmed);
  }

  /** Lookup of derived face colours for the WebGL/section view. */
  faceColorMap(): Map<string, [number, number, number]> {
    const map = new Map<string, [number, number, number]>();
    const result = this.activeResult();
    if (!result || !this.sys) return map;
    for (const f of result.faces) {
      map.set(`${f.cell.join(',')}|${f.normal.join(',')}`, f.rgb01);
    }
    return map;
  }

  /** Section raster overlay source (actual L for air; average derived tint for solid). */
  sectionBakeSource(): import('./section').SectionBakeSource | null {
    const sys = this.sys;
    const result = this.activeResult();
    if (!sys || !result) return null;
    const normals: Coord3[] = [
      [1, 0, 0], [-1, 0, 0],
      [0, 1, 0], [0, -1, 0],
      [0, 0, 1], [0, 0, -1],
    ];
    return {
      isInBox: (cell) => sys.containsCell(cell),
      airL: (cell) => {
        const ai = sys.airIndexAt(cell);
        if (ai < 0) return null;
        return [result.L[0][ai], result.L[1][ai], result.L[2][ai]];
      },
      solidTint: (cell) => {
        let r = 0, g = 0, b = 0, count = 0;
        const source = this.material01Of(cell);
        for (const n of normals) {
          const neighbour: Coord3 = [cell[0] + n[0], cell[1] + n[1], cell[2] + n[2]];
          const ai = sys.airIndexAt(neighbour);
          if (ai < 0) continue;
          const Lv: [number, number, number] = [result.L[0][ai], result.L[1][ai], result.L[2][ai]];
          r += source[0] * (Lv[0] / (1 + Lv[0]));
          g += source[1] * (Lv[1] / (1 + Lv[1]));
          b += source[2] * (Lv[2] / (1 + Lv[2]));
          count++;
        }
        if (count === 0) return null;
        return [r / count, g / count, b / count];
      },
    };
  }

  // --------------------------------------------------------------- persistence

  toBlock(): BakeBlock {
    return this.block;
  }

  loadBlock(block: BakeBlock): void {
    this.assertNotRunning();
    this.block = block;
    this.sys = null;
    this.factor = null;
    this.pendingResult = null;
    if (block.box) {
      try {
        this.prepare();
      } catch {
        this.sys = null;
      }
    }
    this.emit();
  }

  toExportDoc(): BakeDoc {
    return buildBakeDoc(this.block, this.project.toDoc());
  }

  /** Lamp helper for UI picking. */
  lampAt(cell: Coord3): LampDef | undefined {
    return this.block.lamps.find((l) => sameCell(l.cell, cell));
  }
}

function resultFromConfirmed(confirmed: ConfirmedBake): BakeResult {
  const f = confirmed.field;
  return {
    L: [Float64Array.from(f.L[0]), Float64Array.from(f.L[1]), Float64Array.from(f.L[2])],
    E: [Float64Array.from(f.emission[0]), Float64Array.from(f.emission[1]), Float64Array.from(f.emission[2])],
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

/** LU path that reuses a cached factorisation (only back-substitution runs). */
function solveChannelsWithFactor(
  sys: LightFieldSystem,
  lamps: readonly LampDef[],
  factor: FactorCache,
  cancel: { cancelled: boolean },
  prepareMs = 0,
): BakeResult {
  const E = sys.buildEmission(lamps);
  const L: [Float64Array, Float64Array, Float64Array] = [
    new Float64Array(sys.n), new Float64Array(sys.n), new Float64Array(sys.n),
  ];
  const stats: BakeResult['stats'] = [
    blankStats('lu', sys.n), blankStats('lu', sys.n), blankStats('lu', sys.n),
  ];
  const { undirected, directed } = sys.countCouplings();
  const residual: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    L[c] = sys.solveLU(factor.lu, factor.pivot, E[c]);
    const solveMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    residual[c] = sys.residualNorm(L[c], E[c]);
    stats[c] = {
      method: 'lu', unknowns: sys.n, couplings: undirected, directedCouplings: directed,
      iterations: 0, residual: residual[c], prepareMs: c === 0 ? prepareMs : 0, solveMs,
      accepted: residual[c] <= RESIDUAL_TOLERANCE,
    };
  }
  void cancel;
  const accepted = residual.every((r) => r <= RESIDUAL_TOLERANCE);
  for (let c = 0; c < 3; c++) for (let i = 0; i < sys.n; i++) if (L[c][i] < 0 && L[c][i] < -1e-9) {
    throw new LightFieldError('求解出现负光场，拒绝确认', 'solution');
  } else if (L[c][i] < 0) L[c][i] = 0;
  return { L, E, stats, faces: [], iterations: 0, residual, accepted };
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}
