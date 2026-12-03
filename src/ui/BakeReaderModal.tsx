import { useState } from 'react';
import { parseBakeDoc, recomputeFromBakeDoc, type BakeDoc, type RecomputeReport } from '../core/bakeDoc';
import { readJsonFile } from '../storage/idb';

interface BakeReaderModalProps {
  open: boolean;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success') => void;
}

function fmt(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  if (v === 0) return '0';
  if (Math.abs(v) >= 1e-4 && Math.abs(v) < 1e9) return v.toFixed(digits);
  return v.toExponential(3);
}

/**
 * Standalone reader page: load a bake export JSON, strictly validate it and
 * recompute the residuals and face colours from the file instead of trusting
 * the stored numbers. The current project is never replaced from here.
 */
export function BakeReaderModal({ open, onClose, onToast }: BakeReaderModalProps) {
  const [doc, setDoc] = useState<BakeDoc | null>(null);
  const [report, setReport] = useState<RecomputeReport | null>(null);
  const [fileName, setFileName] = useState('');
  const [parseError, setParseError] = useState('');

  if (!open) return null;

  const load = async (file: File): Promise<void> => {
    setParseError('');
    try {
      const raw = await readJsonFile(file);
      const parsed = parseBakeDoc(raw);
      const r = recomputeFromBakeDoc(parsed);
      setDoc(parsed);
      setReport(r);
      setFileName(file.name);
      onToast(r.ok ? '读入并重算通过：残差与面色均与文件一致' : '读入完成，但重算发现问题（见报告）', r.ok ? 'success' : 'error');
    } catch (e) {
      setDoc(null);
      setReport(null);
      setParseError((e as Error).message);
      onToast(`读入被拒绝：${(e as Error).message}`, 'error');
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal modal-wide" role="dialog" aria-label="烘焙读入页">
        <div className="modal-head">
          <h2>格光场读入页 · 由文件重新计算</h2>
          <button className="modal-close" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <div className="modal-body reader-body">
          <div className="modal-toolbar">
            <label className="mini-btn primary file-pick">
              选择烘焙 JSON
              <input
                type="file"
                accept="application/json,.json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void load(f);
                  e.target.value = '';
                }}
              />
            </label>
            <span className="muted">读入不会替换当前工程；仅重建分析盒系统并独立重算残差与面色。</span>
          </div>

          {parseError && (
            <div className="invalid-banner">
              文件被整体拒绝（不半导入）：{parseError}
            </div>
          )}

          {doc && report && (
            <div className="reader-report">
              <div className={`reader-verdict ${report.ok ? 'verdict-ok' : 'verdict-bad'}`}>
                {report.ok ? '✔ 重算通过' : '✘ 重算发现问题'} · 文件 {fileName}
              </div>

              <div className="stat-grid">
                <ReaderStat label="空气未知量" value={String(report.unknowns)} />
                <ReaderStat label="耦合（无向）" value={String(report.couplings)} />
                <ReaderStat label="体积校验和" value={String(report.volumeChecksum)} />
                <ReaderStat
                  label="签名一致"
                  value={report.signatureMatchesFile ? '是' : '否（旧光场）'}
                  bad={!report.signatureMatchesFile}
                />
                <ReaderStat label="E 在 [0,1]" value={report.emissionWithinBounds ? '是' : '否'} bad={!report.emissionWithinBounds} />
                <ReaderStat label="无效灯" value={report.invalidLampIds.length ? `# ${report.invalidLampIds.join(',')}` : '无'} bad={report.invalidLampIds.length > 0} />
                <ReaderStat label="重算面色数" value={String(report.faceCount)} />
                <ReaderStat label="面色不一致项" value={String(report.faceMismatches)} bad={report.faceMismatches > 0} />
              </div>

              <div className="reader-section">
                <div className="stat-group-title">残差（由文件中的 L 与重建矩阵重新计算）</div>
                <table className="inspect-table">
                  <thead>
                    <tr>
                      <th>通道</th>
                      <th>文件记录残差∞</th>
                      <th>重算残差∞</th>
                      <th>独立重解最大 |ΔL|</th>
                      <th>≤ 2e-7</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[0, 1, 2].map((c) => (
                      <tr key={c}>
                        <td>{'RGB'[c]}</td>
                        <td>{fmt(report.storedResidual?.[c])}</td>
                        <td>{fmt(report.recomputedResidual?.[c])}</td>
                        <td>{fmt(report.freshSolveDelta?.[c])}</td>
                        <td>{(report.recomputedResidual?.[c] ?? Infinity) <= 2e-7 ? '是' : '否'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="reader-section">
                <div className="stat-group-title">文件输入概要</div>
                <div className="bake-hint">
                  分析盒 lo [{doc.analysisBox.lo.join(', ')}] · hi [{doc.analysisBox.hi.join(', ')}] ·
                  方法 {doc.parameters.method} · 默认 a={doc.parameters.defaultAttenuation} ·
                  灯 {doc.lamps.length} 个 · 衰减覆盖 {doc.parameters.attenuationOverrides.length} 格 ·
                  源工程 S={doc.sourceProject.domain.size} checksum={doc.sourceProject.checksum}
                </div>
              </div>

              {report.problems.length > 0 && (
                <div className="reader-section">
                  <div className="stat-group-title">问题清单</div>
                  <ul className="problem-list">
                    {report.problems.map((p, i) => (
                      <li key={i}>{p}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ReaderStat({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div className="stat-item">
      <div className="stat-label">{label}</div>
      <div className={`stat-value ${bad ? 'warn' : 'accent'}`}>{value}</div>
    </div>
  );
}
