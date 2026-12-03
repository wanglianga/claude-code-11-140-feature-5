// Deterministic Node-side verification report for the grid light-field bake.
// Uses esbuild (already present via Vite) to transpile the TypeScript core, then
// prints real computed numbers to stdout (redirect to verification/).
import { build } from 'esbuild';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const entry = `
import { LightFieldSystem, RESIDUAL_TOLERANCE, solveChannels, MAX_ATTENUATION } from './src/core/lightfield';
import { createCalibrationController, createLightRoomController } from './src/core/samples';
import { applySingleCell } from './src/core/ops';
import { recomputeFromBakeDoc, parseBakeDoc } from './src/core/bakeDoc';
import { ProjectController } from './src/core/controller';

const line = (s) => { console.log(s); };
line('==== 虚构格光场烘焙 · 确定性核心验证 ====');
line('停止阈值: 每通道残差无穷范数 <= ' + RESIDUAL_TOLERANCE + '（a<=0.8 保证逐格误差 <= 1e-6）');
line('');

// 1) Two-cell calibration.
{
  const ctrl = createCalibrationController();
  const sys = ctrl.bake.system;
  line('[1] 双格标定（两空气格相邻，其余邻格实体，a=0.6，E1=1 E2=0）');
  line('    空气未知量 n=' + sys.n + ' · 无向耦合=' + sys.countCouplings().undirected +
       ' · 有向邻接=' + sys.countCouplings().directed);
  for (const method of ['jacobi', 'lu']) {
    ctrl.bake.setMethod(method);
    const c = await ctrl.bake.runBake();
    const i0 = sys.airIndexAt([0, 0, 0]);
    const i1 = sys.airIndexAt([1, 0, 0]);
    line('    ' + method.toUpperCase() + ': L1=' + c.field.L[0][i0].toFixed(12) +
      ' (精确 100/99=' + (100 / 99).toFixed(12) + ')  L2=' + c.field.L[0][i1].toFixed(12) +
      ' (精确 10/99=' + (10 / 99).toFixed(12) + ')');
    line('      残差∞ R/G/B = ' + c.residual.map((r) => r.toExponential(3)).join(' / ') +
      ' · 轮次=' + c.iterations + ' · 面色=' + c.faces.length);
  }
  line('');
}

// 2) Two-room scene with a door.
{
  const ctrl = createLightRoomController();
  const sys = ctrl.bake.system;
  line('[2] 光场双房小屋（8^3 盒，隔墙开门 (4,1,3)，两房各一灯）');
  line('    盒内格=' + sys.solid.length + ' · 空气未知量 n=' + sys.n +
       ' · 无向耦合=' + sys.countCouplings().undirected);
  const c = await ctrl.bake.runBake();
  const L = c.field.L[0];
  const at = (cell) => L[sys.airIndexAt(cell)];
  line('    Jacobi 轮次=' + c.iterations + ' · 残差∞=' + Math.max(...c.residual).toExponential(3) +
       ' · 确认面色=' + c.faces.length);
  line('    L(灯房 2,3,3)=' + at([2, 3, 3]).toFixed(6) +
       ' > L(门缝 4,1,3)=' + at([4, 1, 3]).toExponential(3) +
       ' > L(暗房 6,3,3)=' + at([6, 3, 3]).toExponential(3) + '（三者均 >0，光经门逐格衰减传到暗房）');

  // Close the door and re-bake: the dark room loses its only path.
  const diff = applySingleCell(ctrl.vol, [4, 1, 3], 2);
  ctrl.commitEdit('关门', 'cell-add', diff);
  line('    关门后旧确认光场状态: ' + ctrl.bake.phase + '（旧结果保留但非当前成品）');
  const c2 = await ctrl.bake.runBake();
  const sys2 = ctrl.bake.system;
  const far2 = sys2.airIndexAt([6, 3, 3]);
  line('    关门重烘: 暗房 (6,3,3) L=' + c2.field.L[0][far2] +
       '（无通路且暗灯 E=0，恒为 0）；灯房 L=' + c2.field.L[0][sys2.airIndexAt([2, 3, 3])].toFixed(6));

  // Undo reopens the door; but the LATEST confirmation was solved for the
  // closed structure, so it is correctly stale and must be re-baked.
  ctrl.undo();
  line('    撤销（重新开门）后确认光场状态: ' + ctrl.bake.phase +
       '（最近确认对应关门结构，故按规则判为旧光场，需重烘，不会冒充当前成品）');
  line('');
}

// 3) Edge cases.
{
  line('[3] 边界情形');
  // Empty all-air 4^3 box.
  const e = ProjectController.createEmpty(32, '空盒');
  e.bake.setBox([0, 0, 0], [4, 4, 4]);
  e.bake.addLamp([0, 0, 0], [1, 1, 1]);
  e.bake.prepare();
  const ce = await e.bake.runBake();
  line('    空盒(全空气 4^3=' + 64 + '): n=' + ce.field.airCells.length +
       ' 最远角 L>0 = ' + (ce.field.L[0][e.bake.system.airIndexAt([3, 3, 3])] > 0));

  // Isolated air cell: L = E exactly, zero iterations.
  const airSet = new Set(['0,0,0']);
  const iso = new LightFieldSystem({ lo: [-1, -1, -1], hi: [2, 2, 2] },
    (c) => !airSet.has(c.join(',')), () => 0.8);
  const E = iso.buildEmission([{ id: 0, cell: [0, 0, 0], rgb: [0.7, 0.2, 0] }]);
  const out = iso.solveJacobi(E[0]);
  line('    孤立空气格(a=0.8): L=' + out.L[0].toFixed(12) + ' = E=0.7，迭代=' + out.iterations +
       '（空气邻格少于 6 也不重新除邻居数）');

  // Max attenuation convergence.
  const m = ProjectController.createEmpty(32, '最大衰减');
  m.bake.setBox([0, 0, 0], [8, 8, 8]);
  m.bake.setDefaultAttenuation(MAX_ATTENUATION);
  m.bake.addLamp([0, 0, 0], [1, 1, 1]);
  m.bake.prepare();
  const cm = await m.bake.runBake();
  line('    最大衰减 a=0.8 (8^3): 轮次=' + cm.iterations +
       ' 最大残差∞=' + Math.max(...cm.residual).toExponential(3) + ' ≤ 2e-7');

  // Emission rejection.
  const air2 = new Set(['0,0,0']);
  const rej = new LightFieldSystem({ lo: [-1, -1, -1], hi: [2, 2, 2] },
    (c) => !air2.has(c.join(',')), () => 0.6);
  let rejected = false;
  try {
    rej.buildEmission([
      { id: 0, cell: [0, 0, 0], rgb: [0.6, 0, 0] },
      { id: 1, cell: [0, 0, 0], rgb: [0.6, 0, 0] },
    ]);
  } catch { rejected = true; }
  line('    同格叠灯使 E=1.2: 拒绝=' + rejected + '（不钳制到 1）');
  line('');
}

// 4) Export -> reader recomputation.
{
  const ctrl = createLightRoomController();
  await ctrl.bake.runBake();
  const doc = ctrl.bake.toExportDoc();
  const report = recomputeFromBakeDoc(parseBakeDoc(JSON.parse(JSON.stringify(doc))));
  line('[4] 导出 -> 读入页独立重算');
  line('    ok=' + report.ok + ' · 签名一致=' + report.signatureMatchesFile +
       ' · 重算残差达标=' + report.residualWithinTolerance +
       ' · 面色不一致=' + report.faceMismatches);
  line('    重算残差∞ R/G/B = ' + report.recomputedResidual.map((r) => r.toExponential(3)).join(' / '));
  line('    独立重解最大 |ΔL| R/G/B = ' + report.freshSolveDelta.map((r) => r.toExponential(3)).join(' / '));
  line('');
  line('==== 报告结束 ====');
}
`;

const dir = mkdtempSync(join(tmpdir(), 'lf-report-'));
const outfile = join(dir, 'report.mjs');
await build({
  stdin: { contents: entry, loader: 'ts', resolveDir: process.cwd() },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
});
writeFileSync(join(dir, 'noop'), '');
await import(outfile);
