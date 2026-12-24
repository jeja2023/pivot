# Pivot 新一代专业 PPT 可执行改造方案（v4 终稿可执行版）

> [!IMPORTANT]
> **最终架构决策**：
> - **零独立 PPT Docker 容器**：彻底弃用 PPT-Master Agentic 运行时，同时**暂不保留 `native_*.py`（原稿编辑 / 离线 MP4 视频）容器服务**。整个 PPT 专业应用收敛为 **100% 纯 Node.js**（`fontkit` + `sharp` + `pptxgenjs` + `pdf-lib`），Electron 桌面离线版与 Docker 生产版完全一致，运维零容器负担。
> - **不引入 HTML DOM→PPTX 第二套文档模型**：以 Pivot 现有单一 IR（`presentation_documents`）为唯一真相源，天然打通画布直编、撤销重做、实时协作、批注、版本回滚、演讲者模式、远程投屏与多格式导出。
> - **历史数据只读兜底**：生产库中已存在的历史 PPT-Master 交付物与历史原生 PPTX 版本，仍通过纯 Node + CAS 保留**只读下载、归档与彻底删除**，不依赖任何容器，也不做破坏性删表。
> - **产品清晰分层**：对话内保留轻量单文件 HTML 互动演示；PPT 专业应用专注深度策划、高审美参数化版式、企业母版套用、画布协同与 100% 原生可编辑 `.pptx` 交付。

---

## 1. 总体架构（纯 Node.js 单一 IR 闭环）

```mermaid
flowchart LR
  A["主题 / 附件 / 数据分析结果"] --> B["深度策划层 (Blueprint, 5 沟通模式)"]
  B --> C["节奏规划器 (Deck Rhythm Planner)"]
  C --> D["并发逐页填槽 (SmartSlideInput)"]
  D --> E["相对网格 Smart Layout (MVP 12 -> 26)"]
  E --> F["统一 fontkit 度量 (含粗体系数) + 自动缩字/拆页"]
  F --> G["Pivot 单一 IR 1.1 (JSON)"]
  G --> H["画布直编 / 协作 / 回滚 / 演讲者 / 远程投屏"]
  G --> I["统一渲染与导出 (SVG / PNG / PDF / 原生 PPTX)"]
  I --> J["PPTX 导出核验器 + 规则质检 + 可选拼图审稿"]
  J -->|"结构化补丁"| D
  K["企业自有 PPTX 母版"] --> L["母版导入与槽位直填"]
  L --> G
```

---

## 2. PPT-Master 与 `native_*.py` 暂退策略（零断链、保历史下载、过全量 CI 门禁）

### 2.1 路由拆分（防误杀模板目录与确认大纲）
[presentation-master.js](file:///e:/pivot/server/routes/apps/presentation-master.js#L10-L75) 目前混挂了非 Master 核心接口，**严禁整文件停用或删除**：
- **抽离到 `server/routes/apps/presentation-outlines.js`（长期保留）**：
  - `GET /apps/presentations/template-catalog`、`GET /apps/presentations/template-catalog/:id/preview`
  - `POST /apps/presentations/ai/outline/available-materials`
  - `POST /apps/presentations/outlines/preview`、`POST/GET /apps/presentations/outlines`、`GET /apps/presentations/outlines/templates`、`GET /apps/presentations/outlines/:planId`、`POST /apps/presentations/outlines/:planId/editable-draft`（过渡期同步保留 `/apps/presentations/master/outlines/*` 路径别名兼容前端）。
- **停用新建入口（阶段 1）**：
  - `POST /apps/presentations/master/tasks`、`POST /apps/presentations/master/outlines/:planId/produce`、`POST /apps/presentations/native/jobs` 统一返回明确停用提示（`410` / 特性关闭）；
  - [presentation-page-candidates.js](file:///e:/pivot/server/services/presentations/presentation-page-candidates.js) 的单页美化改为本地 `Smart Layout` + `presentation-free-layout.js`，不再调用 `master/tasks`。

### 2.2 保留纯 Node + CAS 历史只读能力（零 Docker 依赖）
- **历史 PPT-Master 产物**：继续通过文稿库读取 `agent_artifacts` / `renditions` 进行下载、归档与彻底删除（补齐删除时递减 CAS `ref_count`）。
- **历史原生 PPTX 文稿**：继续保留 `GET /apps/presentations/native/documents/:id/download`（纯 CAS 读取原 `.pptx`）与归档/彻底删除，不跑任何 Python / LibreOffice。

### 2.3 阶段 4 成套清理清单（防 CI / 构建门禁报错）
1. **容器与构建配置**：`docker/ppt-master/`、`docker-compose.ppt-master.yml`、`config/ppt-master-engine.json`、`config/ppt-master-templates.json`、`Dockerfile` 中 5 行 `ppt-master` COPY 语句、`package.json` 中 4 条 `ppt-master` npm scripts。
2. **环境变量注册表联动**：[server/config/env-registry.js:18,71-77](file:///e:/pivot/server/config/env-registry.js#L71-L77) 中 8 个 `PIVOT_PPT_MASTER_*` 变量清理时，**必须同步更新 `.env.example` 并执行 `npm run generate:config-docs`**，确保 `npm run check:env-example` 与 `npm run check:config-registry` 通过。
3. **14 个 `scripts/` 关联脚本**：`build_ppt_master_service.js`、`ppt_master_release.js`、`preflight_ppt_master.js`、`deploy_ppt_master.py`、`verify_ppt_master.js`、`verify_ppt_native.js`、`test_ppt_master_browser.js`、`test_ppt_master_deployment.js`、`test_ppt_master_service.js`、`test_ppt_native_browser.js`、`scripts/lib/ppt_master_release.js`、`scripts/lib/ppt_release_{bundle,deploy}.py`、`scripts/test_support/ppt_master_{default_model,model}.js`。
4. **前端入口与打包联动**：
   - **HTML 片段**：清理 [client/chat/partials/workspaces/apps.html](file:///e:/pivot/client/chat/partials/workspaces/apps.html)（第 534、542、581、750、976、1003、1454–1473 行）中 PPT-Master 按钮、原生导入入口与 `option value="master"`，以及 [client/chat/partials/admin-extra-modals.html](file:///e:/pivot/client/chat/partials/admin-extra-modals.html) 中 PPT 服务弹窗；
   - **懒加载清单**：解绑 [apps-workbench-presentations.js:858,890](file:///e:/pivot/client/chat/apps-workbench-presentations.js#L858) 与 [admin.js:241](file:///e:/pivot/client/chat/admin.js#L241) 中的动态脚本加载；
   - **CSS 打包**：从 [client/chat/styles/workspaces/apps.css](file:///e:/pivot/client/chat/styles/workspaces/apps.css) 移除 `presentation-master.css` 并运行 `npm run build:chat-css` 刷新 `chat.workspace.apps.css`；
   - **规范白名单与用户手册**：同步维护 [scripts/check_development_standards.js:387-392](file:///e:/pivot/scripts/check_development_standards.js#L387-L392) 的 `isPresentationDocumentRenderer` 白名单；同步更新 `使用帮助.md#31-ppt-制作` 移除旧入口说明（保持无技术术语以通过 `scripts/check_chat_assets.js`）。

---

## 3. 数据 Schema 规范（完整向后兼容 + 核验器对齐）

### 3.1 `DesignTokenSet`（取代两套重叠的旧模板定义）

统一收敛现有 `presentation-design-templates.js` 与 `presentation-editorial-templates.js`，保存于 `server/services/presentations/themes/`：

```json
{
  "id": "consulting-slate",
  "name": "咨询石板",
  "category": "business",
  "palette": {
    "surface": "#FFFFFF",
    "surfaceAlt": "#F4F6F9",
    "tint": "#E8EFF6",
    "primary": "#0F3D5E",
    "secondary": "#2B6CB0",
    "accent": "#D97706",
    "ink": "#16202A",
    "muted": "#52606D",
    "rule": "#D9E2EC",
    "onPrimary": "#FFFFFF",
    "heroBg": "#0B253A",
    "heroInk": "#F8FAFC",
    "heroMuted": "#CBD5E1",
    "heroRule": "#335C7A",
    "chartPalette": ["#0F3D5E", "#2B6CB0", "#D97706", "#0F766E", "#64748B", "#DC2626"]
  },
  "typography": {
    "headingFont": "Noto Sans SC",
    "bodyFont": "Noto Sans SC",
    "displayWeight": 700,
    "bodyWeight": 400,
    "lineHeight": { "title": 1.18, "body": 1.36, "caption": 1.24 }
  },
  "shape": {
    "radius": { "card": 10, "badge": 6, "pill": 999 },
    "strokeWidth": { "rule": 1, "card": 1 },
    "coverVariant": "editorial-split",
    "backgroundPattern": "subtle-grid"
  }
}
```
- **WCAG 守护**：正文对比度 `>= 4.5:1`、大标题 `>= 3.0:1`，换肤时自动挑选高对比 `ink`/`onPrimary`。

### 3.2 `DeckBlueprint`（深度策划层输出）

```json
{
  "title": "2026年Q4经营复盘与下阶段策略",
  "subtitle": "聚焦毛利修复与重点区域突破",
  "audience": "公司经营管理层",
  "purpose": "decision",
  "communicationMode": "pyramid",
  "themeId": "consulting-slate",
  "aspectRatio": "16:9",
  "summary": "整稿 150-300 字核心脉络摘要（供逐页并发填槽共享以保前后口径一致）",
  "sections": [{ "id": "sec_1", "title": "经营结果与差距", "slideIndexes": [1, 2, 3] }],
  "slides": [
    {
      "index": 2,
      "role": "data",
      "layout": "chart",
      "actionTitle": "华东区贡献62%增量，但西南区环比下滑8%",
      "evidenceIds": ["ev_12", "ev_15"],
      "chartIntent": { "type": "bar", "orientation": "vertical" },
      "iconHints": ["trending-up"],
      "emphasis": "light"
    }
  ]
}
```
- `communicationMode`（静态蒸馏自 PPT-Master 5 套模式）：`briefing` | `pyramid` | `narrative` | `showcase` | `instructional`。

### 3.3 IR 1.0 → IR 1.1 增量兼容契约（与校验器、前端共享渲染器对齐）

> [!WARNING]
> **历史语义硬约束**：Pivot 现有 `chartType: 'bar'` 在 [presentation-graphics.js:76](file:///e:/pivot/client/chat/presentation-graphics.js#L76) 和 `presentation-renderer.js` 中**始终表示竖向柱状图**。严禁改写 `'bar'` 语义！

- **`CHART_TYPES` 渐进扩展**：
  - **阶段 2（MVP）**：保持 `['bar', 'line', 'area', 'pie', 'doughnut']`（`presentation-graphics.js` 已内置 `doughnut`），新增可选 `chart.options.barOrientation: 'vertical' | 'horizontal'` 与 `chart.options.stacked: boolean`，100% 兼容历史文稿与 `presentation-pptx-charts.js`。
  - **阶段 4（按需）**：再扩展 `'radar'`，同步更新 `presentation-graphics.js`、`presentation-renderer.js`、`presentation-pptx-charts.js` 与前端 `data-editor.js`。
- **`DIAGRAM_TYPES` 渐进扩展**：
  - **阶段 2（MVP）**：复用现有 4 类 `['process', 'cycle', 'hierarchy', 'relationship']`（零破坏 `presentation-pptx-inspector.js:11-23` 与 `presentation-graphics.js:97`）。
  - **阶段 4（按需）**：新增 `['pyramid', 'funnel', 'matrix']`，同步扩展 `diagramScene()`、`inspectDiagram()`、前端编辑面板与 PPTX 组合形状导出。
- **装饰与可读性字段（隔离在受控命名空间，不与 `approved` 核验冲突）**：
  - **图标（`iconId`）**：仅作为 `pivotTemplate_icon_*` 受控装饰或显式登记为 `shape.style.iconId`（仅允许 `server/assets/presentation-icons/icons.json` 白名单 ID）；**同步更新** `presentation-pptx-inspector.js` 允许已登记图标对象通过核验，并逐步统一/替代 `presentation-renderer.js:257-274` 原有 `SVG_VECTOR_ICONS`。
  - **背景纹样（`slide.backgroundPattern`）**：枚举 `none` | `subtle-grid` | `dot-matrix` | `diagonal-lines` | `aurora-glow` | `corner-arcs`，在 PPTX 中合成为背景填充图（`<p:bg>`）而非散落前景形状，天然不触碰 `approved` 前景对象白名单。
  - **图片压暗遮罩（`image.scrim`）**：`0 ~ 0.85`，在渲染/导出时通过 `sharp` 预合成或独立登记 `pivotTemplate_scrim_*`，确保白字高对比且不违背 `inspectPicture`。
  - **非阻断证据徽标（`slide.evidenceBadge`）**：`{ status: 'verified'|'partial'|'user_asserted', notes: string[] }`。草稿生成/快速预览模式允许 `partial` 直接出稿并高亮徽标；企业正式核准导出（`approved: true`）继续执行 `presentation-approved-delivery.js` 严格核验。
- **`VisualReviewPatch`（阶段 4 可选 Contact Sheet 审稿）**：仅允许结构化 `action`：`switch_layout` | `split_page` | `shorten_copy` | `toggle_emphasis`。

---

## 4. 相对网格 Smart Layout 规范（MVP 12 优先 → 完整 26）

### 4.1 统一相对网格与 `check:governance` 拆分规则

严格遵守 [governance_baseline.json](file:///e:/pivot/scripts/governance_baseline.json)（单文件 **<= 1000 行、<= 61,440 字节**），将 Smart Layouts 拆为目录模块（每文件 <= 300 行）：
- `server/services/presentations/smart-layouts/grid.js`（相对网格公式、WCAG 对比度、安全边距）
- `server/services/presentations/smart-layouts/hero.js`（`cover` 4 变体、`section`、`quote`、`closing-cta`、`summary`）
- `server/services/presentations/smart-layouts/cards.js`（`agenda`、`title-content`、`executive-summary`、`two-column`、`comparison`、`risk-actions`、`three-card`、`grid-cards`、`numbered-list`、`icon-pillars`）
- `server/services/presentations/smart-layouts/data.js`（`key-metrics` 1–4 项、`kpi-chart-split`、`chart`、`table`、`image-focus`）
- `server/services/presentations/smart-layouts/diagrams.js`（`timeline`、`process`、`roadmap`；阶段 4 追加 `matrix-2x2`、`pyramid-layers`、`funnel-cycle`）
- `server/services/presentations/smart-layouts/index.js`（统一路由，接入 `presentation-design-layout.js` 的 `resolveDesignLayout` 与 `reflowDesignElements`）

**相对网格公式**（同时支持 `16:9` `1280×720` 与 `4:3` `960×720`）：
- `padX = Math.round(canvas.width * 0.0625)`（`80` / `60`）、`padTop = Math.round(canvas.height * 0.075)`（`54`）
- `contentTop = Math.round(canvas.height * 0.255)`（`184`）、`contentBottom = canvas.height - 62`（`658`）
- `contentW = canvas.width - padX * 2`（`1120` / `840`）、`gutter = Math.round(canvas.width * 0.022)`（`28` / `21`）
- **可变字体粗体安全系数**：`presentation-text-metrics.js` 测量 `fontWeight >= 600` 文本时自动乘以 `1.05` 宽度冗余，弥补 `NotoSansSC-VF.ttf` 默认按 400 字重测宽导致的粗体偏窄问题。

### 4.2 分批版式与主题交付范围

- **阶段 2（MVP 高频 12 版式 + 6 套精品主题 + 120 图标单文件 `icons.json`）**：
  - **12 版式**：`cover`（4 变体）、`agenda`（自动 1/2 列）、`section`、`executive-summary`、`two-column`、`comparison`、`three-card`（2–4 卡自适应）、`grid-cards`（4–6 图标卡）、`key-metrics`（1–4 大指标卡）、`chart`（含结论栏）、`table`、`closing-cta`（另保留既有 `title-content`/`risk-actions`/`timeline`/`process`/`roadmap`/`image-focus`/`quote`/`summary` 相对网格兼容升级）。
  - **6 主题**：`executive-clean`、`institutional-report`、`learning-studio`、`consulting-slate`、`dark-tech`、`swiss-editorial`。
  - **图标资产**：通过 `scripts/extract_presentation_icons.js` 从 `node_modules/@tabler/icons` / `lucide` 提取 **120 个高频商业图标**，打包为**单个** `server/assets/presentation-icons/icons.json`（约 60KB，内存一次加载，规避 `check:sync_io_hotpaths` 与 ASAR 碎文件问题），许可同步写入 `docs/licenses/THIRD_PARTY_NOTICES.md` 并过 `npm run check:licenses`。
- **阶段 4（扩充至 26 版式 + 10 主题 + 400 图标）**：补齐 `numbered-list`、`icon-pillars`、`kpi-chart-split`、`matrix-2x2`、`pyramid-layers`、`funnel-cycle` 以及 `data-journalism`、`emerald-esg`、`warm-narrative`、`cobalt-pitch` 4 套主题。

---

## 5. 完整文件级改动与迁移清单

### 5.1 升格迁移公共大纲模块并彻底解除传递依赖
将以下 6 个文件从 `server/services/presentations/master/` 迁至 `server/services/presentations/outline/`，**同步解除其对 `master/` 和 `config/ppt-master-templates.json` 的传递依赖**：
- 迁入文件：`outline-plans.js`、`outline-notes.js`、`outline-chart.js`、`outline-evidence-context.js`、`available-outline-rewrite.js`、`title-evidence.js`。
- **解耦传递依赖**：
  1. 新增 `outline/value-match.js` 抽离 `containsValue`、`matchesDisplayedValue`（取代 `outline-plans.js:13`、`outline-chart.js:3`、`title-evidence.js:3` 对 `./citation-repair` 的引用）；
  2. 将 `outline-plans.js:14`、`outline-chart.js:4`、`available-outline-rewrite.js:11` 的 `require('./runtime').error` 替换为 `presentationError`；
  3. 将 `outline-plans.js:8,167` 与 [presentation-catalog-preview.js:3](file:///e:/pivot/server/services/presentations/presentation-catalog-preview.js#L3) 改为读取新 `themes/` 主题目录（取代 `config/ppt-master-templates.json` 与 `runtimeTemplate()`）。
- 同步更新 5 处引用方：`presentation-delivery-jobs.js`、`presentation-approved-delivery.js`、`presentation-native-production.js`、`presentation-outline-layout.js`、`presentation-page-candidates.js`。

### 5.2 后端升级与 Bug 修复清单

| 文件 | 改动重点 |
|---|---|
| [presentation-schema.js](file:///e:/pivot/server/services/presentations/presentation-schema.js) | 修 `normalizeNumber` 对 `null`/`""`/`false` 转 `0` 的 Bug；新增 IR 1.1 增量字段（保持 `bar` 语义，扩展 `doughnut`/`barOrientation`/`stacked`/`scrim`/`iconId`/`backgroundPattern`/`evidenceBadge`）。 |
| [presentation-text-metrics.js](file:///e:/pivot/server/services/presentations/presentation-text-metrics.js) | 单例缓存 `createTextMetrics`；增加 `fontWeight >= 600` 的 `1.05` 粗体宽度系数；`fitDesignPresentation` 外提 `metrics`。 |
| [presentation-validation.js](file:///e:/pivot/server/services/presentations/presentation-validation.js) | 用 `fontkit` 精确度量替换 `0.58` 拉丁估算；补齐常用中文字体白名单。 |
| [presentation-template-reflow.js](file:///e:/pivot/server/services/presentations/presentation-template-reflow.js) | **修高危 Bug**：仅 `reflow`/`recolor`/`templateChanged` 才覆盖 `slide.background`；使用相对画布尺寸；预留品牌装饰槽位避免超 100 元素；`recolor` 补传 `slideNumberOffset`。 |
| [presentation-design-templates.js](file:///e:/pivot/server/services/presentations/presentation-design-templates.js) & [presentation-editorial-templates.js](file:///e:/pivot/server/services/presentations/presentation-editorial-templates.js) | **合并收敛**：统一由 `themes/` + `smart-layouts/` 生成主题和版式定义，消除两套并行模板定义（保留既有 3 个系统模板 ID 与 `LEGACY_THEME_SEEDS` 兼容）。 |
| [presentation-catalog-preview.js](file:///e:/pivot/server/services/presentations/presentation-catalog-preview.js) & [presentation-template-catalog.js](file:///e:/pivot/server/services/presentations/presentation-template-catalog.js) | 移除旧 PPT-Master 运行时模板组，统一走 `buildLayoutExample` 渲染新 `themes/` 真实样稿预览，实现所见即所得。 |
| [presentation-design-layout.js](file:///e:/pivot/server/services/presentations/presentation-design-layout.js) & [presentation-editorial-layout.js](file:///e:/pivot/server/services/presentations/presentation-editorial-layout.js) | 接入 `smart-layouts/` 相对网格引擎，彻底移除硬编码 `1280` 坐标。 |
| [presentation-design-content.js](file:///e:/pivot/server/services/presentations/presentation-design-content.js) & [presentation-design-compiler.js](file:///e:/pivot/server/services/presentations/presentation-design-compiler.js) | 支持新槽位（1–4 指标、`items`、`icon`、`scrim`、`evidenceBadge`、`aspectRatio`）；`compileDesignPlan` 缓存 `metrics`、增加超密时“先降级版式再拆页”。 |
| [presentation-renderer.js](file:///e:/pivot/server/services/presentations/presentation-renderer.js) | 修 PDF `padding` 乘 `0.75`、旋转以中心为原点、表格行高裁切、图表/图示 `density: 144` + `limitInputPixels`；修图片 `fit`/`rotation`/`scrim`；接入 `presentation-icons.js`（统一/替代原 `SVG_VECTOR_ICONS`）与 `presentation-patterns.js`；PPTX 动效改用 DOM 插入到 `<p:extLst>` 之前；支持水平条形图与堆积图原生导出。 |
| [presentation-pptx-inspector.js](file:///e:/pivot/server/services/presentations/presentation-pptx-inspector.js) & [presentation-pptx-charts.js](file:///e:/pivot/server/services/presentations/presentation-pptx-charts.js) | ① 增加 `JSZip` 条目数、解压字节、压缩比与单元格上限（防 Zip Bomb）；② 同步白名单兼容 `iconId`、背景纹样、`doughnut`/水平条形图与堆积图核验。 |
| [presentation-approved-delivery.js](file:///e:/pivot/server/services/presentations/presentation-approved-delivery.js) & [presentation-outline-layout.js](file:///e:/pivot/server/services/presentations/presentation-outline-layout.js) | 同步支持新 Smart Layout 映射与 `icon`/`scrim`/`backgroundPattern` 模板装饰层；修正下载校验使用快照计划而非当前可变计划。 |
| [presentation-page-candidates.js](file:///e:/pivot/server/services/presentations/presentation-page-candidates.js) | 单页美化脱离 `master/tasks`，改用本地 `Smart Layout` 切换 + `presentation-free-layout.js`。 |
| [presentation-ai.js](file:///e:/pivot/server/services/presentations/presentation-ai.js)、[presentation-outline-generation.js](file:///e:/pivot/server/services/presentations/presentation-outline-generation.js)、[presentation-outline-jobs.js](file:///e:/pivot/server/services/presentations/presentation-outline-jobs.js)、[presentation-design-skill.js](file:///e:/pivot/server/services/presentations/presentation-design-skill.js) | 对接 `presentation-blueprint.js`（5 沟通模式 + 节奏规划 + 并发填槽）；修 `outline-jobs.js` 模板失效后无法取消及 SQL 时钟判活；更新 `presentation-design-skill.js` 提示词。 |
| [presentation-service.js](file:///e:/pivot/server/services/presentations/presentation-service.js) & [presentation-export-service.js](file:///e:/pivot/server/services/presentations/presentation-export-service.js) & [presentation-layout-variants.js](file:///e:/pivot/server/services/presentations/presentation-layout-variants.js) | 修 `updatePresentationMetadata`（软删/版本/`content_json`/`is_owner`）、`s*` 漏反斜杠、列表检索草稿与 JSONB tag、回滚传模板、复制重置 `review`；修 `exportRendererVersion` 缺 `approved` 与 4:3 缩放；修 `layout-variants` 硬编码宽度。 |
| [presentation-pptx-template-import.js](file:///e:/pivot/server/services/presentations/presentation-pptx-template-import.js) & [presentation-collab-service.js](file:///e:/pivot/server/services/presentations/presentation-collab-service.js) | 模板导入解压上限提至 64MB、修 `__proto__`/`scheme` 原型污染、`opacity=0`、`/` 路径、`noFill` 误取边框色；协作禁非法角色提权、批量授权加事务、评论层级与原子切换。 |
| 路由与仓储（新建 `presentation-outlines.js`；修改 `presentations.js`、`presentation-layout.js`、`presentation-master.js`、`presentation-native.js`、`presentation-storyline.js`、`presentation-quality-tasks.js`、`chat-presentation-*.js`） | 拆分模板目录与确认大纲路由；仓储补 `tenant_id`；上传先校大小再 `readFile`；远程投屏加限流；`ai/rewrite` 补编辑权限；停用 `master/tasks` 与 `native/jobs` 新建入口并保留历史只读下载；修对话意图与附件校验。 |

### 5.3 前端共享渲染、编辑器、HTML/CSS 与门禁适配清单

| 文件 | 改动重点 |
|---|---|
| [client/chat/presentation-graphics.js](file:///e:/pivot/client/chat/presentation-graphics.js) | 支持 `barOrientation: 'horizontal'`、`stacked`、`doughnut` 标注重叠边距修正（阶段 4 扩充 `pyramid`/`funnel`/`matrix`/`radar`）。 |
| [client/chat/apps-workbench-presentation-canvas.js](file:///e:/pivot/client/chat/apps-workbench-presentation-canvas.js) & [presentation-studio.js](file:///e:/pivot/client/chat/apps-workbench-presentation-studio.js) & [presentation-data-editor.js](file:///e:/pivot/client/chat/apps-workbench-presentation-data-editor.js) | 渲染 `backgroundPattern`、`image.scrim`、`iconId`、`evidenceBadge`；`ensureThemeFonts` 并发去重与释放；修图解非法编辑误入撤销栈、`data.metric` 残留、`ResizeObserver` 防抖与销毁。 |
| [client/chat/apps-workbench-presentations.js](file:///e:/pivot/client/chat/apps-workbench-presentations.js) | **先拆分子模块降字节数**（当前 `89,331` 字节已触基线顶线，拆分后同步收紧 `governance_baseline.json`）；解绑第 858、890 行 Master/Native 懒加载；修模板应用状态卡死、直接切文稿停 `remoteSession` 与释放 blob URL、`cropX/Y` 偏移、标题防抖入撤销栈、空宽高/透明度守卫。 |
| [client/presentation-display.js](file:///e:/pivot/client/presentation-display.js)、[storyline.js](file:///e:/pivot/client/chat/apps-workbench-presentation-storyline.js)、[design.js](file:///e:/pivot/client/chat/apps-workbench-presentation-design.js)、[presentation-colors.js](file:///e:/pivot/client/chat/presentation-colors.js)、[presentation-geometry.js](file:///e:/pivot/client/chat/presentation-geometry.js) | 远程投屏/故事线/设计检查补指数退避重试；修 `NaN` 亮度与透明度；接入一键换肤与沟通模式选择。 |
| HTML 片段、样式、加载器与用户手册（`apps.html`、`admin-extra-modals.html`、`admin.js:241`、`apps.css`、`check_development_standards.js:387-392`、`使用帮助.md`） | 移除旧入口 DOM 节点与设置弹窗；移除 `ppt-master-settings.js` 懒加载；从 `apps.css` 去除 `presentation-master.css` 并运行 `npm run build:chat-css`；同步规范白名单与 `使用帮助.md`（通过 `check_chat_assets.js`）。 |

### 5.4 Agent 工具与旧测试清理策略
- **Agent 工具**：[agent-tools-presentations.js](file:///e:/pivot/server/services/agent-tools-presentations.js) 与 `mcp-tool-presentation.js` 在过渡期把 `presentation.master` 新建请求路由到新原生专业流水线并返回迁移提示；阶段 4 正式下线工具注册。
- **旧测试清理**：阶段 4 删除仅测 PPT-Master Agentic 与 `native_*.py` 容器的旧单测/E2E（约 21+ 文件），替换为新引擎单测与 E2E（Smart Layouts 矩阵、蓝图与节奏、原生导出校验、企业母版导入、历史只读下载兼容）。

---

## 6. 务实 4 阶段实施计划与真实分级验收（MVP-First，共 5.5–6.5 周）

### 阶段 1 · 地基止血、大纲模块解耦与旧入口下线（1–1.5 周）
- **交付**：
  1. 修复高危 Bug：背景覆盖、`opacity: null`、PPTX Zip Bomb、模板导入 12MB/原型污染、`updatePresentationMetadata`、仓储 `tenant_id`、PDF 单位/旋转/裁切、远程投屏/故事线/设计检查轮询重试；
  2. 先拆分 `apps-workbench-presentations.js` 压低字节数并同步 `governance_baseline.json`；
  3. 统一 `fontkit` 度量（含 `1.05` 粗体系数）；
  4. 升格 6 个大纲模块至 `server/services/presentations/outline/` 并剥离 `citation-repair` / `runtime` / `ppt-master-templates.json` 传递依赖；拆分 `server/routes/apps/presentation-outlines.js`；
  5. 隐藏 PPT-Master 与原生原稿编辑/离线视频新建入口（清理 `apps.html` / `admin-extra-modals.html`），保留纯 Node + CAS 历史只读下载与清理。
- **验收**：既有保留回归测试 + 新增安全/背景/4:3/路由兼容回归测试通过；`npm run check`（含 `check:governance`、`check_chat_assets.js`）全绿。

### 阶段 2 · MVP 视觉跃迁（2 周）
- **交付**：
  1. 新建 `themes/`（6 套精品主题 + WCAG 自动守护，合并旧两套模板）；更新 `presentation-catalog-preview.js` 渲染真实主题样稿；
  2. 新建 `scripts/extract_presentation_icons.js` 与单文件 `icons.json`（120 商业图标 + 许可登记）及 `presentation-patterns.js`（6 纹样）；
  3. 新建 `smart-layouts/`（MVP 12 核心版式 + 既有版式相对网格化，每文件 <= 300 行）；
  4. 同步更新 `presentation-graphics.js`、前端画布、`presentation-renderer.js`、`presentation-pptx-inspector.js` 与 `presentation-approved-delivery.js`；支持一键全局换肤。
- **两级真实 Office 验收**：
  1. **自动化结构验收**：扩展 `scripts/verify_presentation_office_matrix.js` 覆盖 `12 版式 × 2 画幅 × 6 主题` 的 ZIP + OOXML + `verifyPptxExport` 100% 通过；`npm run check:licenses` 通过；
  2. **真实视觉验收**：发版前抽取 6 套主题代表性 `.pptx` 在 Windows PowerPoint / WPS（或本地可选 LibreOffice CLI）中**人工打开核验文字换行、图表、表格、图标与可编辑性并留档**（不虚报脚本自动化视觉通过）。

### 阶段 3 · 深度策划流水线与节奏引擎（1.5 周）
- **交付**：
  1. 上线 `presentation-blueprint.js`（5 沟通模式 + 并发逐页填槽 + 草稿期非阻断 `evidenceBadge`）与 `presentation-rhythm-planner.js`；
  2. 接管标准创建弹窗、后台大纲任务与 `presentation-page-candidates.js`（脱离 `master/tasks`）；
  3. 更新 `presentation-design-skill.js` 与 `agent-tools-presentations.js` 路由。
- **验收**：12–15 页真实多文档材料实测耗时 **15–45 秒**、单页失败可独立重试、无连续 3 页同版式、含视觉锚点页。

### 阶段 4 · 高阶扩展、视觉闭环与全量成套清理（1–1.5 周）
- **交付**：
  1. 扩充至 26 版式 / 10 主题 / 400 图标与新图示（`matrix`/`pyramid`/`funnel`），同步前端编辑器与核验器；
  2. 上线 `presentation-contact-sheet.js`（可选 1 次视觉审稿 + 结构化补丁重编译）；
  3. 按 2.3 节成套清理容器、`master/`、14 个 `scripts/`、`env-registry.js` + `.env.example` + `npm run generate:config-docs`、`Dockerfile`、`apps.css` + `npm run build:chat-css`、`check_development_standards.js`、`使用帮助.md` 与旧测试；更新 `CHANGELOG.md` 与 `docs/`（按规范不改 `README.md`）。
- **验收**：`npm run check`（含 `check:env-example`、`check:config-registry`、`check:dead-exports`、`check:governance`、`check_chat_assets.js`）、`npm run lint`、`npm run typecheck`、全部 PPT 单元与 E2E 测试通过；整套应用零额外 PPT 容器完成全部专业制稿与交付。
