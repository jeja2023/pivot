# Pivot Optimization And Extension Roadmap

> **历史优化记录。** 下文保留各版本的设计背景、阶段计划和验证结果。后续建设请查阅[项目总纲](../README.md#架构基线)、[分层混合架构](design/分层混合架构.md)和[当前发展路线图](roadmap.md)。历史方案中的普通对话自动执行、项目空间等内容按当时版本理解。

## 2026-12-07 个人工作台与应用交接（v0.7.235）

- 首屏提供普通对话和常用应用入口，首页待办优先显示审批与待提交事项，自动化卡片读取已发布工作流、下一次计划和上次运行状态。
- 扩展对话内容与专业应用的交接，支持批量附件、历史附件、回复及文档处理结果。升级与验证范围见 [v0.7.235 发布说明](releases/v0.7/v0.7.235-个人工作台改造与对话应用交接完善.md)。

## 2026-12-07 对话、专业应用与工作流（v0.7.234）

- 已移除独立项目空间。任务按需指定知识库范围，通用自主执行仍在运行记录中由用户发起。下方关于独立项目空间和跨账号项目协作的条目是历史记录。
- 普通对话使用 `@` 指定知识库或工具，也可从待发送附件交接到文字识别和 PDF 工具。升级与验证范围见 [v0.7.234 发布说明](releases/v0.7/v0.7.234-项目空间退役与对话应用入口优化.md)。

## 2026-11-10 智能体执行与项目资源（v0.7.147）

- 已实施：Agent Responses、原生图像观察、完整持久证据核验、按唯一任务的近期模型质量统计、完成型目标跨次接续和幂等回执保护。
- 已实施：个人项目、规则与资料范围、里程碑、任务和交付物汇总、持续目标项目绑定；技能静态文本/图片的目录导入、摘要绑定、分页读取及撤权传播。
- 证据：执行底座frontier 59/59、质量216/216、项目资源66/66分别有记录；两项完整合成真实模型任务通过。功能阶段与测试组有交集，最终未重新跑整个全仓混合批次，保留失败与独立复验。
- 待完成：跨账号项目协作、普通会话归档、外部脚本/宿主行为全兼容、通用跨平台电脑操作和整站多节点就绪；当前不扩展OA/邮件/日历与多租户。
- 版本、迁移、使用路径及验收边界见[v0.7.147说明](releases/v0.7/v0.7.147-智能体协议视觉核验与项目技能资源升级.md)、[底座验收](reports/Pivot智能体执行底座改造-20261110.md)和[项目资源验收](reports/Pivot项目空间与技能资源升级-20261110.md)。以下保留历史路线记录，不将本次源码升版视为生产或竞品对照认证。

## 2026-11-05 已有功能可靠性与分析准确性（v0.7.94）

- 完善 PPT 保存、工作流和导图草稿、数据分析数值转换及请求隔离；补齐现有模型的编辑删除、质量检查与跨表汇总界面。
- 后台查询增加执行代次、心跳、过期恢复、精确限行及来源版本；共享快照复核权限，分析资产在分页前过滤范围，刷新状态保留部分完成与失败。
- 改善导入线程期限、上传文件对账、qpdf/浏览器失效执行权、HTTP/SSE 响应资源和图表实例释放；继续按功能边界拆分，未新增第三方依赖。
- 验证及目标环境边界见[优化验收记录](reports/基础能力全面优化验收-20261105.md)，升级与兼容见[v0.7.94 发布记录](releases/v0.7/v0.7.94-基础能力可靠性与分析准确性优化.md)。本轮记录优先于下方历史待办；目标业务模型、OCR、生产恢复、容量及正式制品仍按实际部署环境验收。

## 2026-10-30 四阶段系统优化（v0.7.75）

- **W1 安全**：隐身令牌和密钥保护、产物访问、健康详情、出站访问、外部数据库类型隔离及桌面更新签名校验。
- **W2 性能与可靠性**：Wiki 权限分页、RAG 候选与缓存读取、Agent 事件批处理与重连、工具治理批量读取、MCP 隔离、认证工作线程和 qpdf 兼容修复。
- **W3 前端与交付**：应用按需加载、后台轮询收敛、设置布局、依赖裁剪、轻量能力 Worker 底座及 Windows 测试目录包。
- **W4 部署与治理**：数据库初始化互斥、共享限流、部分后台执行器有序停机、CI 去重和静态门禁扩展。多节点实时广播尚未完成，严格预检继续阻断。
- **验证**：隔离 PostgreSQL 的 Node 全量回归 2510 项通过、2 项跳过，离线工具两项补测通过；浏览器 E2E 104 项通过。部分停机改动在浏览器回归启动后增加，另有定向测试。
- **待完成**：暗色模式、跨节点广播与故障恢复、异常退出后的孤儿资源回收、生产数据检索基准、前端打包和长流渲染、远程包瘦身、正式安装包及镜像验收。详见 [四阶段发布记录](releases/v0.7/v0.7.75-四阶段系统优化与验证.md)及[优化方案](reports/pivot优化方案20261030.md)。

This document records optimization work that is intentionally staged instead of forced into one risky rewrite.

## 2026-10-30 MCP 流式稳定性（v0.7.74）

- 标准 MCP 响应流增加可配置的空闲保护和连接释放；模型流沿用现有期限，并补充连接关闭验证。
- 聊天模板和设置页各完成一项小范围治理；其余候选导出和 legacy 别名仍需逐项确认后渐进处理。
- 定向测试覆盖本地 HTTP、静默、心跳、取消和重连；真实服务、长时间负载和生产环境仍需验收。详见 [v0.7.74 发布记录](releases/v0.7/v0.7.74-MCP流式稳定性与治理优化.md)。

## 2026-10-30 基础能力四轮修复（v0.7.70–v0.7.73）

- **v0.7.70**：模型空回复、请求重放与 429 提示；见[第一轮发布记录](releases/v0.7/v0.7.70-基础能力第一轮模型与聊天错误处理.md)。
- **v0.7.71**：上游 HTTP 错误处理、模型连接校验、知识库租约和重试；见[第二轮发布记录](releases/v0.7/v0.7.71-基础能力第二轮上游错误与知识库恢复.md)。
- **v0.7.72**：附件解析错误、知识库召回状态与 Windows 语音结果解析；见[第三轮发布记录](releases/v0.7/v0.7.72-基础能力第三轮附件召回与语音修复.md)。
- **v0.7.73**：公文编辑与冲突、文档任务恢复、备份恢复及受控孤儿文件清理；见[第四轮发布记录](releases/v0.7/v0.7.73-基础能力第四轮公文恢复与备份优化.md)。
- **验证与边界**：最新完整 Node 回归 2422 项通过、0 跳过；孤儿清理前完整浏览器回归 103 项通过，清理后 OCR/PDF 浏览器专项通过。真实模型、OCR 精度、目标设备和生产恢复仍待验收；历史文件、通用临时目录和无任务记录文件不自动清理。

## 2026-10-29 项目检查整改与离线工具稳定性（v0.7.69）

- 已完成：私有模板权限与评分校验、旧实验接口安全门禁与 DSL 解析修复、KaTeX 和依赖升级、Mermaid 冷启动健康检查、离线镜像物料导出及工程门禁补充。
- 验证范围：隔离数据库全量 Node 测试 2395 项通过、2 项跳过，真实 FastMCP 与绘图补测随后通过；后续另做模板权限、公式、镜像与离线包定向验证。本机基准和数据库恢复对账不代表生产验收。
- 待完成：确认外部旧接口调用方并按需迁移、业务管理员审核 15 条决策案例，以及目标环境的负载、完整恢复和离线物料交付验收。
- 详细记录：[v0.7.69 发布记录](releases/v0.7/v0.7.69-项目检查整改与离线工具稳定性优化.md)。

## 2026-10-29 技能管理与工具选择弹窗布局优化（v0.7.68）

- 已完成：治理视图技能管理面板弹性填充消除底部空白；已安装技能卡片与单文件导入区增强；选择可用工具弹窗消除横向滚动条、卡片质感升级、工具标识胶囊化与原生多选框平滑隐藏；高级签名技能包弹窗尺寸扩大至 980px×780px、统一规范红色关闭按钮与 420px 等宽编辑器。
- 验证范围：治理指标、大文件行数上限、静态检查、客户端单元测试全部通过。
- 详细记录：[v0.7.68 发布记录](releases/v0.7/v0.7.68-技能管理与工具选择弹窗布局优化.md)。

## 2026-10-29 模型连接测试与可用范围编辑（v0.7.67）

- 已完成：测试按钮不再触发表单保存或关闭弹窗；移除重复绑定并防止保存重入；最高管理员可在编辑时切换本人个人模型与全局模型的可用范围。
- 权限与默认引用：全局改个人或收紧部门范围时，清除失去使用权限的默认模型引用；全局改个人时清除系统默认引用。其他用户的个人模型仍受原有管理权限限制。
- 验证范围：隔离 PostgreSQL 权限与默认引用测试、浏览器添加／测试及双向范围切换测试通过；工程检查和 lint 通过。未自动清理历史重复记录，未执行完整全量测试或生产环境验收。
- 详细记录：[v0.7.67 发布记录](releases/v0.7/v0.7.67-模型连接测试与可用范围编辑修复.md)。

## 2026-10-29 个人技能单文件导入（v0.7.66）

- 已完成：从单个 Markdown 文件转换工作指引，选择已授权工具并展示能力与风险，核对后顺序创建、验证和发布个人技能；保留高级手动配方与签名包入口。
- 验证范围：隔离 PostgreSQL 的技能治理相关专项 48 项通过；新增导入逻辑和异常恢复专项通过；浏览器完成导入、发布、技能目录及桌面/窄屏回归；工程检查和 lint 通过。
- 边界：不会自动导入或运行外部脚本、附件和依赖；真实技能质量仍需用户试运行，组织共享继续使用现有签名与授权门禁。未执行完整全量测试及生产环境验收。
- 详细记录：[v0.7.66 发布记录](releases/v0.7/v0.7.66-个人技能单文件导入流程简化.md)。

## 2026-10-29 浏览器控制网络防护与会话稳定性（v0.7.65）

- 已完成：页面和后台工作线程出站代理、WebSocket 授权校验、受控浏览器 WebRTC 和 Chromium QUIC 限制、动态目标等待、任务及策略绑定、本机浏览器并发保护和质量门禁扩展。
- 验证范围：浏览器相关专项 36 项通过，后续会话专项 12 项通过；Windows 本机可见 Chromium 与 Microsoft Edge 的打开、读取、点击、截图和确认流程通过；工程检查和 lint 通过。
- 仍需验收：Firefox、Linux 桌面、真实业务网站、生产网络隔离及恢复演练；视觉定位器未接入生产执行链，不能按已支持的默认能力认定。代理不能替代主机或容器网络隔离。
- 详细记录：[v0.7.65 发布记录](releases/v0.7/v0.7.65-浏览器控制网络防护与会话稳定性优化.md)。

## 2026-10-29 对话任务执行过程折叠与任务面板体验（v0.7.64）

- 已完成：对话任务执行过程默认折叠；完整正常回复时操作按钮一同收纳进折叠层，聚焦大模型最终答复；执行失败时通过外显红色错误原因与操作按钮提示，过程保持折叠；任务详情独立弹窗中的执行过程默认保持折叠。
- 验证范围：工程规范检查、密钥扫描、ESLint 及 11 项核心单元测试全部通过。
- 详细记录：[v0.7.64 发布记录](releases/v0.7/v0.7.64-对话任务执行过程折叠与任务面板体验优化.md)。

## 2026-10-29 对话任务失败原因展示（v0.7.63）

- 已完成：在系统监控对话质量页面按序号、中文失败原因和数量展示最近 30 天执行失败；未知代码保留中文提示及悬停原码，维护报告区分执行和反馈事件。
- 验证范围：工程检查、相关代码 lint 和 7 项监控专项测试通过；隔离 PostgreSQL 浏览器回归覆盖数据、空状态、错误、刷新及桌面/窄屏布局。报告最多返回 500 组结果，统计窗口与巡检日志口径不同。
- 详细记录：[v0.7.63 发布记录](releases/v0.7/v0.7.63-对话任务失败原因表格与中文展示.md)。

## 2026-10-29 系统监控对话质量异常处理交互与排版规范（v0.7.62）

- 已完成：对话质量异常详情关闭按钮统一全局高辨识度红框红字规范（`btn-danger-outline`）、消除重复头部关闭按钮；状态筛选框及表格“状态”与“复核”列全链路左对齐规范化；已复核时间移至详情按钮悬停提示以降低视觉噪点；修复复核记录卡片前导空白。
- 详细记录：[v0.7.62 发布记录](releases/v0.7/v0.7.62-对话质量异常处理交互与视觉规范优化.md)。

## 2026-10-29 现有功能稳定性与数据分析性能（v0.7.61）

- 已完成：数据集候选预筛选与共享字段权限批量读取、轻量统计、Excel 导入工作线程、嵌套测试发现及模板服务回归、审阅包失败候选识别。
- 验证范围：工程检查和 lint 通过；隔离 PostgreSQL 的数据分析与模板专项测试、Excel 导入工作线程测试，以及浏览器 XLSX / SQLite 导入测试通过。未运行完整全量测试套件。
- 仍需目标环境完成：智能路由冻结集 15 条业务标签由授权审核人逐条确认，再开展目标环境模型效果对照；Excel 仍整体解析工作簿，需按目标环境大文件和并发情况测量内存峰值。
- 详细记录：[v0.7.61 发布记录](releases/v0.7/v0.7.61-现有功能稳定性与数据分析优化.md)。

## 2026-10-19 自然对话自动处理与持续学习（v0.7.0 工程闭环已实施）

- ✅ 已完成：候选任务结构化语义裁决、同活动 Run 多轮接续、检查点恢复、消息/运行幂等、执行前最新能力复核、只规划硬限制、长附件完整读取与真实产物验收、自然语言偏好作用域与遗忘、独立样本候选版本评测、个人灰度与纠正暂停，以及路由策略、效果指标和系统监控。
- 📋 目标环境放行：生产真实任务灰度、长期效果对照、负载与故障演练、独立人工审核和委员会认定。按[架构方案 v2.1](design/Pivot自然对话自动执行与持续学习架构方案_2026-10-19.md)及[工程验收报告](reports/自然对话架构工程验收报告_2026-10-19.md)收集真实证据，不将工程完成标为五分生产认证。

## 2026-10-19 聊天 Agent 任务升级深化方案（v0.5.4 历史实现记录）

> 状态：本节记录 v0.5.4 当时已上线的任务草案、计划审阅、revision/过期、策略快照、显式确认与受控 Run 创建，以及回答区本地高置信任务建议；其中“自动任务化尚未实施”的表述只反映当时版本。当前实现与后续规划以本文件顶部的 v0.6.0 自然对话自动处理方案为准。

- ✅ 已完成：聊天回答区按需任务建议、可编辑草案、澄清拦截、计划/策略摘要、24 小时过期、确认后启动、并发防重入审计，以及固定 `builtin_only` 的首批受控 Run。建议由本地规则产生，普通问答不显示也不自动任务化。
- 📋 后续方案见 [Pivot 聊天 Agent 任务升级产品级优化方案](design/Pivot聊天Agent任务升级产品级优化方案_2026-10-19.md)。仍将按“任务建议 → 草案计划 → 用户批准 → 受控 Run”逐步补齐资料/工具候选、任务卡与协作/后台等级，并明确普通聊天、候选路由、审批和实际执行的边界。

## 2026-09-06 个人工作台全面升级与极简会话体验（v0.1.85）

> 状态：本节列出的工程项已全部完成；包括个人工作台一级主中枢重构、二级页面关闭返回闭环及纯粹极简会话侧栏改造。

- ✅ 个人工作台作为系统一级主中枢与默认首页：登录直接呈现待办、自动化与高频微应用全景；支持用户快捷方式隔离持久化；Hero 横幅压薄为 ~60px 胶囊横幅并移除内部重复按钮；常用入口错位互补聚焦高频垂直业务微应用（公文写作、数据分析、法规查询、文字识别、PDF 工具）。
- ✅ 工作区来源智能追踪与关闭返回闭环（`returnFromWorkspace`）：在 `app-workspaces.js` 引入智能感知机制，全面改造二级页面关闭逻辑，彻底解决从工作台打开微应用关闭后跳回底层对话页的交互断层。
- ✅ 会话侧栏纯粹极简重构（对标 ChatGPT / Claude 高级感）：移除侧栏可视区 4 个重复业务按钮，保留 `[ 🏠 返回工作台 ]` 与纯净版 `[ 🔍 搜索会话 ]`（移除 `⌘ K` 冗余小徽标）；隐藏底部包含用户名与设置帮助退出的 `.sidebar-footer`，能力统一收拢在工作台左侧导航轨底部；为历史会话列表释放累计 ~250px 纵向黄金展示空间，列表一贯通底。
- ✅ 架构治理与向后兼容：DOM 影子容器安全保留历史兼容节点；单文件严格受控于 $\le 1000$ 行门禁；全量 HTML 注入基于 `PivotSafeHtml`；新增 `tests/personal-workbench.test.js` 并全面通过。

## 2026-09-05 工程与运维收口（v0.1.84）

> 状态：本节列出的工程项已全部完成；下方较早版本中的“待确认/后续”属于当时的历史记录，不构成当前待开发计划。按本轮范围，多节点部署与 Capability Worker 启用不在处理范围；第三方凭据、账户账务和告警接收方属于目标环境的运维配置，不能由代码代填。

- ✅ 请求路径文件 I/O 扩面治理：知识库、法规、文档处理、数据分析、Agent 数据适配器和系统健康探针均改用 Promise API；`check_sync_io_hotpaths` 现覆盖这些路由可达服务，并阻断新增的 Node `fs.*Sync` 调用。
- ✅ 系统健康检查异步化：目录可写、磁盘容量探针并发执行并复用进行中的刷新任务，管理员监控、MCP 健康资源、Prometheus 与内置工具统一等待同一份缓存快照，不再在慢盘上阻塞事件循环。
- ✅ RAG 运维可观测性闭环：新增按分钟聚合的 Embedding 延迟/失败指标迁移与服务端汇总；系统监控展示趋势、失败率和 24 小时检索诊断，避免保存输入文本或密钥。
- ✅ 外部依赖体检与密钥保护：`check:external` 优先只读连接 PostgreSQL 配置库，PostgreSQL 连接串诊断永不输出用户名或密码；`check:external:live` 对未提供专用监控 URL 的模型只读探测 `/models`，对 Embedding 提供脱敏的上游错误摘要，并以管理员受控只读探针验证已保存的本机数据库连接，不放宽常规 MCP 的 SSRF 边界。
- ✅ 异步/数据库门禁校准：检查器只扫描路由和服务请求路径，排除启动迁移与运维脚本中的同步 SQLite API；已知的 7 个同步语义调用以稳定源码签名白名单登记，任何新增未处理 Promise 均会使 `npm run check` 失败。
- ✅ 前端与内置工具回归扩展：Playwright 已覆盖真实登录、聊天 SSE、知识上传、设置监控/用量/模型、知识库和 Agent 工作台；内置 MCP 的图表、文档与 IM 执行分支已纳入安全回归。所有业务 `window.*` 访问已统一收敛到 `window.Pivot.modules` / `window.Pivot.legacy`，AST 门禁阻断新增自由业务全局访问。
- ✅ 依赖与供应链收口：升级 Express 5、Playwright 1.63、数据库驱动与核心安全依赖，锁定传递依赖修复版本；生产及开发依赖审计均为 0 漏洞。
- ✅ RAG 无模型精度增强：利用既有反馈、RRF/MMR 和来源元数据完成反馈感知排序、检索可信度标注、源文件指纹重复检测及批量重建结果明细；未增加任何模型调用。

## 2026-09-05 模型原生工具调用自适应降级与多节点预检及安全治理升级（v0.1.83）

- ✅ 模型原生 Tool Calling 端点能力感知与降级：新增 `models.tool_call_mode` 数据库迁移，构建 `model-tool-call-capabilities` 判定服务；流式推理自动识别端点协议不兼容并优雅回退至 JSON 规划，前端配置支持灵活切换。
- ✅ 多节点集群部署预检 CLI 与真实验收：新增 `scripts/preflight_deployment.js`（`npm run preflight:deployment`）与 `docs/多节点部署预检.md`；严格核验网络共享存储同源挂载与数据库连接，健康检查接入集群就绪度。
- ✅ 核心请求路径同步 I/O 深度治理：新增 `scripts/check_sync_io_hotpaths.js` AST 静态阻断门禁；附件分发、法规文档与文件上传全面升级为异步 Stream 与 Promise，根治事件循环阻塞隐患。
- ✅ 桌面端外部链接安全导航沙箱：新增 `desktop/external-navigation-policy.js`，在 Electron 主进程对外链实施强同源白名单，外链强制由操作系统默认浏览器打开，防范内嵌提权与跨站攻击。
- ✅ 控制台待办中心分页体验优化：待办中心默认分页大小由 15 升级为 20 条，底部分页组件水平居中排布，固化自动化契约测试。
- ✅ 环境变量与配置模板逐行对齐：同步 `.env` 与 `.env.example`，补充多节点部署、`AGENT_NATIVE_TOOL_CALLS` 与双轨采样快照配置。

## 2026-09-05 Agent 运行时架构分层治理与统一上下文审计契约升级（v0.1.82）

- ✅ Agent 核心运行时架构分层治理：彻底拆解 `server/services/agent-runtime/index.js`（2200+ 行巨石模块），分层解耦出 `run-state.js`、`run-lifecycle.js` 与 `run-execution.js`，主文件压缩至 ~790 行，完全满足架构治理要求。
- ✅ MCP 工具库路由模块化拆分：重构 `server/routes/mcp/index.js`（1400+ 行），将配置连接诊断和工具治理接口解耦拆分至 `configuration-routes.js` 与 `management-routes.js`。
- ✅ 意图分析与知识图谱抽取引擎解耦：从 `chat-mcp-context.js` 中抽离纯函数式意图决策模块 `chat-mcp-intent.js`；从 `knowledge-graph.js` 独立出实体与关系抽取算法引擎 `knowledge-graph-extraction.js`。
- ✅ Agent StepContext 统一审计契约：数据库迁移 `202609050003_agent_context_audit_contract.js`，为 `agent_tool_calls` 表增加 `context_snapshot`（JSONB）和 `contextHash` 索引；建立 `SCHEMA_VERSION = 1` 协议，统一 Chat、Agent 工作台与 Desktop 桌面端审计快照标准。
- ✅ Agent 流式双轨采样器与终态保全：在 `agent-streaming-runtime.js` 引入 `createStreamingSnapshotSampler`，实现前端 UI 渲染与审计写库双轨隔离，并在 `finishReason` / 完成态时强制保全完整快照落盘。
- ✅ 前端 HTML 资产 AST 标签平衡性静态校验：升级 `scripts/check_chat_assets.js`，基于 Parse5 与 Acorn AST 深度扫描静态 HTML 片段与 JS 模板字符串（`TemplateLiteral`）中的标签栈配对，杜绝未闭合或多闭合标签。
- ✅ 异步与数据库调用强制门禁升级：`scripts/check_async_db_calls.js --enforce` 仅允许当前扫描范围内、源码签名仍有效的最小白名单；任何新增未处理调用或失效登记都会阻断 `npm run check`。

## 2026-09-05 动态代码沙箱收口与多节点持续调度及检索下沉优化（v0.1.81）

- ✅ 动态代码执行安全收口：彻底移除服务端主进程 `vm.runInNewContext` 执行逻辑，`agent.code` / `workflow.foreach` 未接入独立受控 Worker 沙箱时统一返回 403 `AGENT_SANDBOX_REQUIRED` 阻断。
- ✅ Agent 工作台传参修复与竞态消除：修复持续目标新建入口将原生点击事件对象误传为既有目标导致的初始表单错乱；控制面异步加载引入全局序列号与 `AbortController`，高频切换时即刻中止旧请求，根除请求竞态与界面闪烁。
- ✅ 语义分析批次事务化与行锁：重构 `ensureSemanticBatches` 为单一原子事务并施加 `FOR UPDATE` 行级排他锁；支持服务异常中断后断点增量补齐，严格校验既有切分边界，遇到边界漂移或多余批次立即以 409 拦截。
- ✅ RAG 向量与法规检索下沉 PostgreSQL：知识库与法规库全量检索将 `pgvector` 距离计算、维度校验与 Top-K 截断下沉数据库层；全文检索利用 `pg_trgm` `similarity()` 计算词法得分并排序，大幅降低主进程 CPU 与内存开销。
- ✅ 多节点企业级部署画像适配器真实验收：将 Provider 状态细分为 `configured`、`adapterWired` 与 `ready`；在真实 S3 对象存储、分布式队列与分布式锁适配器实际接通前保持未就绪并发出告警，杜绝生产多节点部署虚报就绪。
- ✅ 持续目标调度多实例租约（Claim Lease）：新增 `agent_goals` 租约字段迁移（`claim_token`、`claim_expires_at` 及复合调度索引），实现原子抢占、周期心跳续租、超时接管与优雅释放机制，避免多实例并发争抢与重复调度。

## 2026-08-24 运行环境大屏与能力治理优化（v0.1.43）

- ✅ 全量语义分析与智能分析模块全面增加 `AbortController` 即时断流机制，取消任务立即停止后台大模型推理。
- ✅ 能力与结果页面工具卡片全面中文化，剥离冗余前缀。
- ✅ 运行环境（Harness）弹窗尺寸升级为 1480px × 880px 宽屏大弹窗，各页面自适应弹性拉伸，彻底消除下部过多留白。
- ✅ 个人档案优化为 4 列身份偏好 + 3 列等高习惯工具文本域 + 结构化多行 JSON 配置，消除底部遮挡。
- ✅ 记忆治理增加 Switch 开关、2×2 类别网格、去除按钮下划线并补充 4 项安全合规防护卡片。
- ✅ 结果反馈重构为 4 项 KPI 看板；受控能力进化双栏等高拉伸。
- ✅ 全面去除各页面的 Emoji 图标与特殊字符，统一替换为极简矢量 SVG 与标准文字单位。

## 2026-08-24 聊天模式入口简化（v0.1.42）

- ✅ 当前普通/Agent 模式常驻显示在输入框加号右侧，点击即可切换。
- ✅ 加号菜单移除重复的回答模式区域，只保留附件、知识库和工具。

## 2026-08-24 普通聊天双模式与 Agent 执行许可（v0.1.41）

- ✅ 普通回答成为默认模式，不再根据关键词或消息长度自动创建持久化 Agent。
- ✅ 聊天输入区新增“普通回答 / Agent 执行”选择；服务端只接受显式 `chatMode=agent` 才进入连续 Agent。
- ✅ 管理员通过 `CHAT_AGENT_EXECUTION_ENABLED` 全局禁用聊天 Agent，服务端能力查询和拒绝码闭环完成。
- ✅ 保留 `CHAT_AUTO_AGENT_ENABLED` 作为旧部署兼容别名，不再执行自动升级。

## 2026-08-24 Agent 连续执行控制回路、预算降级与断点恢复加固（v0.1.40）

- ✅ 流式 Agent 接入步骤、工具、连续错误和 Token 预算记账，使用绝对恢复轮次，流式与 JSON 回退共享执行上限。
- ✅ Token/运行时间/连续错误熔断改为优先交付 `completed_with_errors` 部分结果；最终总结记账不会丢弃已生成答案。
- ✅ 流式、JSON 规划和最终总结统一上下文拟合；未配置模型窗口时使用 Agent 回退窗口，并增加重复工具调用停滞检测。
- ✅ 审批通过保存 `resumeContext` 和检查点进度；默认步骤、运行超时、工具超时与深度/审计模式上限统一。
- ✅ 流式预算计数和状态转换回归测试完成。

### 本版本部署注意

- `CHAT_AGENT_EXECUTION_ENABLED=0` 只禁用聊天里的 Agent 执行模式，不影响普通回答、手工 Agent 或工作流。
- PostgreSQL 集成测试应在配置 `TEST_DATABASE_URL` 或 `DATABASE_URL` 的环境补跑。

## 2026-08-24 安全边界、批量性能与发布治理升级（v0.1.37）

- ✅ Electron Worker 改为主进程一次性审批令牌，绑定完整请求指纹；远程非 HTTPS 页面不能调用本机通用 Worker。
- ✅ npm audit 门禁递归追踪传递依赖并识别对象型 `fixAvailable`，Electron 升级至 43.4.1。
- ✅ 管理员用户 CSV 导入使用有限 Worker Thread 哈希和分批事务写入，失败明细有界。
- ✅ 管理用户、审计、统计、API 调用日志和数据分析产物分页统一限制为 1-100。
- ✅ Docker 改为多阶段、非 root、只读根文件系统运行模式。
- ✅ CI 正式执行 Playwright；`check:governance` / `report:governance` 管理大文件、legacy 全局和 E2E 指标。

## 2026-08-23 持久化连续 Agent 桥接发布（v0.1.33）

- Web 和 Electron 普通聊天统一由 `server/app.js` 以 `autoAgent: true` 接入 Agent Runtime；前端聊天设置和入口保持不变，后台复杂任务不再依赖页面连接存活。
- `server/services/chat-agent-bridge.js` 将会话历史、系统提示、当前消息、视觉附件、长期记忆、RAG 和 MCP 策略写入受控 Agent metadata；终态答案或错误通过 `messages.agent_run_id` 回写原会话。
- 新增终态恢复、并发回写幂等和 `/agents/runs/chat-active` 会话恢复协议；客户端刷新、切换设备、SSE 断线后可重连，且支持停止、批准、拒绝、继续控制。
- 重新生成复用原用户消息并进入同一持久化 Agent 路径；避免重复用户消息，接管失败保留可见错误结果；图片附件完成服务端归属和路径安全校验后再转换为视觉输入。
- 版本化迁移 `202608220009_chat_agent_run_message_link` 已纳入启动迁移；完整 `npm test` 为 `593/593`，语法检查 `525` 文件通过，raw SQL 基线 `816/816` 通过。

### 本版本仍需在部署环境确认的项目

- 生产环境需使用实际模型凭据验证普通聊天首轮接管、长任务后台完成、审批恢复和跨设备重连。
- Electron 发布包需在目标 Windows 机器验证本地服务初始化、远程模式 SSE 重连和升级后数据库迁移；这些不属于代码测试夹具能替代的部署冒烟。

## 2026-08-22 工作流编排易用性闭环

- 工作流节点预设按普通用户的使用频率分层：输入/输出、模型、条件、审批、检索、报表、图表和报告等常用能力直接展示；委派、代码、循环、网络、浏览器、知识关系、历史会话、文档和数据处理能力保留在高级节点入口，避免删除运行时能力或破坏历史工作流。
- 节点工具匹配从模糊模式收敛到精确名称，并补齐报表文件、文档处理和表格数据处理预设，降低工具库变化后出现错误节点或不可用节点的风险。
- 参数配置向导采用“主要字段 + 更多设置”分层，按条件/输出模式动态隐藏无关字段；普通用户看到中文说明、枚举和示例，技术参数仍保留 JSON 高级入口。模板、清空、延时秒数、重试与内部标识的语义同步收口。
- 新建工作流首次添加节点时自动适配内容、居中并放大，后续节点和已有手动布局不自动重排。相关实现集中在 `client/chat/agents-dag-editor.js`、`dag-node-presets.js`、`dag-toolbar-fields.js` 和 `dag-wizard*.js`，专项回归 `12/12`，全量 Node 回归 `573/573`。

## 2026-08-09 Architecture Baseline

- Rich-text review nodes now use the same selectable-model policy as ordinary LLM and delegate nodes: current-user visibility is enforced, embedding models are excluded, duplicate caches are merged, and empty or stale selections remain explicit in the wizard.
- `agent.content_review` input editing preserves upstream template references and parses structured records safely; its field metadata, numeric bounds, runtime model aliases and detailed output contract are aligned across the client wizard, built-in tool definition and run persistence.
- Full report titles now flow consistently through the summary, Markdown artifact and output metadata. Regression evidence covers model selection, structured input, bounds, aliases and report delivery in `tests/agent-content-review-node.test.js` and `tests/security-agent.test.js`.

## 2026-08-08 Architecture Baseline

- Shared workflow, tool-library and knowledge-library permission dialogs now use the same unit-to-user target-tree interaction; unit selection propagates to its users and full-select controls remain horizontal and non-wrapping.
- `client/chat/share-target-tree.js` is the shared client helper for target rendering, safe escaping, unit/user propagation and bulk selection; workflow-specific ownership and recipient boundaries remain enforced by the existing workflow module.
- Workflow metadata updates use a dedicated owner-only endpoint and do not create a new DAG version. Run-mode step limits are explicit: standard 30, deep 60 and audit 50, with client and server validation using the same limits.
- Regression evidence includes `tests/agent-workflow-metadata.test.js`, security-agent CSS/share-tree assertions and the full `npm test` suite.

## 2026-08-07 Architecture Baseline

- Root-level `README.md`, `CHANGELOG.md`, `使用帮助.md`, and `开发规范.md` remain stable project entry points.
- Design documents, reports, packaging notes, and Windows wrappers are organized under `docs/design/`, `docs/reports/`, `docs/standards/`, and `scripts/bat/`.
- Legacy desktop installers are kept outside `client/`; source-tree files over 50 MiB are blocked by `npm run check:large-files`.
- Express assembly, process/background bootstrap, and HTTP lifecycle now live in `server/app.js`, `server/bootstrap.js`, and `server/server.js`; `server/index.js` remains a thin startup entry.
- Knowledge-tag persistence is the first incremental Repository migration. Existing SQLite transaction and parameter-binding behavior is retained.
- `npm run check:architecture` protects the new directory and server lifecycle boundaries.
- Vite, CSS purging, chat virtualization, and database-driver package splitting remain measurement-gated. Current frontend assets are small enough that preserving direct deployment and incremental `Pivot.modules` migration has higher value than a forced bundler rewrite.

## Release Snapshot

> 维护约定：本文件与 CHANGELOG、版本号同级维护。发布时若本轮涉及"有意分阶段推进/暂缓"的决策，必须在此登记，否则决策会随版本推进丢失。

- v0.7.78 (2026-10-31) 数据分析增加多表关联分组汇总基础版；跨表结果接入图表、透视表和分析资产尚未完成。关联规划及静态检查通过，PostgreSQL 集成测试因连接超时未启动，DuckDB 查询测试未返回；实际多表汇总及目标环境仍需验证。

- v0.1.43 (2026-08-24) 全量语义分析支持即时断流；能力卡片全面中文化；运行环境（Harness）弹窗尺寸升级为 1480px × 880px 宽屏大弹窗，各页面自适应弹性拉伸，彻底消除下部过度留白；个人档案、记忆治理、结果反馈重构并全面去除 Emoji。
- v0.1.42 (2026-08-24) 将普通/Agent 模式常驻显示在输入框加号右侧，点击即可切换，并从加号菜单移除重复模式选项。
- v0.1.41 (2026-08-24) 普通聊天改为“普通回答/Agent 执行”显式双模式，管理员可全局禁用 Agent 模式；移除普通聊天自动升级和任务意图判断。
- v0.1.40 (2026-08-24) 加固连续 Agent 的流式预算记账、绝对轮次、上下文拟合、超限部分结果、审批断点恢复和重复调用停滞检测。Agent SSE、聊天桥接、预算契约、语法和 ESLint 通过；PostgreSQL 集成测试需在配置测试库的环境补跑。
- v0.1.33 (2026-08-23) 完成 Web/Electron 普通聊天自动升级为持久化连续 Agent：普通发送与重新生成统一进入 Agent Runtime，保留历史、系统提示、图片视觉输入、长期记忆、RAG 和 MCP 策略；终态答案通过 `agent_run_id` 幂等写回聊天，启动恢复扫描补齐断线或重启期间未落库结果；会话切换/刷新/跨设备恢复仍显示 Agent 状态并支持停止、批准、拒绝、继续；PostgreSQL 注释调整至版本迁移后应用；新增 HTTP/SSE、PostgreSQL 并发幂等、视觉附件、客户端会话恢复和启动顺序回归，`npm test` `593/593`、语法 `525/525`、raw SQL 基线 `816/816` 通过。
- v0.1.15 (2026-08-21) 完成智能体工作台全功能实时状态同步：SSE 与轮询兜底覆盖任务、运行详情、执行步骤、工作流、计划任务、通知、结果和评测，增加 no-store、并发刷新保护和关闭清理；修复 `agent.content_review` 模型文本契约，统一模型对象/别名输入规范化并贯穿自主规划、DAG、嵌套工作流和流式执行；长期记忆模型抽取增加 800 Token 输出上限、超时降级分类、按模型熔断冷却和 `modelFallbackReason`；定向回归 22/22、ESLint 与语法检查通过，PostgreSQL 集成测试需在配置 `DATABASE_URL` 的环境补跑。
- v0.1.14 (2026-08-21) 完成工作流与任务执行面板全量中文化、富文本步骤详情中文化与长文本语义批次加固：全面补齐 `agent.content_review` 产物及指标字典（`stats`、`records`、`artifact`、`reviewComplete`、`sourceRowCount`、`processedRecords`、`incompleteRecords`、`titleIssues`、`contentIssues` 等指标 100% 中文展示）；覆盖 48+ 种工作流与内置工具中文标题描述；DAG 节点执行条件与 24 种状态机状态全面中文化；引入动态子词与复合后缀智能拆分翻译机制；全量语义分析批次根据输出预算动态切分并支持截断自动二分恢复重试。新增前端中文化专项测试，全量 Node 回归 510/510，`npm run check` 与 ESLint 零警告通过。
- v0.1.13 (2026-08-21) 完成 Pivot 全自主 Agent 执行治理：状态机、队列租约、心跳恢复、预算熔断、网络策略、工具 PEP、审批恢复、幂等账本和持久化检查点形成统一运行闭环；浏览器、数据适配器和 Skill 增加隔离、白名单、签名和工作区 jail；桌面端新增显式审批的 JSONL Worker 与 IPC 执行面；Trace 支持依赖编译，审计大结果使用 Blob 引用；周期计划手动运行推进下一次执行时间；执行账本迁移收口为 PostgreSQL-only。全量 Node 回归 505/505，迁移专项 6/6，Agent/PG 契约 18/18，`npm run check` 与 ESLint 通过。
- v0.1.5 (2026-08-20) 规划启动用量设计一体化看板融合架构、完成 CI 自动化 PostgreSQL 容器测试与测试运行器时区与并发竞态加固：规划将分散的「用量统计」、「用量明细」与「审计报表」三合一融合为统一的「用量中心 / 用量设计」看板，打通从宏观用量监控、微观明细穿透下钻到审计报表与一键 CSV 结构化导出的全流程闭环；GitHub Actions CI 配置 PostgreSQL 16 自动化服务容器与健康检查，测试运行器支持 CI 数据库连接自动回退；全局注入 `TZ=Asia/Shanghai` 与 `PG_TIMEZONE=Asia/Shanghai` 时区隔离并消除 8 小时断言偏差；修复 `getAgentQueue()` 单例覆盖导致的并发测试抢占竞态；测试运行器启用 `--test-reporter=spec` 错误详情汇总。全量 Node 测试 476/476、`npm run check` 与 ESLint 100% 通过。
- v0.1.4 (2026-08-19) 完成认证退出与空会话体验优化、可观测性与监控单行布局增强、全链路审计中文化、审计报表导出与 PostgreSQL 自动备份加固：CSRF 豁免 `/auth/logout` 且前端异步等待实现单次退出；空会话恢复静默重置避免错误 Toast；监控面板列宽自适应彻底消除 PostgreSQL 标签截断；慢查询与告警条目增加时间戳并重构为单行流式布局，排除大模型正常推理耗时；全模块（知识库/知识图谱等）补齐审计日志并完成操作与详情全量中文化；新增审计报表 CSV 导出功能（涵盖每日 Token 趋势、用户消耗排行与部门消耗对比）；`pg_dump` 备份实现 Windows 常见路径自动查找与应用 Schema 范围保护。全量 457 个 JS 检查与 ESLint 0 错误 0 警告通过。
- v0.1.3 (2026-08-19) 完成 PostgreSQL 运维备份、E2E 环境隔离、异步生命周期等待、GPU 容错与跨平台启动优化：接入原生 `pg_dump` 自定义格式热备份引擎，支持超时、环境变量凭据隔离与按天数/版本轮转清理；PostgreSQL 参数占位符引入词法状态机；E2E 测试实现独立 Schema、随机端口与服务隔离；修复 Webhook 异步分发等待与 Electron 本地服务 `initPromise` 初始化等待；GPU 显存水位增加递增校验与安全回退；移除 Windows 专有 `chcp` 前缀支持跨平台/Docker 启动。新增 18 项专项回归，全量 Node 测试 476/476、`npm run check` 与 ESLint 100% 通过。
- v0.1.2 (2026-08-19) 完成 PostgreSQL DDL 幂等与普通用户权限（42501）容错、请求日志真实用户身份提取、全栈中英文错误断言对齐与死代码精简。全量 Node 测试 472/472 100% 通过。
- v0.1.1 (2026-08-19) 完成全系统工程全量中文化重构、控制台日志汉化美化、Cookie 与 401 轮询优化及代码质量闭环。453 个 JS 文件检查与 ESLint 0 错误 0 警告。
- v0.1.0 (2026-08-18) 完成核心数据库纯 PostgreSQL 架构全面升级与全链路异步化、79 张表原生中文注释字典与生产级核验保障。
- v0.0.269 (2026-08-18) 完成生产环境 PostgreSQL 双模式迁移全栈就绪、全链路数据访问层异步化改造与元数据字典注释系统。
- v0.0.268 (2026-08-17) 完成聊天输入区能力聚合、文件夹上传与工具白名单精细化过滤：输入区操作栏统一收口至「+」悬浮菜单与二级抽屉式面板；附件支持整文件夹层级上传及输入框拖拽/剪贴板原生粘贴；知识库面板内置健康度检查与范围筛选；工具库支持模型自动选择与手动白名单勾选，前后端打通精确工具授权。Node 回归 467/467、ESLint 与 E2E 冒烟测试通过。
- v0.0.259 (2026-08-09) 完善富文本校对节点的模型选择和输入输出契约：向导统一展示当前账号可用模型，明确处理无模型和失效模型状态；`records` 支持上游结构化结果、JSON 和模板变量，字段说明与数值边界完整；运行时兼容 `model`/`modelId`/`model_id`，报告标题贯通摘要与产物，输出 Schema 覆盖统计、逐条问题、产物和警告。全量 Node 452/452、`npm run check` 与 `npm run lint` 通过。
- v0.0.258 (2026-08-08) 完成自动化工作流编辑、执行轮次和共享权限界面收口：资产中心可独立编辑工作流名称与简介，标准/深度/审查模式自动轮次统一为 30/60/50 并由前后端共同限制；工作流、工具库和知识库分享统一使用单位展开个人的目标树，单位联动个人、全选/全不选横向排列且保存时去除重复个人授权。新增共享目标树公共脚本、元数据测试和 CSS 优先级回归断言；全量 Node 447/447、安全智能体 52/52、Chat asset check 与 ESLint 通过。
- v0.0.257 (2026-08-07) 完成共享资源的个人授权和工作流接收者依赖闭环：工作流、知识库专题库与数据库 MCP 连接支持单位/个人白名单，统一列表、详情、检索、缓存和工具目录的可见性过滤；接收者可为共享工作流选择本账号可用的模型、工具和受控凭据，绑定固定到发布版本，重新发布后自动标记 stale 并阻断运行。直接 HTTP 敏感值在共享响应中脱敏，且禁止共享/发布；知识库写操作、MCP 服务器编辑和非只读工具调用在路由层拒绝。新增迁移、依赖配置面板、分享个人选择与隔离 HTTP/Playwright 回归；Node 446/446、HTTP 2/2、E2E 3/3 通过。
- v0.0.256 (2026-08-07) 完成自主任务执行治理和工作流编辑体验升级：保留最大执行轮次作为高级安全边界，但取消固定 10 轮默认值，改为标准模式自动 20 轮、深度/审查模式自动 50 轮，模板与计划任务用 `0` 持久化“自动”语义；流式工具调用与 JSON 回退共享总轮次，达到上限后保留已有结果、生成总结并明确标记可能不完整。修复快捷目标和保存模板无响应，补齐工作流直接重命名及节点名称失焦问题；Token 上限与上下文来源完成响应式并排布局。全量 Node 回归 438/438、项目检查、ESLint 和 E2E 2/2 通过。
- v0.0.255 (2026-08-06) 完成计划任务、工作流配置和新闻内容校对闭环：计划只能运行已发布工作流，按间隔调度支持 5 至 1440 分钟；节点应用操作提供即时反馈，保存后重新打开仍恢复手动配置；自由任务转工作流会生成数据库查询、富文本逐条校对和输出节点，清理 HTML 后按记录/分块校对并保留原文证据；结构化结果保留行边界，查询截断、分块失败和未处理记录会显式标记，完整报告沉淀为可下载产物。全量 Node 回归 437/437，项目检查和相关 ESLint 检查通过。
- v0.0.249 (2026-08-06) 完成知识库与工具库的单位共享权限升级：知识库专题库支持共享范围和单位白名单，文档列表、标签、摘要、详情、FTS/LIKE、检索缓存与 Graph-RAG 查询统一做可见性隔离；工具库数据库 MCP 连接支持单位共享，接收者仅可使用治理后的只读数据库工具，刷新、诊断和写管理操作均被阻断；前端补齐分享弹窗、只读状态、写操作过滤与可写专题库选择；新增旧库迁移字段和索引，MCP 33/33、RAG 75/75、Agent 48/48 专项回归通过。
- v0.0.248 (2026-08-06) 完成工作流共享权限前后端闭环：资产中心提供所有者共享弹窗和范围标识，管理员可选择全部有效单位、普通用户受限于自身单位；新增共享选项与共享设置更新 API，服务端保留所有者写权限并记录审计；共享工作流发布前不对接收者展示，接收者只读取发布版 DAG 并以只读画布运行，不能编辑、发布、回滚、删除、管理版本或创建计划。补充共享发布边界、只读交互和安全静态断言回归。
- v0.0.247 (2026-08-05) 完成阶段一至五的自动化闭环与数据访问底座：工作流单位可见性、发布版本降级、Webhook/文件/数据库触发器、Cron 解析、加密凭据、审批/延迟节点、IM 一次性签名回调和 `awaiting_approval` 队列挂起机制全部落地；新增 SQL 语句缓存、数据库方言辅助、raw SQL 基线以及 runs/workflows/sessions/knowledge 领域仓储。阶段五明确保持 SQLite 事务边界，不做 ORM 引入或一次性全量 SQL 迁移；全量 Node 回归 419/419，项目检查、ESLint、数据库启动迁移和 raw SQL 门禁通过。
- v0.0.246 (2026-08-04) 完成工作流输出模式与结构化交付体验升级：节点统一提供格式化文本、纯文本和结构化数据；JSON 输出绑定 JSON Schema，优先调用原生 Structured Outputs，失败自动降级并修复一次；新增可视化 Schema 编辑器、输出预览、示例校验和基于 Schema 的下游字段选择器；工作流输出增加表格与文件产物展示，底层继续使用 JSON 数据和文件引用；暂不引入 YAML/XML。全量 Node 回归 393/393、语法、ESLint、文本完整性、安全 HTML、window 全局和开发规范检查通过。
- v0.0.245 (2026-08-04) 完成自动化运行结果产品化与全界面中文化：自由任务和工作流运行详情改为结果优先，执行轨迹与技术字段按需折叠；工具输出支持多层 JSON、MCP `content` 包装和截断行数据的可读提取，数据库结果优先显示中文表格；自动化任务、工作流、计划任务、节点参数、质量评估和运行元数据统一中文化，桌面与移动端布局同步收口。内部协议保持兼容，智能体专项测试 47/47、JavaScript 语法检查 400/400、文本与安全 HTML 检查、改动文件 ESLint 和 E2E 2/2 通过。
- v0.0.244 (2026-08-04) 完成只读查询筛选与日期时间条件增强：筛选条件支持整组 AND/OR 关系并保存配置；读取字段后按 `date`、`datetime`、`timestamp`、`time` 类型切换专用输入控件，范围和日期列表条件分别提供起止选择器与逗号分隔输入；生成 SQL 时统一日期时间格式且不自动转换时区。新增查询构建器回归测试，项目检查、ESLint、Node 全量回归 386/386 和 E2E 2/2 通过。
- v0.0.243 (2026-08-04) 完成工作流数据库读取与桌面客户端布局收口：只读查询节点的表/字段按钮使用独立点击绑定并按所选数据库连接解析 MCP 工具，按钮附近持续展示触发、读取、成功和分类失败状态，明确服务端发起请求及 `localhost` 语义；预设节点列表增加受限高度和内部滚动；桌面端任务模板与“能力与结果”弹窗避让 30px 原生标题栏，内容高度按剩余视口计算，分割线移到内容区顶部且菜单文字层级调整。项目检查、E2E 冒烟和 1320×860 布局断言通过。
- v0.0.240 (2026-08-03) 完成聊天附件预览与自动化通知体验优化：图片附件改为稳定的缩略图卡片，明确展示读取中、待上传和预览不可用状态，避免浏览器破损图标及文件名误导；对象 URL 在 DOM 插入后再绑定，预览失败时仍保留附件并提示发送时上传；任务模板通知中心将工作流运行、智能体运行和审批相关历史英文状态统一转换为中文。新增专项回归测试，聊天渲染、智能体通知、资源检查和 ESLint 验证通过。
- v0.0.239 (2026-08-03) 完成会话输入区精简：移除清空输入框按钮，将模型选择器移动到输入框右侧、发送箭头左侧并收口为纯模型名称显示，保留列表中的能力说明和键盘操作；重构《使用帮助》为不含版本记录、管理员配置和实现细节的普通用户操作手册，版本同步脚本不再改写帮助文档，并新增文档职责门禁。桌面与 `390×844` 移动端实际页面验证、`npm run check`、`npm run lint` 和 `git diff --check` 通过。
- v0.0.238 (2026-08-01) 完成产品信息架构升级：左侧导航收口为单层搜索、应用、任务、自动化、知识库、工具库、最近会话和设置；全局搜索打通会话/任务/工作流，统一任务中心汇总三类运行记录，自动化首页改为工作流与计划资产中心，用户侧统一“工具库”和“自主任务”命名并移除“工具箱”输入兼容；完成移动端侧栏、任务筛选和搜索弹窗适配，`npm run check`、`npm run lint`、Node 回归 376/376、智能体安全回归 40/40 及桌面/移动端视觉检查通过。
- v0.0.237 (2026-07-31) 完成隔离局域网纯 HTTP 部署加固：统一 IPv4-mapped IPv6 出站判定、Electron 同源导航和 IPC 来源校验、refresh token 摘要与一次性轮换、健康/指标接口分层、主动内容治理、临时目录测试隔离及 Windows 打包瘦身；Electron 升级到 39.8.10，生产依赖审计 0 项，Node 回归 376/376、E2E 2/2 与 unpacked 打包通过。
- v0.0.236 (2026-07-31) 完成智能体工作台和工作流编排收口：去除重复入口、统一顶部命令区和已保存工作流选择器，移除用户侧提示词库，明确 `agent.delegate` / `agent.handoff` 语义，质量评测弹窗统一全局表单布局，新增只读 SQL 可视化查询构建器并保留高级 SQL；查询继续复用后端只读治理，SQL Server `TOP` 限流兼容问题已修复。
- v0.0.233 (2026-07-30) 正式汇总发布智能体产品化升级：结构化可读结果、稳定 DAG 布局、显式主大模型节点、Agent Trace、节点数据契约、发布治理、持久化检查点、质量评测中心、确定性回归基线、`agent.delegate`、结构化 `agent.handoff` 和 Supervisor 模板完整贯通；完成 1440px/390px 视觉验收与全仓 691 项回归。模型裁判、自动 CI 发布门禁、原生工具调用能力探测和角色级独立预算仍作为二期治理项。
- v0.0.232 (2026-07-30) 完成智能体质量评测与多智能体协作第一阶段：评测集、真实任务批量回归、确定性规则评分、历史基线对比、任务追踪回链、`agent.delegate`、结构化 `agent.handoff` 和 Supervisor 工作流模板落地；模型裁判、自动发布门禁与原生工具调用能力探测继续作为后续治理项。
- v0.0.231 (2026-07-30) 完成智能体可追踪、节点契约和检查点恢复：Agent Trace/Span 独立存储、敏感字段脱敏、运行详情时间瀑布、DAG 输入输出契约、运行时严格校验、预检覆盖率、发布门禁及持久化恢复状态落地；评测中心和多智能体交接仍按后续里程碑推进。
- v0.0.230 (2026-07-30) 完成工作流 DAG 布局持久化、主大模型节点显式化，以及自由任务/工作流结果的结构化可读展示。
- v0.0.229 (2026-07-26) 完成生产依赖高危清零、审计门禁、CI 全量校验与内置报表 CSV 中文乱码修复。
- v0.0.191–v0.0.228 (2026-07-05 ~ 2026-07-25) 按主题归并（逐版本明细见 CHANGELOG）：
  - **公文写作与文档处理**：公文写作分步化与审校体验重构；文档处理底座落地，文字识别/PDF 工具接入应用中心；OCR 彻底外置为独立服务并固化 HTTP 对接协议。
  - **工具库数据接入**：数据接入边界清晰化、SQLite 数据集导入、数据来源工作台、数据管理入口统一与卡片可读性修复。
  - **本机资源反向执行**：remote 模式下桌面端本机 SQLite/报表目录反向执行通道，授权中心、执行器诊断与打包态路径修复（v0.0.207–v0.0.216 连续收口）。
  - **桌面客户端**：自动更新接入 downloads 发布目录、离线局域网 HTTP 更新放行、顶部菜单与关于窗口重组、登录态过期自动回到登录页。
  - **API 兼容层**：推理模型代码补全修复，`/v1/completions` 参数、批量 prompt、多 choice、流式错误与诊断完整收口；Qwen3 增加 llama.cpp thinking 硬开关。
  - **工程规范**：开发规范门禁、中文提示/日志规范、设计规范重构（DESIGN.md 与专项方案拆分）。
- v0.0.190 (2026-07-04) 收口系统监控 AI 并发口径：区分全局保存配置上限与 GPU 临时保护下的当前有效上限，保存全局参数后清理监控摘要缓存，并补充并发/GPU/运行时设置回归测试。
- v0.0.189 (2026-07-04) 收口智能体“能力与结果”弹窗滚动问题：可用工具与结果沉淀改为独立受限面板，旧的 `overflow: visible` 兼容规则不再作用于弹窗，并通过 Playwright 布局指标与 `npm run check` 验证。
- v0.0.188 (2026-07-03) completes the actionable follow-up pass: `chat.ui` / `chat.attachments` module migration, stored RAG debug history and observability warnings, runnable Playwright E2E smoke tests, desktop update feed policy validation, and enterprise/multi-node schema plus provider placeholders.
- v0.0.187 (2026-07-03) completes the second-stage architecture pass: chat orchestration services, agent run state machine, RAG retrieval score and queue diagnostics, frozen `window.*` baseline guard, permission capability matrix, and deployment profile contract.
- v0.0.186 (2026-07-03) shipped the completed guardrails from the full-project optimization pass: guarded uploads, safe outbound HTTP, runtime settings cache invalidation, agent lock renewal, chat observability, Electron origin hardening, `Pivot.modules` migration helpers, safe HTML rendering, and CI checks for raw `innerHTML` usage.
- Remaining frontend state work should continue feature by feature: expose new APIs through `Pivot.exposeModule()`, move callers to `Pivot.modules.*`, then remove legacy `window.*` aliases once references are gone.

## Completed Guardrails

- Uploads use a shared guarded Multer wrapper with multipart limits, file-count limits, aborted-request cleanup, and magic-byte validation for both chat attachments and RAG documents.
- Server-side JSON HTTP calls are routed through `safe-http-client` or `model-forwarder`, which enforce SSRF checks, restricted agents, timeouts, `proxy: false`, and JSON-only payloads.
- Runtime settings use a short-lived in-memory snapshot and invalidate after admin saves.
- Agent queue workers renew running locks, validate run status transitions, record retry reasons, and expose active-run and oldest-queue-age metrics.
- Agent Trace stores user-scoped run spans for routing, model, tool, DAG and control operations; sensitive keys are redacted before persistence and run details render a responsive waterfall view.
- DAG nodes support persisted input/output contracts, runtime value validation, contract status in node history, preflight coverage metrics and publish-time blocking for invalid contracts or inaccessible tools.
- Agent runs persist bounded checkpoints after planning, tool, DAG and control steps; free-task resume restores successful observations and recent failures, while DAG resume reuses completed nodes.
- Agent evaluation suites execute real user-scoped runs, grade deterministic content/structure/performance rules, preserve historical cases, compare completed batches and link every result back to its trace.
- Multi-agent workflows can delegate isolated role-specific sub-tasks and emit structured Handoff payloads; the built-in Supervisor template creates parallel research/review branches with an explicit primary adjudication model.
- Chat generation is split into preflight, context assembly, model stream, and persistence services while emitting observability traces for slow or failed requests.
- RAG debug query responses expose chunk ids, dense/fused/FTS/MMR score components, selected chunks, hybrid weights, applied scope, and index queue state; debug queries are now stored in `rag_debug_queries` and surfaced in the debug modal history.
- 智能体“能力与结果”弹窗内容已使用受限面板，长工具列表和结果沉淀列表会在弹窗内滚动，不再向外撑开视口。
- Frontend code can migrate from loose `window.*` globals into `Pivot.registerModule()` / `Pivot.getModule()` incrementally; `chat.ui` and `chat.attachments` now publish module APIs with legacy global aliases during migration.
- Chat frontend rendering routes raw HTML updates through `PivotSafeHtml.setHtml()`, `npm run check:safe-html` blocks raw `innerHTML`, and `npm run check:window-globals` blocks new legacy `window.*` exposure.
- Active-content controls force HTML attachments to download with `nosniff`, route dynamic insertion through `PivotSafeHtml`, remove the print path's `document.write`, and scan `innerHTML`, `insertAdjacentHTML`, `createContextualFragment`, `document.write`, and `srcdoc` in CI.
- Refresh tokens are stored as SHA-256 digests and rotated transactionally; legacy plaintext rows migrate in place without invalidating active sessions, while registration has an independent per-IP rate limit.
- Public health checks expose no filesystem paths, detailed diagnostics require authentication and use a short cache, and Prometheus metrics are closed unless a bearer token or explicit isolated-LAN override is configured.
- Permission capability payloads now expose policy object types, data classification levels, and organization/team placeholders.
- Deployment profile payloads describe SQLite WAL single-node defaults, provider contract status, and the Postgres/object-storage/distributed-queue/distributed-lock prerequisites for multi-node mode.
- CI 使用 `npm run audit:policy` 拦截新增 high/critical 依赖告警；豁免必须登记理由与复查日期，到期自动失效，上游已有修复版本时一律不接受豁免（`tests/audit-policy.test.js` 覆盖该机制）。生产依赖当前无豁免项。
- CI 与本地 `npm test` 口径一致：`npm run check`、`npm run lint`、`npm run test:all`；CI 另外真实执行 Playwright。实时测试与大文件指标通过 `npm run report:governance` 查询，避免文档固化数字失真。
- E2E smoke coverage has a runnable Playwright path through `npm run test:e2e`；`npm run check:e2e-smoke` 保持脚手架检查。支持 `PIVOT_E2E_ISOLATED=true` 启用独立 PostgreSQL Schema、临时目录与随机端口隔离运行。
- 内置工具库（Built-in MCP）的分发层、格式转换、数据处理与报表目录授权边界已有回归覆盖（`tests/security-builtin-mcp.test.js`），含路径穿越、非白名单扩展名与 CSV 编码断言。
- 数据库持久化全面支持 PostgreSQL 生产级连接池、79 表元数据字典、参数占位符安全词法转换与原生 `pg_dump`（自定义格式、超时控制、环境变量凭据脱敏、版本/保留天数轮转）热备份体系。
- 系统 GPU 显存监控具备严格的水位递增校验与安全默认值回退（`normalizeGpuThresholds`），确保动态 AI 并发削峰填谷稳定运行。

## Next Architecture Milestones

> 状态标注：✅ 已完成 / 🔄 进行中 / ⏸ 有意暂缓 / ⬜ 未开始

1. Chat orchestration tests — ✅ 已完成
   - ✅ 路由级测试已覆盖额度拒绝、会话越权、模型缺失、RAG 命中与未命中、长期记忆命中、上下文自动裁剪、当前输入超限预检与流式中断持久化（`tests/security-chat/route-orchestration.js`，配套装置 `chat-route-harness.js`）。
   - ✅ 路由保持为薄 SSE 传输层，业务留在 `chat-preflight` / `chat-context-assembler` / `chat-persistence` 等服务中。

2. RAG quality and operations — ✅ 运维项已完成
   - ✅ 存储化 debug 历史已落地（`rag_debug_queries` 与调试弹窗历史）。
   - ✅ Embedding 延迟趋势、失败率与分钟聚合持久化已落地；监控页展示趋势而审计仅保留关键快照。
   - ⏸ 按集合的检索预设（法律、法规、公文、数据分析）属于功能扩展，不纳入本轮工程/运维收口。
   - ✅ 检索诊断已进入管理员可观测视图（24 小时查询数与平均耗时）。

3. Enterprise persistence path — ✅ 已完成
   - ✅ 生产环境全面升级至纯 PostgreSQL（PostgreSQL 14+/16+/17+），全链路 Repository 异步 Promise API 改造完成。
   - ✅ 79 张核心业务表原生中文元数据注释字典（`server/db/schema/comments.js`）及 `pgvector` / `pg_trgm` 扩展安装支持。
   - ✅ 原生 `pg_dump` 自定义格式热备份、超时控制、进程环境变量脱敏注入及按保留期与版本轮转清理完成。
   - ⬜ 跨多节点集群部署时，引入对象存储适配器与分布式任务队列/锁提供者。

4. Permission expansion — ⬜ 未开始
   - ⬜ 为模型、知识库集合、工具库服务与智能体工作流增加组织/团队归属表。
   - ⬜ 为模型使用、工具审批、数据分级、留存与审计导出实现策略对象。
   - ⬜ 超级管理员的破窗访问保持可审计，且对租户自有密钥默认关闭。

5. Frontend hardening — 🔄 进行中（受控存量持续下降）
   - ⚠️ `window.*` 存量由基线门禁冻结，只减不增；本轮已由 297 降至 275，当前预算和大文件清单由 `npm run report:governance` 实时输出。遗留项仅保留为历史静态脚本兼容层，迁移须按工作区完成调用方替换后再移除别名。
   - ⬜ 按工作区逐个迁入 `Pivot.registerModule()`，调用方改用 `Pivot.modules.*` 后再移除旧别名。
   - ✅ Playwright 已纳入 CI，覆盖登录、聊天流式、上传、设置、知识库与核心 Agent 工作台，以及工作流版本依赖。
   - 说明：前端无构建链、4.3MB 静态资源 27 个 `<script>` 顺序加载，在内网部署且启用 compression 的前提下优先级低，不建议为此引入打包工具而牺牲「改完即生效」的运维简单性。

6. Desktop distribution — 🔄 进行中
   - ✅ Electron 沙箱默认开启。
   - ✅ Electron 38 → 39 主版本升级已完成，并通过 Windows unpacked 打包、ASAR 内容和原生模块打包链路验证（v0.0.237）。未来主版本仍按一次一版、完整回归的节奏推进。
   - ✅ 导航、重定向和特权 IPC 已绑定配置目标同源，适配私有 IP、IPv6 字面量与局域网主机名，不依赖域名或证书（v0.0.237）。
   - ✅ 无证书环境默认关闭自动更新；若在可信隔离局域网启用 HTTP 更新，需显式开关和精确来源白名单（v0.0.203/204/237）。
   - ✅ 打包排除历史安装器，正式发布生成 SHA-256 清单，支持受控离线分发（v0.0.237）。
   - ✅ 为受信任的文档/更新域提供 `allowedExternalOrigins` 配置与严格 Origin 规范化校验；默认仍为关闭，部署方须显式填写可信来源。

7. Agent quality platform — 🔄 进行中
   - ✅ 运行追踪第一阶段已完成：Trace/Span、敏感字段脱敏、标准/流式/DAG 三路径采集和运行详情时间瀑布。
   - ✅ DAG 契约第一阶段已完成：输入/输出契约、运行时校验、预检覆盖率和发布阻断。
   - ✅ 评测中心第一阶段已完成：任务集、期望输出、确定性规则评分、真实任务批量运行、历史基线对比和 Trace 回链。
   - ⬜ 增加模型裁判、人工标注校准和可选的发布/CI 回归门禁，避免仅靠字符串与结构规则判断语义质量。
   - ✅ 持久化检查点第一阶段已完成：规划、工具、DAG 和控制步骤保存有上限的恢复状态，自由任务恢复观察，DAG 复用完成节点并从失败点继续。
   - ✅ 支持工具调用的模型已接入原生 `tool_calls` 自适应能力探测，并记录 JSON 规划器回退原因。
   - ✅ 多智能体 Supervisor/Handoff 第一阶段已完成：角色化委派、隔离上下文、结构化交接、并行研究/审阅模板、主裁决节点和 Trace 类型均已落地。
   - ⬜ 为多智能体节点补充独立预算分摊、角色级工具白名单和跨分支冲突检测；当前仍继承工作流总体权限、审批和预算边界。

## 已知技术债与判断

- **桌面构建链审计**：生产依赖、Electron 运行时与完整依赖树均由 `npm run audit:policy` 检查；门禁会递归追踪字符串 `via` 传递依赖，并正确识别对象型 `fixAvailable`，避免父包假阴性。漏洞数量以实时审计结果为准。
- **大文件治理**：`npm run check:governance` 已建立全部存量大文件的逐文件行数上限；存量只允许缩小，任何新增大文件或行数反弹都会让 CI 失败。修改这些文件时继续按功能边界拆分。
- **依赖跨主版本落后**：除 Electron 外，`express` 4→5、`better-sqlite3` 11→13、`mongodb` 6→7、`uuid` 11→14、`bcryptjs` 2→3 均为跨主版本升级，需按「一次一个、带回归」的节奏推进，不做批量升级。
- **同步文件 IO**：已完成路由可达的文档、知识库、法规、数据分析、Agent 数据适配器及系统健康路径治理，并由 `npm run check:sync_io_hotpaths` 阻断回归。启动装配、隔离子进程和低频运维脚本的同步 API 不属于 HTTP 热路径。
- **内置工具库覆盖**：`builtin-mcp-visualization`、`builtin-mcp-documents`、`builtin-mcp-im` 的执行分支均已覆盖；IM 用本地受控 HTTP 夹具验证，未向真实内网端点发送消息。

## v0.0.241 自动化治理收口（2026-08-03）

本版本完成自动化计划的产品级可靠性收口：账号撤权会暂停计划并取消未完成运行；调度器使用租约与计划时段幂等键，保证崩溃恢复时不丢计划、不重复建任务；计划输入、模板和工作流关联由服务端严格校验；失败采用指数退避并记录错误；计划数量、账号级并发和自动化写操作均有边界；任务中心按计划 ID 查询历史运行。新增回归覆盖周日计算、非法计划输入、手动运行幂等和撤权后的调度隔离。

## v0.0.246 工作流输出模式与结构化交付体验升级（2026-08-04）

本版本将工作流输出从“能返回结果”提升为“可理解、可约束、可组合、可交付”：大模型和工作流输出节点统一展示“格式化文本、纯文本、结构化数据”三种模式；结构化模式可以绑定 JSON Schema，优先使用模型原生 Structured Outputs，端点不支持时降级为普通 JSON 请求，失败结果自动修复一次并返回契约校验原因。节点契约弹窗增加可视化字段编辑、嵌套对象、数组项、必填字段、JSON 高级编辑、输出预览和示例校验。下游输入向导根据 Schema 生成字段建议，并由运行时解析 `{{nodes.extract.output.customer.name}}` 等嵌套路径。工作流输出补充表格与文件产物展示：表格基于 JSON 行列渲染，文件只保存安全文件引用；内部不引入 YAML/XML。全量 Node 回归 `393/393`、语法、ESLint、文本完整性、安全 HTML、window 全局和开发规范检查通过。

## v0.0.245 自动化运行结果产品化与全界面中文化（2026-08-04）

本版本从普通用户理解任务结果的顺序重新设计自动化运行详情：状态、结果、耗时和必要操作成为首要信息，执行节点、治理规则、成本估算、模型参数、节点输入输出和原始载荷退到可展开的技术层。工具结果渲染链路会逐层解析普通对象、数组、多层或双重序列化 JSON、MCP `content` 包装及被截断的行数据，优先生成中文表格、指标和摘要，原始内容仅用于追溯。自动化中心、自由任务、工作流、计划任务、查询向导、质量评估和运行追踪的可见标签、状态、枚举与服务端提示统一中文化；工具和内部协议仍使用原始标识存储，保证历史数据和外部调用兼容。响应式布局补齐窄屏标题分行、稳定表格列宽和长内容换行，并以专项回归、语法、文本、安全 HTML、ESLint 和 Playwright 冒烟测试守住展示边界。

## v0.0.244 只读查询筛选与日期时间条件增强（2026-08-04）

本版本完善数据只读查询节点的条件编辑能力：筛选条件可以在整组 AND 与 OR 之间切换，默认保持原有 AND 行为并兼容历史字段名。读取表字段后，日期、日期时间、时间类型会自动启用对应的原生选择控件，`between` 使用起止值，`IN` 使用逗号分隔列表；日期时间生成 SQL 前统一为标准空格分隔格式，不隐式转换时区。查询构建器回归测试覆盖关系持久化、类型识别、控件值归一化和跨数据库 SQL 结果。

## v0.0.243 工作流数据库读取与客户端布局收口（2026-08-04）

本版本补齐只读数据库查询节点从连接选择到表/字段加载的完整反馈链路：按钮使用独立事件绑定，数据库工具解析为所选连接的完整工具名，请求中不再携带仅供前端选择使用的连接标识；服务端错误码、提示和诊断信息继续传递到节点配置界面，并按安全策略、拒绝连接、超时、认证失败、工具缺失和输入缺失分类显示。查询节点同时说明请求由 Pivot 服务端发起，避免把浏览器电脑的 `localhost` 误认为服务端可访问地址。工作流预设节点列表增加内部垂直滚动，长分类保持在视口内。桌面客户端的模态区域从 30px 原生标题栏下方开始，任务模板和“能力与结果”弹窗按剩余动态视口计算高度；分割线由标题栏底边移到内容区顶部，菜单行高度保持不变，菜单文字与业务标题形成清晰层级。

## v0.0.242 旧库迁移兼容性热修复（2026-08-04）

v0.0.241 的自动化索引曾在基础 schema 阶段创建，而历史数据库要到后续 legacy migration 才具备 `dedupe_key`、`dispatch_retry_at` 和 `claim_expires_at` 字段，导致升级启动在迁移前中断。v0.0.242 将依赖新增列的索引保留在字段补全后的幂等迁移阶段，基础 schema 只负责新表字段定义和不依赖迁移列的通用索引。新增历史自动化表启动快照覆盖该顺序，并用真实数据库完成一致性备份、迁移、二次启动及完整性检查；新建任务弹窗的桌面最大高度同步提升至 860px，减少常见视口中的正文滚动并保留窄屏保护；《使用帮助》移除已下线的“任务运行”章节，并按“搜索、应用、知识库、工具库、自动化”的首页导航顺序重排，同时补充产品定位、核心能力、工作方式选择和当前设置/知识库操作说明。GitHub Actions 基础 action 已切换到 Node.js 24 运行时，依赖审计锁定版本与 Windows 执行路径同步修复，避免新增漏洞或本地假通过绕过门禁。全量发布门禁与 Node 回归 `384/384` 通过。
