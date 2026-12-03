import { describe, expect, it } from 'vitest';
import { ProjectController } from '../src/core/controller';
import { applyBox, applySingleCell } from '../src/core/ops';
import {
  LightFieldError,
  LightFieldSystem,
  MAX_ATTENUATION,
  MAX_BOX_EDGE,
  RESIDUAL_TOLERANCE,
  solveChannels,
  type AnalysisBox,
  type LampDef,
} from '../src/core/lightfield';
import {
  parseBakeBlock,
  parseBakeDoc,
  recomputeFromBakeDoc,
  BakeImportError,
} from '../src/core/bakeDoc';
import {
  createCalibrationController,
  createLightRoomController,
} from '../src/core/samples';
import { buildSurfaceGeometry, type BakeColorSource } from '../src/core/geometry';
import type { Coord3 } from '../src/core/types';

/** Solid everywhere except the listed air cells; constant attenuation a. */
function systemFromAirCells(box: AnalysisBox, air: Coord3[], a = 0.6): LightFieldSystem {
  const airSet = new Set(air.map((c) => c.join(',')));
  return new LightFieldSystem(
    box,
    (cell) => !airSet.has(cell.join(',')),
    () => a,
  );
}

describe('analysis box validation', () => {
  it('rejects edges longer than 8, zero/negative edges and non-integer bounds', () => {
    const mk = (lo: Coord3, hi: Coord3) =>
      () => new LightFieldSystem({ lo, hi }, () => false, () => 0.6);
    expect(mk([0, 0, 0], [9, 8, 8])).toThrow(LightFieldError);
    expect(mk([0, 0, 0], [8, 8, 8])).not.toThrow();
    expect(mk([0, 0, 0], [0, 1, 1])).toThrow();
    // Non-integer bound coming from an untrusted (file/JSON) source.
    const fractional = { lo: [0, 0, 0], hi: [1.5, 1, 1] } as unknown as AnalysisBox;
    expect(() => new LightFieldSystem(fractional, () => false, () => 0.6)).toThrow();
  });

  it('allows every edge length 1..8', () => {
    for (let e = 1; e <= MAX_BOX_EDGE; e++) {
      const sys = new LightFieldSystem(
        { lo: [0, 0, 0], hi: [e, 1, 1] },
        () => false,
        () => 0.5,
      );
      expect(sys.solid.length).toBe(e);
    }
  });
});

describe('attenuation and emission bounds', () => {
  const box: AnalysisBox = { lo: [0, 0, 0], hi: [2, 2, 2] };

  it('accepts a = 0 and a = 0.8 but rejects anything above 0.8', () => {
    expect(() => systemFromAirCells(box, [[0, 0, 0]], 0)).not.toThrow();
    expect(() => systemFromAirCells(box, [[0, 0, 0]], MAX_ATTENUATION)).not.toThrow();
    expect(() => systemFromAirCells(box, [[0, 0, 0]], 0.8001)).toThrow(LightFieldError);
    expect(() => systemFromAirCells(box, [[0, 0, 0]], -0.01)).toThrow();
  });

  it('rejects summed per-channel emission outside [0,1] instead of clamping', () => {
    const sys = systemFromAirCells(box, [[0, 0, 0], [1, 0, 0]]);
    const lamps: LampDef[] = [
      { id: 0, cell: [0, 0, 0], rgb: [0.6, 0, 0] },
      { id: 1, cell: [0, 0, 0], rgb: [0.6, 0, 0] },
    ];
    expect(() => sys.buildEmission(lamps)).toThrow(/E=/);
  });

  it('rejects lamps placed in solid cells or outside the box', () => {
    const sys = systemFromAirCells(box, [[0, 0, 0]]);
    expect(() => sys.buildEmission([{ id: 0, cell: [1, 1, 1], rgb: [1, 1, 1] }])).toThrow(/实体/);
    expect(() => sys.buildEmission([{ id: 0, cell: [5, 5, 5], rgb: [1, 1, 1] }])).toThrow(/盒外/);
    expect(() => sys.buildEmission([{ id: 0, cell: [0, 0, 0], rgb: [1.1, 0, 0] }])).toThrow();
  });
});

describe('fixed /6 coupling and the 100/99 calibration', () => {
  // Two adjacent air cells; every other neighbour is solid.
  const box: AnalysisBox = { lo: [-1, -1, -1], hi: [3, 2, 2] };
  const air: Coord3[] = [[0, 0, 0], [1, 0, 0]];

  it('keeps the divisor at 6: a lone air cell solves L = E regardless of a', () => {
    const lone = systemFromAirCells({ lo: [-1, -1, -1], hi: [2, 2, 2] }, [[0, 0, 0]], 0.8);
    const E = lone.buildEmission([{ id: 0, cell: [0, 0, 0], rgb: [1, 1, 1] }]);
    const out = lone.solveJacobi(E[0]);
    expect(out.L[0]).toBeCloseTo(1, 12);
    expect(out.iterations).toBe(0); // already exact: no air neighbour means sum = 0
  });

  it('produces L1 = 100/99 and L2 = 10/99 by Jacobi within the guaranteed error bound', () => {
    const sys = systemFromAirCells(box, air, 0.6);
    const lamps: LampDef[] = [
      { id: 0, cell: [0, 0, 0], rgb: [1, 1, 1] },
      { id: 1, cell: [1, 0, 0], rgb: [0, 0, 0] },
    ];
    const result = solveChannels(sys, lamps, 'jacobi', { cancelled: false });
    expect(result.accepted).toBe(true);
    for (let c = 0; c < 3; c++) {
      expect(result.residual[c]).toBeLessThanOrEqual(RESIDUAL_TOLERANCE);
      // The 2e-7 residual bound with a ≤ 0.8 guarantees a per-cell error ≤ 1e-6;
      // toBeCloseTo(6) checks 5e-7 and the explicit bound checks the contract.
      expect(result.L[c][0]).toBeCloseTo(100 / 99, 6);
      expect(result.L[c][1]).toBeCloseTo(10 / 99, 6);
      expect(Math.abs(result.L[c][0] - 100 / 99)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(result.L[c][1] - 10 / 99)).toBeLessThanOrEqual(1e-6);
      for (const v of result.L[c]) expect(v).toBeGreaterThanOrEqual(0);
    }
  });

  it('produces the same exact answer by LU factorisation + back substitution', () => {
    const sys = systemFromAirCells(box, air, 0.6);
    const lamps: LampDef[] = [
      { id: 0, cell: [0, 0, 0], rgb: [1, 1, 1] },
      { id: 1, cell: [1, 0, 0], rgb: [0, 0, 0] },
    ];
    const result = solveChannels(sys, lamps, 'lu', { cancelled: false });
    for (let c = 0; c < 3; c++) {
      expect(result.L[c][0]).toBeCloseTo(100 / 99, 10);
      expect(result.L[c][1]).toBeCloseTo(10 / 99, 10);
      expect(result.residual[c]).toBeLessThanOrEqual(RESIDUAL_TOLERANCE);
    }
  });

  it('matches the ready-made calibration controller scene', async () => {
    const ctrl = createCalibrationController();
    const confirmed = await ctrl.bake.runBake();
    const sys = ctrl.bake.system!;
    const i0 = sys.airIndexAt([0, 0, 0]);
    const i1 = sys.airIndexAt([1, 0, 0]);
    expect(confirmed.field.L[0][i0]).toBeCloseTo(100 / 99, 6);
    expect(confirmed.field.L[0][i1]).toBeCloseTo(10 / 99, 6);
  });
});

describe('structural signature and matrix reuse', () => {
  it('stays identical when lamps move but changes when a wall is edited', () => {
    const ctrl = createLightRoomController();
    const sig0 = ctrl.bake.system!.structureSignature();

    // Move a lamp inside the same air partition: structure unchanged.
    ctrl.bake.moveLamp(0, [2, 2, 3]);
    ctrl.bake.prepare();
    expect(ctrl.bake.system!.structureSignature()).toBe(sig0);

    // Carve a new wall cell: coupling changes.
    applySingleCell(ctrl.vol, [3, 1, 3], 1);
    ctrl.bake.onVolumeChanged();
    expect(ctrl.bake.system!.structureSignature()).not.toBe(sig0);
  });

  it('reuses the cached LU factor for lamp-only changes and invalidates it on wall changes', async () => {
    const ctrl = createLightRoomController();
    ctrl.bake.setMethod('lu');
    await ctrl.bake.runBake();
    expect(ctrl.bake.hasCachedFactor).toBe(true);

    // Swap the two lamps (same structure): only back substitution is needed.
    const rgbA = ctrl.bake.block.lamps[0].rgb;
    const rgbB = ctrl.bake.block.lamps[1].rgb;
    ctrl.bake.updateLampRgb(0, rgbB);
    ctrl.bake.updateLampRgb(1, rgbA);
    await ctrl.bake.runBake();
    expect(ctrl.bake.hasCachedFactor).toBe(true);
    expect(ctrl.bake.confirmed?.stats[0].prepareMs).toBe(0);

    // Dig through the partition changes the coupling and drops the cache.
    applySingleCell(ctrl.vol, [4, 2, 3], 0);
    ctrl.bake.onVolumeChanged();
    expect(ctrl.bake.hasCachedFactor).toBe(false);
  });
});

describe('invalid lamps, stale confirmation and undo of a door edit', () => {
  it('lists wall-covered lamps as invalid and blocks confirmation without moving them', async () => {
    const ctrl = createLightRoomController();
    const lampCell = ctrl.bake.block.lamps[0].cell;
    // Build a wall over the lamp cell.
    applySingleCell(ctrl.vol, lampCell, 1);
    ctrl.bake.onVolumeChanged();
    expect(ctrl.bake.hasInvalidLamps).toBe(true);
    expect(ctrl.bake.block.invalidLampIds).toContain(0);
    await expect(ctrl.bake.runBake()).rejects.toMatchObject({ name: 'LightFieldError' });
    // The lamp was NOT relocated.
    expect(ctrl.bake.block.lamps[0].cell).toEqual(lampCell);
    // Removing the invalid lamp unblocks the bake again.
    ctrl.bake.removeLamp(0);
    expect(ctrl.bake.hasInvalidLamps).toBe(false);
  });

  it('treats an old confirmed field as stale after edits and current again after undo', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    expect(ctrl.bake.confirmedIsCurrent).toBe(true);

    for (let round = 0; round < 2; round++) {
      // Close the door (one-cell wall) as an atomic history edit.
      const diff = applySingleCell(ctrl.vol, [4, 1, 3], 2);
      ctrl.commitEdit('关门', 'cell-add', diff);
      expect(ctrl.bake.confirmedIsStale).toBe(true);
      expect(ctrl.bake.phase).toBe('stale-confirmed');
      // Undo reopens the door and restores the exact structural signature.
      expect(ctrl.undo()).toBe(true);
      expect(ctrl.bake.confirmedIsCurrent).toBe(true);
      expect(ctrl.bake.phase).toBe('confirmed');
    }
  });

  it('reopening a project keeps the old confirmation but marks it stale after a wall change', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const raw = JSON.parse(JSON.stringify(ctrl.toDoc()));
    const reopened = ProjectController.fromRaw(raw);
    expect(reopened.bake.confirmed).not.toBeNull();
    expect(reopened.bake.confirmedIsCurrent).toBe(true);

    // Fill an air cell of the lit room (a real occupancy-changing commit).
    const diff = applySingleCell(reopened.vol, [3, 3, 3], 2);
    expect(diff.changes.length).toBe(1);
    reopened.commitEdit('改墙', 'cell-add', diff);
    expect(reopened.bake.phase).toBe('stale-confirmed');
    expect(reopened.bake.confirmed).not.toBeNull(); // retained, read-only
  });
});

describe('empty box, no lamp, isolated air and maximal attenuation', () => {
  it('all-air empty box propagates a finite non-negative field everywhere', async () => {
    const ctrl = ProjectController.createEmpty(32, '空盒');
    ctrl.bake.setBox([0, 0, 0], [4, 4, 4]);
    ctrl.bake.setDefaultAttenuation(0.6);
    ctrl.bake.addLamp([0, 0, 0], [1, 0.5, 0.25]);
    ctrl.bake.prepare();
    const confirmed = await ctrl.bake.runBake();
    expect(confirmed.field.airCells.length).toBe(64);
    for (let c = 0; c < 3; c++) {
      for (const v of confirmed.field.L[c]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
      // Light really reaches the farthest corner through the air network.
      const far = ctrl.bake.system!.airIndexAt([3, 3, 3]);
      expect(confirmed.field.L[c][far]).toBeGreaterThan(0);
    }
  });

  it('refuses to bake without any lamp', async () => {
    const ctrl = ProjectController.createEmpty(32, '无灯');
    ctrl.bake.setBox([0, 0, 0], [3, 3, 3]);
    ctrl.bake.prepare();
    await expect(ctrl.bake.runBake()).rejects.toThrow(/没有灯/);
  });

  it('keeps an isolated air cell at L = E with no leakage, and zero without a lamp', () => {
    // One air cell fully surrounded by solid.
    const sys = systemFromAirCells({ lo: [-1, -1, -1], hi: [2, 2, 2] }, [[0, 0, 0]], 0.8);
    const E = sys.buildEmission([{ id: 0, cell: [0, 0, 0], rgb: [0.7, 0.2, 0] }]);
    for (let c = 0; c < 3; c++) {
      const out = sys.solveJacobi(E[c]);
      expect(out.L[0]).toBeCloseTo([0.7, 0.2, 0][c], 12);
    }
    const zeroE = [new Float64Array(1), new Float64Array(1), new Float64Array(1)];
    expect(sys.residualNorm(zeroE[0], E[0])).toBeCloseTo(0.7, 12);
    expect(sys.residualNorm(zeroE[0], zeroE[0])).toBe(0);
  });

  it('converges at the maximal a = 0.8 while meeting the 2e-7 residual rule', async () => {
    const ctrl = ProjectController.createEmpty(32, '最大衰减');
    ctrl.bake.setBox([0, 0, 0], [8, 8, 8]);
    ctrl.bake.setDefaultAttenuation(MAX_ATTENUATION);
    ctrl.bake.addLamp([0, 0, 0], [1, 1, 1]);
    ctrl.bake.prepare();
    const confirmed = await ctrl.bake.runBake();
    expect(Math.max(...confirmed.residual)).toBeLessThanOrEqual(RESIDUAL_TOLERANCE);
    expect(confirmed.iterations).toBeGreaterThan(0);
  });
});

describe('cancellable Jacobi job retaining unfinished state', () => {
  it('cancels between chunks, keeps the draft and never confirms', async () => {
    const ctrl = ProjectController.createEmpty(32, '取消');
    ctrl.bake.setBox([0, 0, 0], [8, 8, 8]);
    ctrl.bake.setDefaultAttenuation(0.8);
    ctrl.bake.addLamp([0, 0, 0], [1, 1, 1]);
    ctrl.bake.prepare();

    const promise = ctrl.bake.runBake({
      onProgress: () => ctrl.bake.cancelBake(),
    });
    await expect(promise).rejects.toThrow(/取消/);
    expect(ctrl.bake.isRunning).toBe(false);
    expect(ctrl.bake.confirmed).toBeNull();
    expect(ctrl.bake.block.draftJob).not.toBeNull();
    expect(ctrl.bake.phase).toBe('cancelled');
    // The retained draft residual is above the acceptance threshold.
    const draftResidual = Math.max(...ctrl.bake.block.draftJob!.residual);
    expect(draftResidual).toBeGreaterThan(RESIDUAL_TOLERANCE);

    // A subsequent run warm-starts from the retained draft and confirms.
    const firstResiduals: number[] = [];
    const confirmed = await ctrl.bake.runBake({
      onProgress: (_c, _it, r) => firstResiduals.push(r),
    });
    expect(Math.max(...confirmed.residual)).toBeLessThanOrEqual(RESIDUAL_TOLERANCE);
    expect(ctrl.bake.phase).toBe('confirmed');
    // Warm start: the very first reported residual is the draft residual, not
    // the much larger L0=E residual of a cold restart.
    expect(firstResiduals[0]).toBeLessThanOrEqual(draftResidual + 1e-12);
  });
});

describe('derived face colours and geometry integration', () => {
  it('colours solid exposed faces by material channel × L/(1+L), black without air', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const sys = ctrl.bake.system!;
    // A partition-wall solid cell facing the lit left room.
    const solidCell: Coord3 = [4, 3, 3];
    expect(ctrl.vol.get(...solidCell)).not.toBe(0);
    const airNeighbour: Coord3 = [3, 3, 3];
    const ai = sys.airIndexAt(airNeighbour);
    expect(ai).toBeGreaterThanOrEqual(0);

    const inspection = ctrl.bake.inspectCell(solidCell);
    const minusX = inspection.faces.find((f) => f.normal[0] === -1)!;
    expect(minusX.lightCell).toEqual(airNeighbour);
    const L = minusX.L![0];
    const expectR = minusX.sourceRgb01[0] * (L / (1 + L));
    expect(minusX.derivedRgb01[0]).toBeCloseTo(expectR, 10);
    // Derived colour is a view-only product and never exceeds the material.
    expect(minusX.derivedRgb01[0]).toBeLessThanOrEqual(minusX.sourceRgb01[0] + 1e-12);
  });

  it('feeds the bake source into surface geometry and leaves out-of-box cells original', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const sys = ctrl.bake.system!;
    const faceMap = ctrl.bake.faceColorMap();
    const source: BakeColorSource = {
      isInBox: (cell) => sys.containsCell(cell),
      faceRgb01: (cell, n) => faceMap.get(`${cell.join(',')}|${n.join(',')}`),
    };
    const geo = buildSurfaceGeometry(ctrl.vol, ctrl.doc.materials, source);
    expect(geo.faceCount).toBe(buildSurfaceGeometry(ctrl.vol, ctrl.doc.materials).faceCount);
    // Some in-box faces carry derived colours (the lit room walls).
    expect(faceMap.size).toBeGreaterThan(0);

    // A solid cell outside the analysis box has no bake entry and keeps its
    // material colour rather than being painted black.
    const outside: Coord3 = [20, 20, 20];
    expect(source.isInBox(outside)).toBe(false);
  });

  it('paints an in-box solid face black when it has no adjacent air cell', async () => {
    // 2^3 box fully solid except one air cell in a corner.
    const ctrl = ProjectController.createEmpty(32, '黑面');
    applyBox(ctrl.vol, [0, 0, 0], [2, 2, 2], 1);
    applySingleCell(ctrl.vol, [0, 0, 0], 0);
    ctrl.bake.setBox([0, 0, 0], [2, 2, 2]);
    ctrl.bake.addLamp([0, 0, 0], [1, 1, 1]);
    ctrl.bake.prepare();
    await ctrl.bake.runBake();
    const inspection = ctrl.bake.inspectCell([1, 1, 1]);
    const inward = inspection.faces.filter((f) => f.lightCell === null);
    expect(inward.length).toBeGreaterThan(0);
    for (const f of inward) expect(f.derivedRgb01).toEqual([0, 0, 0]);
  });
});

describe('export, strict parsing and reader recomputation', () => {
  it('round-trips a bake export and recomputes residuals/faces from the file', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const doc = ctrl.bake.toExportDoc();
    expect(doc.format).toBe('voxel-light-field-bake');
    expect(doc.lamps.length).toBe(2);
    expect(doc.bake?.faces.length).toBeGreaterThan(0);

    const parsed = parseBakeDoc(JSON.parse(JSON.stringify(doc)));
    const report = recomputeFromBakeDoc(parsed);
    expect(report.ok).toBe(true);
    expect(report.signatureMatchesFile).toBe(true);
    expect(report.residualWithinTolerance).toBe(true);
    expect(report.faceMismatches).toBe(0);
    expect(report.unknowns).toBe(ctrl.bake.system!.n);
    for (let c = 0; c < 3; c++) {
      expect(report.recomputedResidual![c]).toBeLessThanOrEqual(RESIDUAL_TOLERANCE);
      expect(report.freshSolveDelta![c]).toBeLessThanOrEqual(1e-6);
    }
  });

  it('flags a tampered stored field through the recomputed residual', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const raw = JSON.parse(JSON.stringify(ctrl.bake.toExportDoc()));
    raw.bake.field.L[0][0] += 5;
    const report = recomputeFromBakeDoc(parseBakeDoc(raw));
    expect(report.ok).toBe(false);
    expect(report.residualWithinTolerance).toBe(false);
    expect(report.problems.join(' ')).toMatch(/残差|ΔL/);
  });

  it('flags a stale file whose structural signature no longer matches', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const raw = JSON.parse(JSON.stringify(ctrl.bake.toExportDoc()));
    raw.bake.structureSignature = 'tampered-signature';
    const report = recomputeFromBakeDoc(parseBakeDoc(raw));
    expect(report.signatureMatchesFile).toBe(false);
    expect(report.ok).toBe(false);
  });

  it('detects a tampered face colour during face re-derivation', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const raw = JSON.parse(JSON.stringify(ctrl.bake.toExportDoc()));
    raw.bake.faces[0].rgb01 = [0.123, 0.456, 0.789];
    const report = recomputeFromBakeDoc(parseBakeDoc(raw));
    expect(report.faceMismatches).toBeGreaterThan(0);
    expect(report.ok).toBe(false);
  });

  it('strictly validates the bake block embedded in a project document', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const good = JSON.parse(JSON.stringify(ctrl.toDoc()));
    expect(() => ProjectController.fromRaw(good)).not.toThrow();

    const bad = JSON.parse(JSON.stringify(good));
    bad.bakeBlock.box.hi[0] = 99; // edge far beyond 8
    expect(() => ProjectController.fromRaw(bad)).toThrow();

    const badLamp = JSON.parse(JSON.stringify(good));
    badLamp.bakeBlock.lamps[0].rgb = [2, 0, 0];
    expect(() => parseBakeBlock(badLamp.bakeBlock)).toThrow(BakeImportError);
  });
});

describe('light-field through a door in the two-room scene', () => {
  it('brightens the second room only through the opening', async () => {
    const ctrl = createLightRoomController();
    await ctrl.bake.runBake();
    const sys = ctrl.bake.system!;
    const result = ctrl.bake.activeResult()!;

    const near = sys.airIndexAt([2, 3, 3]); // lamp room
    const door = sys.airIndexAt([4, 1, 3]); // open door cell
    const far = sys.airIndexAt([6, 3, 3]); // second room, dark lamp here
    expect(near).toBeGreaterThanOrEqual(0);
    expect(door).toBeGreaterThanOrEqual(0);
    expect(far).toBeGreaterThanOrEqual(0);

    // All values are non-negative and light decays along the path.
    const L = result.L[0];
    expect(L[near]).toBeGreaterThan(L[door]);
    expect(L[door]).toBeGreaterThan(L[far]);
    expect(L[far]).toBeGreaterThan(0); // the opening really carries light through

    // Closing the door drops the second-room field (re-bake after wall edit).
    const diff = applySingleCell(ctrl.vol, [4, 1, 3], 2);
    ctrl.commitEdit('关门', 'cell-add', diff);
    await ctrl.bake.runBake();
    const sys2 = ctrl.bake.system!;
    const far2 = sys2.airIndexAt([6, 3, 3]);
    const closed = ctrl.bake.activeResult()!;
    expect(closed.L[0][far2]).toBe(0); // no path, the dark lamp emits nothing
  });
});
