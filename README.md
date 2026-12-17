# Pivot（智枢）

![版本](https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.8.57-%2310b981)
![授权](https://img.shields.io/badge/%E6%8E%88%E6%9D%83-%E5%85%A8%E6%A0%88%E7%89%88-blue)
![Node.js](https://img.shields.io/badge/Node.js-20%20%7C%2022%20%7C%2024-339933)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169e1)

[v0.8.57 公文写作与协作 25 项可靠性修复](CHANGELOG.md#公文写作与协作-25-项可靠性修复)修复正式稿内容偏差、跨文档误写、保存冲突、材料来源错配和审校结果失效。[25 项修复与验收](docs/design/Pivot公文写作25项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0857-升级与回退)

[v0.8.56 音视频转写 17 项可靠性修复](CHANGELOG.md#音视频转写工作台任务恢复音轨处理与交付可靠性修复) 修复修订草稿丢失、模型预热时任务误失败、双声道相位抵消和字幕显示异常。繁忙任务可恢复，纠错词表支持分页管理。[修复与验收](docs/design/Pivot音视频转写17项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0856-升级与回退)

Pivot 是面向企业内网和离线环境的办公与业务自动化平台。用户可以查询内部制度、核对业务数据、编写公文和制作汇报，也可以把反复执行的步骤保存成自己的工作流。

> **正式架构基线 · 分层混合架构**
>
> **统一工作台 + 普通对话 + 专业应用 + 自动化，底层共享业务能力，AI 按需参与，智能体可选启用。**

[v0.8.55 文字识别 27 项可靠性、复核与交付修复](CHANGELOG.md#文字识别-27-项可靠性复核与交付修复)修复 OCR 失败页续跑、并发复核、版本冲突、原生 PDF 文字提取、OFD/BMP/加密 PDF、导出、分发和桌面目录接入问题。**升级后请对重要识别结果逐页复核。** [使用帮助](使用帮助.md#35-文字识别) · [27 项修复与验收](docs/design/Pivot文字识别27项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0855-升级与回退)

[v0.8.54 应用中心、工作流运行表单与数据分析入口修复](CHANGELOG.md#应用中心双栏工作台发布版工作流运行表单优化与数据分析入口修复)修复应用中心布局、发布版工作流运行表单和数据分析入口残留状态问题。[升级与回退](docs/生产环境离线部署.md#v0854-升级与回退)

[v0.8.53 PDF 工具脱敏、文本提取与任务重试修复](CHANGELOG.md#pdf-工具脱敏文本提取与任务重试修复)修复越界脱敏仍报成功、扫描页漏识别和长页码清单被截短的问题。重试保留旧结果，批量任务可单独重跑未完成文件。**历史脱敏文件请逐页复核后再使用。** [使用帮助](使用帮助.md#36-pdf-工具) · [21 项修复与验收](docs/design/Pivot%20PDF工具21项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0853-升级与回退)

[v0.8.52 思维导图协作保存、数据刷新与导出修复](CHANGELOG.md#思维导图协作保存数据刷新与导出修复)修复多人同时保存不同分支时的覆盖问题。各窗口的草稿单独保留，另存副本默认关闭数据自动刷新。**刷新涉及人工修改时，请先核对新大纲再确认替换。** [使用帮助](使用帮助.md#37-思维导图) · [20 项修复与验收](docs/design/Pivot思维导图20项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0852-升级与回退)

[v0.8.51 数据分析比对、导出与任务恢复修复](CHANGELOG.md#数据分析比对导出与任务恢复修复)支持按列名对齐两张表，按实际总数分页查看差异。后台查询可下载任务保存的全部结果，语义任务重试保留已完成批次。**历史汇报不会自动重算，曾受错列或漏数影响的结果请重新生成。** [使用帮助](使用帮助.md#33-数据分析) · [22 项修复与验收](docs/design/Pivot数据分析22项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0851-升级与回退)

[v0.8.50 数据建模计算一致性、治理与交付修复](CHANGELOG.md#数据建模计算一致性治理与交付修复)修复追加错列、区间筛选偏差和跨页透视漏数。共享模型可凭本次复核发布新版本，仪表盘按本人身份查看结果。**导出文件增加币种和成员匹配状态，按列号取数的程序需核对映射。** [使用帮助](使用帮助.md#38-数据建模) · [20 项修复与验收](docs/design/Pivot数据建模20项修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0850-升级与回退)

[v0.8.48 法规查询、原文追溯与问答核验](CHANGELOG.md#法规查询原文追溯与问答核验)支持按日期、法规全称和条号查找规定，从回答引用直达条文，并对照同版本 PDF。报告保留引用编号，管理员可集中处理版本冲突和定位异常。**升级涉及 PostgreSQL 检索预设迁移。** [使用帮助](使用帮助.md#34-法规查询与材料审查) · [修复与验收](docs/design/Pivot法规查询修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0848-升级与回退)

[v0.8.47 模型请求分类排队](CHANGELOG.md#模型请求分类排队)让 PPT、智能体和工作流等待模型空闲后自动继续。交互请求默认合计排队 15 分钟，辅助调用沿用原有预算。升级后保留已有交互排队设置。[使用帮助](使用帮助.md#83-任务一直在等待或运行了很久怎么办) · [排队策略与验收](docs/deployment/日志审计与运维.md#模型请求分类排队) · [升级与回退](docs/生产环境离线部署.md#v0847-升级与回退)

[v0.8.46 工作流审批、发布与运行修复](CHANGELOG.md#工作流审批发布与运行修复)修复了审批和延时无法继续、重试重复入队、增量查询漏读以及批次混用版本等问题。**升级涉及 PostgreSQL 发布记录约束变更。** [运行帮助](使用帮助.md#63-运行工作流与下载结果) · [18 项修复与验收](docs/design/Pivot工作流修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0846-升级与回退)

[v0.8.45 长期记忆的遗忘、纠正与召回修复](CHANGELOG.md#长期记忆的遗忘纠正与召回修复)改进了长对话删除、偏好确认和会话范围判断。可在「设置 → 长期记忆」复核变化的来源，或测试某个问题是否应当召回记忆。**升级涉及 PostgreSQL 数据迁移。** [操作帮助](使用帮助.md#72-管理长期记忆与个人偏好) · [29 项修复说明](docs/design/Pivot长期记忆一致性修复与验收.md) · [升级与回退](docs/生产环境离线部署.md#v0845-升级与回退)

[v0.8.44 长时间模型推理与任务等待优化](CHANGELOG.md#长时间模型推理与任务等待优化)取消生成类调用的倒计时，PPT 精排默认单路，新智能体任务未指定时限时等待模型返回。辅助步骤共用一个等待设置。系统监控支持[查看和停止单条模型请求](docs/deployment/日志审计与运维.md#监控和停止单条模型请求)。[操作帮助](使用帮助.md#83-任务一直在等待或运行了很久怎么办) · [参数与超时排查](docs/deployment/日志审计与运维.md#配置长时间模型推理) · [升级与回退](docs/生产环境离线部署.md#v0844-升级与回退)

[v0.8.42 对话审计修正](CHANGELOG.md#对话中断与保存失败的审计修正)区分主动停止、删除会话和回复保存失败。生成中删除会话后，网页请求与后台轮次均显示「已取消」。审计列表显示中文原因，详情保留原始原因码。[操作帮助](使用帮助.md#74-管理员如何追踪操作和导出日志) · [原因码排查](docs/deployment/日志审计与运维.md#排查对话中断取消和保存失败) · [升级与回退](docs/生产环境离线部署.md#v0842-升级与回退)

[v0.8.41 PDF 工具在线预览与提取文本增强](CHANGELOG.md#pdf-工具在线预览与提取文本增强模型权限与界面细节优化)支持在 PDF 工具中直接预览 PDF、Word、Excel、图片和 Markdown 产物；提取文本可指定页码，并可对扫描页自动执行 OCR。已关闭的全局模型不再对其他账号显示，内网 HTTP 环境可正常复制审计详情。无需数据库迁移。[操作帮助](使用帮助.md#36-pdf-工具) · [升级与回退](docs/生产环境离线部署.md#v0841-升级与回退)

[v0.8.40 知识库索引恢复与图谱查询优化](CHANGELOG.md#知识库索引恢复与图谱查询优化)支持图谱失败后自动补建，正文仍可检索。图谱统计超时时可保留基础计数，第二跳超时时仍能查看直接关系。本版新增 2 个数据库索引，请按低峰窗口安排升级。[操作帮助](使用帮助.md#44-专题权限与知识图谱) · [超时排查](docs/deployment/日志审计与运维.md#排查知识图谱统计超时) · [升级与回退](docs/生产环境离线部署.md#v0840-升级与回退)

[v0.8.39 知识库 PDF 自动分批识别与断点恢复](CHANGELOG.md#知识库-pdf-自动分批识别与断点恢复)支持一次上传后连续识别多批扫描页，失败页单独重试。重新处理同一原件时复用已保存的页面，完成后统一建立索引。[操作帮助](使用帮助.md#扫描版-pdf-如何处理) · [参数与故障排查](docs/deployment/日志审计与运维.md#知识库-pdf-识别与续处理) · [升级与回退](docs/生产环境离线部署.md#v0839-升级与回退)

[v0.8.38 审计日志与后台任务优化](CHANGELOG.md#审计日志逐条显示快捷视图与后台轮询优化)将日常访问、业务操作和后台任务分开查看。审计表格逐条显示，结果列改用彩色文字。登录验证与设备轮询可区分连接中断和实际执行结果，数据库连接超时后后台任务会延长重试间隔。[审计操作帮助](使用帮助.md#74-管理员如何追踪操作和导出日志) · [连接超时排查](docs/deployment/日志审计与运维.md#排查多个后台任务同时连接超时) · [升级与回退](docs/生产环境离线部署.md#v0838-升级与回退)

[v0.8.37 PPT Master 原稿自动复核与逐页排版修复](CHANGELOG.md#ppt-master-原稿自动复核与逐页排版修复)将原稿复核扩展到自由设计和快速初稿。系统按原文补齐能唯一核实的数据及其条件，少量待核对项保留在初稿中，其余内容继续按所选方式排版。旧执行器也能识别符合条件的分行正文。[操作帮助](使用帮助.md#31-ppt-制作) · [验证记录](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#812-v0837-原稿自动复核与逐页排版) · [升级与回退](docs/生产环境离线部署.md#v0837-升级与回退)

[v0.8.36 PPT Master 周计划与报价引文复核修复](CHANGELOG.md#ppt-master-周计划与报价引文复核修复)支持从原表恢复被合并的阶段和周次，保留各方案的报价口径。旧任务提示「可直接继续」时，可沿用原模型、留空说明，从检查点复核并排版，无需新增模型调用。[操作帮助](使用帮助.md#31-ppt-制作) · [验证记录](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#811-v0836-周计划与报价引文复核) · [升级与回退](docs/生产环境离线部署.md#v0836-升级与回退)

[v0.8.35 PPT 原生导入直选、悬浮状态提示与文稿库彻底删除优化](CHANGELOG.md#ppt-原生导入直选悬浮状态提示与文稿库彻底删除优化)移除冗余导入中间页，支持点击菜单直选本地 `.pptx` 进入解析编辑；原生任务进度改为非侵入式悬浮卡片/底条；文稿库操作列收口为单行，并在「已归档」视图支持三类文稿的二次确认彻底删除。[升级与回退](docs/生产环境离线部署.md#v0835-升级与回退)

[v0.8.34 PPT Master 自主制作默认逐页 AI 精排](CHANGELOG.md#ppt-master-自主制作默认逐页-ai-精排)。新建普通文字稿时，模型先规划全稿视觉，再逐页绘制。单页反复未通过检查时，仅该页使用保底版式。需要减少模型调用时，可在自由设计下选择「快速生成初稿」。

[v0.8.34 验证记录](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#810-v0834-自主制作默认逐页精排) · [制作和交付汇报](使用帮助.md#31-ppt-制作) · [升级与回退](docs/生产环境离线部署.md#v0834-升级与回退)

[v0.8.33 PPT Master 引文复核与检查点续作修复](CHANGELOG.md#ppt-master-引文复核与检查点续作修复)支持用已保存的原材料继续制作。看到「可直接继续」提示时，保持原模型、留空补充说明，点击「从检查点继续」。系统会重新核对数据和适用条件，无需再次调用模型。[v0.8.33 升级与回退](docs/生产环境离线部署.md#v0833-升级与回退)

[v0.8.32 PPT Master 自主制作的引文核验与排版修复](CHANGELOG.md#ppt-master-自主制作的引文核验与排版修复)让分批生成的长稿在齐页后统一核对数据。纯文字模板稿可沿用样张主色，按内容选版式，导出后检查画面并单独重排越界页。[v0.8.32 升级与回退](docs/生产环境离线部署.md#v0832-升级与回退)

[v0.8.31 PPT 内置模板差异化、动态排版与编辑器体验优化](CHANGELOG.md#ppt-内置模板差异化动态排版与编辑器体验优化)调整了「咨询式简报」「政企正式」「培训讲解」的版式和色板，改进双栏、4:3 画幅与深色页脚，补充模板预览示例和编辑器缩略图。[v0.8.31 升级与回退](docs/生产环境离线部署.md#v0831-升级与回退)

[v0.8.30 智能演示制作与多格式交付](CHANGELOG.md#智能演示制作与多格式交付)默认生成可编辑 PPTX，可同时交付 PDF 和离线网页，两处交付记录均支持直接预览与下载。[交付排查](docs/deployment/日志审计与运维.md#排查演示文稿交付问题) · [v0.8.30 升级与回退](docs/生产环境离线部署.md#v0830-升级与回退)

[v0.8.29 知识库批量重建与数据库连接超时优化](CHANGELOG.md#知识库批量重建与数据库连接超时优化)支持按批入队和自动补齐向量。遇到忙碌提示，请先核对[重建进度](使用帮助.md#46-管理知识库重建任务)和[连接等待情况](docs/deployment/日志审计与运维.md#排查知识库上传重建和删除期间的连接超时)。

近期更新包括 [v0.8.28 知识图谱列表与批量清理](CHANGELOG.md#知识图谱有界列表数据库写入减压与批量清理优化)、[v0.8.27 知识库按需加载与图谱统计](CHANGELOG.md#知识库按需加载与图谱统计优化)和 [v0.8.26 登录状态检查与会话续期](CHANGELOG.md#登录状态检查与会话续期优化)。[检查资料质量](使用帮助.md#43-提前检查资料能否被准确搜到) · [登录帮助](使用帮助.md#11-登录并完成第一次对话) · [文档管理](使用帮助.md#41-上传资料并分类整理) · [审计查询与导出](使用帮助.md#74-管理员如何追踪操作和导出日志)

[使用帮助](使用帮助.md) · [正式架构方案](docs/design/分层混合架构.md) · [发展路线图](docs/roadmap.md) · [本地快速启动](#本地快速启动) · [生产部署与升级](#生产部署与升级docker--离线内网) · [离线部署手册](docs/生产环境离线部署.md) · [更新日志](CHANGELOG.md)

## 项目定位

Pivot 面向需要私有化部署、资料使用可追溯、工作成果可复核的组织。即使没有公网连接、算力有限或自部署模型暂时不可用，用户也应能继续完成不依赖该模型的工作。

| 工作入口 | 主要用途 |
| --- | --- |
| **统一工作台** | 从个人首页开始工作，搜索会话、运行记录和工作流，处理待办，继续近期工作 |
| **普通对话** | 日常问答、附件分析、知识库检索、文字起草和授权工具直调，将选定材料带入应用 |
| **专业应用** | 制作 PPT、公文和思维导图，分析数据与资金流水，建立数据模型，查询法规，处理 OCR、PDF 和音视频转写 |
| **自动化** | 编排和运行工作流，设置计划、事件触发和持续目标，查看运行记录，按需发起自主任务 |

**普通用户可以自行创建、编排、测试、发布和定时运行个人工作流。** 接收者按授权使用已发布版本。共享流程不会将作者对知识库、工具、数据和本机资源的访问权转给接收者。

## 架构基线

以下原则是后续需求设计、开发和评审的共同依据。

1. **普通对话默认直答。** 提问无需先经过通用智能体规划。保留资料检索、引用复核和用户授权的明确操作。
2. **执行方式按需选择。** 单项操作直接调用业务服务，固定步骤使用确定性工作流。只有确需动态规划且具备模型与权限条件时，才由用户显式发起自主任务。
3. **各入口复用业务能力。** 数据计算、文档处理、检索、模板和导出由领域服务负责。AI 按需参与起草、提取和解读，程序负责精确计算与可验证的业务规则。
4. **以成果判断完成。** 分清委托、实际处理与交付。可选 AI 步骤失败时应保留独立有效的成果。必要校验、审批或来源复核未通过时，阻止受影响的交付。

技术路线以 Node.js 模块化主服务、PostgreSQL 主业务库和按需部署的专业执行器为基础。长期优先保障内网业务稳定运行，逐步关联会话、专业作业、可编辑原稿与自动化记录，让用户能把已经验证的方法保存为自己的流程。接入新模型后，依据本地评测结果逐项扩展 AI 能力。

## 文档分工

| 要了解的问题 | 维护位置 |
| --- | --- |
| 为什么采用这套架构，新增能力放在哪一层 | [分层混合架构](docs/design/分层混合架构.md) · [现有模块索引](docs/design/分层混合架构.md#现有模块索引) |
| 当前还有哪些差距，先做什么，怎样验收 | [发展路线图](docs/roadmap.md) · [验收口径](docs/roadmap.md#验收口径) |
| 工作台索引、共享数据计算、输出交付和能力准入如何演进 | [分层混合架构演进契约](docs/design/分层混合架构演进契约.md) |
| 页面、权限和交互如何设计，代码如何交付 | [设计规范](docs/design/DESIGN.md) · [开发规范](开发规范.md) · [新功能评审清单](docs/design/分层混合架构.md#新功能评审清单) |
| 当前版本能用什么，如何操作 | [使用帮助](使用帮助.md)（站内 `/manual`） · [更新日志](CHANGELOG.md) |

## 技术栈与运行基线

| 维度 | 说明 |
| --- | --- |
| **Node.js** | `>=20.19.0 <21 \|\| >=22.23.4 <23 \|\| >=24.0.0 <25`（标准容器固定 Node `22.23.4`） |
| **Python** | `3.12`（见 [.python-version](.python-version)，用于 Agent Python、内置语音及可选独立语音容器） |
| **主业务数据库** | **PostgreSQL-only**（启用 `vector` / pgvector 与 `pg_trgm` 扩展），启动自动执行增量 `upPg` 迁移 |
| **分析计算引擎** | **DuckDB**（独立列式分析与可视化数据建模算子执行） |
| **桌面客户端** | **Electron**（Windows NSIS / Linux deb & AppImage；SQLite 仅用于本机授权、局部状态与导入分析） |
| **前端界面** | 模块化原生 JS + CSS 主题变量体系（支持浅/深色主题、移动端响应式与 PWA） |

## 本地快速启动

准备满足运行基线的 [Node.js](package.json) 和独立的 [PostgreSQL 主库](docs/生产环境PostgreSQL主库运行与升级说明.md)（已启用 `vector` 和 `pg_trgm` 扩展）。

### 1. 安装依赖

```bash
npm ci
```

无公网环境需预先备好依赖、内网软件源或离线镜像（日常开发也可使用 `npm install`）。

### 2. 配置环境变量

首次配置时复制环境变量模板（已有 `.env` 请保留，勿提交实际密钥或连接串）：

```bash
# Windows
copy .env.example .env

# Linux / macOS
cp .env.example .env
```

按 [启动校验](server/config.js) 至少完成以下基础配置：

| 配置 | 要求 |
| --- | --- |
| `DATABASE_URL` | 可连接的 PostgreSQL 地址，包含实际数据库名和应用账号信息；容器中使用容器可达的主机地址 |
| `PORT` | 源码启动默认 `3000`；标准 Compose 的容器内端口保持 `3000` |
| `JWT_SECRET`、`DATA_ENCRYPTION_KEY` | 分别生成独立的高强度随机字符串，每项至少 32 个字符；升级和恢复时务必保留原数据加密密钥 |
| `PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET` | 模板默认 `NODE_ENV=production`，生产模式必须另配独立密钥（建议至少 32 字节随机值的十六进制表示） |
| `PIVOT_HOOK_AUDIT_FINGERPRINT_SECRET` | 生产环境开启 `PIVOT_AGENT_LIFECYCLE_HOOKS_ENABLED` 时另配独立密钥 |

- 核心配置项由 [类型化配置注册表](docs/configuration-registry.md) 统一定义；修改注册表后运行 `npm run generate:config-docs` 同步模板与说明。
- 局域网纯 HTTP 部署可将 `PUBLIC_URL` 留空、`COOKIE_SECURE=false`，并把内网模型、MCP、反代主机加入 `PIVOT_LOCAL_MODEL_HOSTS` 与 `MODEL_URL_ALLOWLIST`。
- 普通问答需要可用的文本模型，历史任务自动派发默认隔离。聊天中的显式通用任务入口由「设置 → 全局参数」管理。模型准入按拟稿、节点和自主规划分项启用。 [站点启用与回退](docs/reports/professional-collaboration-phase4.md#站点启用)

### 3. 启动服务

```bash
# 生产模式启动
npm start

# 开发模式启动（监听服务端改动）
npm run dev

# 启动桌面客户端（开发态）
npm run desktop
```

默认访问 [本地工作台](http://localhost:3000) 与 [健康检查](http://localhost:3000/api/health)。空库首次创建 `admin` 时，若未设置 `DEFAULT_ADMIN_PASSWORD`，一次性随机密码会写入 `DATA_DIR` 下的 `initial-admin-password.txt`（默认位于 `data/`），请登录后立即修改密码并删除该文件（或移除初始化密码配置）。

### 4. 可选本地环境准备

- **Windows 源码启用内置离线语音**：运行 `python scripts/setup_speech_runtime.py` 创建 `.venv-speech` 环境，使用 `python scripts/setup_speech_runtime.py --check` 校验依赖；离线模型存放于 `data/speech-models/`。
- **正式镜像公文字体准备**：首次构建正式镜像前，执行 `npm run prepare:official-fonts -- <已授权字体目录>` 与 `npm run check:official-fonts`，详见 [公文字体配置](assets/fonts/official/README.md)。
- **清理开发与测试遗留物**：运行 `npm run clean:workspace` 预览、`npm run clean:workspace -- --yes` 执行（自动保护桌面打包输入与发布产物目录）。

<a id="部署与维护"></a>

## 生产部署与升级（Docker / 离线内网）

标准 [Compose 配置](docker-compose.yml) 默认映射宿主机端口 `9006` 到容器端口 `3000`，使用外部网络 `ai-bridge` 并启用 NVIDIA GPU。生产部署前请先按 [生产环境离线部署](docs/生产环境离线部署.md) 核对主机、字体、镜像与挂载目录。

### 1. 镜像构建与离线导出

```bash
docker build -t pivot:latest .
docker save -o pivot.tar pivot:latest
```

### 2. 离线环境首次部署

将 `pivot.tar`、`docker-compose.yml` 与配置好的 `.env` 拷贝至目标服务器：

```bash
docker load -i pivot.tar
docker network create ai-bridge
docker compose up -d
```

- 生产主 `docker-compose.yml` 已直接启用 NVIDIA GPU 透传（需宿主机安装 NVIDIA 驱动、NVIDIA Container Toolkit 及 Docker Compose 2.30.0+，不再需要额外 GPU 覆盖文件）；无 NVIDIA GPU 的主机移除 `gpus` 段及对应 NVIDIA 环境变量后启动即可。
- 详细离线与数据库方案见 [生产环境离线部署](docs/生产环境离线部署.md) 与 [PostgreSQL 主库运行与升级说明](docs/生产环境PostgreSQL主库运行与升级说明.md)。

### 3. 升级已有部署

升级前务必备份同一恢复点的 PostgreSQL 数据库、`uploads/` 与 `data/` 目录并单独保管密钥，离线环境仅重建主服务容器：

```bash
docker load -i pivot-image.tar
docker compose up -d --no-build --pull never --force-recreate pivot
docker compose exec -T pivot node -p "require('./package.json').version"
docker compose logs --tail=200 pivot
```

启动会自动执行尚未应用的 PostgreSQL 增量迁移；升级完成后建议执行 `npm run verify:knowledge-migration -- --strict` 校验知识库数据与向量投影一致性。

### 4. 可选配套服务

- **PPT 高级制作**　使用专用风格、单页美化或自主制作时，按 [PPT Master 独立服务部署与更新](docs/deployment/PPTMaster独立服务部署与更新.md) 配置服务。普通汇报的排版、编辑与多格式交付由主应用完成。旧直接执行维护方式见 [PPT 引擎一键离线更新](docs/deployment/PPT引擎一键离线更新.md)。
- **中文语音离线服务**：标准镜像默认 `PIVOT_VOICE_PROVIDER=local`（内置 Vosk）；需要 FunASR 中文双遍识别时按 [中文语音服务离线部署与验收](docs/deployment/中文语音服务离线部署与验收.md) 部署并切换 `gateway`。
- **音视频转写服务**：部署与验收边界见 [音视频转写部署与发布验收](docs/deployment/音视频转写部署与发布验收.md)。
- **远端模型端点保护**：若模型部署在独立 GPU 服务器，建议在「模型配置」中配置端点并发上限与远端健康检查 URL；同机不同域名或内网 IP 请加入 `PIVOT_LOCAL_MODEL_HOSTS` 或 `PIVOT_ADVERTISE_HOSTS`，以便监控页正确识别本地端点。

<details>
<summary>全部配套服务与运维手册索引</summary>

| 按需部署 | 说明 |
| --- | --- |
| 文档处理 | [独立 OCR 服务协议](docs/OCR服务对接协议.md) · [离线办公增强](docs/deployment/离线办公增强部署与验收.md) · [ONLYOFFICE 预览](docs/deployment/ONLYOFFICE文档预览.md) |
| PPT | [PPT Master 独立服务](docs/deployment/PPTMaster独立服务部署与更新.md) · [原稿编辑与离线视频](docs/deployment/PPT原稿编辑与视频离线部署.md) |
| 语音和转写 | [中文语音服务](docs/deployment/中文语音服务离线部署与验收.md) · [音视频转写](docs/deployment/音视频转写部署与发布验收.md) |
| 工具与桌面 | [离线工具服务](docs/deployment/离线工具服务部署与验收.md) · [工具包发布与签名](docs/工具包发布与签名规范.md) · [桌面远程模式](docs/远程模式部署说明.md) · [Windows 独立助手](docs/deployment/Windows独立本机助手.md) |
| 数据与知识 | [BI 容器部署](docs/BI容器分析协调部署合同.md) · [独立安全日志](docs/BI安全日志与恢复授权核对.md) · [共同恢复](docs/BI共享数据库与文件共同恢复操作手册.md) · [知识库验收与恢复](docs/deployment/知识库生产验收与恢复演练.md) |
| 构建与审计 | [公文字体](assets/fonts/official/README.md) · [日志审计与运维](docs/deployment/日志审计与运维.md) · [审计日志保留与保全](docs/审计日志保留与保全.md) · [第三方声明](docs/licenses/THIRD_PARTY_NOTICES.md) |

</details>

## 关键环境变量参考

> 以下运行时业务参数仅作为首次初始化数据库 `app_settings` 的默认值；系统启动后若管理员在「系统设置 → 全局参数 / 用户管理 / 应用服务」修改并保存，将以数据库保存值为准。完整参数见 [.env.example](.env.example) 与 [类型化配置注册表](docs/configuration-registry.md)。

<details>
<summary>展开常用 .env 配置项示例</summary>

```env
# 基础服务（最小启动集）
PORT=3000
DATA_DIR=./data
DATABASE_URL=postgresql://pivot:YOUR_PASSWORD@localhost:5432/pivot
JWT_SECRET=替换为至少32位强随机字符串
DATA_ENCRYPTION_KEY=替换为另一条至少32位强随机字符串
PIVOT_MEMORY_SOURCE_FINGERPRINT_SECRET=替换为至少32字节随机十六进制字符串

# 登录态与注册策略
ACCESS_TOKEN_EXPIRES_MINUTES=480
REFRESH_TOKEN_EXPIRES_DAYS=30
ALLOW_PUBLIC_REGISTRATION=false

# 全局 AI 并发与模型端点保护
MAX_CONCURRENT_AI_REQUESTS=1
MAX_AI_QUEUE_SIZE=20
# 交互请求排队总时限（毫秒），包含端点排队。后台模型任务等待空闲名额，不限制排队时间。
AI_QUEUE_TIMEOUT_MS=900000
MODEL_ENDPOINT_DEFAULT_CONCURRENCY=1
MODEL_ENDPOINT_QUEUE_TIMEOUT_MS=900000
PIVOT_LOCAL_MODEL_HOSTS=localhost,127.0.0.1
PIVOT_TRUST_CONTAINER_LOCAL_HOSTS=false

# 生成类调用无需设置等待时间。辅助步骤和精排并发在「全局参数 → 并发与队列」调整。
MODEL_AUXILIARY_TIMEOUT_MS=120000
PIVOT_PPT_MASTER_PAGE_CONCURRENCY=1

# 智能体与工作流治理
AGENT_MAX_CONCURRENT_RUNS=2
CHAT_AGENT_EXECUTION_ENABLED=1
PIVOT_CHAT_AUTO_EXECUTION_ENABLED=false
AGENT_DAG_NODE_CONCURRENCY=4
AGENT_AUTO_CONTINUE_ON_TIMEOUT=true
AGENT_AUTO_CONTINUE_ON_STEP_LIMIT=true
AGENT_MAX_AUTO_CONTINUATIONS=12
AGENT_TOOL_TIMEOUT_MS=120000
AGENT_CONTEXT_WINDOW_TOKENS=32768
# 0 表示按模型窗口自动分配累计预算（8 倍窗口，范围 500000 ~ 10000000）
AGENT_TASK_MAX_TOKENS_TOTAL=0
AGENT_STREAMING_TOOLS=false

# 对话上下文压缩与长期记忆
MEMORY_THRESHOLD=12000
MEMORY_MIN_MESSAGES_TO_COMPRESS=1
MEMORY_SUMMARY_KEEP_COUNT=6
MEMORY_COMPRESSION_MAX_CONCURRENT=2
LONG_TERM_MEMORY_LLM_EXTRACTION_MAX_TOKENS=1024
LONG_TERM_MEMORY_LLM_FAILURE_COOLDOWN_MS=300000

# 数据分析全量语义分析并发（上限 4）
DATA_ANALYSIS_SEMANTIC_BATCH_CONCURRENCY=2

# 数据库 MCP
MCP_SQLITE_ROOTS=
MCP_RESTRICT_PRIVATE_DATABASE_HOSTS_TO_ADMIN=false
MCP_DATABASE_CONNECT_TIMEOUT_MS=10000
MCP_DATABASE_TEST_TIMEOUT_MS=10000

# RAG 向量检索与可选 Cross-Encoder 重排序
EMBEDDING_MODE=http
EMBEDDING_API_URL=
EMBEDDING_API_KEY=
EMBEDDING_MODEL=Alibaba-NLP/gte-Qwen2-1.5B-instruct
RAG_EMBEDDING_MAX_CONCURRENCY=1
RAG_EMBEDDING_BATCH_MAX_INPUTS=4
RAG_EMBEDDING_BATCH_MAX_TOKENS=8000
RAG_CANDIDATE_LIMIT=300
RAG_CACHE_TTL_MS=300000
RAG_CACHE_MAX_ITEMS=500
RAG_SCORE_THRESHOLD=0.4
RERANK_ENABLED=false
RERANK_API_URL=
RERANK_API_KEY=
RERANK_MODEL=BAAI/bge-reranker-v2-m3
RERANK_PROTOCOL=tei
RERANK_CANDIDATE_LIMIT=20
RERANK_TIMEOUT_MS=5000

# 监控、告警与后台维护
METRICS_TOKEN=
PIVOT_SLOW_SQL_MS=500
PIVOT_SLOW_MODEL_MS=30000
PIVOT_SLOW_RAG_MS=3000
PIVOT_ALERT_WEBHOOK_URL=
AUDIT_LOG_RETENTION_DAYS=180
API_CALL_LOG_RETENTION_DAYS=30
STORAGE_GC_RETENTION_DAYS=30
DB_BACKUP_DIR=
DB_BACKUP_RETENTION_DAYS=7
DB_BACKUP_MAX_VERSIONS=7

# 本机 GPU 动态保护（仅针对 Pivot 宿主机）
GPU_MONITOR_INTERVAL_MS=15000
GPU_CONCURRENT_MIN=1
GPU_CONCURRENT_MAX=4
GPU_VRAM_SAFE_THRESHOLD=0.85
GPU_VRAM_CRITICAL_THRESHOLD=0.95
GPU_VRAM_REJECT_THRESHOLD=0.97
GPU_VRAM_RECOVER_THRESHOLD=0.90
```

> 法规库为共享资产，导入、重建与检索统一使用「系统设置」的向量服务配置。切换向量模型或维度后，请在法规分类执行「批量处理 → 重建全库向量」、在知识库执行「批量治理 → 全库重建向量」，重建期间关键词检索持续可用。

</details>

## 验证、运维与打包命令

Node 与浏览器回归须使用专用测试数据库（显式配置 `TEST_DATABASE_URL`，避免回退到业务库）；共用同一 PostgreSQL 数据库时串行运行回归，临时目录可用绝对路径 `PIVOT_TEST_TMP_ROOT` 指定。

### 代码门禁与自动化测试

```bash
# 常规静态门禁（文本、架构边界、治理指标、开发规范、迁移与前端资源检查）
npm run check
npm run lint
npm run typecheck

# 完整交付验收（含全部门禁与 Node 全量回归测试）
npm run verify
# 或
npm test

# 专项测试与覆盖率
npm run test:all
npm run test:coverage
npm run test:agent:quality
npm run test:e2e
```

### 运维检查、备份与配置同步

```bash
# 数据库热备份（pg_dump 自定义格式，自动轮转）
npm run backup

# 知识库迁移严格校验
npm run verify:knowledge-migration -- --strict

# 外部链路配置体检（静态只读检查 .env）与真实连通验收
npm run check:external
npm run check:external:live

# 修改类型化配置注册表后同步模板与说明；更新 CHANGELOG 后同步版本
npm run generate:config-docs
npm run version:sync
```

### 桌面客户端构建

```bash
# Windows 内网发布安装包（NSIS） / 离线发布包 / 开发测试包
npm run dist:win
npm run dist:win:offline
npm run dist:win:dev

# Linux 桌面安装包
npm run dist:linux:x64
npm run dist:linux:arm64
```

桌面端远程模式、企业托管配置及制品发布流程见 [远程模式部署说明](docs/远程模式部署说明.md) 与 [打包与推送说明](docs/standards/打包与推送说明.md)。

## 目录结构

```text
pivot/
├── server/          # 后端主服务：Express 路由、服务层、PostgreSQL Schema/迁移、RAG、MCP、Agent 运行时与安全中间件
├── client/          # 前端界面：对话与工作台模板、模块化脚本、主题样式、PWA 与离线 vendor 资源
├── desktop/         # Electron 桌面客户端：主进程、受控文件交付、本机授权、自动更新器与 Windows 独立本机助手
├── docker/          # 配套独立容器定义（如 PPT Master 独立服务、语音服务等）
├── assets/          # 字体与静态打包资源（如公文原字体目录）
├── scripts/         # 质量门禁、样式构建、数据库备份、版本同步与桌面打包脚本
├── tests/           # 单元测试、PostgreSQL 集成测试、安全回归与 Playwright E2E 测试
├── docs/            # 架构方案、设计规范、路线图、部署运维手册、安全协议与第三方许可声明
├── data/            # 运行时状态、一次性初始化凭据与默认备份目录
└── uploads/         # 用户附件隔离存储目录
```

**当前版本** v0.8.57（源码） · [本版更新说明](CHANGELOG.md#公文写作与协作-25-项可靠性修复) · [完整更新日志](CHANGELOG.md)
