# Pivot (智枢) —— AI 智能中枢管理系统

Node.js 支持范围为 `>=20.19.0 <21 || >=22.23.4 <23 || >=24.0.0 <25`，与锁定依赖和 CI 最低版本一致；标准容器仍使用 Node 22.23.4。升级前应按目标版本执行完整验收。

![版本](https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.7.211-%2310b981)
![授权](https://img.shields.io/badge/%E6%8E%88%E6%9D%83-%E5%85%A8%E6%A0%88%E7%89%88-blue)

**Pivot (智枢)** 是面向组织内部的全场景智能协同与业务自动化中枢平台，适用于私有化、离线化和企业内网场景。系统以统一的智能工作入口连接对话、专业应用、知识库、工具库和自动化流程，覆盖从信息理解、内容生产、数据分析到任务执行、流程编排和结果沉淀的完整工作链路，并提供多模型接入、审计日志、系统监控和企业级权限治理能力。

> 普通用户可从个人工作台左下角打开“帮助”，也可直接访问 `/manual`。[使用帮助](使用帮助.md)

开发与打包使用 **Python 3.12** 作为项目 Python 基线（见 `.python-version`）；主服务仍由 Node.js 运行。标准主镜像的 Agent Python、内置语音、Vosk 兼容环境及可选独立语音 API 容器均固定为 3.12 系列，Windows 可使用已有 Python 3.12。语音离线依赖须在匹配目标架构的 Linux 3.12 环境准备，详见 [中文语音服务离线部署与验收](docs/deployment/中文语音服务离线部署与验收.md)。

标准主容器默认使用 `PIVOT_VOICE_PROVIDER=local`，提供内置 Vosk 离线语音识别。需要 FunASR 中文双遍识别时，可部署独立语音服务并配置 `gateway`；源码或桌面环境另可配置 `embedded`。语音服务的地址与密钥由管理员配置。

统一语音服务可在 **设置 → 应用服务 → 语音识别服务** 中可视化配置，支持模式切换、连接测试、热词和参数设置。配置加密保存并立即应用，优先于 `.env` 的初始默认值；密钥不回显，只有系统最高管理员可编辑。

Windows 源码开发启用内置语音前，运行 `python scripts/setup_speech_runtime.py` 准备 `.venv-speech` 专用 CPU 环境，服务会自动选用；已下载模型仍放在 `data/speech-models/`。可用 `python scripts/setup_speech_runtime.py --check` 检查依赖。

### 当前界面结构

Windows 浏览器用户的独立本机助手已提供开发验证版本：浏览器在工具库本机授权中心生成配对码，助手配对账号、授权应用后执行前台控件操作；换号、撤权和退出均有独立处理。安装、签名构建、数据库迁移和验证边界见[Windows独立助手部署说明](docs/deployment/Windows独立本机助手.md)及[开发验证记录](docs/reports/windows-local-helper-20261116.md)。当前构建环境产出未签名开发验证包，正式签名和生产业务应用验收需由发布环境完成。

个人工作台顶部可全局搜索会话、任务和工作流。左侧可进入对话、应用、自动化、知识库、工具库和项目。打开“自动化”后可在“任务”“工作流”“智能体管理”之间切换，已发布工作流的计划在该行“更多操作 → 计划任务”中设置。底部“设置”按账号权限打开系统设置或个人设置。

## 核心特性

### PPT 制作：结构化演示文稿工作台

- **会话文档生成**：上传材料后可直接要求生成整份可编辑 PPTX，任务会规划逐页内容、建立工作台源稿、逐页检查并交付结果文件；支持导出已有文稿的单页 SVG/PNG，生成指导已内置。
- **AI 与模板化创作**：从主题、受众、页数、材料和风格直接生成可编辑初稿，出稿后可改写当前页或生成新版。提供咨询式简报、政企正式、培训讲解等设计主题，支持导入受控模板包。
- **PPT Master 初稿与制作记录**：默认及快速完整制作在批量制稿前校验首张 SVG，写入各页前核对清单内容。完成交付的初稿可在「我的演示文稿」预览、下载和编辑。制作记录保留材料、提纲、写入回执及逐轮诊断，可从有效检查点继续或修复所选页面。
- **PPT Master 模板制作**：更换模板保留已选素材。制稿时按模型窗口载入所需指引，按页核对标题中的业务数字和来源。修改整份初稿可沿用已批准的清单及补充答复。交付可核对模板安装、对应页和可见文字，风格规则支持人工复核。
- **设计与视觉检查**：内置中文演示设计指导，采用受控字体测量改善文字适配；可使用支持图像输入的模型复核当前页，任务可调用单页重排工具。未配置视觉模型时明确保留未复核状态。
- **整稿设计验收**：支持整稿后台视觉复核、确认后应用排版优化和交付前 PPTX 回读。在整稿检查结果中查看各维度状态、筛选问题并定位对应页。
- **在线页面编辑**：支持页面缩略图管理、文本、图片、形状、表格、图表、拖拽定位、缩放、撤销/重做、页面批准、AI 改写影响预览、原生版式候选、自动保存、版本恢复和导出前检查。
- **材料与数据协同**：可提取 Word、PDF、表格、Markdown 等材料用于 AI 生成，保留来源定位、内容指纹和受控证据摘录；也可从数据分析数据集创建带来源绑定、结论注释和数据备份页的图表。
- **可追溯交付**：确认大纲、PPTX、PDF、PNG 均进入版本与受控交付链。PPTX、PDF、PNG 由服务端从同一版本化 IR 渲染，支持内容摘要、一次性下载令牌和审计。

### 数据建模、数据分析与非破坏性数据清洗工作台

- **独立可视化数据建模与算子流工作台**：在应用中心提供与数据分析并列的独立「数据建模」应用（100% 全宽沉浸式画布，支持一键互跳），采用无分步单屏画布、紧凑单圆点节点与右侧按需滑出配置抽屉；内置数据输入、多表关联、数据筛选、函数计算、分组聚合、字段清洗、上下合并、只读自定义 SQL 八类可拖拽 DuckDB 算子及 24 个分类内置函数，支持底部节点到节点实时流转数据预览与一键保存输出为受治理数据集。
- **节点运行与完整来源**：预览和物化复用持久队列、隔离执行器、当前权限复核、取消和幂等；输出固定来源版本、算子配置、业务水位与覆盖声明。预览绑定编辑修订，历史输出不随数据集后续更新改写，可基于输出新建正式模型。
- **完整模型目录**：服务端搜索、归属/生命周期/数据状态筛选及统一分页覆盖全部可见模型；分析来源选择与问数目录同步支持分页，避免只加载前二百条。
- **跨数据集关联汇总**：在字段治理中配置数据模型和关联关系，按跨表字段分组，进行计数及数值汇总；结果以表格展示，关联可能导致记录重复，需核对统计口径。
- **数据总览与数据集编辑管理**：数据总览表格支持行内编辑数据集名称与来源备注，具备完整性范围与截断标识，支持数据预览、Excel 导出与安全删除。
- **多 Tab 分步清洗工作台**：重构为 4 个职责分明的高密度紧凑 Tab（`规则编排`、`质量体检`、`影响预览`、`记录谱系`），支持缺失填充、去重、修剪、格式化和离群过滤规则，配备常用规则快捷模板。
- **谱系数据表格与非破坏性演进**：清洗执行永远基于原始数据生成新数据集并保存版本演进谱系，谱系通过结构化高密度数据表格呈现（含序号、版本徽标、前后行/列数对比、规则数和重放操作）。

### 智能体实时执行与稳定性

- **工具发现与必要准备**：工具搜索统一风险等级，空结果区分筛选未匹配和没有授权工具，只反馈当前任务可用条件；首次读取不同工具契约获得有界准备机会，重复读取不延长停滞窗口，也不计业务完成或自动续跑依据。
- 智能体任务、工作流、计划任务、通知、结果和评测面板通过 SSE 与轮询兜底实时同步，执行中的运行状态、运行信息和步骤会自动显示，无需手动刷新。
- **普通聊天自动处理**：概念问答、翻译、润色和单次创作保持直接回答；明确委托的多步骤请求自动创建持久化 Agent，任务可在页面离开、刷新或切换设备后继续执行。系统按需检索资料、复用相关偏好并显示执行进度，超出预算或超时会交付已完成部分并说明限制。
- **必要边界才中断**：用户不需要选择是否检索、是否进入 Agent 或是否生成计划。具体工具、网络和副作用仍受既有权限、执行授权、审批和恢复控制；管理员可在“系统设置 → 全局参数 → 智能体后台”关闭自动处理或聊天任务总许可，普通回答始终可用。
- **上下文与结果可靠沉淀**：普通聊天 Agent 保留最近历史、系统提示词、图片附件视觉输入、长期记忆、RAG 引用和 MCP 策略；知识库快照参与验收，流式恢复保留既有工具结果和控制要求，终态结果按运行 ID 幂等写回。
- **等待输入与任务恢复**：等待补充时保留答案并停止状态轮询，继续操作恢复原任务；旧续跑链显示最新任务，并发恢复复用一张卡片。任务删除或无权访问时停止查询，切换会话后旧响应失效。
- **限制与续接一致**：“不要联网，但修复项目”等局部限制保留同轮工作；唯一任务的明确继续和时间／摘要字段更新复用原任务，保留既有只读、来源和验收要求。
- **长请求与故障保护**：被裁剪的任务先受控读取完整原文再使用业务工具；上下文、排队和模型共享截止与取消，故障后只提供受限文本，不宣称未执行的操作已经完成。
- SSE 连接异常时自动切换为更快的轮询，关闭智能体工作台后停止后台刷新；读取接口禁用浏览器缓存，并对并发详情请求进行顺序保护。
- `agent.content_review` 支持模型对象、模型 ID 和 `rows/data/items` 记录别名，执行前统一转换为文本模型和 `records` 输入，兼容自主任务、工作流、嵌套子工作流和流式工具调用。

### 长期记忆稳定性

- 记忆 HNSW 无效索引可由合法所有者恢复；并发构建、在用索引和跨表名称冲突继续受保护，修复后恢复连接原超时设置。
- 长期记忆模型抽取失败时自动回退启发式规则；超时会进入按模型冷却，避免生产环境模型端点异常时重复等待。
- 可通过 `LONG_TERM_MEMORY_LLM_EXTRACTION_TIMEOUT_MS`、`LONG_TERM_MEMORY_LLM_EXTRACTION_MAX_TOKENS` 和 `LONG_TERM_MEMORY_LLM_FAILURE_COOLDOWN_MS` 调整抽取超时、输出上限和冷却时间。

### 全量长文本语义分析

- 数据分析的“智能分析”页支持创建全量语义分析任务；系统按模型上下文预算自动切分全部记录，包含超长单元格，不做抽样。
- 任务在 PostgreSQL 中持久化，后台 worker 按批次执行并保存结果，支持进度轮询、服务重启恢复、失败重试、取消和最终汇总报告。
- 每批调用均经过统一上下文预算、模型并发和每日 Token 额度治理；批次结果和汇总报告会写入数据分析历史记录。
- 同一任务默认最多并行处理 2 个批次，可通过 `DATA_ANALYSIS_SEMANTIC_BATCH_CONCURRENCY` 调整（上限 4，仍受模型端点并发限制）；配置每日 Token 额度的模型会自动串行，避免额度检查并发超发。

### 1. 对话与多模型

- **多模型接入**：支持 OpenAI-compatible Chat Completions / Responses 风格的上游模型接入，可配置 Base URL、API Key、模型 ID、温度、最大输出 Token、每日额度和端点并发。
- **第三方 API 流式输出**：对外的 OpenAI-compatible `/v1/chat/completions` 与 `/v1/completions` 支持流式，调用方在请求体携带 `stream: true` 即按 SSE（`text/event-stream`）真流式逐块返回，与标准 OpenAI 客户端/SDK 用法一致；不带或 `stream: false` 时返回一次性 JSON。示例：`curl -N -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" -d '{"model":"<模型ID>","stream":true,"messages":[{"role":"user","content":"你好"}]}' http://<host>/v1/chat/completions`。
- **模型可见性**：支持全局模型、部门可见模型和用户私有模型；用户私有模型只对所有者可见，自主任务、工作流和计划任务不会越权使用其他用户私有模型。
- **模型能力标识**：模型配置、模型列表、聊天下拉和自主任务模型选择器展示文本、视觉、推理等能力图标。
- **模型探测**：支持一键获取上游服务模型列表，减少手工配置成本。
- **模型端点保护**：支持端点并发上限、健康检查 URL、排队与熔断保护；用户排队时会看到前方等待数、当前生成占用数和最长等待时间。
- **Token 统计**：网页聊天、自主任务、工作流、RAG embedding 和第三方 API 调用统一计入模型每日额度、后台报表和 Prometheus 指标。
- **模型路由策略**：自主任务支持 6 种路由策略（`fixed` / `auto-vision` / `auto-context` / `auto-cost` / `auto-load` / `auto-escalate`），可在任务启动或模板中选择；命中替换时会写入 `agent_runs.chosen_model_id` 并在步骤记录中标注路由理由，路由失败安全回退到原模型。

### 2. 自动化流程与计划

- **全自主 Agent 执行治理**：自主任务会按规划、观察、执行、诊断和审批阶段运行，支持断点恢复、幂等重试、Token/调用预算、风险与网络策略；涉及写入、通知或其他外部影响的操作会在执行前明确要求审批并保留审计记录。
- **工作流与计划任务**：从左侧“自动化”进入工作流或计划任务，管理可复用流程、发布版本、运行计划和历史结果。
- **发布与调度边界**：计划任务只允许选择已发布工作流；按间隔计划支持每 5 至 1440 分钟执行一次，适合一天多次处理。
- **流程执行**：已发布工作流按定义的节点顺序执行，按需调用知识库、会话检索、模型列表、系统健康和工具库工具。
- **运行策略**：工作流支持按业务需要配置节点依赖、条件执行、并行处理和结果汇总。
- **工具范围控制**：支持仅内置工具、内置 + 工具库、工具白名单、工具包启停和管理员工具隔离。
- **MCP 审批**：高风险 MCP 调用可挂起等待用户批准或拒绝，数据库只读 MCP 可按策略安全执行；服务端只承认通过 `approveAgentTool` 写入的 `approvedTools` 白名单，杜绝路由层意外绕过审批策略（v0.0.43 收口）。
- **任务快捷目标与模板**：新建一次性任务可使用“风险总结”“待办整理”“资料检查”快速填入目标和推荐模式，也可将当前模型、运行模式、工具策略、上下文和执行限制保存为模板复用。
- **执行轮次与模型用量治理**：通用任务最大执行轮次默认采用自动策略，标准模式 30 轮、深度模式 50 轮、审计模式 60 轮；明确识别的聊天纯知识问答每个执行时间片最多 6 轮，不自动续跑。流式工具调用和 JSON 回退共享时间片轮次，累计 Token 统计输入与输出，恢复后继续计入已用量，耗尽后保留已有结果并停止追加模型总结。
- **工作流编辑体验**：资产列表支持独立编辑工作流名称和简介，详情页专注节点编排；节点名称在完成输入并按 Enter 或离开输入框后一次保存，避免逐字提交导致焦点丢失。
- **工作流共享权限**：分享弹窗按单位展开个人账号，支持单位/个人精确授权、全选/全不选和单位联动个人；共享接收者仍只能查看和运行已发布版本。
- **预算与重试**：支持步骤/工具/连续错误/风险/Token 预算、失败重试、运行超时、单工具超时和心跳检测；达到预算、超时或重复调用熔断时会保留已有结果并明确提示结果可能不完整。
- **运行审计**：工作流和计划运行详情保留目标、模型、步骤、工具输入输出、错误信息、Token 用量、耗时和最终结果；MCP 调用日志的 input/output 写入审计前自动脱敏。
- **自动化资产中心**：左侧“自动化”通过顶部标签统一承载工作流与计划任务，可搜索、查看状态、运行或进入编辑器；工作流画布只在新建或编辑时打开。
- **工作流编排**：工作流编排支持可视化定义节点依赖、条件执行、并行工具调用和聚合节点；画布支持拖拽节点、端口连线、自动布局、适配画布、滚轮缩放、空白平移、小地图、草稿保存、工作流库、发布、版本对比和历史回滚，JSON 高级视图保留为弹窗入口。
- **数据汇总与分组能力**：工作流可用“数据汇总”对全部数据计算多个统计指标；“数据库分组计数”直接查询数据表并统计每组数量；“表格分组汇总”则按上游表格行的部门、状态等维度同时计算记录数、总额与平均值。
- **节点配置减负**：节点库默认展示常用节点，低频技术能力集中在“高级节点”；配置向导按主要字段与更多设置分层，条件和输出字段按选择联动，延时使用秒数，失败重试和技术标识默认收起。新建工作流添加第一个节点时会自动居中并放大，后续节点和已有布局保持不变。
- **节点工具选择**：节点工具选择器按知识与会话、数据库、报表与文件、图表与展示、数据处理、文档处理、格式转换、消息通知、系统诊断和外部能力分组，显示中文名称、用途说明、来源标签、审批提示和内部工具 ID。
- **流式工具调用**：支持按模型能力使用原生流式工具协议，不兼容时回退到 JSON 规划；暂停、租约失效、资源限制与最终答案收尾错误交由对应恢复或错误处理流程，不重复触发兼容性兜底。DAG 任务沿原图调度。
- **模板库**：工作流模板复用步骤、节点和依赖结构，便于团队统一维护流程。
- **计划任务**：已发布工作流可承接每日、每周和手动计划，支持暂停、恢复和查看历史运行。
- **通知中心**：工作流完成、失败、停止、等待审批、计划入队和结果沉淀均会生成用户级通知。
- **结果沉淀**：流程最终答案或错误摘要可保存为结果资产，并支持版本备注、差异对比和回滚。
- **断点续跑**：失败或中断流程可基于上一轮状态、错误和最近步骤继续执行，避免只能从头重跑。
- **新闻内容校对**：数据库查询结果可接入富文本内容校对节点，向导支持选择当前账号可用模型并引用结构化 `records`；节点自动清理 HTML、逐条检查标题和正文，长内容会分块处理，多条记录会分别返回问题、通过或未完成状态，并可沉淀为 Markdown 报告产物。

### 3. 工具库与 MCP 工具接入

用户侧统一使用“工具库”命名，底层继续兼容 MCP 协议。聊天和工作流是否调用工具库，由对应流程的工具开关或工具范围控制决定；工具卡片本身不再提供重复的“带入聊天”动作。

- **外部 MCP Server**：支持配置个人或全局 MCP Server，保存服务后可刷新工具缓存，并供普通对话和工作流调用。
- **MCP 流式空闲保护**：标准 MCP 的响应流默认在连续 120 秒未收到任何字节时中止；心跳和进度数据会刷新计时。通过 MCP 服务创建或更新 API 的 `stream_idle_timeout_ms` 设置毫秒数（正值限制在 1000～3600000，`0` 关闭）；该值独立于连接超时，适用于需要更长静默期的服务。关闭保护可能使故障连接持续占用资源。
- **目录 Release 与契约**：每次刷新会产生不可变工具目录版本，冻结输入/输出 Schema、风险、示例、认证 Scope 与定义摘要；破坏性变更进入审核，工作流会固定依赖的 release/digest 并在契约变化后提示重新确认。
- **连接账户与 OAuth**：连接器、个人/单位/服务账号及工具绑定独立管理；OAuth 使用授权码 + PKCE，支持 Scope、过期、刷新、撤销与只读连接测试，密钥和令牌不进入模型上下文、工具 Schema 或审计预览。
- **渐进式工具发现**：模型和用户可先通过 `tools.search` 获取少量授权工具摘要，再用 `tools.describe` 读取完整冻结契约并由 `tools.execute` 受控执行，避免大工具集耗尽上下文。
- **统一调用治理**：聊天、Agent、工作流、MCP RPC、OpenAI 兼容接口、数据分析和手动测试共用策略执行点；每次调用均按能力、连接、版本、输入/输出契约、审批、网络与数据边界判定并记录 Trace。
- **可靠性与运营**：支持持久化工具任务、取消和补充输入；按工具/连接执行并发隔离、限流、熔断与安全重试。运行页汇总成功率、延迟、失败和审批，工具评测提供 Top-1/Top-3 基线。
- **受控工具包发布**：`pivot.toolkit.json` 声明版本、协议、能力、Scope、隐私和工具清单；需通过 Manifest、RSA 签名、活跃目录契约和评测门禁后才能审核发布，详见[工具包发布与签名规范](docs/工具包发布与签名规范.md)。
- **工具库共享权限**：数据库工具共享沿用工作流的单位/个人权限语义，接收者只获得治理后的只读工具，分享弹窗支持统一目标树选择。
- **数据库 MCP Server**：内置数据库 MCP 预设，通过可视化表单填写类型、主机、端口、数据库名、用户名、密码、Schema、SSL 和最大返回行数。
- **局域网数据库连接**：默认允许用户连接自己的局域网数据库；如需恢复旧限制，可在服务端环境变量中设置 `MCP_RESTRICT_PRIVATE_DATABASE_HOSTS_TO_ADMIN=true`。
- **报表与数据文件 MCP**：可配置局域网目录或共享目录，只负责列出、摘要读取、抽样查询和对比 CSV、Excel、JSON、Markdown 等报表/数据文件。
- **可视化图表 MCP**：从上一步返回的数据行生成 `pivot-chart` 或 `pivot-table` 结构化展示块，用于普通对话和报告结果中的图表、表格展示。
- **报告编排 MCP**：接收摘要、指标、表格和图表块，按固定章节模板组装 Markdown 报告，适合数据库表分析、月报、巡检报告等固定格式输出。
- **局域网消息通知 MCP**：对接内网即时聊天工具的 Webhook/API，按白名单用户或群组发送文本/Markdown 通知，不依赖微信、钉钉等外部平台。
- **组合式流程**：数据库、报表文件、可视化、报告编排和消息通知彼此独立，未来可按业务需要自由组合，而不是把完整流程固化在一个 MCP server 中。
- **统一数据库入口**：数据库类型作为连接字段选择，不再按数据库种类拆成多个工具入口。
- **支持数据库类型**：PostgreSQL、MySQL/MariaDB、SQL Server、SQLite 和 MongoDB。
- **只读安全边界**：SQL 数据库提供表列表、结构查看和只读查询；MongoDB 提供集合列表、样本读取和聚合读取。
- **SQL 限制**：只允许单语句读取类 SQL，例如 `SELECT`、`WITH`、`SHOW`、`DESCRIBE`、`DESC`、`EXPLAIN`，写入、DDL 和管理类关键字会被拦截。
- **SQLite 路径约束**：SQLite 文件路径限制在允许目录内，并以只读方式打开。
- **连接测试**：新增测试连接按钮，保存或编辑前可确认数据库连接是否可用。
- **工具缓存**：刷新服务后展示已缓存可调用工具，工具名称和说明尽量使用中文语义。
- **工具包市场**：内置工具、外部 MCP Server 和数据库 MCP 连接会同步为工具包，可按用户权限启停，并影响普通对话、工作流工具列表和 MCP 工具调用。
- **工具策略**：系统设置中的“工具策略”只管理系统工具和全局工具服务；页面按工具卡片平铺展示，每页 18 个工具，卡片启停开关用于控制工具可用状态。
- **治理权限边界**：工具策略页面由系统管理员专属管理（普通管理员不展示该标签，避免无权限访问后端全局能力接口）；系统管理员可以修改全局工具启停、风险等级和审批要求，并通过卡片“编辑”打开居中的治理弹窗。个人工具仍按所有者权限、数据库只读限制、审批策略和运行时安全检查生效。

### 4. 应用中心业务工作台

- **公文写作**：支持服务端分页检索、多文档编辑与撤销、AI 预览采纳、审校、批注、冲突副本、版本/备份恢复、材料解析和来源检查；DOCX/PDF 导出提供普通/红头预览，完整保留版头、落款、抄送和版记。
- **数据分析**：支持表格数据导入、字段画像、数据清洗、查询、透视、图表、数据比对、智能分析和结果导出；数据清洗会预览影响并生成保留规则与来源关系的派生数据集，不覆盖原始数据。
- **法规查询**：支持版本化法规库、可恢复导入、条文级混合检索、效力日期、来源页定位、AI 依据审计、报告导出、协作义务、收藏专题、跨页批量治理与回收站。
- **应用恢复**：刷新页面后会尽量恢复到当前应用工作区，减少长流程操作中断。
### 4. RAG 知识库与中文检索

- **正式工作台**：知识库作为正式功能接入左侧工具入口，整合文档列表、RAG 配置、召回测试、删除审计、批量重建、批量删除、失败重试和上传文档。
- **专题库与标签范围**：知识库支持专题库/集合分组和文档多标签，上传、列表筛选、召回测试和聊天引用均可按范围缩小候选资料；专题库和标签需要先创建后使用，选择专题库后标签会联动过滤，默认仍可使用全部知识库。
- **专题库共享权限**：知识库专题库支持与工作流一致的单位/个人共享目标树，单位选择会联动成员，个人授权可独立保存且不会与单位授权重复。
- **普通对话接入**：聊天输入区提供知识库开关，用户可按本轮问题决定是否检索私有文档。
- **智能体接入**：智能体可按目标调用知识库检索、知识库文档列表和相关上下文。
- **索引状态**：文档记录状态、分块数、已索引分块、进度百分比、错误信息和处理时间；服务重启后会恢复处理中任务。
- **召回测试**：可临时调整相似度阈值、Top K 和候选数量，展示命中文档、分块、相似度分数和命中状态；测试期间按钮禁用并显示加载状态。
- **召回可视化（v0.0.45）**：调试弹窗新增关键词高亮、按相对最高分占比的得分进度条、按源文件聚合的"命中数 / 峰值 / 均值"汇总条以及 `/api/rag/debug-query` 返回的检索耗时，便于普通用户和管理员快速排查检索质量。
- **反馈闭环**：召回结果可提交"有用/无用"反馈，便于分析低质量文档和低命中查询。
- **无模型排序增强**：同一用户对同一问题的历史反馈会以小样本收缩方式轻量调整候选排序，不会污染其他用户，也不会新增模型调用；引用同时展示可解释的检索可信度（相关度、词法命中、排序和反馈综合信号）。
- **重复文档治理**：文档索引时记录源文件 SHA-256 指纹，质量报告识别同一用户的完全重复文档，并提示未生成指纹的历史文档通过批量重建补齐。
- **中文 ngram**：索引时生成中文 1-3 gram token，改善 `unicode61` 对中文短词、单字和词组召回不足的问题。
- **候选预过滤**：`knowledge_chunks_fts` 通过触发器同步分片检索内容，减少向量相似度计算候选数量。
- **结果缓存**：RAG 检索结果支持 TTL 缓存，同一用户重复问题可减少 embedding 调用和数据库排序开销。
- **Embedding 配置**：管理员可维护系统默认向量配置，普通用户可维护个人配置；云端、本机和局域网向量服务均通过 HTTP 接入。
- **知识图谱抽取定位**：当前实体和关系由规则、模式匹配和启发式质量信号生成，适合作为 Graph-RAG 辅助线索；正式知识问答前建议确认低可信关系、合并重复实体，并结合来源文档校验。
- **兼容端点**：支持 OpenAI compatible `/v1/embeddings` 以及 Ollama 常用 `/api/embed`、`/api/embeddings`。

### 5. 效率工具集

- **FTS5 全文搜索系统**：集成 SQLite FTS5 毫秒级检索引擎，支持海量历史消息的关键词搜索，并通过触发器同步索引。
- **角色与规范库**：沉淀常用角色、输出规范、任务方法和工作流节点提示，统一服务聊天与工作流编排。
- **会话管理**：支持多轮会话、置顶、归档、多标签、搜索、导出 Markdown、打印 / 导出 PDF（v0.0.45 新增 `/api/sessions/:id/print` 视图，浏览器内 Ctrl/Cmd+P 即可生成 PDF）和软删除审计。
- **重新回答**：支持一键丢弃错误输出，并结合最新上下文重新生成回答。
- **多模态附件**：聊天会话支持上传图片、PDF、Word、Excel、TXT、Markdown、CSV 等文件，并尽量在上传阶段抽取可读文本。
- **PWA 应用**：支持作为独立应用安装到桌面或移动端，稳定 vendor 资源可缓存，业务页面保持及时更新。

### 6. 系统运营监控

- **实时运营面板**：展示系统活跃度、用量趋势、模型调用、Token 消耗和核心资源状态。
- **健康检查**：`/api/health` 返回不包含路径的轻量存活状态；登录后访问 `/api/health/details` 可获取缓存的数据库、目录、内存和磁盘诊断。
- **维护状态**：系统监控面板展示最近维护任务成功时间、处理条数和错误信息。
- **RAG 指标**：暴露 RAG 检索次数、缓存命中、候选数量、命中数量、Top Score 和检索/入库耗时。
- **Prometheus 指标**：便于接入企业监控体系；默认要求 `Authorization: Bearer <METRICS_TOKEN>`，未配置令牌时接口保持关闭，完全可信的隔离局域网可通过显式开关允许匿名采集。
- **GPU 监控**：支持读取 Pivot 所在服务器的 GPU 使用情况；远端模型 GPU 负载需通过远端健康接口或模型端点监控补充。
- **端点状态**：展示模型端点健康探针、并发、排队、失败次数和熔断状态。

### 7. 安全、存储与审计

- **超级管理员边界**：只有内置用户名 `admin` 是超级管理员；普通管理员不能创建全局模型、全局 Prompt、全局 MCP 服务，也不能管理其他管理员账号。
- **资产确权隔离**：上传文件按用户和会话路径隔离存储，附件访问令牌绑定用户、会话和文件路径，并带过期时间。
- **软删除治理**：聊天、附件、知识库文档和智能体任务均采用软删除策略；内置 `admin` 可查看删除审计入口。
- **全链路审计日志**：记录敏感操作、IP 地址、用户、对象和操作详情，支持筛选与导出。
- **第三方 API 留痕**：API Key 调用记录请求内容、响应内容、输入 Token、输出 Token、状态和模型。
- **CSP 与 XSS 防护**：Helmet 与 CSP 配置深度加固，前端尽量采用事件委托减少内联脚本。
- **SSRF 防护**：出站请求默认拦截本机、内网、云元数据地址和受限主机别名，可通过配置显式允许本地模型主机。
- **文档解析安全上限**：DOCX/XLSX ZIP 解析内置 entry 数量、单文件解压大小和总解压大小限制，降低压缩炸弹风险。
- **日志脱敏**：生产日志自动切换高性能 JSON 模式，并对 API Key、密码等敏感字段脱敏。
- **灾备方案**：内置数据库字段迁移逻辑与定时快照备份脚本。

## 多模态与附件上传

聊天会话支持直接多选上传图片和文档，当前上传队列最多保留 5 个附件。系统会尽量在上传阶段完成文档文本抽取，并把可读内容随用户问题一并发送给模型。

### 支持格式

- 图片：`png`、`jpg`、`jpeg`、`gif`、`webp`、`bmp`
- 文档：`pdf`、`txt`、`md`、`csv`、`doc`、`docx`、`xls`、`xlsx`

### 处理策略

- PDF 优先抽取文本；扫描 PDF 无文本时会尝试渲染页面为图片交给视觉模型。
- Word 和 Excel 通过 `word-extractor` 与 `xlsx` 解析，兼容新旧 Office 格式。
- 加密文件需要提供密码；无法解密时会在上传阶段提示。
- 图片会被限制大小、像素和输出体积，避免超大图造成 OOM 风险。
- 当前多模态模型按“每次最多 1 张图片”发送；多余图片会被跳过并提示。
- 模型配置中可显式开启“视觉输入（图片/扫描件）”。未开启的模型收到图片或扫描件兜底图片时会提前提示该模型不具备视觉能力。

## 远端模型监控与控制

聊天任务的累计 Token 预算与模型上下文窗口分开管理。生产服务实际支持 256K 时，在“模型配置”填写上下文窗口 262144，输出上限按服务能力填写；单次调用继续预留输出与安全余量。将 .env 中 AGENT_TASK_MAX_TOKENS_TOTAL 设为 0 或留空后，新任务自动采用窗口的 8 倍（最低 500000、自动最高 10000000）；例如 256K 窗口分配 2097152。已有正数配置继续作为显式累计上限，更新 .env.example 不会改写生产 .env。配置在重建/重启服务后用于新任务，旧任务及已审批草案保留原预算。各轮重复发送的上下文也计入累计消耗，不表示某次请求超过了 256K。

Windows 桌面端原生语音由操作系统提供，受信任主窗口可在 HTTP 的 IP＋端口部署中使用；普通浏览器录音仍要求安全上下文。客户端更新后可优先检查 Windows 中文识别组件、系统音量、默认输入输出设备；仅更新服务端页面不能给旧安装包补充原生 IPC。实时语音开启后先聆听，句末停顿完成识别，自动提交模型并朗读新回答；输入框上方显示当前阶段。普通语音输入只生成可编辑草稿。

中文识别可通过独立的内网语音服务统一配置：支持 FunASR 双遍识别、Silero VAD、业务热词和 Qwen-ASR 句级候选，默认禁止公网录音外发。配置统一服务后，网页与桌面优先使用该服务，故障明确提示；统一采集要求受信任 HTTPS。临时文字不触发提交，低置信度、削波或两遍数字分歧会保留给用户核对。回声消除和降噪取决于实际音频设备，旁人说话不能仅靠语音检测过滤。Ubuntu 离线导入、独立服务器部署、2080 Ti 推理路径和精度评测见 [中文语音服务离线部署与验收](docs/deployment/中文语音服务离线部署与验收.md)。

系统监控页中的本机 GPU 指标只代表 Pivot 所在服务器。如果大模型部署在其他服务器，本机 `nvidia-smi` 无法反映远端 GPU 负载。远端模型建议通过模型配置中的以下字段进行保护：

- **端点并发上限**：限制 Pivot 对同一个模型端点同时发起的请求数量。局域网多模态模型如果一次只可靠处理一张图片，建议设置为 `1`。
- **远端健康检查 URL**：填写远端模型服务提供的健康接口，例如 `http://192.168.1.20:8000/health`。

系统会在“系统监控 > 服务与资源 > 模型端点状态”中展示远端端点的健康探针、并发、排队、失败次数和熔断状态。模型配置中的端点并发填 `0` 时会使用 `MODEL_ENDPOINT_DEFAULT_CONCURRENCY`。连续失败时会短暂熔断，避免持续压垮远端模型服务。

如果大模型服务和 Pivot 部署在同一台服务器，但模型地址使用宿主机内网 IP、反向代理域名或容器访问域名，建议把这些本机别名加入 `PIVOT_LOCAL_MODEL_HOSTS` 或 `PIVOT_ADVERTISE_HOSTS`，例如：

```bash
PIVOT_LOCAL_MODEL_HOSTS=192.168.31.10,pivot.local,host.docker.internal
PIVOT_ADVERTISE_HOSTS=192.168.31.10,pivot.example.com
```

这样系统监控的“模型端点状态”会把这些端点标记为本地；“GPU 与并发保护”区域始终只代表 Pivot 部署服务器的本机 GPU，不展示远端模型列表。

## 部署指南

正式主镜像内置公文原字体。首次从源码构建前，先执行 `npm run prepare:official-fonts -- <已授权字体目录>` 和 `npm run check:official-fonts`；字体二进制由发布流程提供，未提交到 Git。默认生产镜像构建会校验六种字体的 SHA-256、内部名称和嵌入权限，缺失或不匹配时构建失败。已构建的完整镜像可直接离线部署，详见[公文字体配置](assets/fonts/official/README.md)。

### 1. 镜像打包

在联网环境中构建镜像并导出：

```bash
docker build -t pivot:latest .
docker save -o pivot.tar pivot:latest
```

### 2. 离线部署

将 `pivot.tar` 和 `docker-compose.yml` 拷贝至目标服务器：

```bash
docker load -i pivot.tar
docker network create ai-bridge
docker compose up -d
```

生产主 Compose 已直接启用 NVIDIA GPU 透传。宿主机需安装 NVIDIA 驱动及 NVIDIA Container Toolkit，Docker Compose 需为 2.30.0 或更新版本。无需携带 GPU 覆盖文件，也无需在 `.env` 设置对应的 `COMPOSE_FILE`。

`docker-compose.gpu.yml` 已移除。从旧部署切换时，删除 `.env` 中引用它的 `COMPOSE_FILE` 及启动命令中对应的 `-f` 参数；仅为此设置的 `COMPOSE_PATH_SEPARATOR` 也可删除。更新主文件后重新创建容器，`docker restart` 不会改变设备请求：

```bash
docker compose up -d --no-build --force-recreate pivot
docker exec pivot nvidia-smi
```

该主配置面向 GPU 服务器；无 NVIDIA GPU 的主机需移除 `gpus` 及对应的两项 NVIDIA 环境变量后使用。

### 3. 升级已有部署

先备份PostgreSQL、同一恢复点的上传文件和数据目录，再加载新镜像并更新`.env`中的`PIVOT_IMAGE`。离线环境只重建主服务，不在线构建或拉取：

```bash
docker load -i pivot-image.tar
docker compose up -d --no-build --pull never --force-recreate pivot
docker compose exec -T pivot node -p "require('./package.json').version"
docker compose logs --tail=200 pivot
```

启动会自动执行PostgreSQL迁移；回退应用前须核对迁移兼容性，不能按旧SQLite字段检查或仅回退镜像。PPT引擎优先按[独立服务部署说明](docs/deployment/PPTMaster独立服务部署与更新.md)单独启动和更新；Pivot只配置服务地址与访问密钥。旧直接Docker执行部署的维护方法保留在[兼容部署说明](docs/deployment/PPT引擎一键离线更新.md)。

## 快速启动

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境

复制模板并按需修改：

```bash
copy .env.example .env
```

Linux / macOS：

```bash
cp .env.example .env
```

`.env.example` 是配置模板，实际服务启动时读取 `.env`。生产部署修改 `.env` 后需要重启服务，新的登录有效期需要重新登录后才会体现在 Cookie 中。
核心运行、日志、数据库维护和桌面交付参数由[类型化配置注册表](docs/configuration-registry.md)统一定义；修改该注册表后执行 `npm run generate:config-docs` 同步模板和说明文档。
开放注册的 `.env` 值只作为首次初始化默认值；系统运行后请由内置 `admin` 在“系统设置 > 用户管理”页面切换，设置会写入数据库并即时生效。
局域网部署时，通常可以保持 `PUBLIC_URL` 为空，`CORS_ORIGIN` 只填写实际会访问本系统的内网地址；如果是纯 HTTP 内网环境，`COOKIE_SECURE` 保持 `false` 即可。若模型服务、MCP 服务或反向代理使用内网主机名，把它们补到 `PIVOT_LOCAL_MODEL_HOSTS` 和 `MODEL_URL_ALLOWLIST` 里，避免被当成外网地址拦截。

无公网 IPv4/IPv6、无域名和无证书不影响隔离局域网部署，但客户端与服务器之间仍需存在私有 IP、IPv6 字面量或可解析局域网主机名中的至少一种可达地址。监控接入应配置 `METRICS_TOKEN`；未配置时 `/api/metrics` 默认关闭。只有完全可信且隔离的局域网才考虑设置 `METRICS_ALLOW_UNAUTHENTICATED_LAN=true`。

### 3. 启动服务

```bash
npm start
```

开发模式：

```bash
npm run dev
```

开发过程中如需清理审计、打包校验和测试遗留物，先预览再确认执行：

```bash
npm run clean:workspace
npm run clean:workspace -- --yes
```

该命令会清理 `.tmp`、`.codex-tmp` 和 `artifacts` 下的测试产物；会明确保护
`artifacts/agent-browser-pack`、`artifacts/agent-python-pack` 与 `artifacts/release`，它们是桌面端打包输入和发布产物。

默认访问：

```text
http://localhost:3000
```

首次初始化会确保内置 `admin` 用户存在。生产环境请务必修改默认密码，并配置相互独立的强随机 `JWT_SECRET` 与 `DATA_ENCRYPTION_KEY`。

## 关键环境变量

先按 `.env.example` 顶部的“最小启动集”配置 `DATABASE_URL`、`JWT_SECRET`、`DATA_ENCRYPTION_KEY` 与 `PORT`。以下运行时参数仅作为首次初始化 `app_settings` 的默认值；数据库已有对应配置后，后续 `.env` 修改不会覆盖管理台保存值，请在“系统设置 > 全局参数”中修改。

```env
# 基础服务
PORT=3000
DATA_DIR=./data
DATABASE_URL=postgresql://pivot:YOUR_CURRENT_PASSWORD@localhost:5432/pivot
JWT_SECRET=替换为至少32位随机字符串
DATA_ENCRYPTION_KEY=替换为另一条至少32位随机字符串

# 登录态有效期
ACCESS_TOKEN_EXPIRES_MINUTES=480
REFRESH_TOKEN_EXPIRES_DAYS=30

# 账号注册策略：首次初始化开放注册默认值，后续可在用户管理页面开关
ALLOW_PUBLIC_REGISTRATION=false

# 全局 AI 并发与排队
MAX_CONCURRENT_AI_REQUESTS=1
MAX_AI_QUEUE_SIZE=20
AI_QUEUE_TIMEOUT_MS=300000

# 模型端点默认并发上限（模型里填 0 时使用）
MODEL_ENDPOINT_DEFAULT_CONCURRENCY=1
MODEL_ENDPOINT_QUEUE_TIMEOUT_MS=300000

# 本地模型主机白名单
PIVOT_LOCAL_MODEL_HOSTS=localhost,127.0.0.1
PIVOT_TRUST_CONTAINER_LOCAL_HOSTS=false

# 智能体运行治理
AGENT_MAX_CONCURRENT_RUNS=2
# 是否允许聊天启动受控任务：1 允许，0 禁止；普通回答始终可用
CHAT_AGENT_EXECUTION_ENABLED=1
# 是否允许聊天自动处理明确委托：1 允许，0 禁止；具体能力仍由策略和审批控制
PIVOT_CHAT_AUTO_EXECUTION_ENABLED=true
AGENT_DAG_NODE_CONCURRENCY=4
# 任务总时限与单轮模型调用时限。后者受前者的剩余时间约束，不再固定为 180 秒。
AGENT_RUN_TIMEOUT_MS=600000
AGENT_MODEL_REQUEST_TIMEOUT_MS=600000
# 连续 Agent 的调用链看门狗与自动续跑总边界。
AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS=300000
AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS=120000
AGENT_TOOL_PLANNING_THINKING=false
AGENT_AUTO_CONTINUE_ON_TIMEOUT=true
# 达到单个时间片轮次上限时，是否从安全检查点自动续跑；仍受总时长、Token、工具和风险预算约束。
AGENT_AUTO_CONTINUE_ON_STEP_LIMIT=true
AGENT_MAX_AUTO_CONTINUATIONS=12
AGENT_MAX_TOTAL_RUNTIME_MS=7200000
AGENT_TOOL_TIMEOUT_MS=120000
# 模型未配置上下文窗口时的 Agent 回退窗口（Token）
AGENT_CONTEXT_WINDOW_TOKENS=32768
# 新任务累计预算：0 为按已配置模型窗口自动分配；正整数为部署方指定限额。
# 例如模型配置 context_window_tokens=262144 时，自动预算为 2097152。
AGENT_TASK_MAX_TOKENS_TOTAL=0
AGENT_STALE_RUNNING_MINUTES=30
# 是否启用流式 function calling 分支（v0.0.49）；失败自动回退到旧回合制 JSON
AGENT_STREAMING_TOOLS=false
# 常驻 Agent：显式传入 residentKey 后启用，按用户做 LRU，默认最多 32 个
AGENT_RESIDENCY_MAX_ENTRIES=32
AGENT_RESIDENCY_IDLE_TTL_MS=1800000
AGENT_RESIDENCY_LEASE_MS=60000
AGENT_RESIDENCY_SWEEP_INTERVAL_MS=300000

# Provider usage 校准指标会按模型/协议写入 model_usage_calibrations，供估算误差评测

# 后台记忆压缩（v0.0.43）
# 自动压缩触发阈值与保留策略（v0.0.56）
# 仅作为初始化默认值；后续可由管理员在系统设置中调整，保存后即时生效。
MEMORY_THRESHOLD=12000
MEMORY_MIN_MESSAGES_TO_COMPRESS=1
MEMORY_SUMMARY_KEEP_COUNT=6
# 超时（毫秒）与全局并发上限，会话级去重默认开启
MEMORY_COMPRESSION_TIMEOUT_MS=180000
MEMORY_COMPRESSION_MAX_CONCURRENT=2

# 数据库 MCP
MCP_SQLITE_ROOTS=
MCP_RESTRICT_PRIVATE_DATABASE_HOSTS_TO_ADMIN=false
MCP_DATABASE_CONNECT_TIMEOUT_MS=10000
MCP_DATABASE_TEST_TIMEOUT_MS=10000

# RAG 检索与缓存
EMBEDDING_MODE=http
EMBEDDING_API_URL=
EMBEDDING_API_KEY=
EMBEDDING_MODEL=Alibaba-NLP/gte-Qwen2-1.5B-instruct
EMBEDDING_REQUEST_TIMEOUT_MS=30000
RAG_INDEX_EMBEDDING_TIMEOUT_MS=120000
# 纯 CPU 部署的法规向量重建建议：先以单请求、单版本队列运行并观察模型服务负载
RAG_EMBEDDING_MAX_CONCURRENCY=1
RAG_EMBEDDING_BATCH_MAX_INPUTS=4
RAG_EMBEDDING_BATCH_MAX_TOKENS=8000
REGULATION_INDEX_RECOVERY_BATCH_SIZE=1
REGULATION_INDEX_RECOVERY_INTERVAL_MS=5000
# 使用 Alibaba-NLP/gte-Qwen2-1.5B-instruct 时，法规查询会自动补 Instruct/Query 模板；
# 仅需在需要覆盖默认检索指令时填写此项。
RAG_EMBEDDING_QUERY_INSTRUCTION=
# 外部 Cross-Encoder 重排序（推荐独立部署 BAAI/bge-reranker-v2-m3；异常自动退回混合排序）
RERANK_ENABLED=false
RERANK_API_URL=
RERANK_API_KEY=
RERANK_MODEL=BAAI/bge-reranker-v2-m3
RERANK_PROTOCOL=tei
RERANK_CANDIDATE_LIMIT=20
RERANK_TIMEOUT_MS=5000
RAG_CANDIDATE_LIMIT=300
RAG_CACHE_TTL_MS=300000
RAG_CACHE_MAX_ITEMS=500
RAG_SCORE_THRESHOLD=0.4

# 慢查询与异常告警
PIVOT_SLOW_SQL_MS=500
PIVOT_SLOW_MODEL_MS=30000
PIVOT_SLOW_RAG_MS=3000
PIVOT_ALERT_WEBHOOK_URL=
PIVOT_ALERT_WEBHOOK_TIMEOUT_MS=5000

# 后台维护
AUDIT_LOG_RETENTION_DAYS=180
API_CALL_LOG_RETENTION_DAYS=30
STORAGE_GC_RETENTION_DAYS=30
STORAGE_GC_BATCH_SIZE=100
DB_BACKUP_DIR=
DB_BACKUP_RETENTION_DAYS=7
DB_BACKUP_MAX_VERSIONS=7
PG_DUMP_BIN=pg_dump
PG_DUMP_TIMEOUT_MS=900000

# 本机 GPU 动态保护，仅代表 Pivot 所在服务器
GPU_MONITOR_INTERVAL_MS=15000
GPU_CONCURRENT_MIN=1
GPU_CONCURRENT_MAX=4
GPU_VRAM_SAFE_THRESHOLD=0.85
GPU_VRAM_CRITICAL_THRESHOLD=0.95
GPU_VRAM_REJECT_THRESHOLD=0.97
GPU_VRAM_RECOVER_THRESHOLD=0.90
```

法规库属于共享资料，导入、重建和检索统一使用“系统设置”的 Embedding 地址、密钥和模型；管理员个人 Embedding 设置不会再把同一法规库切分到不同向量空间。生产推荐 `Alibaba-NLP/gte-Qwen2-1.5B-instruct`（1536 维）作为法规与知识库的统一向量模型；法规与知识库查询都会使用 Instruct/Query 模板，入库正文保持原文。切换模型、模型版本、分块策略或向量维度后，在法规分类内点击“批量处理”并执行“重建全库向量”（或当前分类重建），知识库则在“批量治理”执行“全库重建向量”。这些操作均进入可恢复后台队列，不会重新 OCR/解析原文件；重建期间始终保留关键词检索。

可选的外部 Cross-Encoder 重排序推荐使用 `BAAI/bge-reranker-v2-m3` 的局域网 `/rerank` 服务。TEI 服务设置 `RERANK_PROTOCOL=tei`，llama.cpp 服务设置 `RERANK_PROTOCOL=llama_cpp`；它只会处理已经通过权限过滤、词法和向量融合后的前 30 个候选。服务超时、失败或熔断时会自动保留既有排序，不影响检索可用性。

## 验证与运维命令

代码规范与语法检查：

```bash
npm run check
npm run lint
```

全量自动化测试：

```bash
npm run test:all
```

覆盖率门禁（行 75%、函数 75%、分支 60%）：

```bash
npm run test:coverage
```

Agent 质量扩展回归（Provider usage 校准、非幂等故障矩阵、多进程 residency）：

```bash
npm run test:agent:quality
```

官方 MCP 客户端一致性场景（固定 `@modelcontextprotocol/conformance@0.2.0-alpha.11`）：

```bash
npm run test:mcp:official
npm run test:mcp:official:tools
npm run test:mcp:official:sse
```

完整流水线验证（包含检查、代码规范与全量测试）：

```bash
npm run verify
# 或直接运行
npm test
```

E2E 端到端隔离测试（Playwright，支持独立 Schema 与随机端口）：

```bash
npm run test:e2e
```

PostgreSQL 数据库热备份（基于 `pg_dump` 自定义格式，支持超时与版本轮转清理）：

```bash
npm run backup
```

数据库初始化验证：

```bash
node -e "require('./server/db'); console.log('db init ok')"
```

外部链路配置体检（默认只读 `.env` 配置，不请求外部服务）：

```bash
npm run check:external
```

真实外部链路验收（会请求已配置的模型监控 URL；未配置时只读请求模型 `/models` 目录，不发起补全；并验证 Embedding、外部 MCP 健康检查和数据库只读连通测试）：

```bash
npm run check:external:live
```

`npm run verify` 主要验证代码、接口和本地安全回归；模型补全、Embedding、外部 MCP、数据库和 IM Webhook 的真实端到端效果仍依赖 `.env`、数据库内配置和外部服务可用性。为避免误耗额度或误发生产群，模型实际补全、IM 发送和告警投递建议在目标环境中按业务账号手动验收。

## 数据库与迁移

生产环境主业务数据库已收敛为 **PostgreSQL-only** 架构（支持 `pgvector` 向量检索与 `pg_trgm` GIN 索引），并保留 DuckDB 作为独立的高性能列式内存数据分析引擎。SQLite 仅用于桌面本机授权、桌面局部状态、受控本机 SQLite 只读工具和 SQLite 文件数据分析导入，不再作为服务端业务数据库。

针对生产环境数据库部署、升级、备份、恢复和知识库验收，请查阅：

- **当前运行与升级手册**：[《Pivot 生产环境 PostgreSQL 主库运行与升级说明》](docs/生产环境PostgreSQL主库运行与升级说明.md)。
- **离线部署手册**：[《生产环境离线部署》](docs/生产环境离线部署.md)。
- **历史一次性迁移资料（归档，不可直接执行）**：[《Pivot 历史 SQLite→PostgreSQL 一次性迁移实施方案》](docs/design/Pivot生产环境迁移PostgreSQL实施方案.md)。

系统启动时会从原生 PostgreSQL schema 快照补齐结构、执行未应用的 `upPg` 迁移并注入元数据注释。升级前必须备份 PostgreSQL 和同一恢复点的上传文件；部署后执行 `npm run verify:knowledge-migration -- --strict` 完成知识资产、引用、权限与向量投影的只读对账。

### v0.1.155 PostgreSQL 主库与桌面 SQLite 边界

`knowledge_chunks`、`memories` 与 `regulation_articles` 的 `embedding` 列在 PostgreSQL 中使用 pgvector 的 `vector` 类型；智能体配置、长期记忆来源、RAG 调试记录和知识图谱别名等结构化字段使用 `JSONB`。应用层使用 node-postgres 的原生 JSON 对象和数组。

主库不再提供 SQLite 迁移/核验脚本、SQLite FTS5 结构或运行时回退。已经完成历史 PostgreSQL 切换的环境可直接升级；仍在使用 SQLite 主业务库的旧环境须先在隔离环境完成一次性迁移、核验和切换演练，不能直接部署 v0.1.155。桌面端 SQLite 授权和本机数据文件不需要、也不应迁入 PostgreSQL。

## 目录结构

- `server/`：后端核心程序，包含 Express 路由、PostgreSQL schema、服务层、模型适配、RAG、MCP、智能体运行时和安全中间件。
  - `server/cache.js`：通用 `LruCache` / `TtlCache`（v0.0.43）。
  - `server/security.js`：URL 防 SSRF、文件路径校验、`redactSecrets` 脱敏（v0.0.43）。
  - `server/services/concurrency.js`：信号量、`withTimeout`、`KeyedConcurrencyGuard`（v0.0.43）。
  - `server/services/model-router.js`：模型路由 6 策略、`assessConfidence`、`pickEscalationModel`（v0.0.46 / v0.0.50）。
  - `server/services/streaming-tools.js`：OpenAI tools 流式累加器与辅助函数（v0.0.48）。
  - `server/services/regulations.js`：法规库文档、版本、条文解析、全文检索和 AI 上下文服务（v0.0.168）。
  - `server/services/agent-runtime.js` + `agent-validators.js`：智能体运行时与拆分出的常量/规范化（v0.0.43 拆分）。
- `client/`：前端静态资源，包含聊天页、管理端、工作台、PWA 和本地渲染资源。
  - `client/chat/pivot-core.js`：`window.Pivot` 全局工具命名空间（v0.0.44）。
  - `client/chat/agents-dag-editor.js`：智能体 DAG 可视化编辑器（v0.0.47 / v0.0.51 缩放与小地图）。
  - `client/chat/apps-workbench-regulations.js`：法规查询工作台，承载法规检索、详情、AI 问答和管理员维护入口（v0.0.168）。
  - `client/chat/safe-html.js`：HTML 转义与 DOMPurify 适配。
- `data/`：应用运行时状态、一次性初始化凭据和默认 PostgreSQL 备份目录；不承载主业务数据库。
- `uploads/`：用户附件隔离存储目录。
- `scripts/`：语法检查、数据库备份、模型下载等辅助脚本。
- `tests/`：安全、迁移、RAG、MCP、智能体、模型路由、流式工具累加器和系统边界测试。

## 版本记录

[最新发布说明](docs/releases/v0.7.211-PPT大纲全稿视觉规划、模型切换与故障明示修复.md) · [全部更新日志](CHANGELOG.md)

**当前版本** v0.7.211

- **PPT 大纲全稿视觉规划、模型切换与故障明示修复**：「确认演示大纲」支持与制作模板并排切换制作模型；升级「全稿视觉系统规划 → PPT Master 逐页精排」两步法并修复 JSON 字符串 SVG 解包与令牌统计；首阶段模型故障/熔断直接明示报错不再静默生成低配保底稿；「查看逐页检查」透明显示 `AI 模板精排` / `保底版式` 徽标与降级原因。 [发布说明](docs/releases/v0.7.211-PPT大纲全稿视觉规划、模型切换与故障明示修复.md)

- **PPT 大纲源头止编、定性改写与核对区布局优化**：无材料或短材料生成大纲时源头禁止编造业务数字与完成结论；「按现有材料制作」新增多类自然汇报定性改写类型并保持防幻觉复检；优化「确认演示大纲」证据通过状态栏与「补充核对材料 / 重新核对」一体化卡片布局，消除通栏拉伸按钮。 [发布说明](docs/releases/v0.7.210-PPT大纲源头止编、定性改写与核对区布局优化.md)

- **PPT 大纲 AI 模板逐页精排与保底兜底**：按已确认大纲制作 PPT 时，将完整 PPT Master 模板规范与冻结页面内容交由制作模型逐页生成丰富原生矢量 SVG，支持按缺字与 `check_svg` 诊断反馈自动修正，并在连续失败或模型不可用/额度耗尽时自动回退程序保底版式交付。 [发布说明](docs/releases/v0.7.209-PPT大纲AI模板逐页精排与保底兜底.md)

- **PPT 大纲逐项复核与风格排版**支持定位编辑和单独重新核对。接受初稿处理时，核对提示保留在制作记录里。PPT Master 风格规范参与页面构图和配色。 [发布说明](docs/releases/v0.7.208-PPT大纲逐项复核与风格排版.md)

- **PPT 工作台画布适配与预览交互优化**：原生 PPTX 编辑工作台去除空闲提示条并按单页可视区等比适配，默认「适应画布」无垂直滚动条；「制作记录」「查看交付稿」与独立弹窗「打开其他 PPTX」关闭后均停留编辑页；属性面板全面中文化、离线视频逐页旁白默认折叠，并优化「查看交付稿」右上角操作层级与底部三栏胶囊翻页栏。 [发布说明](docs/releases/v0.7.207-PPT工作台画布适配与预览交互优化.md)

- **统一 PPT 编辑工作台**支持普通文稿、PPT Master 文稿和导入的 PPTX。文稿库补齐收藏、标签、复制和归档，修复检查步骤与硬件型号被误判为业务数字的问题。 [发布说明](docs/releases/v0.7.206-统一PPT编辑工作台与文稿库优化.md)

- **PPT 大纲与自主制作**支持单页切换和展开全部，页码标记待核对证据。PPT Master 自动修复可确定的项目规范问题，逐页显示阻断原因，检查点分别列出正文要点和关键数据。 [发布说明](docs/releases/v0.7.205-PPT大纲单页切换与自主制作规范修复.md)

- **PPT 弹窗与入口优化**：全面优化确认演示大纲卡片与证据待核对区、完整制作过程诊断与逐页检查列表、原稿编辑工具栏与属性栏以及「更多创建」分组菜单的明暗主题视觉布局，移除演示模板库中冗余的「按大纲制作」入口，并修复异步调用门禁全局同名误报。 [发布说明](docs/releases/v0.7.204-PPT弹窗布局样式与入口优化.md)

- **智能制作 PPT 与逐页核验**：「智能制作 PPT」支持先生成、编辑并确认大纲，按页列出标题数字与正文引文缺口并支持逐页检查及单页重试；同步升级 `ws` 修复自动 pong 内存耗尽安全漏洞。 [发布说明](docs/releases/v0.7.203-PPT智能制作与逐页核验.md)

- **PPT 弹窗防误触**：PPT 制作应用中的完整制作记录、完整制作过程、每轮模型用量明细、材料与提纲、整稿检查结果及各类创建弹窗点击外部遮罩层不再触发关闭或返回操作，防止查看与制作过程误触退出。 [发布说明](docs/releases/v0.7.202-PPT制作弹窗遮罩点击防误触修复.md)

- **PPT 创建流程**：AI 自由设计明确区分标准 AI 创建与完整制作；标准路径支持大纲确认后再生成页面，空白创建可选模板封面或纯空白画布，完整制作服务不可用时保留标准创建回退。 [发布说明](docs/releases/v0.7.201-PPT创建流程与模板选择优化.md)

- **OCR 与文档解析（VL）**：非 `admin` 管理员在应用服务页可正常查看脱敏后的 OCR 与 VL 可用状态，卡片内提供独立的 VL 状态分区与测试入口；VL 识别失败明确归因至 `OCR_VL_SERVICE_URL` 并保留任务级错误原因，工作台排版预览区样式已完善。 [发布说明](docs/releases/v0.7.199-OCR与VL服务状态展示及诊断修复.md)

- **PPT 制作**支持直接核验已导出文件、分批核对长清单、确认缺图待补页改用正文，以及同地址轮换执行器密钥后核验原工作区。 [独立服务部署与续跑](docs/deployment/PPTMaster独立服务部署与更新.md#v07198-ppt-master-交付与离线续跑修复)
- **思维导图**：基于 SimpleMindMap 的独立创作应用，支持多布局、主题、大纲、节点属性、关系/概要、导航演示、AI 与数据转图、自动保存和草稿、版本恢复、收藏标签、个人模板和回收站；按账号授权查看/编辑，字段级合并独立修改；支持 JSON/Markdown/SVG/PNG/PDF/XMind/OPML/FreeMind 受控交付，与 Agent 导图产物互通。具备全局规范数据表格与胶囊式筛选工具栏。

v0.7.125 完成「数据建模」独立应用、一体化无分段画布、右侧弹出配置抽屉、紧凑单圆点节点、8 类内置算子/24 个分类函数/只读自定义 SQL 及底部节点到节点实时流转数据预览升级（详见 [v0.7.125 功能记录](docs/releases/v0.7.125-数据建模独立应用与一体化算子流工作台重构.md)）。此前 v0.7.124 基线的容量（Standard 常用 p95 7302ms）、安全/签名门禁记录与目标生产验证暂缓说明保持不变，详见[本机候选交付总结](docs/reports/BI数据建模最终本机验收-20261107.md)。
