import { useState } from 'react';
import type { ProjectController } from '../core/controller';
import { RESIDUAL_TOLERANCE, MAX_ATTENUATION, MAX_BOX_EDGE, type SolveMethod } from '../core/lightfield';
import type { Coord3 } from '../core/types';

const PHASE_LABEL: Record<string, { text: string; cls: string }> = {
  'no-box': { text: '未选分析盒', cls: 'phase-draft' },
  draft: { text: '待准备输入', cls: 'phase-draft' },
  prepared: { text: '矩阵已准备', cls: 'phase-prepared' },
  running: { text: '求解作业进行中', cls: 'phase-running' },
  cancelled: { text: '已取消 · 仅保留未完成状态', cls: 'phase-cancelled' },
  confirmed: { text: '光场已确认（当前有效）', cls: 'phase-confirmed' },
  'stale-confirmed': { text: '旧确认光场（输入已变更，非当前成品）', cls: 'phase-stale' },
};

interface BakePanelProps {
  controller: ProjectController;
  preview: boolean;
  onPreviewChange: (v: boolean) => void;
  onOpenReader: () => void;
  onExport: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success') => void;
}

function rgbHex(rgb: [number, number, number]): string {
  const h = (v: number): string => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
}

function hexRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function fmt(v: number | null | undefined, digits = 6): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  if (Math.abs(v) >= 1e-4 && Math.abs(v) < 1e6) return v.toFixed(digits);
  return v.toExponential(3);
}

/** Log-scale progress: residual 1 → 0%, residual ≤ tolerance → 100%. */
function progressFillPercent(residual: number): number {
  if (residual <= RESIDUAL_TOLERANCE) return 100;
  const span = Math.log10(1 / RESIDUAL_TOLERANCE);
  const pct = (100 * Math.log10(1 / Math.max(residual, RESIDUAL_TOLERANCE))) / span;
  return Math.max(2, Math.min(100, pct));
}

export function BakePanel({ controller, preview, onPreviewChange, onOpenReader, onExport, onToast }: BakePanelProps) {
  const bake = controller.bake;
  const sel = controller.selection?.cell ?? null;
  const [cornerA, setCornerA] = useState<Coord3 | null>(null);
  const [cornerB, setCornerB] = useState<Coord3 | null>(null);
  const [lampColor, setLampColor] = useState('#fff3b0');
  const [inspectCoord, setInspectCoord] = useState<Coord3 | null>(null);

  const phase = bake.phase;
  const phaseInfo = PHASE_LABEL[phase] ?? PHASE_LABEL.draft;
  const sys = bake.system;
  const progress = bake.progress;

  const edgeLen = (a: Coord3 | null, b: Coord3 | null): string => {
    if (!a || !b) return '—';
    return [
      Math.abs(b[0] - a[0]) + 1,
      Math.abs(b[1] - a[1]) + 1,
      Math.abs(b[2] - a[2]) + 1,
    ].join(' × ');
  };

  const cornersValid = (a: Coord3 | null, b: Coord3 | null): boolean => {
    if (!a || !b) return false;
    return [
      Math.abs(b[0] - a[0]) + 1,
      Math.abs(b[1] - a[1]) + 1,
      Math.abs(b[2] - a[2]) + 1,
    ].every((e) => e >= 1 && e <= MAX_BOX_EDGE);
  };

  const establishBox = (): void => {
    if (!cornersValid(cornerA, cornerB)) {
      onToast(`分析盒各边必须是 1..${MAX_BOX_EDGE} 格（角点为含端点的整数格）`, 'error');
      return;
    }
    const lo: Coord3 = [
      Math.min(cornerA![0], cornerB![0]),
      Math.min(cornerA![1], cornerB![1]),
      Math.min(cornerA![2], cornerB![2]),
    ];
    const hi: Coord3 = [
      Math.max(cornerA![0], cornerB![0]) + 1,
      Math.max(cornerA![1], cornerB![1]) + 1,
      Math.max(cornerA![2], cornerB![2]) + 1,
    ];
    bake.setBox(lo, hi);
    bake.prepare();
    onToast(`分析盒已建立 [${lo.join(',')}) → [${hi.join(',')})，盒外恒黑`, 'success');
  };

  const runBake = async (): Promise<void> => {
    try {
      const c = await bake.runBake();
      onToast(
        `烘焙已确认：${c.field.airCells.length} 个空气未知量，最大残差 ${fmt(Math.max(...c.residual), 3)} ≤ ${RESIDUAL_TOLERANCE}`,
        'success',
      );
    } catch (e) {
      onToast((e as Error).message, 'error');
    }
  };

  const inspectionCell = inspectCoord ?? sel;
  const inspection = inspectionCell ? bake.inspectCell(inspectionCell) : null;

  return (
    <div className="bake-panel">
      <div className={`bake-phase ${phaseInfo.cls}`}>
        <span className="phase-dot" />
        {phaseInfo.text}
        {bake.hasCachedFactor && <span className="factor-badge">LU 分解已缓存（改灯仅回代）</span>}
      </div>

      {/* ---- analysis box ---- */}
      <div className="panel-section">
        <div className="panel-title">① 整数分析盒（各边 ≤ {MAX_BOX_EDGE} 格，盒外恒黑）</div>
        <div className="bake-row">
          <button className="mini-btn" disabled={!sel} onClick={() => setCornerA(sel)}>
            角 A {cornerA ? `(${cornerA.join(',')})` : '＝选中格'}
          </button>
          <button className="mini-btn" disabled={!sel} onClick={() => setCornerB(sel)}>
            角 B {cornerB ? `(${cornerB.join(',')})` : '＝选中格'}
          </button>
        </div>
        <div className="bake-hint">候选边长（含端点）：{edgeLen(cornerA, cornerB)}</div>
        <div className="bake-row">
          <button className="mini-btn primary" disabled={!cornersValid(cornerA, cornerB) || bake.isRunning} onClick={establishBox}>
            建立 / 更换分析盒
          </button>
          <button
            className="mini-btn danger"
            disabled={!bake.block.box || bake.isRunning}
            onClick={() => {
              bake.clearBox();
              setCornerA(null);
              setCornerB(null);
            }}
          >
            清除盒
          </button>
        </div>
        {bake.block.box && (
          <div className="bake-hint">
            当前盒：lo [{bake.block.box.lo.join(', ')}) · hi [{bake.block.box.hi.join(', ')}]
          </div>
        )}
      </div>

      {/* ---- attenuation ---- */}
      <div className="panel-section">
        <div className="panel-title">② 空气衰减 a（0..{MAX_ATTENUATION}，固定除以 6 邻格）</div>
        <div className="bake-row">
          <input
            type="range"
            min={0}
            max={MAX_ATTENUATION}
            step={0.05}
            value={bake.block.defaultAttenuation}
            disabled={bake.isRunning}
            onChange={(e) => bake.setDefaultAttenuation(Number(e.target.value))}
            className="radius-slider"
          />
          <span className="param-value">{bake.block.defaultAttenuation.toFixed(2)}</span>
        </div>
        <div className="bake-row">
          <button
            className="mini-btn"
            disabled={!sel || bake.isRunning}
            onClick={() => sel && bake.setCellAttenuation(sel, bake.block.defaultAttenuation)}
          >
            选中格用当前 a
          </button>
          <button
            className="mini-btn"
            disabled={!sel || bake.isRunning}
            onClick={() => sel && bake.setCellAttenuation(sel, MAX_ATTENUATION)}
          >
            选中格 a=0.8
          </button>
          <button
            className="mini-btn"
            disabled={!sel || bake.isRunning}
            onClick={() => sel && bake.setCellAttenuation(sel, null)}
          >
            清除覆盖
          </button>
        </div>
        <div className="bake-hint">
          覆盖 {bake.block.attenuationOverrides.length} 格{sel ? `；选中格 a=${bake.attenuationAt(sel).toFixed(2)}` : ''}
        </div>
      </div>

      {/* ---- lamps ---- */}
      <div className="panel-section">
        <div className="panel-title">③ RGB 灯（放在空气格；每通道叠加 E∈[0,1]，超出拒绝）</div>
        <div className="bake-row">
          <input type="color" value={lampColor} onChange={(e) => setLampColor(e.target.value)} className="color-input" />
          <button
            className="mini-btn primary"
            disabled={!sel || bake.isRunning}
            onClick={() => {
              if (!sel) return;
              try {
                const id = bake.addLamp(sel, hexRgb(lampColor));
                onToast(`已在空气格 (${sel.join(',')}) 放灯 #${id}`, 'success');
              } catch (e) {
                onToast((e as Error).message, 'error');
              }
            }}
          >
            在选中格放灯
          </button>
        </div>
        <div className="lamp-list">
          {bake.block.lamps.length === 0 && <div className="empty-hint">盒内还没有灯；无灯时 E 全为 0，不能烘焙。</div>}
          {bake.block.lamps.map((l) => {
            const invalid = bake.block.invalidLampIds.includes(l.id);
            return (
              <div key={l.id} className={`lamp-item ${invalid ? 'lamp-invalid' : ''}`}>
                <input
                  type="color"
                  value={rgbHex(l.rgb)}
                  disabled={bake.isRunning}
                  onChange={(e) => bake.updateLampRgb(l.id, hexRgb(e.target.value))}
                  title="灯颜色（每通道 0..1）"
                />
                <span className="lamp-id">#{l.id}</span>
                <span className="lamp-cell">({l.cell.join(', ')})</span>
                {invalid && <span className="invalid-tag">无效（被墙覆盖/盒外，不挪灯）</span>}
                <button className="mini-btn" disabled={!sel || bake.isRunning} onClick={() => bake.moveLamp(l.id, sel!)}>
                  移到选中格
                </button>
                <button className="mini-btn danger" disabled={bake.isRunning} onClick={() => bake.removeLamp(l.id)}>
                  删
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* ---- solve job ---- */}
      <div className="panel-section">
        <div className="panel-title">④ 求解作业</div>
        <div className="segmented">
          {(['jacobi', 'lu'] as SolveMethod[]).map((m) => (
            <button
              key={m}
              className={bake.block.method === m ? 'seg-btn active' : 'seg-btn'}
              disabled={bake.isRunning}
              onClick={() => bake.setMethod(m)}
            >
              {m === 'jacobi' ? '逐轮同步 Jacobi' : 'LU 分解回代'}
            </button>
          ))}
        </div>
        <div className="bake-row">
          <button className="mini-btn" disabled={!bake.block.box || bake.isRunning} onClick={() => bake.prepare()}>
            重新准备矩阵
          </button>
          <button className="mini-btn primary" disabled={!bake.block.box || bake.isRunning} onClick={() => void runBake()}>
            {bake.block.draftJob ? '继续 / 重新烘焙' : '开始烘焙'}
          </button>
          <button className="mini-btn danger" disabled={!bake.isRunning} onClick={() => bake.cancelBake()}>
            取消（保留未完成）
          </button>
        </div>
        {sys && (
          <div className="bake-hint">
            空气未知量 {sys.n} / 盒内 {sys.solid.length} 格 · 耦合（无向）{sys.countCouplings().undirected} ·
            有向邻接 {sys.countCouplings().directed}
          </div>
        )}
        {progress && (
          <div className="bake-progress">
            <div>通道 RGB[{progress.channel}] · 第 {progress.iteration} 轮 · 当前残差∞ {fmt(progress.residual, 3)}</div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${progressFillPercent(progress.residual)}%` }}
              />
            </div>
            <div className="bake-hint">停止条件：每通道残差无穷范数 ≤ {RESIDUAL_TOLERANCE}（a≤0.8 ⇒ 逐格误差 ≤ 1e-6）</div>
          </div>
        )}
        {bake.block.draftJob && !bake.isRunning && (
          <div className="draft-box">
            未完成作业已保留：各通道轮次 {bake.block.draftJob.perChannelIterations.join(' / ')} ·
            残差 {bake.block.draftJob.residual.map((r) => fmt(r, 3)).join(' / ')}（未确认，不能作为成品）
          </div>
        )}
        {bake.confirmed && (
          <div className={bake.confirmedIsCurrent ? 'confirmed-box current' : 'confirmed-box stale'}>
            {bake.confirmedIsCurrent ? '当前确认光场：' : '旧确认光场（输入已变，仅可查看）：'}
            残差∞ {bake.confirmed.residual.map((r) => fmt(r, 3)).join(' / ')} ·
            {bake.confirmed.method === 'lu' ? ' LU 回代' : ` Jacobi ${bake.confirmed.iterations} 轮`} ·
            面色 {bake.confirmed.faces.length} 个
          </div>
        )}
        {bake.hasInvalidLamps && (
          <div className="invalid-banner">
            {bake.block.invalidLampIds.length} 个无效灯阻止确认：# {bake.block.invalidLampIds.join(', ')}
          </div>
        )}
      </div>

      {/* ---- preview / IO ---- */}
      <div className="panel-section">
        <div className="panel-title">⑤ 预览与文件</div>
        <label className="check-row">
          <input type="checkbox" checked={preview} onChange={(e) => onPreviewChange(e.target.checked)} />
          烘焙预览（关闭＝原材质；颜色只作派生，不覆盖原材料）
        </label>
        <div className="bake-row">
          <button className="mini-btn primary" onClick={onExport} disabled={!bake.block.box}>
            导出烘焙 JSON
          </button>
          <button className="mini-btn" onClick={onOpenReader}>
            打开读入页（重算残差/面色）
          </button>
        </div>
      </div>

      {/* ---- per-cell inspection ---- */}
      <div className="panel-section">
        <div className="panel-title">⑥ 逐格方程检查</div>
        <div className="bake-row">
          <button className="mini-btn" disabled={!sel} onClick={() => sel && setInspectCoord([...sel] as Coord3)}>
            检查选中格
          </button>
          {inspectCoord && <button className="mini-btn" onClick={() => setInspectCoord(null)}>清除检查坐标</button>}
        </div>
        {inspection && <InspectionView inspection={inspection} />}
      </div>
    </div>
  );
}

function InspectionView({ inspection }: { inspection: NonNullable<ReturnType<ProjectController['bake']['inspectCell']>> }) {
  if (!inspection.inBox) {
    return <div className="empty-hint">该格在分析盒外：盒外恒黑是虚构场的设定，不代表整个模型无光。</div>;
  }
  if (inspection.solid) {
    return (
      <div className="inspect-box">
        <div className="inspect-head">实体格 ({inspection.cell.join(', ')}) · 外露面色来源</div>
        {inspection.faces.length === 0 && <div className="empty-hint">盒内无相邻空气格。</div>}
        {inspection.faces.map((f) => (
          <div key={f.normal.join(',')} className="inspect-face">
            <div>
              面法线 ({f.normal.join(',')}) · 照明空气格 {f.lightCell ? `(${f.lightCell.join(',')})` : '无 → 黑'}
            </div>
            {f.L && (
              <div className="inspect-channels">
                {[0, 1, 2].map((c) => (
                  <span key={c}>
                    {'RGB'[c]}: L={fmt(f.L![c])} · 原料 {fmt(f.sourceRgb01[c], 3)} · 派生 {fmt(f.derivedRgb01[c], 3)}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="inspect-box">
      <div className="inspect-head">
        空气格 ({inspection.cell.join(', ')}) · 未知量 #{inspection.airIndex} · a={fmt(inspection.attenuation, 2)}
      </div>
      {!inspection.L ? (
        <div className="empty-hint">尚未求解，没有 L / 残差可显示。</div>
      ) : (
        <table className="inspect-table">
          <thead>
            <tr>
              <th>通道</th>
              <th>E（自发光）</th>
              <th>ΣL 邻格</th>
              <th>方程右边 E+a/6·Σ</th>
              <th>左边 L</th>
              <th>|残差|</th>
            </tr>
          </thead>
          <tbody>
            {[0, 1, 2].map((c) => (
              <tr key={c}>
                <td>{'RGB'[c]}</td>
                <td>{fmt(inspection.emission?.[c])}</td>
                <td>{fmt(inspection.neighbourSum?.[c])}</td>
                <td>{fmt(inspection.rhs?.[c])}</td>
                <td>{fmt(inspection.L?.[c])}</td>
                <td>{fmt(inspection.residual?.[c])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
