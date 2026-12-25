# Pivot 新一代专业 PPT 可执行改造方案（v4.3 深度审查修订可执行版）

> [!IMPORTANT]
> **最终架构决策**：
> - **零独立 PPT Docker 容器**：彻底弃用 PPT-Master Agentic 运行时，同时**暂不保留 `native_*.py`（原稿编辑 / 离线 MP4 视频）容器服务**。整个 PPT 专业应用收敛为 **100% 纯 Node.js**（`fontkit` + `sharp` + `pptxgenjs` + `pdf-lib`），Electron 桌面离线版与 Docker 生产版完全一致，运维零容器负担。
> - **不引入 HTML DOM→PPTX 第二套文档模型**：以 Pivot 现有单一 IR（`presentation_documents`）为唯一真相源，天然打通画布直编、撤销重做、实时协作、批注、版本回滚、演讲者模式、远程投屏与多格式导出。
> - **历史数据只读兜底（零 `master/` 运行时依赖）**：生产库中已存在的历史 PPT-Master 交付物与历史原生 PPTX 版本，通过迁出的纯 Node + CAS 轻量模块保留**列表、已存快照预览（无容器不重渲染）、只读下载、归档与彻底删除**，不依赖任何容器，也不做破坏性删表。
> - **产品清晰分层**：对话内保留轻量单文件 HTML 互动演示；PPT 专业应用专注深度策划、高审美参数化版式、企业母版套用、画布协同与 100% 原生可编辑 `.pptx` 交付。

> [!NOTE]
> **v4.3 修订说明**：在 v4.2 基础上合入第三轮穿透式源码与跨模块审查发现的 5 项阻断级问题（抽离通用 `worker_release.js`/`worker_image_identity.py` 保护 `export_workspace_worker.js` 与 `workspace-release.test.js`；修正 `Dockerfile:133` 合并 `COPY` 误删风险并解绑 `preflight_capability_workers.js:13,33`；规避 `pptxgenjs@4.0.1` `slide.background = { color, data }` 丢弃 `<a:solidFill>` 导致深色底纹变纯白的陷阱；解决 PDF 表格行高裁切与 `verifyPdfExport` `PDF_TEXT` 全文本核验冲突；补齐 21 个非 `master`/`native` 前缀命名受影响测试与 `workspace-release.test.js`）、4 项高危契约与渲染缺口（`image.cropX`/`cropY` 补入 Schema/渲染器/投屏端；`presentation-display.js` 同步 IR 1.1 视觉层与 `mode=native` 去留；补列 `apps-workbench-presentations-templates.js` 修复 `4:3` 越界与 `20 MiB / 12 MiB` 上限矛盾；修复 `document.fonts` 句柄泄漏并标注 `check:standards` 内联 `style=` 门禁陷阱）及 3 项清理点与根因补充（`master-usage.js`/`ppt-master-settings.js`/`client/chat/personal-workbench.js`/`stats-monitor-utils.js:228`；`applyTemplate` 失败未回滚 `pendingTemplateApplyMode` 精确触发链；现行部署文档标注退役）。
>
> **v4.2 修订说明**：在 v4.1 基础上合入第二轮深度源码审查发现的 4 项阻断级问题（修正 `mcp-tool-presentation.js` 误标并补齐 `agent-tools-artifacts.js`/`agent-tool-capabilities.js`/`agent-dag-utils.js`/`tool-tasks.js`；明示历史 PPT-Master 站内预览无容器降级边界；补齐 `legacy/` 与 `native/` 对 `master/delivery.js`、`master/completed-preview.js`、`master/deployment.js`、`repositories/presentation-master-{tasks,renditions}.js`、`repositories/presentation-engine-deployment.js` 的深层耦合；补齐 `personal-workbench.js`、前后端 `agent-artifacts.js`、`model-request-monitor.js`、`audit-center.js` 4 处旧产物消费者）、5 项高危契约与安全缺口（CAS `ref_count` 事务安全递减、`data-editor.js` 阶段 2 `doughnut` 同步、Worker 解压内存峰值控制、`presentation-design-content.js` 3 处硬编码、同类时钟判活与 `tenant_id` 缺失）及 4 项事实修正（`tags_json` 实为 `TEXT`、`presentation-html.js` base64 体积系数、`4:3` 字号/内边距/圆角/描边缩放、`presentation-pptx-template-import.js` 原型链读取等精准表述）。

---

## 1. 总体架构（纯 Node.js 单一 IR 闭环）

```mermaid
flowchart LR
  A["主题 / 附件 / 数据分析结果"] --> B["深度策划层 (Blueprint, 5 沟通模式)"]
  B --> C["节奏规划器 (Deck Rhythm Planner)"]
  C --> D["并发逐页填槽 (SmartSlideInput)"]
  D --> E["相对网格 Smart Layout (MVP 12 -> 26)"]
  E --> F["统一 fontkit 度量 (评估 wght 轴) + 自动缩字/拆页"]
  F --> G["Pivot 单一 IR 1.1 (JSON)"]
  G --> H["画布直编 / 协作 / 回滚 / 演讲者 / 远程投屏"]
  G --> I["统一渲染与导出 (SVG / PNG / PDF / HTML / 原生 PPTX)"]
  I --> J["PPTX 导出核验器 + 规则质检 + 可选拼图审稿"]
  J -->|"结构化补丁"| D
  K["企业自有 PPTX 母版"] --> L["受控 Worker 母版导入与槽位直填"]
  L --> G
```

---

## 2. PPT-Master 与 `native_*.py` 暂退策略（零断链、保历史下载、过全量 CI 门禁）

### 2.1 路由拆分、写入口彻底停用与别名回收顺序
[presentation-master.js](file:///e:/pivot/server/routes/apps/presentation-master.js#L10-L79) 目前混挂了非 Master 核心接口，**严禁整文件停用或删除**：
- **抽离到 `server/routes/apps/presentation-outlines.js`（长期保留）**：
  - `GET /apps/presentations/template-catalog`、`GET /apps/presentations/template-catalog/:id/preview`
  - `POST /apps/presentations/ai/outline/available-materials`
  - `POST /apps/presentations/outlines/preview`、`POST/GET /apps/presentations/outlines`、`GET /apps/presentations/outlines/templates`、`GET /apps/presentations/outlines/:planId`、`POST /apps/presentations/outlines/:planId/editable-draft`
  - 过渡期同步保留 `/apps/presentations/master/outlines/*` 路径别名；**阶段 4 删除别名前，必须先将 [apps-workbench-presentation-outline-production.js:3](file:///e:/pivot/client/chat/apps-workbench-presentation-outline-production.js#L3) 迁移至 `/api/apps/presentations/outlines`**。
- **阶段 1 彻底停用全部旧写入口（统一返回 `410` / 特性关闭）**：
  - `POST /apps/presentations/master/tasks`
  - `POST /apps/presentations/master/outlines/:planId/produce`
  - `POST /apps/presentations/native/jobs`
  - [presentations.js:498](file:///e:/pivot/server/routes/apps/presentations.js#L498) 的 `POST /apps/presentations/native/documents/:id/ai/page-revision`（避免保留旁路 AI 写入）。
- **单页美化脱离旧任务**：[presentation-page-candidates.js](file:///e:/pivot/server/services/presentations/presentation-page-candidates.js) 改为本地 `Smart Layout` + `presentation-free-layout.js`，不再调用 `master/tasks`。

### 2.2 剥离全部 `master/` 传递依赖与保留纯 Node + CAS 历史只读能力
**严禁在解耦完成前删除 `server/services/presentations/master/`**。经源码检索，以下调用链均直接依赖 `master/`，必须在阶段 1 完成剥离：

1. **统一错误工具解耦（解除 `native/*` 崩溃风险）**：
   - 现有 `native/` 目录下全部 6 个文件（[documents.js:8](file:///e:/pivot/server/services/presentations/native/documents.js#L8)、[collab-remote.js:12](file:///e:/pivot/server/services/presentations/native/collab-remote.js#L12)、[contract.js:3](file:///e:/pivot/server/services/presentations/native/contract.js#L3)、[jobs.js:8](file:///e:/pivot/server/services/presentations/native/jobs.js#L8)、[page-revision.js:3](file:///e:/pivot/server/services/presentations/native/page-revision.js#L3)、[storage.js:13](file:///e:/pivot/server/services/presentations/native/storage.js#L13)）及 [presentation-native.js:6](file:///e:/pivot/server/routes/apps/presentation-native.js#L6) 均直接 `require('../master/runtime')` 复用 `error()`；
   - **修复**：全部改为复用 `presentationError`（或独立轻量 `presentation-errors.js`），使 `native/` 在零容器、零 `master/` 下独立加载。
2. **历史 PPT-Master 文稿只读管理迁出至 `server/services/presentations/legacy/`（含深层仓储与预览边界）**：
   - [presentation-service.js:248,272](file:///e:/pivot/server/services/presentations/presentation-service.js#L248) 依赖 `master/tasks.listDrafts(...)` 组装文稿库列表 → 迁出为 `legacy/draft-list.js`；
   - [presentation-master.js:117-134](file:///e:/pivot/server/routes/apps/presentation-master.js#L117-L134) 提供历史产物的收藏/打标/归档/彻底删除（`PATCH/DELETE /master/tasks/:taskId/library`）与复制（`POST /master/tasks/:taskId/duplicate`），底层 [master/library-documents.js:5-8](file:///e:/pivot/server/services/presentations/master/library-documents.js#L5-L8) 还依赖 `./completed-preview`（引 `./runtime`）、`./delivery`（引 `./runtime` 的 `runtime.lock.skillVersion` 与 `repositories/presentation-master-renditions`）及 `repositories/presentation-master-tasks` → 迁出为 `legacy/library-documents.js` 时必须同步：
     1. 拆分纯 CAS 版 `completedSource`（**剔除 `renderCompleted`**）；
     2. 从 `duplicateLibraryDocument` 剥离 `runtime.lock.skillVersion`；
     3. **保留** [repositories/presentation-master-tasks.js](file:///e:/pivot/server/repositories/presentation-master-tasks.js)（历史查询/归档/删除）与 [repositories/presentation-master-renditions.js](file:///e:/pivot/server/repositories/presentation-master-renditions.js)（亦被 [native/storage.js:9](file:///e:/pivot/server/services/presentations/native/storage.js#L9) 复用）；
     4. 解绑 [native/jobs.js:9](file:///e:/pivot/server/services/presentations/native/jobs.js#L9) 对 `master/deployment` 的依赖，以及 [presentation-master-tasks.js:180](file:///e:/pivot/server/repositories/presentation-master-tasks.js#L180) / [presentation-native.js:106](file:///e:/pivot/server/repositories/presentation-native.js#L106) 对 [repositories/presentation-engine-deployment.js:3](file:///e:/pivot/server/repositories/presentation-engine-deployment.js#L3) 的依赖，阶段 4 方可删除 `master/deployment.js`。
   - **历史 PPT-Master 站内预览诚实降级边界**：[master/completed-preview.js:54-72](file:///e:/pivot/server/services/presentations/master/completed-preview.js#L54-L72) 在缺少已保存 `savedReviewPages` 时会调用容器动作 `native_video_prepare` 重渲染。**零容器模式下严禁承诺按需重渲染历史 PPT-Master 预览**；仅在已有 `savedReviewPages` 时提供站内图片预览，缺失缓存时优雅降级为纯 Node + CAS 下载原 `.pptx`。
   - **CAS `ref_count` 事务安全递减契约（覆盖两类 `purge`）**：
     - 现有 `purgeDraftLibrary`（[repositories/presentation-master-tasks.js:81-88](file:///e:/pivot/server/repositories/presentation-master-tasks.js#L81-L88)）仅写入软墓碑（`result_json.library.deleted = true`），未下线 `agent_artifact_renditions`；`duplicateLibraryDocument`（[master/library-documents.js:62-64](file:///e:/pivot/server/services/presentations/master/library-documents.js#L62-L64)）会复用同一 CAS `objectId` 并各自 `incrementRefCount(..., 1)`；且 [repositories/presentation-native.js:169](file:///e:/pivot/server/repositories/presentation-native.js#L169) 的 `purge()` 硬删 `presentation_native_documents` 时同样未递减 `ref_count`。
     - **最小安全修复**：两类 `purge` 均须在同一事务内锁定目标行、幂等标记/下线 `agent_artifact_renditions.status = 'deleted'` 并收集关联 `object_id`，仅在 `ref_count > 0` 时执行递减（防共享副本误删 blob），并确认 `personal-workbench.js` / `agent-artifacts.js` 不会继续暴露已删记录。
   - **历史原生 PPTX 文稿**：继续保留 `GET /apps/presentations/native/documents/:id/download`（纯 CAS 读取原 `.pptx`）、已存预览、归档恢复与彻底删除，不跑任何 Python / LibreOffice；**只读兜底期停用历史 `native` 文稿的新建远程投屏会话**（[presentation-display.js:4,15](file:///e:/pivot/client/presentation-display.js#L4) 仅兼容只读回放或随阶段 4 移除 `mode=native` 分支）。
3. **跨模块历史产物消费者同步（防个人工作台与对话产物卡断链）**：
   - [server/services/personal-workbench.js:32,99,110,129,260-261,335](file:///e:/pivot/server/services/personal-workbench.js#L32) 构建 `masterTaskId` 与 `liveMasterTaskSet`；
   - [client/chat/personal-workbench.js:26,737-749](file:///e:/pivot/client/chat/personal-workbench.js#L26) 处理点击历史 `ppt_master` / `presentation_native` 跳转工作台，须与后端成对更新导向新轻量历史只读查看器；
   - [server/services/agent-artifacts.js:47](file:///e:/pivot/server/services/agent-artifacts.js#L47) 查询 `OR a.type = 'ppt_master'`；
   - [client/chat/agent-artifacts.js:330,347-353,453,518,534](file:///e:/pivot/client/chat/agent-artifacts.js#L330) 渲染「在 PPT 工作台打开」按钮并通过 `masterTaskId` 跳入应用中心 → 改为导向新轻量历史只读查看器；
   - [server/services/model-request-monitor.js:16](file:///e:/pivot/server/services/model-request-monitor.js#L16)（`ppt_master_engine`、`ppt_master_preflight`）、[client/chat/audit-center.js:354,396](file:///e:/pivot/client/chat/audit-center.js#L354) 与 [client/chat/stats-monitor-utils.js:228](file:///e:/pivot/client/chat/stats-monitor-utils.js#L228)（`'/api/settings/ppt-master'` 路由名映射）→ 阶段 4 标注为历史记录兼容或清理死条目。
4. **已确认大纲核验链迁出至 `server/services/presentations/outline/`**：
   - [presentation-export-service.js:213](file:///e:/pivot/server/services/presentations/presentation-export-service.js#L213) 依赖 `master/outline-package-review.js`，后者 [L6-L9](file:///e:/pivot/server/services/presentations/master/outline-package-review.js#L6-L9) 又依赖 `./closed-text-policy`、`./outline-notes`、`./runtime`、`./outline-composition-review`（而 [outline-composition-review.js:4](file:///e:/pivot/server/services/presentations/master/outline-composition-review.js#L4) 从 `./authoring-pages` 导入 `isStructuralSlideToken`，实际上 `closed-text-policy.js` 已导出同名函数）；
   - **修复**：除 6 个大纲核心文件外，同步将 `outline-package-review.js`、`closed-text-policy.js`、`outline-composition-review.js`、`outline-visual-contract.js` 迁入 `outline/`，并将 `outline-composition-review.js:4` 改为引用 `./closed-text-policy`。
5. **模板目录直接解耦**：
   - [presentation-template-catalog.js:3-4,7,20](file:///e:/pivot/server/services/presentations/presentation-template-catalog.js#L3-L4) 直接 `require('../../../config/ppt-master-templates.json')` 和 `require('./master/runtime')`（`presentation-catalog-preview.js` 是经由它调用 `runtimeTemplate`）→ 移除 `engine` 分组与 `runtime.availability()`；
   - [outline-plans.js:18](file:///e:/pivot/server/services/presentations/master/outline-plans.js#L18) 的 `DEFAULT_TEMPLATE = 'master-style-consulting-decision'` 改为新主题默认 ID（如 `executive-clean` / `consulting-slate`），同时对历史库中已保存的 `plan.template` 保留只读回放与兼容映射。
6. **前端历史只读查看器拆分**：
   - 解绑 `apps-workbench-presentation-master.js` 前，先拆出轻量只读查看模块 `apps-workbench-presentation-legacy-viewer.js`（仅保留详情、已存快照预览、下载、归档、删除；无缓存预览时提示仅支持下载 `.pptx`）；
   - 同步更新 5 处引用方：[apps-workbench-presentations-library.js:198-203](file:///e:/pivot/client/chat/apps-workbench-presentations-library.js#L198-L203)、[apps-workbench-presentation-document-preview.js:12,120](file:///e:/pivot/client/chat/apps-workbench-presentation-document-preview.js#L12)、[apps-workbench-presentation-delivery.js:448](file:///e:/pivot/client/chat/apps-workbench-presentation-delivery.js#L448)（切至本地单页候选，不再轮询 `/master/tasks`）、[apps-workbench-presentation-catalog.js:39](file:///e:/pivot/client/chat/apps-workbench-presentation-catalog.js#L39)（移除 `/master/info` 探测）、[apps-workbench-presentation-master-page-review.js:130,289](file:///e:/pivot/client/chat/apps-workbench-presentation-master-page-review.js#L130)。

### 2.3 阶段 4 成套清理清单（防启动崩溃与 CI / 构建门禁报错）
1. **容器与构建配置**：`docker/ppt-master/`、`docker-compose.ppt-master.yml`、`config/ppt-master-engine.json`、`config/ppt-master-templates.json`、`Dockerfile` 中 `ppt-master` 相关 COPY 语句（**特别注意 [Dockerfile:133](file:///e:/pivot/Dockerfile#L133) 为双文件合并拷贝 `COPY --chown=node:node scripts/preflight_capability_workers.js scripts/preflight_ppt_master.js ./scripts/`，严禁整行删除，须改为仅保留 `scripts/preflight_capability_workers.js`**）、`package.json` 中 4 条 `ppt-master` npm scripts。
2. **系统设置、后台维护与全局参数联动（防启动即崩）**：
   - [server/routes/settings.js:52-53,246](file:///e:/pivot/server/routes/settings.js#L52-L53) 移除 `presentation-master-settings` 路由注册及 `pptMasterConfig` 返回字段；删除 `server/routes/presentation-master-settings.js`；
   - [server/services/maintenance.js:576,581-582](file:///e:/pivot/server/services/maintenance.js#L576-L582) 移除 `runPresentationMasterCleanup`（及确认无遗留临时文件后停用 `runPresentationNativeCleanup`）；
   - [server/services/runtime-settings-defs.js:2,109-112](file:///e:/pivot/server/services/runtime-settings-defs.js#L109-L112) 将 `pptPageConcurrency`（原绑定 `PIVOT_PPT_MASTER_PAGE_CONCURRENCY`，原唯一业务引用方为 `master/outline-production.js:41`）**重绑定/替换为新流水线并发参数**，或正式退役并保持旧库设置键读取不报错。
3. **环境变量注册表联动**：[server/config/env-registry.js:18,71-77](file:///e:/pivot/server/config/env-registry.js#L71-L77) 中 8 个 `PIVOT_PPT_MASTER_*` 变量清理时，**必须同步更新 `.env.example` 并执行 `npm run generate:config-docs`**，确保 `npm run check:env-example` 与 `npm run check:config-registry` 通过。
4. **完整 `scripts/` 清理与抽离解耦清单（含隐藏跨模块引用）**：
   - **先抽离通用发布辅助（防炸毁 Agent 工作区镜像离线导出）**：[scripts/export_workspace_worker.js:6,43-44](file:///e:/pivot/scripts/export_workspace_worker.js#L6) 与 [tests/workspace-release.test.js:9](file:///e:/pivot/tests/workspace-release.test.js#L9) 复用 `scripts/lib/ppt_master_release.js`（`run`/`sign`）及 `scripts/lib/ppt_image_identity.py`。阶段 4 删除前必须先抽离为 `scripts/lib/worker_release.js` 与 `scripts/lib/worker_image_identity.py` 并同步更新调用方；
   - **解绑通用能力 Worker 预检**：从 [scripts/preflight_capability_workers.js:13,33](file:///e:/pivot/scripts/preflight_capability_workers.js#L13) 移除 `ppt_master` 项及对 `server/services/presentations/master/deployment` 的动态 `require`（防升级环境残留 `PIVOT_PPT_MASTER_IMAGE` 时预检直接 `MODULE_NOT_FOUND`）；
   - 构建/发布/部署（抽离后删除）：`build_ppt_master.py`、`build_ppt_master_service.js`、`prepare_ppt_master.py`、`ppt_master_release.js`、`preflight_ppt_master.js`、`deploy_ppt_master.py`、`scripts/lib/ppt_master_release.js`、`scripts/lib/ppt_image_identity.py`、`scripts/lib/ppt_release_{bundle,deploy}.py`；
   - 核验/旧测试脚本：`verify_ppt_master.js`、`verify_ppt_native.js`、`test_ppt_master_browser.js`、`test_ppt_master_deployment.js`、`test_ppt_master_service.js`、`test_ppt_native_browser.js`；
   - 测试夹具与假模型：`scripts/test_support/ppt_master_{default_model,model}.js`、`scripts/test_support/ppt_deployment_operator.py`、`scripts/test_support/ppt_native_fixture.js`、`scripts/test_support/ppt_recovery_model.js`，以及清理 [scripts/e2e_fake_model.js:68-69](file:///e:/pivot/scripts/e2e_fake_model.js#L68-L69) 和 [scripts/test_support/test-environment.js:20](file:///e:/pivot/scripts/test_support/test-environment.js#L20) 中的旧分支与环境变量；
   - 评估改写：`scripts/test_ppt_template_catalog.js` 按新 `themes/` 目录改写为保留回归脚本。
5. **前端入口、设置卡片、CSS、门禁与文档联动**：
   - **HTML 片段**：清理 [client/chat/partials/workspaces/apps.html](file:///e:/pivot/client/chat/partials/workspaces/apps.html)（第 534、542、581、750、976、1003、1454–1473 行）中 PPT-Master 按钮、原生导入入口与 `option value="master"`，以及 [client/chat/partials/admin-extra-modals.html](file:///e:/pivot/client/chat/partials/admin-extra-modals.html) 中 PPT 服务弹窗；
   - **应用服务设置页与旧脚本本体**：从 [client/chat/application-services-settings.js:34,43](file:///e:/pivot/client/chat/application-services-settings.js#L34) 移除 `ppt-master` 服务卡片；阶段 4 删除 `client/chat/apps-workbench-presentation-master-usage.js`（被 [apps-workbench-presentation-master.js:314](file:///e:/pivot/client/chat/apps-workbench-presentation-master.js#L314) 动态加载）与 `client/chat/ppt-master-settings.js` 文件本体；
   - **懒加载清单**：解绑 [apps-workbench-presentations.js:858,890](file:///e:/pivot/client/chat/apps-workbench-presentations.js#L858) 与 [admin.js:241](file:///e:/pivot/client/chat/admin.js#L241) 中的旧脚本加载（先确保前端 `outline-production.js:3` 已切新路由且历史只读查看器已上线）；
   - **CSS 打包**：从 [client/chat/styles/workspaces/apps.css](file:///e:/pivot/client/chat/styles/workspaces/apps.css) 移除 `presentation-master.css` 并运行 `npm run build:chat-css` 刷新 `chat.workspace.apps.css`；
   - **规范白名单与文档**：同步维护 [scripts/check_development_standards.js:387-392](file:///e:/pivot/scripts/check_development_standards.js#L387-L392) 的 `isPresentationDocumentRenderer` 白名单；同步更新 `使用帮助.md#31-ppt-制作`（保持无技术术语以通过 `scripts/check_chat_assets.js`）；在现行部署运维文档 `docs/deployment/PPTMaster独立服务部署与更新.md`、`docs/deployment/PPT引擎一键离线更新.md`、`docs/Docker部署快速指南.md`（L37）、`docs/生产环境离线部署.md`（L556-596）标注独立容器退役说明（`docs/releases/` 与 `docs/reports/` 历史归档保持不动）。
   - **按规范**：`README.md` 不追加版本更新明细，变更统一记入 `CHANGELOG.md` 与 `docs/`。

---

## 3. 数据 Schema 规范（完整向后兼容 + 跨模块核验器对齐）

### 3.1 `DesignTokenSet`（经 `presentation-templates.js` 统一门面收敛）

统一收敛现有 `presentation-design-templates.js` 与 `presentation-editorial-templates.js` 的主题定义，保存于 `server/services/presentations/themes/`，并**以 `presentation-templates.js` 作为唯一对外注册表门面**（保留既有 `STANDARD_LAYOUTS`、`getBuiltInTemplate`、`listBuiltInTemplates`、`LEGACY_THEME_SEEDS` 与 `adaptEditorialTemplateForTone` 兼容导出）：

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

### 3.3 IR 1.0 → IR 1.1 增量兼容契约（消除核验器、图表与审批硬编码冲突）

> [!WARNING]
> **历史语义硬约束**：Pivot 现有 `chartType: 'bar'` 在 [presentation-graphics.js:82](file:///e:/pivot/client/chat/presentation-graphics.js#L82) 和 `presentation-renderer.js` 中**始终表示竖向柱状图**。严禁改写 `'bar'` 语义！

- **`CHART_TYPES` 渐进扩展与核验同步**：
  - 经实测 `pptxgenjs@4.0.1` 的 `ChartType` 已原生支持 `area`、`bar`、`doughnut`、`line`、`pie`、`radar`、`scatter` 等。
  - **阶段 2（MVP）**：扩展为 `['bar', 'line', 'area', 'pie', 'doughnut']`（`presentation-graphics.js` 已内置 `doughnut`），新增可选 `chart.options.barOrientation: 'vertical' | 'horizontal'` 与 `chart.options.stacked: boolean`，100% 兼容历史文稿；
  - **`presentation-pptx-charts.js` 必须同步校验 `<c:barDir>`（`bar` vs `col`）与 `<c:grouping>`（`stacked` vs `clustered`）**，不再只校验数值缓存；
  - 顺带修正 [outline-chart.js:7](file:///e:/pivot/server/services/presentations/master/outline-chart.js#L7) 历史语义错配（大纲中横向 `bar` 映射为 IR `{ chartType: 'bar', options: { barOrientation: 'horizontal' } }`）；
  - **阶段 4（按需）**：再扩展 `'radar'`，同步更新 `presentation-graphics.js`、`presentation-renderer.js`、`presentation-pptx-charts.js` 与前端 `data-editor.js`。
- **`DIAGRAM_TYPES` 渐进扩展**：
  - **阶段 2（MVP）**：复用现有 4 类 `['process', 'cycle', 'hierarchy', 'relationship']`（零破坏 `presentation-pptx-inspector.js:11-23` 与 [presentation-graphics.js:102](file:///e:/pivot/client/chat/presentation-graphics.js#L102)）。
  - **阶段 4（按需）**：新增 `['pyramid', 'funnel', 'matrix']`，同步扩展 `diagramScene()`、`inspectDiagram()`、前端编辑面板与 PPTX 组合形状导出。
- **装饰与可读性字段（明确 PPTX 唯一编码，杜绝 `verifyPptxExport` 冲突）**：
  - **图标（`iconId`）唯一编码契约**：
    - 仅允许 `server/assets/presentation-icons/icons.json` 白名单 ID；
    - **浏览器与 SVG 导出**：直接内联矢量 `<path>`（统一/替代 [presentation-renderer.js:194,259-277](file:///e:/pivot/server/services/presentations/presentation-renderer.js#L194) 原有 `SVG_VECTOR_ICONS`）；
    - **PPTX 与 PDF 导出（MVP 确定方案）**：由 `sharp` 按 `4×` 高 DPI（`192px`）预栅格化为透明 PNG，作为独立装饰对象 `pivotTemplate_icon_*`（`pic`）写入，**禁止挂在普通 `shape` 上**（避免触发 [presentation-pptx-inspector.js:99-103](file:///e:/pivot/server/services/presentations/presentation-pptx-inspector.js#L99-L103) 的 `geometry?.getAttribute('prst') === element.shapeType` 阻断 `EXPORT_NATIVE_SHAPE_MISSING`）；同步放行 `pivotTemplate_icon_*` 在 `verifyPptxExport`（`approved: true` 模式下仍必须匹配 `icons.json` 白名单且非文本对象）。文档对外诚实标明 MVP 图标为高清透明位图装饰；阶段 4 可按需评估升级 `<a:custGeom>` 原生矢量。
  - **背景纹样（`slide.background.pattern`）跨模块契约（规避 `pptxgenjs` 丢底色陷阱）**：
    - 枚举 `none` | `subtle-grid` | `dot-matrix` | `diagonal-lines` | `aurora-glow` | `corner-arcs`；
    - 不透明度强制限定 `<= 0.08`，确保 `colors.textBackground()` 继续基于底色 `fill` 计算对比度且不失真；
    - 仅在 `reflow` / `recolor` / `templateChanged` 时随主题更新，严禁覆盖用户自定义背景；
    - **PPTX 不透明预合成硬约束**：经实测 `pptxgenjs@4.0.1` 在 `slide.background` 同时传入 `color` 与 `data` 时会**完全丢弃 `<a:solidFill>`**（仅输出 `<a:blipFill>`），导致半透明纹样在 PowerPoint / WPS 中直接叠在纯白画布上使深色主题变白，且现有前景全屏 `slide.addImage`（[presentation-renderer.js:457](file:///e:/pivot/server/services/presentations/presentation-renderer.js#L457)）会遮挡 `<p:bg>`。因此 `presentation-patterns.js` 导出 PPTX `<p:bg>` 时，**必须用 `sharp` 将 `slide.background.fill` 底色（及存在时的 `background.imageAssetRef` 按 `opacity`）与纹样预合成为不透明（Opaque）PNG** 后写入 `slide.background.data`（且不再重复绘制前景全屏 `slide.addImage`）；`approved` 模式按规范化后的 `slide.background`（含 `pattern`）与模板预期值比对。
  - **图片压暗遮罩（`image.scrim`）与焦点裁剪（`image.cropX` / `image.cropY`）**：`scrim` 取值 `0 ~ 0.85`，渲染/导出时通过 `sharp` 合成进图片字节流（SVG 直接叠加 `<rect>` 遮罩层），保持 `pivotAnim_<id>` 为合法单一 `pic`，天然满足 `inspectPicture` 与文字高对比。`cropX`/`cropY`（默认 `50`、范围 `0..100`，兼容旧稿居中）补齐进 `presentation-schema.js` 并同步在 `presentation-renderer.js`（SVG/PDF `cover` 焦点裁剪、PPTX `<a:srcRect>`）与 `presentation-display.js` 中消费，避免保存时被静默丢弃。
  - **离线 HTML 导出体积预算保护**：[presentation-html.js:106](file:///e:/pivot/server/services/presentations/presentation-html.js#L106) 的 `48MB` 上限统计的是 **base64 编码前的 SVG 原始字节**，按 `1.33×` 膨胀实际输出单文件 HTML 约 **`64MB`**（加上 CSS 与表格 DOM 更大）。背景纹样须在 HTML 中以共享 SVG `<pattern>`/`data:` URI 或轻量 CSS 复用（禁止逐页内嵌整张大图 PNG），`scrim` 合成图按原图尺寸有界压缩，同步评估是否扩展 [presentation-html.js:128-144](file:///e:/pivot/server/services/presentations/presentation-html.js#L128-L144) `verifyHtml` 核对新视觉层，并补充 30 页带纹样/图片的实际输出字节数回归测试。
  - **非阻断证据徽标（`slide.evidenceBadge`）**：`{ status: 'verified'|'partial'|'user_asserted', notes: string[] }`。草稿生成/快速预览模式允许 `partial` 直接出稿并高亮徽标；企业正式核准导出（`approved: true`）继续执行 `presentation-approved-delivery.js` 严格核验。
- **`approved` 审批与 Agent 工具 Schema 同步**：
  - 同步更新 [presentation-approved-delivery.js:40,49,61](file:///e:/pivot/server/services/presentations/presentation-approved-delivery.js#L40) 与 [presentation-outline-layout.js:83,158](file:///e:/pivot/server/services/presentations/presentation-outline-layout.js#L83) 中对 `native_*` `slideId`、`design-process`、`value\d+/label\d+`（扩容支持 1–4 指标）、`chart.type === 'column' ? 'bar' : chart.type`（支持横向 `barOrientation`）的硬编码假设；
  - 同步更新 [agent-tools-presentations.js:47-52](file:///e:/pivot/server/services/agent-tools-presentations.js#L47-L52) 中 `presentation.create` 的 `input_schema`（补齐新增 `layout` 枚举、`metrics.maxItems: 4`、`chart.type` 加入 `doughnut` 及可选 `barOrientation`/`stacked`）。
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
- **可变字体粗体精确测量**：已实测 `assets/fonts/cjk/NotoSansSC-VF.ttf` 在 `@pdf-lib/fontkit` 中包含 `variationAxes: ['wght']` 且提供 `getVariation()`。阶段 1 优先实测 `font.getVariation({ wght: 700 })` 与浏览器/PowerPoint 真实字宽对比；仅在 `getVariation` 不可用或误差超阈值时回退至校准安全系数（暂定 `1.05`）。

### 4.2 分批版式、主题与图标资产交付范围

- **阶段 2（MVP 高频 12 版式 + 6 套精品主题 + 120 图标单文件 `icons.json`）**：
  - **12 版式**：`cover`（4 变体）、`agenda`（自动 1/2 列）、`section`、`executive-summary`、`two-column`、`comparison`、`three-card`（2–4 卡自适应）、`grid-cards`（4–6 图标卡）、`key-metrics`（1–4 大指标卡）、`chart`（含结论栏）、`table`、`closing-cta`（另保留既有 `title-content`/`risk-actions`/`timeline`/`process`/`roadmap`/`image-focus`/`quote`/`summary` 相对网格兼容升级）。
  - **6 主题**：`executive-clean`、`institutional-report`、`learning-studio`、`consulting-slate`、`dark-tech`、`swiss-editorial`。
  - **图标资产与许可治理**：通过 `scripts/extract_presentation_icons.js` 从 `node_modules/@tabler/icons` / `lucide` 提取 **120 个高频商业图标**，打包为**单个** `server/assets/presentation-icons/icons.json`（约 60KB，内存一次加载，规避 `check:sync_io_hotpaths` 与 ASAR 碎文件问题）。**注意**：`@tabler/icons` 与 `lucide` 位于 `devDependencies`，而 [check_licenses.js:34](file:///e:/pivot/scripts/check_licenses.js#L34) 会跳过 `metadata.dev`，因此**不能依赖 `npm run check:licenses` 自动校验图标许可**；必须在 `extract_presentation_icons.js` 中显式校验源包 MIT/ISC 许可并人工核对登记至 `docs/licenses/THIRD_PARTY_NOTICES.md`。
- **阶段 4（扩充至 26 版式 + 10 主题 + 400 图标）**：补齐 `numbered-list`、`icon-pillars`、`kpi-chart-split`、`matrix-2x2`、`pyramid-layers`、`funnel-cycle` 以及 `data-journalism`、`emerald-esg`、`warm-narrative`、`cobalt-pitch` 4 套主题。

---

## 5. 完整文件级改动与迁移清单

### 5.1 升格迁出 `outline/` 与 `legacy/` 目录（彻底解除 `master/` 传递依赖）
- **迁入 `server/services/presentations/outline/`**：
  - 6 个大纲核心文件：`outline-plans.js`、`outline-notes.js`、`outline-chart.js`、`outline-evidence-context.js`、`available-outline-rewrite.js`、`title-evidence.js`；
  - 4 个导出核验文件：`outline-package-review.js`、`closed-text-policy.js`、`outline-composition-review.js`（`L4` 改从 `./closed-text-policy` 导入 `isStructuralSlideToken`）、`outline-visual-contract.js`；
  - 新增 `outline/value-match.js` 抽离 `containsValue`、`matchesDisplayedValue`（取代对 `./citation-repair` 的引用）；
  - 将 `runtime.error` 全部替换为 `presentationError`；将 `outline-plans.js:8,18,167` 与 `presentation-template-catalog.js:3-4,7,20` 改为读取新 `themes/` 主题目录（取代 `config/ppt-master-templates.json` 与 `runtimeTemplate()`）。
- **迁入 `server/services/presentations/legacy/`（并保留必要旧仓储）**：
  - `draft-list.js`（自 `master/tasks.js` 抽离 `listDrafts`）；
  - `library-documents.js`（拆出纯 CAS 版 `completedSource`，**剔除 `renderCompleted`**；从 `duplicateLibraryDocument` 剥离 `runtime.lock.skillVersion`；保留历史 PPT-Master 收藏/打标/归档/复制/彻底删除，**按事务安全契约下线 `renditions` 并递减 CAS `ref_count`**）；
  - **明确保留**：`repositories/presentation-master-tasks.js`（历史查询/归档/删除）、`repositories/presentation-master-renditions.js`（被 `native/storage.js:9` 复用）。
- **解除 `native/*` 依赖**：`native/{documents,collab-remote,contract,jobs,page-revision,storage}.js` 与 `server/routes/apps/presentation-native.js:6` 移除 `master/runtime`，改用 `presentationError`；解绑 `native/jobs.js:9` 对 `master/deployment` 的依赖，以及 `presentation-master-tasks.js:180` / `presentation-native.js:106` 对 `repositories/presentation-engine-deployment.js`（`L3` 硬编码旧工具名）的依赖；`repositories/presentation-native.js:169` 的 `purge()` 同步补齐事务安全 CAS `ref_count` 递减。
- **同步更新全部引用方**：`presentation-delivery-jobs.js`、`presentation-approved-delivery.js`、`presentation-native-production.js`、`presentation-outline-layout.js`、`presentation-page-candidates.js`、`presentation-service.js:248,272`、`presentation-export-service.js:213`、`presentation-template-catalog.js`、`server/services/personal-workbench.js:32,99,110,129,260-261,335`、`client/chat/personal-workbench.js:26,737-749`、`server/services/agent-artifacts.js:47`、`client/chat/agent-artifacts.js:330,347-353,453,518,534`。

### 5.2 后端升级、契约对齐与 Bug 修复清单

| 文件 | 改动重点 |
|---|---|
| [presentation-schema.js](file:///e:/pivot/server/services/presentations/presentation-schema.js) | 修 `normalizeNumber` 对 `null`/`""`/`false` 转 `0` 的 Bug；新增 IR 1.1 增量字段（保持 `bar` 语义，扩展 `doughnut`/`barOrientation`/`stacked`/`image.scrim`/`image.cropX`/`image.cropY`（默认 `50`、范围 `0..100`）/`iconId`/`background.pattern`/`evidenceBadge`）。 |
| [presentation-text-metrics.js](file:///e:/pivot/server/services/presentations/presentation-text-metrics.js) | 单例缓存 `createTextMetrics`；评估 `NotoSansSC-VF.ttf` 的 `getVariation({ wght: 700 })` 粗体实测（不可用或误差超阈再回退 `1.05` 系数）；`fitDesignPresentation` 外提 `metrics`。 |
| [presentation-validation.js](file:///e:/pivot/server/services/presentations/presentation-validation.js) | **保持同步签名兼容**（模块级预热字体或接收可选已构造 `metrics` 参数，避免破坏 [presentation-export-service.js:158](file:///e:/pivot/server/services/presentations/presentation-export-service.js#L158) 与 [presentation-render-quality.js:15](file:///e:/pivot/server/services/presentations/presentation-render-quality.js#L15) 的同步调用）；用 `fontkit` 精确度量替换 `0.58` 估算；补齐常用中文字体白名单。 |
| [presentation-template-reflow.js](file:///e:/pivot/server/services/presentations/presentation-template-reflow.js) | **修高危 Bug**：仅 `reflow`/`recolor`/`templateChanged` 才覆盖 `slide.background`（含 `pattern`）；使用相对画布尺寸；预留品牌装饰槽位避免超 100 元素；`recolor` 补传 `slideNumberOffset`。 |
| [presentation-templates.js](file:///e:/pivot/server/services/presentations/presentation-templates.js)、[presentation-design-templates.js](file:///e:/pivot/server/services/presentations/presentation-design-templates.js)、[presentation-editorial-templates.js](file:///e:/pivot/server/services/presentations/presentation-editorial-templates.js) | **统一门面收敛**：以 `presentation-templates.js` 作为唯一注册表入口，由 `themes/` + `smart-layouts/` 生成主题和版式；保留 `STANDARD_LAYOUTS`、`LEGACY_THEME_SEEDS`、`adaptEditorialTemplateForTone`、`shape`/`label`、`listDesignTemplates` 兼容导出；同步调用方（`presentation-service.js:14,403,501`、`presentation-ai.js:4`、`presentation-pptx-template-import.js:14`、`presentation-production-trials.js:47`、`presentation-approved-delivery.js:7`、`presentation-design-actions.js:7`、`presentation-design-compiler.js:4`、`presentation-design-content.js:4`、`presentation-layout-optimizer.js:8`、`presentation-page-candidates.js:9`、`presentation-editorial-layout.js:3`、`presentation-template-readability.js:42` 及 4 个 `scripts/`）。 |
| [presentation-template-catalog.js](file:///e:/pivot/server/services/presentations/presentation-template-catalog.js) & [presentation-catalog-preview.js](file:///e:/pivot/server/services/presentations/presentation-catalog-preview.js) | 移除 `presentation-template-catalog.js:3-4` 对 `ppt-master-templates.json` 与 `master/runtime` 的依赖；统一走 `buildLayoutExample` 渲染新 `themes/` 真实样稿预览。 |
| [presentation-design-layout.js](file:///e:/pivot/server/services/presentations/presentation-design-layout.js) & [presentation-editorial-layout.js](file:///e:/pivot/server/services/presentations/presentation-editorial-layout.js) | 接入 `smart-layouts/` 相对网格引擎，彻底移除硬编码 `1280` 坐标。 |
| [presentation-design-content.js](file:///e:/pivot/server/services/presentations/presentation-design-content.js) & [presentation-design-compiler.js](file:///e:/pivot/server/services/presentations/presentation-design-compiler.js) | 修复 `presentation-design-content.js` 3 处硬编码：[L46](file:///e:/pivot/server/services/presentations/presentation-design-content.js#L46) `diagram` `width: 1112`（`4:3` 宽 `960` 直接越界）、[L87](file:///e:/pivot/server/services/presentations/presentation-design-content.js#L87) `metrics.length > 3`（扩至 `4`）、[L99](file:///e:/pivot/server/services/presentations/presentation-design-content.js#L99) 硬编码 `aspectRatio: '16:9'`（改读 `options.aspectRatio`）；支持新槽位（1–4 指标、`items`、`iconId`、`scrim`、`evidenceBadge`、`grid-cards`/`closing-cta`）；`compileDesignPlan` 缓存 `metrics`、增加超密时“先降级版式再拆页”。 |
| [presentation-renderer.js](file:///e:/pivot/server/services/presentations/presentation-renderer.js) | 修 PDF `padding` 乘 `0.75`、旋转以中心为原点；**修 PDF 表格行高裁切严禁照搬 `slideSvg` 的 `lines.slice(...)` 丢字**（会触发 [presentation-pdf-review.js:20-27](file:///e:/pivot/server/services/presentations/presentation-pdf-review.js#L20-L27) `verifyPdfExport` 的 `PDF_TEXT` 阻断导出），改为编译期自适应字号/按内容行数加权分配行高 + `pdf-lib` 单元格矩形图形裁剪路径（`pushOperators` `clip`，保留完整 PDF 文本流）并同步消除 `slideSvg` 丢字不一致；**`density: 144` + `limitInputPixels` 仅限 `renderPdf` 内嵌图表/图示栅格化（显式缩回逻辑宽高），严禁改动 `renderPng` 默认密度**（避免触发 [presentation-render-quality.js:41](file:///e:/pivot/server/services/presentations/presentation-render-quality.js#L41) 的 `RENDER_DIMENSION_MISMATCH`）；修图片 `fit`/`rotation`/`scrim`/`cropX`/`cropY`；接入 `presentation-icons.js`（替代 `L194,259-277` 的 `SVG_VECTOR_ICONS`，PPTX 导出高 DPI 透明 PNG `pivotTemplate_icon_*`）与 `presentation-patterns.js`（**PPTX 导出时将底色 `fill`、存在时的 `imageAssetRef` 与纹样用 `sharp` 预合成为不透明 PNG 写入 `slide.background.data`，规避 `pptxgenjs` 丢弃 `<a:solidFill>` 且不再重复绘制前景全屏 `slide.addImage`**）；PPTX 动效改用 DOM 插入 `<p:extLst>` 之前；支持水平条形图与堆积图原生导出。 |
| [presentation-html.js](file:///e:/pivot/server/services/presentations/presentation-html.js) | 保证 `backgroundPattern` 复用共享 SVG 定义或 CSS，`scrim` 合成图受控压缩（注意 `L106` 统计的是 base64 前 SVG 字节，`48MB` 原始 SVG 实际输出约 `64MB`）；按需扩展 `verifyHtml`（[L128-L144](file:///e:/pivot/server/services/presentations/presentation-html.js#L128-L144)）核对新视觉层。 |
| [presentation-pptx-inspector.js](file:///e:/pivot/server/services/presentations/presentation-pptx-inspector.js) & [presentation-pptx-charts.js](file:///e:/pivot/server/services/presentations/presentation-pptx-charts.js) | ① 增加 `JSZip` 条目数、解压字节、压缩比与单元格上限（防 Zip Bomb）；② `verifyPptxExport` 放行并核验已登记 `pivotTemplate_icon_*`（匹配 `icons.json` 白名单）及 `slide.background.pattern`；③ `inspectNativeChart` **补齐 `<c:barDir>` 与 `<c:grouping>` 校验**并兼容 `doughnut`（阶段 4 加 `radar`）。 |
| [presentation-approved-delivery.js](file:///e:/pivot/server/services/presentations/presentation-approved-delivery.js) & [presentation-outline-layout.js](file:///e:/pivot/server/services/presentations/presentation-outline-layout.js) | 同步更新硬编码校验（`native_*`、`design-process`、`value\d+/label\d+` 扩容 1–4 项、横向柱形 `barOrientation`）与图标/纹样/遮罩模板层；修正下载校验使用快照计划而非当前可变计划；修正 `outline-chart.js:7` 横向 `bar` 映射。 |
| [presentation-page-candidates.js](file:///e:/pivot/server/services/presentations/presentation-page-candidates.js) | 单页美化脱离 `master/tasks`，改用本地 `Smart Layout` 切换 + `presentation-free-layout.js`。 |
| [presentation-ai.js](file:///e:/pivot/server/services/presentations/presentation-ai.js)、[presentation-outline-generation.js](file:///e:/pivot/server/services/presentations/presentation-outline-generation.js)、[presentation-outline-jobs.js](file:///e:/pivot/server/services/presentations/presentation-outline-jobs.js)、[presentation-delivery-jobs.js](file:///e:/pivot/server/services/presentations/presentation-delivery-jobs.js)、[presentation-quality-tasks.js](file:///e:/pivot/server/services/presentations/presentation-quality-tasks.js)、[presentation-design-skill.js](file:///e:/pivot/server/services/presentations/presentation-design-skill.js) | 对接 `presentation-blueprint.js`（5 沟通模式 + 节奏规划 + 并发填槽）；修 `outline-jobs.js:95,106` 模板失效后阻断取消及 JS/SQL 时钟判活；**同步修复同类时钟判活**：[presentation-delivery-jobs.js:120](file:///e:/pivot/server/services/presentations/presentation-delivery-jobs.js#L120) 与 [presentation-quality-tasks.js:146](file:///e:/pivot/server/services/presentations/presentation-quality-tasks.js#L146)；更新 `presentation-design-skill.js` 提示词。 |
| [presentation-service.js](file:///e:/pivot/server/services/presentations/presentation-service.js) & [presentation-export-service.js](file:///e:/pivot/server/services/presentations/presentation-export-service.js) & [presentation-layout-variants.js](file:///e:/pivot/server/services/presentations/presentation-layout-variants.js) | 修 `updatePresentationMetadata`（软删/乐观锁/`content_json`/`is_owner`）、`L361` 的 `s*` 漏反斜杠、列表检索草稿、`tags_json`（实为 `TEXT`，见 [presentation-library-features.js:8](file:///e:/pivot/server/db/migrations/presentation-library-features.js#L8)，改用 `tags_json::jsonb @> ?::jsonb` 或 `jsonb_array_elements_text` 并防坏 JSON）、`L713-717` 回滚传模板、`L677-687` 复制重置 `slide.review`；修 `exportRendererVersion` 缺 `approved`、`L72-78` `4:3` 缩放（同步缩放 `fontSize`/`padding`/`strokeWidth`/`radius` 并核对 `approved` `checkContent`）；修 [layout-variants.js:22,37,45](file:///e:/pivot/server/services/presentations/presentation-layout-variants.js#L22) 硬编码 `1120`/`1080` 及 `index >= 3` 负宽度。 |
| [presentation-pptx-template-import.js](file:///e:/pivot/server/services/presentations/presentation-pptx-template-import.js) & [presentation-template-worker-client.js](file:///e:/pivot/server/services/presentations/presentation-template-worker-client.js) & [presentation-collab-service.js](file:///e:/pivot/server/services/presentations/presentation-collab-service.js) | 模板导入**统一同步服务端 `MAX_PPTX_BYTES`（当前 `20 MiB`）与解包上限 `12MB → 64MB`**（并同步前端提示文案），**必须配套安全风控与内存控制**：收紧压缩比上限（如 `<= 60`）、限制总 XML 字节（如 `16MB`）、保持 Worker 并发 `<= 2`；`readArchiveEntries`（[L380-395](file:///e:/pivot/server/services/presentations/presentation-pptx-template-import.js#L380-L395)）及时释放 `chunks` 并避免双份保留 `buffer`+`text`（否则峰值可达 2.5–3×），以 50–64MB 真实 `.pptx` 压测确定 [presentation-template-worker-client.js:8](file:///e:/pivot/server/services/presentations/presentation-template-worker-client.js#L8) 的 `maxOldGenerationSizeMb`（当前 `96MB` 易 OOM）；修 `L100` `scheme[key]` **原型链读取**（改用 `Object.hasOwn`）、`L105` 忽略 `<a:noFill/>`/`<a:gradFill>` 导致 `L257` 误生成白边框、`L129-145` 缺 `tx1/tx2/bg1/bg2/hlink/folHlink` 别名、`L248` `opacity=0` 误转 `1`、`L156-160` 拒绝 `/` 包内绝对路径；修 [collab-service.js:101-106,145,216,228-235](file:///e:/pivot/server/services/presentations/presentation-collab-service.js#L216)（非法角色静默提权为 `'editor'`、批量授权无事务、评论 3+ 级嵌套丢回复、`resolve` 非原子更新且缺 `deleted_at IS NULL`）。 |
| 路由、设置、维护与全局参数（新建 `presentation-outlines.js`；修改 `presentations.js:310,332,412,498,613-637`、`presentation-layout.js`、`presentation-master.js`、`presentation-native.js`、`presentation-storyline.js`、`presentation-quality-tasks.js`、`repositories/{presentation-quality-tasks,presentation-storyline}.js`、`settings.js:52-53,246`、`presentation-master-settings.js`、`maintenance.js:576,581-582`、`runtime-settings-defs.js:2,109-112`、`chat-presentation-*.js`） | 拆分模板目录与确认大纲路由；停用 `master/tasks`、`outlines/:planId/produce`、`native/jobs` 与 `native/documents/:id/ai/page-revision` 新建/写入口；保留历史只读下载与归档删除；**明确为 `repositories/presentation-quality-tasks.js` 与 `repositories/presentation-storyline.js` 补 `tenant_id`**；`presentations.js:310,332,412` 先校大小再 `fs.readFile`；远程投屏加限流；`presentations.js:613-637` `ai/rewrite` 补 `assertPresentationEditor`；清理或迁移设置路由、维护任务与并发参数。 |

### 5.3 前端共享渲染、编辑器、HTML/CSS 与门禁适配清单

| 文件 | 改动重点 |
|---|---|
| [client/chat/presentation-graphics.js](file:///e:/pivot/client/chat/presentation-graphics.js) | 支持 `barOrientation: 'horizontal'`、`stacked`、`doughnut` 标注重叠边距修正（阶段 4 扩充 `pyramid`/`funnel`/`matrix`/`radar`）。 |
| [client/chat/apps-workbench-presentation-canvas.js](file:///e:/pivot/client/chat/apps-workbench-presentation-canvas.js) & [presentation-studio.js](file:///e:/pivot/client/chat/apps-workbench-presentation-studio.js) & [presentation-data-editor.js](file:///e:/pivot/client/chat/apps-workbench-presentation-data-editor.js) | **阶段 2 必做**：[presentation-data-editor.js:4,43,55,111](file:///e:/pivot/client/chat/apps-workbench-presentation-data-editor.js#L4) 同步新增 `doughnut`、`barOrientation`、`stacked`（否则编辑环形图直接报错）；画布渲染 `background.pattern`、`image.scrim`、`iconId`、`evidenceBadge`；`ensureThemeFonts` 并发去重并跟踪 `FontFace` 实例以便释放（修 [canvas.js:46-61](file:///e:/pivot/client/chat/apps-workbench-presentation-canvas.js#L46-L61) 的 `document.fonts` 句柄泄漏）；修图解非法编辑误入撤销栈、`ResizeObserver` 防抖与销毁。 |
| [client/chat/apps-workbench-presentations.js](file:///e:/pivot/client/chat/apps-workbench-presentations.js) & [apps-workbench-presentations-persistence.js](file:///e:/pivot/client/chat/apps-workbench-presentations-persistence.js) | **先拆分子模块降字节数**（当前 `89,331` 字节已触基线顶线，拆分后同步收紧 `governance_baseline.json`；**注意 [check_development_standards.js:381-410](file:///e:/pivot/scripts/check_development_standards.js#L381-L410) 的 `isPresentationDocumentRenderer` 白名单仅豁免硬编码色值，不豁免 HTML 字符串 `style="..."` 与原生 `<button>`/`<input>` 缺标准类名，新拆模块须使用 DOM `.style.*` 或 CSS class**）；解绑第 858、890 行 Master/Native 懒加载并挂载轻量历史只读查看器；修模板应用状态卡死（精确触发链：`applyTemplate` [L588](file:///e:/pivot/client/chat/apps-workbench-presentations.js#L588) 先改写 `state.active.content.template` 并置 `pendingTemplateApplyMode`，`saveActive` [persistence.js:77-115](file:///e:/pivot/client/chat/apps-workbench-presentations-persistence.js#L77-L115) 抛错后未清空 `pendingTemplateApplyMode` 且未回滚 `content.template`，需在失败时回滚并清除标志）；修 `openPresentation()`（[L222-255](file:///e:/pivot/client/chat/apps-workbench-presentations.js#L222-L255)）与 `closeEditor()`（[L256-269](file:///e:/pivot/client/chat/apps-workbench-presentations.js#L256-L269)）成套执行 `stopRemotePresentation` + `revokeObjectURL` + `document.fonts.delete`；修 `cropX/Y` 偏移（`${cropX + 50}%` → `${cropX}%`）；修标题输入防抖入撤销栈、空宽高/透明度守卫。 |
| [client/chat/apps-workbench-presentations-templates.js](file:///e:/pivot/client/chat/apps-workbench-presentations-templates.js) | 修复 [L172-173](file:///e:/pivot/client/chat/apps-workbench-presentations-templates.js#L172-L173) 硬编码提示 `'PPTX 文件最大 20 MiB，解包后总量最大 12 MiB'`（与服务端新上限统一）；[L254-263](file:///e:/pivot/client/chat/apps-workbench-presentations-templates.js#L254-L263) 补齐 `grid-cards`/`closing-cta` 等新版式中文标签；将 [L410-413](file:///e:/pivot/client/chat/apps-workbench-presentations-templates.js#L410-L413) 与 [L679-725](file:///e:/pivot/client/chat/apps-workbench-presentations-templates.js#L679-L725) 硬编码 `width: 1096` / `1104` / `x: 570, width: 610` 改为相对 `content.width / height` 坐标（防 `4:3` 切版式越界触发 `400 PRESENTATION_BOUNDS_INVALID`）。 |
| 历史查看器与旧调用解绑（新建 `apps-workbench-presentation-legacy-viewer.js`；修改 `library.js:198-203`、`catalog.js:39`、`document-preview.js:12,120`、`delivery.js:448`、`master-page-review.js:130,289`、`outline-production.js:3`、`client/chat/personal-workbench.js:26,737-749`、`client/chat/agent-artifacts.js:330,347-353,453,518,534`、`client/chat/audit-center.js:354,396`、`client/chat/stats-monitor-utils.js:228`；阶段 4 删除 `apps-workbench-presentation-master-usage.js`、`ppt-master-settings.js`） | 保障历史 PPT-Master/原生 PPTX 只读下载、归档与删除不断链（**无 `savedReviewPages` 缓存时提示仅支持下载 `.pptx`，不承诺按需重渲染预览**）；个人工作台与对话产物卡跳转导向轻量历史只读查看器；先切 `outline-production.js` 至 `/api/apps/presentations/outlines` 再在阶段 4 移除旧别名；`delivery.js` 改走本地单页候选；阶段 4 同步清理/标注监控路由名映射与旧设置脚本。 |
| [client/presentation-display.js](file:///e:/pivot/client/presentation-display.js)、[storyline.js](file:///e:/pivot/client/chat/apps-workbench-presentation-storyline.js)、[design.js](file:///e:/pivot/client/chat/apps-workbench-presentation-design.js)、[presentation-colors.js](file:///e:/pivot/client/chat/presentation-colors.js)、[presentation-geometry.js](file:///e:/pivot/client/chat/presentation-geometry.js) | **同步渲染 IR 1.1 新增视觉层**：`presentation-display.js`（[L4-L16](file:///e:/pivot/client/presentation-display.js#L4-L16)）补齐 `background.pattern`、`image.scrim`、`iconId`、`cropX`/`cropY` 与文本 `verticalAlign`（防止投屏端丢失图标/纹样/遮罩），明确 `mode=native` 去留；修 [presentation-display.js:17](file:///e:/pivot/client/presentation-display.js#L17) 报错即 `clearInterval` 永久断开（补指数退避重试）；修 [presentation-colors.js:9-12](file:///e:/pivot/client/chat/presentation-colors.js#L9-L12) 非法/短 hex 返回 `NaN` 与 `geometry.js` 空透明度守卫；故事线/设计检查补重试并接入一键换肤与沟通模式选择。 |
| HTML 片段、设置页、样式、加载器与用户手册（`apps.html`、`admin-extra-modals.html`、`application-services-settings.js:34,43`、`admin.js:241`、`apps.css`、`check_development_standards.js:387-392`、`使用帮助.md`） | 移除旧入口 DOM、服务设置卡片与弹窗；移除 `ppt-master-settings.js` 懒加载；从 `apps.css` 去除 `presentation-master.css` 并运行 `npm run build:chat-css`；同步规范白名单与 `使用帮助.md`（通过 `check_chat_assets.js`）。 |

### 5.4 Agent 工具与旧测试清理策略（共 54 个受影响测试分类处置）
- **Agent 工具与底层任务护栏**：
  - [agent-tools-presentations.js](file:///e:/pivot/server/services/agent-tools-presentations.js) 同步更新 `presentation.create` 的 `input_schema`（`layout` 枚举、`metrics.maxItems: 4`、`doughnut`/`barOrientation`/`stacked`）；过渡期把 `presentation.master` 新建请求路由到新原生专业流水线并返回迁移提示，阶段 4 正式下线注册；
  - **阶段 4 下线 `presentation.master` 时同步维护 3 处分发/白名单**：[agent-tools-artifacts.js:81](file:///e:/pivot/server/services/agent-tools-artifacts.js#L81)、[agent-tool-capabilities.js:85](file:///e:/pivot/server/services/agent-tool-capabilities.js#L85)、[agent-dag-utils.js:314](file:///e:/pivot/server/services/agent-dag-utils.js#L314)；
  - **严禁删除 [tool-tasks.js:23,50,100,138](file:///e:/pivot/server/services/tool-tasks.js#L23) 中对历史 `presentation.master` 行的租户隔离、私有预览字段剥离与 `library` 元数据保留逻辑**。
- **旧测试清理（核实共 54 个受影响文件，禁止盲目整批硬删）**：
  - **仅测 PPT-Master Agentic 运行时 / 部署 / Python 容器（28 个，阶段 4 删除并由新引擎单测替代）**：19 个 `tests/presentation-master*.test.js`、`tests/ppt-master-deployment.test.js`、2 个 E2E（`tests/e2e/presentation-{master,master-settings}.spec.js`）、3 个 `tests/ppt_deployment/*.py`、3 个 `tests/ppt_service/*.py`；
  - **原生测试（4 个，拆分保留只读链路）**：3 个 `tests/presentation-native*.test.js` 与 `tests/e2e/presentation-native.spec.js` 中，删除容器任务/AI 修订用例，**保留并迁移历史只读下载、预览、归档恢复与彻底删除用例**；
  - **非 `master`/`native` 前缀命名但重度依赖旧运行时的测试（5 个，删除或整文件改写）**：[presentation-engine-deployment-postgres.test.js](file:///e:/pivot/tests/presentation-engine-deployment-postgres.test.js#L11-L12)、[presentation-outline-production.test.js](file:///e:/pivot/tests/presentation-outline-production.test.js#L7-L17)（其中大纲纯函数校验需拆出迁为 `outline/` 单测）、[presentation-outline-bounds-and-speed.test.js](file:///e:/pivot/tests/presentation-outline-bounds-and-speed.test.js#L7-L11)、[presentation-page-timeout.test.js](file:///e:/pivot/tests/presentation-page-timeout.test.js#L8-L9)、[presentation-recovery.spec.js](file:///e:/pivot/tests/e2e/presentation-recovery.spec.js#L8-L9)；
  - **混合断言测试（16 个，按阶段 1 路由停用与阶段 4 文件/DOM 移除分步局部拆改）**：
    - 单元/契约（10 个）：`presentation-creation-client.test.js:301-388`、`presentation-delivery.test.js:13,200`、`presentation-storyline.test.js:9`、`presentation-template-catalog.test.js:11`、`presentation-workbench-contract.test.js:20,131,299`、`personal-workbench-navigation.test.js:92`、`personal-workbench.test.js:383-467`、`presentation-hardening.test.js:134`、`presentation-recovery-client.test.js:67`、`test-environment.test.js:14-16`；
    - E2E（6 个）：`application-services-settings.spec.js:15-68`（硬断言卡片数为 `3` 与 `#ppt-master-service-card`）、`presentation-delivery.spec.js:202-324`、`presentation-outline-production.spec.js:10-216`、`presentation-service-fallback.spec.js:10-115`、`presentation-storyline.spec.js:86-109`、`presentation-template-catalog.spec.js:139-164`；
  - **跨模块发布单测（1 个，随通用模块抽离同步迁移）**：[workspace-release.test.js](file:///e:/pivot/tests/workspace-release.test.js#L9) 改引 `scripts/lib/worker_release.js`；
  - **新增回归**：Smart Layouts 矩阵、蓝图与节奏、原生导出核验（含 `iconId`/`barDir`/`grouping`/`pattern` 不透明底色合成/`scrim`/`cropX/Y`）、PDF 表格长文本裁剪不丢字（过 `verifyPdfExport`）、HTML 48MB 预算、Worker 解压边界、企业母版导入、历史只读下载与 CAS `ref_count` 递减。

---

## 6. 务实 4 阶段实施计划与真实分级验收（MVP-First，共 7–8.5 周）

> 较 v4 增加 1.5–2 周缓冲，避免在单期同时挤压高危 Bug 修复、90KB 文件拆分、全链解耦、视觉升级与 32 个测试迁移。阶段 1–3 为必保 MVP 交付；阶段 4 可在 MVP 验收后按需分批推进。

### 阶段 1 · 地基止血、全链路 `master/` 解耦与旧入口下线（1.5 周）
- **交付**：
  1. 开工前逐行复核尚未细审的文件（`presentation-template-service.js` L251-859、`storyline.js` L121-336、`design.js` L121-431）；修复高危 Bug：背景覆盖、`opacity: null`、`image.cropX/Y` 契约与偏移（Schema + 渲染器 + 前端）、`applyTemplate` 失败回滚 `pendingTemplateApplyMode`、`document.fonts` 句柄释放、`apps-workbench-presentations-templates.js` `4:3` 硬编码坐标与上限文案统一、PPTX Zip Bomb、模板导入 `MAX_PPTX_BYTES` 与解压 `12MB → 64MB`（内存优化 + 50–64MB 真实压测确定 Worker `maxOldGenerationSizeMb` 与压缩比/XML 上限）、`updatePresentationMetadata`、`tags_json` 精准检索、`repositories/{presentation-quality-tasks,presentation-storyline}.js` 补 `tenant_id`、PDF 单位/旋转/表格图形裁剪（禁 `lines.slice` 丢字以过 `verifyPdfExport`）、`outline-jobs.js:95,106` 与 `delivery-jobs.js:120` 与 `quality-tasks.js:146` 取消/时钟判活、`ai/rewrite` 编辑权限、上传先校大小再 `readFile`、远程投屏退避重试与 `presentation-colors.js` `NaN` 防护；
  2. 先拆分 `apps-workbench-presentations.js` 压低字节数并同步 `governance_baseline.json`（遵守 `check_development_standards.js` 禁用 HTML 字符串 `style="..."` 约束）；
  3. 统一 `fontkit` 度量：保持 `presentation-validation.js` 同步调用兼容，实测 `NotoSansSC-VF.ttf` 的 `getVariation({ wght: 700 })`（对比回退 `1.05`）；
  4. 按 5.1 节完成 `outline/`、`legacy/`（保留 `repositories/presentation-master-{tasks,renditions}.js`，纯 CAS `completedSource`）、`native/*`、`template-catalog.js` 全链路解耦，以及 `purgeDraftLibrary`/`native.purge` 两类事务安全 CAS `ref_count` 递减；拆分 `server/routes/apps/presentation-outlines.js`；上线前端轻量历史只读查看器并接入对话产物卡/前后端个人工作台；
  5. 停用全部 4 个旧写入口（含 `ai/page-revision`），隐藏旧新建入口，保留纯 Node + CAS 历史只读下载与清理（无已存 `savedReviewPages` 时明确降级为仅下载；停用历史 `native` 新建远程投屏会话）。
- **验收**：既有保留回归测试（含受影响的路由停用适配）+ 新增安全/背景/4:3/cropX/Y/FontFace 释放/PDF 表格裁剪不丢字/路由兼容/历史下载/`ref_count`/Worker OOM 回归测试通过；`npm run check`（含 `check:governance`、`check:standards`、`check_chat_assets.js`）全绿。

### 阶段 2 · MVP 视觉跃迁与跨模块契约闭环（2.5 周）
- **交付**：
  1. 以 `presentation-templates.js` 为唯一门面新建 `themes/`（6 套精品主题 + WCAG 自动守护，保留兼容导出并同步全部调用方）；更新 `presentation-catalog-preview.js` 渲染真实主题样稿；
  2. 新建 `scripts/extract_presentation_icons.js`（显式校验 MIT/ISC 许可并人工核对写入 `docs/licenses/THIRD_PARTY_NOTICES.md`）与单文件 `icons.json`（120 商业图标），新建 `presentation-patterns.js`（6 纹样，opacity `<= 0.08`；**PPTX 导出必须与 `fill`/背景图预合成为不透明 PNG 规避 `pptxgenjs` 丢底色**）；
  3. 新建 `smart-layouts/`（MVP 12 核心版式 + 既有版式相对网格化，每文件 <= 300 行）；
  4. 落实 `iconId` 高 DPI 透明 PNG 编码、`background.pattern`（不透明预合成 `<p:bg>`）、`image.scrim`、`doughnut`/`barOrientation`/`stacked`（同步前端 `data-editor.js:4,43,55,111`）、**`presentation-display.js` 同步 IR 1.1 视觉层**、`<c:barDir>`/`<c:grouping>` 校验、`presentation-design-content.js:46,87,99` 修正、`presentation-html.js` base64 实际体积预算保护与 `verifyHtml`、`density: 144` 仅限 PDF 内嵌图表/图示、以及 `approved-delivery` / `outline-layout` / `agent-tools-presentations.js` 同步；支持一键全局换肤。
- **三级真实交付验收**：
  1. **自动化结构与体积验收**：扩展 `scripts/verify_presentation_office_matrix.js` 覆盖 `12 版式 × 2 画幅 × 6 主题` 的 ZIP + OOXML + `verifyPptxExport`（含图标白名单、`barDir`/`grouping`）100% 通过；30 页带纹样离线 HTML 体积远低于 `48MB`；人工完成图标许可登记；
  2. **Electron 桌面端中文渲染验收**：在 Windows/Linux Electron 环境实测 `sharp` 渲染 SVG 中文（Fontconfig 与 `NotoSansSC-VF.ttf` 查找一致性，防豆腐块或回退错位，补充 [Dockerfile:138-140](file:///e:/pivot/Dockerfile#L138-L140) 之外的桌面端盲区）；
  3. **真实 Office 视觉验收**：发版前抽取 6 套主题代表性 `.pptx` 在 Windows PowerPoint / WPS（或本地可选 LibreOffice CLI）中**人工打开核验文字换行、图表方向/堆积、表格、图标清晰度与可编辑性并留档**（不虚报脚本自动化视觉通过）。

### 阶段 3 · 深度策划流水线与节奏引擎（1.5 周）
- **交付**：
  1. 上线 `presentation-blueprint.js`（5 沟通模式 + 并发逐页填槽 + 草稿期非阻断 `evidenceBadge`）与 `presentation-rhythm-planner.js`；
  2. 定义新的流水线并发配置项（接替旧 `PIVOT_PPT_MASTER_PAGE_CONCURRENCY`），接入全局模型分类排队、`MODEL_AUXILIARY_TIMEOUT_MS` 边界、单页失败指数退避重试与取消传播；
  3. 接管标准创建弹窗、后台大纲任务与 `presentation-page-candidates.js`（脱离 `master/tasks`）；
  4. 更新 `presentation-design-skill.js` 与 `agent-tools-presentations.js` 路由。
- **分档验收目标（12–15 页真实多文档材料）**：
  - **高并发云端 API 档（并发 4–6 路）**：实测端到端耗时 **15–45 秒**；
  - **单路自部署模型档（默认并发 1 路）**：实测端到端耗时 **60–180 秒**（不阻塞其他交互请求）；
  - 两档均须满足：单页失败可独立重试、取消即时中止上游请求、无连续 3 页同版式、含视觉锚点页。

### 阶段 4 · 高阶扩展、视觉闭环与全量成套清理（1.5–2 周）
- **交付**：
  1. 扩充至 26 版式 / 10 主题 / 400 图标与新图示（`matrix`/`pyramid`/`funnel`）及 `radar` 图表，同步前端编辑器与核验器（按需评估图标升级 `<a:custGeom>`）；
  2. 上线 `presentation-contact-sheet.js`（可选 1 次视觉审稿 + 结构化补丁重编译）；
  3. 先将前端 `outline-production.js:3` 切至 `/api/apps/presentations/outlines` 并验证历史只读查看器与个人工作台/对话产物卡入口；**抽离通用 `scripts/lib/worker_release.js` 与 `scripts/lib/worker_image_identity.py` 并同步更新 `scripts/export_workspace_worker.js` 与 `tests/workspace-release.test.js`**；再按 2.3 节成套清理容器、`master/`（保留 `repositories/presentation-master-{tasks,renditions}.js` 与 `tool-tasks.js` 历史保护）、`agent-tools-artifacts.js`/`agent-tool-capabilities.js`/`agent-dag-utils.js` 登记、`model-request-monitor.js:16`/`audit-center.js:354,396`/`stats-monitor-utils.js:228` 历史兼容或清理、`scripts/preflight_capability_workers.js:13,33` 解绑、全部 `scripts/` 旧脚本、`settings.js`/`presentation-master-settings.js`/`maintenance.js`/`runtime-settings-defs.js`、`env-registry.js` + `.env.example` + `npm run generate:config-docs`、`Dockerfile`（`L133` 改为仅保留 `preflight_capability_workers.js`）、`application-services-settings.js`、`apps-workbench-presentation-master-usage.js`/`ppt-master-settings.js`、`apps.css` + `npm run build:chat-css`、`check_development_standards.js`、`使用帮助.md`、现行部署运维文档退役标注与全部 54 个受影响测试（删改旧运行时、拆分保留 `native` 只读/归档/删除及适配 16 个混合断言测试）；更新 `CHANGELOG.md` 与 `docs/`（按规范不改 `README.md`）。
- **验收**：`npm run check`（含 `check:env-example`、`check:config-registry`、`check:dead-exports`、`check:governance`、`check_chat_assets.js`）、`npm run lint`、`npm run typecheck`、全部 PPT 单元与 E2E 测试通过；整套应用零额外 PPT 容器完成全部专业制稿与交付。
