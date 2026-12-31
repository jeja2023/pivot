## [v0.10.39] - 2026-12-31

### 系统监控 AI 并发去重与 CI 回归测试稳定性修复

- **移除系统监控页面重复的 `AI 并发` 展示**（[monitor-dashboard.js](client/chat/monitor-dashboard.js)、[stats-monitor.js](client/chat/stats-monitor.js)、[monitor-dashboard.test.js](tests/monitor-dashboard.test.js)）：
  - 系统监控由双页签合并为单页后，顶部 6 张概览卡与下方「GPU 与并发保护」面板同时渲染 `AI 并发`。现保留顶部概览卡作为唯一 `AI 并发` 实时展示（`active / effectiveMax` 与 `本实例 · 排队 N`），并按原进度条语义补齐饱和/排队/过载/降档警告态（`is-warning`）与过载熔断严重态（`is-critical`）。
  - 移除「GPU 与并发保护」面板中重复的 `AI 并发` 进度条及其未使用的 `aiMeterWidth` / `aiStatusClass` 变量，将 `排队缓冲`（`queued / maxQueue` 容量进度条）调整为整行 `monitor-single-row` 展示，完整保留 `保护状态`、`动态上限`（生效/配置上限）、`熔断阈值`、`显存水位`、`探针周期`、`活跃端点`、`超时保护` 与本机 GPU 卡片。
- **修复 `ArtifactViewer` 精简 DOM 兼容与沙箱跨进程点击竞争**（[artifact-viewer.js](client/chat/artifact-viewer.js)、[code-preview-browser.test.js](tests/code-preview-browser.test.js)）：
  - 为 `ArtifactViewer.begin()` 与 `close()` 中新增的 `document.body?.classList?.add/remove('chat-result-preview-open')` 与 `this.drawerEl?.classList?.remove('fullscreen')` 补齐可选链守卫，修复 [artifact-viewer-state.test.js](tests/artifact-viewer-state.test.js) 精简 VM 桩下的 4 项报错。
  - 在 [code-preview-browser.test.js](tests/code-preview-browser.test.js) 的「离线沙箱全屏脱离抽屉裁剪」与「对话离线沙箱恢复六种三维模型导出」用例中，补齐「交互预览运行中」状态、`document.readyState === 'complete'` / `output` 就绪与双 `requestAnimationFrame` 合成帧等待，并将计数器断言改为带重试的 `filter({ hasText: '1' }).waitFor()`，消除 OOPIF 尺寸调整引起的点击竞争。

#### 验证与范围

- 通过 [artifact-viewer-state.test.js](tests/artifact-viewer-state.test.js)（4/4）与 [monitor-dashboard.test.js](tests/monitor-dashboard.test.js) 非浏览器用例（5/5，覆盖顶部 `AI 并发` 状态切换、`#monitor-gpu-list` 去重、`排队缓冲` 与降档 `动态上限 1/2`）。
- 已通过改动文件 ESLint（0 错误）、`node scripts/check_development_standards.js --changed` 与 `npm run check:safe-html`。
- 因本机诊断环境 Playwright `chromium.launch` 超时，未在本机实跑 `code-preview-browser.test.js` 两条浏览器用例与 `monitor-dashboard.test.js` 浏览器用例，也未运行全量 `npm test` 与隔离 PostgreSQL `npm run test:e2e`，推送后由 GitHub Actions CI 复验。

参见[升级与回退说明](docs/生产环境离线部署.md#v01039-升级与回退)。

## [v0.10.38] - 2026-12-31

### 对话内上传附件、ECharts 图表、任务 PDF 与交互空间统一右侧非模态抽屉预览

- **对话内上传附件改为右侧非模态分屏抽屉预览**（[attachment-preview.js](client/chat/attachment-preview.js)、[artifact-viewer.css](client/chat/styles/artifact-viewer.css)、[chat.shell.css](client/chat/chat.shell.css)）：
  - 点击对话消息区（`#message-container`）内已上传的文档、HTML 网页、PDF、Excel、Word、图片、视频及纯文本附件后，改为在共享右侧非模态抽屉（`.chat-result-preview.chat-attachment-drawer`）中展开预览，左侧对话区保持可继续滚动与输入；管理端附件列表等非对话场景继续沿用居中弹窗 `#attachment-preview-modal` 回退。
  - 完整保留既有附件渲染器（HTML 网页安全阅读与源码切换、ONLYOFFICE、Excel 工作簿、PDF 内联帧、Word 公文页、Markdown/纯文本、图片与视频）以及抽屉顶栏「下载」与「文字识别」「PDF 工具」「用于工作流」转交入口；修复连续快速切换附件时旧抽屉关闭回调误取消新请求序号的竞态问题。
- **对话内 ECharts 数据图表彻底收起为紧凑卡片并在右侧抽屉交互**（[render.js](client/chat/render.js)、[render-charts.js](client/chat/render-charts.js)、[chat-chart-viewer.js](client/chat/chat-chart-viewer.js)、[message-virtualizer.js](client/chat/message-virtualizer.js)、[engine-streaming.js](client/chat/engine-streaming.js)）：
  - 对话 Markdown 中的 `pivot-echart` / `pivot-chart` / `chart` / `charts` 统一收敛为紧凑卡片（`.pivot-echart-block.chat-preview-file-card[data-chat-chart-card="1"]`），展示标题、系列与数据项摘要及图表类型徽章（柱状图/折线图/面积图/饼图），对话消息流不再直接挂载 300px+ 画布或预初始化 ECharts 实例；无效配置保留原错误提示，数据建模与智能体步骤详情中的非对话 `.pivot-echart-block` 保持原地渲染。
  - 点击卡片在右侧抽屉（`.chat-chart-drawer.chat-result-preview`）中按需渲染 ECharts（或无 ECharts 时的 Canvas 回退），内置「查看数据 / 返回图表」数据表视图（支持 `decimal_string` 精确数值）、TSV「复制数据」与 PNG「下载图片」；关闭抽屉、切换卡片/会话/账号或卡片移除时自动调用 `teardownPivotCharts` 释放实例与监听；同步收紧虚拟列表卡片高度估算与流式终态卡片保活。
- **任务 PDF 产物直览与 `ArtifactViewer` 交互空间统一右侧抽屉化**（[chat-task-render.js](client/chat/chat-task-render.js)、[chat-task-actions.js](client/chat/chat-task-actions.js)、[artifact-viewer.js](client/chat/artifact-viewer.js)、[artifact-renderer.css](client/chat/styles/artifact-renderer.css)、[chat-preview-drawer.js](client/chat/chat-preview-drawer.js)、[chat-ux-interactions.js](client/chat/chat-ux-interactions.js)、[chat-ux-advanced.js](client/chat/chat-ux-advanced.js)）：
  - 任务结果卡片为 `PDF` 产物启用直接预览，优先加载 `apps.pdfPreview` 进行画布分页渲染（支持上下翻页，关闭时中止请求并销毁 PDF 实例），缺少画布组件时回退 `blob:` iframe 并在关闭时释放临时地址，严格拦截非 `application/pdf` MIME。
  - 将 `ArtifactViewer` 交互空间由深色全屏阻塞遮罩弹窗重构为与 `.chat-result-preview` 一致的非模态右侧分屏抽屉（`role="region"`、桌面 `min(880px, 50vw)`、全屏及移动端 `100vw`、同步 `body.chat-result-preview-open`），全面切换为全局语义 CSS 变量、补齐与预览/引用/目录抽屉之间的互斥关闭，并修复自适应高度容器内 `ArtifactRenderer` 沙箱 iframe 塌陷问题。
- **架构治理模块拆分**（[presentation-viewer.js](client/chat/presentation-viewer.js)、[render-presentation.js](client/chat/render-presentation.js)）：
  - 将对话 PPT 本地 Canvas 2D 草稿页绘制职责抽离至 `presentation-viewer.js`（导出 `draftDeck`），使 `render-presentation.js` 从 1113 行降至 845 行，满足生产 JS 单文件 1000 行架构治理阈值。

#### 验证与范围

- 通过单元测试与 Playwright Chromium 真实浏览器测试：[结果文件与任务 PDF 预览](tests/chat-diagram-preview.test.js)（8/8）、[HTML 安全阅读与对话上传附件抽屉](tests/html-document-support.test.js)（6/6）、[对话图表卡片抽屉与 ArtifactViewer 抽屉](tests/chat-ux-enhancements.test.js)（17/17）、[HTML 离线沙箱、PPT 抽屉与 JSX 交互空间](tests/code-preview-browser.test.js)（27/28 并发首轮 + 修复 `artifact-renderer.css` 后单项复测与 PPT 抽屉均通过）、[Mermaid 与 SVG 抽屉](tests/mermaid-preview-browser.test.js)（11/11）、[消息卡片与操作栏](tests/chat-message-actions-collapse.test.js)（4/4）、[PPT 主题与版式扩展](tests/presentation-phase4-expansion.test.js)（15/15），以及经数据库引导的 [chat-office.test.js](tests/chat-office.test.js)、[chat-presentation.test.js](tests/chat-presentation.test.js)、[p1-p2-batch4-optimizations.test.js](tests/p1-p2-batch4-optimizations.test.js)、[security-agent.test.js](tests/security-agent.test.js)、[client-ai-analysis-history.test.js](tests/client-ai-analysis-history.test.js) 与 [security-chat.test.js](tests/security-chat.test.js)（169/169）全部通过。
- 已通过 `npm run build:chat-css`、改动文件 ESLint（0 错误）、`npm run check:governance`（1943 个生产 JS 通过）、`npm run check:large-files`、开发规范增量检查、`check:chat-assets`、`check:safe-html`、`check:window-globals`（276/276）与 `node scripts/check_syntax.js`（3181 个 JS 文件）。
- 已同步更新 [chat-attachment.spec.js](tests/e2e/chat-attachment.spec.js)、[chat-task-execution.spec.js](tests/e2e/chat-task-execution.spec.js) 与 [workflow-monthly.spec.js](tests/e2e/workflow-monthly.spec.js) 中的附件抽屉选择器；未执行全量 `npm test` 与隔离 PostgreSQL `npm run test:e2e`。单图大图灯箱（`#image-viewer-modal`）保持原有居中查看方式。

参见[上传文件与附件抽屉预览](使用帮助.md#23-上传文件图片与短视频提问)、[查看与保存回答里的成果](使用帮助.md#27-查看与保存回答里的成果)和[升级与回退说明](docs/生产环境离线部署.md#v01038-升级与回退)。

## [v0.10.37] - 2026-12-31

### 对话内 PPT、Word、PDF 与 Excel 文档右侧抽屉预览

- **对话内办公文稿与演示文稿收敛为紧凑文件卡片**（[render.js](client/chat/render.js)、[render-office.js](client/chat/render-office.js)、[render-presentation.js](client/chat/render-presentation.js)、[message-virtualizer.js](client/chat/message-virtualizer.js)）：
  - 对话直出的 `pivot-ppt`、`pivot-word`（兼容 `pivot-docx`）、`pivot-pdf` 与 `pivot-excel`（兼容 `pivot-xlsx`）不再在消息流中间直接展开整块幻灯片播放器、A4 公文纸张或工作簿表格，统一改为与 HTML 离线沙箱、SVG、Mermaid 一致的紧凑文件卡片（`.chat-preview-file-card`）。
  - 自动从文稿结构派生文件名（如 `项目进展.pptx`、`工作安排.docx`、`项目汇报.pdf`、`项目台账.xlsx`）、摘要（PPT 页数/文稿库版本、PDF 页数、Excel 工作表数）与格式徽标；流式接收阶段显示禁用态「生成中」卡片，数据不完整或校验失败时仍保留源码与错误提示；同步更新消息虚拟列表的高度估算。
- **复用共享右侧非模态分屏抽屉并保留完整交互与导出链路**（[chat-preview-drawer.js](client/chat/chat-preview-drawer.js)、[scripts.html](client/chat/partials/scripts.html)、[presentation-viewer.js](client/chat/presentation-viewer.js)、[artifact-viewer.css](client/chat/styles/artifact-viewer.css)、[office-viewer.css](client/chat/styles/base/office-viewer.css)、[presentation-viewer.css](client/chat/styles/base/presentation-viewer.css)、[chat.shell.css](client/chat/chat.shell.css)）：
  - 点击紧凑文件卡片后按需在右侧非模态分屏抽屉（`chat.previewDrawer`）中展开预览，并与 HTML 沙箱、SVG、Mermaid、任务结果、知识来源及对话目录抽屉保持互斥；关闭抽屉、切换卡片、切换会话/账号或源卡片被移除时立即释放预览实例并中止未完成请求。
  - **Word / PDF / Excel 抽屉**：完整保留公文标准 Word/PDF 排版、PDF 成品画布分页预览（`pdf.js`）、Excel 多工作表与键盘切换、查看源码、全屏及确认下载，按卡片缓存 `rendition` 并在流式收尾重绘时保持已打开抽屉及当前工作表不重置；通过 `.chat-office` 容器查询（`container-type: inline-size`）在宽屏抽屉保持 `210mm` A4 公文版式与 `37/27/35/27mm` 页边距，在中等分屏与 360px 窄屏自动适配且无横向溢出。
  - **PPT 抽屉**：完整保留 10 套模板实时切换、缩略图条、键盘翻页、自动播放（播放中按 `Esc` 优先停止播放，未播放时按 `Esc` 关闭抽屉）、讲稿备注、逐页文字、保存到文稿库、编辑本页、AI 改写本页、工作台精修与 PPTX/PDF/HTML 导出；关闭重开保留页码、模板与文稿库状态，在抽屉关闭状态下通过对话输入框发起单页改写（如「把第 2 页改为…」）时会自动唤起右侧抽屉并进入改写确认。
  - 去除右侧抽屉内嵌套卡片边框与阴影，补齐 `docx`/`pdf`/`xlsx`/`pptx` 卡片图标，离线沙箱导出办公文件的 `sandbox()` 本地预览链路保持不变。
- **稳定性与依赖安全修复（继 v0.10.36 后合入）**：
  - 升级生产依赖 `ws` 至 `8.23.4` 并更新嵌套 `js-yaml` 至 `4.3.3`，消除高危依赖审计告警；
  - 补齐 `chat-preview-drawer.js` / `chat-task-actions.js` 在无 `document.querySelector` 桩环境下的守卫，并在更多操作菜单展开时禁用抽屉内 iframe 指针事件以消除跨进程沙箱菜单点击竞争。

#### 验证与范围

- 通过数据库引导与 Playwright Chromium 真实浏览器测试：[对话 Office 文档抽屉与原生导出](tests/chat-office.test.js)（3/3）、[对话 PPT 抽屉、模板切换、单页改写与导出](tests/chat-presentation.test.js)（4/4）、[HTML 离线沙箱与 PPT 抽屉](tests/code-preview-browser.test.js)（29/29）、[Mermaid 与 SVG 抽屉](tests/mermaid-preview-browser.test.js)（11/11）、[结果文件预览](tests/chat-diagram-preview.test.js)（5/5）、[消息卡片与操作栏](tests/chat-message-actions-collapse.test.js)（4/4）、[聊天工作区模板](tests/chat-workspace-template.test.js)（13/13）及[代码交付格式](tests/code-delivery-language.test.js)（7/7）全部通过。
- 已通过 `npm run build:chat-css`、改动文件 ESLint、开发规范检查、`check:chat-assets`、`check:safe-html`、`check:window-globals`、`check:large-files` 与 `check:text`。
- 未执行全量 `npm test` 与隔离 PostgreSQL `npm run test:e2e`。用户手动上传的附件卡片点击预览仍沿用现有附件预览弹窗（与文字识别/PDF 工具/工作流交接及管理端附件列表共用）。

参见[查看与保存回答里的成果](使用帮助.md#27-查看与保存回答里的成果)和[升级与回退说明](docs/生产环境离线部署.md#v01037-升级与回退)。

## [v0.10.36] - 2026-12-31

### 对话内 HTML 离线沙箱、SVG 与 Mermaid 思维导图右侧抽屉预览

- **对话区紧凑生成文件卡片**（[render.js](client/chat/render.js)、[render-code-preview.js](client/chat/render-code-preview.js)、[render-mermaid.js](client/chat/render-mermaid.js)）：
  - 对话中的 `html` / `htm` 离线沙箱、`svg` 矢量图及 `mermaid` / `mmd`（含 `mindmap` 思维导图、流程图、时序图、类图、状态图、实体关系图、甘特图、饼图等）不再在消息气泡内直接展开大块预览画布，统一展示为紧凑文件卡片。
  - 自动从源码提取语义文件名与类型徽标（HTML 提取 `<title>` / `<h1>` / `<h2>`；SVG 提取 `<title>`；Mermaid 识别图形类型及 `mindmap` 根节点 / `title` / YAML frontmatter 标题）；流式接收未闭合期间禁用打开并显示生成状态；已有任务结果文件时的折叠补充源码（`.mermaid-supplement`）保持不变。
  - 未点击图形卡片前不再预先创建离屏渲染 iframe 或 Blob URL，降低长对话内存与渲染开销。
- **统一右侧非模态分屏抽屉与关闭即销毁**（[chat-preview-drawer.js](client/chat/chat-preview-drawer.js)、[chat-task-actions.js](client/chat/chat-task-actions.js)、[chat-ux-interactions.js](client/chat/chat-ux-interactions.js)、[chat-ux-advanced.js](client/chat/chat-ux-advanced.js)、[message-virtualizer.js](client/chat/message-virtualizer.js)）：
  - 抽离共享右侧非模态分屏抽屉模块 `chat.previewDrawer`（复用 `.chat-result-preview` 桌面 50% 分屏、移动端 100% 宽度、桌面端标题栏偏移与深浅色样式），与任务结果文件预览、知识来源抽屉和对话目录互斥切换，左侧对话区保持可继续滚动与输入。
  - HTML 抽屉默认进入无脚本、无外联的严格静态预览（`iframe sandbox=""` + CSP），并将固定宽幅页最小缩放下限调整至 `0.25` 以适配分屏/窄屏宽度；保留「离线沙箱运行 / 切回静态 / 重新运行 / 全屏 / 预览与源码切换 / 复制源码 / 下载源码 / 下载离线版」及 PptxGenJS / Office / 三维模型导出确认链路。
  - SVG 与 Mermaid 抽屉支持按需隔离渲染、预览/源码切换、缩放（缩小/适应窗口/放大）、复制源码、下载 SVG（带派生文件名）、下载源码、错误重试与深浅色主题联动重绘。
  - 关闭抽屉（点击「关闭预览」或按 `Esc`）、切换其他文件卡片、切换会话/账号、删除对应消息或离开页面时，立即销毁沙箱 iframe、断开观察器、退出全屏并释放 Blob URL，重新点击卡片后按全新状态加载。
- **样式与菜单层级同步**（[artifact-viewer.css](client/chat/styles/artifact-viewer.css)、[mermaid.css](client/chat/styles/base/mermaid.css)、[markdown.css](client/chat/styles/base/markdown.css)、[chat-ux-enhancements.css](client/chat/styles/base/chat-ux-enhancements.css)、[chat.shell.css](client/chat/chat.shell.css)、[render-messages.js](client/chat/render-messages.js)、[code-delivery.js](client/chat/code-delivery.js)）：
  - 文件卡片图标采用纯 CSS Mask 与全局语义变量实现（对话 DOM 零 `<svg>` 注入）；将 `.code-more-menu` 叠放层级提升至 `z-index: 6400`，确保抽屉顶栏「更多操作」菜单不被右侧抽屉遮挡。

#### 验证与范围

- 通过 Playwright Chromium 真实浏览器测试：[HTML 离线沙箱与右侧抽屉](tests/code-preview-browser.test.js)（29/29）、[Mermaid/思维导图与 SVG 抽屉](tests/mermaid-preview-browser.test.js)（11/11）、[DOCX 右侧预览](tests/docx-preview-browser.test.js)及 8 组相关交互/样式/安全回归套件全部通过，并通过桌面 1280px 与移动端 390px 浅暗色截图复核布局。
- 已通过 `npm run build:chat-css`、改动文件 ESLint、开发规范增量检查、`check:safe-html`、`check:window-globals`、`check:governance`、`check:test-locations`、`check:chat-assets` 与 `typecheck`。
- 已同步适配 [chat-attachment.spec.js](tests/e2e/chat-attachment.spec.js) 端到端用例，未在隔离完整服务中运行全量 `npm run test:e2e`。对话内 ECharts 图表、`pivot-word`/`pivot-excel`/`pivot-ppt` 文稿卡片与用户上传附件预览弹窗保持原有展示方式。

参见[查看回答里的网页与图形](使用帮助.md#27-查看与保存回答里的成果)和[升级与回退说明](docs/生产环境离线部署.md#v01036-升级与回退)。

## [v0.10.35] - 2026-12-31

### 手动与自动压缩上下文

- **压缩时可以继续提问**　输入框上方会区分手动和自动压缩，显示运行状态和结果，成功后提示释放的 Token 数。压缩期间禁用同一会话的重复压缩操作。提示不会写入聊天记录或发给模型。
- **聊天请求优先**　模型有空闲名额时，聊天和压缩可以并行。名额不足时，自动压缩让位，手动压缩会在原时限内重试被中断的批次一次。查看预览不再改变自动压缩的取消策略。
- **修复自动触发边界**　普通回复保存后，用量恰好达到有效阈值的 90% 也会尝试压缩。发送前达到 100% 时同样会尝试，最多等待压缩 1.5 秒。
- **保护原文和已有摘要**　逐批检查模型的结束状态。即使返回了正文，只要出现内容过滤、截断或异常结束，就停止本次压缩，保留原文与此前的摘要。压缩超时后可重试。
- **修复压缩后创建分支失败**　未指定分支起点时，从最后一条可见消息创建分支。新分支保留截点前的归档原文，排除内部摘要。

#### 验证与范围

- [压缩流程](tests/chat-context-compaction.test.js)、[历史分支](tests/chat-history-workflows-http.test.js)、[桌面和移动端交互](tests/chat-ux-enhancements.test.js)等 14 个测试文件分批共通过 275 项。两个文件首次因 PostgreSQL 测试进程启动超时未能加载，单独复跑的 18 项全部通过。
- 已通过类型检查、相关文件 ESLint 和增量开发规范检查。使用本地 PostgreSQL 与模拟模型验证，未运行全量测试、真实模型或生产多节点压力测试。

参见[长对话管理与继续提问](使用帮助.md#25-阅读核对修改与整理对话)和[升级与回退说明](docs/生产环境离线部署.md#v01035-升级与回退)。

## [v0.10.34] - 2026-12-31

### HTML 网页附件上传、正文提取优化与安全阅读预览

- **放开聊天前端 HTML 上传**（[chat-shell.html](client/chat/partials/workspaces/chat-shell.html)、[engine-attachments.js](client/chat/engine-attachments.js)、[attachments.js](server/routes/attachments.js)）：
  - 在对话文件选择器、文件夹选择器、运行时 `accept` 补齐与前端后缀白名单中补齐 `.html` / `.htm`（`text/html`），支持通过选择文件、目录、拖拽及粘贴添加网页文件；其余非白名单类型继续拦截。
  - 附件列表的「文档」筛选兼容 `.html` / `.htm` 后缀；服务端原文件访问仍强制返回 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`，不直接执行上传网页脚本。
- **优化统一文档底座 HTML 正文提取**（[html-text.js](server/html-text.js)、[document-text.js](server/document-text.js)）：
  - 新增 `server/html-text.js`，复用现有 `parse5` 依赖以显式栈迭代遍历 DOM（防止超深嵌套导致调用栈溢出），自动剥离 `<script>`、`<style>`、`<noscript>`、`<template>`、`<svg>`、`<canvas>`、`<iframe>` 及 `hidden` / `display: none` 隐藏节点。
  - 自动解码 HTML5 实体，保留文档 `<title>`（正文开头未重复时置顶）、标题/段落换行、列表换行、表格制表符分列、`<pre>` 缩进与非空 `<img alt>` 描述；兼容 UTF-8 BOM、UTF-16 BOM、`<meta charset>` 声明及未声明编码的 GB18030/GBK 中文网页，单文件解析上限 16 MB（超限返回 `413`）。
  - 在 `extractDocumentText` 中对 `.html`/`.htm`、`text/html`、`application/xhtml+xml` 统一接入新提取器，对话附件读取、知识库（RAG）切片和法规库条文解析同步受益。
- **新增附件安全网页阅读与源码切换预览**（[attachment-preview.js](client/chat/attachment-preview.js)、[attachments.css](client/chat/styles/base/attachments.css)、[chat.shell.css](client/chat/chat.shell.css)）：
  - 附件预览弹窗将 HTML/HTM 归为 `HTML 网页` 类型，默认进入「安全阅读」模式，并提供工具栏在「安全阅读」与「查看源码」之间切换。
  - 安全阅读采用多层隔离：流式有界读取（上限 2 MB，兼容 UTF-8/BOM/GBK）→ `DOMPurify` 严格消毒（禁脚本、表单、内嵌帧与元标签）→ `DOMParser` 二次净化（清除外部 CSS `@import`/`@font-face`/`url(...)`、外部 `href` 仅保留页内 `#锚点`、外部 `src` 仅保留光栅 `data:image/(png|jpeg|gif|webp|bmp);base64`）→ 注入严格文档 CSP（`default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`）→ 通过 `PivotSafeHtml.setSrcdoc` 渲染至空沙箱 `<iframe sandbox="" referrerpolicy="no-referrer">`。
  - 针对含脚本页、纯脚本动态页、超过 2 MB 或组件未就绪场景提供清晰中文提示，并自动降级为前 12,000 字转义源码预览与原文件下载。

#### 验证与范围

- 新增并运行 [html-document-support.test.js](tests/html-document-support.test.js) 及 6 组相关文档/附件/安全回归测试，21/21 全部通过（含 Playwright 真实 Chromium 浏览器安全阅读、零脚本执行、零外联请求、GBK 编码、2 MB 超限降级、纯脚本页提示与移动端布局校验）。
- 已通过全量 `npm run check`（25 项门禁，含 `build:chat-css`、`check:safe-html`、`check:window-globals`、`check:architecture`、`check:dead-exports`）、`npm run check:standards:changed`、`npm run lint`（0 错误）、`npm run typecheck` 与 `npm run check:test-locations`。
- 未运行全量 PostgreSQL `npm test` 与全量 `npm run test:e2e`。知识库原文件接口与法规库原件页内预览仍仅支持 PDF 内联渲染，HTML 原件保持受控下载。

参见[上传普通文档与 HTML 安全阅读](使用帮助.md#23-上传文件图片与短视频提问)和[部署与回退说明](docs/生产环境离线部署.md#v01034-升级与回退)。

## [v0.10.33] - 2026-12-31

### 对话排队发送与输入框预览

- 排队的消息开始发送时立即从待发列表移除，释放一个名额。每个会话最多排队 5 条，后续消息仍按顺序逐条发送。清空队列不会中止已发出的请求。
- 输入框上沿改为单行消息预览，显示附件、待发数量和取消按钮。更多菜单支持编辑普通待发消息、复制文本和清空队列。
- 发送失败时保留重试入口，等待工具授权时保留原选择。刷新后，服务端仍在处理的消息不再被列为待重发。主动停止已受理的回复也不会让原问题重新入队。

### 普通对话工具误判与授权后续答修复

- **减少误触发授权**。粘贴含 `Failed to read … property from 'Window'` 的沙箱报错时，系统不再把 `Window` 识别为数据库表名。明确的查表请求仍按原有权限处理。
- **授权后继续回答**。点击「允许并继续」后，如果自动规划没有选中合适的工具，或返回了候选目录外的工具名，系统会保留原问题并继续流式回答能独立完成的部分。未执行的工具不会列入「已使用工具」。指定工具缺少参数、审批拒绝或失效时仍会给出具体提示。
- **尊重本轮选择**。选择「直接回答」或输入「不使用工具，继续」可跳过本轮工具调用。重新生成时仍遵守原消息中明确的工具限制。
- **区分功能咨询和实际操作**。询问已生成 HTML 的保存、分享行为时直接回答。普通问答没有匹配工具时不再显示黄色提示，也不向回答模型追加未匹配说明。旧答复中的固定状态说明仅在构造模型上下文时过滤，聊天原文和实际验证限制保留。
- **会话级选择**。输入“后续都不要使用工具”后，在当前会话持续禁用工具，刷新和重连后仍然有效。输入“重新允许使用工具”后恢复原有权限和审批流程。升级前的旧会话默认沿用原有设置，不从历史内容推断授权。
- **恢复原提问**。历史先于保存回执返回时，按账号、会话、请求和消息标识核对原位置。中止后重试不再把旧提问追加到会话末尾，主动发送的相同文字仍是独立消息。空历史补救只修复本次模型输入。

### 修复模型停止推理后普通对话仍显示生成中

- 收到模型报错或流式结束标记后，Pivot 主动结束接收并释放并发名额。上游保持 HTTP 连接时，网页也能退出等待状态。
- 普通对话默认连续 10 分钟没有新增正文或思考内容时结束本轮，并提示重试。排队不计时，保活包和空增量不会延长等待。已显示的部分回答标记为未完成，系统不会因静默自动重发请求。
- **监控与无进度保护同时到期**。两者从首次向模型发送请求时开始计时。若无进度截止恰逢推理满 10 分钟或 30 分钟，先提交对应的监控提示或告警，再中断请求。每档只记录一次。监控写入失败或告警发送缓慢不会阻止名额释放。
- 可通过 `PIVOT_CHAT_STREAM_STALL_MS` 调整等待时间。详见[等待设置与故障排查](docs/deployment/日志审计与运维.md#普通对话停在思考中或生成中)。

#### 验证与范围

针对工具选择和消息恢复，本地隔离环境下通过 430 项相关测试，覆盖[已有代码咨询与执行请求](tests/chat-mcp-planner.test.js)、[会话隔离和旧请求重试](tests/chat-conversation-product.test.js)、[并发发送与历史配对](tests/chat-send-order-http.test.js)和[历史先于保存通知返回](tests/chat-generations.test.js)。Chromium 中通过 11 项[会话历史与恢复测试](tests/e2e/chat-history-workflows.spec.js)，包括刷新后禁用仍有效、恢复工具和主动再次发送相同内容。升级不会合并已存在的同文记录，也不会从过去的对话自动设置工具开关。

本地隔离 PostgreSQL 环境下通过 325 项相关测试，覆盖[同时到期的执行顺序和超时边界](tests/chat-stream-transport.test.js)、[监控事件落库](tests/model-request-monitor.test.js)、[会话释放与审计](tests/chat-turn-audit.test.js)、[工具规划与续答](tests/chat-mcp-planner.test.js)、[对话路由](tests/chat-adaptive-routing.test.js)和[本轮限制](tests/chat-route-correction.test.js)等场景。长时边界使用模拟时钟验证。Chromium 中验证了[监控页面与停止操作](tests/monitor-model-requests-browser.test.js)，并模拟仅返回思考内容后报错、只发保活和同一会话继续发送，确认网页恢复发送按钮并能收到下一轮正常回复。

`npm run check`、类型检查及改动文件的 ESLint 均通过。测试使用模拟模型，未连接生产端点，未运行全量回归。本次未调整 HTML 沙箱的存储权限。

参见[工具授权与追问](使用帮助.md#工具授权与追问要点)和[部署与回退说明](docs/生产环境离线部署.md#v01033-升级与回退)。

## [v0.10.32] - 2026-12-30

### 共同恢复屏障补齐、PPT 缩略图标题修复与 CI/E2E 回归修复

#### 数据恢复与迁移

- **为 `knowledge_scope_versions` 补齐共同恢复写入屏障触发器**（[common-recovery-knowledge-scope-versions.js](server/db/migrations/common-recovery-knowledge-scope-versions.js)、[migrations/index.js](server/db/migrations/index.js)、[common-recovery-migration-coverage.test.js](tests/common-recovery-migration-coverage.test.js)）：
  - 新增迁移 `202612300001_common_recovery_knowledge_scope_versions`，为 `202612270003_knowledge_scope_versions` 创建的 `knowledge_scope_versions` 表挂载语句级 `pivot_common_recovery_write` 触发器（含 `checkPg` 与 `downPg`），避免破坏已发布迁移 ID，同时兼容新库与已升级库。
  - 在 `common-recovery-migration-coverage.test.js` 中补齐该迁移的 `checkPg` 覆盖断言。

#### 界面缺陷修复（PPT 工作台）

- **修复 PPT 缩略图误取模板装饰编号层问题**（[apps-workbench-presentation-canvas.js](client/chat/apps-workbench-presentation-canvas.js)、[presentation-template-catalog.spec.js](tests/e2e/presentation-template-catalog.spec.js)、[presentation-editor-ux.test.js](tests/presentation-editor-ux.test.js)）：
  - `renderSlideList` 及模板清晰度 E2E 此前按首个大字号可见文本取标题，在「瑞士红黑」（`swiss-editorial`）封面会误命中红底上的白色装饰编号 `pivotTemplate_master_hero_design-cover_1_2`（`"01"`），导致缩略图显示错误且与整页底色 `#EDE8DF` 计算对比度仅为 `1.22`。
  - 改为优先选取非 `pivotTemplate_` 装饰层的大字号文本（无正文标题时回退原逻辑），并补充 `renderSlideList` 回归单测。

#### CI 与 E2E 回归修复

- **隔离 E2E 直写受保护表注册安全日志钩子**（[chat-history-navigation.spec.js](tests/e2e/chat-history-navigation.spec.js)、[data-modeling-governance.spec.js](tests/e2e/data-modeling-governance.spec.js)）：
  - 适配 A1 解耦（`server/db/client.js` 不再反向 `require` `security-journal`），在隔离测试进程直写 `users` / `analysis_data_models` 前显式加载 `server/services/data-analysis/bi/security-journal`，修复 `ANALYSIS_SECURITY_COMMITTED_PENDING` 误报。
- **知识图谱概览超时测试补充事务内统计信息刷新**（[knowledge-graph-summary.test.js](tests/knowledge-graph-summary.test.js)）：
  - 批量插入 10,001 条实体与提及后执行 `ANALYZE knowledge_entities, knowledge_entity_mentions`（随 `ROLLBACK` 回滚），避免未分析状态下 `scoped EXISTS` 触发真实 `statement_timeout` 导致后续降级查询报 `25P02`。
- **同步过期 E2E 断言与消除异步弹窗竞态**（[app-availability.spec.js](tests/e2e/app-availability.spec.js)、[presentation-usability.spec.js](tests/e2e/presentation-usability.spec.js)、[presentation-service-fallback.spec.js](tests/e2e/presentation-service-fallback.spec.js)）：
  - `app-availability.spec.js` 重试后 `[data-app-toggle]` 数量断言同步为 `isDesktop ? 10 : 9`。
  - `presentation-usability.spec.js` 画布双击断言对齐就地编辑 `.presentation-inline-text-editor` 并按 `Escape` 提交后再新增页面。
  - `presentation-service-fallback.spec.js` 显式等待新建弹窗关闭与交付记录弹窗弹出并关闭，消除遮挡「智能制作」按钮的竞态。
- **收敛已统一创建入口后的两项 PPT E2E**（[presentation-storyline.spec.js](tests/e2e/presentation-storyline.spec.js)、[presentation-free-layout.spec.js](tests/e2e/presentation-free-layout.spec.js)）：
  - `presentation-storyline.spec.js` 迁移至统一「智能制作」（`#presentation-create-ai-btn`）→ 大纲确认 → 交付任务 →「打开文稿」链路，保留全部 `productionProfile` 与故事线面板断言。
  - `presentation-free-layout.spec.js` 标记为 `test.skip` 并注明原因（`v0.10.8` 已下线标准初稿入口且受 `presentation-workbench-contract.test.js` 约束，`#presentation-outline-free-layout` 当前不可达），保留用例待后续决定是否接入「智能制作」。

#### 验证与未检查范围

- 本地已通过：相关文件 `eslint`（0 错误 / 0 警告）、`node scripts/check_architecture_boundaries.js`、迁移清单唯一性检查（280 条）、`a1-db-client-decoupling` / `presentation-workbench-contract` / `presentation-editor-ux` / `presentation-creation-client` 单测（含新增 `renderSlideList` 断言）。
- 本地未配置 `DATABASE_URL`，未直接实跑 PostgreSQL 集成测试与全量 Playwright E2E；提交推送后需以 CI 结果确认全量回归（含 `common-recovery-migration-coverage`、`knowledge-graph-summary` 及修复后的 E2E 用例）。

升级前请阅读[部署与回退说明](docs/生产环境离线部署.md#v01032-升级与回退)。

## [v0.10.31] - 2026-12-27

### 关键日志恢复、后台透视与离线备份加密

#### 数据恢复与维护

- [关键日志](server/services/critical-write-journal.js)按段恢复。异常尾部先留档再修复，完整末帧缺少换行时补齐分隔符。部分回执写入中断后可重试，中段损坏仍停止恢复并提示复核。新写入独占新段，兼容旧版单条 JSON。
- [写入队列](server/services/db-write-queue.js)按记录类型去重，每批最多核对 250 个交付编号。400 条审计样本的查重从 400 次查询减为 2 次，重复恢复后记录总数正确。
- 限流清理复用持锁会话。需要独立事务的维护任务共用一个专用持锁连接，解锁异常时丢弃连接。业务池仅有一个连接时，两条路径均通过验证。
- [知识检索缓存](server/services/rag-index/retrieval-context.js)按实际可见范围选取个人或全局版本。新迁移覆盖专题、来源、产品文档、标签和单位变化。暂存索引创建复用调用方事务，避免等待自身持有的锁。

#### 数据分析与界面

- [数据透视](server/services/data-analysis/query-pivot.js)在 DuckDB 内按中文及数字顺序排名，仅取展示所需的组合，保留完整总计、前五项、平均值和同名空值区分。数据集支持「后台透视」，可在「数据查询」查看进度、取消或打开结果。提交和读取结果时复核来源版本及字段权限。
- [对话目录](client/chat/chat-ux-advanced.js)复用未变更的标题和按钮，每次扩展 100 项。切换会话时清空旧目录。通用产物版本历史默认每页显示 20 条摘要，保留旧接口的完整响应，恢复版本时重新复核来源。
- [技能包导入](server/services/agent-releases.js)复用安装器本次解包和校验结果，保留签名及安装内容复核。后续验证异步读取安装目录，同步 I/O 检查覆盖技能包模块。

#### 备份、构建与回归

- [离线备份](docs/deployment/离线工具服务部署与验收.md#6-备份与恢复)支持使用独立密钥加密文件及清单，校验后解包至新目录。保留旧版校验和未加密兼容模式。应用恢复演练加入加密和解包步骤。
- 固定 Node、Python 和 CI 数据库镜像摘要及 GitHub Actions 提交。夜间和发布检查增加高基数透视基准。文本检查和 ESLint 排除本地 pytest 缓存。
- 用模拟时钟验证禁用状态下的 60 秒退避和启用后唤醒，直接断言事务复用。补充日志中断重试、跨账号缓存、后台透视撤权、目录增量渲染、产物分页、技能包单次解压及备份还原测试。
- 升版前 8 组专项回归共 296 项通过，另一次知识库写入压力测试 15/16 通过，真实语句超时未触发。已验证百万行合成数据透视和隔离数据库样本加密还原。完整浏览器、子进程、应用恢复演练、容器构建及生产负载尚未完成验收。

升级前请阅读[部署与回退说明](docs/生产环境离线部署.md#v01031-升级与回退)。

## [v0.10.30] - 2026-12-27

### 修复 `safe-html` 数据表格与 SVG 渲染丢失、完成文档提取收口与会话仓储双向解耦

#### 界面与安全兼容热修复（M6）

- **修复 `safe-html.js` `RETURN_DOM_FRAGMENT` 模式下数据表格与 SVG 标签丢失问题**（[safe-html.js](client/chat/safe-html.js)、[security-medium-low-remediation.test.js](tests/security-medium-low-remediation.test.js)）：
  - **根因定位**：`v0.10.25`（M6 安全加固）将 `safe-html.js` 切换为 `DOMPurify.sanitize(raw, { RETURN_DOM_FRAGMENT: true })` 后，DOMPurify 默认在 `<body>` 上下文解析片段；按 HTML5 解析规范，直接写入 `tbody`/`thead`/`tfoot`/`tr`/`table`/`colgroup` 的 `<tr>`/`<td>`/`<th>`/`<col>` 等标签会被静默剥离，导致用户管理、用户记录、统计、附件、长期记忆、OCR、PDF 工具、公文、法规治理及数据分析等全站数据表格样式丢失（核实 6 个 CSS 构建包与 `HEAD` 基线差异均为 0，并非样式拆分引起）。
  - **最小安全修复**：在保留 `RETURN_DOM_FRAGMENT: true` 零未消毒 `innerHTML` 与 fail-closed 边界不变的前提下，对表格容器及 `SVG`/`MathML` 命名空间容器在消毒前动态包裹对应最小合法父上下文、消毒后再解包还原真实子节点，并兼容向 `tbody` 写入非表格错误提示（foster-parent）场景。
  - **包装标签构造**：改用 `TABLE_CONTEXT_CHAINS` 动态拼接开闭标签，符合 `check:standards:changed` 规范门禁。

#### 架构收口与门禁固化（A1 / F2 / F10）

- **F2 全服务层文档提取与 PDF 渲染 100% 收敛至统一门面**（[text-extraction.js](server/services/document-processing/text-extraction.js)、[chat-attachment-text-cache.js](server/services/chat-attachment-text-cache.js)、[chat-presentation-materials.js](server/services/chat-presentation-materials.js)、[doc-preview.js](server/services/doc-preview.js)、[knowledge-pdf-highlight.js](server/services/knowledge-pdf-highlight.js)、[presentation-pdf-review.js](server/services/presentations/presentation-pdf-review.js)、[check_architecture_boundaries.js](scripts/check_architecture_boundaries.js)）：
  - `document-processing/text-extraction.js` 补齐导出 `renderPdfPages`（与 `extractDocumentText`、`extractPdfTextByPage`、`truncateExtractedText` 统一出口），并将 `server/services/document-processing/` 以外全部剩余 5 处业务服务调用点切至该门面。
  - 在 `check_architecture_boundaries.js` 新增常驻门禁：禁止 `server/services/document-processing/` 之外的任何服务文件直接 `require` `server/document-text.js`。
- **A1 解除 `repositories/sessions.js ↔ services/chat-knowledge-history.js` 双向依赖环**（[session-knowledge-metadata.js](server/repositories/session-knowledge-metadata.js)、[sessions.js](server/repositories/sessions.js)、[chat-knowledge-history.js](server/services/chat-knowledge-history.js)、[raw_sql_review.json](scripts/raw_sql_review.json)、[check_architecture_boundaries.js](scripts/check_architecture_boundaries.js)）：
  - 新增零 `services/` 依赖的纯数据访问模块 `server/repositories/session-knowledge-metadata.js`，承接单会话与批量消息知识来源元数据只读查询 `listMessageKnowledgeMetadata`、`listMessageKnowledgeMetadataBatch`；`repositories/sessions.js` 原样重导出保持兼容（`raw_sql_review.json`：`sessions.js` `33 → 31` + `session-knowledge-metadata.js` `2`，净增 0 条）。
  - `services/chat-knowledge-history.js` 切换为依赖新仓储，并在 `check_architecture_boundaries.js` 固化禁止回退的双向依赖检查。
- **F10 产品契约核实**：经核查 [chat-direct-answer-convergence.test.js](tests/chat-direct-answer-convergence.test.js) 显式契约测试，确认 `PIVOT_CHAT_AUTO_ROUTE_ENABLED=false` 与 `PIVOT_CHAT_ROUTE_SHADOW_MODE=true` 时收口聊天内通用任务入口为预期产品设计，保持现状不变。

#### 回归测试与验证结果

- 新增真实 Chromium 回归测试：[security-medium-low-remediation.test.js](tests/security-medium-low-remediation.test.js) 新增 `M6 回归: safe-html 向表格容器与 SVG 写入片段时保留完整结构并继续拦截 XSS`，覆盖 `tbody`/`thead`/`tfoot`/`tr`/`table`/`colgroup`/`svg` 写入、`appendHtml`、foster-parent 错误提示与 XSS 拦截（`onclick`/`onload`/`<script>`）；同步扩展 [tier2-hardening-remediation.test.js](tests/tier2-hardening-remediation.test.js) 对全部 7 处文档提取收敛及 `session-knowledge-metadata.js` 的架构断言。
- 浏览器与数据表格回归测试（修复后全部通过）：
  - 13 个浏览器与数据表格套件 `62/62` 通过（含修复前复现 `0 !== 8` 失败的 `admin-user-records-browser`、`admin-runtime-settings-browser`、`data-analysis-governance-table`、`ocr-browser`、`pdf-tools-browser`、`official-writing-browser`、`knowledge-frontend-hardening-browser`、`regulations-layout-browser`、`regulations-governance-browser`、`monitor-model-requests-browser`、`long-term-memory-list-ui`、`audit-log-retention-ui`、`security-medium-low-remediation`）。
  - 复测 `security-medium-low-remediation` + `admin-user-records-browser` + `security-chat` `179/179` 通过；A1/F2 收尾批次 `tier2-hardening-remediation`、`knowledge-pdf-highlight`、`chat-deep-hardening`、`chat-direct-answer-convergence`、`chat-presentation`、`f7-p2-p5-p7-p13-remediation` `41/41` 通过。
- 静态门禁与治理检查（全部 exit 0）：`npm run check:standards:changed`、`npm run check`（25 项门禁，含新增架构边界规则、`check:safe-html`、`check:window-globals`、`check_syntax.js` 3170 个 JS 文件）、`npm run lint`（0 errors，4 条既有无关 warning）、`npm run typecheck`（0 errors）、`npm run check:test-locations` 全部通过。
- **未检查范围与剩余演进项**：未运行全仓 `npm run test:all`、完整 Playwright E2E 与容器构建；剩余中长期大型架构演进项保持不变（`A2` 路由层直接 SQL 与大路由拆分、`A3` 前端 `esbuild` 打包与样式按应用拆包、`A4` 多进程角色与进程内单例迁移、`A5` `Dockerfile` 多阶段/能力镜像拆分）。

## [v0.10.29] - 2026-12-27

### 热点并发与虚拟列表治理、工作流依赖加固、数据分析乐观锁及纵深防御收尾

#### 高收益性能、并发与安全一致性加固（F7 / P7 / P2 / P13 / P5 / H3）

- **F7 工作流全节点凭据依赖扫描与删除级联暂停计划**（[agent-workflow-dependencies.js](server/services/agent-workflow-dependencies.js)、[agent-workflows.js](server/services/agent-workflows.js)）：
  - 递归扫描工作流全部节点配置中的凭据引用与 URL Basic Auth 内嵌凭据，并在非模型节点子工作流路径下保持依赖预检启用，避免隐蔽凭据或嵌套子流程漏检。
  - `deleteAgentWorkflow` 删除工作流时跨所有者与接收人维度级联暂停全部引用该工作流的定时计划，防止遗留空悬调度持续失败。
- **P7 长会话实时尾部虚拟化保持（`liveTail`）**（[message-virtualizer.js](client/chat/message-virtualizer.js)）：
  - `prepareForLiveAppend()` 改由退化全量 DOM 改为切换至 `liveTail: true` 模式，在稳定保留实时流式追加尾部节点的同时，继续维持历史消息虚拟窗口并支持向上滚动按需加载早期消息。
- **P2 / P13 工作台数据库并发有界化与会话消息计数去关联子查询**（[personal-workbench.js](server/services/personal-workbench.js)、[sessions.js](server/repositories/sessions.js)、[sessions.js](server/routes/sessions.js)、[raw_sql_review.json](scripts/raw_sql_review.json)）：
  - `personal-workbench.js` 新增 `runBoundedTasks` 控制个人工作台首屏查询并发度（主任务并发上限 `4`、子任务上限 `2`），避免单次首页请求瞬时打满数据库连接池。
  - `server/repositories/sessions.js` 新增批量分组统计 `countMessagesBySessionIds`，替换 `GET /sessions` 中的逐行关联子查询（同步登记 `raw_sql_review.json` `32 → 33`）。
- **P5 后台模型队列容量配额保护**（[concurrency.js](server/services/concurrency.js)）：
  - `ConcurrencySemaphore.getMaxBackgroundQueueSize()` 在 `maxQueueSize >= 2` 时将后台/辅助队列上限限制为总队列容量的 `50%`，始终为交互对话预留排队名额。
- **H3 Database-MCP 水位词法渲染兼容修正**（[sql-lexer.js](server/services/database-mcp/sql-lexer.js)）：
  - `renderWatermarkSql` 对未加引号的 `{{watermark}}` 安全兼容空初始水位（`''`）与严格 ISO 时间戳（`'...'`），同时继续严格阻断任何非数值或注入载荷（如 `1 OR 1=1`）。同步核实公开 Artifact 分享页交互频控已在 [artifact-manager.js](server/services/agent-runtime/artifact-manager.js) 与 [artifacts.js](server/routes/api/artifacts.js) 生效。

#### 中等收益收尾与纵深防御（P6 / F12 / P3 / P8 / A6 / F2）

- **P6 消除 RAG 稠密候选冗余二次数据库往返**（[knowledge.js](server/repositories/knowledge.js)、[index.js](server/services/rag-index/index.js)）：
  - `listAccessibleChunkEmbeddings` 已在同一次 SQL 中完成 `owner`/`scope`/`status`/`is_enabled` 鉴权，返回数组附加不可枚举标记 `Symbol.for('pivot.rag.sqlAuthorizedDenseResults')`；`selectDenseCandidates` 对受控仓库结果跳过二次 `selectChunksByIds` 往返，对未带标记的自定义提供器仍保留 `retainAuthorizedDenseCandidates` 二次复核兜底。
- **F12 补齐数据分析治理原子乐观锁与 PPT 写接口版本参数统一**（[governance.js](server/services/data-analysis/governance.js)、[presentation-service.js](server/services/presentations/presentation-service.js)）：
  - 为 `saveAnalysisView`、`saveDashboard`、`saveDashboardItem`（基于 `version`）与 `saveAlertRule`（基于 `updated_at`，并在 `alertRecord` 暴露 `updatedAt`）补齐原子乐观锁校验，版本冲突返回 `409 ANALYSIS_GOVERNANCE_CONFLICT`，非法参数返回 `400`（`governance.js` 维持 974 行与既有 51 条 SQL 审计计数）。
  - `updatePresentationMetadata`、`rollbackPresentation` 与 `reviewPresentationSlide` 统一兼容 `baseVersion` 与 `expectedVersion` 冲突校验（核实 `official-writing-documents.js` 原已具备完整乐观锁）。
- **P3 补齐其余 9 处次级后台续租定时器重入保护**（[runtime.js](server/services/policy-review/runtime.js)、[knowledge-wiki.js](server/services/knowledge-wiki.js)、[knowledge-sources.js](server/services/knowledge-sources.js)、[knowledge-evaluations.js](server/services/knowledge-evaluations.js)、[memory-jobs.js](server/services/long-term-memory/memory-jobs.js)、[tasks.js](server/services/presentations/storyline/tasks.js)、[presentation-delivery-jobs.js](server/services/presentations/presentation-delivery-jobs.js)、[presentation-outline-jobs.js](server/services/presentations/presentation-outline-jobs.js)、[presentation-quality-tasks.js](server/services/presentations/presentation-quality-tasks.js)）：
  - 为全部 9 处 `setInterval` 租约续期心跳补充 `renewing` 重入守卫与 `.finally` 复位，避免数据库抖动时续租查询并发堆积。
- **P8 PDF 引用高亮单次读盘、DuckDB 内存并发联动与同步 I/O 门禁扩展**（[document-text.js](server/document-text.js)、[knowledge-pdf-highlight.js](server/services/knowledge-pdf-highlight.js)、[shared.js](server/services/data-analysis/shared.js)、[check_sync_io_hotpaths.js](scripts/check_sync_io_hotpaths.js)）：
  - `withPdfRenderer` 支持直接消费已校验 SHA-256 的内存 `Buffer`（消除解析与渲染间 TOCTOU 窗口），高亮渲染后改用 `stat` 体积比对与 64KB 流式 SHA-256 复核，将单次引用高亮整文件 `fs.readFile` 由 3 次降至 1 次。
  - 未显式配置 `DATA_ANALYSIS_DUCKDB_MEMORY_LIMIT` 时，按 2048MB 总内存预算与 `DATA_ANALYSIS_MAX_CONCURRENT` 动态计算单连接内存上限并夹紧在 `256MB–1024MB`（默认 4 并发为 `512MB`）。
  - 将 8 个已验证零同步 I/O 的服务目录/文件（`rag-index`、`knowledge-pdf-highlight.js`、`policy-review`、`database-mcp`、`mindmaps`、`transcription`、`long-term-memory`、`agent-runtime`）纳入 `check_sync_io_hotpaths.js` 常驻门禁。
- **A6 清理退役文档推荐与失效测试引用**（[README.md](README.md)、[raw_sql_review.json](scripts/raw_sql_review.json)）：
  - 移除 `README.md` 可选配套服务中已退役的 `PPT Master 独立服务` 推荐，并将 `raw_sql_review.json` 中 3 处已删除的 `presentation-master-*.test.js` 校验引用更新为现存替换测试。
- **F2 文档文本提取入口收敛**（[text-extraction.js](server/services/document-processing/text-extraction.js)、[presentation-evidence.js](server/services/presentations/presentation-evidence.js)、[materials.js](server/services/policy-review/materials.js)）：
  - `document-processing/text-extraction.js` 导出 `extractDocumentText` 与 `extractPdfTextByPage`，两处业务模块统一切换至该门面，不再直接 `require('../../document-text')`。

#### 回归测试与验证结果

- 新增专项测试：[f7-p2-p5-p7-p13-remediation.test.js](tests/f7-p2-p5-p7-p13-remediation.test.js)（6/6，含 Chromium Playwright 虚拟列表验证）与 [tier2-hardening-remediation.test.js](tests/tier2-hardening-remediation.test.js)（6/6，含真实 PostgreSQL 乐观锁、单次 `readFile`、DuckDB 并发内存档位与门禁校验）。
- 静态门禁与治理检查（两批最终均 exit 0）：`npm run check:standards:changed`、`npm run check`（全部 25 项门禁，含扩展后的 `check:sync_io_hotpaths`、`check:large-files`、`check:dead-exports`、`check:no-new-raw-sql`、`check:architecture`、`check_syntax.js` 3169 个 JS 文件）、`npm run lint`（0 errors，4 条既有无关 warning）、`npm run typecheck`（0 errors）、`npm run check:test-locations` 全部通过。
- 受影响域单元、浏览器与 PostgreSQL 回归测试：
  - 第一类批次：`f7-p2-p5-p7-p13-remediation` `6/6`，以及 `model-queue-policy`、`p1-p2-batch2-optimizations`、`workflow-lifecycle-regressions`、`personal-workbench`、`chat-deep-hardening`、`chat-session-selection`、`automation-triggers`、`security-high-risk-remediation` 全部通过。
  - 第二类批次：`tier2-hardening-remediation` `6/6`、`security-rag` `136/136`、`data-analysis` `9/9`、`knowledge-pdf-highlight` `4/4`，其余 12 个受影响域套件（`rag-candidate-embeddings`、`sync-io-hotpaths`、`data-analysis-list-visibility`、`data-analysis-duckdb-sandbox`、`policy-review-runtime`、`policy-review-boundaries`、`knowledge-wiki`、`knowledge-sources`、`knowledge-evaluations`、`presentation-collaboration`、`presentation-storyline` 等）`59/59` 全部通过。
- **未检查范围与剩余演进项**：未运行全仓 `npm run test:all`（含上百个无关套件）与完整 Playwright E2E 套件；剩余大型架构演进项保持不变（`A2` 路由层直接 SQL 与大路由拆分、`A3` 前端 `esbuild` 打包与样式按应用拆包、`A4` 多进程角色与进程内单例迁移、`A5` `Dockerfile` 多阶段/能力镜像拆分）。

## [v0.10.28] - 2026-12-27

### 跨标签共享 SSE、后台空闲退避与跨实例锁、样式瘦身、RAG 按需关联及内存异步优化

#### 前端实时连接与样式构建瘦身（P7 / A3）

- **P7 跨标签 `BroadcastChannel` 共享单一 SSE 连接**（[chat-task-controller.js](client/chat/chat-task-controller.js)、[chat-task-and-apps-hardening.test.js](tests/chat-task-and-apps-hardening.test.js)）：
  - 在支持全局 `BroadcastChannel` 的浏览器中通过 `pivot-realtime-events-v1` 按账号 `currentUser.id` 严格隔离选举单一主标签（`leader`）建立 `/api/events?channels=1` 并向同账号从标签（`follower`）转发全部事件，缓解 HTTP/1.1 下多页签占满同源连接上限的问题；无 `BroadcastChannel` 环境透明回退原有直连逻辑。
  - 支持从标签通过 `follower.channel_demand` 按需触发主标签代开 `/api/events/channels`、并发选举词典序冲突让出、`pagehide`/`beforeunload` 主动交接领导权及 `6.5s` 心跳超时自动故障切换；同步在 `chat-task-and-apps-hardening.test.js` 浏览器夹具补齐 `purify.min.js` 以对齐 `chat.html` 与 M6 fail-closed 策略。
- **A3 样式构建器 `@supports` 精准裁剪与样式包重建**（[build_chat_css.js](scripts/build_chat_css.js)、`client/chat/chat.*.css`）：
  - 新增 `cssPropertyMayOverlap` 与 `pruneSupportsBlock`，普通规则在 `@supports` 块中仅保留 `color-mix()` 声明及其后可能产生同族级联覆盖的声明，剔除无关属性克隆（`@keyframes` 维持整段切换）；重建全部 6 个样式包，总体积由 `2,481,794` 字节降至 `2,418,537` 字节（净减少 **`63,257` 字节**，其中 `shell` `-21.6 KB`、`apps` `-23.2 KB`）。

#### 后台轮询治理、跨实例锁与数据库/内存优化（P3 / P6 / P8 / P9 / F2）

- **P3 公共轮询器空闲指数退避、跨实例咨询锁与续租防重入**（[database-poll.js](server/services/database-poll.js)、[advisory-lock.js](server/db/advisory-lock.js)、[maintenance.js](server/services/maintenance.js)、[raw_sql_review.json](scripts/raw_sql_review.json)、[agent-event-outbox.js](server/services/agent-event-outbox.js)、[knowledge-evaluations.js](server/services/knowledge-evaluations.js)、[knowledge-full-reindex.js](server/services/knowledge-full-reindex.js)、[knowledge-ingestion-jobs.js](server/services/knowledge-ingestion-jobs.js)、[import-jobs.js](server/services/regulations/import-jobs.js)、[agent-skill-breaker.js](server/services/agent-skill-breaker.js)、[agent-workflow-breaker.js](server/services/agent-workflow-breaker.js)、[memory-outcome-metrics.js](server/services/long-term-memory/memory-outcome-metrics.js)、[knowledge-graph.js](server/services/knowledge-graph.js)、[agent-queue.js](server/services/agent-queue.js)、[chat-turn-ledger.js](server/services/chat-turn-ledger.js)、[security-journal.js](server/services/data-analysis/bi/security-journal.js)）：
  - `createDatabasePoll` 新增可选 `idleBackoff`（连续 2 次空闲后指数退避，有任务即复位）、`wake()` 与 `tick({ startup, force })`，接入 outbox、知识库评测、全库重建、知识库索引与法规导入 5 个高频轮询 Worker。
  - 将 `withPgAdvisoryJobLock` 下沉至基础设施层 `server/db/advisory-lock.js` 并提供 `runWithOptionalPgAdvisoryLock`，为技能熔断、工作流熔断、记忆效用指标与知识图谱维护 4 个全局巡检器补齐跨实例互斥锁（同步迁移 `raw_sql_review.json` 2 条记录，净增 0 条）。
  - 为 `agent-queue.js` 与 `chat-turn-ledger.js` 租约续期定时器补齐 `inFlight` 防重入守卫；为 `bi/security-journal.js` 增加 `disabledBackoff` 标记，运行期动态启用时立即解除 60 秒空闲退避。
- **P6 RAG 按需 `LEFT JOIN` 与高效向量缓存指纹**（[retrieval-scope-builder.js](server/services/rag-index/retrieval-scope-builder.js)、[index.js](server/services/rag-index/index.js)）：
  - `buildRetrievalScopeSql` 按鉴权与元数据筛选条件动态拼接 `LEFT JOIN`（无 `user` 无筛选 0 关联；常规查询仅关联 `knowledge_collections c_access`，省去 `knowledge_documents`/`knowledge_sources`/`users` 3 张表关联）。
  - `getChunkEmbedding` 改用原生 `zlib.crc32` + 长度 + 首尾片段指纹（`computeEmbeddingFingerprint`）替代每次对 20 KB 向量 JSON 计算 `sha256`。
- **P8 BI 安全日志有界内存与 CJK 字体异步自检 & P9 SQL 缓存扩容**（[security-journal-files.js](server/services/data-analysis/bi/security-journal-files.js)、[security-journal.js](server/services/data-analysis/bi/security-journal.js)、[common-recovery.js](server/services/common-recovery.js)、[cjk-fonts.js](server/services/document-rendering/cjk-fonts.js)、[pdf-renderer.js](server/services/document-rendering/pdf-renderer.js)、[pdf/index.js](server/services/document-processing/pdf/index.js)、[presentation-renderer.js](server/services/presentations/presentation-renderer.js)、[client.js](server/db/client.js)）：
  - `readChain` / `readChainTail` 新增 `{ retainRecords = true }`；运行期常驻缓存与共同恢复点校验传入 `{ retainRecords: false }` 仅保留 `{ position, hash, eventId, recordHash }` 紧凑条目（灾备重放维持默认完整记录兼容）。
  - `cjk-fonts.js` 新增并接入单飞异步自检 `verifyCjkFontAsync()` 与 `getCjkFontBufferAsync()`，消除 PDF 渲染热路径首次读盘的同步事件循环阻塞；`server/db/client.js` 将 `sqlParamsCache` 容量由 `512` 扩至 `2048`。
- **F2 & 规范收敛**（[chat-presentation-materials.js](server/services/chat-presentation-materials.js)、[attachments.js](server/routes/attachments.js)、[a5-a6-f2-cleanup.test.js](tests/a5-a6-f2-cleanup.test.js)、[p1-p2-batch2-optimizations.test.js](tests/p1-p2-batch2-optimizations.test.js)）：将扫描版 PDF 页面渲染下沉为服务层 `renderScannedPdfAttachmentPages`，并中文化测试夹具错误文本，消除 `check:standards:changed` 2 项规范告警。

#### 回归测试与验证结果

- 新增专项测试：[a3-p6-p8-p9-optimizations.test.js](tests/a3-p6-p8-p9-optimizations.test.js)（5 项用例）、[p3-p7-idle-backoff-and-sse-sharing.test.js](tests/p3-p7-idle-backoff-and-sse-sharing.test.js)（4 项用例）。
- 静态门禁与规范检查（两批最终均 exit 0）：`npm run check:standards:changed` 通过；`npm run check`（全部 25 项门禁，含 `check:architecture`、`check:large-files`、`check:window-globals`、`check:governance` 1934 生产 JS、`check_no_new_raw_sql` `3515/2162 + 已审核增量 1574`、`check:dead-exports` `440/558`、`check_syntax.js` 3167 JS 文件）通过；`npm run lint`（0 errors，4 条既有无关 warning）、`npm run typecheck`（0 errors）、`npm run check:test-locations` 通过。
- 单元、浏览器与 PostgreSQL 回归测试：
  - A3/P6/P8/P9 批次：`a3-p6-p8-p9-optimizations` `5/5`、`a5-a6-f2-cleanup` `3/3`、`chat-css-build`（含 2 项 Chromium 计算样式校验）`7/7`；PostgreSQL 套件 `p1-p2-batch2-optimizations` + `knowledge-product-performance-postgres` `7/7`（11,520 向量 HNSW `0.357 ms`，8,002 项 Wiki 混合查询 `3.194 ms`），以及 `security-rag` 等 7 套 `208/208`（196/196 + `bi-modeling-security-journal` 12/12）。
  - P3/P7 批次：单测与 VM 套件（`p3-p7-idle-backoff-and-sse-sharing` + `realtime-channel-client` + `analysis-runner-shutdown` + `bootstrap`）`34/34`；PostgreSQL 套件（`database-poll`、`p1-p2-batch2-optimizations`、`agent-workflow-breaker`、`knowledge-reindex-control`、`knowledge-evaluations`、`chat-task-and-apps-hardening` 含 Chromium 渲染校验）`25/25`。
- **未检查范围与剩余演进项**：未运行全仓约 950 套测试与完整 Playwright 功能 E2E，未执行多标签真实浏览器长时间休眠压测；剩余大型架构演进项包括 `A2`（路由层 199 条直接 SQL 下沉与大路由拆分）、`A3`（`esbuild` 前端打包、`apps.css` 按应用拆包、`exposeModule` 门禁补齐）、`A4`（`PIVOT_PROCESS_ROLE` 角色拆分与 78 个进程内单例迁移）、`A5`（`Dockerfile` 多阶段/能力镜像拆分）及 `F10`（待产品确认）。

## [v0.10.27] - 2026-12-27

### 关键写入分段 WAL、RAG 作用域版本表、数据层解耦与残留清理

#### 性能、可靠性与数据库优化（P1 / P6）

- **P1 关键写入日志分段组提交 WAL 与批量回执清理**（[critical-write-journal.js](server/services/critical-write-journal.js)、[content-addressed-files.js](server/services/content-addressed-files.js)、[db-write-queue.js](server/services/db-write-queue.js)、[critical-write-journal.test.js](tests/critical-write-journal.test.js)）：
  - 写入端由逐条独立 `.json` 文件升级为分段追加式组提交 WAL（`wal/<kind>-<12-digit-seq>.wal`，窗口 `10ms` / 批量上限 `64` 条，单段上限 `8MB`，读取上限 `64MB`）；按 `kind` 串行化 `opChain`，单次 `writeAll` + `datasync()`/`sync()` 提交并附带 SHA-256 行级完整性校验。
  - 回执确认改为写入 `{"ack":[...]}` 行并在段为空时自动 unlink；恢复时容忍尾部半截行并记录告警、对非尾部损坏直接抛错；`recover()` 在扫描分段前先关闭 `activeSegment`（同时支持同进程与跨进程恢复），并保留旧版 `<kind>/<uuid>.json` 恢复与 `quarantine` 死信兼容性。对外导出 `{ save, remove, removeBatch, quarantine, recover }`。
  - 新增 `removeStorageFiles(storageKeys)`（每批 16 个并发 `unlink`，按 `dirtyDirs` 去重后每目录仅执行一次 `syncDirectory`）与 `removeBatch(kind, deliveryIds)`，`db-write-queue.js` 批刷新完成后由逐条 `remove` 改为 `removeBatch`，清理失败继续置位 `criticalRecoveryRequired` 并告警。
- **P6 `knowledge_scope_versions` 轻量级版本表与触发器**（[knowledge-scope-versions.js](server/db/migrations/knowledge-scope-versions.js)、[index.js](server/db/migrations/index.js)、[retrieval-context.js](server/services/rag-index/retrieval-context.js)）：
  - 新增迁移 `202612270003_knowledge_scope_versions`（含 `upPg`、历史数据回填与 `checkPg`），为 `knowledge_docs`（跳过纯 `progress`/`indexed_chunks` 更新，精确维护 `doc_count` 与 `chunk_count` 增量）、`knowledge_entities`、`knowledge_relations`、`knowledge_graph_claims`、`rag_feedback` 以及可选表 `knowledge_doc_tags`、`knowledge_collections`、`knowledge_documents`、`knowledge_sources` 建立触发器。
  - `buildRagCacheScope` 由原先 5 表聚合 `queryOne` 替换为按主键批量读取 `knowledge_scope_versions WHERE scope_key = ANY(?::text[])`，移除未使用的 `queryOne` 导入，保持既有缓存键格式（`d=`、`h=`、`dv=`、`ge=`、`gr=`、`gc=`、`fb=`；共享场景使用 `global:knowledge_docs` 版本）。

#### 架构解耦、依赖治理与功能修复（A1 / A5 / A6 / F2）

- **A1 彻底解除 `server/db/client.js` 对 `server/services/` 的反向依赖**（[client.js](server/db/client.js)、[request-context.js](server/request-context.js)、[request-context.js](server/services/request-context.js)、[observability.js](server/services/observability.js)、[security-journal.js](server/services/data-analysis/bi/security-journal.js)、[bootstrap.js](server/bootstrap.js)、[setup_pg_test_db.js](scripts/setup_pg_test_db.js)、[register_db_hooks.js](scripts/test_support/register_db_hooks.js)、[run_node_tests.js](scripts/run_node_tests.js)、[check_architecture_boundaries.js](scripts/check_architecture_boundaries.js)）：
  - 将零依赖的 `AsyncLocalStorage` 请求上下文下沉至 `server/request-context.js`，`server/services/request-context.js` 保留单行透传门面兼容既有调用方。
  - `server/db/client.js` 移除全部 `services/` 反向 `require`，新增并导出 `registerDbHooks({ recordSlowSql, securityJournal })`；冷启动子进程未注册钩子时，安全写操作直接回落仓储层 `analysis-security-journal.js` 并保持 fail-closed（抛出 `503 ANALYSIS_SECURITY_COMMITTED_PENDING`，`applied: true`）。
  - 由 `observability.js` 与 `security-journal.js` 加载时注册钩子，在 `bootstrap.js`、`setup_pg_test_db.js` 显式预加载，并通过 `run_node_tests.js` 的 `--require scripts/test_support/register_db_hooks.js` 仅挂载到测试工作进程（不经 `NODE_OPTIONS` 泄露至隔离 `node -e` 子进程）；架构边界门禁固化禁止 `server/db/client.js` 引用 `server/services/`。
- **A5 生产依赖与桌面打包瘦身**（[package.json](package.json)、[package-lock.json](package-lock.json)）：将仅用于 `tsc --noEmit` 的 `typescript`（`^5.9.3`）移入 `devDependencies`；`build.files` 增加 `!desktop/**/__pycache__/**` 与 `!desktop/**/*.pyc`，清理残留字节码文件 `desktop/__pycache__/blender-runner.cpython-312.pyc` 及空目录。经核查保留 `postcss`（`Dockerfile` 运行期 CSS 编译）、`yjs`、`playwright`、`electron-updater`、`pino-pretty`、`follow-redirects` 与 `body-parser`。
- **A6 下线模块死代码清理**（[run-error-handler.js](server/services/agent-runtime/run-error-handler.js)）：移除已退役 3D 建模残留的 `BLENDER_CANCELLED` / `metadata?.chatBridge?.modelingScene?.still` 判断分支（保留仍被挂载或历史展示引用的 `workflowTemplates.js`、`workflowInstanceService.js` 及 `shadowWorktrees`/`git_worktree` 状态展示逻辑）。
- **F2 聊天附件扫描版 PDF 多页渲染上限修复**（[attachments.js](server/routes/attachments.js)）：接入 `getMaxImagesPerMessage()`，将扫描版 PDF 渲染页数上限从硬编码 `maxPages: 1` 调整为 `Math.max(1, Math.min(Number.parseInt(getMaxImagesPerMessage(), 10) || 4, 8))`，避免静默丢弃第 2..N 页。

#### 回归测试与验证结果

- 新增专项测试：[a5-a6-f2-cleanup.test.js](tests/a5-a6-f2-cleanup.test.js)、[a1-db-client-decoupling.test.js](tests/a1-db-client-decoupling.test.js)、[p1-journal-batch-remove.test.js](tests/p1-journal-batch-remove.test.js)、[p1-p6-wal-and-scope-versions.test.js](tests/p1-p6-wal-and-scope-versions.test.js)。
- 静态门禁与治理检查（最新一轮全部 exit 0）：`npm run check`（全部 25 项门禁，含 `check:pg-migrations` 278、`check:pg-indexes` 271/47、`check:governance` 1933 生产 JS、`check_no_new_raw_sql` `3515/2162 + 已审核增量 1574`、`check:dead-exports` `440/558`、`check_syntax.js` 3164 JS 文件及新增的 `db/client.js` 架构边界规则）、`npm run lint`（0 errors，4 条既有无关 warning）、`npm run typecheck`（0 errors）、`npm run check:test-locations`（exit 0）。
- 分批 PostgreSQL 回归测试：
  - A5/A6/F2：`a5-a6-f2-cleanup.test.js` `3/3`，关联 3 套 `25/25`。
  - A1：`a1-db-client-decoupling.test.js` + `bi-modeling-authorization.test.js` + `p1-p2-batch5-optimizations.test.js` `11/11`，`bi-modeling-security-journal.test.js` `12/12`（含冷启动子进程 fail-closed 实测）。
  - P1 批量回执清理：`p1-journal-batch-remove.test.js` 等 4 套 `22/22`。
  - P1 分段 WAL + P6 版本表：首轮 7 套 `163/164`（6 个既有测试集与 P1 WAL 用例全部通过；唯一失败为新增测试 fixture 列名 `entity_type` → `type`），修正后重跑 `p1-p6-wal-and-scope-versions.test.js` `2/2`。
- **未检查范围与剩余演进项**：未运行全仓约 950 个测试文件与 Playwright E2E，未执行真实 `docker build` / `npm ci --omit=dev`、Linux `fdatasync` 吞吐压测及大规模知识库语料 `EXPLAIN ANALYZE`；仍余下较大规模演进项：`P3`（其余 30+ worker 退避 / `LISTEN-NOTIFY`）、`P7/A3`（双 SSE / `BroadcastChannel` / `esbuild` / CSS 拆分 / `exposeModule` / `checkJs`）、`P8`（`bi/security-journal.js` 有界内存、`cjk-fonts` 异步化、流式 ZIP）、`P10`（`OID_NUMERIC`）、`F10`（待产品确认）、`A2`（仓库外直接 SQL 3515 处治理）、`A4`（多节点角色拆分与 78 个单例）及 `A5`（`Dockerfile` 精简）。

## [v0.10.26] - 2026-12-27

### P1–P2 性能治理、冷启动加速、存储 GC 接线与业务一致性修复

#### 性能、并发与数据库治理（P2 / P3 / P5 / P6 / P7 / P9 / P11–P14）

- **P2 缓存优先、索引恢复与消除 N+1 事务**（[app-availability.js](server/services/app-availability.js)、[personal-workbench.js](server/services/personal-workbench.js)、[artifact-source-access.js](server/services/artifact-source-access.js)、[agent-artifacts.js](server/services/agent-artifacts.js)）：`getAppAvailability()` 默认优先读取 `app-settings.js` 内存缓存；工作台工作流过滤改用 `WHERE id = ANY(?::bigint[])` 恢复主键索引；`assertArtifactSources` 支持透传共享 `db` 执行器，`listAgentArtifacts` 在单个共享事务内批量复核 `finance_analysis_id` 产物权限（无此类产物时零额外查询）。
- **P3 消除启动风暴、空转退避与多实例维护咨询锁**（[maintenance.js](server/services/maintenance.js)、[runtime-budget.js](server/services/data-analysis/runtime-budget.js)、[security-journal.js](server/services/data-analysis/bi/security-journal.js)、[raw_sql_review.json](scripts/raw_sql_review.json)）：移除 `dailyJobs` 的 `{ immediate: true }`；分析预算队列抢占轮询改为指数退避（`100ms → 200ms → 400ms → 800ms → 1000ms`）；BI 安全日志禁用时巡检退避 `60000ms`；新增并导出 `withPgAdvisoryJobLock`，以会话级 `pg_try_advisory_lock` / `pg_advisory_unlock` 保护每日重型维护与限流清理。
- **P5 AI 槽位前移校验与交互/后台优先队列**（[index.js](server/routes/chat/index.js)、[concurrency.js](server/services/concurrency.js)、[model-runtime.js](server/services/model-runtime.js)）：聊天路由将 `ensureModelQuota()` 前移至 `acquireModelCapacity()` 之前并在失败/中止时释放额度；`ConcurrencySemaphore` 拆出独立 `backgroundQueue`（`drainQueue()` 优先放行 `interactive` 请求，`rejectQueuedRequests()` 与 `getStatus()` 统一覆盖双队列），由 `acquireModelCapacity` 透传 `queueClass`。
- **P6 RAG 二次 `ILIKE` 回退阈值收敛**（[index.js](server/services/rag-index/index.js)）：`selectLexicalCandidates` 新增可选 `options.fallbackLimit` 参数，仅在 `degraded || !tsQuery || chunks.length < fallbackThreshold` 时才触发 8 路 `ILIKE + similarity()` 补充扫描（两处调用点传入 `Math.max(topK * 4, 20)`）。
- **P7 静态资源强缓存、后台轮询抑制与观察器合批**（[app.js](server/app.js)、[local-helper.js](client/chat/local-helper.js)、[agent-run-realtime.js](client/chat/agent-run-realtime.js)、[pivot-core.js](client/chat/pivot-core.js)、[chat-ux-advanced.js](client/chat/chat-ux-advanced.js)、[chat-ux-interactions.js](client/chat/chat-ux-interactions.js)、[chat-ux-layout.js](client/chat/chat-ux-layout.js)、[presentation-viewer.js](client/chat/presentation-viewer.js)）：为 `/chat/` 和 `/common/styles/` 下版本参数匹配当前 `appVersion` 的静态资源返回 `Cache-Control: public, max-age=31536000, immutable`；隐藏页签暂停助手续租轮询；SSE 健康时 Agent 面板兜底轮询从 `5s` 放宽至 `15s`；新增 `Pivot.observeMessageContainer` 合并 `#message-container` 上 3 个观察器并经 `rafThrottle` 按帧合批；`presentation-viewer.js` 全局 `document.documentElement` 观察器改为按需挂载与退订断开。
- **P8 确认**：[shared.js](server/services/data-analysis/shared.js) 已在先前加固中设置 DuckDB `max_temp_directory_size='2GB'`。
- **P9 PG 连接池保活与事务空闲超时**（[pg-connection.js](server/db/pg-connection.js)）：启用 `keepAlive: true`、`keepAliveInitialDelayMillis: 10000` 及随 `PG_STATEMENT_TIMEOUT_MS` 联动的 `idle_in_transaction_session_timeout`。
- **P11 冷启动迁移与默认设置批初始化**（[runner.js](server/db/migrations/runner.js)、[migrate.js](server/db/migrate.js)、[app-settings.js](server/services/app-settings.js)、[index.js](server/db/index.js)）：新增 `loadPgMigrationIds` 一次性加载 `schema_migrations` 集合并移除无引用死导出 `hasPgMigration`；新增 `ensureAppSettingsBatchAsync` 以单条多行 `INSERT ... ON CONFLICT (key) DO NOTHING` 批量初始化默认设置并单次刷新缓存。
- **P12 限流表 `fillfactor=70` 与 15 分钟清理**（[rate-limit-fillfactor.js](server/db/migrations/rate-limit-fillfactor.js)、[index.js](server/db/migrations/index.js)、[maintenance.js](server/services/maintenance.js)）：新增迁移 `202612270002_rate_limit_fillfactor` 提升 `rate_limit_counters` 的 HOT 更新命中率；将 `cleanupRateLimitCounters` 从每日任务拆出为带咨询锁的 15 分钟周期任务（保留 1 小时）。
- **P13 会话分叉与标签批处理去循环化**（[sessions.js](server/routes/sessions.js)）：新增 `batchUpdateSessionTags` 以单条 `UNNEST` 更新合并三处标签批操作循环；`POST /sessions/:id/fork` 改为每批 100 条多行插入消息（全仓直接 SQL 总计数降至 `3515`）。经核查索引与中文分词语义，`messages` 搜索暂保留 `ILIKE`。
- **P14 API Key 写节流与封面图 Blob URL 回收**（[auth.js](server/auth.js)、[apps-workbench-presentations-library.js](client/chat/apps-workbench-presentations-library.js)）：`api_keys.last_used_at` 改为至少间隔 60 秒才执行 `UPDATE`；`state.coverUrls.set` 覆盖前调用 `URL.revokeObjectURL(prevUrl)`。

#### 功能一致性、存储 GC 与规范修复（F5–F8 / F11–F13）

- **F5 法规向量恢复并发安全与死信收敛**（[mutations.js](server/services/regulations/mutations.js)、[raw_sql_review.json](scripts/raw_sql_review.json)）：`recoverRegulationArticleEmbeddings` 将超限且心跳超时的卡死 `indexing` 行降级为 `lexical_ready`，在事务内使用 `FOR UPDATE OF v SKIP LOCKED` 原子认领陈旧 `indexing` / 到期 `retry_wait` 行并刷新 `updated_at`。
- **F6 并行 DAG 兄弟节点中止回滚**（[agent-dag-runtime.js](server/services/agent-dag-runtime.js)）：并行节点捕获 `batchController.signal.aborted`、`AbortError` 或 `ERR_CANCELED` 时重置回 `pending`，不再误固化为 `continued_error`。
- **F7 共享工作流脱敏与对话审批边界竞态**（[agent-workflows.js](server/services/agent-workflows.js)、[chat-tool-approval.js](server/services/chat-tool-approval.js)）：`sanitizeSharedDagSpec` 保留 `max_tokens`/`maxTokens`/`input_tokens`/`token_limit` 等非密钥键并将占位符中文化为 `'[需要配置受控凭据]'`；审批通过且未过期时发放至少 30 秒的执行授权窗口，消除 120 秒边界竞态。
- **F8 工作台计数口径、停用应用过滤与存储 GC 接线**（[personal-workbench.js](server/services/personal-workbench.js)、[agent-blob-store.js](server/services/agent-blob-store.js)、[storage-gc.js](server/services/storage-gc.js)、[maintenance.js](server/services/maintenance.js)）：旧版工作台产物计数排除软删记录；首页工作台按应用可用性过滤已停用应用的产物卡片；新增 `cleanupExpiredAgentBlobs`（安全跳过符号链接与 80 字符截断目录）并与 `pruneExpiredSourceStageFiles` 一并接入 `dailyJobs`；`cleanupPurgedKnowledgeDocs` 补充删除 `knowledge_doc_tags`（经核查当前 PG 快照无 `knowledge_doc_ocr_pages` 表）；`listReferencedUploadPaths` 保护保留期内 `failed` 法规导入源文件。
- **F11 发送前上下文压缩自排队修复**（[chat-context-compaction.js](server/services/chat-context-compaction.js)）：为非外部信号任务创建独立 `AbortController`；`compactBeforeSend` 等待超时且任务未被追踪时主动中止新建任务，避免单并发端点上主对话反向排队，且不污染 60 秒 `recentAutoFailures` 退避表。
- **F12 PPT 归档与彻底删除可选乐观锁**（[presentation-document-lifecycle.js](server/repositories/presentation-document-lifecycle.js)、[presentation-service.js](server/services/presentations/presentation-service.js)、[presentations.js](server/routes/apps/presentations.js)）：`remove`/`purge` 支持可选 `expectedVersion` 校验（非法值 `400 PRESENTATION_VERSION_INVALID`，冲突 `409 PRESENTATION_VERSION_CONFLICT`），并将 `remove` 统一为 `async function` 确保异常语义一致。
- **F13 错误脱敏与提示中文化**（[official-writing.js](server/routes/apps/official-writing.js)、[agent-approval-requests.js](server/services/agent-approval-requests.js)、[approval-requests.test.js](tests/approval-requests.test.js)）：公文写作 AI 转发失败仅在服务端记录上游详情，向客户端返回按状态码映射的安全中文提示；工作流审批 9 处纯英文错误提示统一中文化。

#### 回归测试与验证结果

- 新增五批回归测试：[p1-p2-optimizations.test.js](tests/p1-p2-optimizations.test.js)、[p1-p2-batch2-optimizations.test.js](tests/p1-p2-batch2-optimizations.test.js)、[p1-p2-batch3-optimizations.test.js](tests/p1-p2-batch3-optimizations.test.js)、[p1-p2-batch4-optimizations.test.js](tests/p1-p2-batch4-optimizations.test.js)、[p1-p2-batch5-optimizations.test.js](tests/p1-p2-batch5-optimizations.test.js)。
- 静态门禁与治理检查：`npm run check`（25 项门禁全部通过，含 `check:pg-migrations` 277 条、`check:governance` 1931 个生产 JS、`check_no_new_raw_sql` `3515/2162 + 已审核增量 1574`、`check:dead-exports` `440/558`）、`npm run lint`（0 errors，4 条既有无关 warning）、`npm run typecheck`（0 errors）、`npm run check:test-locations`（exit 0）。
- PostgreSQL 定向回归测试（五批全部通过）：第 1 批 10 套 `74/74`、第 2 批 6 套 `30/30`、第 3 批既有 6 套 `168/168` + 专项 `5/5`、第 4 批既有 8 套全部通过 + 专项 `4/4`、第 5 批既有 3 套 `28/28` + 专项 `3/3`。
- **未检查范围与剩余演进项**：未运行全仓 950 个测试文件、Playwright 端到端套件与多实例生产压测；未改动 [chat-route-config.js](server/services/chat-route-config.js)（F10 既有契约断言待产品确认）及旧版 SQLite 夹具 [approval-requests.test.js](tests/approval-requests.test.js)；`critical-write-journal` 分段组提交 WAL（P1）、其余 30+ 后台 worker 空闲退避/`LISTEN-NOTIFY`（P3）、RAG `knowledge_scope_versions`（P6）、前端 `BroadcastChannel`/双 SSE 合并与 `esbuild` 打包及 CSS 拆包（P7/A3）、解除 `db/client.js` 反向依赖（A1）、仓库外直接 SQL 收口（A2）、多节点角色拆分与单例迁移（A4）及依赖/`Dockerfile` 瘦身（A5）留待后续架构演进。

## [v0.10.25] - 2026-12-27

### 全站安全纵深加固（高危 H1–H9 / 中危 M1–M7 / 低危 L1–L5）与 P0 稳定性及功能止血

#### 高危安全漏洞修复（H1–H9）

- **H1 数据库 MCP 连接测试 IDOR 防护**（[configuration-routes.js](server/routes/mcp/configuration-routes.js)）：复用已存数据库密码时强制校验管理权限（本人或全局超管），并在 `database_type`、`host`、`port`、`database_name`、`username` 任一变更时拒绝复用旧密码，防止普通只读用户窃取共享数据库明文凭据。
- **H2 出站 SSRF 重定向与 IP 字面量绕过修复**（[security.js](server/security.js)、[model-forwarder.js](server/services/model-forwarder.js)、[http.js](server/services/document-processing/ocr/adapters/http.js)、[safe-http-client.js](server/services/safe-http-client.js)）：统一无条件禁用自动重定向（`maxRedirects: 0`）；自定义 `http.Agent`/`https.Agent` 的 `createConnection` 在建连前对包括 IP 字面量在内的目标地址强制校验安全策略；补全 AWS IMDSv2 IPv6 `fd00:ec2::254`、NAT64、6to4 与 Teredo 过渡网段拦截。
- **H3 Database-MCP 只读 SQL 治理加固**（[sql-lexer.js](server/services/database-mcp/sql-lexer.js)、[sql-governance.js](server/services/database-mcp/sql-governance.js)、[index.js](server/services/database-mcp/index.js)、[agent-triggers.js](server/services/agent-triggers.js)、[agent-goals.js](server/services/agent-goals.js)、[raw_sql_review.json](scripts/raw_sql_review.json)）：引入 SQL 词法分析器拦截 MySQL 条件注释 `/*!` 与反斜杠转义绕过、块注释隐藏标识符及 CTE/`UNION`/别名脱敏逃逸；为数据库会话补齐只读事务兜底；`{{watermark}}` 改参数化绑定。
- **H4 工作流审批节点 IM 通知 IDOR 修复**（[agent-approval-requests.js](server/services/agent-approval-requests.js)、[agent-workflow-dependencies.js](server/services/agent-workflow-dependencies.js)）：校验 `imServerId` 归属/共享权限及 `active` 状态，并在工作流依赖校验阶段覆盖审批节点。
- **H5 `X-Forwarded-For` 伪造绕过修复**（[http.js](server/http.js)）：在受信任反向代理场景下改为从右向左解析并校验 `net.isIP()`，跳过末尾连续受信任代理 IP 取首个非受信任合法 IP，防止伪造头部绕过限流与单 IP 会话绑定。
- **H6 DuckDB 自定义 SQL 子查询包装逃逸与信息泄露防护**（[sql-validation.js](server/services/data-analysis/sql-validation.js)、[query-pivot.js](server/services/data-analysis/query-pivot.js)、[async-query-jobs.js](server/services/data-analysis/async-query-jobs.js)、[shared.js](server/services/data-analysis/shared.js)）：补齐词法括号平衡与尾部注释校验，封禁 `duckdb_settings`/`current_setting` 等系统元数据函数，采用流式拉取并在达到 `limit + 1` 行时立即中断。
- **H7 `.docx` 预览与 `.skill.zip` 解压 Zip Bomb 防护**（[agent-skill-packages.js](server/services/agent-skill-packages.js)、[doc-preview.js](server/services/doc-preview.js)）：改用流式解压实时统计实际字节数，超限立即销毁流中止解压；同步对 `doc-preview.js` 中的 `fontName` 执行 CSS 字符白名单过滤。
- **H8 个人模型 `monitor_url` 后台巡检提权修复**（[model-runtime.js](server/services/model-runtime.js)、[models.js](server/routes/models.js)）：查询与缓存保留 `user_id`，仅对全局模型启用后台共享 `monitor_url` 巡检，保存时执行异步 `assertSafeOutboundUrl`。
- **H9 公开 Artifact 分享链接去枚举化与限流**（[artifact-share-tokens.js](server/db/migrations/artifact-share-tokens.js)、[index.js](server/db/migrations/index.js)、[artifact-manager.js](server/services/agent-runtime/artifact-manager.js)、[artifacts.js](server/routes/api/artifacts.js)、[artifact-share-page.js](server/routes/artifact-share-page.js)、[artifact-share.js](client/artifact-share.js)）：新增高熵 `share_token` 列与唯一索引替代自增数字 ID，拒绝旧数字 ID 枚举访问，补充公开分享限流。

#### 中危安全缺陷与纵深防御加固（M1–M7、L1–L5）

- **M1 全局 MCP 刷新与诊断权限收口**（[configuration-routes.js](server/routes/mcp/configuration-routes.js)）：`POST /mcp/servers/:id/refresh` 与 `/diagnose` 在 `server.user_id === null` 时仅放行系统管理员（`isSuperAdmin`），阻止普通用户及普通管理员通过全局 IM 发信、读取跨用户日志或探测内部路径与健康检查地址。
- **M2 限流键缺陷修复与缺失限流补齐**（[app.js](server/app.js)、[models.js](server/routes/models.js)、[settings.js](server/routes/settings.js)、[presentation-native.js](server/routes/apps/presentation-native.js)、[presentation-remote.js](server/routes/apps/presentation-remote.js)）：`loginAccountLimiter` 改为 `account:${ip}:${username}` 复合键防止锁定已知管理员；`deviceChallengeLimiter` 绑定服务端 `userId:ip`（移除可控 `req.body.deviceId`）；为 `/models/:id/key`（同步升级离线程 `comparePasswordOffThread`）与 `/settings/password` 补齐 15 分钟 15 次限流；原生与普通 PPT 远控统一使用 `getClientIp(req)` 共享限流并补齐 `X-Content-Type-Options: nosniff`。
- **M3 内网拓扑地址脱敏与 Rerank 跨源凭据防护**（[settings.js](server/routes/settings.js)、[rag.js](server/routes/rag.js)、[rerank-client.js](server/services/rerank-client.js)）：`getPublicSettings` 对非系统管理员脱敏 `rag_embedding_api_url`、`rag_rerank_api_url`、`document_processing_ocr_*_url` 等内部服务地址；`POST /api/settings/ocr-test` 限制仅系统管理员调用并补齐限流；`POST /api/rag/settings/test-rerank` 补齐 `sameOrigin` 校验，禁止跨源复用已存 API Key。
- **M4 WebSocket 隐身守卫与连接隔离**（[stealth-guard.js](server/middleware/stealth-guard.js)、[http.js](server/http.js)、[streaming.js](server/services/speech-recognition/streaming.js)、[realtime.js](server/services/mindmaps/realtime.js)）：在语音与思维导图 WS `upgrade` 入口前置隐身模式守卫（未授权直接销毁 Socket）；语音 WS 新增严格 `Origin` 校验；将未鉴权连接与已鉴权连接分池隔离并限制单 IP / 全局上限与 3 秒鉴权超时。
- **M5 API Key 删除垂直越权修复**（[auth.js](server/routes/auth.js)）：`DELETE /api/auth/keys/:id` 将 `req.user.role === 'admin'` 收紧为 `isSuperAdmin(req.user)`，防止普通管理员越权删除系统管理员或其他用户的密钥，并补全归属用户 ID 审计。
- **M6 前端净化、沙箱隔离与 CSP 加固**（[safe-html.js](client/chat/safe-html.js)、[sandbox-preview-assets.js](server/services/sandbox-preview-assets.js)、[artifact-renderer.js](client/chat/artifact-renderer.js)、[render-code-preview.js](client/chat/render-code-preview.js)、[mermaid-runtime.js](client/chat/mermaid-runtime.js)、[sessions.js](server/routes/sessions.js)、[app.js](server/app.js)）：`safe-html.js` 改用 `DOMPurify.sanitize(..., { RETURN_DOM_FRAGMENT: true })` 消除预解析风险，缺失 DOMPurify 时严格 fail-closed，`setSrcdoc` 强制安全 `sandbox`；`/common/sandbox-runner.html` CSP 补齐 `frame-ancestors 'self'` 与 `sandbox allow-scripts allow-forms allow-modals`；沙箱 `postMessage` 统一校验 `event.origin === 'null'`，无完整离线运行时场景下的 HTML 产物注入 `connect-src 'none'` 严格无外联 CSP；打印页缺失 DOMPurify 时回退纯文本；主站 CSP 将 `blob:` 从 `script-src`/`script-src-elem` 收敛至 `worker-src`。
- **M7 Electron 桌面端安全存储与 IPC 主帧守卫**（[secret-store.js](desktop/secret-store.js)、[ipc-sender-guard.js](desktop/ipc-sender-guard.js)、[main.js](desktop/main.js)、[server-config-controller.js](desktop/server-config-controller.js)）：桌面端本地密钥改用 Electron `safeStorage.encryptString` 加密落盘至 `desktop-secrets.bin` 并自动迁移销毁历史明文 `desktop-secrets.json`；特权 IPC 严格校验 `senderFrame === sender.mainFrame` 及受信任窗口归属。
- **L1–L5 低危纵深防御**（[auth.js](server/auth.js)、[triggers.js](server/routes/triggers.js)、[agent-goals.js](server/services/agent-goals.js)、[security.js](server/security.js)、[gpu-monitor.js](server/services/gpu-monitor.js)、[model-runtime.js](server/services/model-runtime.js)）：JWT 签发与验签锁定 `HS256`、`refreshTokens` 过滤软删用户、`rotateRefreshToken` 保留 `device_id`/`login_ip`、CSRF 改用 `crypto.timingSafeEqual`；入站触发统一使用 `getClientIp(req)`，目标 Webhook 前置 `sourceAllowlist` 并归一化 IP、兼容秒级/毫秒级时间戳、强制签名时间戳与有界防重放缓存；`hasSecretEncryptionKey()` 移除 `JWT_SECRET` 回退；`gpu-monitor.js` 使用 `execFile('nvidia-smi', ...)` 替代 Shell `exec`；`normalizeEndpointKey` 对个人模型增加 `user:${userId}:` 熔断作用域隔离；`decryptSecret` 命中历史默认 `'pivot.secret'` AAD 回退时记录告警日志。

#### P0 稳定性与功能止血包（P4 / P1 止血 / F1–F4 / A6 & F9）

- **P4 聊天热路径 ReDoS 修复**（[chat-offline-diagram.js](server/services/chat-offline-diagram.js)、[chat-mcp-intent.js](server/services/chat-mcp-intent.js)）：使用线性时间前缀剥离替换嵌套贪婪量词正则并限制前缀解析长度，150 KB 空白输入耗时降至 ~4 ms。
- **P1 关键写队列毒丸隔离与用户级用量快照**（[critical-write-journal.js](server/services/critical-write-journal.js)、[db-write-queue.js](server/services/db-write-queue.js)、[models.js](server/services/models.js)）：新增 `quarantine` 加密死信区，关键队列连续 3 次不可恢复数据库错误时隔离单条毒丸记录并告警，避免拖垮全站配额服务；`readModelUsageSnapshot` 支持按 `userId` 维度独立版本号与在途追踪，避免其他用户并发写用量引发 `503 MODEL_USAGE_SNAPSHOT_BUSY`。
- **F1 崩溃恢复非幂等任务审批死锁修复**（[approvals.js](server/services/agent-runtime/approvals.js)、[index.js](server/services/agent-runtime/index.js)）：抽离 `buildRecoveredPendingApproval`，从检查点还原真实工具入参并补齐 `key`、`input`、`inputHash`（v2）、`hashVersion: 2`、`requestedAt` 与 24 小时 `expiresAt`，恢复后支持正常批准续跑与拒绝取消。
- **F2 公文写作图片与扫描 PDF OCR 断裂修复**（[apps-workbench-materials.js](client/chat/apps-workbench-materials.js)、[jobs.js](server/services/document-processing/jobs.js)）：公文材料上传切换为 `jobType='ocr'`；后端 `JOB_TYPES.AUTO` 默认对图片执行 `processImageOcr`、对无文本扫描 PDF 自动执行 `recognizePages`。
- **F3 思维导图历史版本恢复协作一致修复**（[mindmaps.js](server/repositories/mindmaps.js)、[realtime.js](server/services/mindmaps/realtime.js)）：协作开启期间发生非 CRDT 全量覆写（如恢复历史版本、数据源刷新）时重建干净 Yjs 状态并原子轮换 `epoch`，阻止旧增量覆盖或 409 崩溃；已认证客户端连续发 `sync` 帧时合并刷新，不再误踢连接。
- **F4 流式落库窗口断连不丢完整回复**（[index.js](server/routes/chat/index.js)）：进入最终完整回复落库阶段（`finalizingFinalReply = true`）后，普通客户端断连不再中止 `saveClaimedReply` 事务；显式停止与会话删除仍立即取消。
- **A6 & F9 残留文案清理、空转心跳停用与产物边界收口**（[models.html](client/chat/partials/settings/models.html)、[bootstrap.js](server/bootstrap.js)、[app.js](server/app.js)、[artifact-manager.js](server/services/agent-runtime/artifact-manager.js)）：移除 `models.html` 中已下线的 `PPT Master` 提示；停用启动即空跑 30 秒心跳的 `startLegacyStreamingRunner`；`/api/evaluation`、`/api/streaming`、`/api/planning` 仅保留统一实验守卫（401/503）不再加载失效路由；`ArtifactManager` 统一拦截经通用 `/api/artifacts` 接口修改、恢复、软删或公开分享 `mindmap`、`presentation*`、`ppt_master`、`official_writing` 产物（保持数据源禁公开分享错误优先级）。

#### 回归测试与验证结果

- 新增专项回归测试：[security-high-risk-remediation.test.js](tests/security-high-risk-remediation.test.js)、[security-medium-low-remediation.test.js](tests/security-medium-low-remediation.test.js)、[p0-bleedstop-remediation.test.js](tests/p0-bleedstop-remediation.test.js)，同步更新 [artifact-access-boundaries.test.js](tests/artifact-access-boundaries.test.js)、[generic-artifact-version-http.test.js](tests/generic-artifact-version-http.test.js)、[model-services-url-masking.test.js](tests/model-services-url-masking.test.js)、[presentation-analysis-report.test.js](tests/presentation-analysis-report.test.js)、[rendering-streams.js](tests/security-chat/rendering-streams.js)、[security-gpu-monitor.test.js](tests/security-gpu-monitor.test.js)、[speech-streaming.test.js](tests/speech-streaming.test.js)、[triggers-route.test.js](tests/triggers-route.test.js)。
- `npm run check`（全部 25 项门禁）、`npm run lint`（0 errors；改动及新增文件 0 warnings）、`npm run typecheck`（0 errors）、`npm run check:test-locations`：全部通过。
- PostgreSQL 隔离环境回归验证：高危安全 17 套（`161/161`）、中低危安全 18 套（`467/467`）、P0 止血与关联 15 套（`138/138`）最终均通过。
- **未检查范围与剩余限制**：未运行全仓 950 个测试文件与 Playwright 端到端浏览器套件；未在真实 Electron 打包进程或外部 OCR HTTP 服务上做端到端实测；`PIVOT_STEALTH_ALLOW_LEGACY` 默认仍保留 v1 兼容（待旧桌面端淘汰后关闭）；`agent-goals.js` Webhook 防重放缓存为单机有界内存；`critical-write-journal` 分段组提交 WAL、P2/P3/P5–P8、F5–F8 及 A1–A5 架构演进留待后续 P1/P2 阶段推进。

## [v0.10.24] - 2026-12-26

### 待办中心筛选胶囊精简与旧版浏览器 `color-mix()` 样式兼容修复

#### 待办中心轻量优化

- **按需隐藏空的「进化提案」筛选胶囊**（[agent-harness.js](client/chat/agent-harness.js)、[automation-page-contract.test.js](tests/automation-page-contract.test.js)）：当当前账号待办中 `evolutionItems.length === 0` 时，自动隐藏「进化提案 (0)」筛选胶囊并在原选中 `evolution` 时回退至 `all`；存在提案时正常显示 `进化提案 (N)` 并补齐 `btn-secondary` 全局按钮类，同步补充契约测试断言。

#### 旧版浏览器样式与颜色兼容修复

- **优化 `build_chat_css.js` 的 `color-mix()` 兼容回退策略**（[build_chat_css.js](scripts/build_chat_css.js)、`client/chat/chat.*.css`）：
  - 为核心主题语义色变量（`--primary`、`--primary-hover`、`--success`、`--warning`、`--danger`、`--chart-blue`）建立 RGB 映射，在与 `transparent`、`var(--surface)` 或 `var(--border)` 混合时生成对应的半透明 `rgba(...)` 回退色值，解决不支持 `color-mix()` 的旧内核浏览器（如 Chromium < 111）中个人工作台横幅渐变变白变灰、数据概览「全平台」徽标及涨跌胶囊丢失浅色底的问题；
  - 动态变量（如 `--series`）与 `var(--border)` 混色时回退为柔和 `var(--border)`，避免 `.ops-stat.is-active` 出现过重实心深色边框；
  - 重新编译全部 6 个合并样式包（`chat.shell.css`、`chat.workspace.apps.css`、`chat.workspace.agent.css`、`chat.workspace.knowledge.css`、`chat.workspace.mcp.css`、`chat.workspace.settings.css`）。
- **数据概览面积图兼容写法**（[usage-overview.css](client/chat/styles/stats-monitor/usage-overview.css)）：`.ops-spark-area` 由 `fill: color-mix(in srgb, var(--series) 14%, transparent)` 调整为 `fill: var(--series); fill-opacity: 0.14;`，消除旧内核下趋势迷你面积图变成实心色块的问题。

#### 验证结果

- `npm run build:chat-css`、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）、`npm run check:safe-html`、`node scripts/check_development_standards.js --changed`、`npx eslint`（`agent-harness.js`、`build_chat_css.js`、`automation-page-contract.test.js`）：全部通过。
- `node --test tests/chat-css-build.test.js`（`7/7`，含模拟禁用 `color-mix()` 的计算样式回归）、`node scripts/run_node_tests.js tests/automation-page-contract.test.js`（`33/33`）：全部通过。
- 未部署至生产环境及旧内核浏览器实机截图复核；未运行全仓 `npm test` 与 Playwright 端到端测试。

## [v0.10.23] - 2026-12-26

### 使用帮助深度优化与 `/manual` 帮助页阅读器升级

#### 使用帮助文档重构与精简

- **面向普通用户全面重写与结构整理**（[使用帮助.md](使用帮助.md)）：
  - 顶部新增「你想做什么 → 建议阅读」场景速查表，将提问示例、功能入口、工具追问、自动化选型与任务状态处理等高频内容整理为表格，并将重要提醒与安全提示统一改为引用提示块（`>`），提升可读性与扫读效率。
  - 移除已下线的 `@workspace` 只读代码检查说明，清理正文中的历史版本号（如 `v0.9.25`）、内部标识/原因码（如 `render_diagram`、`CHAT_SAVE_FAILED`）及面向运维文档的相对死链（`docs/deployment/日志审计与运维.md`）；文件大小单位统一调整为 `MB`。
  - 将原 7.3–7.5 节大段管理员功能说明收拢为「7.3 管理员常用功能速查（普通用户可跳过）」，降低普通用户阅读干扰。
  - 保持左侧导航顺序（`搜索 → 应用 → 自动化 → 知识库 → 工具库 → 设置`）、自动化四主标签与右上角入口、「记忆与隐私」精简说明及 10 套 PPT 内置模板等现行界面表述一致。

#### `/manual` 帮助页阅读器增强

- **新增目录导航、锚点跳转、实时搜索与提示卡片渲染**（[manual-page.js](server/manual-page.js)）：
  - 为 `h2`/`h3` 标题自动生成唯一 `id` 锚点，修复页内链接跳转；
  - 新增左侧固定目录栏（桌面端常驻，窄屏折叠为「目录与搜索」），支持滚动高亮当前章节与「回到顶部」按钮；
  - 新增无外部依赖的实时关键词搜索框，支持即时过滤目录并回车定位首个匹配小节；
  - 新增 `>` 引用块（`.manual-callout`）提示卡片渲染与样式，全部内联样式与脚本均遵守 CSP `nonce`，同时适配独立页 `/manual` 与弹窗内嵌页 `/manual?embed=1`。
- **升级提示**：升级部署后需重启 Node.js 后端服务以加载新版 `server/manual-page.js`，否则运行中的旧进程不会渲染 `>` 提示卡片与新版目录搜索栏。

#### 文档与版本同步

- **同步设计规范与项目版本号**（[DESIGN.md](docs/design/DESIGN.md)、[package.json](package.json)、[package-lock.json](package-lock.json)、[README.md](README.md)）：通过 `npm run version:sync` 将项目版本同步至 `v0.10.23`（`README.md` 仅更新版本号徽标）。

#### 验证结果

- `node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）、`node scripts/check_text_integrity.js`、`node scripts/check_development_standards.js --changed`、`npx eslint server/manual-page.js`（0 错误）、`node scripts/run_node_tests.js tests/manual-navigation-contract.test.js`（`2/2`）：全部通过。
- 本地实测 `renderManualHtml` 输出确认 `> **小提示**：...` 已正确渲染为 `<blockquote class="manual-callout">`。
- 未在重启后的真实浏览器中对 `/manual` 与 `/manual?embed=1` 进行人工截图验收，未运行全仓 `npm test` 与 Playwright 端到端测试。

## [v0.10.22] - 2026-12-26

### 自动化四主标签导航与公共页头「新建自主任务」上移、个人工作台横幅精简与智枢流转动效

#### 自动化导航与入口优化

- **主标签栏扩展为四项，新增「待办中心」**（[agent-dag.html](client/chat/partials/workspaces/agent-dag.html)、[agent.html](client/chat/partials/workspaces/agent.html)、[agents.js](client/chat/agents.js)）：将 `.automation-primary-tabs` 调整为「工作流 / 计划任务 / 运行记录 / 待办中心」，解决待办中心此前仅能从个人工作台首页进入的问题；进入「待办中心」时保持四主标签栏与页头右上角「技能管理」可见，并动态将「技能管理」返回目标设为 `inbox`（在 `closeAgentWorkbench` 补齐 `target === 'inbox'` 回跳），同时继续隐藏重复的 `#agent-refresh-btn`。`goals / channels / quality / governance` 子视图仍保持隐藏主标签栏。
- **「新建自主任务」上移至自动化公共页头右侧（「技能管理」左侧）**（[agent-dag.html](client/chat/partials/workspaces/agent-dag.html)、[agent.html](client/chat/partials/workspaces/agent.html)、[agent-workflows.js](client/chat/agent-workflows.js)、[automation-navigation.js](client/chat/automation-navigation.js)、[main.js](client/chat/app/main.js)、[agents.js](client/chat/agents.js)）：从「运行记录 → 任务活动」列表头移除主色按钮，在公共页头右侧统一放置次级按钮 `.btn-secondary`（保留 `#task-create-open-btn` 及无障碍属性），在四个主标签页均可见并在进入工作流编辑器或高级治理页时隐藏；在「工作流 / 计划任务 / 待办中心」点击时自动切至任务视图并打开新建弹窗（避免在隐藏的 `#agent-tasks-view` 内弹窗不可见）。

#### 个人工作台横幅精简与 Pivot 智枢流转动效

- **移除横幅 4 张重复指标卡，仅保留问候语与动态摘要行**（[personal.html](client/chat/partials/workspaces/personal.html)、[personal-workbench-header.js](client/chat/personal-workbench-header.js)、[personal.css](client/chat/styles/workspaces/personal.css)、[chat.shell.css](client/chat/chat.shell.css)）：去除 `.personal-hero-kpis` 及其 `待处理 / 近期运行 / 已发布工作流 / 可继续工作` 双入口卡片（避免与下方各业务区域及顶部全局搜索重复），清理无用 `setKpi` 逻辑与死样式并重新编译合并样式 `client/chat/chat.shell.css`；保留现有隐藏 `#personal-quick-task-form` 以兼容既有单测契约。
- **新增符合 Pivot 品牌与六大能力的宽屏 SVG 智枢流转动效**（[personal.html](client/chat/partials/workspaces/personal.html)、[personal.css](client/chat/styles/workspaces/personal.css)、[chat.shell.css](client/chat/chat.shell.css)）：替换原有边缘裁剪圆环，参照 `client/common/logo.png` 与登录页六大能力（智能对话、知识检索、数据分析、流程自动化、专业应用、安全审计），在横幅右侧铺设贯穿宽屏（`min(74%, 1120px)`）的纯主题变量 SVG 装饰层（`aria-hidden="true"`、不可点击），中央为微缩 `P` 型智枢弧环与呼吸球体，配以慢速光脉冲、轻柔呼吸、辅助节点微浮及斜向玻璃扫光；支持深浅色自适应、窄屏（`≤ 760px`）自动隐藏以及 `@media (prefers-reduced-motion: reduce)` 全停保护。

#### 文档与测试同步

- **更新设计规范与使用帮助**（[DESIGN.md](docs/design/DESIGN.md)、[使用帮助.md](使用帮助.md)）：同步自动化四主标签、「新建自主任务」公共页头入口与「技能管理」返回路径说明。
- **同步单元、契约与端到端测试**（[personal-workbench.test.js](tests/personal-workbench.test.js)、[automation-page-contract.test.js](tests/automation-page-contract.test.js)、[personal-workbench.spec.js](tests/e2e/personal-workbench.spec.js)、[smoke.spec.js](tests/e2e/smoke.spec.js)）：覆盖横幅精简与动效无障碍保护、公共页头「新建自主任务」位置与跨视图显隐/跳转、四主标签导航以及「待办中心 ↔ 技能管理」返回断言。

#### 验证结果

- `npm run build:chat-css`、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）、`npm run check:safe-html`、`node scripts/check_development_standards.js --changed`、`node scripts/check_governance_metrics.js`（1926 个生产 JS，6 个存量大文件未增长，E2E 247 项）：全部通过。
- `npx eslint`（改动 JS 与测试文件）：0 错误。
- `node scripts/run_node_tests.js tests/automation-page-contract.test.js tests/personal-workbench.test.js tests/security-agent.test.js`（`110/110`）及横幅动效调整后复测 `tests/personal-workbench.test.js`（`16/16`）：全部通过。
- 未运行 Playwright 端到端测试（`personal-workbench.spec.js`、`smoke.spec.js`）、全仓 `npm test` 及真实浏览器亮/暗/窄屏实测截图验收。

## [v0.10.21] - 2026-12-26

### 「记忆与隐私」页面精简、对话知识库目录与检索回退增强及测试同步

#### 个人偏好与记忆「记忆与隐私」界面优化

- **移除重复的「我的记忆」区块**（[agent.html](client/chat/partials/workspaces/agent.html)、[agent-harness.css](client/chat/styles/workspaces/agent/agent-harness.css)、[chat.workspace.agent.css](client/chat/chat.workspace.agent.css)）：长期记忆管理已统一收口至「长期记忆」页面，移除「记忆与隐私」页签下的 `section.agent-memory-console-card` 及不再使用的 `.agent-memory-console-*` 样式，并重新编译 `client/chat/chat.workspace.agent.css`。
- **取消「高级记忆设置」默认折叠并优化保存按钮位置**（[agent.html](client/chat/partials/workspaces/agent/agent.html)、[agent-harness.css](client/chat/styles/workspaces/agent/agent-harness.css)）：移除 `<details>` 折叠外壳，直接展开三组治理策略卡片；将 `保存治理策略`（`#agent-memory-policy-save`）移至底部操作栏 `.agent-harness-form-actions.agent-assistant-memory-actions`，改用 `btn-primary` 并留出 `padding-top: 8px` 间距，与「个人档案」页签的 `保存档案` 按钮保持一致，同时移除重复覆盖按钮尺寸的旧 CSS 规则。
- **停止无效的记忆列表拉取请求**（[agent-harness.js](client/chat/agent-harness.js)、[agent-learning.js](client/chat/agent-learning.js)、[agent-harness-management-contracts.test.js](tests/agent-harness-management-contracts.test.js)）：切换至 `memory` 页签、点击策略刷新按钮及 `agent.learning.load()` 时不再触发已无展示容器的 `loadMemories()` 请求，并同步更新契约测试断言。

#### 对话知识库目录、语义路由回退与引用核验增强

- **扩展知识库目录与概览问法识别**（[chat-knowledge-catalog.js](server/services/chat-knowledge-catalog.js)、[chat-context-assembler.js](server/services/chat-context-assembler.js)、[knowledge.js](server/repositories/knowledge.js)）：
  - 扩展 `isKnowledgeCatalogQuestion` 与 `isKnowledgeOverviewQuestion`，覆盖“查询目前的知识库有几项 / 有哪些知识库 / 有哪几个文档”及“主要是什么内容 / 介绍一下”等常见中文问法，并支持 `@专题` 解析后的短问法（`scoped: true`）；保留对本机文件、具体业务条款与产品功能问答的排除。
  - 新增 `isKnowledgeCollectionCatalogQuestion`，未限定单个专题且询问专题数量/列表时，由 `buildKnowledgeCatalogAnswer`（`includeCollections: true`）返回当前权限范围内的专题清单（含文档总数与可检索数）及文档列表。
  - 在 `chat-context-assembler.js` 中对已解析专题补充带范围短问法识别，并为无范围但显式指向知识库的概览提问启用 `buildKnowledgeOverviewContext` 与一致的覆盖范围提示。
  - `listCollections` 补充 `enabled_ready_count`（排除已停用文档），`listChatKnowledgeCatalog` 排除 `draft` 文档，`listChatKnowledgeOverviewChunks` 对齐排除 `index_stage_of` 及 `archived`/`expired` 文档。
- **完善显式知识库指代、路由兜底与语义核验来源**（[chat-knowledge-request.js](server/services/chat-knowledge-request.js)、[semantic-router.js](server/services/semantic-router.js)、[knowledge-grounding.js](server/services/knowledge-grounding.js)）：
  - 扩展 `LIBRARY` 修饰词（目前/当前/现有等）与 `专题库`，`knowledgeSearchText` 清理前缀后的“关于/有关”；收敛 `REFERENCE`，避免无历史 `@` 时“当前知识库”被误判为未解析专题指代（保留“当前专题/这个专题”等指代语义）。
  - 仅在 `queryVector` 与目录条目向量均有效时使用向量阈值 `config.ragThreshold`；目录低置信度或未命中专题时回退至当前权限内全范围检索（`catalog_low_confidence_fallback` / `catalog_unmatched_fallback`），并固定 `knowledge_base` 依据请求的检索决策，避免未检索即误报“知识库当前不可用或未选择可用的检索范围”。
  - 语义核验消息补传 `source` 标题字段，与确定性引用核验口径保持一致。
- **补充对应回归测试**（[chat-adaptive-routing.test.js](tests/chat-adaptive-routing.test.js)、[chat-knowledge-catalog.test.js](tests/chat-knowledge-catalog.test.js)、[chat-knowledge-retrieval-http.test.js](tests/chat-knowledge-retrieval-http.test.js)、[knowledge-ai-grounding.test.js](tests/knowledge-ai-grounding.test.js)）：覆盖专题数量/文档清单/概览短问法、无历史“当前知识库”解析、目录未命中回退全范围检索、`source` 标题透传及 HTTP 对话接口端到端复现。

#### 桌面端测试同步

- **同步移除 `external-editors` 后的标题栏菜单断言**（[desktop-menu-updates.test.js](tests/desktop-menu-updates.test.js)）：对齐 `v0.10.20` 已下线 `文件 → 外部编辑器…` 菜单项的行为，断言 `window:external-editors` 不再显示且 `window:interactive-menu` 可正常触发。

#### 验证结果

- 知识库与对话路由回归测试 10 个文件（含真实 PostgreSQL 与 HTTP 聊天接口复现截图三类提问及自动路由回退）：`107/107` 通过，0 失败。
- `npm run check`（全部 25 项门禁）、`npm run lint`（0 errors，4 条存量无关 warnings）、`npm run typecheck`（0 错误）：全部通过。

## [v0.10.20] - 2026-12-26

### 桌面端菜单与弹窗精简、设备挑战旧用途兼容提示及 CI 门禁收敛

#### 桌面端界面精简

- **移除「服务器连接配置」弹窗右上角重复关闭按钮**（[server-config.html](desktop/server-config.html)）：移除 `#btn-close` 按钮、事件监听及 `.close-btn` 样式，保留底部「取消」按钮与 `Esc` 关闭操作。
- **移除失效的「文件 → 外部编辑器…」菜单项**（[desktop-menu.js](client/chat/desktop-menu.js)、[main.js](desktop/main.js)、[local-interactive.spec.js](tests/e2e/local-interactive.spec.js)）：代码开发下线后原生菜单已不再注册 `external-editors` 子菜单，移除该死菜单及 `case 'external-editors':` 分支，保留「浏览器会话与本机文件…」用于桌面端浏览器本机助手会话管理与下载文件定位。

#### 服务端设备挑战兼容提示

- **旧版受控交付挑战用途返回 `410 Gone` 并记录排查日志**（[agent-local-devices.js](server/services/agent-local-devices.js)、[agent-delivery.js](server/routes/agent-delivery.js)、[agent-skill-governance.test.js](tests/agent-skill-governance.test.js)）：对已下线的 `claim`、`grant`、`download`、`ack` 四个挑战用途通过 `logger.warn` 记录 `userId`、`deviceId`、`purpose`、`userAgent`，返回 HTTP `410`（`AGENT_DEVICE_NONCE_PURPOSE_RETIRED`）并提示升级客户端。

#### CI 门禁与单元测试收敛

- **架构治理大文件指标收敛**（[apps-workbench-presentations-presenter.js](client/chat/apps-workbench-presentations-presenter.js)、[apps-workbench-presentations-templates.js](client/chat/apps-workbench-presentations-templates.js)、[apps-workbench-presentations.js](client/chat/apps-workbench-presentations.js)、[knowledge-content.js](server/services/knowledge-content.js)、[rag-documents.js](client/chat/rag-documents.js)、[governance_baseline.json](scripts/governance_baseline.json)）：将新增/超限文件全部降至阈值与基线以下，并同步收紧 `client/chat/rag-documents.js` 行数基线至 `1359`。
- **修复异步调用静态检查误报**（[grid.js](server/services/presentations/smart-layouts/grid.js)）：将 `mixHex` 内局部同步颜色解析函数 `parse` 重命名为 `parseHexRgb`，避免与同名异步函数冲突。
- **修复 4 项 CI 单元测试**（[agent-skill-governance.test.js](tests/agent-skill-governance.test.js)、[local-output.js](desktop/local-output.js)、[model-services-url-masking.test.js](tests/model-services-url-masking.test.js)、[local-device-mcp.js](server/services/local-device-mcp.js)）：移除已下线 `buildIdempotencyKey` 残留测试；`validateOutputDirectory` 先校验根目录/主目录/系统目录再检查可写性；对齐 `PUT /settings/embedding` 脱敏断言；补齐 `workspace.` 前缀映射。

#### 验证结果

- `node scripts/check_governance_metrics.js`、`npm run check:async_db_calls`、`node scripts/check_development_standards.js --changed`：全部通过。
- `node --test tests/desktop-server-config.test.js tests/desktop-window-appearance.test.js tests/local-interactive-lifecycle.test.js`：`16/16` 通过。
- `node --test tests/agent-skill-governance.test.js`：`18/18` 通过。

## [v0.10.19] - 2026-12-26

### 三大 PPT 制作链路（智能制作 / 手动制作 / 对话制作）模板一致性全面修复

全面排查并修复使用内置 10 套 PPT 模板进行**智能制作、手动制作、对话制作**时的 13 项布局与样式偏离问题，打通从大纲制稿、AI 续写/改写、工作台手工编辑到对话卡片预览的全链路所见即所得与深浅主题一致。

#### 智能制作 PPT 链路修复

- **消除默认跨页跳色与深色卡片层级反转**（[presentation-outline-layout.js](server/services/presentations/presentation-outline-layout.js)、[presentation-rhythm-planner.js](server/services/presentations/presentation-rhythm-planner.js)、[presentation-template-reflow.js](server/services/presentations/presentation-template-reflow.js)）：
  - `emphasisForPage` 与 `planDeckRhythm` 不再对普通内容页或总结页自动强制注入 `tint`/`dark`，默认保持全稿与封面背景色、纹样完全一致（保留连页防重排与视觉锚点晋升）；
  - 显式指定 `emphasis: 'tint'` 且底板为深色时，`applySlideEmphasis` 对底色做柔和过渡并同步抬升卡片 `surfaceAlt`，消除明暗层级反转。
- **「AI 继续生成页面」（`/ai/continue`）迁入语义模板引擎**（[presentation-ai.js](server/services/presentations/presentation-ai.js)、[presentations.js](server/routes/apps/presentations.js)、[apps-workbench-presentations-generation.js](client/chat/apps-workbench-presentations-generation.js)）：
  - 对 `design-*` 模板改为输出语义 JSON 并经 `compilePresentationProposal` / `compileDesignPlan` 排版（透传 `aspectRatio`、`productionProfile`、`colorTone`），兜底元素也强制叠加模板母版层；
  - 前端插入新增页时保留槽位语义 ID，避免破坏后续重排绑定。
- **补齐全部 10 套主题与 26 种 Smart Layout 提示词及 Agent Schema**（[presentation-design-skill.js](server/services/presentations/presentation-design-skill.js)、[presentation-ai.js](server/services/presentations/presentation-ai.js)、[agent-tools-presentations.js](server/services/agent-tools-presentations.js)）：
  - 设计技能升级覆盖全部 10 套主题与新版式；`buildSlidesMessages` 动态列出模板支持的全部语义布局；
  - `presentation.create` 枚举补全 `numbered-list`、`icon-pillars`、`kpi-chart-split`、`matrix-2x2`、`pyramid-layers`、`funnel-cycle`。
- **「AI 改写当前页」换版式同步装饰层与模板感知版式方案**（[presentation-ai.js](server/services/presentations/presentation-ai.js)、[presentation-layout-variants.js](server/services/presentations/presentation-layout-variants.js)、[presentation-layout.js](server/routes/apps/presentation-layout.js)）：
  - `compileRewriteProposal` 在 `layoutId` 变化时自动替换为新版式对应的 `pivotTemplate_*` 装饰层与背景，保留 `pivotBrand_*` 等非模板锁定项；
  - 新增 `buildTemplateLayoutVariants`，工作台「生成版式方案」优先基于当前模板支持的 `design-*` 版式真实重排。
- **分析图表汇报支持自选 10 套模板 & Agent 产物封面槽位修复**（[presentation-analysis-report.js](server/services/presentations/presentation-analysis-report.js)、[agent-tools-presentations.js](server/services/agent-tools-presentations.js)、[presentation-service.js](server/services/presentations/presentation-service.js)）：
  - `presentation.from_analysis` / `createAnalysisReport` 新增可选 `templateId`（默认 `executive-clean`）；
  - `presentationFromArtifactText` 封面副内容改用 `id: 'subtitle'`（限长 240 字）以命中封面副标题槽。

#### 手动制作 PPT 链路修复

- **工作台手动插入与导入数据图表全面主题化**（[apps-workbench-presentations-templates.js](client/chat/apps-workbench-presentations-templates.js)、[apps-workbench-presentations.js](client/chat/apps-workbench-presentations.js)、[apps-workbench-presentations-presenter.js](client/chat/apps-workbench-presentations-presenter.js)）：
  - 新增共享 `resolveSlideThemeSurface(state, slide)`，使 `addText`/`addShape`/`addTable`/`addChart`/`addDiagram` 与 `importDataChart`（含明细备份页表格）全部继承当前页深浅极性、`surfaceAlt`、`rule`、高对比文字色与 `chartPalette`，并适配 `4:3` 宽度边界；
  - 前端画布 `renderChartElement` 与演讲者视图 `presenterTextElement` 增加 `themedChartForStage` 明暗极性兜底，消除深色主题下的纯白大白板。
- **切换模板同步重着色图表、表格与图示**（[presentation-template-reflow.js](server/services/presentations/presentation-template-reflow.js)）：新增 `rethemeVisualElements`，在切换模板或重新套版时按目标模板刷新 `chart`、`table`、`diagram` 配色（普通保存保留用户自定义色）。
- **修复新建视觉页 `400` 报错、`4:3` 越界与深浅同步**（[apps-workbench-presentations-templates.js](client/chat/apps-workbench-presentations-templates.js)、[presentation-service.js](server/services/presentations/presentation-service.js)）：
  - 图表/表格/图片/图示占位框将非法 `fill: 'transparent'` 改为合法 `#RRGGBB` 卡片底色，补齐 `diagram` 占位与 26 版式角色文案；
  - 新增 `scaleLayoutGeometry`，使 `buildEmptySlide` 与 `applyLayoutToSlide` 在 `4:3` 下等比缩放并收敛大字号；
  - `getPresentation` 与保存响应返回按文稿 `colorTone` 适配后的 `templateDefinition`。
- **HTML 表格斑马纹/居中对齐 & 演讲者视图背景纹样同步**（[apps-workbench-presentations-presenter.js](client/chat/apps-workbench-presentations-presenter.js)、[presentation-editing.css](client/chat/styles/workspaces/apps/presentation-editing.css)、[chat.workspace.apps.css](client/chat/chat.workspace.apps.css)）：编辑器与演讲者视图表格补齐斑马纹行、表头加粗与垂直居中；演讲者视图接入 `applyStagePattern` 同步渲染背景纹样。

#### 对话中的 PPT 制作链路修复

- **修复对话首帧本地 Canvas 预览深浅对比度与结构化页渲染**（[render-presentation.js](client/chat/render-presentation.js)）：修正 `ensurePalettes` 按封面底色亮度独立计算 `heroText`，分离深色卡片底色，并支持 `metrics`/`table`/`chart`/`left`/`right` 等结构化页首帧清晰呈现。
- **支持对话自动识别 10 套模板并扩展声明式版式白名单**（[chat-presentation.js](client/common/chat-presentation.js)、[chat-presentation-intent.js](server/services/chat-presentation-intent.js)、[chat-document.js](server/services/presentations/chat-document.js)、[render-presentation.js](client/chat/render-presentation.js)）：
  - `pivot-ppt` 协议允许受白名单校验的可选 `templateId`（10 套内置模板 ID），前后端默认优先按 `data.templateId` 预览与保存；
  - 在严格字段与类型校验下，将支持版式扩展至 18 种（新增 `summary`、`three-card`、`comparison`、`risk-actions`、`executive-summary`、`agenda`、`timeline`、`process`、`roadmap`、`quote`、`key-metrics`、`table`、`chart`）。
- **对话内「AI 改写本页」共享装饰层同步修复**：复用 `compileRewriteProposal`。

#### 验证结果

- **回归测试**：更新 [presentation-template-catalog.test.js](tests/presentation-template-catalog.test.js)、[chat-presentation.test.js](tests/chat-presentation.test.js)、[presentation-phase4-expansion.test.js](tests/presentation-phase4-expansion.test.js)；
  - 37 个纯单元 PPT 测试文件：**210 通过，0 失败**（34 个条件跳过）；
  - 3 个数据库集成 PPT 测试（含 Playwright 浏览器对话卡片）：**16/16 通过**；
  - `npm run verify:presentation:office`：**312/312 组合、12/12 整稿通过，0 issues**。
- **708 页全量巡检（`16:9` 236 页 + `4:3` 236 页 + 反向明暗 236 页 + 10 套 `4:3` 编译）**：全部 **0 findings**。
- **静态门禁**：ESLint（全部 22 个改动文件 0 错误 0 警告）、`check_architecture_boundaries.js`、`check_dead_exports.js`（`442/558`）、`check_text_integrity.js`、`check_chat_assets.js`（含 `build:chat-css`）、`check_safe_html_usage.js`、`check:window-globals`（`276/276`）、`check_development_standards.js` 均已通过。
- **未检查范围**：未执行全仓非 PPT 模块的 `npm test`，未在真实浏览器手工点测工作台全部工具栏按钮交互，未在 Microsoft PowerPoint / WPS / LibreOffice GUI 中手动打开核验导出文件。

## [v0.10.18] - 2026-12-26

### Word 公文导出兼容性修复与十大内置 PPT 模板全面提质升级

修复 Word 公文导出在 Microsoft Word 中打开弹窗与个别格式/字体偏移问题；对全部 10 套内置 PPT 模板进行多轮视觉质感升级、跨格式（SVG/PNG/PDF/PPTX）图表与表格提质，以及 `16:9`、`4:3` 和反向明暗切换全量 708 页深度巡检与缺陷修复。

#### Word（DOCX）公文导出兼容性与字体格式修复（`docx-2.0.4`）

- **消除 Word 打开警告与严格遵循 ECMA-376 元素顺序**（[docx-renderer.js](server/services/document-rendering/docx-renderer.js)）：
  - 移除 `features: { updateFields: true }`（页脚 `PAGE` 域由 Word/WPS 分页自动计算），避免每次打开均弹出「该文档包含的域可能引用了其他文件」警告；
  - 严格按 `CT_PPrBase` 顺序将 `w:autoSpaceDE` / `w:autoSpaceDN` 置于 `w:adjustRightInd` / `w:snapToGrid` 之前，确保严格公文段落属性 XML 合法；
  - 升级渲染器语义版本至 `docx-2.0.4`，保证 rendition 去重键随版式修复生效。
- **修复严格公文模式字体回退与列表格式偏差**（[docx-renderer.js](server/services/document-rendering/docx-renderer.js)）：
  - 严格公文模式将 `w:hAnsi` 同步指向中文字体并声明 `w:hint="eastAsia"`，防止以数字/英文开头的段落或中文标点在 Word/WPS 中回退为宋体；
  - 补齐 `styles.xml` 中 `Normal` 基础样式与中文语言（`eastAsia: 'zh-CN'`），避免阅读器回退到本地 `Normal.dotm` 默认字体；
  - 公文列表改为首行缩进两字符、行内编号/圆点、回行顶格渲染（与对话预览、PDF 成品一致），避免外部 `ListParagraph` 样式造成字体或缩进偏移；新增 `buildStrictTextRuns` 支持换行符拆分为显式 `w:br` run 序列，并修正非严格有序列表引用唯一性及页脚分 run 字体绑定。
- **测试覆盖**：在 [official-writing-format.test.js](tests/official-writing-format.test.js) 新增回归测试。

#### 十大内置 PPT 模板全页背景贯通与双向明暗配色

- **10 套模板封面与内容页背景色、纹样完全统一**（[themes/index.js](server/services/presentations/themes/index.js)、[tones.js](server/services/presentations/themes/tones.js)、[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)）：
  - 采用 **8 套全深色贯通 + 2 套浅纸一体** 体系，全部实现 `heroBg === surface` 且纹样一致：曜石决策（`#07131D`）、政务蓝金（`#0E254A`）、青屿研习（`#0B3D35`）、石板智库（`#0E1519`）、极夜科技（`#040812`）、森翠永续（`#072113`）、陶金叙事（`#1E0C06`）、星蓝路演（`#050C21`），以及浅纸主题瑞士红黑（`#EDE8DF`）、油青研报（`#ECE7DC`）。
  - 新增 `SMART_THEME_ALTERNATE_PALETTES` 双向明暗变体表，为全部 10 套模板补齐对应的另一明暗极性配色（8 套深底补浅色、2 套浅底补深色），并内建 WCAG >= 4.5 对比度守护。
- **修复三套经典模板浅色模式装饰隐身问题**（[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)）：
  - 政务蓝金浅色模式下封面外框与章节框由硬编码 `#EFE9DC` 改为 `heroRule`；
  - 青屿研习浅色模式下封面与章节右侧玻璃卡、圆点与装饰线改用 `surfaceAlt` 与 `primary`；
  - 曜石决策浅色模式下封面右侧面板与章节卡片改用 `tint` 显色，同时保留默认深色封面零改动以锁定视觉回归基线。

#### 图表、表格、图示与高频版式跨格式质感升级

- **去除图表/配图展示区空白大白板，统一深浅极性容器**（[presentation-catalog-preview.js](server/services/presentations/presentation-catalog-preview.js)、[presentation-renderer.js](server/services/presentations/presentation-renderer.js)、[presentation-design-content.js](server/services/presentations/presentation-design-content.js)）：
  - 模板库预览不再使用纯白空占位框，改为渲染真实示例图表、表格、图示（区分 `timeline`/`process`/`roadmap`）及主题化配图示意区（`buildSampleVisual`），并补齐示例文案（消除通用「示例内容」占位）；
  - 图表与图示底色增加明暗极性守卫并与母版 `surfaceAlt` / `rule` 容器保持一致。
- **表格跨格式全面升级（SVG/PNG + PDF + PPTX）**（[presentation-renderer.js](server/services/presentations/presentation-renderer.js)）：
  - 统一实现单元格垂直居中（SVG 精确行高计算、PDF `verticalAlign: 'middle'`、PPTX `valign: 'mid'`）、表头加粗（`font-weight="700"`）、舒展水平留白与斑马纹行底色。
- **图表与图示微质感升级**（[presentation-graphics.js](client/chat/presentation-graphics.js)、[presentation-native-diagram.js](server/services/presentations/presentation-native-diagram.js)）：
  - 柱状/条形图新增柔和单色光泽渐变（`<linearGradient>`）、微圆角（`rx="4"`）与加粗图表标题；
  - 流程图与时间线节点连线新增起止锚点，深色图示卡片增加 `1px` 顶部微高光边线。
- **高频版式精雕**（[cards.js](server/services/presentations/smart-layouts/cards.js)、[data.js](server/services/presentations/smart-layouts/data.js)、[diagrams.js](server/services/presentations/smart-layouts/diagrams.js)、[grid.js](server/services/presentations/smart-layouts/grid.js)、[hero.js](server/services/presentations/smart-layouts/hero.js)、[presentation-editorial-layout.js](server/services/presentations/presentation-editorial-layout.js)、[presentation-design-layout.js](server/services/presentations/presentation-design-layout.js)）：
  - `summary` 升级为带 `01`/`02` 编号胶囊与标题分隔线的双栏结论卡；`executive-summary` / `two-column` / `comparison` / `risk-actions` 标题与正文间统一补齐水平分隔细线；
  - `key-metrics`（经典模板）与 `kpi-chart-split`（Smart Layout）指标值与说明之间增加强调色短分隔条；
  - `closing-cta` 增加对称双侧顶线与底部建筑感收束细线；
  - `agenda`、`grid-cards`（`01–06` 编号徽章）、`icon-pillars`（分隔与底部锚条）、`matrix-2x2`（`Q1–Q4` 与十字参考线）、`pyramid-layers`/`funnel-cycle`（阶梯层次填充与 `01–04` 徽章）全面精修，并同步完善多卡片缩容装饰索引逻辑。

#### `16:9` / `4:3` 布局溢出、折行与避头尾标点修复

- **修复 `4:3` 模板库预览越界崩溃与双倍横向缩放**（[presentation-catalog-preview.js](server/services/presentations/presentation-catalog-preview.js)）：基于标准 `1280` 坐标解析版式后仅执行一次 `scaleX = content.width / 1280` 缩放，消除 222 页 `4:3` 越界崩溃与 `key-metrics` 偏移导致的对比度告警（`3.96`），并对窄卡大号数字（`>= 36px`）温和收敛字号。
- **修复 `4:3` 封面胶囊标签单字折行**（[presentation-template-reflow.js](server/services/presentations/presentation-template-reflow.js)、[hero.js](server/services/presentations/smart-layouts/hero.js)）：`clampIntoCanvas` 在 `scaleX < 1` 时同步微缩大于 `12px` 的锁定装饰文字字号，星蓝路演封面胶囊宽度放宽至 `176`。
- **修复政务蓝金 `4:3` 多要点页阻断级溢出**（[presentation-editorial-layout.js](server/services/presentations/presentation-editorial-layout.js)）：中文序号槽 `（1）` 由 `width: 58, fontSize: 20` 调整为 `x: 96, width: 68, fontSize: 18`。
- **修复引用页孤立标点与极夜科技徽章重叠**（[presentation-text-metrics.js](server/services/presentations/presentation-text-metrics.js)、[hero.js](server/services/presentations/smart-layouts/hero.js)、[cards.js](server/services/presentations/smart-layouts/cards.js)）：`wrapByWidth` 补充禁则标点处理避免行首出现孤立 `」』\]`；居中引用页引号居中对齐且不越界；极夜科技 `title-content` 正文槽下移避让「核心解析」徽章。
- **测试与基线同步**：更新 [presentation-template-catalog.test.js](tests/presentation-template-catalog.test.js)（新增 10 套模板 `4:3` 预览与对比度、封面胶囊字号、政务蓝金 `4:3` 零阻断编译、分隔线装饰及表格加粗回归断言），同步 [presentation-phase4-expansion.test.js](tests/presentation-phase4-expansion.test.js)、[presentation-workbench.test.js](tests/presentation-workbench.test.js) 与 [presentation-template-visual-baselines.json](tests/fixtures/presentation-template-visual-baselines.json)。

#### 验证结果

- **708 页全量巡检（`16:9` 236 页 + `4:3` 236 页 + 反向明暗切换 236 页）**：全部 **0 findings**（无溢出、越界、文字重叠、对比度不足或图表/表格极性异常），`4:3` 真实语义编译（10 套模板）**0 findings**；
- **自动化测试**：
  - 37 个纯单元 PPT 测试文件：**213 通过，0 失败**（34 个条件跳过）；
  - 数据库集成 PPT 测试（`chat-presentation.test.js`、`presentation-task-tools.test.js`、`presentation-analysis-report.test.js`）：**16/16 通过**；
  - `npm run verify:presentation:office`：**312/312 组合、12/12 整稿通过，0 issues**。
- **静态门禁与代码检查**：ESLint（全部改动文件）、`check_architecture_boundaries.js`、`check_dead_exports.js`（`442/558`）、`check_text_integrity.js`、`check_chat_assets.js`、`check_development_standards.js` 均已通过。
- **未检查范围**：未执行全仓非 PPT 模块的 `npm test`、未执行 Playwright 浏览器端到端测试、未在 Microsoft PowerPoint / WPS / LibreOffice GUI 中手动逐页核验导出的 PPTX/DOCX。

## [v0.10.17] - 2026-12-26

### 知识库全链路深度审计修复与四轮收敛优化

完成知识库全功能与核心逻辑的四轮深度审查与彻底修复（覆盖 25 项原始审计发现及多轮复核检出的边界、门禁与一致性缺陷），重点加固密钥隔离、生命周期与账号删除级联、Wiki 历史追溯、图谱读写权限、外部数据源同步与评测幂等性。

#### 安全、配置隔离与权限收敛

- **修复个人 Embedding 地址回退泄露系统密钥及配置脑裂**（[rag-config.js](server/services/rag-config.js)、[settings.js](server/routes/settings.js)、[rag.js](server/routes/rag.js)）：
  - 当用户自定义 `rag_embedding_api_url`（`urlSource === 'user'`）但未配置个人密钥时，严禁回退使用系统存储密钥或 `EMBEDDING_API_KEY`；
  - 从 `userEmbeddingSettings` 移除 Embedding URL/Key/Model/Mode 覆盖入口；`POST /api/settings/embedding-models` 收紧为 `isSuperAdmin` 并挂载 `embeddingModelListLimiter`，仅在同源时复用系统密钥；`GET /api/settings` 同步暴露 `retrievalModelConfig` 与动态上传上限字段（`knowledgeMaxBytes` / `knowledgeMaxBatchFiles` / `knowledgeMaxBatchBytes`）；
  - `test-embedding` 改为统一基于 `getSystemEmbeddingConfig()` 并在同源条件下复用系统密钥。
- **收紧图谱超管跨用户读取与前端只读守卫**（[knowledge-graph.js](server/services/knowledge-graph.js)、[rag-graph-controller.js](client/chat/rag-graph-controller.js)、[rag-graph-render.js](client/chat/rag-graph-render.js)）：
  - 图谱摘要 `doc`、实体、中心节点/邻接节点与关系均返回 `can_edit`；`findQueryEntities` 的 `mention_stats` 仅统计就绪的 `knowledge_docs`；
  - 前端维护 `scopedDocCanEdit`，拦截无编辑权限时的全部修改操作并在列表渲染「只读」徽标；冷恢复且未命中缓存时，`canRebuildScopedDoc` 需等待 `loadGraphSummary` 确认 `can_edit` 后再展示重建按钮，避免闪现。

#### 数据一致性、生命周期与账号删除级联

- **统一活跃文档投影过滤**（[knowledge-access.js](server/services/knowledge-access.js)、[rag.js](server/routes/rag.js)、[knowledge.js](server/repositories/knowledge.js)、[rag-documents.js](server/services/rag-documents.js)、[rag-document-quality.js](server/services/rag-document-quality.js)、[knowledge-reindex-runs.js](server/services/knowledge-reindex-runs.js)、[knowledge-full-reindex.js](server/services/knowledge-full-reindex.js)）：新增共享 `buildActiveKnowledgeDocCondition`，统一排除已删、暂存（`source_staging`）、草稿（`draft`）与归档（`archived`）投影，并禁止直接启用草稿文档。
- **版本替换图谱失效与同版本对比**（[knowledge-content.js](server/services/knowledge-content.js)、[knowledge-article-index.js](server/services/knowledge-article-index.js)、[knowledge-source-lifecycle.js](server/services/knowledge-source-lifecycle.js)）：
  - `publishDocumentVersion`、`publishLegacyDocumentProjection` 与 `upgradePublishedArticleIndexes` 在替换旧投影时发出带 `supersededByLegacyDocId` 的 `source_archived` 事件；生命周期处理器仅失效旧版图谱与清理缓存，不再误撤当前文档记忆或重复标记 Wiki 失效；
  - 版本对比支持 `fromId === toId` 返回空差异；`backfillKnowledgeProductProjections` 补齐 `index_stage_of IS NULL` 并排除 `'archived'`。
- **抽离并补齐删除账号的知识库级联清理**（[knowledge-user-cleanup.js](server/repositories/knowledge-user-cleanup.js)、[admin-users.js](server/routes/admin-users.js)）：`DELETE /admin/users/:id` 在事务内级联软删 8 类知识库实体表、取消 4 类在途任务（并重置 `paused_at = NULL`）、将运行中同步置为 `failed`、批量写入 `source_deleted` 出站事件，同时清理用户 RAG 缓存与目录缓存。
- **文章版本审核发布状态机修复**（[knowledge-content.js](server/services/knowledge-content.js)、[knowledge-product-versions.js](client/chat/knowledge-product-versions.js)）：`listProductDocumentVersions` 通过 `LEFT JOIN LATERAL` 返回 `latest_review_status`；前端补充「审核已通过」「审核已退回」徽标，仅在 `status === 'draft' && latest_review_status === 'approved'` 时开放发布按钮。

#### 检索、向量回退、评测、实体消歧与手动向量恢复

- **修复异构维度历史向量回退 SQL 报错**（[knowledge.js](server/repositories/knowledge.js)）：`listAccessibleChunkEmbeddings` 使用 `WITH legacy_candidates AS MATERIALIZED (...)` 先完成格式与维度过滤，再执行 `embedding::vector(N)` 转换，消除异构 2D/3D 历史分块导致的 cast 异常。
- **语义核验中止不静默放行**（[knowledge-grounding.js](server/services/knowledge-grounding.js)）：当 `signal?.aborted` 为真时在 try/catch 内抛出中止异常，统一返回 `accepted: false, status: 'semantic_verification_unavailable'`。
- **评测结果唯一约束与幂等写入**（[knowledge-eval-results-unique.js](server/db/migrations/knowledge-eval-results-unique.js)、[index.js](server/db/migrations/index.js)、[knowledge-evaluations.js](server/services/knowledge-evaluations.js)）：
  - 新增幂等 PostgreSQL 迁移 `202612260002_knowledge_eval_results_unique`，去重并创建唯一索引 `idx_knowledge_eval_results_run_case_unique`；
  - 写入时传入 `question: evaluationCase.query` 并使用 `ON CONFLICT (run_id, case_id) DO NOTHING`，查询使用 `DISTINCT ON (result.case_id)`。
- **调试检索关键词兜底阈值收敛**（[rag-index/index.js](server/services/rag-index/index.js)）：移除死代码并在 `debugRetrieveContext` 中对关键词得分应用 `scoreThreshold` 硬截断。
- **实体消歧降噪与合并证据计数维护**（[knowledge-entity-resolution.js](server/services/knowledge-entity-resolution.js)、[knowledge-graph-merge.js](server/services/knowledge-graph-merge.js)、[knowledge-graph-merge-snapshot.js](server/services/knowledge-graph-merge-snapshot.js)、[knowledge-graph.js](server/services/knowledge-graph.js)、[knowledge-graph-queries.js](server/repositories/knowledge-graph-queries.js)）：
  - 同分块不同实体将语义相似度归零，纯语义匹配要求 `lexical >= 0.2`；
  - 图谱合并重算 `evidence_count` / `last_evidence_at`，撤销时准确恢复；深分页超过 `GRAPH_ENTITY_CANDIDATE_MAX` 时启用 `skipLateral` 保护查询开销。
- **手动向量恢复熔断与退避**（[knowledge-embedding-recovery.js](server/services/knowledge-embedding-recovery.js)、[knowledge-manual-embeddings.js](server/services/knowledge-manual-embeddings.js)）：导出 `computeNextRetryAt`，引入全局熔断、按文档退避、保留 `ready` 状态与准确的模型切换失败信息，遇到 `deferred` 及时中断并跳过 `skipped`。

#### Wiki 历史追溯与外部数据源连接器加固

- **Wiki 空间管理者历史追溯与防误发**（[knowledge-wiki.js](server/services/knowledge-wiki.js)、[knowledge-wiki-access.js](server/services/knowledge-wiki-access.js)、[knowledge-wiki.js](client/chat/knowledge-wiki.js)）：
  - 允许空间管理者查看 `stale`/`superseded` 历史页（`historical: true`），来源采用 `LEFT JOIN` 并按所有者过滤、标注 `sourceAvailable`；前端展示历史提示与「来源已失效或已更新」徽标；
  - `listWikiPageVersions` 与 `getWikiPageDiff` 在 `historical: true` 时跳过来源可用性过滤（仍限定 `space_id`、`slug`、`deleted_at IS NULL`），修复失效页无法查看版本历史与对比的问题，并兼容 `fromId === toId` 同版本对比；
  - `publishWikiPage` 保留 `'superseded'` 前置检查，存在更新版本时返回 `409 KNOWLEDGE_WIKI_VERSION_SUPERSEDED`；`searchWikiPages` 转义 `ILIKE` 中的 `\`、`%`、`_`。
- **HTTP 清单、网页爬虫与 WebDAV 细节修复**（[knowledge-sources.js](server/services/knowledge-sources.js)、[knowledge-web-crawler.js](server/services/knowledge-web-crawler.js)、[knowledge-webdav.js](server/services/knowledge-webdav.js)）：
  - `credentialHeader` 经 `/^[A-Za-z0-9-]+$/` 校验；`credentialPrefix` 改为 `??` 保留显式空前缀（兼容无前缀 API Key）；
  - 网页爬虫支持自定义鉴权头、省略空 `Cookie`、子页失败/重定向时跳过并累计 `skippedPages`（起始页失败仍抛错），并防护 `HEAD`/`204` 等空响应体（`response.data` / `response.headers`）；
  - HTTP 清单仅在 `stats.failures.length === 0` 时保存 `ETag`，避免部分下载失败后下次 `304` 永久跳过重试；同源清单下载的 `allowExplicitLoopback` 统一为 `isAdmin(actor)`，与清单 GET 行为一致；
  - WebDAV 状态行正则放宽为 `/(?:^|\s)2\d\d(?:\s|$)/`，兼容无原因短语的 `HTTP/1.1 200` / `HTTP/2 200`。

#### 前端上传体验与门禁收敛

- **补齐 `.ofd` 与图片格式提示及动态批量上限**（[knowledge.html](client/chat/partials/workspaces/knowledge.html)、[rag-documents.js](client/chat/rag-documents.js)、[ui.js](client/chat/ui.js)、[upload.js](server/upload.js)）：上传 `accept` 与服务端错误文案补齐 `ofd` 等格式；通过 `chat.ui.getUploadRuntimeLimits` 与 `rag.documents.setKnowledgeUploadRuntimeLimits` 模块 API 动态刷新 `#knowledge-upload-zone-hint`，保持 `window.Pivot.legacy` 别名预算 `276/276`。
- **测试与基线同步**：新增回归测试 [knowledge-audit-fixes-20261226.test.js](tests/knowledge-audit-fixes-20261226.test.js)（含真实 PG 级联删号与异构维度向量回退用例），更新 [embedding-config.js](tests/security-rag/embedding-config.js)、[knowledge-audit-hardening.test.js](tests/knowledge-audit-hardening.test.js)、[knowledge-derived-governance.test.js](tests/knowledge-derived-governance.test.js)、[knowledge-graph-summary.test.js](tests/knowledge-graph-summary.test.js) 及 [raw_sql_review.json](scripts/raw_sql_review.json)。

#### 验证结果

- **ESLint**：全部改动文件 0 错误、0 警告；
- **静态门禁**：`check:no-new-raw-sql`（请求路径 `3509/2162` + 已审核增量 `1565`）、`check:window-globals`（`276/276`）、`check:safe-html`、`check:architecture`、`check:pg-migrations`（275/275 `upPg`）、`check:pg-indexes`（271 声明、47 关键）、`check_chat_assets`、`check:large-files`、`check:text`、`check:dead-exports`、`check:env-example`、`check:config-registry` 均已通过（前三轮 + 本轮重跑复核）；
- **自动化测试（`node scripts/run_node_tests.js`）**：
  - 第四轮定向复核（6 个文件含真实 PG 与浏览器测试）：**54/54 通过**；
  - 第三轮回归集合（10 个文件）：**192/192 通过**，以及补充验证（3 个文件）：**17/17 通过**。
- **未检查范围**：未执行全仓完整 `npm test`，未联调真实外部 OCR、Embedding、Rerank、WebDAV、内网 HTTP 或网页爬虫服务。

## [v0.10.16] - 2026-12-26

### 受控文件交付与 OCR 监控目录安全下线、目录边界收敛及 Windows 10 桌面圆角优化

#### 安全下线桌面端「受控文件交付目录」（保留本机报表目录与持久化连接器）

- **抽离共享基础设施**（[device-identity.js](desktop/device-identity.js)、[session-client.js](desktop/session-client.js)、[local-output.js](desktop/local-output.js)）：
  - 将设备密钥身份迁至 `desktop/device-identity.js`（兼容保留 `agent-delivery/device-identity.json` 路径，已配对设备免重配）；
  - 从旧交付控制器抽离纯主进程会话客户端 `desktop/session-client.js` 供持久化本机 MCP 连接器复用；
  - 将单次保存目录校验与原子落盘内聚到 `desktop/local-output.js` 供独立浏览器会话下载继续使用。
- **移除桌面端受控交付模块与入口**（[main.js](desktop/main.js)、[preload.js](desktop/preload.js)、[application-menu.js](desktop/application-menu.js)、[desktop-menu.js](client/chat/desktop-menu.js)）：
  - 删除 `desktop/delivery/`、`desktop/delivery-grant.*`、`desktop/delivery-status.*`；
  - 清理受控交付菜单、相关 IPC 及常驻 15 秒后台轮询。
- **清理前端「保存到本机」入口，统一保留下载能力**（[code-delivery.js](client/chat/code-delivery.js)、[render.js](client/chat/render.js)、[render-messages.js](client/chat/render-messages.js)、[render-mermaid.js](client/chat/render-mermaid.js)、[render-office.js](client/chat/render-office.js)、[chat-task-render.js](client/chat/chat-task-render.js)、[chat-task-actions.js](client/chat/chat-task-actions.js)、[agent-artifacts.js](client/chat/agent-artifacts.js)、[markdown.css](client/chat/styles/base/markdown.css)、[使用帮助.md](使用帮助.md)）：
  - 移除代码块、Mermaid/SVG、Office 文稿、聊天任务卡与产物弹窗中的「保存到本机」按钮；Mermaid 源码改为直接浏览器下载 TXT，SVG 仅保留下载 SVG。
- **服务端安全退役迁移与只读审计保留**（[controlled-delivery-retirement.js](server/db/migrations/controlled-delivery-retirement.js)、[agent-delivery.js](server/routes/agent-delivery.js)、[agent-artifact-delivery.js](server/services/agent-artifact-delivery.js)、[agent-local-devices.js](server/services/agent-local-devices.js)、[agent-governance-metrics.js](server/services/agent-governance-metrics.js)、[audit-catalog.js](server/services/audit-catalog.js)、[agent-prompt-registry.js](server/services/agent-prompt-registry.js)、[agent-tools-artifacts.js](server/services/agent-tools-artifacts.js)）：
  - 新增幂等 PostgreSQL 迁移 `202612260001_controlled_delivery_retirement`，撤销残留的 `agent_local_output_grants` 并将未完成的 `pending`/`claimed` 交付意图置为 `cancelled`，保留历史表与审计事件只读可查；
  - `output-grants` 与 `deliveries` 写路径统一返回 `410 Gone`（`CONTROLLED_DELIVERY_RETIRED`），保留 `GET /agents/deliveries`、`GET /agents/deliveries/trace`、`recordDeliveryEvent` 及 `agent_local_devices` 设备身份接口。

#### 下线「OCR 监控目录」并清理历史死代码

- **下线 `local_ocr_watch_dir`**（[local-authorizations.js](desktop/local-authorizations.js)、[main.js](desktop/main.js)、[preload.js](desktop/preload.js)、[apps-workbench-ocr.js](client/chat/apps-workbench-ocr.js)、[apps-workbench-ocr-actions.js](client/chat/apps-workbench-ocr-actions.js)）：删除 `desktop/ocr-watch-directory.js` 与 `tests/ocr-watch-directory.test.js`，移除「授权监控目录」「停止目录监听」按钮及 `ocr.watch.read` 工具；**完整保留 `local_report_dir` 本机报表目录授权**与桌面截图识别。
- **清理已退役的旧内存本机桥接残留**（[chat-mcp-context.js](server/services/chat-mcp-context.js)、[chat-mcp-intent.js](server/services/chat-mcp-intent.js)、[mcp-workbench-local-auth.js](client/chat/mcp-workbench-local-auth.js)、[engine-local-mcp-bridge.js](client/chat/engine-local-mcp-bridge.js)、[local-device-mcp.js](server/services/local-device-mcp.js)）：删除 `server/services/local-device-bridge.js` 与残留的 `workspace.` 分支。

#### 服务端受控监听目录边界收敛与校验修补

- **修补工作流文件触发器更新漏检**（[agent-triggers.js](server/services/agent-triggers.js)）：`updateWorkflowTrigger` 补齐 `assertDirectoryWithinReportRoots` 校验，并导出 `listAuthorizedReportRoots`。
- **统一持续目标受控目录来源**（[agent-goal-sources.js](server/services/agent-goal-sources.js)、[agent-goals.js](server/services/agent-goals.js)）：优先复用工具库已授权服务器报表目录，同时兼容 `AGENT_GOAL_FILE_ROOTS` / `AGENT_REPORT_ROOTS` 环境变量回退。

#### 桌面客户端圆角优化（Windows 10 平滑圆角外壳与弹窗统一）

- **Windows 10 主窗口透明圆角外壳**（[window-appearance.js](desktop/window-appearance.js)、[main.js](desktop/main.js)、[preload.js](desktop/preload.js)）：仅在 Windows 10 及更早版本（`win32` 且 Build < 22000）启用无边框透明圆角模式（`clip-path: inset(0 round 12px)` 与深浅色自适应 1px 细描边），右上角注入最小化 / 最大化（还原）/ 关闭矢量图标按钮并支持双击顶栏最大化/还原；最大化或全屏自动切回直角并隐藏外描边。Windows 11（Build ≥ 22000）、macOS 与 Linux 继续使用原生 `titleBarStyle: 'hidden'` + `titleBarOverlay`。
- **「服务器连接配置」弹窗统一透明圆角**（[server-config-controller.js](desktop/server-config-controller.js)、[server-config.html](desktop/server-config.html)）：改为与「关于 Pivot」一致的 `14px` 透明圆角与柔和投影，预留透明投影边距避免圆角与阴影被裁切。

#### 验证结果

- `npm run check`、`npm run lint`（0 错误）、`npm run typecheck`（0 错误）：全部通过；
- **Node + PostgreSQL 回归测试（16 个文件，137/137 通过）**：含新增 [controlled-directory-retirement.test.js](tests/controlled-directory-retirement.test.js) 及更新后的 [agent-delivery-control-plane.test.js](tests/agent-delivery-control-plane.test.js)、[desktop-delivery.test.js](tests/desktop-delivery.test.js)、[desktop-delivery-request.test.js](tests/desktop-delivery-request.test.js)、[local-authorizations.test.js](tests/local-authorizations.test.js)、[code-delivery-client.test.js](tests/code-delivery-client.test.js) 等；
- **Chromium 浏览器回归测试（3 个文件，53/53 通过）**：[ocr-browser.test.js](tests/ocr-browser.test.js)（14/14）、[code-preview-browser.test.js](tests/code-preview-browser.test.js) 与 [mermaid-preview-browser.test.js](tests/mermaid-preview-browser.test.js)（39/39）；
- **桌面圆角测试与实机探针**：[desktop-window-appearance.test.js](tests/desktop-window-appearance.test.js)、[desktop-server-config.test.js](tests/desktop-server-config.test.js)、[desktop-archive-check.test.js](tests/desktop-archive-check.test.js)（13/13），本机 Windows 10 Electron 43 实测探针验证通过。
- **未检查范围**：未执行全仓完整 `npm run test:all`、全量 `npm run test:e2e`，未重新打包 NSIS 安装包或在真实 Windows 11 主机上目视复核。

## [v0.10.15] - 2026-12-25

### 长期记忆入口精简、PPT 文稿库直删与标签清理及表格列宽优化

#### 设置 → 长期记忆工具栏精简

- **合并三个重复跳转入口并调整开关顺序**（[memories.html](client/chat/partials/settings/memories.html)、[admin-layout.css](client/chat/styles/admin/admin-layout.css)、[chat.workspace.settings.css](client/chat/chat.workspace.settings.css)、[agent-harness-management-contracts.test.js](tests/agent-harness-management-contracts.test.js)）：
  - 将原先平铺的「个人偏好」「个人经验」「记忆策略与隐私」三个按钮合并为单个 **「个人偏好与记忆」** 按钮（默认落在 `profile` 个人档案页面，保留 `data-automation-jump="profile"` 兼容现有 E2E 选择器）；
  - 移除原三按钮胶囊组样式 `.memory-toolbar-links`，使单按钮与工具栏其他操作按钮视觉一致；
  - 将 **「长期记忆」** 开关复选框移至工具栏最左侧，与 **「个人偏好与记忆」** 按钮位置互换。

#### PPT 应用按钮简化、直删支持、标签清理与表格列宽优化

- **「智能制作 PPT」按钮与弹窗标题统一简化为「智能制作」**（[apps.html](client/chat/partials/workspaces/apps.html)、[apps-workbench-presentation-creation.js](client/chat/apps-workbench-presentation-creation.js)），同步更新契约测试与 E2E 选择器（[presentation-workbench-contract.test.js](tests/presentation-workbench-contract.test.js)、[presentation-delivery.spec.js](tests/e2e/presentation-delivery.spec.js)、[presentation-service-fallback.spec.js](tests/e2e/presentation-service-fallback.spec.js)、[presentation-template-catalog.spec.js](tests/e2e/presentation-template-catalog.spec.js)）。
- **文稿列表支持未归档与已归档文稿一步直接删除**（[apps-workbench-presentations-library.js](client/chat/apps-workbench-presentations-library.js)、[presentations.css](client/chat/styles/workspaces/apps/presentations.css)、[presentation-document-lifecycle.js](server/repositories/presentation-document-lifecycle.js)、[presentation-native.js](server/repositories/presentation-native.js)、[library-documents.js](server/services/presentations/legacy/library-documents.js)、[presentation-master-tasks.js](server/repositories/presentation-master-tasks.js)、[presentations.js](server/routes/apps/presentations.js)）：
  - 对所有者（`doc.isOwner !== false`）在未归档文稿操作列新增 **「删除」** 按钮，并将已归档文稿的 **「彻底删除」** 按钮统一更名为 **「删除」**；
  - 普通文稿、原生 PPTX 文稿及历史 Master 文稿的 `DELETE ?permanent=true` 移除必须先归档的前置限制，保留 `tenant_id` 与 `owner_user_id` 隔离校验，点击确认后单次请求直接彻底删除；
  - 将 `.btn-danger-outline` 纳入 `.presentation-row-actions` 统一尺寸样式。
- **彻底清理 PPT 文稿库前端「标签」功能**（[apps.html](client/chat/partials/workspaces/apps.html)、[apps-workbench-presentations-library.js](client/chat/apps-workbench-presentations-library.js)、[apps-workbench-presentations.js](client/chat/apps-workbench-presentations.js)、[presentations.css](client/chat/styles/workspaces/apps/presentations.css)、[presentation-editing.css](client/chat/styles/workspaces/apps/presentation-editing.css)）：
  - 移除顶部 `#presentation-library-tag` 筛选输入框、表头「标签」列（9 列收敛为 8 列）、单元格渲染、操作列「标签」按钮及编辑弹窗逻辑；
  - 移除 `#presentation-library-tag`、`.presentation-tag-text` 与 `.presentation-empty-dash` 样式，同步修正移动端隐藏列索引（避免误隐藏操作列）；后端数据库 `tags` 字段及接口保持向后兼容。
- **优化文稿列表表格列宽分配**（[apps.html](client/chat/partials/workspaces/apps.html)、[presentations.css](client/chat/styles/workspaces/apps/presentations.css)、[chat.workspace.apps.css](client/chat/chat.workspace.apps.css)）：
  - 在 `table-layout: fixed;` 下，将其余 7 列收紧为固定宽度（序号 `56px`、模板主题 `120px`、版本 `96px`、状态 `88px`、归属权限 `108px`、更新时间 `156px`、操作 `240px`），仅 **「演示文稿名称」** 不设固定 `width` 并设为 `min-width: 320px`（表格总 `min-width: 1184px`），解决宽屏下各列虚胖留白及长标题被截断的问题。

#### 验证结果

- `npm run build:chat-css` 与 `node scripts/check_chat_assets.js`：通过（35 个模板片段，99 个样式导入）；
- `node scripts/check_syntax.js`：3,142 个 JS 文件语法校验通过；
- `node --test tests/agent-harness-management-contracts.test.js`：**11/11 通过**；
- `node --test tests/presentation-workbench-contract.test.js`：**5/5 通过**；
- **未检查范围**：未连接 PostgreSQL 实跑三类文稿的删除集成测试，未在浏览器中启动服务执行 Playwright E2E 及实际视觉截图目检。

## [v0.10.14] - 2026-12-25

### PPT 十套模板视觉与命名全面升级、历史主题彻底下线、封面误套用修复与退役迁移告警消除

#### PPT 十套主题全面升级、视觉差异化与名称统一

- **色彩与材质体系重构**（[themes/index.js](server/services/presentations/themes/index.js)、[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)）：告别多套主题近似纯白浅底，构建冷雾蓝灰、典藏暖宣、鼠尾草绿、石板灰、全深极夜、暖石印刷纸、报刊象牙米、雾翠淡玉、暖杏拿铁与皇家夜蓝等 10 套独立视觉世界（含「极夜科技」「星蓝路演」2 套全深主题），全部通过 WCAG 正文/主色/深色封面对比度 `>= 4.5:1` 校验。
- **内容页与卡片版式深度分化**（[smart-layouts/hero.js](server/services/presentations/smart-layouts/hero.js)、[smart-layouts/grid.js](server/services/presentations/smart-layouts/grid.js)、[smart-layouts/cards.js](server/services/presentations/smart-layouts/cards.js)、[smart-layouts/data.js](server/services/presentations/smart-layouts/data.js)、[smart-layouts/diagrams.js](server/services/presentations/smart-layouts/diagrams.js)、[presentation-editorial-layout.js](server/services/presentations/presentation-editorial-layout.js)）：
  - 全部 7 套 Smart Layout 主题补齐各自独立的深色章节页、深色引用舞台（`quote` 迁至 `master_hero`）、双卡深色总结页、统一标题与页码页脚，并为 `title-content` 增加专属卡片底板与栏头结构（不再裸排文字）；
  - 为 `three-card` 与 `title-content` 增加各主题独有的反色栏头、索引标签、圆形/芯片徽章与竖轨装饰；
  - 移除「瑞士红黑」封面左下角黑色实心方块（`cover_sw_sq`），改为克制的瑞士对齐细线与短白标尺。
- **统一优化 10 套模板名称**（同步更新 [themes/index.js](server/services/presentations/themes/index.js)、[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)、[presentation-design-templates.js](server/services/presentations/presentation-design-templates.js)、[render-presentation.js](client/chat/render-presentation.js) 及相关提示/测试）：统一为 4 字中文并消除 `高管简报`/`咨询式简报` 不一致：`曜石决策`、`政务蓝金`、`青屿研习`、`石板智库`、`极夜科技`、`瑞士红黑`、`油青研报`、`森翠永续`、`陶金叙事`、`星蓝路演`。

#### 修复 PPT 应用封面判别、深浅节奏与每页误套用封面装饰

- **修复多行副标题封面退化与结构化选版**（[presentation-outline-layout.js](server/services/presentations/presentation-outline-layout.js)）：首页允许 0–3 行简要定位/汇报信息均编译为深色 `cover`（并同步加高封面副标题槽位）；无显式 `layoutHint` 的多要点内容页按语义与数量自动映射到 `comparison`/`two-column`/`three-card`/`grid-cards`。
- **全链路打通 `emphasis: 'dark' | 'tint' | 'light'` 节奏**（[presentation-schema.js](server/services/presentations/presentation-schema.js)、[presentation-ai.js](server/services/presentations/presentation-ai.js)、[outline-plans.js](server/services/presentations/outline/outline-plans.js)、[presentation-template-reflow.js](server/services/presentations/presentation-template-reflow.js)、[apps-workbench-presentations-templates.js](client/chat/apps-workbench-presentations-templates.js)）：多页大纲自动分配中段深色锚点页与柔色节奏页；`applySlideEmphasis()` 自动切换底色、卡片浮层并保障图表/表格/图示与文本对比度 `>= 4.5:1`。
- **修复套用任意模板后每页出现封面装饰**（[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)、[presentation-template-reflow.js](server/services/presentations/presentation-template-reflow.js)、[apps-workbench-presentations-templates.js](client/chat/apps-workbench-presentations-templates.js)、[presentation-ai.js](server/services/presentations/presentation-ai.js)）：
  - 修正 Smart Layout 主题将 `section`/`quote`/`summary`/`closing-cta` 误标为 `category: '封面'` 的问题；
  - 前端新建/切换版式时按 `layoutKind` 同步更新 `slide.type` 且不再回退至封面；
  - `layoutForSlide()` 优先匹配非封面版式，并对历史已污染为 `type: 'cover'`/`layoutId: 'design-cover'` 但含正文/双栏/卡片/图表的内容页自动自愈还原为正文或双栏版式；
  - `apps-workbench-presentations.js` 确认弹窗文案更新为「重新套用当前模板」。

#### 彻底物理删除旧历史模板（`business-blue` / `forest-green`）

- **移除旧模板定义与「历史主题」UI**（[presentation-templates.js](server/services/presentations/presentation-templates.js)、[presentation-design-templates.js](server/services/presentations/presentation-design-templates.js)、[presentation-template-catalog.js](server/services/presentations/presentation-template-catalog.js)、[apps-workbench-presentation-catalog.js](client/chat/apps-workbench-presentation-catalog.js)）：物理删除旧版布局生成代码，仅保留 `LEGACY_TEMPLATE_ID_MAP`（`business-blue` → `executive-clean`，`forest-green` → `emerald-esg`）兼容存量文稿读取；移除模板库「历史主题」页签/筛选项，统一关闭按钮为 `btn-danger-outline workspace-modal-close`；默认兜底模板统一切换至 `executive-clean`。

#### 修复三维建模退役迁移每次重启循环告警

- **消除建表与退役迁移 `checkPg()` 冲突**（[modeling-3d-retirement.js](server/db/migrations/modeling-3d-retirement.js)、[modeling-3d-projects.js](server/db/migrations/modeling-3d-projects.js)、[modeling-3d-patches.js](server/db/migrations/modeling-3d-patches.js)、[modeling-3d-resources.js](server/db/migrations/modeling-3d-resources.js)、[modeling-3d-jobs-stage.js](server/db/migrations/modeling-3d-jobs-stage.js)）：新增共享辅助函数 `isModeling3dRetired(client)`，退役迁移记录完成后 4 条历史迁移直接放行，彻底消除每次启动循环重建再删除并输出 `WARN: 迁移记录与实际结构不一致` 的问题。

#### 验证结果

- `npx eslint`、`node scripts/check_syntax.js`（3,141 个 JS 文件）与 `node scripts/check_chat_assets.js`：全部通过；
- `npm run verify:presentation:office`：**312/312 组合通过（12/12 演示文稿，0 问题）**；
- 自动化测试通过：`presentation-phase4-expansion.test.js`、`presentation-phase2-visual.test.js`、`presentation-template-catalog.test.js`、`presentation-editorial-refinement.test.js`、`presentation-design-upgrade.test.js`、`presentation-workbench.test.js`、`presentation-task-tools.test.js`、`presentation-outline-production.test.js`、`chat-presentation.test.js`（95/95），以及 `modeling-3d-retirement.test.js`、`common-recovery-migration-coverage.test.js`（4/4）；
- **未检查范围**：未在浏览器中执行 Playwright E2E，也未在桌面 PowerPoint 客户端中人工打开导出的 PPTX 逐页复核。

## [v0.10.13] - 2026-12-25

### 对话生成 Word/PDF 全面对齐公文写作标准与大模型回复左对齐修复

将对话中直出的 Word、PDF 文档（在线预览与下载成品）统一对齐项目公文写作标准（`screenshot-20261104`），并修复对话界面大模型回复左侧与输入框左侧不对齐的样式偏差。

#### 对话生成 Word / PDF 按公文标准执行

- **服务端渲染与导出切换为公文标准**（[chat-office-renditions.js](server/services/chat-office-renditions.js)、[chat-official-writing.js](server/services/chat-official-writing.js)、[chat-office-intent.js](server/services/chat-office-intent.js)）：对话直出 `docx` / `pdf` 的 `doc_type` 由 `report` 改为 `official_document`，显式指定 `layout: 'plain'` 与 `security_level: 'public'`（避免默认 `internal` 在页眉误印“内部”）；同步为 `official_writing.create` 导出的普通版式 DOCX 补充 `security_level: 'public'`；在生成提示中引导模型使用规范中文层级标题并避免 Emoji 或冷僻符号；IR 校验失败时返回具体错误明细；`xlsx` 仍保持 `table`。
- **渲染器边界修复与版本升级**（[official-pdf.js](server/services/document-rendering/official-pdf.js)、[docx-renderer.js](server/services/document-rendering/docx-renderer.js)、[pdf-renderer.js](server/services/document-rendering/pdf-renderer.js)）：PDF 折行前将 `\t` 规范化为双空格（避免方正仿宋与 Times New Roman 缺失 `U+0009` 字形报错 422），表格改为直接逐行绘制已折行内容并将表头居中对齐；DOCX 严格公文段落内 `\n` 拆分为 `<w:br/>` 显式换行；渲染器版本升级为 `docx-2.0.3` / `pdf-2.0.2`，防止命中旧版 `report` 渲染缓存。
- **前端对话预览对齐公文标准并隔离聊天样式**（[theme.css](client/common/styles/theme.css)、[scripts.html](client/chat/partials/scripts.html)、[office-viewer.js](client/chat/office-viewer.js)、[office-viewer.css](client/chat/styles/base/office-viewer.css)、[render-office.js](client/chat/render-office.js)）：
  - 在 `theme.css` 新增 `--doc-paper-bg` / `--doc-paper-ink`，浅/深色主题均保持白纸黑字打印效果；
  - 复用 `official-writing-format.js` 的 `arrangeTitle` 与 `normalizeHeading`，标题后空 1 行，PDF 页码改为 `— 1 —`，公文表格独立使用 `.chat-office-doc-table` 类；
  - 桌面宽屏（`>= 900px`）按 1:1 A4 纸张（`210mm` 宽、`37mm 27mm 35mm 27mm` 页边距，PDF 底边 `30mm` 并留 `5mm` 防页码重叠）、二号（`22pt`）方正小标宋标题、三号（`16pt`）方正黑体一级/表头、方正楷体二级、方正仿宋正文与三四级标题/列表/表体（西文数字优先 `Times New Roman`）、固定 `28pt` 行距、首行缩进 `2em`、四号（`14pt`）宋体页码渲染，并隔离 `markdown.css` / `.table-container` 的圆角边框、灰底与列表 `::marker` 加粗穿透；移动端（`<= 720px`）保留相同字体族与字号/行距比例并自适应不溢出。

#### 对话界面大模型回复左对齐修复

- **消除回复容器多余水平内边距与透明边框**（[chat-ux-enhancements.css](client/chat/styles/base/chat-ux-enhancements.css)）：桌面端 `.message.assistant .message-content` 由 `padding: 6px var(--chat-reply-text-padding, 16px) 4px; border: 1px solid transparent;` 改为 `padding: 6px 0 4px; border: 0;`，移动端（`<= 720px`）改为 `padding: 4px 0 2px;`，使模型思考折叠条、正文、代码块与表格左侧与输入框左侧精确对齐（保持输入框内部 `textarea` 的文字内边距不变）。

#### 验证结果

- `npm run build:chat-css`：通过（已重建 `client/chat/chat.shell.css` 等 6 个样式包）；
- `npm run check:text`、`node scripts/check_chat_assets.js`、`node scripts/check_syntax.js`（3,141 个 JS 文件）与 `npx eslint`（本次修改的 11 个 JS 文件）：全部通过；
- 测试通过：`official-writing-format.test.js`、`chat-office.test.js`、`chat-application-tools.test.js`（16/16）、`code-preview-browser.test.js`（28/28），并经 Playwright 桌面/移动端截图复核公文预览排版与样式隔离；
- **未检查范围**：未执行全量 `npm test` / `npm run verify`，未在真实页面复核大模型回复左对齐截图及桌面端 Word/WPS 人工分页核对。

## [v0.10.12] - 2026-12-25

### PPT 对话预览对齐修复、画布就地文字编辑、检查项人工核验与历史只读查看器优化

围绕对话内 PPT 预览、PPT 制作工作台编辑体验、质量检查误报闭环与历史只读查看器，完成四项体验与功能修复。

#### 对话 PPT 预览区模板选择器对齐修复

- **修复水平居中偏移**（[presentation-viewer.css](client/chat/styles/base/presentation-viewer.css)）：`.chat-ppt-template-select` 继承了全局 `.form-input` 的 `margin-bottom: 15px` 和 `width: 100%`，导致「模板」标签相对下拉框视觉偏下。现显式补充 `width: auto` 与 `margin: 0`，使标签与下拉框在同一水平线上对齐。

#### PPT 制作画布就地编辑与右侧检查器布局优化

- **修复选中文字缩字并支持画布内直接编辑**（[presentation-editing.css](client/chat/styles/workspaces/apps/presentation-editing.css)、[apps-workbench-presentation-studio.js](client/chat/apps-workbench-presentation-studio.js)、[apps-workbench-presentation-editing.js](client/chat/apps-workbench-presentation-editing.js)、[apps-workbench-presentations.js](client/chat/apps-workbench-presentations.js)）：
  - 将 `.presentation-canvas-element.is-selected::after` 选中指示点移至元素框内（`right: 2px; bottom: 2px; width: 6px; height: 6px`），并在 `fitStageText` 中跳过正在编辑节点、结合 `Range` 测量真实内容高度，消除因伪元素撑大 `scrollHeight` 误触发字号缩小的问题；
  - 支持双击任意未锁定文本框或单击已选中的未锁定文本框（未拖拽）直接覆盖原位就地编辑（沿用原始渲染字号、字体、字重、颜色、行高与内边距），兼容中文输入法，实时同步右侧属性面板输入框，按 `Ctrl/Cmd+Enter`、`Escape` 或失焦提交保存。
- **优化「页面对象」下拉框布局**（[apps.html](client/chat/partials/workspaces/apps.html)、[presentation-editing.css](client/chat/styles/workspaces/apps/presentation-editing.css)、[apps-workbench-presentation-editing.js](client/chat/apps-workbench-presentation-editing.js)）：改为与检查器卡片风格一致的上下紧凑排布，重置全局 `.form-input` 的 `height: 54px` / `margin-bottom: 15px` / 大字号为 `height: 32px` / `margin: 0` / `0.76rem`，补齐深色模式配色，并将选项文案截断至 14 字（完整内容保留在 `title` 悬停提示中）。

#### 质量检查支持人工核验无误处理与恢复

- **后端目标摘要绑定与门禁保护**（[presentation-schema.js](server/services/presentations/presentation-schema.js)、[presentation-validation.js](server/services/presentations/presentation-validation.js)、[presentation-render-quality.js](server/services/presentations/presentation-render-quality.js)、[presentation-production-review.js](server/services/presentations/presentation-production-review.js)、[presentation-quality-tasks.js](server/services/presentations/presentation-quality-tasks.js)）：`metadata` 支持可选 `issueAcknowledgements`（无数据库表变更，空列表时不写入以兼容既有摘要）。各检查链路为问题补充 `key`、`targetDigest` 与 `dismissable`；已核验且目标未变更的可忽略问题移入 `acknowledgedIssues` 并从阻断/建议计数中扣除，**目标元素修改后自动失效并重新提示**；素材缺失、渲染损坏、导出核验失败、涉密信息及显式要求的视觉/Office 核验门禁不允许忽略。
- **前端检查面板与报告弹窗闭环**（[apps-workbench-presentation-design.js](client/chat/apps-workbench-presentation-design.js)、[presentation-controls.css](client/chat/styles/workspaces/apps/presentation-controls.css)）：问题卡片新增级别徽标、页码标签、对象预览、「定位」与「人工核验无误」（支持填写说明、保存失败自动回滚）；已核验项收纳于可折叠「已人工核验无误」分组并支持「恢复检查」；整稿交付检查报告弹窗同步支持「已核验」筛选、标记无误与恢复检查，补齐深色模式样式。

#### 历史演示文稿（只读）查看器重构

- **鉴权快照加载与令牌下载**（[apps-workbench-presentation-legacy-viewer.js](client/chat/apps-workbench-presentation-legacy-viewer.js)）：修复直接赋值 `<img src>` 导致 401 裂图的问题，改为通过 `apiFetch` 拉取 PNG Blob 转为 `blob:` URL 并在关闭弹窗时 `abort` 与回收；单页快照缺失或失败时显示占位提示；「下载原 PPTX」改为标准 `download-token` + `download?token=` 流程。
- **居中卡片网格与统一关闭按钮**（[presentation-controls.css](client/chat/styles/workspaces/apps/presentation-controls.css)）：重构为居中圆角弹窗（`min(1060px, calc(100vw - 40px))`），含只读徽标、提示栏、Hero 信息卡（状态/页数/任务编号/下载与归档）、`16:9` 响应式卡片网格与大图预览灯箱（支持上一页/下一页/方向键/`Esc`）；主弹窗与灯箱关闭按钮均统一使用全局红字红框样式 `btn-danger-outline workspace-modal-close`。

#### 验证结果

- `npm run build:chat-css`：通过（已重建 `client/chat/chat.shell.css` 与 `client/chat/chat.workspace.apps.css` 等产物）；
- `node scripts/check_syntax.js`（3,141 个 JS 文件）与 `node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）：通过；
- `npx eslint`（全部改动与新增 JS 文件）：0 错误、0 警告；
- 单元/浏览器/集成测试通过：`chat-presentation.test.js`（4/4，含模板标签与下拉框垂直居中对齐断言）、`presentation-production-review.test.js`（5/5，含摘要绑定/修改失效/硬性缺失不可忽略用例）、`presentation-design-client.test.js`（6/6，含人工核验/失败回滚/恢复检查用例）、`presentation-workbench-integration.test.js`（5/5）、新增 `presentation-editor-ux.test.js`（2/2，覆盖选中不缩字、就地编辑、对象下拉框布局、历史只读查看器网格/鉴权预览/灯箱/令牌下载）。
- **未检查范围**：未运行全量测试套件、`npm run typecheck` 及真实浏览器完整 PPT 工作台 E2E 规格。

## [v0.10.11] - 2026-12-25

### 恢复对话离线沙箱六种静态三维模型导出与 Chrome 94 兼容门禁

在保持「三维建模」独立应用与 `model-codecs/`（Draco/Meshopt）彻底下线的前提下，补齐普通对话离线 HTML 沙箱的六种未压缩静态三维模型导出能力，同步恢复系统提示词指引与 Chrome 94 语法/API 兼容门禁。

#### 静态三维模型导出与提示词恢复

- **新增轻量级模型校验模块**（[sandbox-model-validation.mjs](client/common/sandbox-model-validation.mjs)）：零 `modeling-3d` / `model-codecs/` 依赖，按需懒加载校验 `GLB`、`glTF`、`OBJ`、`STL`（ASCII/二进制）、`PLY`（ASCII/大小端二进制）、`USDZ`（复用 `sandbox-office.js` ZIP 目录边界检查）。限制单文件不超过 16 MiB、静态未压缩三角网格、顶点/三角面不超过 300,000、贴图边长不超过 8192；拒绝外部引用、压缩扩展、骨骼/动画、危险对象键、节点环路、越界索引、非有限坐标及超限预算，支持 `AbortSignal` 分片中断。
- **恢复沙箱导出链路**（[sandbox-delivery.js](client/common/sandbox-delivery.js)）：恢复 6 种 `model/*` MIME/扩展名、`string` / `ArrayBuffer` / MIME 归一化、超长文件名保留扩展名与 `AbortController` 中断校验，仍强制经宿主确认弹窗后下载。
- **同步对话系统提示词**（[chat-helpers.js](server/services/chat-helpers.js)）：恢复“仅导出模型，不含网格辅助线或相机”以及 `GLTFExporter` + `PivotExport.save` 6 种格式导出指引，不再引导已下线的“三维建模”应用。

#### Chrome 94 兼容门禁与验证结果

- **恢复精简版兼容扫描**（[check_sandbox_browser.js](scripts/check_sandbox_browser.js)、[package.json](package.json)）：扫描全部保留的 `client/common/sandbox-*.{js,mjs}`、`three/three.module.min.mjs`、`three-mesh-bvh/index.mjs`、`three-bvh-csg/index.mjs` 及核心 Three.js 插件的 Chrome 94 语法与禁用 API，并挂回 `npm run check:sandbox-vendor`。
- **测试补齐与实测**：
  - `npm run check:sandbox-vendor`：通过（56 个库、185 个文件摘要与许可；Chrome 94 兼容扫描 22 个文件通过）；
  - `eslint`（本次新增/修改 6 个 JS/MJS 文件）：0 错误、0 警告；
  - `tests/sandbox-offline-runtime.test.js`：**16 / 16** 通过（恢复 6 种格式校验/拒伪单测与提示词断言）；
  - `tests/code-preview-browser.test.js`：**28 / 28** 通过（新增真实 Chromium 内 Three.js `0.187.0` 导出 `GLB`/`glTF`/`OBJ`/`STL`/`PLY`/`USDZ` 及伪造 `.obj` 拦截用例，适配 `PLYExporter.parse` 回调接口）；
  - `npm run check:dead-exports`（448 / 558）、`node scripts/check_syntax.js`（3,140 个 JS 文件）、`npm run check:text`、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）全部通过。
- **剩余限制与未检查范围**：经典全局版 `client/common/vendor/sandbox/three-mesh-bvh/index.js:9536` 仍含既有的 `Object.hasOwn`（未改动 vendor 目录，ESM 版为 0 处）；仅支持未压缩静态三角网格导出（≤ 16 MiB），不支持已移除 `model-codecs/` 的 Draco/Meshopt 压缩模型。

## [v0.10.10] - 2026-12-25

### 安全下线「代码开发」应用、保留共享基础设施并收口旧桌面端心跳签名

在保证历史数据、审计记录、普通对话与通用智能体功能不受影响的前提下，完成「代码开发」（`code-workspace`）应用的安全下线与清理，同步修复旧环境变量兼容隐患并移除过渡期心跳签名兼容。

#### 数据库归档迁移与历史兼容

- **新增退役迁移**（[code-workspace-retirement.js](server/db/migrations/code-workspace-retirement.js)、[migrations/index.js](server/db/migrations/index.js)）：新增幂等迁移 `202612250002_code_workspace_retirement`，在 `SET LOCAL lock_timeout = '5s'` 下将 `workspace_authorization_policy`、`workspace_authorizations`、`workspace_memory_source_events` 归档重命名为 `archived_*`（含双表共存冲突保护与 `downPg` 还原），删除 `app_settings` 中 `app_enabled:code-workspace`，取消 `pending`/`claimed` 状态的 `local_workspace` 任务并清理对应授权记录。
- **保留历史迁移与审计列**：保留 4 个历史工作区迁移文件及 `sessions.workspace_project_binding`、`agent_runs.workspace_project_binding` 可空列；更新 `workspace-authorizations.js` 与 `common-recovery-workspace-authorizations.js` 的 `checkPg` 以兼容归档表与触发器。

#### 服务端、桌面端、容器与前端下线

- **移除专属模块与模板**：删除 `workspace-turns`、`local-workspace-connector-tools`、`workspace-*`、`agent-code-review-templates`、`server/skills/code-{audit,review}/`、桌面端 `desktop/local-workspace-automation.js`、`desktop/workspace-*.js`、`desktop/vscode/`、`docker/capability-workers/workspace-runner/` 以及专属前端模块与样式。`/api/agents/skills/import/tools` 返回 `templates: []`，`/api/agents/skills/import/templates/:id` 返回 HTTP `410`（`SKILL_TEMPLATE_RETIRED`）。
- **解耦共享链路与移除依赖**：解耦路由、智能体运行时、任务草案、长期记忆、本机连接器、打包与预检脚本；移除 `package.json` 与 `package-lock.json` 中的 `pyright`；清理新增死导出（`attachments.getOwnedActiveAttachmentById`、`agent-task-transactions.isConfirmedWorkspacePreview`、`agent-verification-context.workspaceEvidence`）并同步 `scripts/raw_sql_review.json`。
- **保留共享基础设施**：完整保留 `local_database`、`local_report_dir`、`local_browser`、`local_desktop_control`、通用代码预览/交付、终端与沙箱运行时、`web-local-helper`、桌面 `helper` 与 `#chat-workspace-view` 主聊天容器。

#### 对话与通用智能体兼容性修复及心跳收口

- **兼容已退役场景配置**（[agent-verification-policy.js](server/services/agent-verification-policy.js)）：`includesScene()` 新增 `RETIRED_SCENES`（`workspace_read_only`、`workspace`），避免旧环境配置残留历史场景名时静默禁用所有新对话与通用智能体的分级执行和核验恢复；纯退役值、空值及未知项仍保持 fail-closed。
- **历史代码开发任务只读保护**（[agent-runs.js](server/services/agent-runs.js)、[agent-run-detail.js](client/chat/agent-run-detail.js)）：为历史 `metadata.workspaceTurn` 任务标记 `legacyWorkspaceRetired: true`，详情页隐藏「并行委派」「重新运行」「从断点/检查点继续」及非回执核对类恢复按钮，保留 `review_receipt`（「核对外部回执」）用于审计核对。
- **移除 CSS BOM**：移除 `client/chat/styles/base/chat-task-execution.css` 文件头 UTF-8 BOM 并重建聊天样式包。
- **收口旧桌面端心跳验签兼容**（[agent-local-connector.js](server/services/agent-local-connector.js)）：确认全量同步升级桌面端后，`connectorHeartbeatPayload` 移除 `grants?.local_workspace?.automaticAuthorization` 验签拼接（`local_blender.renderCaps` 同步保持彻底清理），仅保留 `connector:${nonce}:${deviceId}`；`claimNextTask` 中 `AND grant_type <> 'local_workspace'` 防御过滤继续保留。

#### 升级说明与验证结果

- **升级提示**：升级部署需同步更新服务端与桌面客户端（旧桌面端若仍携带 `automaticAuthorization` 或 `renderCaps` 会导致心跳验签失败）。升级前请备份 PostgreSQL；用户电脑上的旧 `.pivot-worktrees/` 目录、VS Code 扩展 `pivot-local.pivot-worktree`、`~/.pivot/editor/*.json` 及本地 `local-authorizations.json` 旧条目需按需手动清理。
- **文档更新**：同步更新 `package.json`、`package-lock.json`、`README.md` 版本徽标、[DESIGN.md](docs/design/DESIGN.md)、[THIRD_PARTY_NOTICES.md](docs/licenses/THIRD_PARTY_NOTICES.md) 与 [使用帮助.md](使用帮助.md)。
- **验证结果**：
  - 全量 `npm run check`（25/25 门禁，含 `check:dead-exports` 448/558、`check_syntax` 3,138 JS、`check_chat_assets` 35 模板 / 99 样式）、`npm run typecheck`（0 错误）、`npm run lint`（0 错误，1 条既有无关警告）通过；
  - PostgreSQL 退役迁移在回滚事务内验证幂等归档、行数保留（`policy: 1, auth: 0, mem: 1`）、双表冲突保护、`checkPg` 兼容与 `downPg` 还原通过；
  - 定向单元/浏览器/PG 测试通过：`app-availability`（7/7）、`agent-provider-sse-harness`（21/21）、`agent-delivery-control-plane`（23/23）、`chat-task-and-apps-hardening`（3/3）、`chat-task-feed`（12/12）、`local-interactive-hardening`（9/9）、`local-interactive-chain`（1/1）、`long-term-memory-source-fingerprints`（4/4）、`personal-workbench`（16/16）、`chat-ux-enhancements`（13/13）、`tool-chain-quality-browser`（1/1）、`agent-task-drafts`（5/5）、`agent-task-transaction-ui`（6/6）、`desktop-local-mcp-connector` + `agent-local-connector-execution-grant`（10/10）、`agent-verification-recovery` 策略/兼容纯逻辑用例（5/5）、`code-workspace-retirement` 心跳收口用例（1/1）及 `code-workspace` / `modeling-3d` 路由 `404` 校验。
- **未检查范围**：未重跑全量仓库单元测试、Playwright E2E 全套规格、桌面端打包构建及真实上游模型联调。

## [v0.10.9] - 2026-12-25

### 彻底下线「三维建模」独立应用与本机 Blender 联动

鉴于三维建模独立应用在拓扑编辑、大场景资产管线及本机 Blender 联调链路上的维护成本与实际产品定位不匹配，本版本在保证数据安全与通用能力不受损的前提下，彻底下线「三维建模」独立应用、本机 Blender 联动与服务端 GPU 建模任务链路，同步精简仓库与离线包体积。

#### 服务端、桌面端与前端全面下线

- **移除三维建模应用与服务端链路**：删除 `modeling-3d` 路由、服务、仓储、资产/预览/导出/巡游接口、GPU Worker 与发布脚本，清理 `server/assets/film-v1/`（约 90 MB 内置影视模型素材）及本地忽略目录 `server/data/film-v1/`，移除 `MODELING_*` 相关环境变量与注册表项。
- **移除本机 Blender 联动**：删除桌面端 `desktop/local-blender.js`、`desktop/blender-runner.py`、`desktop/blender-still.js` 及连接器内的 Blender 命令分发，移除对话 `@blender` 工具入口与本机授权界面中的 Blender 选项。
- **精简前端工作台与离线沙箱编解码器**：删除 `client/chat/*modeling-3d*`、`client/common/sandbox-model-*`、`client/common/modeling-tour-mp4.mjs` 及离线沙箱 `model-codecs/`（`draco.mjs`、`meshopt.mjs`、`worker.mjs`、`solids.mjs`），并重编离线沙箱依赖包（`npm run build:sandbox-vendor`，56 个库 / 185 个文件 / 53.28 MiB）与聊天样式包（`npm run build:chat-css`）。
- **保留通用 3D 沙箱与静态模型导出能力**：普通对话与离线 HTML 代码预览沙箱继续保留通用 `Three.js`、`THREE_ADDONS`、`three-mesh-bvh` 与 `three-bvh-csg` 渲染能力；新增无建模应用依赖的轻量级校验模块 [sandbox-model-validation.mjs](client/common/sandbox-model-validation.mjs) 并接回 [sandbox-delivery.js](client/common/sandbox-delivery.js) 与 [chat-helpers.js](server/services/chat-helpers.js)，保留 `GLB`、`glTF`、`OBJ`、`STL`、`PLY`、`USDZ` 六种未压缩单文件静态三角网格导出（16 MiB 上限，经宿主确认下载，拒绝外部引用、压缩网格、越界索引与非有限坐标）；新增精简版 Chrome 94 兼容门禁 [check_sandbox_browser.js](scripts/check_sandbox_browser.js) 并挂回 `check:sandbox-vendor`。

#### 数据库退役迁移与升级说明

- **新增前向退役迁移**（[modeling-3d-retirement.js](server/db/migrations/modeling-3d-retirement.js)、[migrations/index.js](server/db/migrations/index.js)）：新增幂等迁移 `202612250001_modeling_3d_retirement`，直接执行 `DROP TABLE IF EXISTS ... CASCADE` 清理全部 8 张 `modeling_3d_*` 业务表，并同步清理关联的功能开关与本机连接器残留记录；旧历史迁移 [modeling-3d-scenes.js](server/db/migrations/modeling-3d-scenes.js) 与 [modeling-3d-resources.js](server/db/migrations/modeling-3d-resources.js) 保留无外部依赖的历史兼容形态以保障空库与旧库顺序迁移通过。
- **升级提示**：本次数据库迁移将不可逆删除历史 `modeling_3d_*` 表数据；如生产环境仍需归档旧三维建模记录，请在执行升级迁移前先完成对应表的数据库备份。

#### 文档同步与验证结果

- **文档与配置同步**：同步更新 `package.json`、`package-lock.json`、`README.md` 版本徽标，经 `npm run generate:config-docs` 重新生成 [.env.example](.env.example) 与 [docs/configuration-registry.md](docs/configuration-registry.md)，并在 [使用帮助.md](使用帮助.md) 移除三维建模与 Blender 章节。
- **验证结果**：
  - `npm run check`（全部 24 项门禁，含 `check:dead-exports`、`check:sandbox-vendor`、`check_syntax.js` 3,202 个文件、`check_chat_assets.js`、`check:pg-migrations` 272 个迁移）、`npm run lint`（0 错误，1 条既有无关警告）、`npm run typecheck`、`npm run check:test-locations`、`npm run check:katex-vendor` 全部通过；
  - PostgreSQL 隔离集成测试（含新增 [tests/modeling-3d-retirement.test.js](tests/modeling-3d-retirement.test.js) 等 15 个测试文件）：**138 / 138** 通过；
  - 浏览器与本机交互回归（`code-preview-browser.test.js`、`sandbox-offline-runtime.test.js` 含离线 HTML `Three.js` + `three-bvh-csg` 及六种静态三维模型导出校验与宿主确认下载实测；此前下线阶段已通过 `client-downloads-browser.test.js`、`chat-ux-enhancements.test.js`、`local-interactive-chain.test.js`）：`sandbox-offline-runtime.test.js` **16 / 16**、`code-preview-browser.test.js` **28 / 28** 通过；
  - `npm run check:sandbox-vendor`（56 个库 / 185 个文件摘要与许可 + Chrome 94 兼容扫描 22 个文件）通过。
- **未检查范围**：未重跑全量仓库单元测试及 Playwright 全套 E2E 规格，也未在真实桌面打包客户端中做人工界面点检。

## [v0.10.8] - 2026-12-25

### PPT 创建入口精简与可视化模板选择器、对话直出 PPT 深度优化及对话独立 PDF 直出

统一 PPT 制作入口并升级大纲模板选择交互，重做对话内直出 PPT 视觉与模板切换体验，彻底修复 Smart Layout 主题正文/章节槽位错位、思考块围栏误判、流式收尾重建与保存校验字段等缺陷，并复用既有 Document IR / PDF.js 链路新增普通对话独立 PDF 直出与真实分页成品预览。

#### PPT 工作台入口精简与选择器优化

- **修复新建弹窗叙事模式下拉框高度**（[presentations.css](client/chat/styles/workspaces/apps/presentations.css)）：将 `.presentation-ai-create-dialog .presentation-create-label > select.form-input` 高度统一收敛为 `33px`，消除「沟通与叙事模式」下拉框过高问题。
- **可视化文稿模板选择器**（[apps-workbench-presentation-delivery.js](client/chat/apps-workbench-presentation-delivery.js)、[presentation-controls.css](client/chat/styles/workspaces/apps/presentation-controls.css)）：将确认大纲弹窗 `#presentation-delivery-template` 升级为保留隐藏同步原生 `<select>` 的自定义选择器；修正取色来源为 `colors.background`、`primary`、`accent`、`text`，卡片内升级为微型幻灯片封面预览；桌面端采用 **5 列 × 2 行宽网格**（`<= 760px` 3 列，`<= 540px` 2 列），常规 10 套模板一屏总览无默认滚动条（超出视口时才动态启用滚动）；明确区分选中态（主题色边框与 `✓` 徽章）、悬停态与焦点态，补齐 `ArrowUp`/`ArrowDown`/`Escape`/外部点击交互及左右对齐与上下翻转。
- **合并精简重复创建入口**（[apps.html](client/chat/partials/workspaces/apps.html)、[apps-workbench-presentations.js](client/chat/apps-workbench-presentations.js)、[apps-workbench-presentation-creation.js](client/chat/apps-workbench-presentation-creation.js)）：从「更多创建与导入」移除与「智能制作 PPT」高度重叠的 `#presentation-create-standard-mode-btn`（「生成可编辑初稿」）及确认大纲弹窗内已不可达的 `#presentation-outline-fallback-btn` 与对应死代码；`openCreateModal()` 与 `creation.open()` 默认统一进入 `guided: true` 主流程（模板库「按此模板创建」仍携带初始模板，后端 `/ai/slides` 与 `/outlines/:planId/editable-draft` 保留兼容）。

#### 对话内直出 PPT 视觉重构与全链路缺陷修复

- **视觉重构与 10 套模板切换**（[render-presentation.js](client/chat/render-presentation.js)、[presentation-viewer.js](client/chat/presentation-viewer.js)、[presentation-viewer.css](client/chat/styles/base/presentation-viewer.css)）：重绘兜底 `draftView()`，封面/章节页采用深色沉浸光晕构图，内容页采用圆角投影卡片、编号徽章（4 条自动 2×2 双列）与中文避头尾/避孤字断行；顶栏接入 10 套内置模板切换器（入库前切换可实时重绘并请求后端重排，入库后隐藏并锁定文稿模板）；外框升级为立体圆角、居中胶囊翻页播放栏、左右分区操作栏与 `.is-error` 警示提示；清理 `sandbox()` 中旧版「原稿服务」表述。
- **修复 7 套 Smart Layout 主题正文与章节页 422 缺陷**（[presentation-design-content.js](server/services/presentations/presentation-design-content.js)、[hero.js](server/services/presentations/smart-layouts/hero.js)）：当存在 `body` 槽时排除 `caption` 脚注槽与 `design-section` 的 `section` 眉标槽，防止正文/章节说明误塞进 `32px`/`40~64px` 窄槽触发 `422 PRESENTATION_DESIGN_CAPACITY`；同时为全部 4 种 Smart Layout 章节版式变体补充 `body` 副标题槽（`height: 140`），与 3 套编辑风格模板对齐。
- **修复对话文稿解析、拆页、流式保活与状态同步**（[chat-document.js](server/services/presentations/chat-document.js)、[chat-document-source.js](server/services/chat-document-source.js)、[engine-streaming.js](client/chat/engine-streaming.js)、[render-presentation.js](client/chat/render-presentation.js)）：
  - `hasBlock()` 对齐代码块附注语言标签（如 `pivot-ppt json`），并跳过闭合的 `<thought|think|thinking>` 思考块（兼容 `</tag\s*>`），避免推理模型思考草稿中的未闭合围栏误伤正式 PPT 代码块；
  - `resolveChatPresentation()` 开启 `allowSplit: true` 避免超密页报错，统一经 `savedInfo()` 返回 `templateId`/`templateName`/`warnings`（含 `PRESENTATION_DOCUMENT_EXISTS` 并发分支），并在 `create: false` 返回 `previewSlides` 修复拆页后未保存预览的页数、标题与 `逐页文字` 错位；
  - `engine-streaming.js` 将 `[data-chat-ppt][data-code-pending="false"]` 纳入已完成交互卡片保活白名单，消除流式收尾与二次重绘时的卡片销毁闪烁；
  - 模板切换失败时回滚选择并保留上一份有效预览与 `templateVersion`；修复「编辑本页」保存校验提示误读 `item.severity` 的问题（改为正确的 `item.level`）；补充 `.chat-ppt[aria-busy="true"]` 指针及新建缩略图键盘锁定。

#### 普通对话新增独立 PDF 直出与真实分页预览

- **协议与渲染复用**（[chat-office.js](client/common/chat-office.js)、[chat-office-intent.js](server/services/chat-office-intent.js)、[chat-office-renditions.js](server/services/chat-office-renditions.js)）：新增 `'pivot-pdf': 'pdf'` 并复用 `docx` 的受控声明式块结构与校验上限，统一映射至报告类 `Document IR` 并走服务端唯一 `pdf-renderer.js`（`pdf-lib` + 内嵌中文字体），完整保留鉴权、`reply_revision`、`knowledge_evidence` 403 拦截与 CAS 去重；意图识别严格排除合并/拆分/旋转/提取/可搜索/OCR/压缩/加密/解密/水印/签章等 PDF 工具动作、多格式请求、摘要与问答。
- **即时分页版式预览与真实成品画布预览**（[office-viewer.js](client/chat/office-viewer.js)、[render-office.js](client/chat/render-office.js)、[office-viewer.css](client/chat/styles/base/office-viewer.css)）：抽出 `appendDocBlock()` 复用 Word 渲染，PDF 卡片按 `page_break` 即时展示带 `第 X / Y 页` 页脚的 A4 纸张卡片；新增 **「预览成品 PDF」 / 「返回版式预览」**，按需懒加载现有 `/chat/apps-workbench-pdf-preview.js`（`pdf.js`）以 `<canvas>` 分页预览服务端真实 PDF，与「下载 PDF」共享缓存 rendition。

#### 文档同步与验证结果

- **文档更新**：同步更新 `package.json`、`package-lock.json`、`README.md` 版本徽标、[DESIGN.md](docs/design/DESIGN.md) 与 [使用帮助.md](使用帮助.md)（本版无数据库迁移与部署配置变更）。
- **验证结果**：
  - `npm run build:chat-css`、`node scripts/check_chat_assets.js`（35 个模板片段，100 个样式导入）、`npm run check:safe-html` 与对应文件 `eslint`（0 错误、0 警告）全部通过；
  - PPT 入口精简与模板选择器：`tests/presentation-workbench-contract.test.js`、`tests/presentation-creation-client.test.js`、`tests/presentation-delivery.test.js`、`tests/presentation-template-catalog.test.js` 合计 **26 / 26** 通过；
  - 对话直出 PPT 与 Smart Layout 回归：`tests/chat-presentation.test.js`、`tests/presentation-design-upgrade.test.js`、`tests/presentation-template-catalog.test.js`、`tests/presentation-phase4-expansion.test.js` 合计 **26 / 26** 通过（含真实 Chromium + PostgreSQL 模板切换与 10 套模板实色对比度核验），另完成 10 套模板 × 13 类边界场景矩阵 **130 / 130** 通过（零 `422`、零 `caption`/`section` 槽位错放）；
  - 对话直出 Word / Excel / PDF：`tests/chat-office.test.js` **3 / 3** 通过（含真实 Chromium + `pdf-lib` CJK 字体自检 + `pdf.js` 真实双页成品预览与 `%PDF-` 文件下载）。
- **待跟进说明**：[presentation-storyline.spec.js](tests/e2e/presentation-storyline.spec.js) 与 [presentation-free-layout.spec.js](tests/e2e/presentation-free-layout.spec.js) 两条既有 Playwright E2E 规格仍引用已移除的旧入口按钮，后续运行 E2E 前需同步调整；本版未重跑全量仓库测试矩阵，亦未做人工截图目视核对。

## [v0.10.7] - 2026-12-25

### 对话内单次审批与离线绘图

- **直接绘图**　修复全局离线绘图因缺省高风险而反复提示前往工作流的问题。核对固定服务地址、全局归属、已发布版本和只读契约后，系统按中风险处理默认绘图工具。普通提问、`@绘图` 和基于前文的绘图请求沿用同一策略。个人登记和同名第三方服务不享受该默认分级。管理员强制审批、更高风险和停用设置继续生效。
- **对话内确认**　普通网页对话区分会话工具授权和单次执行审批。审批卡列出服务、工具标识、风险原因、关联账户及脱敏参数，支持键盘操作、窄屏显示和提交失败后重试。选择「允许本次执行」后，系统复核原参数、工具版本、连接和权限，继续原回复。拒绝、超时或审批失效时不执行该操作。单次审批有效期为 2 分钟。
- **调用与回执**　直接调用、模型规划、备用查询和查询后生成图表共用审批检查。重复确认只生效一次，批准后不重新规划。附加图表未获批准时保留已完成的查询。只有成功执行的工具进入「已使用工具」。本机操作、自动只读委托和工作流审批继续遵循各自授权范围。
- **风险展示与审计**　修复数字风险等级被误显示为低风险的问题。工具目录、契约详情和治理面板展示实际生效的风险与审批原因，保留原发布快照。运行记录区分审批决定与执行结果，汇总排除重复计数和已结束的对话审批。
- **思维导图预览**　兼容 Mermaid 的装饰性投影、零尺寸连线标签及 HTML 文字标签。移除指定投影，将支持的标签转换为纯 SVG 文字，保留脚本、外链和图形结构检查。成功后可直接预览并下载 SVG。

[使用帮助](使用帮助.md#指定工具和追问资料) · [审批设计](docs/design/DESIGN.md#普通对话中的工具审批) · [升级与回退](docs/生产环境离线部署.md#v0107-升级与回退)

## [v0.10.6] - 2026-12-25

### PPT 十大内置模板视觉体系重构、政企藏青蓝升级、渲染对齐修复与溢出/字号/条数自适应

彻底重构全部 10 套内置演示模板的视觉结构与装帧质感，将**政企正式**升级为庄重藏青蓝 + 礼制鎏金并使 10 套主题零色系重复；修复 SVG/PNG/PDF `verticalAlign` 缺失、旧版 `editorial` 图层泄露及模板预览未解析动态版式等底层缺陷，并完善溢出、字体/字号与条数自适应的实战兜底链路。

#### 十大模板视觉重构与色彩体系

- **7 套 Smart Layout 主题差异化重设计**（[themes/index.js](server/services/presentations/themes/index.js)、[smart-layouts/](server/services/presentations/smart-layouts/)）：为 `consulting-slate`、`dark-tech`、`swiss-editorial`、`data-journalism`、`emerald-esg`、`warm-narrative`、`cobalt-pitch` 分配 7 组互不重复的 `coverVariant` + `layoutStyle`，涵盖封面构图、页眉装饰、卡片圆角/描边、底部解读带（`data-journalism`）与实心高对比解读卡（`cobalt-pitch`），全部装饰圆/环严格收敛于 `16:9`/`4:3` 画幅内并通过 WCAG 4.5:1 对比度检查；`consulting-slate` 调整为建筑石墨灰 `#263238` + 翡翠青 `#0F766E` 消除蓝系撞色；缩略图预览 [presentation-template-preview.js](client/chat/presentation-template-preview.js) 补齐 `ellipse`、`opacity`、`radius`、`stroke` 支持。
- **3 套编辑风格模板深度精修**（[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)、[presentation-editorial-layout.js](server/services/presentations/presentation-editorial-layout.js)）：`executive-clean`（咨询式简报）引入 `subtle-grid`、建筑阶梯右侧封面与双色细描边卡片；`institutional-report`（政企正式）全面升级为**政务藏青蓝 `#163A6E` + 礼制鎏金 `#C59B4F`**（含对应深午夜蓝深色模式），配备双层鎏金内框封面与红蓝金秩序页眉；`learning-studio`（培训讲解）引入 `dot-matrix`/`corner-arcs`、实色胶囊徽章、双层圆角封面卡（消除副标题断行）与底部进度圆点；全部半透明徽章改为实色 `primary` + 强调细边保证换底可读性。

#### 底层根因修复与对齐精修

- **SVG/PNG/PDF 补齐 `verticalAlign` 垂直居中**（[presentation-renderer.js](server/services/presentations/presentation-renderer.js)）：`slideSvg` 与 `drawPdfText` 此前忽略 `middle`/`bottom` 对齐（仅 PPTX 生效），导致胶囊、按钮、徽章、金字塔/漏斗层与 `◈` 图标贴顶错行；现与 PPTX 行为完全一致，同步更新视觉回归基准 [presentation-template-visual-baselines.json](tests/fixtures/presentation-template-visual-baselines.json)。
- **移除旧版 `editorial` 字段泄露**（[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js)、[presentation-design-layout.js](server/services/presentations/presentation-design-layout.js)）：阻止 `resolveEditorialLayout` 向 7 套 Smart Layout 卡片页误注入重复 `01` 与白色横线，并防止深色适配误覆写模板。
- **动态布局内边距与预览解析修复**（[presentation-design-layout.js](server/services/presentations/presentation-design-layout.js)、[presentation-catalog-preview.js](server/services/presentations/presentation-catalog-preview.js)）：修复 Smart Layout 重排时清除卡片 `22px`/`18px` 左右内边距的问题；`buildLayoutExample` 改为先调用 `resolveDesignLayout` 再生成示例元素，解决模板库预览中目录页错位、右侧空列及多卡折叠问题。
- **逐页对齐与排版精修**：修复 `executive-clean` / `institutional-report` / `learning-studio` 三套目录页 `01–08` 编号与行高居中、`numbered-list` 编号方块垂直居中、`icon-pillars` 实心编号徽章、`swiss-editorial` 封面重叠、`timeline_axis` 齐边、`quote` 与 `process`/`two-column` 字号防孤字。

#### 溢出、字体字号与多条数自适应策略

- **字体配对与中文避头尾**（[presentation-design-content.js](server/services/presentations/presentation-design-content.js)、[presentation-text-metrics.js](server/services/presentations/presentation-text-metrics.js)）：`title`/`quote`/`value*` 使用 `theme.fonts.heading`，非 Office 预览模式补齐闭标点跟随规则消除行首孤立标点。
- **分级字号拟合**（[presentation-text-metrics.js](server/services/presentations/presentation-text-metrics.js)）：KPI 大数字单行自动缩字（下限 `22px`）；紧凑槽位（`grid-cards`、`icon-pillars`、`matrix-2x2`、`label*`、`caption` 等）尊重原设计字号不再强行放大至 `24px`；标准正文先缩字至首选下限，再轻微收紧行距（`1.28`→`1.24`），最后按版式语义下探应急下限（标准三栏/双栏保持 `≥22px`，超密优先降级/拆页）；编辑风格 `title-content` 5–8 条自动收敛字号与行距。
- **5 级不丢字溢出兜底与智能升/降格**（[presentation-design-compiler.js](server/services/presentations/presentation-design-compiler.js)、[presentation-design-content.js](server/services/presentations/presentation-design-content.js)、[presentation-design-layout.js](server/services/presentations/presentation-design-layout.js)）：支持 `three-card` 遇 4–6 条简短要点（总字数 ≤180）自动升格 `grid-cards`、单条退回 `title-content`；`preSplitOversizedSlide` 覆盖 `points > 8` 与 `left/right > 8`；采用商+余数均衡分配槽位杜绝尾部空卡；Smart Layout 动态隐藏超出条数的幽灵卡片（4 格 `grid-cards` 自动重排 2×2）；3 套编辑风格模板动态支持 4 项 KPI 指标不丢失第 4 项。

#### 验证结果

- **全量仓库门禁与静态检查**：`npm run check`（**25 / 25** 项子门禁）、`npm run typecheck`（**0 错误**）、`npm run lint`（**0 错误**，PPT 模块 **0 警告**）全部通过。
- **PPTX 导出矩阵**：`node scripts/verify_presentation_office_matrix.js` → **12 / 12 份文稿、312 / 312 组合全部通过（0 问题）**。
- **全部 37 个 PPT 测试文件**：首次全跑 **236 / 238 通过**（仅 `tests/presentation-workbench-integration.test.js` 两处断言误选新增的锁定装饰标签 `cover_chip_lbl`，且末尾多库并发清理触发一次 PG 共享内存报错）；修正选择器为 `!element.locked` 后单独复跑该文件 **5 / 5 全部通过**（ESLint 0 错误/警告）。
- **视觉复核**：渲染并逐张目视复核 10 套模板封面、三栏、目录、图表、总结、流程、指标及 6 张压力测试图（2 卡去空卡、5 项升格多格、4 格 2×2、长 KPI 单行、政企 4 指标、ESG 2 卡圆点对齐）。

## [v0.10.5] - 2026-12-25

### PPT 应用前端界面与模板页面名称全面中文化

将 PPT 专业应用面向用户的前端界面、下拉选项、状态提示以及全部内置模板的页面版式名称、母版名称与分类标签统一为中文，并补充自动化中文化守卫测试。

#### 主要改动

- **内置模板页面名称、母版与标签全面中文化**：[presentation-editorial-templates.js](server/services/presentations/presentation-editorial-templates.js) 将 7 套专业主题（`consulting-slate`、`dark-tech`、`swiss-editorial`、`data-journalism`、`emerald-esg`、`warm-narrative`、`cobalt-pitch`）中全部 **26 套版式名称**由英文 ID 映射为中文页面名称（`封面页`、`标题与正文`、`四象限矩阵`、`收尾行动页` 等），并将主题分类标签统一为中文（`商务汇报`、`科技发布`、`叙事设计`、`数据洞察`、`可持续发展`、`专业版式`）；[presentation-templates.js](server/services/presentations/presentation-templates.js) 移除森林绿模板装饰文案中的英文残余（`专题简报 · BRIEFING` → `专题简报`，`CHAPTER 专题章节` → `专题章节`）；[presentation-template-catalog.js](server/services/presentations/presentation-template-catalog.js) 去除引擎提示文案中的技术英文词。
- **前端版式展示统一中文化兜底**：[apps-workbench-presentations-templates.js](client/chat/apps-workbench-presentations-templates.js) 新增 `localizeLayoutDisplayName` 并升级 `presentationLayoutLabel`，兼容内置版式 ID 及常见外部导入英文母版名称（`Title Slide`、`Title and Content`、`Section Header`、`Two Content`、`Comparison`、`Title Only`、`Blank`、`Content with Caption`、`Picture with Caption`、`Slide Layout N` 等）；同步接入 [apps-workbench-presentations-presenter.js](client/chat/apps-workbench-presentations-presenter.js)（同时中文化推荐图表类型与智能体产物类型标签）、[presentation-template-preview.js](client/chat/presentation-template-preview.js) 与 [apps-workbench-presentation-creation.js](client/chat/apps-workbench-presentation-creation.js)。
- **前端面板、弹窗与提示文案全面中文化**：[apps.html](client/chat/partials/workspaces/apps.html) 统一中文化演示者模式、输出语言、动画时长（毫秒）、最小字号（磅）、智能体产物入口、标准可编辑演示文稿及受控素材库引用等文案；[apps-workbench-presentation-design.js](client/chat/apps-workbench-presentation-design.js) 中文化拼图审稿标题、AI 拼图建议动作与强调底色标签、`办公软件渲染核验` 与字号单位（`磅`）；[apps-workbench-presentation-catalog.js](client/chat/apps-workbench-presentation-catalog.js) 移除已退役的 `PPT Master` 空白分类页签与旧说明；[apps-workbench-presentation-storyline.js](client/chat/apps-workbench-presentation-storyline.js)、[apps-workbench-presentation-delivery.js](client/chat/apps-workbench-presentation-delivery.js)、[apps-workbench-presentation-legacy-viewer.js](client/chat/apps-workbench-presentation-legacy-viewer.js) 与 [apps-workbench-presentation-data-editor.js](client/chat/apps-workbench-presentation-data-editor.js) 将 `P1` 改为 `第 1 页`、清理剩余技术英文词并中文化历史任务状态与图表选项校验提示。
- **自动化守卫测试**：[presentation-phase4-expansion.test.js](tests/presentation-phase4-expansion.test.js) 新增用例校验全部 12 套内置模板的名称、母版名称、全部页面版式名称与分类标签均包含中文且不含技术词。

#### 验证结果

- **单元与契约测试**：通过 6 个 PPT 测试文件（`presentation-phase4-expansion`、`presentation-template-catalog`、`presentation-workbench`、`presentation-workbench-contract`、`presentation-creation-client`、`presentation-delivery`）共 **78 / 78 项全部通过**。
- **Playwright Chromium 浏览器端 E2E**：通过 `presentation-basic`、`presentation-storyline`、`presentation-template-catalog` 共 **7 / 7 项全部通过**。
- **仓库门禁与静态检查**：通过 `npm run check:governance`、`npm run check:standards`（含 raw SQL）、`npm run check:safe-html`、`node scripts/check_chat_assets.js` 与 `npm run lint`（0 错误、PPT 模块 0 警告）。

## [v0.10.4] - 2026-12-25

### 新一代专业 PPT 改造全量清零收尾、AI 拼图审稿闭环与全量浏览器 E2E 回归

完成《Pivot 新一代专业 PPT 可执行改造方案》（v4.3）最后 4 项代码微缺口与真实 SVG 矢量图标跨端统一渲染，修复 Playwright 实跑检出的弹窗焦点循环缺陷，并通过全部 11 个 PPT/应用服务 Playwright Chromium E2E 规格与全量 25 项仓库门禁。

#### 核心优化与闭环补全

- **智能编译降级与 IR 1.1 完整透传**：[presentation-design-compiler.js](server/services/presentations/presentation-design-compiler.js) 复用已构造的 `fontkit` `metrics`，在多栏/卡片版式超密溢出时优先尝试平滑降级为 `title-content` 再拆页，并升级 `designSkillVersion` 至 `3.0.0`；[presentation-design-content.js](server/services/presentations/presentation-design-content.js) 完整透传 `evidenceBadge`、`emphasis`、`background`（含纹样）与 `iconHints`/`iconId` 并同步 `3.0.0`。
- **导出快照计划核验加固**：[presentation-export-service.js](server/services/presentations/presentation-export-service.js) 在正式核准导出时向 `presentation_exports.checks_json` 固化 `planId` 与 `planDigest`；[presentation-approved-delivery.js](server/services/presentations/presentation-approved-delivery.js) 的 `assertDownloadAccess` 优先校验导出记录自带的快照计划，不再依赖文稿后续可变的 `generation_json.native`。
- **Contact Sheet AI 一次视觉审稿与重编译闭环**：[presentation-contact-sheet.js](server/services/presentations/presentation-contact-sheet.js) 新增 `reviewContactSheetWithModel`（调用视觉模型返回最多 8 条受控 `VisualReviewPatch`）与 `recompileContactSheetContent`（`switch_layout` / `split_page` 真实执行模板坐标重排，`toggle_emphasis` 同步刷新主题强调底色与 WCAG 文本对比度，`split_page` 兼容编译后 IR 文本拆分）；[presentation-design.js](server/routes/apps/presentation-design.js) 新增 `POST /apps/presentations/:id/contact-sheet/review` 并在 `/contact-sheet/patches` 执行重编译；[apps-workbench-presentation-design.js](client/chat/apps-workbench-presentation-design.js) 拼图审稿弹窗新增「生成 AI 拼图建议」、逐条应用与一键「应用全部建议」。
- **画布与远程投屏真实 SVG 矢量图标渲染**：[presentation-design.js](server/routes/apps/presentation-design.js) 与 [presentation-remote.js](server/routes/apps/presentation-remote.js) 分别提供只读图标路径目录 `GET /apps/presentations/icons` 与 `GET /apps/presentations/remote/icons`；[apps-workbench-presentation-canvas.js](client/chat/apps-workbench-presentation-canvas.js) 与 [presentation-display.js](client/presentation-display.js) 通过安全白名单 `DOMParser` + `createElementNS` 渲染真实 SVG 矢量图标路径，与 SVG/PDF/PPTX 导出完全一致。
- **可访问性焦点循环修复与 E2E 回归适配**：修复 [apps-workbench-presentation-creation-dialog.js](client/chat/apps-workbench-presentation-creation-dialog.js) 在清理旧脚本后缺失 `trapDialogFocus` 导致的 `#presentation-create-modal` `Tab`/`Shift+Tab` 焦点逃逸缺陷；同步更新 [presentation-template-catalog.spec.js](tests/e2e/presentation-template-catalog.spec.js)（10 套推荐主题、0 旧引擎模板与纯 Node 主题窄屏预览）与 [presentation-service-fallback.spec.js](tests/e2e/presentation-service-fallback.spec.js)（纯 Node 交付与 `/outlines/:id/editable-draft` 回归）。

#### 验证结果

- **Playwright Chromium 浏览器端 E2E 实跑**：全部 **11 个** PPT 及应用服务 E2E 规格（`application-services-settings`、`presentation-basic`、`presentation-delivery`、`presentation-storyline`、`presentation-studio`、`analysis-presentation`、`presentation-design-workflow`、`presentation-free-layout`、`presentation-service-fallback`、`presentation-template-catalog`、`presentation-usability`）共 **22 / 22 项全部通过**。
- **单元、HTTP 与 PostgreSQL 集成测试**：全部 **43 个**测试文件（含新增编译器降级/IR 1.1 透传与 Contact Sheet AI 审稿重编译测试）共 **267 / 267 项全部通过**。
- **仓库门禁与静态检查**：全量 `npm run check`（25/25 子门禁）、`npm run typecheck`（0 错误）与 `npm run lint`（0 错误、PPT 模块 0 警告）全部通过。

## [v0.10.3] - 2026-12-24

### 新一代专业 PPT 改造（第四阶段）：高阶扩展、拼图审稿与通用发布解耦

完成《Pivot 新一代专业 PPT 可执行改造方案》（v4.3）第四阶段，扩展至 10 套主题、26 套相对网格版式、400 个 MIT 商业图标、雷达图与可选拼图审稿补丁，并完成通用 Worker 发布工具抽离、`Dockerfile` 与预检脚本解绑及部署文档退役标注。

#### 高阶视觉扩展与审稿闭环

- **主题与版式扩展**：`server/services/presentations/themes/index.js` 扩展至 10 套 WCAG 守护精品主题（新增 `data-journalism`、`emerald-esg`、`warm-narrative`、`cobalt-pitch`）；`smart-layouts/` 扩展至 26 套相对网格版式（新增 `numbered-list`、`icon-pillars`、`kpi-chart-split`、`matrix-2x2`、`pyramid-layers`、`funnel-cycle`），全部支持 `16:9` 与 `4:3`。
- **图标、图表与图示扩展**：`scripts/extract_presentation_icons.js --extended` 扩展 `server/assets/presentation-icons/icons.json` 至 **400 个 MIT 商业图标**；`presentation-schema.js`、`presentation-graphics.js`、`apps-workbench-presentation-data-editor.js`（含柱形方向与堆叠可视化控件）与 `agent-tools-presentations.js` 同步支持 `radar` 雷达图并通过 `verifyPptxExport` 回读；`DIAGRAM_TYPES` 扩展新增 `pyramid`（金字塔）、`funnel`（漏斗）、`matrix`（矩阵）三类图示，打通 SVG/PDF/原生 PPTX 导出与编辑器面板。
- **Contact Sheet 拼图审稿全链路闭环**：新增 `server/services/presentations/presentation-contact-sheet.js`，在 `server/routes/apps/presentation-design.js` 接入 `GET /apps/presentations/:id/contact-sheet` 与 `POST /apps/presentations/:id/contact-sheet/patches`（严格限制 `switch_layout` / `split_page` / `shorten_copy` / `toggle_emphasis` 4 类结构化补丁动作），并在前端 AI 辅助面板（`client/chat/partials/workspaces/apps.html`、`client/chat/apps-workbench-presentation-design.js`、`presentation-controls.css`）上线「拼图审稿」弹窗与补丁即时应用刷新闭环。

#### 旧容器彻底下线、通用工具抽离与测试迁移

- **保护 Agent 工作区镜像导出**：抽离纯通用模块 `scripts/lib/worker_release.js`（仅保留 `run` / `sign`）与 `scripts/lib/worker_image_identity.py`，同步更新 `scripts/export_workspace_worker.js` 与 `tests/workspace-release.test.js`。
- **物理清理全部旧 PPT-Master 组件与遗留别名**：彻底删除 `docker/ppt-master/`、`docker-compose.ppt-master.yml`、`config/ppt-master-{engine,templates}.json`、`server/services/presentations/master/`、`server/routes/presentation-master-settings.js`、`server/repositories/{presentation-master-settings,presentation-engine-deployment,presentation-master-workspace-cleanup}.js`、`client/chat/{apps-workbench-presentation-master*,ppt-master-settings}.js`、`presentation-master.css` 及全部 10+ 旧发布/部署/核验脚本与夹具；移除 `server/routes/apps/presentation-outlines.js` 中的过渡期 `/apps/presentations/master/outlines` 别名；同步清理 `Dockerfile`、`package.json`、`server/routes/settings.js`、`server/services/maintenance.js`、`server/config/env-registry.js`、`.env.example`、`docs/configuration-registry.md`、`agent-tools-{presentations,artifacts}.js`、`agent-tool-capabilities.js`、`agent-dag-utils.js`、`admin-extra-modals.html`、`application-services-settings.js`、`admin.js`、`apps.css`、`使用帮助.md` 与现行部署文档，并在 `audit-center.js` / `stats-monitor-utils.js` 将历史路由标签显式标注为「历史/已退役」（保留 `repositories/presentation-master-{tasks,renditions}.js` 与 `tool-tasks.js` 历史只读下载/归档/删除护栏）；同步更新 `apps-workbench-presentations-templates.js` 导入提示上限文案至 `64 MiB`。
- **深度缺陷修复与受影响测试全量迁移**：修复 `presentation-service.js` 漏导出 `assertPresentationEditor`（导致 `POST /apps/presentations/ai/rewrite` 500）、`presentation-quality-tasks.js` 与 `presentation-storyline.js` 中 `tenant_id` 参数类型转换（`?::bigint` + 企业多租户 fail-closed 与单租户历史 `NULL` 兼容）、`presentation-blueprint.js` 未 `await` 的 `onProgress` 回调与 11 处未使用函数 ESLint 警告；更新 `scripts/raw_sql_review.json` 基线；删除纯旧容器/部署单元与 E2E 测试（含 19 个 `presentation-master*.test.js`、`tests/ppt_deployment/`、`tests/ppt_service/` 等），将 `presentation-outline-production.test.js` 改写为 `outline/` 纯函数单测，并同步适配 `presentation-workbench.test.js`、`presentation-delivery.test.js`、`presentation-storyline.test.js`、`presentation-template-catalog.test.js`、`presentation-workbench-contract.test.js`、`presentation-creation-client.test.js`、`personal-workbench-navigation.test.js`、`test-environment.test.js` 与受影响 E2E 用例。

#### 验证结果

- 通过全量 **43 个** PPT 及关联测试文件（全部 39 个 `tests/*presentation*.test.js` + `personal-workbench.test.js` + `personal-workbench-navigation.test.js` + `test-environment.test.js` + `workspace-release.test.js`，共 **265 项用例 265/265 全部通过，0 失败**）、`scripts/verify_presentation_office_matrix.js`（6 主题 × 2 画幅 × 26 版式 = 312 组合原生 PPTX 导出与回读 100% 通过）、52.05 MB 真实 PPTX Worker 192MB 内存压测（587ms，零 OOM）及 30 页带纹样离线 HTML 体积预算验收（0.08 MB）。
- 通过全量 `npm run check`（全部 25 项子门禁 100% 通过，含 `check:governance`、`check:standards`、`check:no-new-raw-sql`、`check:async_db_calls`、`check:dead-exports`、`check:env-example`、`check:config-registry`、`check_syntax.js`、`check_chat_assets.js` 等）、`npm run typecheck`（0 错误）与 `npm run lint`（0 错误、PPT 模块 0 警告）。
- 仍需发版前人工/实机补充的外部验收项：Electron 桌面端中文字体实机渲染检查、Windows PowerPoint / WPS 手工打开视觉验收，以及真实云端/自部署模型 12–15 页端到端分档耗时基准。

## [v0.10.2] - 2026-12-24

### 新一代专业 PPT 改造（第三阶段）：深度策划流水线与节奏引擎

完成《Pivot 新一代专业 PPT 可执行改造方案》（v4.3）第三阶段，引入五套沟通模式、整稿节奏规划器与受控并发逐页填槽流水线，支持草稿期非阻断证据徽标与单页独立重试。

#### 新增能力与优化

- **深度策划蓝图（`presentation-blueprint.js`）**：内置 5 套沟通模式（`briefing` 简明汇报、`pyramid` 结论先行、`narrative` 故事推进、`showcase` 发布展示、`instructional` 培训讲解），自动生成整稿核心脉络摘要、章节分段与受控并发逐页填槽执行器（默认 1 路适配自部署单卡模型，可配置 1–8 路）。
- **节奏规划器（`presentation-rhythm-planner.js`）**：自动消除连续 3 页相同版式；6 页及以上文稿自动保障视觉锚点页；长稿每 4–5 页插入强调变化。
- **主链路全面接线**：将 `presentation-blueprint.js` 与 `presentation-rhythm-planner.js` 接入 `presentation-ai.js`、`presentation-outline-generation.js`、`presentation-generation-coverage.js`（`generateRosterPages` 通过 `fillBlueprintSlides` 调度多批次受控并发、串行化批次持久化并透传 `AbortSignal`）与 `agent-tools-presentations.js`（`presentation.create` 支持 `communicationMode` 并自动执行节奏与证据徽标生成，`presentation.master` 正式下线）；`runtime-settings-defs.js` 的 `pptPageConcurrency` 切换至 `PIVOT_PPT_PIPELINE_CONCURRENCY` 并接入 `readBlueprintConcurrency`；前端新建弹窗新增「沟通与叙事模式」选择器。
- **弹性重试、取消与草稿徽标**：支持单页失败指数退避重试、`AbortSignal` 即时取消传播，以及草稿期非阻断 `evidenceBadge`（`verified` / `partial` / `user_asserted`）；同步更新 `presentation-design-skill.js` 至 `3.0.0`。

#### 验证结果

- 通过 `tests/presentation-phase3-blueprint.test.js`（3 项：5 沟通模式与节奏 anti-streak/锚点页、并发填槽与单页重试、AbortSignal 取消）。

## [v0.10.1] - 2026-12-24

### 新一代专业 PPT 改造（第二阶段）：MVP 视觉跃迁与 IR 1.1 契约闭环

完成《Pivot 新一代专业 PPT 可执行改造方案》（v4.3）第二阶段，构建纯 Node.js 相对网格 Smart Layout、统一设计令牌主题库、商业矢量图标库、受控背景纹样与 IR 1.1 跨模块核验闭环。

#### 视觉体系与跨模块闭环

- **主题与统一门面**：新建 `server/services/presentations/themes/index.js`（6 套精品主题：`executive-clean`、`institutional-report`、`learning-studio`、`consulting-slate`、`dark-tech`、`swiss-editorial`），内置 WCAG 对比度守护（正文 `>= 4.5:1`、hero `>= 4.5:1`）；保留 `presentation-templates.js` 唯一门面与历史主题兼容。
- **图标资产与许可治理**：新建 `scripts/extract_presentation_icons.js`（显式校验源包 MIT/ISC 许可）提取 120 个商业高频矢量图标至单一文件 `server/assets/presentation-icons/icons.json`，更新 `docs/licenses/THIRD_PARTY_NOTICES.md`；新建 `presentation-icons.js`（SVG 内联矢量、PPTX/PDF 4× 高 DPI `192px` 透明 PNG `pivotTemplate_icon_*`）。
- **受控背景纹样**：新建 `presentation-patterns.js`（6 种纹样，强制 `opacity <= 0.08`）；PPTX 导出通过 `sharp` 将底色/背景图与纹样预合成为 24-bit 不透明 RGB PNG（`.flatten().removeAlpha()`），规避 `pptxgenjs@4.0.1` 丢弃 `<a:solidFill>` 缺陷；SVG/HTML 复用轻量 `<pattern>` 定义。
- **三端渲染与编辑器/投屏视觉闭环**：`presentation-renderer.js` 为 `renderPdf()` 补齐 `element.iconId` 高 DPI 图标渲染并用 `presentation-icons.js` 统一替代旧内联 `SVG_VECTOR_ICONS`；`presentation-design-layout.js` 接入 `smart-layouts/grid.js` 相对网格；编辑器画布（`apps-workbench-presentation-canvas.js`、`apps-workbench-presentations.js`）、远程投屏（`presentation-display.js`）与离线网页（`presentation-html.js`）同步支持 `background.pattern`、`image.scrim`、`iconId` 与 `evidenceBadge` 渲染与校验；扩展 `scripts/verify_presentation_office_matrix.js` 覆盖 6 主题 × 2 画幅 × 26 版式全量 PPTX 导出与回读。
- **IR 1.1 与校验同步**：`presentation-schema.js` 保持 `bar` 为竖向柱状图，新增 `doughnut`、`barOrientation: 'horizontal'`、`stacked`、`image.scrim`、`element.iconId`、`background.pattern` 与 `evidenceBadge`；同步更新 `presentation-graphics.js`、`apps-workbench-presentation-data-editor.js`、`presentation-pptx-charts.js`（补齐 `<c:barDir>` / `<c:grouping>` 校验）、`presentation-pptx-inspector.js`（放行白名单 `pivotTemplate_icon_*`）、`presentation-approved-delivery.js`、`presentation-outline-layout.js`、`presentation-design-content.js`（修复 `4:3` 图解硬编码、`metrics` 扩容至 4、读取实际 `aspectRatio`）与 `agent-tools-presentations.js`。

#### 验证结果

- 通过 `tests/presentation-phase2-visual.test.js`（6 项：6 主题 WCAG 对比度、120 图标 PNG 栅格化、不透明深色背景预合成、全版式 16:9/4:3 无越界、IR 1.1 环形/水平堆积柱形/纹样/`iconId`/`scrim` 导出核验、30 页带纹样 HTML 体积远低于 48MB）。
- 通过 `tests/presentation-template-catalog.test.js` 与 `tests/presentation-graphics.test.js`。

## [v0.10.0] - 2026-12-24

### 新一代专业 PPT 改造（第一阶段）：地基止血、全链路解耦与纯 Node 兜底

根据《Pivot 新一代专业 PPT 可执行改造方案》（v4.3）完成重大架构改造第一阶段，全面解除 `outline/`、`legacy/`、`native/` 与模板目录对 `master/runtime` 容器运行时的依赖，停用全部旧版写入口，保留纯 Node.js + CAS 历史只读下载与归档删除能力，并集中修复核心数据契约、渲染导出、模板导入与协作权限问题。

#### 架构解耦与旧入口停用

- **统一错误契约**：新增 `server/services/presentations/presentation-errors.js`，集中提供 `presentationError` 与兼容旧参数顺序的 `pptError`，`native/` 目录全部 6 个文件与 `server/routes/apps/presentation-native.js`、`server/services/presentations/presentation-template-catalog.js` 均已脱离 `master/runtime` 与 `master/deployment`。
- **大纲与核验链独立**：新建 `server/services/presentations/outline/`（迁出 10 个大纲与导出核验模块并新增 `value-match.js`），将模板目录与已确认大纲路由独立至 `server/routes/apps/presentation-outlines.js`；前端 `apps-workbench-presentation-outline-production.js` 切换至 `/api/apps/presentations/outlines`（过渡期保留旧别名）。
- **历史产物纯 Node + CAS 兜底**：新建 `server/services/presentations/legacy/`（`completed-source.js`、`draft-list.js`、`library-documents.js`、`read-only-tasks.js`），`presentation-master.js` 全面脱离 `master/tasks` 并仅保留只读查询/已存快照/归档删除（全部旧写与重渲染路由返回 `410`）；解除 `presentation-master-tasks.js` 与 `presentation-native.js` 对 `presentation-engine-deployment` 表锁的依赖；`personal-workbench.js` 与 `agent-artifacts.js` 联动过滤已彻底删除（purged）的历史记录；新增前端轻量只读查看器 `client/chat/apps-workbench-presentation-legacy-viewer.js`，并同步更新文稿库、个人工作台与对话产物卡点击入口；前端下线旧 PPT-Master/原生导入入口与轮询并修复标题输入撤销栈防抖、空宽高/透明度守卫、`ResizeObserver` 防抖销毁及图示非法编辑不入撤销栈等 4 项编辑器缺陷。
- **CAS 引用计数安全递减**：`purgeDraftLibrary` 与 `presentation-native.purge` 改为在同一事务内锁定记录、下线 `agent_artifact_renditions`（`status = 'deleted'`）并仅在 `ref_count > 0` 时安全递减 CAS 引用计数。
- **旧写入口停用与限流**：`POST /apps/presentations/master/tasks`、`POST /apps/presentations/master/outlines/:planId/produce`、`POST /apps/presentations/native/jobs`、`POST /apps/presentations/native/documents/:id/ai/page-revision` 及历史原稿新建远程投屏统一返回 `410`；单页候选 `start` 动作改为停用并导向本地版式切换；远程演示公开读取路由拆分为 `server/routes/apps/presentation-remote.js` 并增加限流保护。

#### 核心缺陷修复与安全加固

- **Schema 与焦点裁剪**：修复 `normalizeNumber` 将 `null` / 空串 / 布尔值误转为 `0` 的缺陷；补齐 `image.cropX` / `image.cropY`（默认 `50`、范围 `0..100`），同步修复前端 `cropX + 50%` 偏移错位与默认值。
- **fontkit 可变字体精确测量**：`presentation-text-metrics.js` 缓存单例字体并实测启用 `NotoSansSC-VF.ttf` 的 `getVariation({ wght: 700 })`（失败回退 `1.05` 系数）；`presentation-validation.js` 保持同步签名兼容并接入精确字宽测量，扩展常用中文字体白名单。
- **渲染与导出修复**：`presentation-renderer.js` 修复 PDF 文本内边距 `0.75` 换算与中心点旋转，表格改用行高加权分配与 `pdf-lib` 图形裁剪路径（SVG 改用 `<clipPath>`）保留完整文本流以通过 `verifyPdfExport`；`density: 144` 与像素上限仅用于 PDF 内嵌图表/图示栅格化；PPTX `applyPptxMotion` 改为 DOM 在顶层 `<p:extLst>` 之前插入 `<p:transition>` / `<p:timing>`；`presentation-export-service.js` 在 `exportRendererVersion` 纳入 `approved` 并对 `4:3` 等比缩放字号/内边距/描边/圆角。
- **模板与导入安全**：`presentation-template-reflow.js` 仅在 `reflow` / `recolor` / `templateChanged` 时覆盖背景并预留品牌装饰槽位、修复 `4:3` 与页码偏移；`presentation-pptx-template-import.js` 解包上限升至 `64MB`（压缩比收紧至 `60`、总 XML 上限 `16MB`、单份内存存放防双份拷贝），Worker 堆上限调整为 `192MB`，修复 `Object.hasOwn` 色板读取、`<a:noFill/>`/`<a:gradFill>`、`tx1/tx2/bg1/bg2/hlink/folHlink` 别名、`alpha val="0"` 与包内 `/` 绝对路径；`presentation-pptx-inspector.js` 新增条目数/解压体积/压缩比/单元格数 Zip Bomb 防护。
- **协作、元数据、时钟与大文件治理**：`presentation-collab-service.js` 拒绝非法角色提权、批量授权入事务、修复多级评论树与原子 `resolve`；`presentation-service.js` 修复 `updatePresentationMetadata`（软删/乐观锁/`content_json` 同步/`is_owner`）、`tags_json` 安全 JSONB 匹配、正文分段正则 `\s*`、复制重置 `slide.review` 及回滚透传模板；`outline-jobs`/`delivery-jobs`/`quality-tasks` 统一数据库时钟判活与模板失效可取消，`quality-tasks`/`storyline` 补齐 `tenant_id`；`ai/rewrite` 补齐 `assertPresentationEditor`；上传接口先校大小再 `readFile`；`presentation-colors.js` 防护非法 hex `NaN`；`presentation-layout-variants.js` 修复 `4:3` 负宽度；前端修复 `applyTemplate` 失败回滚、`document.fonts` `FontFace` 释放、`presentation-display.js` 断线指数退避重试与 `verticalAlign`/`scrim`/`cropX/Y`。
- **模块拆分与治理基线**：拆出 `client/chat/apps-workbench-presentation-elements.js`、`client/chat/presentation-text-icons.js` 与 `server/routes/apps/presentation-remote.js`，`client/chat/apps-workbench-presentations.js` 由 `89,331` 字节收紧至 `85,896` 字节，`server/routes/apps/presentations.js` 与 `client/chat/apps-workbench-presentations-templates.js` 均控制在 `61,440` 字节以内。

#### 验证结果

- 通过新增 `tests/presentation-phase1-foundation.test.js`（7 项）、`tests/presentation-collaboration.test.js`、`tests/presentation-template-catalog.test.js` 及核心 PPT 回归测试（83 项中 81 项首轮通过，2 项已修复并复测通过）。
- 通过 `npm run check:governance`、`node scripts/check_development_standards.js --changed` 与 `node scripts/check_chat_assets.js`。
- 剩余阶段（阶段 2 视觉与 Smart Layout、阶段 3 深度策划流水线、阶段 4 高阶扩展与全量清理）将继续推进。

## [v0.9.48] - 2026-12-24

### PPT Master 密集首页排版与单页恢复

- **首页排版**　自主制作的首页正文较多时，侧栏放不下会在同一字号下尝试通栏和双栏。程序排版同时核对字体实测宽度与导出估算宽度，减少日期、英文和连字符混排引起的越界。保留已核对文字和最低字号。
- **失败后重排**　程序稿出现模块文字越界时，系统会为换行预留更多空间。单页续作只剩最后一次检查时直接尝试紧凑版式，密集首页优先通栏。
- **旧任务恢复**　部分已耗尽重试的旧任务可在「完整制作过程 → 查看逐页检查」中再重排一次失败页。此次重排不调用模型，保留已通过页，整稿仍需通过检查、导出和回读。
- **版本同步**　`npm run version:sync` 兼容仅保留版本徽标的 README，旧版已有的版本页脚仍会同步更新。

PPT 专项 212 项和独立执行器测试 8 项通过。使用日志首页与 7 页测试内容，在 PPT Master 6.10.0 和 7.3.0 中分别完成原生 PPTX 导出和逐页复核。未在生产环境重跑原任务。[恢复条件与验证范围](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#814-v0948-密集首页与单页恢复) · [升级与回退](docs/生产环境离线部署.md#v0948-升级与回退)

## [v0.9.47] - 2026-12-24

### 对话气泡紧凑化、待上传文件格式徽标与底部「应用」菜单修复

- **用户消息气泡**　收紧对话中纯文本及带附件用户气泡（`.message.user .message-content`、`.message-user-text`）的内边距、字号、行高与圆角（`10px 14px` → `6px 11px`、`0.92rem` → `0.87rem`、`1.7` → `1.48`、`14px` → `12px`），单行气泡更轻巧紧凑。
- **输入框待上传文件卡片**　将 `.preview-card.file-card` 由固定 `128px × 56px` 调整为 `height: 38px`、`width: auto; min-width: 112px; max-width: min(260px, 100%)`，减少空白并缓解长文件名过早截断；删除按钮（`×`）改为 `20×20px` 垂直居中对齐右侧；容器条融入输入框悬浮卡片。
- **文件格式徽标**　待上传文件卡片复用项目共享的 `getAttachmentFormatBadge` 与 `.doc-format-tag.doc-format-*`（与已发送消息附件卡片一致，按 `.pdf` / `.xlsx` / `.docx` / `.pptx` / `.txt` / `.md` / `.zip` 等显示对应配色徽标并自动适配深浅主题）。
- **底部「应用」菜单定位与样式**　将 `.message.assistant .message-actions` 改为 `position: relative; left: auto; right: auto;`（覆盖旧样式 `left: 100%` 偏移，修复菜单跳至消息顶部及操作栏与右侧统计信息挤在一起的问题），按触发按钮计算水平对齐；移除菜单项继承的按钮边框与阴影，改为无边框列表行并补充 `14×14px` 线性 SVG 图标。

#### 开发验证

- 已通过 `node --check client/chat/render-attachment-previews.js`、`node --check client/chat/render-messages.js`、`npm run build:chat-css` 与 `npm run check:standards`。
- 未在浏览器中实时刷新截图复核深浅主题、长文件名/多文件及底部弹出菜单位置。

## [v0.9.46] - 2026-12-24

### 对话工具调用、知识库追问与 PPT 预览编辑

本版修复了对话中已选工具被误报为找不到、知识库追问漏查和换题误命中的问题。新生成的演示文稿可在回复里翻页、播放和修改。历史沙箱网页生成的受支持 PPTX 也可先看再下载。

#### 工具选择与绘图

- 支持直接点名 `render_diagram` 等工具。通过 `@` 选择后，普通图表或报告关键词筛选不再误删指定候选。工具仍须通过当前账号、会话允许列表、来源限制和审批检查。
- 规划器按完整工具名定位服务。短名对应多个服务且无法确定目标时提示重新选择，错误服务编号不会改投同名工具。教学、引用、代码和附件里的调用示例不单独触发执行。
- 绘图追问可结合近期对话补全主题。已明确给出的绘图源码可直接复用。指定工具或绘图的规划结果无法解析，或已有前文但规划器未选工具时，执行前最多补判一次。缺少内容、参数无效、需要审批和服务故障分别提示。
- 成功返回的图形经校验和登记后提供 SVG 预览与下载。识别 Mermaid 思维导图，回答保存实际完成的工具记录。

#### 知识库检索与引用

- 支持“根据知识库写一份培训总结”“知识库里查一下开户条件”等明确委托。检索前去除指令前缀和开头的选择标签，保留业务标题与编号。引文、代码块和附件正文中的示例不构成本轮检索要求。
- “那期限呢？”等连续追问按相邻轮次复核专题、文档和标签，最多回溯四轮。手输专题名唯一匹配后按标识继承。切换资料范围和独立提问不拼接旧主题，已清除或失效的指定范围不会自动恢复。
- 手动开启知识库或明确要求依据资料作答时，无命中、检索失败和服务不可用分别提示，避免生成无依据的回答。语义核验和修复复核都接收本轮问题。所选工具不可用时，仍可完成独立的知识库问答并单独显示工具状态。

#### 演示文稿与离线沙箱

- **直接查看**　普通对话可根据主题或附件生成 1 至 40 页的文稿卡片，提供缩略图、键盘翻页、播放、全屏、讲稿和逐页文字。明确要求交互网页时，提示模型用同一份内容展示并导出幻灯片。
- **历史兼容**　原网页里的“生成 PPT 文件”按钮可先打开本地预览。支持通过校验的常规 PPTX，最多 100 页、16 MiB。可返回原网页、确认下载，或确认上传至站内原稿工作台。复杂图形、字体、母版和动画以原文件为准。聊天任务里已就绪的 PPTX 也有预览入口。
- **编辑与交付**　首次预览不创建文稿。保存、编辑或导出时复用「PPT 制作」模板与文稿库。可手动修改当页，或紧接单份文稿输入“把第 2 页改为工作安排”，确认改写要求并核对建议后再保存。支持工作台精修、版本冲突检查及 PPTX、PDF、HTML 导出。

#### 对话中的 Word 和 Excel

- **对话预览**　新增 Word 文档和 Excel 工作簿两种独立文稿。可全屏阅读、查看源码，用键盘切换工作表。流式回复结束时保留已选工作表，文稿不完整时显示提示并保留源码。
- **文件预览**　任务结果中的 DOCX 和 XLSX 支持只读预览。离线沙箱生成的文件通过检查后可在本地查看、返回原网页或确认下载。窄屏优化了长文本换行，Excel 附件预览也会提示列数截断。
- **导出与权限**　确认导出时复核账号、会话、原回复版本和来源权限，重复导出可复用同版文件。Excel 保留工作表名、数字和布尔值，公式文本不执行。

[操作说明](使用帮助.md#在对话中查看-word-和-excel) · [格式与预览限制](docs/design/离线HTML沙箱.md#对话中的-word-和-excel)

#### 兼容与验证

从 v0.9.45 升级无需新增数据库迁移、第三方依赖或必填配置。服务端、聊天页面和沙箱静态资源需同步更新。受控知识库回答保留引用核验，不能通过文稿卡片直接转存为独立文稿。真实模型、目标站点的向量服务、离线绘图引擎及 PPT 原稿服务仍需联调。

[工具与知识库操作](使用帮助.md#指定工具和追问资料) · [查看和修改 PPT](使用帮助.md#在对话中查看和修改-ppt) · [开发验证与限制](docs/design/对话工具知识库与演示文稿验收.md) · [升级与回退](docs/生产环境离线部署.md#v0946-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查对话工具知识库与文稿)

## [v0.9.45] - 2026-12-24

### 三维建模助手、画面优化与渲染交付

在「应用中心 → 三维建模」中，可以先试做一个场景，连续调整到满意后再保存。打开「对象属性 → 画面检查与优化」，可检查实际试拍帧、比较多轮建议，再从「渲染交付」导出选中的画面或整段视频。

#### 第一阶段 · 助手交互与连续编辑

- 桌面端左侧为 AI 助手，右侧为对象属性，两侧均可收起。窄屏下切换面板，保留画布。助手显示主对象、选择数量、尺寸、位置、项目版本与保存状态，并按所选对象提供快捷要求。点击快捷要求只填入输入框。
- 新建时可选择「先预览」或直接「创建项目」。编辑时可在上轮建议上追问，继续修改刚添加的对象。手动修改后可点「保存并发送」。生成失败时可重试原要求，停止或放弃不会写入建议。
- 修正明确委托因末尾问号被当成咨询、主持与嘉宾访谈被识别为单人的问题。纯咨询和明确只要方案的请求仍只返回说明。

#### 第二阶段 · 预览对比与场景树

- 画布显示未保存的建议，参数表列出修改前后的尺寸、材质、布尔工具、机位和灯光。支持切换原模型、继续调整、预览运镜或表演。确认后将整组修改保存为一个版本，可撤销和重做。发生并发冲突时保留当前画布，重复提交同一建议会核对回执。
- 场景树支持搜索、展开分组、勾选或按修饰键多选。每次最多选择 32 个节点，可批量显隐、平移、编组、着色、设置纹理和移除。父组与子节点同时移动时只平移一次，批量移除须确认。
- 修复放弃预览后批量操作未恢复、场景树名称被复选框挤占，以及首次切换到本地网格时检查面板读取旧项目导致导入、框选异常的问题。

#### 第三阶段 · 素材、材质与光影

- 将已有的 24 件内置素材按表演角色、室内与家具、建筑和配景分类，可指定坐标加入场景。基础构件与阵列新增浅橡木、胡桃木、大理石、混凝土、拉丝钢、黄铜、亚麻织物和青瓷砖八种纹理。GLB 可保留底色、法线和金属度与粗糙度合并贴图。
- 可选摄影棚、城市日景、外滩夜景三张 HDR 环境贴图，调节环境强度、曝光和阴影。新增夜景天空，校正临江会客厅的窗外朝向。编辑器接影平面不写入网格。

#### 第四阶段 · 角色表演、对白与镜头

- 六种内置角色使用 13 个关节，支持跟随发言、站立、点头、讲解、挥手、行走和坐姿。可调整视线、动作强度和时间。浏览器与 Blender 工作进程共用骨骼权重、逐帧表演和镜头采样。修复身体形态没有随表演更新的问题。
- 可从本机 16 位 PCM WAV 估计口型，按角色编辑四种唇形的起止时间与强度。项目只保存口型参数。浏览器预览与 MP4 导出可另选本机原声，服务器 MP4 保持无声。
- 支持查看、替换、重排和移除机位，按权重分配镜头时长，选择平滑曲线、匀速直线、缓入缓出或停留后切换。新增光圈和对焦距离设置。

#### 第五阶段 · 画面复检与专业输出

- 本机取样首、中、尾帧，提示近黑、近白、低对比度、亮度跳变或画面接近静止。主视图可切换实际试拍帧和编辑画布，支持同帧放大对比与键盘切换。
- AI 检查可侧重综合画面、人物、产品或建筑。参考图可选 0 至 3 张，每轮单独确认发送并消耗模型额度。最多检查 3 轮，每轮最多 3 步，调整后自动复拍。无有效修改或样帧重复时提前停止。用户选定方案并确认后才保存。
- 本机可从时间轴选帧输出 1080p 或 4K PNG，也可导出整段 MP4。服务器可按已保存路线提交 Cycles PNG、16 位 EXR 或无声 MP4。指定帧任务复核项目版本和机位，按该帧的动作、表情、光圈及焦点出图。沿用设备准入、审批、进度、取消、重试和下载校验。

#### 升级与验收

- 从 v0.9.44 升级无需新增数据库迁移、第三方依赖或必填配置。先排空渲染队列并备份项目，再同步更新服务端、网页、隔离页资源和独立渲染进程。旧版不能完整读取新场景字段。
- v0.9.45 源码复测通过三维专项 44 项、浏览器回归 36 项，均无跳过。开发验证包括 4K PNG、双人夜景短片和 Blender CPU 指定帧 EXR。视觉模型使用模拟响应。真实模型判断、真人对白同步精度、实体 GPU 出片和生产制品仍待验收。三帧检查不能替代完整成片复核，人物画质尚未达到影视级写实标准。

[操作指南](使用帮助.md#311-三维建模) · [五阶段设计与验证](docs/design/三维建模优化改造方案.md#v0945-工作台改造与验证) · [升级与回退](docs/生产环境离线部署.md#v0945-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查轻量三维建模与导出)

## [v0.9.44] - 2026-12-23

### 三维建模影视试拍、现代实景与 8K 漫游升级

在「应用中心 → 三维建模 → 新建项目」中输入场景描述，勾选「创建后直接生成漫游 MP4」，即可从建模、布景和取景进入逐帧渲染。下载前需确认，重开项目不会自动出片。**本版通过了短片输出验证，尚未达到影视级写实画质。**

#### 场景创建与人物表演

- **内置规划**　「一句话场景与漫游」可在六个地块中组合楼群、住宅、湖桥、森林、牧场、广场、花园和田野，按描述布置道路、山景、季节、行人、车辆及鹿、马或羊。支持沿街穿行、航拍和环绕。构件和实例可继续编辑。
- **人物与实景漫游（试拍）**　支持现代大厅、商务街区、临江会客厅、宫殿内景、宫苑和园林。内置六种表演角色，每场最多两位。会客厅可分别调整沙发、扶手椅、茶几、边几和吊灯。新增木地板、落地窗、植物、花器和城市夜景环境贴图。
- **表演与摄影**　支持五种表情、眨眼和无声口型示意。浏览器通过镜头推进、视线转移、头部动作和景深表现人物，双人均开启说话时分段轮流发言。主持与嘉宾模型含呼吸、重心和手势形态。角色姿态、口型节奏均有预设限制，不支持对白同步、完整步态或任意人物复刻。

#### AI 助手与画质比对

- **场景操作**　新增 `buildWorld`、`buildFilm`、`place`、`setTour`，分别用于生成草模、布置试拍场景、添加内置物件和设置路线。整场生成只接受空项目。创建或调整时复用已授权模型、修订检查、节点校验、操作审计和重试回执。创建弹窗独立按需加载，旧项目继续使用原素材标识。
- **参考图**　保存项目和路线后，可选择 1 至 3 张 JPEG 或 PNG。确认后才会向视觉模型发送压缩参考图、首中尾三帧及角色和镜头参数。比对消耗模型额度，最多返回三项表情或机位调整建议，点击「应用并保存」后才生效。无法凭三帧判定全片连续性。

#### 本地与服务器视频

- **工作台**　支持自动环绕或记录 2 至 24 个机位，设置天空、时长和帧率。应用并保存后可通过项目历史恢复。本地导入网格也可出片，路线仅在当前视图有效。可见的受控资产和地形需先隐藏。内置影视素材可保存和出片，普通网格导出、带到对话和本机 Blender 基础构件交接仍受限制。
- **浏览器**　支持 720p、1080p、4K 和原生 8K UHD，24 或 30 帧/秒，1 至 60 秒。8K 每帧按完整投影分 16 块计算。新增环境光、局部补光、动态阴影、景深和首帧全黑检查。按秒编码，片段失败自动重试一次。宿主复核账号、页面、编码尺寸、关键帧与容量，封装无声 VP9 MP4，编码数据上限 384 MiB，单次最长运行两小时。
- **服务器**　独立 Blender 工作进程支持按已保存的路线提交 Cycles 视频任务，输出无声 H.264 MP4。按设备能力分配任务，复用租约、进度、取消、重试、权限复查和审计。交付前核对摘要、视频轨、尺寸、时长、帧率和完整解码帧数。单条上限 128 MiB，完成后保留 24 小时。队列默认关闭。

#### 升级与验证

- 同步部署网页、服务、渲染工作进程与 `server/assets/film-v1` 中的 24 个 GLB、3 张 HDR 环境贴图和 SHA-256 清单。新增节点和路线沿用现有项目快照。历史版本的场景迁移和渲染阶段列修复分别见 v0.9.42、v0.9.43。
- 会话末轮三维场景与资源专项 21 项、浏览器核心用例 3 项通过。另有早期 33 项专项和 29 项浏览器回归，范围重叠。实测覆盖 8K 小镇和现代人物短片、720p 会客厅试拍、Blender CPU 小样。真实模型审美、实体 GPU 出片、60 秒满档、生产环境和安装包未验收。

[操作指南](使用帮助.md#用一句描述生成场景与漫游视频) · [验证记录](docs/design/三维建模优化改造方案.md#人物试拍和画质边界) · [升级与回退](docs/生产环境离线部署.md#v0944-升级与回退) · [素材来源](docs/licenses/THIRD_PARTY_NOTICES.md#内置影视试拍素材)

## [v0.9.43] - 2026-12-23

### 三维建模属性面板紧凑化、任务删除审计分页、渲染租约迁移补齐与独立助手测试修复

#### 三维建模

- **对象属性面板**　修复「显示节点」复选框错位，将节点名称、所属分组、显隐与建立分组、构件阵列与场景单位、场景灯光与机位按钮压缩为紧凑 4 行布局；收紧「外观材质」色值框比例，合并「布尔工具」加工方式与「添加圆柱工具」为同一行并将「按参数生成」与坐标说明并排对齐；移除「项目历史版本」「Blender · 本机执行」折叠项外框与双重内边距冲突。
- **默认配置**　在 `server/config/env-registry.js` 将 `PIVOT_MODEL_COMPRESSION`、`PIVOT_MODEL_QUALITY`、`PIVOT_MODEL_SCHEMA_V2`、`PIVOT_MODEL_ASSETS`、`PIVOT_MODEL_LONG_RENDER` 默认值调整为 `true`，`PIVOT_MODEL_CEILING` 调整为 `standard`（100 MiB、200 万面）；`PIVOT_MODEL_RENDER_QUEUE` 保持 `false`（`PIVOT_MODEL_RENDER_SLOTS=2`），并同步重新生成 `.env.example` 与配置注册表文档。
- **数据库修复**　新增幂等迁移 `202612230005_modeling_3d_jobs_stage`，为已升级旧库补齐缺失的 `modeling_3d_jobs.stage` 列，消除定时维护任务 `三维渲染租约与过期结果清理失败 {"code":"42703"}` 告警。

#### 运行记录与测试基础设施

- **任务删除审计弹窗**　迁移至全局统一 `.workspace-modal` 样式体系与 `.btn-danger-outline.workspace-modal-close` 单行关闭按钮，修复窄弹窗与关闭按钮折行，支持点击遮罩层与按 `Escape` 键关闭；补齐 `GET /api/agents/runs/deleted/audit` 后端真分页（默认每页 15 条，单条 SQL 通过 `COUNT(*) OVER()` 返回总数），前端复用 `.workspace-pagination` 与 `renderWorkspacePagination` 并保持跨页连续序号。
- **Windows 独立助手测试**　在 `scripts/test_support/test-environment.js` 及 `tests/helpers/local-helper-foreground.js` 统一剔除 `ELECTRON_RUN_AS_NODE`，避免 IDE/Electron 终端下 Electron 误以 Node 模式启动失败；增强测试夹具前台窗口激活（`app.focus({ steal: true })`、双线程 `AttachThreadInput`、`ShowWindow`、`BringWindowToTop`、`SetForegroundWindow`，并将 PowerShell 确认超时放宽至 10 秒）。

#### 开发验证

- 独立助手测试套件（保留 `ELECTRON_RUN_AS_NODE=1` 环境）：20 项中 19 通过、0 失败、1 跳过（安装包验收项需显式启用 `PIVOT_HELPER_INSTALLER_ACCEPTANCE=true`）。
- 本机 PostgreSQL 实跑 `runMigrationsPg()` 成功应用 `202612230005_modeling_3d_jobs_stage`，确认 `modeling_3d_jobs.stage` 列已存在且 `modeling-3d-renders.maintain()` 执行成功。
- 已通过 `npm run build:chat-css`、`npm run check:pg-migrations`、`npm run check:standards`、`node scripts/generate_config_registry_docs.js --check` 与 `node scripts/check_syntax.js`；未在浏览器中完成上述 UI 改动的实时截图复核，亦未运行全量回归测试或生产部署。

## [v0.9.42] - 2026-12-23

### 三维建模场景统一

从项目列表新建、从对话预览或打开已保存的项目，都使用同一套节点场景。用户可以直接编辑分组、阵列、布尔工具、机位和灯光。项目列表中的「第几版」只表示保存历史。

#### 工作台与助手

- **创建与编辑**　空白项目、基础构件和聊天模型共用节点结构。新节点保存后获得正式标识，画布、分组关系及撤销和重做记录同步更新。每个项目保留最近 30 版，恢复到画布后再保存会追加记录。
- **AI 增量修改**　描述创建从空场景生成初始补丁。编辑前先保存手动改动，助手基于已保存的修订和所选节点提出建议。点击「应用并保存」才会提交修改。重复提交同一补丁可复用回执，修订冲突时保留当前画布。
- **导出与交接**　关闭画质选项后仍可导入和导出显式实例。GLB 和 glTF 保留实例，其他网格格式按实例位置展开。本机 Blender 仅接收可表示的可见基础构件，保留设备授权、参数复核和逐项审批。

#### 升级与兼容

移除场景格式开关、格式版本字段和旧编辑分支。资产库、服务器渲染队列、压缩导入、画质和本机静帧仍分别配置。离线模型工作线程及摘要已重建。

升级前请先迁入仅保存在浏览器中的项目，并备份数据库。本版移除浏览器自动迁入及对应接口。启动迁移 `202612230004_modeling_3d_scenes` 统一已有项目历史和渲染快照，保留已有节点标识、修订号和时间。

#### 开发验证

升版前，62 项专项测试、26 项浏览器测试和 1 项应用入口端到端测试通过，覆盖数据库迁移与恢复、权限、补丁并发与重试、桌面及窄屏操作、六种格式导出和本机 Blender 5.3 联调。AI 使用模拟响应。服务器队列验证了无可用 GPU 时拒绝接单，未验证实体 GPU 出片、多机负载、全仓回归、安装包或生产部署。

[使用说明](使用帮助.md#使用分组阵列和-ai-增量编辑) · [升级与回退](docs/生产环境离线部署.md#v0942-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查轻量三维建模与导出)

## [v0.9.41] - 2026-12-23

### 三维建模阶段 4 受控资产、地形和渲染队列

在「应用中心 → 三维建模 → 对象属性」中，可把授权模型和地形加入项目。已部署服务器 GPU 的站点还可以用当前机位出图，离开工作台后再回到原项目查看进度或下载静帧。

#### 资产、贴图和地形

- **版本与授权**　管理员离线发布 GLB 代理、可选 Blender 高模和贴图，按版本登记来源、许可、档位、大小、摘要及可用账号。项目固定引用所选版本，新版发布后不会自动替换。可调整位置、旋转、缩放、分组和显隐。助手只能编辑已有引用的允许字段。
- **预览与交付**　支持底色、法线、粗糙度、金属度、环境遮蔽和自发光贴图。浏览器读取内嵌贴图的代理和高度区块，高模由服务器按授权清单加载。导出普通网格、带到对话或提交本机 Blender 前，需隐藏受控资产和地形。直接导入的本地网格仍只在本机处理。
- **分块地形**　每个项目最多引用 32 件资产，其中最多一处地形。高度图按层级预先切块，靠近时细分，拉远时切回较粗区块，最多同时显示 64 块。取景覆盖完整高度范围，避免粗采样遗漏峰顶。改变机位会取消旧请求，加载失败保留已有画面，隐藏或移除地形后停止请求并释放资源。

#### 服务器静帧队列

- **提交与恢复**　确认后按已保存版本、项目灯光和当前机位提交 Cycles 静帧，支持 1080p、1440p 和 4K 的 PNG 或 16 位 EXR。高模和 EXR 同时使用时，须有同一工作进程支持两项能力。提交响应丢失后可用同一请求标识找回原任务，即使项目已有更新。重试沿用原快照和机位。
- **并发与取消**　工作进程上线前试渲染，无可用 GPU 时拒绝接单。全局默认同时运行 2 项，每账号最多 4 项在途、1 项运行。租约为 45 秒，每 3 秒检查并续租。取消立即阻止旧任务提交，原进程退出或租约到期后释放槽位。每项最多运行 3 次，排队超过一天会提示失败。
- **结果管理**　出图后核对格式、尺寸和摘要，完整解码 PNG。结果保留 24 小时，下载前复核权限、有效期及摘要。支持 Web Crypto 的浏览器还会校验下载内容。删除项目会一并删除任务和结果，确认框列出影响范围。维护进程每分钟清理失效租约和过期结果。

#### 审查修复与兼容

- 资产发布时检查文件读取期间的变化、单一场景和未使用的节点或网格。读取时校验文件大小、区块长度和摘要。预览改为按账号单独限流，避免打开含多件资产的项目耗尽助手和渲染操作额度。
- 打开、保存、补丁重放、入队、领取、提交和下载都会复核授权。撤权后，所有者仍可删除标记为「资产受限」的项目，无权的历史版本不再显示。排队期间账号停用或资产撤权时，工作进程不会取得快照。目录或任务刷新失败会清除失效选项。
- 渲染事务复用当前数据库连接复查应用开关，避免单连接部署时等待另一条连接。补齐两张工作区授权表的共同恢复写入保护，避免整库恢复点检查失败。当时支持浏览器本地项目迁入及只读预览。

#### 默认配置与升级

本次发布时，资产库、压缩导入、画质选择和本机静帧默认开启。站点已有显式配置继续生效。普通 GLB 导入默认使用 `standard` 档，上限为 100 MiB、200 万个三角面。受控代理仍限 16 MiB，参数项目整场仍限 30 万个三角面。本机静帧仍需授权和逐项确认。

服务器队列默认关闭。升级时应用 `202612230002_modeling_3d_resources` 和 `202612230003_common_recovery_workspace_authorizations`，同步更新服务、网页及维护进程。使用队列的站点还需部署独立工作进程并设置 `PIVOT_MODEL_RENDER_QUEUE=true`。

#### 升版前验证

相关专项 63 项、浏览器 24 项通过。单连接数据库复测的 10 项与专项重叠。真实 Blender 5.3.1 已验证 CPU 小样和无 GPU 时拒绝上线。全仓首次运行共 4,738 项，4,708 项通过、24 项跳过、6 项失败。三项相关失败修复后已在专项中通过，其余三项 Windows 独立助手和桌面驱动失败未复测。未重跑全仓，实体 GPU 出片、多机负载、安装包及生产部署仍待验收。

[使用资产和地形](使用帮助.md#使用受控资产和地形) · [提交服务器渲染](使用帮助.md#使用服务器渲染队列) · [审查修复与实测](docs/design/三维建模阶段4验收.md#阶段-4-复核记录) · [升级与回退](docs/生产环境离线部署.md#v0941-升级与回退)

## [v0.9.40] - 2026-12-23

### 三维建模阶段 3 节点场景、实例和 AI 增量补丁

可用一个阵列管理整排构件、标准楼层或园区楼栋。AI 助手按选中节点提出局部改动，用户核对后点击「应用并保存」才会写入新版本。

#### 场景编辑与兼容

- **旧项目迁移**　当时打开扁平参数项目时只在内存中转换，保留原有尺寸、位置、旋转、材质和布尔顺序。服务端分配稳定节点标识，改名和分组后仍可定位原对象。显式保存后写入节点场景，保留最近 30 版。恢复历史后再保存会追加新版本。
- **对象属性**　支持分组、调整所属组、整组显隐、单位标记、记住机位、自动取景和三种灯光预设。单位标记不换算尺寸。支持矩形与多边形拉伸，校验轮廓顶点、面积、共线与自交。矩形和圆柱工具可执行差集、并集、相交。
- **阵列与导出**　线性、网格和标准层阵列共享几何与材质，数量包含原件。普通构件保持独立。导出只包含可见网格，GLB 和 glTF 可保留实例，其他格式展开实例矩阵。带到对话或交给 Blender 时仍限 16 个可表示的可见基础构件，只支持圆柱工具，超限时提示直接导出网格。

#### 增量编辑与可靠性

- **助手建议**　请求绑定本人项目、基准修订与选中节点。模型接收选中节点、环境、最多 40 条目录摘要和有限对话上下文。支持添加、修改、删除、阵列、分组、设置机位和设置灯光。咨询、截断或非法建议不写入项目。手动改动需先保存。
- **并发与恢复**　每批最多 32 步、64 KiB。服务端逐步校验节点关系、字段和资源预算，在同一事务中保存新修订、补丁回执和操作审计。同一补丁重试可复用回执，旧快照轮出后仍能识别。其他窗口已保存时返回最新版本摘要并保留当前画布。
- **计算与资源**　每个场景最多 512 个节点、4,096 个展开构件、16 个布尔工具和 30 万个三角面，隐藏构件也计入预算。隔离页与服务端使用同一份离线布尔计算代码，复核实际结果。取消、超时或空结果时保留原网格。地形和外部资产引用尚未开放。

#### 升级与验证

新增 PostgreSQL 迁移 `202612230001_modeling_3d_patches`，为项目和回执表补齐共同恢复写入保护。当时可通过配置暂停节点编辑，保留查看与导出。

升版前，76 项专项测试和 20 项浏览器测试通过，包含真实 Blender 联调。固定园区样件的 GLB 含 1,024 个实例、12,288 个三角面，SwiftShader 软件渲染拖动约 23～25 FPS。AI 上游使用模拟响应。未执行全仓测试，未构建安装包或部署生产环境。

[使用分组和阵列](使用帮助.md#使用分组阵列和-ai-增量编辑) · [协议与实测](docs/design/三维建模阶段3验收.md) · [升级与回退](docs/生产环境离线部署.md#v0940-升级与回退)

## [v0.9.39] - 2026-12-23

### PPT Master 分批清单纠错与检查点续作

修复自主制作在清单规划阶段因不同分页错误共用同一提示而提前中止的问题。制作记录现在显示累计登记页数。例如，八页文稿已登记四页时，下一批从第五页开始，用户无需填写 `offset`。

- **分批提交**　统一新任务和旧检查点的制作指引。系统按已登记页数续接，长稿通常每批规划四页，每批最多六页。明确提交的起始位置和总页数仍须与当前任务一致。省略起始位置时，系统会拦截与刚登记页面完全相同的重复批次。
- **错误定位**　分别提示总页数无效、首批与指定页数冲突、后续修改总页数、起始位置错误、批次大小不合规和超过剩余页数。逐轮明细显示可核对的页数、下一起始位置及本批允许范围。旧记录保留原有诊断。
- **自动纠正**　同类错误的分页参数改变后仍可纠正。连续重复相同参数时停止无效重试，单步最多纠正三次。已登记页面、累计用量和步骤保留，齐页后继续核对引文与交付内容。

本次更新涉及 Pivot 服务端及网页资源，无新增依赖、环境变量或数据库迁移。PPT 专项回归 291 项，首次通过 289 项，浏览器预览超时的一项单独复测通过，一项独立容器测试跳过。源码升版尚未部署到生产环境。

[从检查点继续](使用帮助.md#分批清单出错后如何继续) · [分类与验证记录](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#813-v0939-分批清单纠错与检查点续作) · [升级与回退](docs/生产环境离线部署.md#v0939-升级与回退)

## [v0.9.38] - 2026-12-23

### 三维建模阶段 2 Blender 场景协议和静帧出片

三维建模工作台现在可以从当前机位提交本机静帧，并另存包含相同相机、灯光和渲染设置的 `.blend` 工程。新功能默认关闭，原有 768 像素方形 PNG 预览、工程保存、场景检查、修改副本及 GLB、OBJ、STL 导出继续可用。

#### 取景与输出

- **机位同步**　提交前更新相机世界矩阵，将位置、目标点和上方向转换到 Blender 坐标系。保留垂直视场角和裁剪面，固定输出 16∶9。画布比例不同时，左右取景范围会变化。
- **画质选择**　支持 1920×1080、2560×1440、3840×2160，输出 RGB PNG 或 16 位半精度 EXR。可选 Cycles 或 EEVEE Next，采样上限按设备和分辨率从 64、128、256、512 次中选择。Cycles 仅展示本机探测支持的 OpenImageDenoise 或 OptiX。
- **兼容性**　适配 Blender 新旧 EEVEE 引擎标识、EXR 长属性名和临时子目录变化。配套工程以未压缩格式保存。静帧设置仅随本次任务提交，已有项目无需迁移。本地导入网格不进入出片流程。

#### 审批、进度与交付

- **逐项授权**　服务端和桌面端分别校验场景、机位、输出格式及设备能力。图片和工程各自审批，在目标电脑选择保存目录。只运行内置脚本，不向模型提供本机路径。
- **任务恢复**　工作台展示排队、确认、建模、渲染、待保存和核验进度。可停止任务，同页签重新打开可恢复轮询。每 5 秒复核执行权，45 秒租约不能超过单次任务 10 分钟总截止。中断后不自动重放可能已写入的操作。
- **资源与文件**　限制同账号并发、临时目录容量、输出大小和运行时间，检查临时盘及目标盘余量。校验图像尺寸、EXR 通道与数据块，原子保存前后核对 SHA-256。回执绑定模型与出片参数摘要。结果无法确认时提示先核对本机文件。

#### 启用与验证

服务端与完整桌面客户端需配套更新。设置 `PIVOT_MODEL_LONG_RENDER=true`，重启服务并重新授权 Blender。关闭开关即可回退到常规预览与导出。此版本号对应源码，安装包和生产部署另行验收。

Windows 上使用 Blender 5.3.1 完成 1080p、1440p、4K PNG、4K EXR 和工程回读。参数建筑样例的 4K PNG、EXR 单次耗时约 177 秒和 166 秒。真实进程取消与签名设备联调通过，审批点击与目录选择由测试程序模拟。专项测试 69 项、三维浏览器测试 17 项、连接器及交付回归 61 项通过，各组有重叠。未验证 OptiX、Blender 4.x、其他操作系统或全仓回归。

[使用帮助](使用帮助.md#从当前机位输出静帧) · [协议、预算和实测记录](docs/design/三维建模阶段2验收.md) · [升级与回退](docs/生产环境离线部署.md#v0938-升级与回退)

## [v0.9.37] - 2026-12-23

### 三维建模离线压缩导入与交互优化

本版完成三维建模改造阶段 0 和阶段 1 的源码更新。已有项目可继续打开、保存和恢复历史版本，无需迁移。压缩导入和画质选择默认关闭，GLB 默认仍限 16 MiB、30 万个三角面。

#### 工作台与本机交付

- **参数编辑**　浏览器、项目接口、建模助手与本机 Blender 共用参数规则。每轴尺寸统一为 0.001～1,000，位置范围仍为 −10,000～10,000。修复浏览器允许输入过大尺寸、保存或提交时才报错的问题。场景最多 16 个对象、16 个圆柱工具，每个对象最多 4 个工具。
- **本地导入**　按预检、解码、创建几何、上传纹理和完成显示进度。可点击「取消导入」或按 Esc 停止剩余任务，保留已加载的模型。文件失败时显示名称、阶段和处理建议。切换账号、离开页面或替换场景后丢弃旧结果。
- **交互与画质**　达到阈值的网格按需建立 BVH 空间索引。启用画质功能后可框选并移除多个导入文件，选择轻量、标准或专业画质。拖动及缩放期间降低渲染分辨率，有配套代理时使用低模，停手后恢复。标准和专业档启用 ACES 色调映射、PMREM 环境光和软阴影，外观可能变化。
- **实例与导出**　仅按文件显式声明创建共享几何和材质的实例。导出使用原网格，普通网格格式按实例矩阵展开。保留六种导出格式、宿主下载确认、本机授权、逐项审批和回执核验。原始网格不会写入参数项目或自动转交 Blender。

#### 离线资源与兼容性

- 内置 Draco 和 Meshopt 解码器，登记来源、许可和文件摘要。工作线程在本机预检及解码，主线程分批挂载，缺少所需浏览器能力时回退到主线程。隔离页继续禁止外部连接。
- 查看器与宿主共用文件、场景和导出预算，复核压缩比、解码后缓冲区、顶点、面索引、世界坐标包围盒、实例和贴图开销。外部引用、未支持的扩展、脚本化材质、骨骼和动画仍会被拒绝。诊断只记录阶段、原因分类和资源计数。
- 三维预览基线为 Chrome 或 Edge 94 及以上版本和 WebGL 2。补充最低版本语法与 API 扫描、极端尺度裁剪测试，以及几何、材质、贴图、BVH 和工作线程的释放检查。

#### 验证与限制

9 个相关测试文件共 81 项通过，含真实 Blender 5.3 建模、渲染及导出。最终三维浏览器专项复测 17 项通过。五组基准共取消 15 次，均保留原场景。项目常规检查、类型检查及离线库校验通过，Lint 有一条既有未使用变量警告。未运行全仓 `npm run verify`。

本机 Chrome 159 标准画质下，带贴图的百万面 GLB 首帧提交耗时 412.5 ms，拖动时使用文件自带的 200 面代理，单次测得 61.2 FPS。Chromium 94 软件渲染下建筑与园区低于 30 FPS。250 MiB、500 万面容量及完整安装包尚未验收。本次版本号对应源码。

[使用帮助](使用帮助.md#311-三维建模) · [开关与资源上限](docs/design/离线HTML沙箱.md#三维导入的部署和回退) · [设备及基准记录](docs/design/三维建模阶段0和1验收.md) · [升级与回退](docs/生产环境离线部署.md#v0937-升级与回退)

## [v0.9.36] - 2026-12-23

### 旧版浏览器登录页与多工作区样式兼容修复

修复 Chrome 111 以前的浏览器中，页面已加载但卡片背景透明、边框和阴影消失的问题。登录页、个人工作台、对话、应用中心、自动化、知识库、工具库和设置均使用本次更新的样式。

- **登录页**　恢复功能卡片的背景、描边和阴影。为不支持 `dvh` 的浏览器补充 `vh` 高度回退，避免桌面端品牌标志和标题紧贴，并保留窄屏登录表单的可用空间。
- **全局主题和工作区**　含 `var()` 的混色声明可能在计算时才失效，浏览器此时不会重新选用前一条声明。首屏和五个按需样式包默认使用兼容值，仅在 `@supports` 检测通过后启用原始混色规则。支持混色的浏览器保留原有渐变和动画，旧版浏览器的颜色与透明度可能略有不同。
- **独立页面**　三维建模预览和新导出的离线网页演示同步保护混色样式。已导出的 HTML 文件保持原样。

本地使用 Chromium 101、110、153 检查登录页和工作台布局，101、110 均通过登录测试。验证仅覆盖抽测版本和页面，未在生产环境验收。[升级与回退](docs/生产环境离线部署.md#v0936-升级与回退)

## [v0.9.35] - 2026-12-22

### 旧版浏览器样式兼容修复、个人工作台卡片描边与 AI 建模助手模型框精简

本版修复旧版浏览器下全局 `color-mix()` 语义变量失效导致的界面样式丢失问题，提升个人工作台卡片描边对比度，并去除 AI 建模助手模型切换区域的双层边框。此版本号对应源码，仅涉及网页样式，客户端与本机助手安装包无需重新打包（若需刷新内置助手构建脚本记录可参考上一提交）。

#### 全局主题与旧版浏览器兼容

- 在 `client/common/styles/theme.css` 中为 `:root` 和深色模式下的 `--bg-tertiary`、`--bg-hover`、`--border-subtle`、`--shadow-sm`、`--shadow-md`、`--pwa-update-shadow` 提供纯色/变量回退值，并将 `color-mix()` 覆盖包裹进 `@supports (color: color-mix(in srgb, red, blue))`，避免不支持 `color-mix()` 的旧内核浏览器（如 Chromium < 111）将自定义属性判为计算失效（IACVT）从而丢失全站多处背景、边框与阴影。
- 为 `theme.css` 中的 `.app-model-combo:focus-within`、`.app-thinking-chip`、`.thinking-popover`、`.thinking-track`、`.thinking-dot` 补齐前置回退声明。
- 在 `client/chat/styles/layout-refresh.css` 与 `client/chat/styles/base/chat-ux-enhancements.css` 中同步为 `--ui-primary-soft`、`--ui-focus`、`--user-bubble-bg` 补齐回退值与 `@supports` 保护。

#### 个人工作台与 AI 建模助手

- 将 `client/chat/styles/workspaces/personal.css` 中 `.personal-card` 边框从几乎不可见的 `92%` 白色 `color-mix()` 调整为明确的 `1px solid var(--border)`，背景不透明度提升至 `88%`，确保在浅灰底色及各类显示器下卡片边界清晰。
- 修复 `client/common/sandbox-model-viewer.css` 中 `.form-input` / `select.form-input` 覆盖全局融合式模型选择器样式导致的双层边框问题：为 `#model-select.app-model-combo-select` 补齐 `height: 24px`、`padding: 0 10px`、`border: 0`、`border-radius: 999px`、`box-shadow: none` 及 hover/focus 状态重置。

#### 验证范围

- `npm run build:chat-css`、`node scripts/check_chat_assets.js`、`npm run check:standards:changed` 及 `theme.css` / `chat.shell.css` 括号配平检查通过。
- 未连接生产环境核实实际浏览器内核与网络响应，未在旧版 Chromium 中截图复测。

## [v0.9.34] - 2026-12-22

### 编程任务失败提示与大差异分批预览

#### 项目对话

- 工作区命令输出超限、文件类型或大小受限、差异包含受保护文件时，执行记录显示具体原因和处理建议。旧记录保留原错误码时也能显示新提示，无需重跑任务。
- 本轮已有答复但仍有未恢复的本机操作失败或差异仅部分预览时，任务卡显示「已答复，部分检查未完成」。判断覆盖整轮回执，翻页和读取其他文件不会清除提示。同范围重试成功后更新提示，保留原失败记录。同秒回执相互矛盾且无法判断先后时仍提示核对。
- 修复关闭「管理限时授权」弹窗后键盘焦点丢失的问题。

#### 桌面端

- Git 差异超过 2 MiB 时，自动按文件分批提取片段，最多预览前 40 个文件，并显示预览数量与文件总数。单文件超限时保留可用片段。预览不生成交付所需的版本摘要，独立审查和交付仍要求完整差异。
- 支持按路径读取 `docker/requirements-sm75.lock` 等 `requirements-*.lock` 依赖清单。继续检查受保护路径、链接、大小和 UTF-8 文本格式，未扩大写入与全仓搜索范围。

#### 验证与升级

- 已只读回放历史任务，核对两条失败原因及完成提示。工作区、任务卡、隔离数据库、桌面和窄屏浏览器专项测试及 Electron 端到端测试通过。开发阶段已通过 `npm run check`、Lint 和类型检查。
- 补测 [v0.9.33 的读取范围确认记忆](#项目读取范围确认记忆)。17 个浏览器模拟场景通过，覆盖取消、连续发送、切换会话、刷新、切换账号或模型、切换项目和本地存储不可用等情况。测试未向真实模型发送需求。
- 本版为源码版本，未运行全量 `npm test`，未构建或部署新制品。参见[升级与回退](docs/生产环境离线部署.md#v0934-升级与回退)和[使用帮助](使用帮助.md#查看过程和撤销本轮)。

## [v0.9.33] - 2026-12-22

### 编程执行记录排版优化、项目读取范围确认记忆与多轮任务挂载修复

本版优化项目对话编程时的执行记录可读性与紧凑度，减少重复的项目读取范围确认弹窗，并修复多轮编程任务在虚拟消息列表下丢失记录卡片和授权停靠条的问题。此版本号对应源码，安装包与在线服务版本以实际构建和部署记录为准。

#### 执行记录区域优化

- 结构化重构 `chat.workspaceTimeline` 分组渲染：每个阶段包入 `.workspace-stage-group`，`<summary>` 统一使用 CSS 细箭头、状态圆点、尝试次数/状态胶囊与多操作总耗时右对齐提示，说明文字 `.workspace-stage-note` 缩进归属于对应分组下方。
- 仅对文件路径与命令保留等宽字体，将「已通过受控操作检查」等中文说明改为 `.workspace-stage-item-text` 继承全局无衬线 UI 字体，避免 Windows 下中文回退到宋体。
- 为 `.workspace-stages` 和 `.workspace-turn-files` 补齐顶部分隔线与内边距，同时提升选择器作用域至 `.chat-task-panel .workspace-stages`，显式覆盖全局 `.message-content p / li` 的外边距与 `1.7` 倍行高，将记录行高收紧至 `1.3`～`1.32`。

#### 项目读取范围确认记忆

- 将 `chat-workspace-turns.js` 的项目读取范围确认从内存变量改为按账号隔离的 `localStorage` 持久化（键名 `pivot_workspace_read_consent:${account}`，最多保留 100 条，存储不可用时退回内存 `Set`），粒度收窄为「项目标识 + 模型 ID」；同一账号、项目与模型下新建会话、切换会话、刷新页面或续期限时授权不再重复弹窗，切换项目或模型时重新确认。
- 为 `window.Pivot.legacy.showConfirm` 新增可选 `options` 参数（`confirmVariant` / `confirmText`），向后兼容既有调用方；读取范围确认改为常规主色按钮「确认并发送」，关闭弹窗时自动恢复默认 `btn-danger` 与「确定」文案。

#### 多轮编程任务挂载修复

- 修复 `mountInitialTaskMessage()` 与 `chat-workspace-turns.js` 非 `run` 回复追加消息前未调用 `chat.messageVirtualizer.prepareForLiveAppend()` 的问题，避免虚拟列表重排把第二轮新追加的消息节点直接移除，从而导致页面看不到执行记录和授权停靠条、仅底部输入框持续显示「正在安排执行步骤 / 等待操作授权」。

#### 验证范围

- `npm run build:chat-css`、`node scripts/check_chat_assets.js`、`npm run check:standards:changed`、`node scripts/check_syntax.js`、`node --test tests/workspace-autonomy.test.js`（17/17 通过）及渲染冒烟测试通过。
- 未在隔离环境运行 `tests/e2e/code-workspace.spec.js`，也未做真实浏览器刷新后的暗黑模式/窄屏截图验收。

## [v0.9.32] - 2026-12-22

### 代码开发路径确认与执行回执核对

完整桌面端的项目对话补齐 C5–C9 的范围确认、长任务恢复、跨窗口撤权和撤销后交付检查。限时授权仍默认关闭。此版本号对应源码，安装包与在线服务版本以实际构建和部署记录为准。

#### C5　先确认范围再修改

- 「只改 src/login.js，禁止修改其他文件」允许修改指定文件。另有全局禁令时保持只读。仅补测试、仅复测和禁止修改业务代码分别限制工具和路径。改名同时检查原路径与目标路径。
- 只指定模块时先只读调查。符合条件的已完成任务可点「确认修改路径」，由用户填写确切相对路径。服务端复核来源轮次、目标、工作树和原禁改清单。任务停止、目标过期或只回复「继续」时不会增加写权限。

#### C6　区分真实复测与重复回执

- 根据检索命中、读取范围、写入路径和诊断说明进度。补充要求标明接收和应用时间。连续读取可合并查看，自动审批依据单独展开。选中文本时暂缓重绘，取消选择后补齐终态，保留键盘焦点。
- 同轮、同树、同命令、同参数和数据库选项的复测按实际尝试编号。翻页、重连或补传保留编号。修复步骤与检查点引用同一回执时重复累计失败的问题。同一操作编号的结果冲突时阻止交付。

#### C7　按轮查看差异和恢复长任务

- 分开显示本轮变更、累计差异与当前文件。改名、删除、改回原文和外部编辑保留各自记录。恢复检查点保留已成功补丁的摘要，旧操作移出最近窗口后仍可防止重放。
- 保留最新目标、路径限制及检查缺口。同树搜索再次命中已读行时可带回相关历史片段。版本变化或修改后重新读取。恢复先核对同树差异，缺少有效回执时先核对本机结果。多棵候选树不自动选取。

#### C8　跨窗口撤销限时授权

- 设备按发起顺序同步授权，发送前重读当前状态。其他窗口撤销、退出或重新申请后，旧确认框和迟到的响应不能恢复过期授权。
- 写入前再次核对权限。断线撤销先在本机停用，提示重新同步并核对在途操作。删除、改名、安装依赖和交付继续单独确认。

#### C9　中断恢复与截图核对

- 撤销中途退出后逐项核对，允许继续撤销、还原到撤销前或恢复副本。遇到人工修改停止原地还原。服务端和桌面端在合并、推送及创建合并请求前核对撤销批次，即使内容与旧版本相同也须重新测试和审查。
- 截图及文本日志按账号、会话、有效期和模型能力核对。失效后可替换本轮材料，历史图片不会随接续自动发送。新增合成订单页面、预览与模型输入图片的像素比对。

#### 本机复测结果

- 13 个文件共 108 项专项测试通过，无失败或跳过。开发版 Electron 端到端、撤销时强制结束子进程、签名断网镜像、仓库检查、专项 ESLint 和 TypeScript 检查通过。
- 固定脚本驱动原生与 JSON 协议各 3 组，6 个独立仓库共修改 18 轮。每组首轮同一命令先失败再通过。独立桌面演练核对了变更卡、失败次数及合并条件，未执行交付。
- 55 分钟 Node 演练中写入 2 次，两个窗口均还原 60 条事件。带 Chromium 和独立数据库的长时版本两次超时，短程复跑通过。全仓验证提前停止，失败的通用浏览器会话用例单独复跑通过。本轮没有调用真实模型，未做实际读屏听读、正式签名和生产部署验收。

[使用帮助](使用帮助.md#在项目对话中连续开发) · [分组数据与失败记录](docs/design/代码开发项目对话第二阶段验收.md#后续本机复测) · [升级与回退](docs/生产环境离线部署.md#v0932-升级与回退) · [故障排查](docs/deployment/日志审计与运维.md#排查本机编程工作区)

## [v0.9.31] - 2026-12-22

### 智能体分级执行与回执核对

本版汇总[智能体改造升级方案](docs/design/智能体改造升级方案.md) A1 至 A4 的开发环境改造。在 [v0.9.25 任务恢复](#智能体任务恢复与交付核验)和 [v0.9.29 分级接入](#智能体分级路由与交付核验)的基础上，用户可以在原任务里分别处理核验故障、交付缺项和外部回执。分级执行默认保持观察模式。

#### 对话和应用如何选择执行方式

- 无需外部资料的请求可直接回答（L0）。单项只读请求（L1）只调用获准的工具，回退时不重复读取或自动追加绘图。手工选择工具、指定来源、纠正授权和停止任务仍沿用原入口。
- 多步协作（L2）按当前目标和范围取得证据。受控交付（L3）逐项核对文件格式、原稿和版本，保留已通过的文件，只补缺项。通用任务可识别明确要求交付的 Word、Excel 和 Markdown 文件，单格式应用沿用自己的导出规则。
- 专业应用、只读代码委托和明确选定的工具使用本次运行的持久回执。OCR 与 PDF 作业区分已提交和处理完成，作业编号变化、取消、失败页或缺页会阻止通过。计划与持续目标可以单独试用，固定工作流保留节点依赖、审批及原子收尾。
- 发送、发布和外部写入等高影响动作（L4）逐项确认。提交前重新核对权限、目标、参数、渠道绑定及内容，前一步审批不能授权后续动作。

#### 核验、恢复和交付

- 原生工具调用与 JSON 规划共用执行要求、工具权限、预算、取消和检查点。兼容端点返回完整 JSON 时按单个响应处理。原生空响应或截断计划可切换到兼容规划，保留已取得的结果。连续三次无效规划后停止。
- 核验前保存原答复、证据和文件版本。临时故障在原预算内最多追加一次请求，供应方兼容补发也计入上限。仍无结论时可在原任务「重新核验」。重复点击只接纳一次，重启后继续核验原结果。
- 补充业务信息会修订原任务，保留既有硬性约束。撤权、暂停、停止、执行租约失效或文件变化会阻止迟到结论提交。证据超出容量时可明确选择有权限且容量足够的核验模型。
- 外部写入返回 HTTP 202、确认丢失或结果未知时，保留操作记录并阻止重复提交。受控通知按渠道回执核对，最后一个成功回执与事务一并登记。停止后收到回执只更新核对清单，任务保持停止。
- 聊天任务卡、任务列表、详情和实时事件统一展示待核验、待提交与待核对回执。桌面和窄屏支持键盘操作。质量看板区分观察组和主动分级组，分别统计核验故障、业务补充、审批、人工核对、自动恢复、耗时和用量。

#### 试用与验收

- `AGENT_EXECUTION_ROUTING_MODE` 默认为 `observe`。开启 `active` 前限定 `AGENT_VERIFICATION_RECOVERY_USERS` 和 `AGENT_VERIFICATION_RECOVERY_SCENES`。回退时停止新分流，原任务保留接纳时的策略。未知版本保留原记录并等待兼容执行器。
- 升版前开发回归覆盖 225 个测试文件，1,154 项通过，0 项失败或取消。跳过的 3 项断网容器测试分别复测通过，聊天浏览器测试 8 项通过。此前部分容器运行超时。DeepSeek V4.1 Flash 最后一轮合成样本符合预期，早先两轮原生调用未返回有效分级。
- 验收范围和故障记录见下方链接。生产渠道投递、长期负载和成本基线尚未验证。本次更新源码版本，安装包和运行服务以实际构建、部署结果为准。

[使用帮助](使用帮助.md#核验未完成时如何处理) · [试用范围](docs/design/智能体核验恢复实施说明.md#分级执行) · [开发验收](docs/design/智能体验收与试用记录.md#开发环境工程验收) · [升级与回退](docs/生产环境离线部署.md#v0931-升级与回退) · [故障排查](docs/deployment/日志审计与运维.md#排查智能体核验与外部回执)

## [v0.9.30] - 2026-12-22

### 代码开发连续修改与交付核对

本版汇总 v0.9.29 项目对话上线前的修正和开发验收。源码版本已更新，安装包和生产服务仍以实际构建、部署记录为准。

#### 项目对话和桌面端

- 在当前会话按用户消息顺序定位开发轮次，沿所选工作树的创建记录查找测试。旧任务更新标题等信息后不会替代新轮次。多窗口重复提交同一签名查询时返回原答复，避免重复消费签名。
- 交付咨询与本机交付共用同版测试和审查核对。复核源码、差异、撤销批次、当前激活、镜像、必测命令和退出码。未处理讨论、分支变化及上次操作结果未知时提示核对，远程 CI 未查询时保持未知。咨询不会自动执行交付。
- 原生工具返回空内容后，同一运行在审批和恢复后继续使用 JSON。新轮次重新选择协议，外部请求不能指定内部回退状态。建树后规划器保留工作树与已读文件摘要，修改后清除旧摘要。未知写入先找回回执、核对差异，再补缺失检查。
- 为「本轮文件变更」标注可访问名称，核对开发模式、限时授权表单、Tab 顺序、Esc 关闭和焦点恢复。保留断线草稿、截图权限复核、限时授权撤销和人工交付确认。

#### 评测与回归

- 新增真实 Electron 和截图评测，测试设备独立续签心跳，收尾等待运行释放数据库租约。补充空响应、写入回执丢失、新进程恢复、撤权后拒绝读取知识库验收结论等组合测试。DAG 模型设置复用已有专用字段模块，保持治理阈值。
- DeepSeek V4.1 Flash 原生优先与 JSON 各有 3 组完整通过。每组在同一工作树实际修改 3 轮，分别核对 3、7、9 条保留断言。两组协议均有失败试跑，未达到连续三组通过的试用目标。
- 真实模型桌面链路和 Electron 交互回归分别通过。签名 Node 断网检查完成 55 分钟双窗口断线重连演练，重放 60 条事件，实际写入 2 次。带数据库的长时浏览器检查、真实截图模型和全仓回归仍有失败，未验证正式签名、生产部署及读屏听读。

[使用帮助](使用帮助.md#在项目对话中连续开发) · [联合验收与失败记录](docs/design/代码开发项目对话开发环境联合验收.md) · [升级与回退](docs/生产环境离线部署.md#v0930-升级与回退) · [故障排查](docs/deployment/日志审计与运维.md#排查本机编程工作区)

## [v0.9.29] - 2026-12-22

### 智能体分级路由与交付核验

- 完成 L0 至 L4 分级策略的开发环境接入。观察模式保持默认，主动路由按账号和场景受控启用，L4 高影响动作继续逐项审批。
- 统一普通聊天、专业应用、只读项目和自动化任务的执行提示、交付格式清单、持久工具回执和事务状态。应用作业和外部渠道不能用模型自述或历史摘要冒充完成。
- 完成空模型响应、流式与 JSON 协议回退、核验候选版本、租约、停止、撤权、目标修订和未知策略版本的恢复边界。外部回执未知时保留人工核对，不自动重放。
- 同步任务列表、任务详情、聊天卡和实时事件的回执状态，补充 Word、Excel、Markdown 交付识别及开发环境专项文档。
- [开发环境专项](docs/design/智能体验收与试用记录.md#开发环境工程验收)覆盖 225 个测试文件。常规轮次通过 1,154 项，跳过的 3 项断网容器测试单独复测通过。聊天浏览器测试通过 8 项。真实模型使用 DeepSeek 合成样本。生产渠道投递和长时间稳定性仍需单独验证。配置和回退见[实施说明](docs/design/智能体核验恢复实施说明.md#开启与回退)。

### 代码开发项目对话、执行恢复与限时授权

本版覆盖 C5–C9。完整桌面客户端的项目对话支持中途补充、查看本轮变更、接续未完成的工作和按轮撤销。限时授权默认关闭，提交、推送、合并和发布继续由用户单独确认。

#### C5　明确操作范围和接续方式

- 问答和计划保持只读。「开始实施」核对原计划、约束和目标工作树。编程模式区分业务字段与进度查询，支持同时要求修复和解释、指定可改与禁改文件、只补某模块测试或仅复测。改名检查源和目标。「只修改某个模块」先只读核对，再由用户确认文件路径，沿用原任务的禁止事项。
- 询问进度不撤销审批。执行或核验中可追加要求，新限制生效后原批准和旧结论失效。重复发送使用请求标识去重。
- 等待输入且可恢复时沿用原任务与剩余预算。已结束的任务仅在有安全接续点时提供「回到原工作树继续」，另开关联轮次并保留原结果。预算耗尽、主动停止或操作回执未知时不自动重排。
- 同一签名查询从多个窗口同时重试时只写入一次。选择较早的工作树时，按它的创建记录查找开发轮次与测试。镜像、激活批次、源码或撤销状态改变时，旧证据不能证明当前版本通过。
- 询问能否合并时直接汇总已有回执，按需核对本机分支、测试、独立审查和未解决讨论。已签名的桌面核对摘要可随对话回看，未查询的远程 CI 标为未知。

#### C6　查看执行过程和失败原因

- 根据已选操作和真实回执展示下一步、搜索命中位置、读取范围、写入路径及检查诊断。按工作树、目标修订和阶段分组，保留补充要求的接收与应用时点。按工作树、命令、参数和数据库选项给复测编号。步骤和检查点引用同一测试结果时只统计一次，编号相同但证据冲突时暂停交付。失败和复测分别列出退出码，跨页保留编号。选中文本时暂缓重绘，取消选择后补上最新状态。
- 支持展开操作组、查看更早记录和断线增量读取。局部统计标注「已加载」。总用时与初始排队、审批等待、模型规划和本机请求耗时分开显示。修复 Esc 取消提及菜单后输入框残留占位符的问题。

#### C7　区分本轮变更与累计差异

- 本机按路径保留首末版本和改名关系。变更卡显示文件数、可确认的净增删行及前三个文件。改回原文标为「无净变化」，外部修改分段展示。累计差异继续用于行级讨论、同版检查和独立审查。
- 原生工具没有返回内容时，本轮切换到 JSON，审批恢复后仍使用该协议。下一轮重新按模型能力选择。建树后保留当前工作树和刚读取的文件摘要，修改后清除失效摘要。
- 原生工具调用和 JSON 规划共用操作范围和检查点。长任务保留最新目标、约束、历史文件索引和检查缺口。同树搜索再次命中已读行时可带回有限的历史片段，修改前仍须确认版本。恢复检查点包含已成功补丁摘要，避免旧写入离开最近记录后再次执行。补丁后中断，恢复时先核对差异。独立审查暂不可用时可单独重审同一版本。
- 回执上报中断时仅补传原结果。「核对本机结果」按原操作标识找回服务端记录或桌面签名回执。无法确认时保留人工核对入口。

#### C8　管理限时授权

- 多窗口按顺序同步授权状态。撤销后拒绝旧确认框返回的许可，在途写入重新核对本机授权。断网时先停用本机授权并提示确认服务端状态。

- 试用账号可在已创建的隔离工作树内授权 10、30 或 60 分钟。范围绑定账号、设备、项目激活批次、会话、工作树、确切文件和完整测试参数。新建文件与独立数据库需显式选择，删除、改名和安装依赖仍逐项确认。
- 应用中心「代码开发 → 管理限时授权」可查询本人近 90 天的记录、有效期、执行次数及撤销状态。系统管理员可以紧急停用全站限时授权。重新开放后旧授权不会恢复。
- 新增 PostgreSQL 迁移 `202612220001_workspace_authorizations` 和试用名单 `PIVOT_WORKSPACE_AUTO_AUTH_TRIAL_USERS`。名单留空时保持逐次确认。

#### C9　安全撤销和项目附件

- 撤销前预览路径并在桌面确认，仅处理最近一次尚未交付且记录完整的修改。人工保存、路径冲突或基线变化会阻止原地操作。中断后可以核对文件，按实际版本继续撤销、还原到撤销前或恢复到副本。合并、推送与合并请求会核对撤销批次。撤销后即使内容恢复到旧版本，也需重新复测和审查。
- 每轮最多 5 份截图或 UTF-8 文本日志，日志合计不超过 32 KB，图片另受站点限制。运行中可追加资料，失效后可替换本轮附件并继续。预览和发送均复核访问权限，后续轮次不会自动重发历史图片。

#### 本版验证范围

本机补充验证中，扩大后的专项回归 108 项全部通过，无跳过。固定脚本分别驱动原生和 JSON 协议，各 3 组、每组同树修改 3 轮，均通过签名断网镜像内的命令和保留用例。55 分钟连续演练中，其中一个窗口断线重连后，两窗口均还原了 60 条事件。Electron 输入至变更卡和合并咨询、窄屏、键盘焦点、可访问名称、撤权及截图像素核对通过。仓库检查、专项 ESLint 和类型检查通过。全库测试未完成。详见[失败与复跑记录](docs/design/代码开发项目对话第二阶段验收.md#失败与复跑)。

后续[开发环境联合验收](docs/design/代码开发项目对话开发环境联合验收.md)补充了真实模型、桌面端与回归结果。下文保留首次验收记录。

首次专项回归 83 项通过，无失败或跳过。Electron 端到端测试 1 项、使用开发签名镜像的断网容器测试 2 项通过。已验证授权迁移回退与重复初始化。模型使用本机模拟服务，一小时场景采用模拟时间序列。全仓检查在已有 DAG 文件体积门禁停止。尚未完成真实模型对照、真实一小时连续运行、读屏软件实测、生产签名和部署验收。

[使用帮助](使用帮助.md#在项目对话中连续开发) · [验收记录](docs/design/代码开发项目对话第二阶段验收.md) · [升级与回退](docs/生产环境离线部署.md#v0929-升级与回退) · [故障排查](docs/deployment/日志审计与运维.md#排查本机编程工作区)

## [v0.9.28] - 2026-12-22

### 三维建模多模型导入与工作台控件清理

在「应用中心 → 三维建模」打开项目后，可以一次多选或分次追加本地模型。导入完成后，画布下方显示模型数量、包围盒和三角面总数，右侧「对象属性」可切换和调整每个文件。

#### 导入与场景编辑

- 项目详情或对话场景载入期间禁用导入。连续选择的批次按顺序处理，避免后一次选择使前一批正在读取的文件失效。状态栏显示读取进度、批次结果、失败文件名和原因，保留成功项。
- 新模型按包围盒沿 X 轴错开放置。可在画布点选或从「已导入模型」切换，分别调整缩放、三轴位置、旋转和材质。切换后保留各自的撤销与重做记录。调整后更新取景和尺寸，移除后同步标题、选择与面数，清空后禁用导出。
- 桌面端打开属性抽屉时为画布留出空间。窄屏工具栏换行，导入后默认收起属性，展开时显示在画布下方。收起的抽屉不参与键盘导航。
- 单文件上限 16 MiB，累计上限 30 万个三角面。超出面数的文件在加入场景前提示。合并导出仍受单个输出文件 16 MiB 和格式校验限制。

#### 参数项目与导出

- 「对象属性」提供添加、移除和切换参数对象的入口。修复切换时提交上一个对象的修改导致选择丢失的问题，建模助手按实际选中对象继续编辑。
- 参数项目按账号保存在服务端，保留最近 30 版。可在「项目历史版本」恢复到画布，支持撤销，再次保存会新增一版。空白项目显示 0 个对象。
- 移除旧侧栏对象树、项目表单、旧版消息和重复列表请求，清理对应样式及隐藏格式字段。顶栏「导出模型」直接使用所选菜单项，Esc 可收起菜单并返回按钮。保留宿主页的文件校验、账号复核、下载确认与取消，以及 Blender 逐次审批。
- 首次成功导入本地文件会替换参数画布，存在未保存的非空参数改动时先确认。返回项目列表、返回应用中心或关闭工作台时提示保留改动。本地网格只在隔离页处理，离开前须另行导出。组合 GLB 回读按一个文件管理，需分别编辑时请保留各源文件。

#### 验证范围

两条跳过的浏览器用例已按当前控件重写。三维相关浏览器专项 13/13 通过，无跳过，覆盖重叠批次、部分失败、加载锁定、独立编辑、六种格式导出与五种格式回读、版本恢复、取消下载和账号切换。沙箱运行时 16/16、三维接口及隔离 PostgreSQL 测试 3/3、应用中心端到端测试 1/1 通过。应用入口测试按实际流程新建并打开项目，重试后按网页端和桌面端分别核对可见应用数。

浏览器中的助手与 Blender 审批使用模拟响应。未执行全仓测试、真实 Blender 操作或生产发布。本条记录源码版本。

[操作指南](使用帮助.md#311-三维建模) · [格式与限制](docs/design/离线HTML沙箱.md#轻量三维建模与本地预览) · [升级与回退](docs/生产环境离线部署.md#v0928-升级与回退) · [问题排查](docs/deployment/日志审计与运维.md#排查轻量三维建模与导出)

## [v0.9.27] - 2026-12-22

### 代码开发项目对话与连续修改

在完整桌面端打开「应用中心 → 代码开发 → 对话」，可以在同一会话中查代码、讨论方案、修改、复测和查看差异。普通项目消息直接发送，显式 `/task @workspace` 仍可创建旧版草案。聊天通用智能体开关保持独立。

#### 项目对话与操作权限

- 新会话默认「问答」。「计划」只读调研，支持「开始实施」。「编程」按本轮明确要求开放修改或复测。仅需解释或禁止修改时收紧为只读。首次发送提示模型会接收的资料，用户可选择在本轮授权有效期内继续只读查看项目。
- 发送按钮和回车共用分派逻辑。项目身份未同步、应用停用或发送失败时保留输入。输入框上方可选模式和工作树，项目栏提供差异、编辑器和项目管理入口。窄屏收起低频操作，键盘发送后恢复焦点。
- 新增 `POST /api/apps/code-workspace/turns`。用户消息、轮次映射和新运行在同一事务内保存。按账号、会话和请求标识去重，同标识不同内容返回冲突。询问进度读取实际回执，追加要求更新目标修订并使旧审批失效。
- 依据本机创建回执核对原任务、设备、会话、项目、激活批次及工作树归属。多棵工作树时先选择。工具调用、设备领取和执行前复核权限。创建工作树、修改、安装和检查逐项确认。提交、推送、合并、快照恢复和清理保留人工入口。

#### 执行、恢复与审查

- 原生工具和 JSON 规划共用受限直连目录。项目答复不再默认触发通用语义核验。空原生响应转兼容规划，缺少有效操作或答复的 JSON 有界重试。仅在模型上下文中省去相同回执副本，保留原始证据。
- 修改前检查重复路径和覆盖摘要，冲突后重新读取文件。项目对话及详情展示已读、已改文件、测试命令、退出码和差异。支持原命令复测及同版重审。来源、源码、分支或授权变化时重新核对，结果未知时先查回执。
- 独立审查结合完整累计差异、已核实的前序目标、本轮写入路径和补充要求，避免把前轮修改误判为越界。检查、讨论、分支与远程 CI 仍分别约束交付。未启用项目自动写授权或原地按轮撤销。

#### 验证与限制

- 升版前的专项回归 65 项通过。另完成 Electron 项目登记、发送失败重试、窄屏、差异讨论、重载和撤权测试。桌面交互测试与真实模型评测分开执行。
- DeepSeek V4.1 Flash 在合成订单仓库中通过 JSON 路径连续完成三轮实际修改、断网测试和独立审查，后续合并条件问答超时。原生优先组第三轮写入后超时。两组最终补丁离线复核均通过 9 条保留断言，原生组第三轮仍缺原运行审查。旧草案组未完成首轮修改。
- 实测使用签名演练镜像和模拟审批，部分用量为估算。前次全仓验收在 DAG 文件体积门禁中止。源码升版未重新构建或发布安装包，未验证正式签名和真实远端交付。

[使用帮助](使用帮助.md#在项目对话中连续开发) · [实施与验收](docs/design/代码开发项目对话实施与验收.md) · [真实模型对照与逐轮差异](docs/design/代码开发真实模型对照评测.md) · [升级与回退](docs/生产环境离线部署.md#v0927-升级与回退)

## [v0.9.26] - 2026-12-21

### 工作流模型与思考程度全链路统一、三维建模空白/AI/多模型叠加导入及对话 Blender 入口收口

- **工作流编排与新建任务模型选择器统一**
  - 「配置节点参数」向导弹窗（`client/chat/dag-wizard.js`、`client/chat/styles/workspaces/agent/agent-dag-input-wizard.css`）中的「节点模型」统一升级为全局 `.app-model-combo` 融合胶囊 + 四档思考程度滑块，修复下拉框高度与下方说明文字重叠问题，并过滤「更多设置」中重复渲染的 `thinkingEffort` / `thinking_effort` 独立输入框。
  - 修复向导弹窗及右侧属性面板（`client/chat/dag-inspector.js`）思考芯片灯泡与重置 SVG 图标缺少描边属性导致的实心黑点问题；同时为向导 `modelSelect.dataset` 和 `addEventListener` 补充空安全保护。
  - 「新建任务」弹窗（`client/chat/styles/base/chat-shell.css`）将 `.agent-model-picker.has-thinking-slot` 合并为全局一体式融合胶囊外观，并隐藏胶囊内冗余的文本/视觉/推理能力图标（`#agent-selected-model-caps`）。
- **工作流全部大模型节点 `thinkingEffort` 后端透传补齐与专项验证**
  - 继 `agent.llm` 之后，为 `agent.content_review`（`server/services/agent-content-review.js`）和 `agent.delegate`（`server/services/agent-tools-delegation.js`）补齐 `thinkingEffort` 参数接收与透传，覆盖普通调用、结构化输出（`requestStructuredOutput`）、原生不支持降级及 JSON 修复调用（同步更新 `server/services/agent-tools.js` schema）。
  - 新增专项断言测试 `tests/agent-thinking-effort-passthrough.test.js`（3/3 通过），并在本地启用推理模型 `deepseek-v4.1-flash`（ID `208`）上完成 `off / low / high` 三档端到端调用验证（均准确返回 `323`）。
- **三维建模空白项目、AI 描述创建与多模型叠加导入**
  - 新建三维项目弹窗（`client/chat/apps-workbench-modeling-3d.js`、`client/chat/styles/workspaces/apps/apps-shell.css`）保留原有三种基础形状下拉项，新增 **`空白项目`**（`{ empty: true }`）和 **`AI 描述创建`**（复用 `POST /apps/modeling-3d/assistant` 按描述直接生成初始参数模型）。
  - 前后端同步支持 `{ empty: true }` 空白项目（`server/services/modeling-3d-projects.js`、`server/services/modeling-3d.js`、`client/chat/modeling-3d-projects.js`、`client/common/sandbox-model-studio.mjs`、`client/common/sandbox-model-viewer.mjs`），不影响 Blender 任务的 `validateModelParameters()` 严格校验；修复空白项目进入时因 `show()` 拒绝空网格导致旧长方体残留的问题。
  - 在三维建模工作台顶栏恢复 **`导入模型`** 按钮，并升级为**多模型叠加导入**（支持 `.glb` / `.gltf` / `.obj` / `.stl` / `.ply` 叠加挂载、独立切换、移除、三轴位置/旋转/整体缩放及材质覆盖，且编辑均接入撤销/重做历史与合并导出）；从非空未保存参数化场景切换导入时弹出全局确认提醒（`confirm-import`）。
- **三维建模「对象属性」三态重构与 UI 细节**
  - 按 **空白项目 / 参数化项目 / 本地导入模型** 三态动态切换右侧「对象属性」抽屉（`syncInspectorMode()`）：空白项目仅显示「添加长方体 / 圆柱体 / 球体」引导（已移除与顶栏重复的「导入模型 / AI 助手」按钮）；参数化项目新增多部件 **`当前对象`** 下拉切换并保留默认折叠的 `Blender · 本机执行`（收到 `studio-job` 自动展开）；本地导入模型仅显示「导入模型编辑」，消除与「整体变换」的重复。
  - AI 建模助手弹窗中的 **`停止`** 按钮（`#stop-ai`）改为全局红色危险按钮 `.btn-danger-outline`。
- **对话侧主动 `blenderMode` 开关下线**
  - 移除对话 `@` 菜单中的主动「Blender 建模」选项（`client/chat/chat-auto-route.js`），并停止 `@blender` / `/task @blender` 在普通对话中自动开启持久 `blenderMode`（`client/chat/chat-task-suggestion.js`），将建模与 Blender 执行统一归口到「三维建模」应用；保留应用内「带到对话」会话级接口及历史只读预览能力。

#### 验证范围

- `node scripts/build_chat_css.js`、`node scripts/check_safe_html_usage.js`、`node --check` 全部改动文件通过。
- `node --test tests/agent-thinking-effort-passthrough.test.js`（3/3）、`node --test tests/agent-content-review-node.test.js tests/agent-delegation-role-policies.test.js`（11/11）、`node --env-file=.env --test tests/modeling-3d.test.js`（3/3）通过。
- `node --env-file=.env --test --test-force-exit tests/chat-blender.test.js` 3/4 通过（既有测试桩 `tests/security-chat/chat-route-harness.js:111` 同步 `prepare` 为空导致失败，与本次改动无关）。
- 真实浏览器端点击复测暂未完成（Chrome 远程调试端口未开启）。

## [v0.9.25] - 2026-12-21

### 智能体任务恢复与交付核验

当报告已经生成、最后一次核验超时时，试用范围内的新任务会保留原文件和进度，在剩余预算内仅重试核验。仍未取得结论时，可在原任务选择「重新核验」，无需重复提交需求。

#### 任务处理与交付

- 聊天任务卡、运行详情和代码工作区区分等待补充、复查授权、核验受阻、等待提交和待核对回执。断线时保留任务标题与最后确认的状态，支持重新连接、停止和键盘操作。
- 缺少统计月份等业务事实时只追问缺项。补充要求后沿用原任务和累计用量，重新计算受影响的检查。缺少文档格式时，从已登记的原始文稿补导，保留已有文件。
- 核验材料超出模型容量时，先合并完全相同的长回执，保留每次操作的状态和顺序。仍超限时允许用户明确选择容量足够的授权模型，仅核验本次结果。
- 显式只读代码委托限制为已授权项目的查看、检索和差异核对。高影响操作按目标、参数和任务修订逐次确认。受控通知等待渠道回执，发送结果不明时停止重发，提供人工核对入口。

#### 执行、恢复与运维

- JSON 规划与原生工具调用共用执行控制和交付收尾。核验前保存候选答复及证据版本，提交前复查账号、来源、文件、未决操作、任务修订与执行租约。两个窗口同时请求核验时只认领一次。
- 单轮核验最多发出两次请求，包含供应方兼容补发。保留累计预算和重复失败记录，非空生成结果遇到供应方全零用量时使用估算。暂停、停止或租约失效后拒绝迟到结果。
- 增加 L0 至 L4 场景和操作分级记录。质量面板按顶层任务统计完成率、人工处理、核验故障、自动恢复、Token 和耗时分位数。普通对话保留原开关，既有任务与 DAG 工作流沿用原策略。
- **升级需要数据库迁移。** 新增 `202612210001_agent_verification_candidates`。按账号和场景试用，默认不启用。先升级读取端与工作线程，再开放新任务。

#### 验收范围

智能体及关联测试 884 项、聊天浏览器专项 7 项通过。DeepSeek 合成样本最终复测通过。全仓验收未全部通过，导图容量用例已单独复测通过，Windows 前台窗口、三维建模和相关全库恢复问题另行处理。本版记录源码变更，未发布生产制品。

[使用帮助](使用帮助.md#核验未完成时如何处理) · [升级与回退](docs/生产环境离线部署.md#v0925-升级与回退) · [实施说明](docs/design/智能体核验恢复实施说明.md) · [验收与试用记录](docs/design/智能体验收与试用记录.md)

## [v0.9.24] - 2026-12-21

### 三维建模工作台重构、服务端永久保存、PPT 工具栏合并与全局融合模型选择器统一

- **三维建模项目服务端数据库永久保存**
  - 新增 PostgreSQL 迁移 `202612210101_modeling_3d_projects`（`modeling_3d_projects` 表与 `(user_id, updated_at DESC)` 索引），按账号隔离持久化参数场景 JSON 与最近 30 个历史版本，跨重启、跨设备保留；继续保持不上传原始导入网格文件的隔离边界。
  - 新增仓储层 `server/repositories/modeling-3d-projects.js`、服务层 `server/services/modeling-3d-projects.js` 及受控 REST 接口（`GET/POST /apps/modeling-3d/projects`、`GET/DELETE /apps/modeling-3d/projects/:id`、`POST /apps/modeling-3d/projects/import`），支持乐观锁版本冲突检测（`409`）与审核登记（`scripts/raw_sql_review.json`）。
  - 前端 `client/chat/modeling-3d-projects.js` 切换至服务端接口，并在首次读取列表时自动一次性迁入旧版浏览器 IndexedDB 项目（单批上限 50 个）。
- **三维建模默认项目列表与弹窗新建**
  - 打开「三维建模」默认进入全宽「项目列表」页（对标 PPT 文稿列表布局，去除重复内层标题与多余留白），复用全局 `.table-container` / `.data-table.compact-table` 与居中 `.pagination.workspace-pagination`。
  - 合并单行工具栏（左侧「搜索项目名称 + 查询 + 重置」，右侧「新建项目 + 刷新」）；支持查看对象数、版本（`vN`）、更新时间，操作列提供绿色主按钮「打开」与确认后「删除」。
  - 点击「新建项目」弹出全局居中紧凑弹窗（移除右上角关闭按钮，仅保留底部「取消 / 创建项目」），填写项目名称与初始形状创建后刷新列表，从操作列进入建模。
- **三维建模工作台沉浸式重构**
  - 清理原左侧整栏与顶栏项目名称输入框/冗余新建/另存按钮，改为全宽全高三维画布并隐藏底部状态行，优化 `GridHelper` 透明度与三点柔和光照（主光、辅光、背侧轮廓光），左上角视图工具栏改为毛玻璃悬浮胶囊。
  - 顶栏右侧精简重排为：`AI 助手` | `带到对话` `对象属性` `保存` | `导出模型` | `Blender 连接状态`；「导出模型」合并格式下拉与按钮为无箭头弹出菜单（GLB / glTF / OBJ / STL / PLY / USDZ）。
  - 「AI 建模助手」改为按需打开的悬浮弹窗（更窄更高，隐藏冗余对象徽标）；「对象属性」改为右侧平滑滑入的紧凑悬浮抽屉（含三轴着色、Hex 色值实时回显、单行整体变换与绿色主按钮「提交操作」），收到 Blender 渲染输出或审批通知时自动展开。
- **全局统一融合式模型切换与四档思考程度滑块**
  - 将融合式圆角胶囊与四档思考滑块浮层（`无 / 低 / 高 / 极高`、模型名、重置图标、刻度圆点与白色圆环滑块）沉淀至全局主题表 `client/common/styles/theme.css`，并正式写入 `开发规范.md` 第 5.3 节第 5 条作为硬性规范。
  - 同步更新 `client/chat/styles/base/chat-shell.css` 并重新编译全站 CSS 包，让所有复用 `apps-model-selector.js` 的存量应用（公文写作、PPT 制作、知识库、智能体/自动化等）统一切换为无箭头融合胶囊与四档滑块样式。
  - 三维建模后端 `server/services/modeling-3d.js` 与桥接层 `client/chat/modeling-3d-bridge.js` 补齐 `thinkingEffort` 校验、本地持久化与透传。
- **PPT 制作文稿列表工具栏精简**
  - 移除重复的「我的演示文稿」内层标题与副标题说明，将创建操作按钮组与筛选区合并为同一行工具栏：左侧为「智能制作 PPT / 模板库 / 完整制作记录 / 更多创建与导入」，右侧为紧凑筛选控件 +「重置」+ 最右侧「刷新」。
- **升级与验证**
  - 从 v0.9.23 升级需执行新 PostgreSQL 迁移 `202612210101_modeling_3d_projects`（服务启动时自动应用），并同步重新构建的 `client/chat/chat.*.css`。
  - 已验证：PostgreSQL 集成测试 `tests/modeling-3d.test.js`（3/3，含迁移、鉴权、冲突 `409`、跨账号隔离、迁入幂等与删除）、`check_no_new_raw_sql.js`、`check_pg_migration_coverage.js`（265 条）、`check_pg_index_baseline.js`（271 条索引）、`check_architecture_boundaries.js`、`check_safe_html_usage.js`、`check_syntax.js`（3241 文件）及多轮 Playwright 桌面/移动端/深浅色截图核对。

## [v0.9.23] - 2026-12-21

### 三维建模专业工作区与 Blender 专用引擎

- **修复已授权却提示不可用**　关闭聊天内显式通用任务时，Blender 建模请求曾落入普通问答。现在从输入框「@ → Blender 建模」进入专用流程，同一对话可连续输入要求，点击标签上的「×」退出。保留 `@blender` 和 `/task @blender` 入口。缺少设备、授权或工具权限时给出对应提示。
- **对话和应用互通**　已核验的参数模型提供交互预览、在三维建模中打开、Blender 渲染和 GLB 导出入口。应用可将当前场景和选中对象带回对话。再次导出可复用已核验参数，每次本机操作单独确认。
- **场景和 AI 编辑**　支持从画布或列表选择对象，组合长方体、圆柱体和球体，编辑尺寸、位置、旋转、颜色、金属度和粗糙度。助手结合选中对象和最近对话提出参数修改，支持撤销、重做和停止生成。
- **Blender 执行和验收**　专用引擎复用队列、授权、审批、检查点和审计，按本机回执核验结果。增加带偏移的圆柱差集、并集和交集，修复布尔加工后原面和切面可能丢失材质的问题。支持保存 .blend、渲染 PNG 和导出 GLB、OBJ、STL。
- **本机项目和交付**　可新建、保存、另存和恢复本机参数项目。每个项目保留最近 30 个保存版本，检测多窗口保存冲突。浏览器端保留六种格式导出，导入的静态网格继续在隔离页处理。

[使用帮助](使用帮助.md#311-三维建模) · [执行与权限](docs/design/本机浏览器与专业软件.md#blender) · [联调记录](docs/design/本机浏览器与专业软件验收.md#v0923-三维建模联调) · [升级与回退](docs/生产环境离线部署.md#v0923-升级与回退)

## [v0.9.22] - 2026-12-21

### 编程对话输入框融合、工具直连优化与 Web 端会话过滤

- **输入框与任务控制全面融合（Codex / Claude / Antigravity 风格）**
  - 在 `#chat-task-approval-dock` 下方新增 `#chat-task-control-dock`（`client/chat/partials/workspaces/chat-shell.html`、`client/chat/chat-task-render.js`、`client/chat/styles/base/chat-task-execution.css`），将 `继续 / 续跑任务 / 改用普通问答重试 / 查看提交决定 / 重新连接` 收敛为输入框上方的紧凑停靠条，并移除执行记录卡片头部重复按钮与卡片内重复需求标题（无 dock 宿主 DOM 时保留回退）；用户主动停止任务（`cancelled`）后不再弹出继续/续跑条。
  - 在 `client/chat/chat-task-controller.js` 新增 `activeControlTarget()`、`activeStoppableEntry()`、`stopActive()`；联动 `client/chat/chat-generations.js` 在后台任务运行期间隐藏 `#send-btn` 并显示统一的 `#stop-btn`（`停止任务`）；`client/chat/engine.js` 的 `cancelCurrentChatAgent()` 在无普通流时直接停止当前活跃任务。
  - 优化任务回答展示与续跑体验：`needs_input` 等非终态期间隐藏未核验的中间正文；`partial`（任务部分完成）的兜底正文默认折叠收进「查看本轮阶段性说明」（`.chat-task-partial-answer`）；点击「续跑任务」创建新子任务时，在对话流下方追加新助手消息气泡承接续跑（`client/chat/chat-task-actions.js`），完整保留上一轮记录与阶段性说明。
  - 补齐刷新页面后历史记录完整性：`client/chat/render-messages.js` 在 `appendMessage()` 中重新挂载 `stats.agentRunId` 对应的历史执行记录卡片；`server/services/agent-task-drafts.js` 在启动任务时通过 `repositories/sessions.insertMessage` 将用户请求写入 `messages` 表。
  - 优化「Agent 任务草案」弹窗（`#chat-task-draft-modal`）：扩大弹窗可用尺寸并收紧头部、表单、步骤列表与底部操作栏间距，减少垂直滚动条出现。
- **编程智能体工具调用链路优化**
  - 在 `server/services/agent-runtime/progressive-tool-discovery.js` 与 `server/services/agent-runtime/run-preparation.js` 中，仅对显式绑定 `workspaceTarget` 的编程任务直接向规划器暴露已授权核心工作区工具（`workspace.inspect / read / search / symbols / definition / references / git_status / git_diff / analyze / git_conflicts / patch / test / git_worktree`），预填真实 `catalogVersion` 与 `toolRef` 到 `toolDiscoveryState`，并移除规划列表中的 `tools.batch_read` 避免误调浪费轮次；高风险工具（`git_push / git_merge / git_worktree_remove / restore_snapshot / git_pr`）与非工作区 MCP 工具仍严格隔离，全部审批、授权与沙箱校验保持不变。
  - 修复 `server/services/agent-tools-discovery.js` 与 `server/services/tool-chain-status.js` 中 `TOOL_BATCH_READ_FORBIDDEN` / `TOOL_BATCH_READ_INVALID` 的失败提示，明确引导需单独确认授权的工具改用逐个调用。
  - 修复 `server/services/agent-runtime/run-lifecycle.js` 多次断点续跑时重复叠加 `断点续跑：` 前缀的问题（并在前端 `displayTitle()` 同步去重）。
- **Web 端隐藏代码开发相关对话记录**
  - `server/routes/sessions.js` 的 `GET /api/sessions` 新增 `excludeWorkspace=true` 过滤参数（同步应用于列表与 `countQuery` 计数）；`client/chat/sidebar.js` 与 `client/chat/sidebar-search.js` 在 Web 端（无 `window.pivotDesktop`）自动传参隐藏已绑定 `workspace_project_binding` 的会话，桌面客户端不受影响。
- **测试补充与修复**
  - 新增 `tests/workspace-tool-discovery.test.js`（3 项用例），覆盖默认元工具隔离、代码项目直连核心工具与高风险隔离、预填发现状态及 `TOOL_BATCH_READ_FORBIDDEN` 提示文案。
  - 修复 `tests/chat-ux-enhancements.test.js` 中 `P0 布局` 用例对 `#chat-header-actions button` 的断言，过滤掉位于 `[hidden]` 容器内的隐藏按钮。

**升级与回退**　从 v0.9.21 升级无新增数据库迁移、依赖或必填配置；同步更新主服务与前端静态资源（含重新编译的 `client/chat/chat.*.css`）并重启即可。

**验证范围**　`npm run build:chat-css`、`node scripts/check_chat_assets.js`、改动 JS 文件 ESLint、`tests/chat-task-and-apps-hardening.test.js`（3/3）、`tests/workspace-tool-discovery.test.js` 与渐进式发现回归套件（33/33）、`tests/chat-ux-enhancements.test.js` 的 `P0 布局`（1/1）均通过。未运行依赖独立 PostgreSQL 的测试（当前环境未配置 `DATABASE_URL`）。

## [v0.9.21] - 2026-12-21

### 编程对话交互体验、执行记录与任务详情页深度优化

围绕本机编程项目（`code-workspace`）在对话中的发起、授权、执行反馈及任务详情查看链路，完成以下问题修复与界面优化：

- **执行记录卡片布局与视觉重构**
  - 新增标题展示清洗（`displayTitle`），在执行记录卡片、折叠摘要与授权停靠标签中去除前导 `@workspace` 指令前缀，避免向用户重复暴露内部命令标记。
  - 将轮次进度（`本段 X/Y 轮 · 累计 X/Y 轮`）上移至卡片头部摘要行右侧并按需精简显示（本段与累计一致时显示 `X/Y 轮`），消除孤立占位行；头部状态文本按 `data-tone` 呈现轻量胶囊底色并增加折叠箭头旋转过渡。
  - 移除 `ol.chat-task-records` 内层圆角边框与灰底，消除“卡片套卡片”视觉冗余；优化步骤行内边距、`查看说明` 展开箭头及说明块层次。
  - 新增 `.chat-task-footer` 底部栏：左侧紧凑放置操作按钮（`任务详情 / 转为计划 / 另存模板`，高 `26px`），右侧内联展示 `结果已通过核验` 胶囊徽章（存在 `missing` 待补充项时保留在 `.chat-task-verification` 内并独立成行以兼容既有断言）。
- **项目状态栏融合与弹窗按钮统一**
  - 将原独立的 `#chat-project-status` 横幅收敛至聊天顶栏 `.chat-header`：标题旁显示项目徽标 `#chat-project-badge`，右侧操作区 `#chat-header-actions` 内联显示状态与「项目管理」入口，不再遮挡会话内容。
  - 移除任务草稿弹窗左下角冗余关闭按钮 `#chat-task-draft-dismiss`，右上角 `#chat-task-draft-close` 统一为全局红字红框按钮（`btn-secondary btn-danger-outline`）。
- **编程对话请求显示、草稿冲突与运行态联动修复**
  - 修复 `@workspace` 任务草稿在发起后未及时渲染用户消息气泡且未同步清理输入框草稿状态导致重复弹出「另一设备有一份不同的草稿」冲突提示的问题（`client/chat/chat-task-drafts.js`）。
  - 为 `chat.tasks` 新增 `activeSummary()`，并与输入框（`client/chat/chat-ux-composer.js`）联动，使任务执行期间输入框实时呈现 `.is-generating` 运行态指示与占位提示。
  - 修复 `@workspace` 短指令（如「阅读项目」）被通用 `goal.length < 16` 规则误拦截为「暂不可执行」的问题（`server/services/agent-task-drafts.js`）。
- **授权与工具执行记录准确性修复**
  - 修复发现类元工具（`operationKey === ''`）在 `tool.started` / `tool.completed` 事件中因缺少每次调用唯一标识而误判为 `结果待确认`（`uncertain`）的问题：在 `server/services/agent-tool-orchestrator.js` 生成 `meta:<uuid>` 并在 `server/services/chat-task-presentation.js` 按此合并状态。
  - 强化执行卡片顶部「停止任务」按钮（`.chat-task-btn-danger`）的红字红框视觉辨识度；将授权确认区的「本次允许 / 拒绝并停止 / 查看完整范围」按钮统一收紧为 `28px` 高。
- **编程任务详情页深度优化**
  - 重构 `client/chat/apps-workbench-code-workspace.js` 与 `client/chat/styles/workspaces/apps/code-workspace.css` 中的任务详情视图：新增 `.cw-detail-head`、`.cw-detail-metrics`、`.cw-detail-section`、`.cw-detail-card`、`.cw-events-scroll` 与 `.cw-detail-list`，修复「测试回执 / 独立审查」空态多余圆点。
- **测试断言同步**
  - 更新 `tests/chat-input-menu.test.js` 与 `tests/security-chat/rendering-streams.js` 正则断言以匹配可选链调用 `chat.taskSuggestion')?.(?:promoteFromInput|tryPromoteFromComposer)`。

**升级与回退**　从 v0.9.20 升级无新增数据库迁移、依赖或必填配置；同步更新主服务与前端静态资源（含重新编译的 `client/chat/chat.*.css`）并重启即可。

**验证范围**　`npm run build:chat-css`（6 个合并样式包）、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）、`npx eslint client/chat/chat-task-render.js` 及 `node --test tests/chat-task-and-apps-hardening.test.js`（3/3 通过，含浏览器验证步骤记录布局与深色可读性）、`tests/chat-input-menu.test.js`、`tests/security-chat/rendering-streams.js` 均已通过；未运行依赖独立 PostgreSQL 的 E2E 用例（当前环境未配置 `DATABASE_URL`）。

## [v0.9.20] - 2026-12-21

### 独立浏览器、Blender、外部编辑器与原生桌面控制可靠性及安全加固

全面排查并修复独立浏览器操作、Blender 专用适配器、VS Code / Cursor 扩展及原生桌面控制（`local_desktop_control`）在真实交互、异常恢复、安全契约与跨内核兼容性上的问题：

- **Blender 专用适配器修复**
  - 修复 `desktop/blender-runner.py` 中 `revise_copy()` 修改颜色仅设置 `diffuse_color`（未启用节点与 `Principled BSDF`）导致 Cycles/Eevee 渲染及 GLB 导出颜色不生效的问题；抽离共用 `make_material()` 按节点类型 `BSDF_PRINCIPLED` 绑定材质（避免依赖节点名称），调整 `dimensions` 后直接通过 `model.data.transform(Matrix.Diagonal(...))` 烘焙缩放并重置为 `(1, 1, 1)`（兼容隐藏或不在活动视图层中的物体）；新增 `object_rotation_degrees()` 兼容 `QUATERNION` / `AXIS_ANGLE` / 非 `XYZ` 欧拉旋转模式的场景检查读取。
  - 改进 `desktop/local-blender.js`：`runBackground()` 有界捕获 `stderr`（上限 8 KiB）并经路径脱敏后带入错误提示，避免失败原因被静默丢弃；放宽可执行文件名校验以兼容 `blender-4.5` / `blender-4.5.exe` 等版本化命名，继续保留常规文件与符号链接检查。
- **独立浏览器可靠性与交互修复**
  - 修复 `desktop/browser-session-actions.js` 中敏感控件正则 `cc-` 缺乏词边界导致误拦截 `acc-code`、`bcc-email`、`succ-msg` 等普通业务表单的问题（调整为 `(?:^|[^a-z])(?:cc-[a-z]|...)`）；对超长填写内容（最长 16,000 字符）在桌面确认弹窗中截断预览为前 400 字符并附总长度；CSV 下载开启 `allowUtf16Csv` 以兼容带 BOM 的 UTF-16 CSV。
  - 修复 `desktop/local-browser-sessions.js` 将执行前校验失败（`LOCAL_BROWSER_TAKEOVER_REQUIRED`、`LOCAL_BROWSER_EXPECTATION_PRESENT`、`LOCAL_BROWSER_TAB_INVALID`）误置为 `uncertain` / `reviewRequired` 导致虚假「订单可能已生效」复核弹窗的问题（`LOCAL_BROWSER_TARGET_CHANGED` 仅保留重新 `inspect` 而不触发 `reviewRequired`）。
  - 为受管浏览器页面注册 `dialog` 自动关闭监听并随当次结果返回脱敏摘要 `dialogDismissed`；兼容 `browser.start` 慢页面 `TimeoutError`（已跳转至同 Origin 时保留会话并返回 `warning`）。
  - 修复 `desktop/local-browser-authorization.js` 达到 12 个浏览器上限时静默丢弃本次新选浏览器的问题（优先保留新选中项）。
  - 完善 `server/services/local-browser-connector-tools.js` 中 `browser.click` 会话模式工具说明，明确省略 `sessionId` 仅兼容旧版单次打开并点击。
  - 修复 `server/services/agent-browser.js` 在设置 `PIVOT_CHROMIUM_PATH` 时向 Firefox 误传 Chromium 专属参数 `--disable-dev-shm-usage` 的问题；在 `server/services/agent-browser-network-proxy.js` 为 HTTP 代理响应补充流式字节上限与 `Content-Length` 拦截，补齐非 CDP 内核（Firefox）缺少流式响应上限的缺口。
- **连接器回执语义与 `local_desktop_control` 安全契约对齐**
  - 修复 `desktop/local-mcp-connector.js` 在 `browser.*` / `blender.*` / `desktop.*` 已执行后成功回执发送失败时被外层 `catch` 覆盖为空错误码失败的问题：显式上报 `LOCAL_CONNECTOR_EXECUTION_UNCERTAIN`（409），并容忍服务端已提交后的重复回执 403；将 `desktop.` 纳入 5 秒租约心跳检查。
  - 对齐 `local_desktop_control` 安全与租约契约（兼容未带 `activationId` 的 Windows 独立助手）：`desktop/local-authorizations.js` 生成并校验 `activationId`、拒绝含控制字符或路径分隔符的 `processName`、为原生确认弹窗透传 `signal` 与 `payload.check()`、增加 `desktopController` 并发互斥（`LOCAL_DESKTOP_CONTROL_BUSY`）并在撤权/重授/关闭会话时中止在途任务；`server/services/local-connector-catalog.js` 纳入 `desktop.` 的 `localActivations`；`server/services/agent-local-connector.js` 将 `local_desktop_control` 纳入 10 分钟租约/TTL、`checkConnectorTask` 及 `assertInteractiveCurrent`（`activationId` 存在时强制校验）。
- **外部编辑器扩展文案与版本更新**
  - 修复 `desktop/vscode/extension.js` 交回定位后的过期菜单指引（「客户端 → 外部编辑器」→「文件 → 外部编辑器」），扩展版本升至 `0.2.1`。
- **测试补充**　新增 `tests/local-interactive-hardening.test.js`（11 项回归用例），覆盖 Blender 脱敏/版本化命名/材质节点、敏感控件正则边界、UTF-16 CSV、确认弹窗长文本截断、12 浏览器上限保留新项、预检错误语义、`dialog` 自动关闭、慢启动保持、Firefox 参数隔离、HTTP 代理流式拦截、回执丢失不确定状态、`desktop_control` 并发与 `activationId` 校验及扩展菜单文案。

**升级与回退**　从 v0.9.19 升级无新增数据库迁移、依赖或必填配置；需同步更新主服务、网页静态资源与完整桌面客户端并重启；使用外部编辑器协作时按需重新打包并升级 `pivot-worktree` 扩展至 `0.2.1`。详见[升级与回退步骤](docs/生产环境离线部署.md#v0920-升级与回退)。

**验证范围**　专项测试套件 12 个测试文件（含 `tests/local-interactive-hardening.test.js` 及真实 Chromium `local-browser-sessions` / `desktop-local-browser-automation` / `agent-browser` / `workspace-editor`）共 63 项：62 项通过、1 项环境依赖跳过（未指定 `PIVOT_TEST_BLENDER`）、0 失败；14 个改动 JS 文件及新增测试 ESLint 0 error / 0 warning；`python -m py_compile desktop/blender-runner.py` 通过。未运行需真实 Blender 可执行文件、独立 PostgreSQL 实例的集成测试、全仓回归或打包签名桌面安装包。Office / WPS / CAD / Adobe / Figma 等专用本机受控适配器仍属规划范围，未在本版新增。

## [v0.9.19] - 2026-12-21

### 代码开发（本机编程工作区）全链路缺陷修复、安全加固与性能优化

对代码开发（`code-workspace`）前端工作台、后端运行/验收服务及桌面端本地连接器开展全面排查并完成高、中、低三批修复与优化：

- **前端工作台与交互修复**
  - 修复仅登记 1 个项目时「新建项目对话」按钮永久禁用及多项目切换下拉误禁用的问题；修复聊天侧栏「项目对话」快捷入口因死选择器失效的问题。
  - 修复编程任务 15 秒实时轮询因 `[data-project-history]:not([hidden])` 恒真而完全失效及异常分支对空 `.cw-notice` 写入抛出 `TypeError` 的问题；修复差异审查面板点击「查询请求及 CI」时绕过 `uncertain` 交付状态锁的问题。
  - 修复 `.code-workspace-page .form-input` 将所有多行 `<textarea>`（含冲突解决框）压扁为 36px 单行、`.cw-toolbar > button:first-of-type` 误右推返回/审查按钮、`.cw-sessions-list` 布局优先级被覆盖及窄屏 `.cw-field-grid` 未折叠单列的问题。
  - 补齐「项目设置 / 项目对话」弹窗焦点转移与 `Escape` 关闭/焦点还原、取消设置重置脏值、`state.busy` 与会话列表请求序号竞态保护、执行时间线「查看更早记录」防连点与追加渲染、同步/撤权状态广播、切回聊天工作区恢复轮询，以及 `@workspace` 草案跨会话 DOM 串扰与大小写不敏感匹配。
- **后端安全边界、状态机与性能修复**
  - 在 `POST /api/agents/runs` 入口剥离 `workspaceTarget`、`taskDraft`、`goal*`、`resumeContext.sourceRunId` 等服务端内部元数据键，并在 `agent-verification-evidence.js` 补齐 `parent_run_id` 一致性校验；修复 `safeRelativePath` 在 `allowRoot: false` 时仍回退返回 `'.'` 绕过 `git_commit` / `patch` 路径限制的问题。
  - 在流式工具执行路径（`agent-streaming-runtime.js`）补齐每轮 `requireTarget` 复核与 `workspaceInterrupted` 中断错误上抛，避免应用停用、切换项目或结果不确定时继续重试；在 `completeConnectorTask` 失败回执分支补齐 `'local_workspace'` 租约与过期校验。
  - 修复 `verifyWorkspaceChecks` 未持久化前置 `git_diff` / `git_worktree_remove` 状态与缺少 `workspaceProjectId` 时生成幽灵树的问题；修复 `evidenceForReview` 未排除带 `base` 参数的 `git_diff` 导致误判阻断自动修复的问题，并在验收阶段同步校验暂存的 `git_push` / `git_pr`。
  - 修复 `POST /sessions/:id/fork` 未继承 `workspace_project_binding`、续跑前置校验失败前先写入孤立 `steer` 消息、`workspace-memory-source-lifecycle.js` 丢失 `Error.message` 且无限重试的问题；将 `getWorkspaceProjectDashboard` 续跑链溯源由 N+1 查询优化为单条批量 `WITH RECURSIVE` CTE 且容忍软删除祖先任务；支持 `requireTarget` 按 `deviceId` 过滤，避免多设备打开同一项目误报冲突。
- **桌面端持久化、Git 协作、语义索引与资源治理**
  - 重构 `atomic-json.js`：使用 `crypto.randomUUID()` 生成临时文件名、移除 `renameSync` 前的 `rmSync` 删除窗口并增加 Windows 重试，避免并发写或崩溃清空本机授权与审查记录。
  - 修复 `runGit` 屏蔽全局 Git 配置导致未单独配置本地作者的仓库（含新建工程模板）执行 `git_commit` / `git_sync` 失败的问题（自动提供安全回退作者并显式追加 `--no-gpg-sign`），并将 `git_commit` 单次路径上限由 32 放宽至 500 消除合并大变更时的死锁。
  - 为 `pyrightRequest` 补齐 `child.stdin` 错误监听防止 `EPIPE` 引发主进程崩溃；加强恢复快照敏感文件过滤（拦截 `.env.*` / `.ssh` / `.aws` / `.netrc` / `.yarnrc*` / `config.json` 与硬链接，保留 `.env.example`）。
  - 修复 Windows 差异临时文件以 `0o400` 创建导致 `release()` 删除恒报 `EPERM` 泄漏、2 个容器检查并发阻塞其他本机工具任务、容器超时清理目录覆盖原始错误及主进程退出未兜底 `shutdownCapabilityWorkers()`、工作树创建回滚未删分支、审查事件写入未加锁、`workspaceInstructions` 单文件异常阻断及桌面确认框未透传 `AbortSignal` 等问题。
  - 优化 TypeScript / Python 语义索引（跳过 `.venv`/`venv`/`dist`/`build`、补齐文件大小/硬链接/总字节上限、`lspLocation` 容错、写操作后自动清缓存）与静态事实解析（SQL 增量行号统计与 Python 导入正则抗回溯）。
- **测试补充**　新增 `tests/code-workspace-hardening.test.js`（8 项回归用例）覆盖路径边界、验收与独立审查证据、原子写、敏感快照与硬链接过滤、规范降级、静态分析与语义索引。

**升级与回退**　从 v0.9.18 升级无新增数据库迁移、依赖或必填配置；需同步更新主服务、前端静态资源（含合并样式 `client/chat/chat.*.css`）与完整桌面客户端并重启。

**验证范围**　`npm run build:chat-css`（6 个合并样式包）、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）通过；全部 32 个改动 JS 文件及新增测试文件 ESLint 检查 0 error / 0 warning；工作区专项套件 12 个测试文件（含 Playwright Chromium 浏览器测试与真实 Git/编辑器/快照测试）共 67 项中 65 项通过、2 项环境依赖跳过、0 失败。未运行需独立 PostgreSQL 实例的数据库集成测试、全仓回归或打包桌面安装包。

## [v0.9.18] - 2026-12-21

### 代码开发操作列、对话弹窗与任务表格细节优化

- **项目管理表操作列完善**　将「项目对话 / 新建项目对话」移至项目数据表当前启用行操作列并更名为「对话」（点击打开独立会话弹窗，底部保留主按钮「新建项目对话」，右上角使用统一红字红框「关闭」按钮）；操作列「移除」更名为「删除」并采用统一红字红框样式；显式分配表头列宽（序号 `56px`、项目标识 `108px`、状态/工作树 `92px`、操作列 `260px`）并禁止操作列换行，避免 4 个按钮在固定布局下被裁剪。
- **项目设置弹窗排版优化**　弹窗宽度收敛至 `520px`，统一标题、表单标签（`0.8rem / 600`）、输入框与辅助说明的字号层级和垂直间距；仅保留底部的「取消 / 保存设置」操作按钮。
- **编程任务表结构优化**　新增连续计算的「序号」列，并将「任务与详情」拆分为独立的「任务」与「详情」列（点击行内「详情」按钮进入任务时间线与差异审查），空状态跨列同步更新为 `colspan="9"`。
- **测试同步**　更新 `tests/workspace-projects-browser.test.js` 适配行内「对话」按钮与会话弹窗。

**升级与回退**　从 v0.9.17 升级无需新增数据库迁移、依赖或必填配置；同步更新前端静态资源（含合并样式 `client/chat/chat.*.css`）与脚本并重启服务即可。

**验证范围**　`npm run build:chat-css`（6 个合并样式包）、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）及 `node --test tests/workspace-projects-browser.test.js`（1/1）通过。未重新运行全仓回归或打包桌面安装包。

## [v0.9.17] - 2026-12-21

### 代码开发两级布局重构、弹窗精简与窄屏适配

- **两级布局重构（「项目管理」→「编程任务」）**　代码开发主页面调整为「项目管理」数据表（`序号 / 项目名称 / 项目标识 / 状态 / 工作树 / 必跑测试 / 远程授权 / 操作`），「项目名称」与「项目标识」分列且单行不换行；点击行内「编程任务」自动切换启用并下钻至该项目的任务列表视图（顶部提供「返回项目列表」），任务表与项目表统一继承全局 `.table-container` / `.data-table` 全边框样式及居中分页控件（`首页 / 上一页 / 第 X / Y 页（共 N 条，每页 15 条） / 下一页 / 末页`）。
- **工具栏与弹窗优化**　顶部工具栏合并为单行卡片，按钮精简并重命名为「添加仓库」「新建工程」「项目对话」「新建项目对话」；移除冗余的「项目管理 (N)」入口按钮，行内保留「编程任务 / 设置 / 移除」操作。「新建工程」与「项目设置 · 项目名」均改为独立居中弹窗：设置弹窗直接平铺环境概览、断网开发镜像、必跑测试与远程授权双列表单，移除重复的右上角关闭按钮及冗余的移除/对话按钮；仅在登记 2 个及以上项目时于弹窗底部保留「快速切换项目」折叠区。
- **窄屏修复与测试同步**　修复 `375px` 窄屏下 `#code-workspace-view` 的横向溢出问题；同步更新 `tests/workspace-projects-browser.test.js` 适配新的双弹窗与两级表交互。

**升级与回退**　从 v0.9.16 升级无需新增数据库迁移、依赖或必填配置；同步更新前端静态资源（含合并样式 `client/chat/chat.*.css`）与脚本并重启服务即可。

**验证范围**　`npm run build:chat-css`（6 个合并样式包）、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）、`node --test tests/workspace-projects-browser.test.js`（1/1）及 `tests/app-availability-client.test.js tests/code-workspace-app.test.js`（7/7）均通过。未重新运行全仓回归或打包桌面安装包。

## [v0.9.16] - 2026-12-21

### 深色主题细节打磨、关闭按钮统一与对话工具栏优化

- **主题切换简化与图标修复**　移除自动（跟随系统）模式，主题切换改为「浅色 / 深色」直接互切（同步移除桌面端「视图」菜单的「自」按钮）；修复 SVG 元素上直接赋值 `.hidden = false` 未移除 HTML `hidden` 属性导致深色模式下切换按钮图标消失的问题。
- **登录页深色主题修复**　覆盖 `#auth-container .form-input:-webkit-autofill` 硬编码浅蓝白底（`#eef2ff !important`），并在全局 `theme.css` 补充 `body.dark-mode` 自动填充样式，解决深色模式下自动填充文字不可见的问题；为登录页公告卡片（`.auth-announcements`、`.auth-announcement-item`）补齐深色主题变量覆盖。
- **公告相关关闭按钮统一**　统一公告中心（`#announcement-center-close`）、登录后公告详情弹窗（`data-announcement-action="close-modal"`）、后台公告管理与详情弹窗（`#announcement-modal-close`、`#announcement-detail-close`）以及登录页公告卡片（`.auth-announcements-close`）为紧凑红字红框「关闭」文字按钮，并将主壳层样式定义在 `announcements-shell.css` 避免懒加载缺失。
- **运行记录与数据连接深色修复**　在 `theme.css` 补齐 `--bg-subtle` 与 `--surface-muted` 变量并替换 `agent-runs-list-table.css` 中的硬编码 `#fafbfc`，修复运行记录筛选栏与表头白底；清理 `mcp-system-cards.css`、`mcp-governance.css`、`mcp-local-auth.css`、`mcp-call-logs.css`、`mcp-forms.css` 中共 18 处浅色渐变/`rgba(255,255,255,...)`/浅薄荷背景，修复数据连接页及「编辑工具服务 / 配置服务器可访问报表目录」弹窗中的配置助手卡片白底。
- **对话顶部按钮与目录抽屉**　将对话右上角「页内查找」「目录」「宽屏」按钮统一调整为全视口纯图标显示（保留 `title` 与 `aria-label`）；将 `.chat-outline-drawer` 的 `top: 58px;` 改为 `top: 0;`，消除打开对话目录时上方的空白区域。

**升级与回退**　从 v0.9.15 升级无需新增数据库迁移、依赖或必填配置；同步更新前端静态资源（含合并样式 `client/chat/chat.*.css`）与脚本并重启服务即可。

**验证范围**　`npm run build:chat-css`（6 个合并样式包）与 `node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）通过。未重新运行全仓回归或打包桌面安装包。

## [v0.9.15] - 2026-12-21

### 深色主题全面适配与外观体验优化

- **深色主题核心令牌与切换入口**　在 `client/common/styles/theme.css` 的 `body.dark-mode` 与系统深色媒体查询中补齐 `--bg-main`、`--bg-primary`、`--bg-side`、`--text-main`、`--text-muted`、`--border`、`--surface`、`--surface-subtle`、`--msg-user`、`--msg-ai` 等核心变量及 `color-scheme`。新增 `client/chat/theme-mode.js`（支持浅色 / 深色 / 跟随系统，`localStorage` 持久化键 `pivot-theme-mode`），并在个人工作台右上角及桌面端「视图」菜单提供切换入口。
- **右上角工具栏图标化**　个人工作台右上角「主题切换」与「公告」按钮改为纯图标样式（保留 `aria-label`、`title` 与未读红点），修复双图标重叠显示问题。
- **对话侧边栏与全局表格基础修复**　修复 `layout-refresh.css` 中 `.sidebar-tool-btn` 硬编码深灰文字色（`#334155`）导致深色模式下「返回工作台 / 新对话 / 搜索会话 / 收到的分享」看不清的问题；修复 `table-foundation.css` 中 `.table-container` 与 `.data-table th` 的硬编码浅底。
- **应用中心子应用、系统设置、自动化、工具库全量深色排查**　完成全项目 `client/chat/styles` 与 `client/common/styles` 硬编码浅色单色背景扫描与变量化替换（`white` / `#fff` / `#ffffff` → `var(--surface)`，`#f8fafc` / `#f1f5f9` / `#f9fafb` / `#f3f4f6` → `var(--bg-side)`），覆盖数据分析、数据建模、文字识别（OCR）、PPT 制作、公文写作、法规查询、思维导图、工具库/数据连接（含弹窗与调用日志）、自动化全部页面（工作流/运行记录/DAG 编辑器/Harness）及系统设置全部 14 个标签页与顶部「关闭」按钮。
- **应用中心重命名**　将应用中心展示名称「代码工作区」调整为「代码开发」（内部标识 `code-workspace` 保持不变，不影响历史数据与权限配置）。

**升级与回退**　从 v0.9.14 升级无需新增数据库迁移、依赖或必填配置；同步更新前端静态资源（含合并样式 `client/chat/chat.*.css`）与模板并重启服务即可。

**验证范围**　`npm run build:chat-css`（6 个合并样式包）与 `node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）通过；全项目单色浅色背景复扫为 0 处。Playwright Headless Chromium（`1440×900`）已实测验证 8 个主页面、应用中心 9 个子应用入口与系统设置 13/14 个标签页。子应用内子弹窗、设置页内子弹窗及 `linear-gradient` / `rgba(255,255,255,...)` 等边缘样式尚未逐一展开截图复核。

## [v0.9.14] - 2026-12-21

### 本机操作与桌面协作

本版将本机浏览器、Blender 和编辑器协作接入桌面顶栏「文件」菜单，统一网页、服务端和桌面端的版本说明。以下汇总自 v0.9.12 起的功能与改进。

- **独立浏览器**　在本机授权中心选择浏览器和允许访问的站点。输入 `/task @browser`、完整网址和操作要求，即可在单站点会话中连续填写、选择、按键、等待、切换标签和下载。登录及验证码由本人接管。
- **审批与恢复**　输入框上方显示操作目标及参数摘要。受限操作逐次确认，等待期间复核任务状态和设备授权。点击或按键可指定操作后应新出现的提示。结果不明时先核对页面和业务记录，避免重复提交。撤权或任务结束后回收会话，异常退出后在下次启动时清理受管临时目录。
- **文件交付**　下载时检查文件类型、文件头和大小，保存到本人选择的目录，已有文件保留。通过「文件 → 浏览器会话与本机文件」可定位本次登录最近保存的 12 个文件，定位前复核内容摘要。
- **Blender**　使用 `/task @blender` 检查场景、组合最多 16 个基础物体、设置材质和灯光、渲染 PNG 或导出 GLB、OBJ、STL。修改静态网格前核对原文件摘要，另存副本。任意脚本保持关闭。
- **编辑器与工作台**　从「文件 → 外部编辑器」进入 VS Code 或 Cursor 协作。工作树扩展 0.2.0 可交回已保存文件的位置，确认后仅追加对话草稿。外部修改后提示复测和审查。切换账号时清空个人工作台页头和统计。旧客户端隐藏不支持的菜单入口。
- **构建与兼容**　打包时核对浏览器、建模、编辑器及工作台必备文件。Windows 开发构建在程序资源写入后执行 SQLite 查询检查，避免文件占用。修复工作台状态组件缺失时应用目录加载失败及等待子任务时读取运行信息异常的问题。

**升级与回退**　从 v0.9.13 升级无需新增数据库迁移、依赖或必填配置。服务与网页资源应同步更新，新增原生菜单需配套桌面客户端。[升级与回退步骤](docs/生产环境离线部署.md#v0914-升级与回退) · [操作指南](使用帮助.md#在独立浏览器完成多步任务) · [适配范围与限制](docs/design/本机浏览器与专业软件.md)

**验证范围**　[v0.9.12 验收记录](docs/design/本机浏览器与专业软件验收.md)保留真实 Chromium、Blender、编辑器扩展及 Windows 开发包的验证结果。全仓回归中 3 项 Windows 前台窗口测试失败，调整测试后相关 13 项单独复测通过。v0.9.13 的菜单、下载和个人工作台专项 36 项通过，源码版 Electron 已验证登录和拒绝填写。v0.9.14 为源码版本，未重新运行全仓回归或发布正式安装包。

## [v0.9.13] - 2026-12-20

### 桌面端轻标题栏菜单、登录页与客户端下载弹窗优化

- **桌面端顶栏菜单重构**　左上角 `Pivot 智枢` 保留为纯品牌标识（支持拖拽窗口），右侧新增轻量无边框 `文件 / 编辑 / 视图 / 帮助` 菜单栏；桌面运行时自动隐藏左侧导航栏重复的大 Logo，网页端保持不变。`视图` 合并单行缩放控件（`− / 100% / +`），`编辑` 复用现有编辑命令，更新状态圆点迁移至「帮助」；支持鼠标滑切、`←/→` 方向键切换、`Esc` 收起，锁定服务器配置时自动隐藏入口并清理多余分隔线。
- **登录页视觉精简与展示区升级**　移除右侧登录卡片的重复 Logo、顶部装饰线与「内网安全访问」徽标，收紧卡片留白并放大底部版权文字（`0.9rem`）。左侧六项能力节点升级为对称横向毛玻璃卡片，新增指向中心枢纽的细虚线 SVG 连接与端点圆点（窄屏自动隐藏）；修正背景同心圆与旋转弧环为正圆，保留立体双层底座并增强反向旋转光环、脉冲波纹与悬浮呼吸联动动画。
- **客户端下载弹窗优化**　将「完整桌面客户端」调整至首位，头部统一为单一「刷新」按钮与中性 `×` 关闭按钮。卡片改为「左图标 + 中标题/状态胶囊/说明 + 右操作按钮」布局，安装说明收纳至助手卡片底部虚线分隔区，适配暗色模式与窄屏换行。

### 个人工作台轻玻璃态改版与固定高度布局

- **浅薄荷品牌概览主卡**　顶部新增浅薄荷微渐变概览主卡（左侧问候语与动态摘要，右侧 `待处理 / 近期运行 / 已发布工作流 / 可继续工作` 4 项薄荷微透玻璃可点击统计卡），不再重复放置聊天输入框与「发起新对话」按钮，并统一日期文案空格。
- **轻玻璃态视觉统一**　桌面端顶部标题栏、左侧导航栏与工作台卡片统一为同系微透毛玻璃与柔和细边框，外层共享薄荷/青色氛围光晕并完整适配暗色模式；左侧 `工作台` 项改为不可点击且移除绿框/绿底（仅微深当前标识色），底部辅助区上方增加短分隔线；桌面窗口标题栏微调底色与细边线。
- **卡片比例与固定高度**　移除大卡片顶部零碎彩色短横条；加高「常用入口」横向磁贴（`min-height: 116px`）并放大图标文字比例以填补底部留白；「继续工作」调整为默认显示 9 条；桌面端（`>= 1181px` 且高度 `>= 760px`）将「需要我处理」「继续工作」「我的自动化」三张卡片改为弹性网格精确铺满剩余高度（`minmax(0, 1fr)`）并启用卡片内部独立滚动，消除外层垂直滚动条且不随内容增减或切换筛选标签伸缩。

**升级与回退**　请按 [v0.9.13 升级与回退](docs/生产环境离线部署.md#v0913-升级与回退) 更新主服务、网页静态资源（含合并样式 `client/chat/chat.*.css`）与模板并重启；无新增数据库迁移、依赖或必填配置。仅更新前端界面，无需重新打包桌面安装器（若使用离线静态包则同步重新打包）。

**升版前验证**　`npm run build:chat-css`（6 个合并样式文件）、`node scripts/check_chat_assets.js`（35 个模板片段，99 个样式导入）、改动 JS 文件 ESLint（0 error / 0 warning）均通过；`tests/desktop-menu-updates.test.js`（7/7）、`tests/client-downloads-browser.test.js`（6/6）与 `tests/personal-workbench.test.js`（15/15）通过。未运行全仓回归、真实 Electron 实机截图验收或生产部署。

## [v0.9.12] - 2026-12-20

### 代码工作区任务、审查与交付

完整桌面端从「应用中心 → 代码工作区」登记仓库、新建工程或继续项目对话。选择任务标题查看时间线、剩余额度、测试退出码和独立审查结果。原本机授权中心保留跳转和撤权入口。[操作指南](使用帮助.md#查看项目任务审查差异和交付)

- **项目与权限**　对话按设备、项目和任务定位隔离工作树。有多个候选时由用户选择。停用应用后阻止新任务和待执行操作，保留历史对话和撤权入口。
- **差异审查**　按文件切换统一或并排视图，点击行号记录本机讨论。可将选定意见交给 AI 修复并重新审查。外部保存、切换项目或更新检查配置后，交付前需重新核对版本和回执。
- **持续任务**　支持补充要求、暂停、继续和停止。不同工作树最多同时运行两项断网检查。设备离线或执行结果不明时，先核对现场再继续，避免重复写入。
- **Git 交付**　核对变更清单后可人工提交、同步分支、解决文本冲突、合入主目录和清理已合入的工作树。按项目授权 GitHub 或 GitLab CLI 后，可查询 CI、处理合并请求并确认远程合并。聊天任务不自动推送或合并。
- **桌面加载**　保留 8 秒连接时限。同源主文档返回后，页面资源最多再等待 60 秒，减少冷启动时误报连接失败的情况。

### 独立浏览器会话与专业软件受控适配

- **本机浏览器**　通过 `@browser` 草案在单一站点管理标签、填写普通字段、操作页面和下载文件。登录和验证码由本人接管。写入结果不明时须先复核页面。桌面菜单可查看活动会话和定位本次登录保存的文件，异常退出后下次启动清理临时配置。
- **Blender**　通过 `@blender` 草案检查场景、按参数组合物体、配置材质、视角和灯光，预览 PNG 或导出 GLB、OBJ、STL。静态网格调整前核对摘要，输出由本人选择目录另存。后台运行禁用自动脚本并启用离线模式，保留旧协议能力。
- **编辑器协作**　VS Code 与 Cursor 分别核对交接身份、工作树和源码摘要，外部保存后提示复测和独立审查。[本机应用说明](docs/design/本机浏览器与专业软件.md)

**升级与验证**　请按 [v0.9.12 升级与回退](docs/生产环境离线部署.md#v0912-升级与回退) 同步更新服务、任务节点、网页资源和完整桌面端。升版前已在源码版 Electron、隔离数据库、临时 Git 仓库和断网容器进行定向验证。GitHub 与 GitLab 操作使用模拟接口，真实站点、正式签名制品和目标内网仍需验收。[第六至九阶段验收记录](docs/design/本机编程工作区第六至九阶段验收.md)

## [v0.9.11] - 2026-12-20

### 通用多项目编程工作区

在完整桌面客户端打开「工具库 → 数据连接 → 我的电脑 → 管理授权 → 授权本机代码工作区」，登记已有 Git 仓库或从空目录新建工程。选好项目后，点击「新建项目对话」，输入 `/task @workspace` 和开发要求。确认计划里的项目名称和编号后，智能体在隔离工作树中修改代码、运行检查并展示差异。聊天入口不会提交、合并或推送代码。[操作示例](使用帮助.md#管理多个项目和新建工程)

- **项目切换与续跑**　每台设备最多登记 64 个项目，一次启用一个。各仓库分别保留工作树、开发规范、项目记忆、镜像和必测命令。切换后旧操作不能转到新仓库，切回原项目也要重新核对差异、复测和审查。
- **工程模板与分析**　提供基础 Git 工程及 Node.js、Python、Go、Rust、C++、Java（Gradle、Maven）、C# 八种带测试的模板。根据根目录文件识别语言、框架和依赖，提示匹配的测试。Java、Go、Rust、C#、C 和 C++ 新增静态声明查询，按位置查找定义和引用仍支持 JavaScript、TypeScript 和 Python。
- **断网测试与交付**　新增 Maven、Gradle、Go、Cargo、CMake 和 .NET 测试入口。支持多镜像制备、断网重建和逐份归档验签。只有当前项目、当前授权下与交付代码一致的检查结果才能用于验收。模型仍会接收任务所需的代码和回执。[多语言检查](docs/design/本机编程工作区.md#多语言断网检查)

### 桌面打包与法规原件修复

- 修复 Windows 客户端打包时遗漏 .NET 工程模板的问题。签名前检查归档内容和必备文件，签名后再启动主程序验证 SQLite，避免与程序资源写入争用文件。
- 修复上传目录位于隐藏父目录下时，已授权的法规 PDF 原件预览和下载可能返回 404 的问题。保留版本归属、访问权限和隐藏文件限制。

**升级与回退**　新增数据库迁移 `202612190001_workspace_project_bindings`。请备份授权记录和工作树，同步更新服务、任务节点、网页资源、完整桌面客户端和所用执行镜像。生产环境需要组织签名。[升级与回退步骤](docs/生产环境离线部署.md#v0911-升级与回退)

**升版前验证**　全仓 `npm run verify` 共 4,544 项，4,523 项通过、21 项跳过，无失败或取消。启用演练签名镜像后，工作区专项 72 项全部通过，8 个工程模板均在断网容器通过。最终桌面打包相关专项 30 项通过。各组有重叠，安装包、镜像和真实模型的验证范围见[第五阶段验收记录](docs/design/本机编程工作区第五阶段验收.md)。

## [v0.9.10] - 2026-12-19

### Windows 外部编辑器协作验收

支持在 [VS Code 和 Cursor 打开任务工作树、文件和差异](使用帮助.md#用外部编辑器协作)。VS Code 扩展确认后可交回已保存文件的位置。切换项目后需重新开启协作。桌面打包增加签名前应用归档校验。已验证 Windows x64 隔离安装、授权撤销、编辑后重测和独立审查，证据及范围见[编辑器验收](docs/design/本机编程工作区编辑器验收.md#v0910-windows-安装与协作复测)。使用此功能需同步升级完整桌面客户端，离线安装包不启用自动更新。

### 对话待审批停靠区、任务执行面板与监控明细排版优化

将对话中的待处理操作授权卡片（覆盖本机编程、MCP 工具、外部 API 等所有对话任务）统一停靠到输入框上方，消除长记录场景下找不到确认入口的问题；同步优化了任务执行记录面板、系统监控进行中模型请求列表以及数据概览「星期活跃分布与峰值日」的排版与显示。

- **对话待审批停靠区（Composer Approval Dock）**　在聊天输入区正上方新增 `#chat-task-approval-dock`，待确认时将操作授权卡片固定停靠并附带所属任务标题标签，消息流原位置保留轻量提示条；切换会话、进入终态或清理失效条目时自动清空/隐藏，轮询内容未变时跳过重绘以保持勾选与焦点，无 Dock 环境自动回退内嵌渲染。同步更新 `chat-task-actions.js` 优先从停靠区读取信任勾选状态。
- **任务执行面板样式优化**　为 `.chat-task-panel` 增加清晰边框与柔和阴影，收紧标题、操作计数与轮次胶囊标签；为执行记录列表与展开说明正文增加独立底色块与虚线分隔操作栏；审批卡片使用左侧 3px 警告强调条与白底参数键值区；同时保持展开区全宽及步骤列表 `10px` 左内边距契约。
- **系统监控进行中模型请求优化**　后端 `model-request-monitor.js` 记录并返回 `displayName`（兼容 `display_name` / `displayName` / `nickname`），前端发起人不再显示数字 ID（有显示名称时展示 `用户名（用户名称）`）；列表行改为单行横向紧凑排布，超长文本自动省略并保留悬浮提示。
- **数据概览「星期活跃分布与峰值日」排版优化**　解除 `.ops-weekday-bars` 固定 `112px` 高度限制，与左侧「使用效率与深度」等高对齐；「周期峰值日」列表改为顶部紧贴标题并均匀铺满剩余高度。

**界面优化的升级与回退**　上述界面优化从 v0.9.9 升级只需更新服务端与前端静态资源并重启，本组界面优化无新增数据库迁移、依赖或配置。桌面协作按上节单独升级。

**开发验证**　`npm run build:chat-css`、`node scripts/check_chat_assets.js`（35 个模板片段，98 个样式导入）、`node scripts/check_text_integrity.js` 全部通过；改动 JS 文件 ESLint 检查 0 error，0 warning；`tests/chat-task-state.test.js`、`tests/chat-task-artifact-layout.test.js`、`tests/chat-task-and-apps-hardening.test.js`（11/11，含 Chromium 布局/窄屏/深色模式校验）与 `tests/monitor-model-requests-browser.test.js`（1/1）均通过。未运行完整 `tests/e2e/chat-task-execution.spec.js` 全量 E2E 套件。

## [v0.9.9] - 2026-12-19

### 聊天编程任务与断网工作区验收

在完整桌面客户端的对话框中输入 `/task @workspace` 和开发要求，按回车审阅计划。智能体可以在独立 Git 工作树中修改代码、运行测试、根据失败结果修复，并在聊天中展示差异和检查记录。[操作示例](使用帮助.md#从聊天发起本机编程任务) · [审批范围](docs/design/本机编程工作区.md#聊天任务与审批)

- **聊天授权与续跑**　工作区草案限定本机工具范围，最多规划 30 轮。审批后复核原任务、参数和当前工具契约，保留仍有效的工具说明。普通聊天权限保持不变，工作区草案不允许提交、合并或推送。
- **外部编辑器协作**　从桌面原生菜单用 VS Code 或 Cursor 打开工作树、文件和差异。可选 VSIX 查看交接清单并将已保存文件的位置交回对话草稿，外部修改需重新核对和复测。[使用帮助](使用帮助.md#用外部编辑器协作)
- **仓库修改**　读取、补丁和差异检查支持 Dockerfile、PowerShell、批处理、NSIS、Git 规则、根目录 `.env.example` 和依赖锁文件等项目文本。继续排除真实环境配置、凭据和二进制资源。
- **失败修复与验收**　区分本地导入错误和离线缺包。原命令必须在最新代码上复测，界面改动建议补充浏览器测试。相同失败停止重复尝试，有进展时可在预算内追加最多五轮修复。核验时复用相同回执和项目规范正文，保留各次操作的来源、参数和错误。

**升级与回退**　请按 [v0.9.9 部署说明](docs/生产环境离线部署.md#v099-升级与回退) 同步更新服务、网页资源、完整桌面端和离线开发镜像，核对授权和检查回执。

## [v0.9.8] - 2026-12-19

### 工具库治理分页、本机授权表单与 MCP 弹窗排版优化

优化了本机授权中心的下拉框与输入框尺寸字体，统一修复了多个 MCP 弹窗头部副标题的排版样式，并为工具库「运行与治理」页面的工具运行记录表接入了全局统一的服务端分页控件。

- **本机授权中心表单优化**　在 `mcp-local-auth.css` 中补齐 `.mcp-local-browser-grant` 下 `select.form-input` 与 `input.form-input` 的样式约束（高度 `30px`、`font-size: 0.72rem`、主题背景与边框），避免直接继承过大的全局表单控件样式。
- **MCP 弹窗头部副标题规范化**　在 `mcp-forms.css` 中补充通用的 `.mcp-edit-header p` 副标题样式（`0.78rem`、次级文字色与 `4px` 上间距），同步修复「导入 API 操作」「API 操作管理 (OpenAPI 3)」「连接账户管理」「可用工具目录」等弹窗文字过大、紧贴标题的问题，并将头部背景替换为主题变量 `var(--surface)`。
- **工具运行与治理表格分页**　后端 `tool-invocation-events` 与 `GET /api/tools/operations` 新增 `offset` / `page` 分页参数与 `total` 计数返回（未传 `page` 时保持原有 `limit=60` 兼容）；前端工具运行记录表接入全局统一 `renderWorkspacePagination` 分页控件，默认每页 15 条，支持跨页连续序号与末页越界自动钳制。

**升级与回退**　从 v0.9.7 升级只需更新服务端与前端静态资源并重启，无新增数据库迁移、依赖或配置。

**开发验证**　`npm run build:chat-css` 与 `node scripts/check_chat_assets.js` 通过（35 个模板片段，98 个样式导入）；改动 JS 文件 ESLint 检查 0 error，0 warning。未运行浏览器实机翻页或数据库集成测试。

## [v0.9.7] - 2026-12-18

### 本机编程工作区跨模块开发与独立审查

本机编程进入第三阶段。可以在一个任务中要求智能体联动修改数据库迁移、后端接口、权限、前端操作和测试。任务在隔离分支中执行，交付前展示开发说明、变更记录和验证结果，由用户决定是否合并。[使用示例](使用帮助.md#让智能体完成跨模块开发) · [工程开发说明](docs/design/本机编程工作区.md#第三阶段工程开发)

- **增量索引与影响分析**　桌面端按文件内容摘要复用解析结果，追踪跨文件调用、前后端接口、路由中间件、表结构和迁移，列出可能受影响的模块、测试和源码位置。静态分析会标明截断及跳过情况，动态关系仍需回查源码。
- **项目记忆与任务续跑**　在仓库的 `docs/PIVOT_MEMORY.md` 中维护长期决策。跨层任务可按路径、依赖和检查命令拆分步骤。续跑时保留工作树、剩余步骤和失败诊断。大补丁检查点保留目标和输入摘要，避免正文过长导致回执丢失。
- **多任务隔离**　工作树绑定任务归属，同一工作树的写操作互斥，不同工作树可独立修改。已确认的工作树预览可在原对话续跑时重新获取租约，结果不明的操作仍需人工核对。
- **冲突处理**　主分支更新后，可先同步到隔离分支，查看基线和双方文本，按摘要确认解决内容并暂存。同步完成后重新测试、查看差异。二进制和删除冲突保留给人工处理。
- **独立审查与交付**　当前授权模型通过独立只读请求核对目标、完整差异和检查结果。审查问题包含位置、触发条件、影响和建议。桌面端在用户确认前后分别复核，分支、提交或内容已变化时停止。合入主目录后保留待提交状态，最终合并提交由用户完成。

**升级与回退**　从 v0.9.6 升级时同步更新服务端、任务执行节点和完整桌面客户端，等待工程协议 3 生效。沿用现有离线开发镜像和签名配置，无新增数据库迁移、依赖或必填配置。[部署步骤](docs/生产环境离线部署.md#v097-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查本机编程工作区)

### 真实模型演练与桌面端联合验收

**合成知识库收藏场景有条件通过。** `deepseek-v4.1-flash` 自行拆分任务，完成建表迁移、接口与权限校验、页面操作和自动化测试。用户在从 v0.9.7 源码启动的完整桌面客户端登录、授权并确认操作。验收程序负责衔接模型和服务端，桌面连接器实际领取并执行任务。

- **演练脚本**　`--project` 模式会将文件缺失和无效指令反馈给模型。未成功读取原接口和受保护用例前拒绝写入。规划时引导模型逐文件提交补丁，识别截断响应，连续三次未取得有效指令即停止。单轮规划输出上限提高至 8,192 个令牌，支持用 `--thinking-disabled` 为本次演练请求关闭思考模式。[复测方法](docs/design/本机编程工作区第三阶段验收.md#复测)
- **中断恢复与审查**　首次规划和提交后的一次独立审查均遇到输出截断。审查回执无效时，系统阻止合并。验收程序调整请求参数后从原工作树续跑，重新取得测试、差异和独立审查回执。站点默认模型配置未变更。
- **测试结果**　已验签的断网容器中，4 项 PostgreSQL 与 Chromium 用例首次全部通过。续跑时 1 项在创建浏览器页面时超时，同版代码按原命令复测后 4 项全部通过，未放宽断言或超时。独立数据库检查确认重复操作未产生重复记录，也未改动其他用户或文档的数据。另有 13 项工作区专项测试通过，无跳过。
- **人工交付与归档**　用户确认后，连接器仅执行一次合并。临时仓库暂存区与受审提交 `71fa4ed` 一致，任务状态为 `completed`，事务状态为 `committed`。验收结束后，先归档完整 Git 历史，再中止尚未提交的临时合并，移除测试工作树和分支，恢复临时 `main` 的干净基线。保留了执行证据、代码差异和已验证的 Git 备份。[归档说明](docs/design/本机编程工作区第三阶段验收.md#验收清理与归档)

**验证边界**　合成项目只处理单个文档，使用测试请求头模拟用户身份。普通聊天自动路由、真实 Pivot 知识库权限与迁移、正式安装包及目标内网仍待验证。[第三阶段联合验收记录](docs/design/本机编程工作区第三阶段验收.md#真实模型与桌面端联合验收)

## [v0.9.6] - 2026-12-18

### 三维建模独立应用与对话入口调整

在应用中心首页的「办公创作」中点击「三维建模」，即可查看本地模型、制作简单零件和导出文件。对话「＋」菜单不再单列三维模型。需要助手生成交互式三维网页时，直接描述需求即可。[操作示例](使用帮助.md#311-三维建模) · [模型格式与限制](docs/design/离线HTML沙箱.md#轻量三维建模与本地预览)

- **查找与打开**　新增独立应用卡片和全宽预览页面。支持按名称或 GLB、STL、OBJ 等文件格式搜索，也可添加到个人工作台常用入口。三维组件在打开应用时加载，返回应用中心后焦点回到卡片。
- **编辑与导出**　保留参数建模、布尔运算、视角和线框控制、五种格式导入及六种格式导出。模型文件仅在本机处理。返回应用中心、离开工作区或切换账号时释放预览，未导出的编辑不会保留。加载过程中切换账号或返回首页，旧请求不会重新打开画布。
- **开关与审计**　系统管理员可单独开关「三维建模」，不影响「数据建模」。关闭后，普通用户刷新目录时不再看到卡片，已打开的预览随之退出。访问记录沿用应用中心审计，后台刷新目录不会重复登记。

**升级与回退**　从 v0.9.5 升级需同步更新主服务、应用目录、网页脚本和样式，重启各节点并刷新页面。无新增数据库迁移、依赖或必填配置。[部署步骤](docs/生产环境离线部署.md#v096-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查轻量三维建模与导出)

**开发验证**　入口迁移开发期间，136 项相关测试及 2 项应用开关和访问审计端到端测试通过。已检查桌面与窄屏布局，未执行全项目回归或生产部署。

## [v0.9.5] - 2026-12-18

### 聊天工作流入口统一与三维模型弹窗字体规范化

- **工作流入口与名称统一**　在聊天输入框加号菜单补齐与同级菜单一致的 `16×16` 工作流图标与 `<span>` 包裹，并将加号菜单、工作流选择弹窗标题及应用中心侧栏/区块标题统一精简为「工作流」。
- **三维预览字体规范化**　在三维模型隔离预览页中显式复用全局字体栈 `var(--font-sans)` 与抗锯齿渲染，基准字号调整为 `13px`，统一分组标题、表单标签、输入框、按钮与辅助说明的字号层级与内边距。

**升级与回退**　从 v0.9.4 升级时更新前端静态资源并刷新页面，无新增数据库迁移、依赖或配置。[部署步骤](docs/生产环境离线部署.md#v095-升级与回退)

**开发验证**　前端静态资源检查通过（35 个模板片段、98 个样式导入），未运行完整端到端套件。

## [v0.9.4] - 2026-12-18

### 本机编程工作区离线测试与失败修复

智能体在授权的 Git 工作树中修改代码后，可以在本机断网容器内运行项目检查，按失败位置修复实现，再用相同参数复测。任务交付时列出检查命令、退出码、累计失败次数和代码差异。合并、推送和创建拉取请求仍需单独确认。[使用帮助](使用帮助.md#56-让智能体修改本机代码) · [第二阶段验收](docs/design/本机编程工作区第二阶段验收.md)

- **离线开发镜像**　新增工作区专用执行器、镜像预检和签名导出。仅向容器只读挂载过滤后的项目副本，按项目清单从 npm 缓存或 Python wheel 安装依赖。缺包时报告缺口，不在宿主机安装或联网补包。
- **项目与浏览器检查**　支持登记的 npm 脚本、Node 测试、pytest 和 Playwright。可按次启动独立 PostgreSQL 测试库，通过无头 Chromium 验证页面与接口。每次检查结束后销毁容器内的临时数据。
- **失败修复与断点续跑**　区分编译、运行、断言、超时、依赖和数据库问题。可修复的验收缺口在原权限与预算内最多追加两轮修复。续跑时保留工作树、检查参数和诊断线索，未确认的写入需先核对现场。
- **完成判定**　按设备、工作树、源码摘要、命令和参数核对检查回执与 Git 差异。改动后必须重新检查，不能用安装成功、过期结果或另一条命令覆盖失败。修复了 Playwright 用例全部失败时断言信息被空测试提示覆盖的问题。

**升级与回退**　从 v0.9.3 升级无新增数据库迁移。使用本机编程需同步更新主服务和完整桌面客户端，并在授权电脑上导入已签名的离线开发镜像。项目依赖需提前制备。缺少有效检查证据时，代码修改不能通过验收。[部署与回退](docs/生产环境离线部署.md#v094-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查本机编程工作区)

**开发验证**　升版前 146 项专项测试全部通过。合成订单示例中，页面首次显示单价 7，修复后显示总额 21，同一用例退出码从 1 变为 0。Git、断网容器、PostgreSQL 和 Chromium 实际运行，模型决策与桌面确认由测试程序模拟。尚未完成真实模型、已安装桌面端和目标内网的联合验收。

## [v0.9.3] - 2026-12-18

### 轻量三维建模与本地模型预览

本版首次提供在浏览器中制作简单零件和查看本地模型的功能。自 v0.9.6 起，手动操作入口移至「应用中心 → 三维建模」。文件留在本机，不作为聊天附件上传，也不会发给模型。关闭预览不保留编辑状态，需继续使用时请先导出。[操作示例](使用帮助.md#查看和制作简单三维模型) · [格式与限制](docs/design/离线HTML沙箱.md#轻量三维建模与本地预览)

- **制作零件**　以长方体或圆柱体为主体，调整尺寸和圆柱工具直径，生成贯穿孔、凸台或相交部分。按参数生成会替换当前模型。布尔运算采用约束三角剖分，减少孔壁接缝。
- **查看与调整**　支持拖动旋转、滚轮或双指缩放、键盘控制、视角复位、线框与网格切换。显示包围盒尺寸和三角面数。点击「应用调整」会改变模型的大小和方向，导出时保留这些变化，忽略视角和辅助线。
- **导入与导出**　支持 GLB、内嵌 glTF、OBJ、STL、PLY 的本地预览和导出，另支持导出 USDZ。预览限单文件静态网格，最多 16 MiB、30 万个三角面。下载前校验格式、内容和运行实例，用户确认后复核账号与页面状态。返回应用中心、离开工作区或切换账号时关闭预览。
- **交互网页**　新增空间索引和布尔运算库、PLY 加载器及五个导出器。模型提示、交互预览和「下载离线版」同步支持新入口。默认清单共 63 个库、48 个 Three.js 扩展。独立 HTML 按引用内联所需模块。[第三方声明](docs/licenses/THIRD_PARTY_NOTICES.md)

**升级与回退**　从 v0.9.2 升级需同步更新主服务、客户端和离线资源，无新增数据库迁移、必填配置或桌面文件权限。使用三维预览需浏览器支持 WebGL 2。[部署与回退](docs/生产环境离线部署.md#v093-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查轻量三维建模与导出)

**开发验证**　64 项相关测试通过，覆盖聊天入口、附件权限、桌面与窄屏操作、离线网页、六种格式下载、五种格式回读、示例零件的网格闭合与异常文件拒绝。示例结果不代表任意模型都符合加工要求。未做全项目回归、生产部署或实体打印验证。

## [v0.9.2] - 2026-12-18

### 系统监控单页重构、数据概览默认当日与本地模型主机识别修复

合并了系统监控页的「运行概览」与「服务与资源」两个子标签，去除与数据概览重复的用量统计并全面收紧排版；数据概览新增并默认展示当日（北京时间）数据；修复了容器或自有域名部署下同服务器模型被误判为远端端点的问题。

- **系统监控单页与布局重构**　移除重复的「消息与模型用量」卡片与顶部「自动化运行质量」跨区跳转按钮，整合为自上而下的单页分层视图（核心 KPI 摘要带 → 进行中的模型请求 → 硬件资源与核心服务 → 运行健康与负载 → 接口性能与调用明细）。同行卡片严格等高对齐，整体间距与留白收紧。
- **动态区块与面板体验优化**　「进行中的模型请求」改为固定单行状态条 + 点击展开，消除每 10 秒轮询刷新导致的页面跳动；「慢查询与异常告警」改为单行横向紧凑排布，Webhook 推送配置改为居中弹窗，不挤压或撑高面板；「知识库、检索与智能路由」采用上排双子块等高并排 + 下排 Embedding 延迟趋势通栏展示；「GPU 与并发保护」在无本机 GPU 时收为低调单行提示，多卡时内部滚动；「模型端点状态」改为紧凑多列卡片并自动置顶异常端点。
- **数据概览默认当日**　后端 `overviewPeriod` 新增支持 `days=1`，前端统计周期下拉框新增「今日」并设为默认选中，单日视图自动对比昨日并精简副标题文案。
- **同服务器模型本地识别修复**　`host-classifier` 新增 `shouldResolveLocalAlias`，允许对本服务自有域名（排除已知公网模型厂商域名）及容器环境下的 `host.docker.internal` 解析宿主机 IP 加入本地主机集合，修复同服务器模型被误标为远端的问题。

**升级与回退**　从 v0.9.1 升级只需更新服务端与前端静态资源并重启，无新增数据库迁移、依赖或必填配置。如生产环境前置反向代理导致域名解析为网关 IP，可在 `.env` 中配置 `PIVOT_LOCAL_MODEL_HOSTS` 显式声明本地模型主机。

**开发验证**　`tests/usage-overview.test.js`（2/2）、`tests/host-classifier.test.js`（3/3）、`tests/settings-page-contract.test.js`、`tests/monitor-dashboard.test.js`、`tests/monitor-model-requests-browser.test.js`（21/21，含 Playwright 真实浏览器渲染测试）全部通过；`npm run build:chat-css`、`node scripts/check_chat_assets.js` 与改动文件 ESLint 均通过。未运行完整 `tests/e2e/smoke.spec.js` 全量端到端套件。

## [v0.9.1] - 2026-12-18

### 附件查阅人审计修复

修复了 `admin` 通过带令牌的链接读取其他用户上传的附件时，审计日志把上传者记为查阅人的问题。现在「读取附件」记录显示经服务端验证的查阅账号，详情单独列出读取方式和附件所属用户 ID。[使用帮助](使用帮助.md#74-管理员如何追踪操作和导出日志) · [审计排查](docs/deployment/日志审计与运维.md#核对附件查阅人)

- **仅凭链接访问**　有效链接可以授权读取对应附件。无法核验登录身份时，日志用户列显示「受控链接」。
- **历史记录**　旧版误记的链接访问在详情中标明「查阅账号未知」，按用户名筛选时不再计入上传者。日志列表、CSV 和新生成的合规包采用相同的归属规则。原始记录和已生成的文件保持不变。

**升级与回退**　从 v0.9.0 升级只需更新服务端并重启，无新增数据库迁移、依赖或配置。回退后旧版会再次误记带令牌的附件读取。[部署与验收](docs/生产环境离线部署.md#v091-升级与回退)

**开发验证**　升版前用 `admin` 的登录凭据和附件列表返回的链接复现误记。修复后 12 个测试文件共 95 项通过，覆盖账号与链接授权、账号切换、权限拒绝、历史记录筛选和导出。通用检查、类型检查和 ESLint 通过。未执行全量回归、发行构建或生产部署。

## [v0.9.0] - 2026-12-18

### 本机编程工作区与隔离开发

在完整桌面客户端授权本机 Git 仓库后，可以让智能体在独立工作树中修改代码，先看差异，再决定是否合并。工作树从当前提交建立，主目录中尚未提交的改动不会带入。[使用帮助](使用帮助.md#56-让智能体修改本机代码) · [发布说明与验收记录](docs/design/本机编程工作区第一阶段验收.md)

- **读取项目**　支持中文路径、中文 Git 状态和差异。查看工作区或创建工作树时自动读取项目规范，查看目标路径时补充适用的分层 `AGENTS.md`。大文件可按行读取，摘要对应完整文件。
- **修改代码**　支持新建、局部替换、整文件写入、重命名和删除。局部替换要求原文唯一匹配。修改前核对文件摘要，确认期间文件变化或快照写入失败时，尝试撤销本批改动并保留他人的修改。
- **审批与交付**　修复工作区一次性授权签发和 MCP 结果中的快照登记。桌面端在确认后复核授权。合并、推送和创建拉取请求按任务流程等待验收与人工提交，执行前重新检查权限。合并冲突需人工处理。
- **大型仓库恢复**　快照按 Git 基线记录变更，文件数和容量限制作用于变更集。恢复时从原仓库重建到新目录，支持旧版独立快照。移除工作树时不再强制丢弃未提交修改。

**升级与回退**　从 v0.8.60 升级无新增数据库迁移、依赖或必填配置。使用编程功能需同步升级服务端和完整桌面客户端，旧客户端不能接收新版修改指令。回退前保留工作树、基线提交和快照。[部署步骤](docs/生产环境离线部署.md#v090-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查本机编程工作区)

**开发验证**　升版前 72 项专项测试通过。模型在合成项目中自主选择工具完成示例修改，另在 Pivot 源码副本中验证增量快照恢复。两项验证均未操作生产仓库。尚未完成真实桌面界面全流程验收、全量回归、发行构建或部署。离线安装依赖和自动测试修复留待后续阶段。

## 历史版本归档

根目录仅保留 `v0.9.x` 系列（共 48 个版本，`v0.9.0` 至 `v0.9.47`）。更早的记录按版本段归档在 [docs/changelog/](docs/changelog/)。

| 版本段 | 版本范围 | 条目数 | 归档文件 |
| --- | --- | ---: | --- |
| v0.8-archive | `v0.8.0` – `v0.8.60` | 61 | [docs/changelog/v0.8-archive.md](docs/changelog/v0.8-archive.md) |
| v0.7-archive | `v0.7.0` – `v0.7.281` | 282 | [docs/changelog/v0.7-archive.md](docs/changelog/v0.7-archive.md) |
| v0.2-to-v0.6 | `v0.2.0` – `v0.6.0` | 60 | [docs/changelog/v0.2-to-v0.6.md](docs/changelog/v0.2-to-v0.6.md) |
| v0.1 | `v0.1.0` – `v0.1.202` | 200 | [docs/changelog/v0.1.md](docs/changelog/v0.1.md) |
| v0.0 | `v0.0.1` – `v0.0.269` | 267 | [docs/changelog/v0.0.md](docs/changelog/v0.0.md) |
