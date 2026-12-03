# 体素隧道工坊 · Voxel Tunnel Studio

一个**纯浏览器运行**的积木体素造型应用：React 承载操作界面，TypeScript 实现体积数据与编辑算法，原生 WebGL 绘制三维外露面，Canvas 绘制逐层真实剖面，工程存入浏览器 IndexedDB，可导出/导入带完整语义的 JSON。不依赖任何外部建模服务或后端。

作者可以在 32 / 64 / 128 边长的整数格工作域里旋转视角、点面增删单格、拖框填充、挖盒、使用球形笔刷、选材换色、连续撤销重做，并通过 X/Y/Z 逐层截面检查内部（贯通孔、封闭腔、不同色接面都真实可见）。

此外，右侧「格光场」页提供一个**虚构格光场烘焙模式**（明确不宣称物理渲染）：在各边最多 8 格的整数分析盒里，让光真正沿空气通路传播——小房间开门后，里面的亮度随通路变化，而不是只把灯旁几个表面涂亮。

---

## 1. 快速开始

环境要求：Node.js 22（本仓库在 Node `v22.14.0` 验证）、npm 10。

```bash
# 安装依赖（如网络受限可使用镜像）
npm install --registry=https://registry.npmmirror.com

# 本地开发（Vite dev server，默认 http://localhost:5173）
npm run dev

# 生产构建（先 tsc 严格类型检查，再 vite build，产物在 dist/）
npm run build

# 以生产产物启动静态服务（http://localhost:8080）
npm run preview
```

> 本工作区的 npm 默认缓存目录有权限问题时，可加 `--cache /tmp/npm-cache`。

### 一键 Docker / Compose

仓库附带 `Dockerfile`（多阶段：`node:22-alpine` 构建 + 运行 `vite preview`）与 `docker-compose.yml`：

```bash
docker compose up --build
# 浏览器打开 http://localhost:8080
```

或直接：

```bash
docker build -t voxel-tunnel-studio .
docker run --rm -p 8080:8080 voxel-tunnel-studio
```

容器内应用是纯静态前端，工程数据保存在**使用者浏览器的 IndexedDB** 中，容器不需要数据库或卷。

### 测试账号

本应用是**无登录、无后端的本地前端**，没有测试账号，也不需要任何账号/密钥：打开页面即用，内置「隧道示范 · 128」工程；所有工程数据只存在当前浏览器的 IndexedDB 与用户主动导出的 JSON 文件中。

---

## 2. 功能与操作

| 能力 | 说明 |
| --- | --- |
| 工作域 | 边长 S ∈ {32, 64, 128}；整数格坐标 `x,y,z ∈ [-S/2, S/2)`（半开）；格 `(x,y,z)` 表示单位立方体 `[x,x+1)×[y,y+1)×[z,z+1)`，格心为 `(x+0.5,y+0.5,z+0.5)` |
| 视角 | 「旋转视角」工具左键拖动；任何工具下**右键拖动 / Shift+左键 / 中键**旋转；滚轮缩放；相机为轨道球模型，射线由相机逆投影构造 |
| 点面增删 | 相机射线经 DDA 找到**第一个实体格的进入面**：删除命中格；增格写入该面的**外邻格**。射线同刻跨多面（棱/角）时按 **X > Y > Z** 优先级确定显示面，且所有共时轴一起步进以进入真实角后格 |
| 起点在实体中 | 射线原点位于实体内时返回 `originInside`，界面提示「先离开实体」，不会用负距离命中背后的格 |
| 越界保护 | 外邻格/笔刷候选超出工作域一律不写入并计入 `outOfDomain`；射线从远处穿过域外空格仍能正确进入域内 |
| 拖框填充 / 挖盒 | 在实体格上按下并拖到目标格，按**半开整数范围** `[lo, hi)` 写入（端点格含、远界不含）；松开为一笔原子编辑；框预览实时显示真实整数范围 |
| 球形笔刷 | 格心到给定中心距离 `≤ radius` 的格纳入（`r²` 判定，含 `1e-12` 容差），与屏幕像素无关；拖动的多个 dab 合并为一次撤销 |
| 材料 | 12 种默认不透明 RGB 材料（id 1..12，id 0 为空），可新增自定义颜色材料；「材料涂色」对已有格换色 |
| 原子历史 | 每次点击/整次拖划/每个基准阶段 = 一条 HistoryEntry，保存逐格 `{key, from, to}` diff、增/删/变色计数与编辑前后选中坐标；撤销恢复全部材料与选中坐标，重做沿同一版本前进；撤销后新编辑清空重做分支 |
| 截面 | 右侧面板 X/Y/Z 三个轴、整数层滑块（含 ± 按钮），Canvas 以 S×S 真实材料栅格放大绘制（最近邻），悬停显示坐标与材料，点击定位选中坐标；**切面只是观察，绝不修改源体积** |
| 3D 切面指示 | 可开关在 WebGL 视图中显示当前剖面层的半透明平面与边框 |
| 持久化 | 编辑后 450ms 防抖自动保存到 IndexedDB（`voxel-tunnel-studio-db` / `projects` store），页面隐藏时立即 flush；顶栏可手动保存、打开工程库（打开/删除）、导出 JSON、导入 JSON |
| 严格导入 | 导入时全量校验：format/version、S∈{32,64,128} 与坐标原点、材料表（id 唯一、RGB 合法）、八叉树结构（根覆盖全域、内部节点恰 8 子、单位格不可再分）、叶子材料必须在材料表中、**逐格 FNV-1a 校验和**；任一失败抛出带路径的错误且当前工程不被替换（不半导入） |
| 性能基准 | 顶栏「示例 / 基准 → 128 性能基准」：新建 S=128 工程，依次执行 空域→64³ 实心盒→24³ 中心封闭腔→12 次反复补删 `(0,0,0)`→穿过 +X 域边界的 8-dab 球笔拖划→穿过盒面 x=−32 的球笔，并测量真实节点/拆并/笔刷访问/几何构建/截面/射线探测代价，弹窗给出完整报告并可复制；每个阶段都是可撤销历史步骤 |

快捷键：`V` 视角，`1..7` 对应七个编辑工具；`Ctrl/Cmd+Z` 撤销，`Ctrl/Cmd+Shift+Z` 或 `Ctrl+Y` 重做。

---

## 2.5 虚构格光场烘焙模式

**定位是虚构场，不是物理渲染。** 作者选择一个各边最多 8 格的整数分析盒（`[lo,hi)` 半开整数框），**盒外恒黑**——这只是分析盒的设定，不代表整个模型无光。盒内实体仍阻隔；空气格带衰减 `a ∈ [0, 0.8]`，并可放置 RGB 灯。

### 方程（固定除以 6）

每个颜色通道在盒内空气格集合上独立求解

```
L(v) = E(v) + a(v)/6 · Σ_{u ∈ v 的六邻空气格} L(u)
```

- 实体格或盒外邻居贡献 0；**除数恒为 6，空气邻居少于 6 时也绝不按邻居数重新归一**。
- 空气格的每通道发光 `E` 是该格各灯通道之和，必须落在 `[0,1]`，否则整次烘焙被拒绝（不钳制、不静默）。
- 写为矩阵即 `(I − B)L = E`，其中 `B[i][j] = a(i)/6`（i、j 为相邻空气格）。因 B 行和 ≤ 0.8，矩阵严格对角占优，解唯一且非负。

### 求解与确认

- 提供两条实现者可选的路径：**LU 分解 + 回代**（改灯不改墙时缓存分解、只做回代）与**逐轮同步 Jacobi 更新**（从 `L0=E` 起，每轮 `L←E+B·L`，按残差停止）。
- 停止/确认条件：**每通道残差无穷范数 ≤ `2e-7`**。由 `‖B‖∞ ≤ 0.8`，逐格误差上界为 `2e-7/(1−0.8)=1e-6`。只看画面稳定不算数，必须计算残差。
- Jacobi 作业分块在事件循环中驱动，可随时**取消**；取消只保留未完成迭代（draft），不会确认。换盒、改墙、改灯或改衰减后，旧确认光场立即变为「旧光场（stale）」，保留可查看但不能再当当前成品。

### 面色（派生，不覆盖原材料）

实体外露面按其相邻空气格的 `L` 着色，每通道

```
面色通道 = 原材料通道(0..1) × L/(1+L)
```

没有盒内相邻空气的面为黑。该颜色只是视图派生，可在「原材质 / 烘焙预览」间切换，原材料永不被修改。剖面页同样叠加显示空气格的实际非负光场（`L/(1+L)` 色调映射，精确值在逐格检查里）。

### 状态、检查与文件

- **灯位、空气衰减、求解作业、已确认面色分别保存**；被新墙覆盖的灯列为**无效灯**并阻止新烘焙确认，绝不自动挪到附近。
- 可逐格查看方程左边 `L`、右边 `E+a/6·ΣL邻`、邻居和与逐通道残差，以及实体每个外露面的照明空气格、L、原料色与派生色。
- 导出独立烘焙 JSON：含**分析盒、原体积版、灯、参数、格场（E/L/衰减/空气格）与面色**。另有独立**读入页**，由文件重建矩阵、重新计算残差、独立重解并逐一重算面色，不信任文件里存的数字；签名不符会标记为旧光场。
- 教学示例：「光场双房小屋」（隔墙开门 + 双灯 + 8³ 盒）演示开门前后亮度随通路变化；「双格标定」对应精确解 `L1=100/99`、`L2=10/99`。空盒、无灯、孤立空气、最大衰减 a=0.8、反复撤销开门均有自动化测试覆盖。

---

## 3. 架构与选定结构

```
src/
  core/                    与 DOM/框架无关的纯 TypeScript 体积内核（可被 Node 测试直接执行）
    types.ts               领域类型（坐标、材料、PickResult、Diff、HistoryEntry、ProjectDoc）
    coords.ts              坐标语义、半开框、key/coord 互转、FNV-1a
    octree.ts              均匀叶可合并八叉树 OctreeVolume + DenseVolume 对照实现 + 严格反序列化
    ops.ts                 applyBox / applySphere / applySingleCell / mergeDiffs / applyDiff（VoxelStore 接口）
    raycast.ts             角/棱共时 Tie 优先 X>Y>Z 的 DDA 射线拾取、域 slab 裁剪、原点内嵌检测
    geometry.ts            纯表面提取：仅 实体↔空（含域外） 外露面，索引网格 + 绕序校验
    section.ts             纯截面栅格（RGBA + materialIds + 像素↔坐标映射）
    history.ts            原子撤销/重做与选中快照
    controller.ts          React 无关的工程控制器（版本令牌 volumeVersion、订阅、保存状态、内嵌 BakeController）
    project.ts             ProjectDoc 工厂与 parseAndBuild 全量校验（含烘焙块）
    lightfield.ts          虚构格光场：分析盒/空气衰减/灯校验、B=a/6 耦合、LU 分解回代、分块 Jacobi、残差/面色
    bakeDoc.ts             烘焙块与独立烘焙导出 JSON 的严格解析、读入页重算残差与面色
    bakeController.ts      烘焙状态机：盒/灯/衰减、矩阵准备与 LU 缓存、可取消作业、无效灯、旧确认 vs 当前输入
    samples.ts             隧道示范、光场双房小屋、双格标定(100/99) 场景
    benchmark.ts           128 场景阶段定义、逐阶段度量、文本报告
    camera.ts              列主序 mat4（perspective/lookAt/invert）、轨道相机、屏幕射线
  storage/idb.ts            IndexedDB 封装、JSON 导入读取、导出下载
  webgl/
    renderer.ts            原生 WebGL2（WebGL1+uint 索引回退）渲染器：实体光照网格 + 平面叠加通道
    overlayGeometry.ts     悬停格/进入面/补格目标/框选/球笔/切面的纯叠加几何
  ui/                      React 组件
    App.tsx                布局、状态、自动保存、快捷键、工程/示例/基准编排、模态、烘焙 Tab 与导出
    Toolbar.tsx            工具组 + 半径 + 材料表/自定义材料
    Viewport.tsx           Canvas + WebGL 生命周期 + 指针交互状态机（点击/拖框/球笔/涂色/轨道/缩放）+ 烘焙面色/灯/分析盒叠加
    SectionPanel.tsx       守卫式异步截面（job id + 版本令牌，旧切片不得盖新造型），可叠加光场
    BakePanel.tsx          格光场面板：分析盒/衰减/灯/可取消作业/逐格方程检查/面色来源/预览切换/导出
    BakeReaderModal.tsx    读入页：文件重建矩阵、重算残差与面色、独立重解比对
    Panels.tsx             历史面板、结构/代价面板
    Overlays.tsx           Toast、工程库、基准报告、帮助模态
  main.tsx / styles.css
tests/
  core.test.ts             27 项：坐标负侧/边界、八叉树拆并、半开框、球距、全部射线边角情形、
                           异色接面无墙、贯通孔/封闭腔面数、截面映射、整盒撤销与选中恢复、
                           JSON 逐格往返、各类非法导入拒绝、隧道样例
  scenario.test.ts         3 项：128 全流程 vs 稠密 Uint8Array 逐格比对（2,097,152 格）+
                           面数/计数/射线断言、整盒撤销回到空树 checksum、刷新式 JSON 重开
  lightfield.test.ts       28 项：100/99·10/99 标定（Jacobi 与 LU）、固定 /6 不重除、2e-7 残差与
                           1e-6 误差、E/a/盒边界拒绝、矩阵签名与 LU 复用、挖墙失效、无效灯不挪灯、
                           旧确认变 stale 与撤销开门、空盒/无灯/孤立空气/a=0.8、取消保留未完成、
                           面色公式与黑面、导出读入重算与篡改检测、门控光传播
scripts/browser-smoke.mjs  Playwright 真实浏览器 E2E（基础功能，可选）
scripts/bake-smoke.mjs     Playwright 真实浏览器 E2E（光场烘焙全链路，可选）
scripts/lightfield-report.mjs  Node 确定性光场数值报告（输出到 verification/lightfield-report.txt）
verification/              实际验证产物：基准/光场报告文本与浏览器截图
```

**为什么选八叉树**：工作域最大 128³（稠密槽位 2,097,152 字节，本应用也记录该常驻槽位数），而题目场景同时包含大片空腔/整块实心与局部逐格修整。采用「均匀叶可合并八叉树」：空域只有 1 个根叶；64³ 实心盒写入后经 `compact()` 合并为 73 个存活节点（8 个 32³ 实心叶 + 56 个空叶 + 9 个祖先内部节点）；单格修整只拆分路径并在事后按 8 子同质合并。代码中**真实维护并在 UI/报告中记录**：存活节点/叶/内部节点数、占用格（按叶体积求和）、累计 `splitCount`/`mergeCount`、每笔 `visited/changed/outOfDomain`、每次拾取 DDA `probes`、几何构建毫秒与面数、截面构建毫秒。

**表面规则**：遍历非空均匀叶，把每个叶面 Tessellate 到单位补丁，仅当对应**精确单位邻格材料为 0**（或在域外）时输出四边形；两个非空材料相邻（即使颜色不同）不生成任何墙。四边形绕序与法线在 `checkWinding` 中被测试逐三角形校验。

**陈旧任务防护**：控制器每次体积变更递增 `volumeVersion`；截面构建用单调 job id + 版本令牌双重守卫，过期任务即使晚完成也不会绘制；几何在每次提交后由最新体积同步重建；自动保存始终序列化当前控制器（不持有旧快照）。

---

## 4. 工程 JSON 格式

```jsonc
{
  "format": "voxel-tunnel-project",
  "formatVersion": 1,
  "id": "uuid",
  "name": "隧道示范 · 128",
  "domain": {
    "size": 128,
    "coordinateOrigin": [-64, -64, -64],
    "coordinateConvention": "integer cell (x,y,z) is unit cube [x,x+1)...; range [-S/2,S/2)^3; cell centre (x+0.5,...)"
  },
  "materials": [ { "id": 1, "name": "石砖", "rgb": [128, 134, 148] } ],
  "volume": { "encoding": "octree-v1", "root": { "l": 0 } },
  "checksum": 1509493587,
  "revision": 18,
  "createdAt": "...",
  "updatedAt": "..."
}
```

八叉树节点：`{ "l": <materialId> }` 为均匀叶（`l:0` 是空区域），`{ "c": [8 个节点] }` 为内部节点（子节点按 `(dx<<2)|(dy<<1)|dz` 排序，覆盖父立方体的八个半区）。`checksum` 是按规范稠密 key 顺序 `((x+S/2)*S+(y+S/2))*S+(z+S/2)` 对全部 S³ 材料字节计算的 FNV-1a 32 位哈希；导入时重建八叉树并重新计算比对，因此「重读核逐格材料」而非只比截图。

工程文档可选地携带 `bakeBlock`（灯位、空气衰减、求解作业与确认面色分别成段保存）。其结构与独立烘焙导出 `voxel-light-field-bake` 一致，关键字段：

```jsonc
{
  "version": 1,
  "box": { "lo": [0,0,0], "hi": [8,8,8] },       // 各边 1..8 的半开整数分析盒
  "lamps": [ { "id": 0, "cell": [2,3,3], "rgb": [1,1,1] } ],
  "defaultAttenuation": 0.6,
  "attenuationOverrides": [ { "cell": [0,0,0], "a": 0.8 } ],
  "method": "jacobi",                              // 或 "lu"
  "invalidLampIds": [],
  "prepared": { "structureSignature": "…", "volumeChecksum": 0, "lampSignature": "…" },
  "confirmed": {                                   // 旧确认光场；输入变更后保留但标 stale
    "structureSignature": "…", "volumeChecksum": 0, "lampSignature": "…",
    "field": {
      "airCells": [[2,3,3] /* … */], "attenuation": [0.6 /* … */],
      "emission": [[…],[…],[…]], "L": [[…],[…],[…]],
      "residual": [1.5e-7,1.5e-7,1.5e-7], "iterations": 54, "method": "jacobi"
    },
    "faces": [ { "cell":[4,3,3], "normal":[-1,0,0], "lightCell":[3,3,3],
                 "L":[…], "rgb01":[…] } ],
    "residual": [1.5e-7,1.5e-7,1.5e-7], "iterations": 54, "method": "jacobi", "stats": [/*每通道*/]
  },
  "draftJob": null                                 // 取消后保留的未完成迭代，确认前为空
}
```

独立「导出烘焙 JSON」的顶层格式为 `voxel-light-field-bake`（formatVersion 1），除上述参数与确认场外，还内嵌完整 `sourceProject`（原体积版，自带八叉树与 checksum）。读入页会严格校验全部字段，并用内嵌体积重建矩阵，对文件里的 `L` 重算残差、独立重解比对 `ΔL`、按公式重算每个面色；任何签名/残差/面色不符都在报告中列出。

---

## 5. 验证方式与实际执行结果

以下均为本任务在当前容器内**实际执行**的验证（2026-12-03）：

1. **类型与构建**
   - `./node_modules/.bin/tsc --noEmit`：0 错误（strict + noUnusedLocals）。
   - `npm run build`（tsc + vite build）：成功，56 模块；产物 `dist/assets/index-*.js` ≈ 261 KB（gzip 88.4 KB）、CSS ≈ 20.9 KB（gzip 4.77 KB）。
   - `npm run preview`（或在 8090 端口临时 preview）后 `curl http://127.0.0.1:<port>/` 返回 200 且引用最新哈希资源。

2. **核心自动化测试**：`npm test`（Vitest，Node 环境）——**3 个测试文件、58 个用例全部通过**（原核心/场景 30 项 + 新增 `lightfield.test.ts` 28 项）。
   - 原有用例覆盖题目点名的全部情形：负侧取格（`(-64,-64,-64)` 等）、射线恰过格边角（三轴共时 → X 优先面）、棱 crossing（X 优先 Y）、贯通孔面数公式（含两端开口扣减）、封闭腔 `6·64²+6·24²=28032` 面、不同色接面无共享墙且绕序正确、整盒撤销回到单根空叶并恢复 checksum/重做还原、刷新式 JSON 重开。
   - `tests/scenario.test.ts` 在 128 域执行完整基准序列，并把同一组阶段函数在独立 `Uint8Array` 稠密参考体上重放，**逐格比对全部 2,097,152 个格且 checksum 一致**。
   - 新增 28 项光场用例覆盖：双格标定精确解（Jacobi 与 LU 均收敛到 100/99、10/99，误差 ≤ 1e-6）、固定 /6 不按邻居数重除、2e-7 残差阈值与 a=0.8 收敛、E∈[0,1]/a∈[0,0.8]/盒边 ≤8 的拒绝、结构签名与 LU 缓存复用（改灯仅回代、挖墙即失效）、无效灯阻止确认且不挪灯、旧确认变 stale 与撤销开门、空盒/无灯/孤立空气/最大衰减、取消保留未完成、面色公式与无空气邻格黑面、导出读入重算与三类篡改检测、门控光传播（关门后暗房 L=0）。
   - 确定性数值报告 `npm run bake:report`（落盘 `verification/lightfield-report.txt`）实测关键数字：
     - 双格标定：n=2、无向耦合 1；Jacobi 18 轮残差 1.0e-7，`L1=1.010101000000 / L2=0.101010000000`；LU 回代残差 0、`L1=1.010101010101 / L2=0.101010101010`（与精确 100/99、10/99 一致）。
     - 双房小屋：8³ 盒 512 格、空气未知量 181、无向耦合 410；Jacobi 54 轮残差 1.515e-7、266 个确认面色；`L(灯房)=1.071023 > L(门缝)=4.37e-4 > L(暗房)=1.78e-7`，开门时光真的逐格传到暗房；关门重烘后暗房 `L=0`。
     - 边界：全空气 4³ 盒最远角 L>0；孤立空气格 a=0.8 时 `L=E=0.7`、0 轮；8³ 全空气 a=0.8 需 90 轮、残差 1.591e-7；同格叠灯 E=1.2 被拒绝。
     - 读入页：签名一致、重算残差达标、面色 0 项不一致、独立重解 `ΔL=0`。
   - 确定性基准报告（`verification/benchmark-report.txt`，本机 Node 运行）关键数字：
     - 空域：1 节点、0 面；
     - 64³ 实心盒：访问/写入 262,144 格，合并后 **73 存活节点**，拆分 37,457 / 合并 37,448，外露面 **24,576**，几何构建 ~45 ms；
     - 24³ 中心腔：访问 13,824，节点 649，拆/并 2,024/1,952，外露面 **28,032**（=24,576+3,456），Y=0 截面 3,520 个非空像素；
     - 12 次单格补删：补金格后 28,038 面（+6）、删除回到 28,032；每次射线探针 38 步命中 `[-32,-20,-20]`、面 `[-1,0,0]`；
     - 穿 +X 域边界球笔：访问 984、变更 221、**越界候选 247**（仅域内写入，`(64,0,0)` 仍为空）；
     - 穿盒面球笔：110 访问/110 变更；最终 1,433 节点、248,596 占用格、累计拆/并 39,618/39,439、checksum `1509493587`。

3. **真实浏览器 E2E**：`node scripts/browser-smoke.mjs`（Playwright + Chromium headless shell，SwiftShader WebGL2，1440×900，访问 `http://127.0.0.1:8080`）——**19/19 检查通过，0 个 pageerror / 0 条应用控制台错误**。
   - WebGL2 上下文实际激活（`WebGL 2.0 (OpenGL ES 3.0 Chromium)`）；
   - 画布中心真实点击（默认「点面增格」）：HUD 报告命中格 `(31,21,35)`、进入面 `(0,0,1)`、探测 245 步、补格 `(31,21,36)`，与相机矩阵+slab/DDA 手算一致；历史出现 1 条「单格添加」（变更 1·增 1·访问 1）；
   - `Ctrl+Z` 清空历史且撤销按钮禁用，`Ctrl+Shift+Z` 恢复；
   - 剖面 Canvas 读出 30,684 个材料像素，悬停坐标读数正确；
   - IndexedDB 中读到当前工程（S=128、12 材料、octree root、checksum）；**整页 reload 后**状态栏恢复隧道工程，结构面板占用格为 **360,486 = 隧道样例 360,485 + 点击补的 1 格**，证明刷新恢复与视图/截面/拾取/重开一致；
   - 应用内「128 性能基准」在浏览器中跑完并渲染报告（面数 24,576、越界计数、checksum 均与 Node 确定性结果一致）；工程库列出 IndexedDB 中的隧道与基准两个工程。
   - 截图见 `verification/01-initial-tunnel.png` … `verification/06-final.png`（截图环境额外安装了文泉驿中文字体与若干 Chromium 运行库；普通桌面浏览器自带中文字体与 WebGL，无需这些步骤）。
   - 复现方式：`npm run build && npm run preview`，另装 Playwright 浏览器后 `npm run smoke`（脚本优先用项目内 playwright，找不到时回退 `/tmp/pwtest`）。

3b. **光场烘焙真实浏览器 E2E**：`npm run bake:smoke`（同一 Playwright + headless Chromium，访问 preview 服务）——**12/12 检查通过，0 个 pageerror / 0 条控制台错误**。
   - 载入「光场双房小屋」后自动落在「格光场」页且系统已准备、两灯均有效；
   - Jacobi 烘焙确认（实测 54 轮、残差 1.515e-7、266 个面色），阶段徽章变为「光场已确认（当前有效）」；
   - 预览复选框可在原材质与烘焙派生色间切换；切到 LU 后再次烘焙出现「LU 分解已缓存（改灯仅回代）」徽章，第三次烘焙仍确认；
   - 经剖面点击建立选中后，逐格方程检查面板正常渲染（E / 邻格和 / 方程两边 / 残差）；
   - **整页 reload 后**确认光场仍判定为当前有效、两灯从 IndexedDB 恢复；读入页模态可正常打开。
   - 截图见 `verification/bake-01-confirmed-jacobi.png` … `verification/bake-05-final.png`。
   - 本容器无 root、无法 `apt install` Chromium 依赖，验证时用 `apt-get download`（Debian bookworm 清华镜像）把 12 个缺失 `.so` 的 deb 解包到 `/tmp/chromelibs`，再以 `LD_LIBRARY_PATH` 指向该目录运行；普通环境用 Playwright 官方 `npx playwright install chromium` 即可，无需此步骤。

4. **Docker**：本验证容器内没有 Docker CLI/守护进程，因此**未实际构建镜像**；`Dockerfile`/`docker-compose.yml` 已按多阶段 + 镜像源参数编写，构建所需的 `npm ci`、`tsc && vite build` 与 `vite preview` 均已在本机等价执行通过。Dockerfile 未改动技术栈，新增的光场模块是纯前端 TS，随同一静态产物一起构建。

---

## 6. 目录与开发备注

- 所有体积算法为纯 TS、不依赖 React/DOM，可在 Node 下用 Vitest 直接验证；WebGL 层只负责上传 `geometry.ts` 的纯数据。
- 无后端、无外部模型服务、无运行时网络依赖（依赖仅 react/react-dom 与构建/测试工具链）。
- 若在受限网络安装 Playwright 浏览器：`PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright npx playwright install chromium`（本环境中完整 Chromium 可下载；headless-shell 需用官方 `https://cdn.playwright.dev/builds/...`）。
