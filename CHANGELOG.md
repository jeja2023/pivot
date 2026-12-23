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

## [v0.8.60] - 2026-12-18

### 离线交互网页与办公文件导出

聊天中生成的交互网页可在「离线沙箱运行」中操作，也可以通过「更多操作 → 下载离线版」保存为单个 HTML 文件。首次打开仍为静态预览。离线版只内联已识别的资源，下载源码保留原文。[使用帮助](使用帮助.md#27-查看与保存回答里的成果) · [支持的写法和示例](docs/design/离线HTML沙箱.md)

- **交互演示**　默认可用库从 29 个增至 61 个。React 19 与 Babel 支持 JSX、Hooks 和交互空间组件预览。Three.js 扩展从 36 个增至 42 个，新增参数面板、轨迹球控制、材质和纹理加载等能力。加入 GSAP 及 16 个插件、p5.js、Konva、Fabric.js、PixiJS、Tone.js 和 htm。p5.js 的六种语言资源随库提供。
- **图表与数据**　加入 Plotly.js、ECharts 三维和词云扩展、Chart.js 标签和标注插件、Math.js、World Atlas 世界底图、FullCalendar 和 vis-timeline。补充 Prism.js 高亮与 Tabler 图标。模型提示、预览和打包共用库清单，常见外部库地址映射到本地锁定版本。
- **办公与下载**　ExcelJS、SheetJS 及轻量读写库支持本地工作簿，docx 和 PptxGenJS 可生成文档与演示文稿。旧版 `xlsx` 引用映射到 `@e965/xlsx@0.20.3`。html-to-image、html2canvas、jsPDF 和 FileSaver.js 支持截图和文件保存。预览内导出 PNG、JPEG、PDF、XLSX、DOCX、PPTX 时，宿主页校验当前账号、页面实例与文件格式，单文件上限 16 MiB，用户确认后才下载。
- **离线与许可**　保留沙箱网络隔离。html2canvas 在预览中使用兼容绘制，部分高级参数与独立文件有差异。Highcharts 默认关闭，取得相应授权后可选择仅内部预览或允许内部离线分发。[第三方声明](docs/licenses/THIRD_PARTY_NOTICES.md)

**升级与回退**　从 v0.8.59 升级无需新增数据库迁移或必填配置。同步更新主服务、页面脚本、离线资源和摘要清单后重启服务。更早版本须先核对 v0.8.59 的归档迁移。[部署步骤](docs/生产环境离线部署.md#v0860-升级与回退) · [运行排查](docs/deployment/日志审计与运维.md#排查离线交互网页与办公导出)

**开发验证**　沙箱运行时与 Chromium 专项测试共 35 项通过，覆盖隔离预览、独立文件、动画、工作簿跨库读写、办公下载及异常文件拒绝。Highcharts 使用测试样例验证可选配置，未使用真实授权包。资源摘要、许可、文本完整性和基础规范检查通过。工作区仍有演示文稿和流式聊天文件的体积门禁、演示文稿样式的增量颜色检查问题。未跑全项目回归，未构建发行镜像或安装包，未部署。

## [v0.8.59] - 2026-12-18

### 历史决策记录退役与系统监控精简

系统监控保留「运行概览」和「服务与资源」两个页签。「检索与工具路由」移至「服务与资源」，显示全局近 24 小时的请求量、错误数、平均耗时和平均候选数。管理员打开旧审核链接或恢复旧的「对话诊断」页签时，将进入「运行概览」。[使用帮助](使用帮助.md#75-查看系统监控与任务核验结果)

- **对话与任务**　移除对话执行统计、历史对话任务核验明细和人工纠偏复核。用户仍可在原会话纠正要求、撤销来源、暂停或继续任务。单个任务的交付核验结果在任务详情查看，自动化运行质量入口保留。
- **路由与记录**　对话与工作流推荐停止写入逐条历史决策和关联结果，移除相应的异步写入、失败重试和到期清理任务。保留用户及组织显式路由偏好、路由性能聚合、会话续接、模型用量和系统操作审计。
- **接口兼容**　旧执行统计、决策明细、反馈和复核接口在原有鉴权通过后返回 HTTP 410（`DECISION_HISTORY_RETIRED`）。接入方应停止调用这些接口。聚合指标可从 `GET /api/stats/observability/chat-routing` 读取。[停用接口与配置清单](docs/deployment/日志审计与运维.md#历史决策记录退役)

**升级提示**　迁移 `202612180001_decision_history_retirement` 将 `decision_records` 和 `decision_outcomes` 原地改名归档。升级前须排空请求、停止共用数据库的旧节点并备份。归档保留原有数据和磁盘占用，原 180 天自动清理已停止。回退旧版前须恢复原表。[升级与回退](docs/生产环境离线部署.md#v0859-升级与回退)

**开发验证**　183 项针对性测试与 7 项浏览器测试通过，覆盖隔离 PostgreSQL 迁移与回退、即时纠正、任务续接、权限、旧接口响应及桌面和窄屏监控布局。开发规范、SQL、配置、静态资源和死导出检查通过。`npm run check` 在大文件治理检查处停止，涉及 `apps-workbench-presentation-native.js` 和 `engine-streaming.js`。未跑全量回归，未执行生产迁移。

## [v0.8.58] - 2026-12-18

### 全局融合式思考程度调节、原生 PPTX 画布直编、系统监控紧凑化与旧版浏览器样式兼容

本版统一全站非对话模型选择器的思考程度调节体验，升级原生 PPTX 编辑器的连续拖拽与画布内双击改字能力，优化对话操作按钮与系统监控请求列表布局，并自动补齐旧内核浏览器的 `color-mix()` 样式回退。

- **全局融合式思考程度切换**　公文写作、PPT 制作（含自主制作与故事线）、数据分析与资金分析 AI 解读、思维导图、知识库问答、法规查询与政策审查以及智能体工作台统一升级为融合式模型选择器：仅当所选模型支持推理且未禁用思考控制时，在模型框右侧内嵌紧凑思考徽章（`无 / 低 / 高 / 极高`），点击弹出与对话输入框一致的四档滑块浮层，按「用户 + 应用 + 模型」持久化记忆；后端新增 `thinking-effort-context` 请求作用域透传层，并在 `model-text-call.js`、`model-stream-service.js`、`agent-model.js` 与故事线异步任务中统一生效。
- **原生 PPTX 画布直接编辑与多对象连续编辑**　支持连续拖动或编辑多个对象及跨页暂存（`pendingPatches`），最后一次批量提交（单次最多 200 项）并提供暂存计数与「重置未保存」；拖拽时以同源预览图裁切实现实际元素实时随动预览，松手即平贴落位并按局部中位底色自动遮罩原位；新增字形墨迹边界扩展（`resolveVisualBox`）修复逻辑文本框窄于渲染字宽导致汉字被选框或拖拽从中间切开的问题；支持画布内双击文字直接原位编辑并实时显示修改后文字，保存渲染状态浮层移至页面正中显示。
- **对话交互与隔离 SVG 动画修复**　修复主文档禁用 `<style>` 后误剥离隔离 SVG（含 Mermaid 与声明式 `@keyframes` 动画）样式的问题，主文档 DOM 写入入口继续强制剥离 `<style>`；优化「重新尝试」按钮样式与位置（主题色胶囊按钮，持久化错误下方收纳至右对齐提示恢复条、非持久化错误整合进横向告警横幅）及原位重答/思考预览顶部「停止生成」按钮样式。
- **系统监控紧凑化与旧版浏览器兼容**　「系统监控 → 服务与资源 → 进行中的模型请求」收紧空状态留白，有请求时采用带表头的双行高密度栅格与语义状态胶囊并合并任务/请求编号与推理/排队耗时；`scripts/build_chat_css.js` 新增 `addColorMixFallbacks()`，打包时自动为全站 `color-mix()` 声明生成前置传统色值回退，修复旧内核浏览器（Chromium < 111 等）访问时系统日志结果列缺失文字颜色及局部边框/底色缺失的问题。

**升级提示**　从 v0.8.57 升级不新增数据库迁移、依赖或必填环境变量。请同步更新主服务与 `client/` 网页静态资源（含重新编译的全部 6 个聊天与工作区样式包），重启服务并强制刷新浏览器或桌面客户端。[升级与回退](docs/生产环境离线部署.md#v0858-升级与回退)

**开发验证**　已通过 `tests/mermaid-preview-browser.test.js`（11/11）、`tests/security-chat/rendering-streams.js`（40/40）、`tests/presentation-native.test.js`（7/7）、`tests/monitor-model-requests-browser.test.js`（1/1）、`tests/app-thinking-effort.test.js`（2/2）、`tests/apps-model-selector.test.js`（5/5）；`npm run build:chat-css`、`node scripts/check_chat_assets.js`、`npm run check:safe-html`、变更文件 ESLint 及语法校验全部通过。未运行全仓 `npm test` 或依赖真实离线原稿渲染服务的 Playwright E2E，跨重启异步后台任务（如 PPT Master 容器任务）的 `thinkingEffort` 持久化待按需扩展。

## [v0.8.57] - 2026-12-17

### 公文写作与协作 25 项可靠性修复

修复公文起草、跨窗口保存、材料引用、审校、历史恢复和正式文件导出的 25 项问题，覆盖公文库、对话交接、个人工作台、异步材料任务及 PDF/DOCX 交付。[逐项修复与验收](docs/design/Pivot公文写作25项修复与验收.md) · [使用帮助](使用帮助.md#32-公文写作)

- **正文和标题**　修复尾句被识别成落款、小数被改写、日期识别错误和对话初稿标题在导出时缺失的问题。独立标题与正文首行去重，超长首段保留原文并提示核对。
- **公文边界和保存**　附件和异步请求绑定原公文。保存中的撤销继续补存，远端版本变化不会把旧正文写入新稿。删除逐稿确认并由服务端核对版本，跨文档的批注、附件和比较结果在切换时清理。保存失败的稿件继续列出，退出前提示未保存状态。
- **材料、来源和恢复**　知识库引用在加入前按当前权限读取完整片段并核对来源版本。历史记录保留材料引用定位，恢复材料时重建相应来源；清空材料同步清理来源。待复核或部分成功的扫描结果需人工确认后才能进入 AI 依据，并保留实际页码和缺页提示。
- **审校、容量和交付**　审校快照覆盖正文、标题、材料、文种、规范、要求和批注。意见超过 200 条时优先保留高等级项并提示省略数量。材料、附件和引用合并校验单篇容量；导出备份可重新导入。交付版本记录公文版本、名称及附件摘要。

**升级提示**　从 v0.8.56 升级不新增数据库迁移、依赖或必填环境变量。请同步更新主服务和 `client/` 网页资源并刷新浏览器或桌面客户端。新版删除公文需提交所见版本，升级后请刷新已打开的旧页面。历史材料不会自动补出原始来源定位，恢复旧稿材料时请重新核对。[升级与回退](docs/生产环境离线部署.md#v0857-升级与回退)

**开发验证**　公文及关联 Node 回归 91 项、AI 与应用交接回归 16 项、端到端测试 11 项全部通过。真实 DOCX 和 PDF 已生成并回读核对正文、标题、主送和落款。`npm run check`、类型检查及相关文件 ESLint 通过。未使用生产数据库、真实远程模型、外部 OCR 或真实专题库验收。[验证与兼容边界](docs/design/Pivot公文写作25项修复与验收.md#本次执行结果)

## [v0.8.56] - 2026-12-17

### 音视频转写工作台、任务恢复、音轨处理与交付可靠性修复

本版完成音视频转写 17 项问题修复，覆盖未保存草稿、工作台导航、模型预热、音轨降混、后台租约、任务列表、纠错词表、字幕导出与过期文件回收。[逐项修复与验收](docs/design/Pivot音视频转写17项修复与验收.md) · [使用帮助](使用帮助.md#310-音视频转写)

- **草稿与导航**　保存中的修订字段锁定，冲突或失败保留可恢复文本；返回应用中心、关闭工作台或切换主工作区时保护未保存稿件。强制退出账号仍清理旧账号页面与在途请求，切换离开时停止并释放回听音频。
- **任务状态与上传**　上传中禁止重复提交、替换文件和刷新能力时提前解锁。任务与片段在同一数据库快照分页，列表刷新和迟到上传响应不覆盖其他任务详情。首次加载失败可在原任务内重试，完成和待处理片段不再混合显示。
- **恢复与容量**　内置语音模型预热和短时繁忙时，Worker 释放租约并将有界退避时间保存在数据库。服务恢复后从待处理片段继续，等待中的任务可取消；重试和新建共用每账号 5 个活动任务接纳上限。
- **音轨与词表**　多声道解码后按 100 毫秒时间窗检测相位抵消。明显抵消时选取有效声道，识别和回听使用相同音轨，相关片段标为待复核。支持热词的服务最多接收 100 个无冲突提示词；原话建议按内容匹配，用户词条及共享审核列表支持分页和筛选。默认本地识别不接收热词，界面明确说明词条仅用于复核建议。
- **交付与清理**　WebVTT 正文转义尖括号、与符号及字幕标记，TXT 和 SRT 保留各自格式。待处理失败段不再误入待复核列表。每日文件回收每轮最多处理 1000 项，单文件失败单独记录并允许后续批次重试。

**升级提示**　本版新增 PostgreSQL 迁移 `202612170101_transcription_recovery`，用于保存可恢复队列的下次领取时间和连续等待次数，并清除失败段重试后残留的复核标记。不新增依赖或必填环境变量。升级前等待旧 Worker 停止，备份数据库和转写原件目录；更新所有主服务、Worker 与网页资源，核对 `/version.json`。回退代码时保留新增列和迁移记录。升级不会重写历史任务中已混为静音的音轨，这类任务应使用原文件重新上传。[升级与回退](docs/生产环境离线部署.md#v0856-升级与回退)

**开发验证**　Node 专项及关联回归 88 项通过，Python 语音服务测试 11 项通过，语音设置和转写浏览器端到端测试 2 项通过。另验证 12 种音视频格式、两小时音轨 600 段时间轴及本地 FunASR 反相双声道对照。ESLint、TypeScript、迁移、关键索引、原始 SQL 和前端静态资源检查通过。全仓 `npm run check` 在架构治理阶段被同一工作区 PDF 工具文件超出既有字节基线阻断。真实长会议准确率、生产并发、GPU 和多实例部署仍需现场验收。[验证记录与限制](docs/design/Pivot音视频转写17项修复与验收.md#验证入口)

## [v0.8.55] - 2026-12-17

### 文字识别 27 项可靠性、复核与交付修复

本版完成文字识别应用 27 项问题修复，覆盖普通 OCR、文档解析（VL）、PDF 与 OFD 处理、人工复核、导出、业务分发和桌面目录接入。[逐项修复与验收](docs/design/Pivot文字识别27项修复与验收.md) · [使用帮助](使用帮助.md#35-文字识别)

- **任务与内容一致性**　失败页补跑保留已成功页面和人工修订，整份重新识别创建新任务；取消、迟到识别结果和并发保存均受作业锁、执行代次与内容版本保护。处理中禁止提交复核，草稿保存基线版本，冲突时先核对最新正文。
- **复核与协作**　低置信度、失败页和人工补录统一进入确认流程。分派收件箱按当前用户隔离，单人分派需一人确认，多人分派需两人确认，正文变化会重置旧确认。系统管理员可查看经过授权和局部脱敏的纠错差异。
- **识别与输入**　普通模式优先复用 PDF 原生文字，只对缺少文字层的页面调用 OCR；补齐文本型 OFD、BMP 和加密 PDF 的预检、执行与重试密码处理。批量预检按文件返回原因，可只提交通过项。
- **导出与预览**　修订后的正文会贯穿 TXT、Markdown、JSON、HTML、Word 和 Excel。修订导致坐标失效时，Excel 按正文导出并清除旧块映射；可检索 PDF 修正旋转页面、长文本、空结果和文字层回读校验。
- **分发与清理**　分发前检查任务状态、修订号、页覆盖和复核状态，法规入库要求完整来源，知识库部分交付必须明确确认缺页。分发和异步导出使用幂等回执与独占恢复，过期文件可重建，删除任务同步清理快照、区域候选、复核分派和分发记录。
- **界面与桌面接入**　修复连续上传、服务状态提示、详情弹窗焦点、窄屏复核、区域识别迟到结果和授权目录切换接收。任务列表新增分派收件箱，导出、分发和重试均保留当前版本提示。

**升级提示**　从 v0.8.54 升级不新增数据库迁移、依赖或必填环境变量。请同步更新主服务、文档处理进程和 `client/` 网页资源，重启服务并刷新浏览器或桌面客户端。升级不会重写历史 OCR 输出或已分发内容，重要材料请按原件逐页复核。[升级与回退](docs/生产环境离线部署.md#v0855-升级与回退)

**开发验证**　文字识别及关联回归共 137 项 Node 测试、5 项浏览器端到端测试全部通过；相关文件 ESLint、TypeScript 类型检查、`npm run check` 和原始 SQL 审核均通过。真实 OCR/VL 模型准确率、生产集群负载和正式桌面安装包尚未在本地环境验收。[验证记录与限制](docs/design/Pivot文字识别27项修复与验收.md#实际验证)

## [v0.8.54] - 2026-12-17

### 应用中心双栏工作台、发布版工作流运行表单优化与数据分析入口修复

- **应用中心布局重构**　主容器放宽至 `1640px` 并升级为左侧 `216px` 吸顶分类导航栏（含「全部应用」、各业务分类及「自动化能力 → 已发布工作流」与实时计数徽标）+ 右侧自适应主工作区，中窄屏自动展平为顶部横向导航条。右侧顶部新增带搜索图标的实时检索条与状态摘要，各业务分类独立成行并统一 3 列等宽排布。
- **已发布工作流快捷区**　在应用中心底部新增「已发布工作流」快捷卡片区，按账号隔离加载已发布工作流并支持直接打开运行表单或点击「查看全部」打开选择器；同步移除应用中心右上角冗余的「使用已发布工作流」按钮。
- **发布版工作流运行表单**　发布运行模式下自动隐藏无关的编排工具栏与编辑草稿恢复条；运行表单重构为柔和灰底上的 `780px` 居中主卡片，分区排布标题与版本胶囊、「编辑编排」入口、带警告竖条的依赖阻塞提示与「配置运行依赖」按钮、参数区及底部操作栏，全面适配浅色与深色主题。
- **数据分析入口修复**　修复从应用中心点击「数据分析」时因 `sessionStorage` 残留 `modeling` 而误入「数据建模」的问题：切换到「数据建模」不再覆盖数据分析的已存页签，应用中心打开「数据分析」且未显式指定建模页签时自动回退并清理残留状态。

**升级提示**　从 v0.8.53 升级无需新增数据库迁移、依赖或环境变量，同步更新主服务与网页静态资源（含重编译的 `chat.workspace.apps.css` 与 `chat.workspace.agent.css`）并刷新页面即可生效。[升级与回退](docs/生产环境离线部署.md#v0854-升级与回退)

**开发验证**　已运行 `npm run build:chat-css`、`node scripts/check_chat_assets.js`、ESLint（`apps-workbench-availability.js`、`workflow-product-run-form.js`、`data-analysis/core.js`、`data-analysis/events.js`、`tests/data-analysis-navigation.test.js`），以及 `tests/data-analysis-navigation.test.js`、`tests/data-analysis-manual-selection.test.js`、`tests/app-availability-client.test.js`、`tests/chat-workspace-template.test.js` 共 26 项测试全部通过；另以 Playwright 核对应用中心 `1920×1080`（浅色/深色）与 `390×844` 移动端以及发布版运行表单（含依赖阻塞告警）的浅色/深色布局。未运行全仓库 `npm test` 或真实后端工作流 E2E。

## [v0.8.53] - 2026-12-17

### PDF 工具脱敏、文本提取与任务重试修复

本版修复 PDF 工具的 21 项问题。使用「永久脱敏（栅格化）」时，系统会逐份检查文件的实际页数和全部遮盖区域。只要有一个区域超出范围，该文件就不会生成脱敏副本。[逐项修复与验收](docs/design/Pivot%20PDF工具21项修复与验收.md) · [使用帮助](使用帮助.md#36-pdf-工具)

**请复核历史脱敏文件。** 旧版可能在没有遮盖任何区域时仍显示成功。升级不会改写已下载或分发的文件。再次使用前请逐页查看实际画面，发现漏遮时请用可信原件重新生成，并替换已分发的副本。

- **文字与导出**　修复勾选 OCR 兜底后扫描页仍被漏掉、长页码清单被截短的问题。批量详情按文件列出未提取正文的页码和识别情况。Word、Excel 和比较报告不再把解析器生成的页码当作正文。Excel 的「序号」和「提取文本」之间新增「源页」列。
- **页面与表单**　合并前可以拖动文件或用按钮排序，单张图片也能转为 PDF。页面工作区可选择一份原件编排。修复旋转页导出变形、带密码转图失败、中文批注乱码及表单字段丢失问题。无法保留表单的合并会提示原因。
- **任务与版本**　重试创建新任务。部分完成的批次只重跑未完成的文件，已成功的输出和分发引用保留。取消后立即重试不再混入旧结果。删除版本时保留其他任务仍在使用的原件。
- **预览与核对**　修复手机预览遮挡翻页和返回按钮、快速切换时显示旧内容的问题。详情区分 PDF/A 验证结论和报告生成状态，展示优化前后体积。转图和比较复用解析器，进度轮询减少重复预检。

**升级提示**　同步更新主服务、文档任务进程和网页资源。对接方请使用重试响应中的新任务编号，并检查 Excel 列映射。[升级与回退](docs/生产环境离线部署.md#v0853-升级与回退) · [排查 PDF 问题](docs/deployment/日志审计与运维.md#排查-pdf-脱敏缺页与任务重试)

**开发验证**　修复阶段通过 149 项专项测试和 2 项端到端测试。升版后 `npm run check`、22 项定向测试与 2 项端到端测试通过，临时服务的 `/version.json` 返回 `v0.8.53`。两轮测试有重叠，OCR 使用本地模拟服务。[验证记录与限制](docs/design/Pivot%20PDF工具21项修复与验收.md#本次验证结果)

## [v0.8.52] - 2026-12-17

### 思维导图协作保存、数据刷新与导出修复

本版修复思维导图的 20 项问题。两人同时编辑不同分支时，后提交的一方会在最新协作状态上合并修改。多窗口草稿分别保存，数据刷新遇到人工改动时会先请用户核对。[逐项修复与验收](docs/design/Pivot思维导图20项修复与验收.md) · [使用帮助](使用帮助.md#37-思维导图)

- **保存与恢复**　修复普通内网 HTTP 下无法新建和保存的问题。另存过程中继续编辑，副本保留点击时的内容，后续修改留在原稿。发生版本冲突后重新进入工作台，可继续处理本地修改。关闭自动保存会取消尚未发出的定时保存和重试。
- **编辑与共享**　修改样式会保留多行文字，取消自定义填充后沿用主题底色。查看者的编辑入口同步停用，共享接收者可先另存再导出。窄屏可展开大纲和格式面板并选择导出格式。导图库按需加载可见行的缩略图。
- **数据转图**　另存副本默认关闭自动刷新。返回预览前的配置页会保留层级和汇总设置。空值和文字“（空值）”分别统计，长标签缩略时保留完整数值。资金分析导图按当前可见范围计数和分页。
- **生成与交付**　AI 整图和分支预览可返回重试，超长材料提示选取范围。同名模板更新最近保存的一份。原生 JSON 备份改用紧凑格式，Markdown 导入取消单独的 3 万字符限制。聊天 SVG 为长标题留出高度，大图导出失败后明确提示重试。

**升级提示**　请先保存各窗口中的修改，再同步更新服务、导出任务进程和网页资源。升级不会自动补回旧版本中丢失的编辑。已受影响的导图请核对历史版本或备份。[升级与回退](docs/生产环境离线部署.md#v0852-升级与回退) · [排查导图问题](docs/deployment/日志审计与运维.md#排查思维导图保存刷新与导出)

**开发验证**　12 月 16 日修复阶段通过 32 项导图专项、14 项关联回归和 1 项完整应用端到端测试。升版后 `npm run check`、12 项定向复测及 1 项端到端测试通过，临时服务的 `/version.json` 返回 `v0.8.52`。各批次有重叠，详见[验证记录](docs/design/Pivot思维导图20项修复与验收.md#验证记录)。

## [v0.8.51] - 2026-12-17

### 数据分析比对、导出与任务恢复修复

本版修复数据分析的 22 项问题。比对可以核对两张表的实际列名，后台查询可下载任务保存的全部结果，语义分析重试保留已经完成的批次。[逐项修复与验收](docs/design/Pivot数据分析22项修复与验收.md) · [使用帮助](使用帮助.md#33-数据分析)

- **比对与导出**　两表列序不同时，自动匹配唯一同名列，也可分别指定。相同项、差异项、仅单侧存在的主键和重复键分别统计。明细每页 100 条，导出按两侧数据版本重新核对。超过 20 万条分类明细时使用 CSV。
- **查询与清洗**　可视化查询按所选行数返回，金额列也可查找文字，百分号和下划线按原字符匹配。后台查询预览前 100 行，下载时复核来源版本与字段权限。均值和中位数只填空白，完整去重结果可用于月报。
- **图表与透视**　修复分组图小额数据被补零、保存视图后排序反转及图表 CSV 空行。透视占比按带符号的净合计计算，分母为零时不显示百分比。空白分类与同名文本分开统计。
- **智能分析**　问数依据分别显示查询返回和模型可见行数。全量语义任务逐行核对分块，拒绝空结果、错行及重复项。失败或取消后只重试未完成批次，来源版本变化时需新建任务。
- **仪表盘与资金分析**　手动和定时刷新会评估当前看板的告警。排队中的项目单独显示。按交易编号去重时，缺少编号的流水保留并提示笔数。建模节点输出已受理后，遇到安全记录待确认会重新读取原任务。

**升级提示**　同步更新服务和网页资源。旧页面请刷新后重新比对。历史文件和汇报保留原样，曾受错列、漏数影响的结果需用可信来源重新生成。[升级与回退](docs/生产环境离线部署.md#v0851-升级与回退) · [排查数据分析问题](docs/deployment/日志审计与运维.md#排查数据分析结果与任务状态)

**开发验证**　12 月 16 日修复阶段的 174 项 Node 专项与 7 项浏览器专项均通过。浏览器实测 120 条差异分两页显示，Excel 和 CSV 均导出 120 条差异。后台查询预览 100 条时，下载文件含 150 条记录。升版后 `npm run check` 通过，临时服务的 `/version.json` 返回 `v0.8.51`。验证范围和限制见[验证记录](docs/design/Pivot数据分析22项修复与验收.md#验证记录)。

## [v0.8.50] - 2026-12-17

### 数据建模计算一致性、治理与交付修复

本版修复 20 项数据建模问题，重点解决追加错列、统计口径偏差和跨页透视漏数。[逐项修复与验收](docs/design/Pivot数据建模20项修复与验收.md) · [使用帮助](使用帮助.md#38-数据建模)

- **追加与清洗**　追加文件按列名、数量和顺序核对表头。遇到错列、重名或空表头会停止追加，保留原版本。字段清洗默认保留第 61 列及之后的字段。配置超过上限时提示调整，防止条件或输出列被截掉。
- **指标与维度**　区间支持数值、文本和日期比较。百分比折算后只舍入一次。派生指标的筛选需设在基础指标或查询上。修改展示字段时默认成员键同步更新，显式指定的键保留。同一键对应多个展示值时，质量检查会指出冲突。
- **画布与迁移**　预览和保存输出只要求目标及上游完成配置。新预览提交时单独显示进度，历史任务加载不清空试算表单。从旧探索迁移时，模型详情加载完成后才能发起检查，避免漏掉新旧口径对照。
- **发布与复核**　草稿检查与已发布版本的数据刷新分别显示。复核页列出关联键、匹配情况、指标公式和附加条件。已共享模型可选择本次检查的有效复核记录发布新版本。
- **透视与导出**　透视按页读取单元格和小计，区分「未展示」和「无记录」。重开新保存的视图时恢复图形、指标或透视行列。CSV 和 Excel 分列保留单位、币种及成员匹配状态。
- **仪表盘与数据时效**　共享接收者可查看本人运行结果。定时刷新按最终状态计数，迟到的旧轮次不覆盖新状态。目录和详情按最早来源截止时间提示超期，结果区分来源覆盖不足和展示行数受限。

**升级提示**　同步更新网页资源、API 和分析 Worker。历史数据和已发布快照保留原样。曾调换表头追加、使用派生指标独立筛选或保存过宽表清洗配置的模型，请先核对原文件和口径。按列号读取导出文件的程序需适配新增列。[升级与回退](docs/生产环境离线部署.md#v0850-升级与回退)

**开发验证**　升版前的 133 项 Node 专项回归通过，后续 59 项回归和 2 项定向复测均通过，批次有重叠。最终 11 项浏览器测试同轮通过，包括迁移、交接、窄屏画布和 110 个组合的透视保存与重开。升版后 `npm run check` 通过，临时服务的 `/version.json` 返回 `v0.8.50`，聊天页与站内帮助已核对。未执行全仓 `npm test` 或生产验收。

## [v0.8.49] - 2026-12-16

### 全局参数、数据概览、应用中心与审计报表界面优化

- **全局参数页**　合并吸顶控制头与筛选工具栏，新增语义状态指示与已修改计数芯片；左侧分类目录增加主色激活指示条和「独立操作」分组分隔；参数行改为单行不换行排布并收窄数值输入框至紧凑宽度，布尔开关升级为滑动开关，详情折叠区横跨全宽单行展示结构化元数据并移除冗余的「操作人 ID」和重复的「默认来源」；终端访问控制与组织签名补齐独立生效标识、风险提示条与密钥徽标。
- **数据概览页**　将「查看用量审计」「前往系统监控」移至顶栏操作区；4 张核心 KPI 卡片支持点击联动切换下方趋势图与星期分布，补齐语义涨跌胶囊、周期日均与面积折线；每日趋势新增 4 格实时摘要条，模型用量排行改为左环右表布局；新增「使用效率与深度」（2×2 指标格）和「星期活跃分布与周期峰值日」（左柱图右 Top 3 明细）双栏洞察区；累计数据收紧为单行网格，在 `1440×900` 桌面视口下可一屏完整呈现且无垂直滚动条。
- **应用中心页**　桌面端目录网格升级为 3 列比例满行排布（现有 9 个应用对齐为 3×3 满行矩阵），去除分类外层大卡片套壳并补齐计数微标与延伸分割线；应用卡片改为图标与标题横向紧凑排布，全量切换为全局主题 CSS 变量并补齐「思维导图」「PPT 制作」专属图标配色，在 `1440×900` 桌面端一屏完整展示。
- **审计报表页**　筛选栏重构为左条件右操作双区布局，新增 4 格报表汇总条（总 Token、单日峰值、消耗最高用户与部门）；`renderBarChart` 接入全局主题变量适配浅色/深色并补齐底槽轨道、用户/部门差异化配色与占比显示；修复暗黑模式下报表卡片背景反白，以及趋势图首点为峰值时左上角 Y 轴最大值刻度与首点数值标签重叠的问题。

**升级提示**　从 v0.8.48 升级无需新增数据库迁移、依赖或环境变量，同步更新主服务与网页静态资源并刷新页面即可生效。[升级与回退](docs/生产环境离线部署.md#v0849-升级与回退)

**开发验证**　已运行 `npm run build:chat-css`、`node scripts/check_chat_assets.js`、`node scripts/check_safe_html_usage.js`、`node scripts/check_text_integrity.js`、ESLint（`admin-runtime-settings.js`、`usage-overview.js`、`apps-workbench-availability.js`、`stats.js`），以及 `tests/admin-runtime-settings-browser.test.js`、`tests/settings-page-contract.test.js`、`tests/app-availability-client.test.js` 共 25 项测试全部通过；另以 Playwright 核对四个页面在 `1440×900` 浅色/深色及 `390×844` 移动端的无溢出与单屏排布。未运行全项目 `npm test` 或真实生产环境验收。

## [v0.8.48] - 2026-12-16

### 法规查询、原文追溯与问答核验

- **按日期查法规**　修复双位数日期被截短、历史查询漏掉旧版的问题。按适用日期查有效条文时排除已废止条款，材料审查按业务日期做同样的核对。多个已复核版本的有效期重叠时，可从质量概览进入冲突队列。
- **高级检索与预设**　支持组合筛选法规全称、精确条号、正文关键词、效力状态和适用日期。新预设同时保留发布机构、管理状态、归档选项和检索模式。关键词结果可逐页查看，混合检索标明排序候选数及 300 条上限。
- **检索异常**　向量服务响应慢时及时返回已有的关键词结果。界面区分仅关键词、仅语义、检索失败和没有命中，失败后可按原条件重试。
- **原文与 PDF**　修复第 51 条起无法直达、整页末尾继续加载清空正文、PDF 原件无法预览的问题。支持章节跳转、跨页查找和同版本 PDF 对照，窄屏上下阅读。
- **问答与报告**　固定条文后只使用选定依据，切换范围时清除固定项。逐条核对法规名称、条号、来源编号和原文短引。回答中的编号可打开原文，Markdown、Word 和 PDF 报告沿用原编号，并单列未引用候选。
- **管理员待办**　「质量概览」新增失效或废止、版本效力冲突、缺少权威来源、定位异常四类队列。[使用帮助](使用帮助.md#34-法规查询与材料审查) · [10 项修复与 5 项增强](docs/design/Pivot法规查询修复与验收.md)

**升级提示**　从 v0.8.47 升级需执行 PostgreSQL 迁移 `202612160301_regulation_search_filters`。旧预设保留已保存的条件，原先未存储的字段需要重新填写并保存。[升级与回退](docs/生产环境离线部署.md#v0848-升级与回退) · [故障排查](docs/deployment/日志审计与运维.md#排查法规检索与原文追溯)

**开发验证**　升至 v0.8.48 后，隔离 PostgreSQL 环境中法规查询、材料审查及相关回归共 146 项通过，未跳过。另核对了旧预设迁移、版本接口及帮助页。两页 PDF 的预览与翻页在升版前验证。未进行生产迁移、全项目回归、生产规模压测或真实大模型回答质量评测。

## [v0.8.47] - 2026-12-16

### 模型请求分类排队

- **交互请求**　普通聊天、OpenAI 兼容补全、公文和即时问答默认最多合计排队 15 分钟。全局、单模型、共享端点和重新申请全局名额共用同一个截止时间。开始推理后，排队计时结束。
- **后台任务**　PPT 预检、大纲、制稿和精排，以及智能体、工作流、制度审查、知识库编译与评测、全量语义分析等任务不设固定排队时限。已入队的请求有空位后自动继续。主动停止、任务取消、明确指定的预算及端点保护仍然有效。
- **辅助调用**　标题生成、意图判断、记忆抽取、动作审查、经验提取和模型能力验证沿用各自已启动的等待预算，通常为 120 秒。切换队列不重新计时，超时后按业务回退或报告失败。
- **并发与取消**　等待繁忙端点时先归还全局名额，其他可用端点仍可接单。轮到该请求后重新申请全局名额并复核熔断状态。取消排队会移除请求并释放已取得的名额。队列满和过载保护继续生效。
- **等待提示**　PPT 制作、智能体任务详情、对话任务卡和全量语义分析显示本实例的排队状态与等待时长。取得名额后恢复正常进度。系统监控显示请求类别。[使用帮助](使用帮助.md#83-任务一直在等待或运行了很久怎么办)

**升级提示**　从 v0.8.46 升级无需新增数据库迁移。同步更新主服务、执行进程和网页资源。已有交互排队设置优先。旧站点若要从 5 分钟延长到 15 分钟，在「设置 → 全局参数 → 并发与队列」将两项交互排队时限均设为 900 秒。后台排队策略随代码升级生效。[设置与验收](docs/deployment/日志审计与运维.md#模型请求分类排队) · [升级与回退](docs/生产环境离线部署.md#v0847-升级与回退)

**开发验证**　升版前，391 项交互与智能体相关测试、281 项 PPT 与后台任务相关测试通过。升至 v0.8.47 后，项目检查和 55 项专项复测通过。各组有重叠。模拟时钟覆盖跨队列剩余时间、等待一天后继续或取消、辅助预算和繁忙端点让出名额。浏览器验证了 PPT 排队提示与恢复。未在生产 FastLLM 上压测。

## [v0.8.46] - 2026-12-16

### 工作流审批、发布与运行修复

- **审批与延时**　修复人工审批请求无法创建、延时到期后流程不再继续的问题。审批通过或延时结束后，任务从等待处恢复。快速确认和重复唤醒不会重复启动下游步骤。
- **运行与重试**　每次运行最多支持 100 个输入参数，修复第 51 项起被丢弃并误用默认值的问题。提交结果不明时，在当前页面原样重试会沿用提交标识。共享接收者可以重跑仍有权使用的原发布版。指定节点续跑会重新计算选定范围，保留可复用的上游结果。
- **数据变更触发器**　切换连接、查询或水位字段时重新确认读取起点。查询被截断、水位缺失或未前进时，保留原进度并提示检查，避免跳过尚未读取的记录。
- **发布与回退**　重新发布旧版本会留下独立记录。同一秒内连续发布时，普通运行按实际发布顺序选版。回退历史发布或触发自动熔断时，不会撤下较新的当前版本。
- **逐项调用与结果**　同批子工作流使用同一发布版本。空数组、继续处理和丢弃失败项可正常返回，未完整处理的批次会明确提示。恢复大结果时读取完整内容。条件分支按实际命中情况生成最终答复。
- **列表与调试**　先按可见范围筛选工作流，再搜索和分页。历史记录按工作流或草稿区分，定义、输入不符或结果不完整时阻止复用。关闭结果弹窗后，后台刷新不会再次弹出窗口。

**升级提示**　本版调整 PostgreSQL 工作流发布记录的唯一约束。升级前备份数据库，停止旧版写入进程。回退程序时须同时核对数据库兼容性。[升级与回退](docs/生产环境离线部署.md#v0846-升级与回退) · [运行帮助](使用帮助.md#63-运行工作流与下载结果) · [运维排查](docs/deployment/日志审计与运维.md#排查工作流等待重试与数据遗漏)

**开发验证**　升版前，工作流及相关模块的 513 项 Node 测试和 28 项浏览器测试通过。结果来自隔离测试环境，未进行生产部署或全库验收。[18 项修复与验证范围](docs/design/Pivot工作流修复与验收.md#逐项核对)

## [v0.8.45] - 2026-12-16

### 长期记忆的遗忘、纠正与召回修复

- **遗忘与擦除**　编辑或删除长对话时，系统会撤回整段消息对应的记忆来源并取消相关排队任务。删除智能体任务或来源会话时，同步处理关联的学习记录。擦除个人数据会清理任务里单独保存的记忆副本并保持长期记忆关闭，重新开启后旧抽取任务也不能写回。
- **确认与纠正**　关闭自动记忆后，仍可在总开关开启时明确要求保存。新偏好需要确认时，旧值在确认前继续有效。设置未来生效日期后，到期再切换。多个页面同时编辑时，过期的选择会提示重新核对，避免误改、误删其他记录。
- **抽取与召回**　修复把问句、引语和临时要求误记为偏好的问题，保留“仅限当前会话”等限制。处理中文事实键、数值正负号和否定表达。普通问题也会优先考虑当前会话和项目的回答偏好。向量保存、编辑、合并和后台补算统一使用兼容格式。
- **来源与后台任务**　「设置 → 长期记忆」可筛选「来源待复核」。复核完成后保留原有禁用或待确认状态。到期的抽取任务会自动重试，过期的执行者不能覆盖新结果。部分候选跳过时，分别统计任务结果和候选数量。
- **管理与评测**　合并后可按新增内容搜索。检索评测支持指定会话、项目及“不应召回任何记忆”，执行失败单独计数。智能体按实际请求记录保留的记忆，导出时开关与正文读取同一快照。切换账号或快速翻页后，迟到的列表响应不再覆盖当前页面。

**升级提示**　本次长期记忆修复包含 PostgreSQL 数据迁移。升级前请备份数据库，停止旧版抽取进程，并在升级后核对待复核来源和向量补算情况。[升级与回退](docs/生产环境离线部署.md#v0845-升级与回退) · [操作帮助](使用帮助.md#72-管理长期记忆与个人偏好) · [运维排查](docs/deployment/日志审计与运维.md#排查长期记忆未生效或仍被使用)

**开发验证**　升版前，48 个相关测试文件共 547 项通过，未跳过用例。项目检查、ESLint 和 TypeScript 检查通过。验证使用隔离数据库、模拟向量和本地流式服务。真实模型准确率、生产规模迁移和多实例长时间运行仍待目标环境验收。[29 项修复与验证范围](docs/design/Pivot长期记忆一致性修复与验收.md#逐项核对)

## [v0.8.44] - 2026-12-16

### 长时间模型推理与任务等待优化

- **生成类调用**　普通对话、OpenAI 兼容接口、智能体、工作流、公文、知识问答、Wiki、数据分析和制度审查不再设置单次推理倒计时。非流式等到完整结果，流式不按首响应、帧间空闲或生成总时长中止。思考参数或 JSON 格式不兼容时的重发仍响应取消。
- **设置精简**　取消按生成场景配置时限的入口和长推理预设。「设置 → 全局参数 → 并发与队列」只需按需调整「辅助模型等待时间」和「PPT 精排并发数」。标题、意图判断、记忆抽取、只读动作审查、经验提取、向量生成和模型能力验证共用 120 秒默认值。排队、健康检查和普通工具执行保留各自的保护。
- **智能体与自动化**　新任务在未明确指定时间预算时不再自动写入运行截止。模型、委派和内容校对节点不再套用普通工具的默认时限。已保存的任务与审批预算、显式节点时限、用量、步骤、风险和权限约束继续有效。
- **委派及验收**　子任务区分自动填入的普通工具时限和明确指定的时限。验收前在同一个数据库事务内复核并推进状态，防止预算截止与正常收尾同时发生时重复写入。
- **网页操作与后台任务**　流程拟稿、资金解读和法规问答支持长时间等待与取消。能力验证、独立裁判和手动经验提取支持后台提交与进度查询。临时查询失败只重试读取，任务结果按当前账号和权限获取。
- **并发与故障**　应用排队中断会归还已取得的并发名额。标题、记忆抽取和工具规划纳入并发控制，单模型和共享端点共用一段排队时间。调用方取消、本地校验和排队失败不累计为端点故障，真实连接故障和上游网关 504 仍参与熔断。

### 长推理提醒与单条请求停止

- **实时列表**　系统最高管理员打开「设置 → 系统监控 → 服务与资源」，可按请求查看当前实例的模型、使用账号、用途、任务或会话编号、精排页码、排队和推理耗时。流式请求显示距上次上游数据的时间。列表不展示模型输入、输出、服务地址或密钥。
- **持续时间提醒**　单次推理达到 10 分钟时提示，达到 30 分钟时告警。提醒显示在「运行概览 → 慢查询与异常告警」，沿用已有告警通道。排队时间另计，提示和告警均不触发中止或熔断。
- **人工干预**　确认后仅停止所选的排队或推理请求，操作写入审计。已结束的请求不能再次停止。长任务可在原记录核对进度，按需从检查点继续。该功能以执行进程为范围，多实例部署请核对实例编号。[监控与恢复](docs/deployment/日志审计与运维.md#监控和停止单条模型请求)

**监控验证**　本地 303 项重点回归通过。使用模拟时钟验证 10 分钟和 30 分钟分别提醒且不中断请求，使用本地 HTTP 服务验证排队、推理、流式接收期间的停止和并发释放。浏览器覆盖 1440、390 和 320 像素宽度、确认期间换序及切换账号。未连接生产 FastLLM 或外部告警接收端。

### PPT 逐页精排超时与模型端点熔断修复

- **制作过程**　预检、材料提取、大纲、制稿、视觉规划、逐页精排、修复、视觉检查和故事线生成等待模型返回。去掉旧版约 83 秒提前中止和网页 150 秒等待限制。精排默认单路，已保存的并发值优先。
- **取消与恢复**　多个请求共用一次兼容预检，最后一位等待者退出后中止上游。活跃的制稿、大纲、整稿检查及故事线任务按有效租约续期，停止、取消和租约丢失仍会中断执行。逐页记录区分排队、熔断、连接中断和网关超时，同页重复提示合并显示。
- **排查**　先核对实际进入模型推理的轮次及排队耗时。遇到熔断时不立即反复提交，模型恢复后从检查点继续。[排查方法](docs/deployment/日志审计与运维.md#逐页-ai-精排超时与端点熔断)

### OpenAI 兼容接口断连处理

- 对外聊天补全和文本补全不再使用 180 秒或保存的非流式等待值。客户端排队时断开会移出队列，推理期间断开会取消上游并释放名额。批量请求停止后不再发送后续条目。
- `499 / CLIENT_CLOSED` 表示响应完成前连接已断开。若集中在约 120 秒，仍需核对调用程序和网关。FastLLM 的 `is_disconnected` 单独不能判定原因。[断连排查](docs/deployment/日志审计与运维.md#排查-openai-兼容接口非流式超时)

**升级提示**　同步更新主服务、后台工作进程和网页资源。模型等待与监控功能本身无需新增数据库迁移。旧生成时限值保留以便回退，本版不再读取。长时间无响应的模型可能持续占用名额，请监看端点负载并在需要时手动停止。[配置说明](docs/deployment/日志审计与运维.md#配置长时间模型推理) · [升级与回退](docs/生产环境离线部署.md#v0844-升级与回退)

**开发验证**　469 项重点回归通过，覆盖非流式等待、流式首响应和帧间停顿、PPT 长任务续期和恢复、主动停止、已保存预算及真实网关错误。补充并发收尾保护后，139 项相关回归通过。各组有重叠，使用本地模拟模型和隔离测试数据库，未连接生产 FastLLM 验收。

## [v0.8.43] - 2026-12-16

### 知识库工具栏精简与文档重建入口优化

- **单份重建**　可编辑文档在「删除」左侧提供「重建」，失败文档原来的「重试」也统一为「重建」。操作只影响当前文档，保留列表勾选。文档正在处理、缺少原文件或该文档的单独重建任务尚未结束时，按钮置灰并提示原因。
- **勾选重建**　「批量重建」从「批量治理」移到列表上方。勾选后，它与「批量删除」并排显示，重建在左，删除在右。支持跨页勾选，每次最多重建 100 份，提交后只取消已入队文档的勾选。「批量治理」仍可按筛选范围重建失败或部分就绪的文档，并管理任务进度。
- **精简工具栏**　右上角保留「上传文档」「带着资料去聊天」「知识工具」「批量治理」四个入口。「刷新」移到筛选条件旁。「知识工具」集中提供检索与治理、Wiki 综合、召回测试、知识图谱、新建专题库和新建标签。
- **操作列左对齐**　「操作」表头与各行首个按钮左对齐。桌面端横向滚动时操作列固定在右侧。窄屏下「批量重建」和「批量删除」一起换行。
- **重建进度百分比**　打开「批量治理 → 重建进度管理」，可查看每项进行中或已暂停任务的进度条和百分比。单份文档按已索引分块更新。批量和全库重建计入正在处理的文档进度，跳过的文档不计入本批。进度自动刷新，暂停时保留最近上报值。任务结束前最多显示 99.9%。完成后在「最近完成/终止记录」中核对已索引和失败份数。

**升级提示**　同步更新服务端、知识库索引 Worker 和网页资源。旧服务未上报分块进度时，页面按已处理文档份数显示进度。沿用现有权限，无需数据库迁移。[重建操作帮助](使用帮助.md#46-管理知识库重建任务) · [列表验收](docs/deployment/知识库生产验收与恢复演练.md#文档列表与重建入口) · [进度验收](docs/deployment/知识库生产验收与恢复演练.md#重建进度百分比)

**开发验证**　120 项相关测试和 28 项端到端测试通过，覆盖上传、重建、检索、引用回溯和权限。操作列改为左对齐后，3 项知识库浏览器测试通过，并在 1440、390 和 320 像素宽度下核对了表头与各行按钮的起始位置。增加进度百分比后，51 项专项测试和 6 项端到端测试通过，覆盖分块进度上报、暂停恢复、重试和窄屏布局。未进行生产环境验收。

## [v0.8.42] - 2026-12-16

### 对话中断与保存失败的审计修正

- **生成中删除会话**　修复了删除会话后仍尝试保存未完成回复，导致网页记为「中断」、后台误报「回复保存失败」的问题。服务端确认会话已删除后，停止生成并放弃保存，网页请求和后台轮次均记为「已取消」。删除与回复提交同时发生时，保存前会再次核对会话状态。
- **主动停止和断网**　点击「停止生成」后，正常停止的请求和轮次均记为「中断」。已有可保存的正文会保留为未完成回复，没有正文时不会新增错误消息。仅连接断开时，支持后台续跑的对话按实际处理结果记录。
- **失败原因**　审计列表用中文区分回复保存失败、原提问变化、原回复更新或移除、编辑期间会话历史变化。详情保留原始原因码，可按操作编号追踪同一轮请求和后台记录。旧记录只更新显示文案，保留原有结果和原因码。

**升级提示**　从 v0.8.41 升级时，同步更新主服务与网页资源，无需新增数据库迁移、依赖或环境变量。[操作帮助](使用帮助.md#74-管理员如何追踪操作和导出日志) · [原因码排查](docs/deployment/日志审计与运维.md#排查对话中断取消和保存失败) · [升级与回退](docs/生产环境离线部署.md#v0842-升级与回退)

**开发验证**　本地隔离环境中 84 项相关测试通过，覆盖等待模型响应时删除会话、流式输出中主动停止、删除后立即断线、提交时发现会话已删除、模拟回复保存故障，以及桌面和窄屏下的审计列表与详情。未进行生产环境验收。

## [v0.8.41] - 2026-12-16

### PDF 工具在线预览与提取文本增强、模型权限与界面细节优化

- **PDF 工具多格式在线预览**　PDF 工具任务详情的产物卡片新增「预览」入口，服务端新增 `GET /api/apps/pdf-tools/outputs/:id/preview`（复用既有鉴权、归属校验、Word 排版解析与 Excel 多表解析服务），前端支持 PDF 分页画布（PDF.js）、Word 沙箱排版预览、Excel 多工作表切换表格、图片大图、Markdown 富文本及纯文本/JSON/CSV 格式化预览，并提供「复制文本」与「下载文件」。
- **PDF 提取文本页码、密码与 OCR 兜底**　「提取文本」补齐页码范围（`pages`）与授权密码透传，新增「无文本页自动 OCR 兜底」选项（复用统一文档处理底座仅对无内嵌文本页调用 OCR）；任务详情对未检测到内嵌文本层的扫描/照片页和已自动 OCR 兜底的页码给出明确提示。
- **PDF 工具配置面板排版优化**　统一左侧下拉框、输入框及文件选择框为 `30px` 高度与紧凑字号（`0.74–0.76rem`），修正辅助提示继承粗体与字号大于标签的问题，并收紧整行复选框间距。
- **知识库模型配置条与模型能力验证弹窗优化**　知识库顶部检索模型摘要改为紧凑自适应胶囊（与同排按钮 `32px` / `8px` 对齐、消除宽屏通栏空白与嵌套边框，突出模型名与重排序方式）；「模型能力验证」弹窗显式设置 `height: auto` 消除底部空撑，评测状态改为桌面端 2×2 网格并隔离同名样式串扰，整体高度压缩约三分之一。
- **已关闭全局模型可见性收口与内网 HTTP 复制兼容**　系统最高管理员（`admin`）关闭全局模型后，普通管理员与普通用户在模型配置列表均不再显示该模型且无法对其发起测试；审计日志详情「复制详情」与 PDF 产物预览「复制文本」统一接入既有剪贴板工具（`writeTextToClipboard`），在非 HTTPS 内网生产环境自动降级为 `execCommand('copy')`。

**升级提示**　同步更新主服务与网页静态资源（含合并压缩样式 `chat.workspace.apps.css`、`chat.workspace.knowledge.css`、`chat.workspace.settings.css`），重启后端使新增的 PDF 预览接口生效；无需数据库迁移。Docker 部署时请确认 `.env` 中 `DOCUMENT_QPDF_PATH=` 留空（勿保留 Windows 路径），以自动使用镜像内置的 `/usr/bin/qpdf`。[升级与回退](docs/生产环境离线部署.md#v0841-升级与回退)

**开发验证**　`npm run build:chat-css`、`node scripts/check_chat_assets.js`、`node scripts/check_syntax.js`、`npm run check:safe-html`、`npm run check:standards:changed` 及改动文件 ESLint 均通过；专项单测 `tests/settings-page-contract.test.js`（15/15）、`tests/pdf-tools-contract.test.js` + `tests/pdf-engine-execution.test.js` + `tests/pdf-tools-browser.test.js`（10/10）、`tests/model-status.test.js`（2/2）全部通过。未执行浏览器端实机截图及生产 OCR 压力验收。

## [v0.8.40] - 2026-12-16

### 知识库索引恢复与图谱查询优化

- **索引写入**　多行分块写入因语句超时回滚后，本次索引从该批开始逐条写入。暂存图谱分批清理，清理与事实重算一起提交。重建失败时保留已发布的索引和引用。
- **图谱概览与孤立实体**　打开图谱时先显示实体和关系，再加载统计。完整统计超时时尽量显示基础计数，以 `+` 标明数量下限，未完成的质量分和孤立数不显示为零。筛选孤立实体时分别核对有效入边和出边。
- **图谱搜索与两跳展开**　按账号权限和资料范围筛选候选，再读取对应证据。第二跳超时仍可查看直接关系和原文来源。
- **图谱自动补建**　图谱批次失败时，正文仍可发布和检索。后台按当前资料版本补建，保留分块和引用。看到「图谱待重试」时，资料所有者可单独重建该文档的图谱。
- **来源失效**　停用、删除、归档或过期时，图谱证据失效与统计重算在同一事务中完成。中途失败会回滚，重试时也会核对已失效证据关联的事实。
- **检索与巡检**　全文检索和补充查询共用时限，补查超时保留已有命中。向量巡检按页轮转，超时后缩小批次，单份资料仍超时时先检查后续资料，下一轮遍历再试。
- **资料质量**　先按账号和文档名汇总反馈，避免同名资料与反馈逐条重复关联。重复资料检查排除暂存和未就绪记录，每组最多预览 20 份，保留实际总数。

**升级提示**　从 v0.8.39 升级将执行 1 项 PostgreSQL 迁移，新增 2 个图谱事实索引。请在低峰期同步切换主服务、后台任务进程和网页资源，无需全库重建。[升级与回退](docs/生产环境离线部署.md#v0840-升级与回退) · [操作帮助](使用帮助.md#44-专题权限与知识图谱) · [超时排查](docs/deployment/日志审计与运维.md#排查知识图谱统计超时)

**开发验证**　本地隔离环境中，60 个测试文件的 652 项相关测试通过，覆盖超时回退、停用回滚、补建、权限隔离、引用保留和浏览器交互。未进行生产环境验收。[验收与恢复演练](docs/deployment/知识库生产验收与恢复演练.md#图谱超时与补建)

## [v0.8.39] - 2026-12-16

### 知识库 PDF 自动分批识别与断点恢复

- **上传一次，自动续批**　知识库直接读取 PDF 中已有的文字，只对缺少文字的页面执行 OCR。默认每批 10 页，每份文档最多识别 1,000 个扫描页。全部计划批次结束后，系统按原页序汇总正文并统一建立索引。
- **失败页单独重试**　先处理尚未尝试的页面，再对失败页额外重试，默认最多 3 次。同一原件恢复处理时复用已保存的识别结果。暂停或终止后，旧任务不能覆盖新任务的页面缓存。
- **查看进度和缺页**　资料列表与「详情」显示已取得正文的页数和原件总页数。遇到「部分就绪」时，可查看未处理页、失败页和正文截断提示。旧文档可点「续处理」，无需重新上传。
- **调整资源用量**　管理员可在「全局参数 → 知识库与检索」调整每批页数、单文档上限、自动续处理、重试次数和并发页数。默认每个服务进程同时处理 2 页。正文字符上限独立生效。

**升级提示**　同步更新服务端、知识库索引 Worker 和网页资源，无需新增数据库迁移。历史资料不会因升级自动重建。[操作帮助](使用帮助.md#扫描版-pdf-如何处理) · [参数与故障排查](docs/deployment/日志审计与运维.md#知识库-pdf-识别与续处理) · [升级与回退](docs/生产环境离线部署.md#v0839-升级与回退)

**开发验证**　157 项相关测试通过，覆盖千页模拟调度、真实 PDF 配合模拟 OCR 的中断恢复、页码回溯、权限隔离及桌面和手机布局。未使用生产 OCR 服务做千页压力测试。[验收与恢复演练](docs/deployment/知识库生产验收与恢复演练.md#扫描版-pdf-自动续处理)

## [v0.8.38] - 2026-12-16

### 审计日志逐条显示、快捷视图与后台轮询优化

- **结果列改为彩色文字**　去掉表格内的胶囊底色和圆角边框，保留中文结果、悬停提示和详情弹窗中的状态徽标。成功用绿色，失败、拒绝和中断用红色，已接纳用蓝色，待处理、部分完成、已取消和已跳过用橙色，未知用灰色。
- **区分日志视图**　「重点日志」显示业务操作、安全事件和任务异常。仅进入设置、打开应用或例行查阅日志的记录可在「全部日志 → 日常访问」中查看。配置变更、访问被拒和设置加载失败仍在重点日志中显示。「后台与系统日志」集中展示轮询、健康检查、计划调度及任务状态。任务失败、拒绝、中断和部分完成在两个专项视图中都能查到。
- **按视图筛选**　新增「日常访问」和「任务状态」两个类别。输入操作名或编号时保留当前视图，点详情中的追踪按钮可切换到全部日志。要核对包括轮询在内的全部拒绝记录，请选「全部日志」「全部类别」和「结果 → 拒绝」。
- **稳定表格高度**　取消重复日志折叠和行内展开。三个视图均按时间逐条展示，每页最多 15 条，每条占一行。重复请求保留各自的序号、时间和详情，翻页时满页表格高度一致。
- **保留追踪和导出**　登录尝试、配置修改、删除、导出和授权变更逐条保留。点击详情中的追踪按钮可查看相关原始记录。CSV 逐条导出当前视图的全部筛选结果，合规包仍按全站日期范围生成。
- **减少无效请求**　公告读取连续失败后延长自动刷新间隔。桌面交付设备心跳失败时跳过当轮任务领取，轮询异常时逐次延长等待时间，最长 5 分钟。恢复成功后按正常频率轮询。

**升级提示**　同步更新服务端和网页资源。桌面交付的调整需要重新打包并更新桌面客户端。无需数据库迁移，不改写历史记录。[升级与回退](docs/生产环境离线部署.md#v0838-升级与回退) · [管理员使用帮助](使用帮助.md#74-管理员如何追踪操作和导出日志) · [排查后台拒绝和健康检查失败](docs/deployment/日志审计与运维.md#排查后台拒绝和健康检查失败)

**开发验证**　视图细分后，29 项审计及设置专项测试和 10 项浏览器端到端测试通过。已核对各视图的列表和 CSV 一致性、旧记录归类、桌面与 390 像素窄屏等高显示、详情追踪、账号切换以及 50,001 条记录的分页与导出。`npm run check`、类型检查及改动文件 ESLint 通过。结果列调整后，已复测审计页面，并在浅色桌面和深色窄屏核对 10 种结果的文字、颜色和行高。未在生产环境测量日志量或查询耗时。

### 独立安全记录巡检与登录、设备审计修复

- **区分安全巡检阶段**　分别报告查询启用状态失败和持久确认失败。数据库连接异常时补充连接池状态及下次重试等待时间。定时巡检最多退避 5 秒，权限变更后的即时确认和读取校验保持不变。[排查独立安全记录确认告警](docs/deployment/日志审计与运维.md#排查独立安全记录确认告警)
- **核对登录结果**　修复登录验证在断连后结束时，审计出现「登录成功」却显示「未知」的问题。登录时数据库连接超时返回服务暂不可用，凭证失效或验证未通过仍保留拒绝记录。历史记录不改写。
- **设备并发轮询**　连接器和文件交付分别复用各自正在进行的租约回收，设备校验和任务领取仍独立执行。连接断开后，只有确认无任务或授权未变的正常轮询才免记中断。真实领取、授权变更和未确认的中断仍保留。[排查登录及设备请求中断](docs/deployment/日志审计与运维.md#排查登录及设备请求中断)

**开发验证**　115 项审计、认证、轮询及交付相关测试、12 项独立安全记录测试和 5 项浏览器端到端测试通过。已模拟连接失败、响应前断连及迟到结果，并在隔离数据库验证并发领取和安全记录恢复。未连接生产数据库，生产超时的具体诱因和待确认数量仍需现场核对。

### 后台任务数据库连接超时与重复告警修复

- **减少重复告警**　修复法规导入和知识库索引轮询在等待同一数据库操作时重复登记错误处理的问题。同一次失败只报告一次，不同任务和后续重试的失败继续保留。
- **连接紧张时暂缓轮询**　知识库索引、全库重建、评测、来源同步、法规导入、工作区记忆来源和智能体事件投递在连接池已满时暂缓新一轮请求。遇到建连或等待超时后逐步延长重试间隔，最长 60 秒。个人学习任务等下一轮调度。已领取任务的续租和提交继续执行。
- **便于排查**　连接超时日志补充故障阶段和连接池快照。索引与法规导入在启动恢复时遇到连接超时会自动重试。无需修改数据库结构或连接池配置。[排查多个后台任务同时连接超时](docs/deployment/日志审计与运维.md#排查多个后台任务同时连接超时)

**开发验证**　99 项专项测试通过，覆盖重复定时触发、连接失败退避、恢复后重新领取、在途续租以及停机等待。连接故障用模拟超时验证，未在生产环境复现数据库故障。

## [v0.8.37] - 2026-12-16

### PPT Master 原稿自动复核与逐页排版修复

修复自主制作普通文字稿时，未选内置模板就跳过原稿复核、少量待核对项又使整稿退出逐页精排的问题。

- **按原稿核对数字**　自由设计、内置模板和快速初稿在收齐页面后核对原稿快照。标题或正文中的数据缺少出处时，系统查找唯一匹配的完整原句。引文过短时，按指标、数值和单位补回测算范围、工期区间及适用条件。同额不同方案、单位冲突或出处不明的条目继续待核对。
- **保留所选排版方式**　允许标记的少量缺项不再中断整稿精排。初稿只显示占位文字，新任务的「查看逐页检查」保留候选内容和原因。明确要求引文或同页集中缺失依据时，仍保留检查点，等待补充。
- **减少换行误报**　旧执行器无法合并回读多个文本框时，系统将同一要点中位置、样式和原文均匹配的相邻行写入同一文本框。跨组、隐藏内容和断开的数字不能拼接成依据。
- **兼容旧检查点**　符合条件的纯文字模板稿可按新规则再复核一次。旧记录缺少原稿摘要时保留待核对提示。已交付文件保持原样。

**开发验证**　演示模块 502 项测试全部通过。隔离回放中，第 2 页的 4 条分行正文均恢复识别，整稿 8 页、45 项回读通过。原任务未留存两处占位前的文字，自动补齐能力另用原稿构造的两条样例验证。[验证记录与限制](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#812-v0837-原稿自动复核与逐页排版) · [操作帮助](使用帮助.md#31-ppt-制作) · [故障排查](docs/deployment/日志审计与运维.md#排查-ppt-master-自主制作问题) · [升级与回退](docs/生产环境离线部署.md#v0837-升级与回退)

### 审计日志折叠行布局与逐条查看优化

- **统一表格布局**　修复「设置 → 审计日志」中重复请求折叠后显示为整行粗体文字、无法按表头对照的问题。折叠行与普通日志使用相同的 12 列布局、36 像素行高、边框和结果徽标。
- **展开与追踪**　每组默认显示最新一条记录，可直接查看该条详情。点击序号旁的条数，或聚焦后按回车键或空格键，即可展开或收起其余记录。展开后每条记录只显示一次，可逐条查看详情和追踪请求。
- **时间与序号**　加宽序号列和时间列。折叠时显示首次至末次请求的时间范围，同一秒内的请求只显示一个时间，跨午夜时标明「次日」。展开后各条记录显示原始序号和各自的时间。

本次仅调整列表展示。重复请求的分组规则、筛选和权限保持不变，总条数、分页和 CSV 导出仍按原始记录计算。[管理员使用帮助](使用帮助.md#74-管理员如何追踪操作和导出日志)

**开发验证**　23 项审计相关测试、4 项端到端测试、`npm run check` 和改动文件的 ESLint 检查均通过。已在桌面和 390 像素窄屏下核对页首、页尾的列对齐和展开操作，并用模拟数据检查五位数序号、跨日时间、长详情、空结果和查询失败提示。未运行全项目完整回归，未在生产环境验证。

## [v0.8.36] - 2026-12-15

### PPT Master 周计划与报价引文复核修复

修复「PPT Master 自主制作」在清单核验时因软件版本号、合并周次或重复报价而反复要求补充引文的问题。

- **区分说明和业务数字**　`.NET 10` 等版本标识和「两项均不含税费」这类范围说明不再单独触发数字核验。同句中的金额、数量和完成情况仍按原规则检查。
- **按原表恢复工期**　合并描述能唯一对应一张完整周计划表时，按原行恢复阶段和周次。报价按所属方案核对，保留金额、单位和可定位的参考价说明。
- **从检查点继续**　部分旧任务可以再用原材料复核一次。看到「可直接继续」时，保持原模型、留空补充说明，点击「从检查点继续」。本次续作使用程序排版，不增加模型调用。整稿复检后若只剩部分原问题，保留已核实的修改，按最新项号提示待补内容。

**开发验证**　本机一份八页任务解决了 10 项待核对问题，PPTX 回读 46 项，8 页渲染检查通过。第 8 页保留一条局部对比度提示。[验证记录与限制](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#811-v0836-周计划与报价引文复核) · [操作帮助](使用帮助.md#31-ppt-制作) · [故障排查](docs/deployment/日志审计与运维.md#排查-ppt-master-自主制作问题) · [升级与回退](docs/生产环境离线部署.md#v0836-升级与回退)

## [v0.8.35] - 2026-12-15

### PPT 原生导入直选、悬浮状态提示与文稿库彻底删除优化

- **原生 PPTX 入口极简化与直选导入**　彻底移除与统一文稿库重复的「继续编辑 PPTX」卡片、单卡导入中间页及 `#presentation-native-picker-modal` 弹窗；文稿库菜单项收口为「导入本地 PPTX」，点击后在用户手势内直接弹出系统 `.pptx` 文件选择器并进入解析编辑，若原稿服务离线则在进度卡片内提供「重试导入」与「重新选择文件」；标准编辑器「导出」下拉菜单新增「以原生 PPTX 微调」按需桥接入口；从文稿库重新打开原生原稿时自动衔接恢复进行中任务与最近导出的 MP4 下载。
- **非侵入式悬浮状态与进度提示**　优化原生 PPTX 编辑器打开、解析与保存期间的 `#presentation-native-status` 布局样式：未载入文稿时以画布中央紧凑悬浮进度卡片呈现，已进入三栏编辑态时改为底部居中悬浮提示条（脱离文档流），不再嵌入页面挤压或抖动编辑器布局，并清理残留空白蓝条与废弃样式。
- **文稿库单行操作列与安全两步彻底删除**　将多版本 PPT Master 初稿行的「复制最新版」「复制原交付稿」双按钮合并回单个「复制」按钮（点击时弹窗选择复制最新版或原交付稿），确保表格操作列严格单行对齐；补齐普通演示文稿、原生 PPTX 与 PPT Master 初稿的「已归档 → 彻底删除」两步永久删除链路（服务端严格校验租户、所有者身份、已归档前置状态及 `?permanent=true` 并记录审计日志），同时统一表格内「彻底删除」红色按钮为 `22px` 紧凑高度与「恢复」等高对齐。
- **测试修复**　同步修复 [presentation-delivery.test.js](tests/presentation-delivery.test.js) 对 `v0.8.31` 差异化图表页锁定标签（「核心洞察」）的匹配断言，并更新原生导入 E2E 与工作台契约测试。

**升级提示**　同步更新主服务和网页资源（含 `client/chat/chat.workspace.apps.css` 与 PPT 原生/文稿库脚本）。无需新增数据库迁移、第三方依赖或环境变量。[升级与回退](docs/生产环境离线部署.md#v0835-升级与回退)

**开发验证**　通过 `node scripts/build_chat_css.js`、脚本语法检查、`node scripts/check_text_integrity.js`、`tests/presentation-delivery.test.js`（7 通过，1 跳过）、`tests/presentation-workbench-contract.test.js`、`tests/presentation-native.test.js`、`tests/presentation-persistence.test.js`（16/16 通过）。未运行依赖真实 PostgreSQL 实例的物理删除集成测试与依赖离线 PPT Master 容器的 Playwright 端到端测试。

## [v0.8.34] - 2026-12-15

### PPT Master 自主制作默认逐页 AI 精排

「更多创建 → PPT Master 自主制作」新建普通文字稿时，默认先由模型规划全稿配色、背景和构图，再逐页绘制。相比快速初稿，逐页精排通常会增加等待时间和模型用量。希望减少调用时，可在自由设计下选择「快速生成初稿」，由模型整理内容、程序排版。

- **配色与背景**　按模板分别读取底色、正文色和强调色。模板未给出色表时，程序排版根据样张主色搭配背景和强调色，按封面、对比栏和步骤等用途区分版面，并检查文字对比度。
- **单页失败处理**　某页反复未通过检查时，仅该页切换到保底版式，其余页继续精排。模型鉴权失败、额度或预算不足时暂停并保留检查点。
- **制作记录**　「查看逐页检查」分列 AI 精排、程序排版和保底页数。展开页面可查看失败原因，在剩余次数内重新精排保底页。每轮用量明细增加视觉规划、精排页码和分批清单纠错原因。
- **已有文稿**　升级保留原交付稿和旧检查点的制作策略。需要采用新策略时，可从旧任务整份重新生成。原生图表、媒体和特殊导出需求继续使用对应流程。

[操作帮助](使用帮助.md#31-ppt-制作) · [验证范围与限制](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#810-v0834-自主制作默认逐页精排) · [故障排查](docs/deployment/日志审计与运维.md#排查-ppt-master-自主制作问题) · [升级与回退](docs/生产环境离线部署.md#v0834-升级与回退)

## [v0.8.33] - 2026-12-15

### PPT Master 引文复核与检查点续作修复

修复了「补充说明」标为选填，点击「从检查点继续」却被要求补充原文或切换模型的问题。[操作帮助](使用帮助.md#31-ppt-制作) · [故障排查](docs/deployment/日志审计与运维.md#排查-ppt-master-自主制作问题)

- **用原材料继续**　在「PPT Master 自主制作」中，符合条件的纯文字模板稿会提示可以直接继续。保持原模型、留空补充说明，即可用保存的材料和清单复核并排版，全程不新增模型调用。复核仍缺依据时保留检查点，界面会明确说明下一步需要补充什么。
- **核对数字和条件**　从同页引文恢复预算和工期的适用条件，按原表格行和所属方案核对金额。只有原文能唯一定位、指标和单位相符时才合并重复表述。恢复后重新核验整份清单。
- **改善换行和分栏**　方案标题和对应表格数据尽量排在同一栏，减少带空格的金额与单位、技术术语在换行时被拆开的问题。

**开发验证**　本机一份八页任务从原检查点完成，7 条待核对引文全部解决，回读 42 项内容，8 页渲染检查通过。续作未增加模型调用和令牌消耗。相关服务端测试 131 项、浏览器测试 6 项通过。[验证范围与限制](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#89-v0833-引文复核与检查点续作) · [升级与回退](docs/生产环境离线部署.md#v0833-升级与回退)

## [v0.8.32] - 2026-12-15

### PPT Master 自主制作的引文核验与排版修复

修复了自主制作长稿时部分数据过早变成「数据待核对」、多个页面反复要求重交正文，以及导出后中英文混排文字越界的问题。[操作帮助](使用帮助.md#31-ppt-制作) · [故障排查](docs/deployment/日志审计与运维.md#排查-ppt-master-自主制作问题)

- **清单与引文**　分批收齐后统一查证，保留原值、出处、标题和图表关系。正文格式问题按页集中修正。表格短引文只有在原文中唯一定位且完整行与展示值等价时才自动补齐。关键数据集中缺失且修复未成功时，保留检查点供补充依据。
- **配色与排版**　风格规范未给出色板时，使用模板样张的基础配色。符合条件的纯文字模板稿按内容安排封面、分栏、指标和步骤，按实际行高平衡两栏，为中英文混排和 Office 字体替换预留空间。
- **成品检查**　整稿按组件排版且摘要匹配时，回读 PPTX 后逐页检查渲染结果。发现文字越过模块边界时，在剩余制作预算内重排问题页并复检整稿。仍有待核对项的初稿会显示数量。

**升级与验证**　同步更新 Pivot 主服务、制作任务节点和网页资源。已有文稿保留原样。从 v0.8.31 升级无需新增迁移、依赖或配置。[升级与回退](docs/生产环境离线部署.md#v0832-升级与回退) · [开发验证及限制](docs/design/PPT智能制作与PPTMaster协同改造方案-2026-12-02.md#88-v0832-自主制作与终稿检查)

## 历史版本归档

根目录仅保留最近 30 个版本的更新记录（`v0.8.32` 至 `v0.9.0`）。更早的记录按版本段归档在本地，归档文件不纳入 Git 版本控制。

| 版本段 | 版本范围 | 条目数 | 归档文件 |
| --- | --- | ---: | --- |
| v0.8-archive | `v0.8.0` – `v0.8.31` | 32 | [docs/changelog/v0.8-archive.md](docs/changelog/v0.8-archive.md) |
| v0.7-archive | `v0.7.0` – `v0.7.281` | 282 | [docs/changelog/v0.7-archive.md](docs/changelog/v0.7-archive.md) |
| v0.2-to-v0.6 | `v0.2.0` – `v0.6.0` | 60 | [docs/changelog/v0.2-to-v0.6.md](docs/changelog/v0.2-to-v0.6.md) |
| v0.1 | `v0.1.0` – `v0.1.202` | 200 | [docs/changelog/v0.1.md](docs/changelog/v0.1.md) |
| v0.0 | `v0.0.1` – `v0.0.269` | 267 | [docs/changelog/v0.0.md](docs/changelog/v0.0.md) |
