# 类型化配置注册表

> 此文档由 `server/config/env-registry.js` 生成；请修改注册表，而不是手工编辑本文档。

## 工具发现

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_AGENT_EMPTY_SEARCH_LIMIT` | integer | `4` | 2–12 | 同一目标、目录和用户修订下累计空搜索次数上限；业务调用成功或用户修订后重置，达到上限暂停等待选择工具。 |

## 语音合成

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_TTS_ENDPOINT` | string | `` | 逗号分隔的语言标记 | 管理员批准的统一离线 WAV 语音合成端点，例如 http://tts:8502/speech；浏览器不能指定目标。 |
| `PIVOT_TTS_CREDENTIAL` | string | `` | 逗号分隔的语言标记 | 统一朗读服务的受控凭据引用；仅有凭据使用权限的账号可以朗读，留空关闭服务。 |

## 语音识别

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_SERVER_VOICE_ENABLED` | boolean | `true` | true / false | 允许登录用户通过统一语音识别服务处理短录音。默认仅本地或内网处理；禁用后不发起服务端识别。 |
| `PIVOT_VOICE_PROVIDER` | enum | `local` | embedded、local、gateway、openai、qwen | 标准 Docker 默认 local Vosk 离线识别；embedded 需要另行准备运行环境。gateway 连接独立语音服务，openai/qwen 使用兼容 API；故障不静默切换。 |
| `PIVOT_EMBEDDED_VOICE_MODEL_ROOT` | string | `data/speech-models` | 逗号分隔的语言标记 | 内置语音三个模型的根目录；标准 Docker 映射为 /models，子目录为 paraformer、paraformer-streaming、punctuation。 |
| `PIVOT_EMBEDDED_VOICE_PYTHON` | string | `` | 逗号分隔的语言标记 | 内置语音 Python 解释器；标准镜像使用 /opt/pivot-speech/engine-venv/bin/python，源码开发留空优先选择项目 .venv-speech，其次系统 Python。 |
| `PIVOT_EMBEDDED_VOICE_WORKER` | string | `` | 逗号分隔的语言标记 | 内置语音工作进程入口；标准镜像固定，源码开发留空使用项目内入口。 |
| `PIVOT_EMBEDDED_VOICE_CPU_THREADS` | integer | `4` | 1–16 | 内置 CPU 语音推理线程数，避免与聊天、检索和文档处理争抢全部 CPU。 |
| `PIVOT_EMBEDDED_VOICE_STARTUP_MS` | integer | `180000` | 1000–300000 | 内置模型首次加载超时；一个应用进程仅启动一个语音模型进程，失败进入短暂冷却。 |
| `PIVOT_VOICE_ENDPOINT` | string | `` | 逗号分隔的语言标记 | 管理员配置的完整转写 Endpoint；仅服务端读取，禁止客户端指定目标。gateway 示例 http://speech:8000/transcribe。 |
| `PIVOT_VOICE_STREAM_ENDPOINT` | string | `` | 逗号分隔的语言标记 | 可选 gateway 双遍流式服务地址，例如 ws://speech:8000/stream；浏览器通过 Pivot 的短期单次票据代理，不直接访问模型服务。未配置时使用句级转写。 |
| `PIVOT_VOICE_API_KEY` | string | `` | 逗号分隔的语言标记 | 语音服务 Bearer 密钥，只保留在服务端。内网独立部署也应配置鉴权。 |
| `PIVOT_VOICE_MODEL` | string | `` | 逗号分隔的语言标记 | 兼容 API 的语音模型名称；gateway 使用其部署时固定加载的模型。 |
| `PIVOT_VOICE_ALLOW_EXTERNAL` | boolean | `false` | true / false | 显式允许向公网 HTTPS 语音 API 发送录音；默认拒绝公网目标，内网目标仍需通过敏感地址与 DNS 校验。 |
| `PIVOT_VOICE_HOTWORDS` | string | `` | 逗号分隔的语言标记 | 中文业务热词，逗号或换行分隔，最多 100 个且每项最多 40 字；不从聊天正文自动提取，不用于改写识别结果。 |
| `PIVOT_VOICE_MAX_CONCURRENT` | integer | `2` | 1–32 | 每实例最大在途语音识别数，每个用户同时仅一个；满载立即返回忙碌，避免排队录音堆积。 |
| `PIVOT_VOICE_TIMEOUT_MS` | integer | `30000` | 3000–60000 | 语音转写请求超时毫秒数，断线或取消会中断上游 HTTP 请求。 |
| `PIVOT_VOICE_MIN_CONFIDENCE` | number | `0.65` | 0–1 | 上游实际提供置信度时的复核阈值；缺少置信度保持未知，不能伪造分数。低置信度不自动发送实时语音问题。 |
| `PIVOT_VOICE_END_SILENCE_MS` | integer | `1000` | 500–2000 | 中文连续语音句末静音等待毫秒数，兼顾短暂停顿与回复延迟。 |
| `PIVOT_SERVER_VOICE_PYTHON` | string | `/opt/pivot-speech/venv/bin/python` | 逗号分隔的语言标记 | Linux/Docker 离线语音工作进程使用的 Python 解释器绝对路径，标准镜像内置。 |
| `PIVOT_SERVER_VOICE_MODEL_PATH` | string | `/opt/pivot-speech/model` | 逗号分隔的语言标记 | 离线 Vosk 中文模型目录；标准 Docker 镜像构建时安装并校验模型，运行时不下载。可通过只读挂载替换兼容模型。 |

## 基础运行

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `NODE_ENV` | enum | `production` | development、production、test | 服务运行环境。 |
| `PORT` | integer | `3000` | 1–65535 | HTTP 服务监听端口。 |

## 日志

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `LOG_LEVEL` | enum | `info` | fatal、error、warn、info、debug、trace、silent | 结构化日志最低输出级别。 |
| `LOG_FILE_MAX_BYTES` | integer | `52428800` | 1048576–1073741824 | 单个日志文件最大字节数。 |
| `LOG_FILE_MAX_ARCHIVES` | integer | `5` | 1–100 | 轮转日志保留份数。 |

## 审计日志

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `AUDIT_LOG_CLEANUP_PAUSED` | boolean | `false` | true / false | 调查或争议处理期间暂停 audit_logs 自动删除；不影响新日志写入、查询和导出。异常值按暂停处理，恢复前先完成证据保全；部署配置变更后重启服务。 |

## PostgreSQL

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PG_POOL_MAX` | integer | `30` | 1–200 | PostgreSQL 连接池上限。 |
| `PG_STATEMENT_TIMEOUT_MS` | integer | `20000` | 1000–600000 | 普通 SQL 单条执行超时。 |

## PostgreSQL 维护

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PG_ANALYZE_TIMEOUT_MS` | integer | `60000` | 1000–120000 | 单张表 ANALYZE 的执行超时。 |
| `PG_ANALYZE_TOTAL_TIMEOUT_MS` | integer | `600000` | 60000–3600000 | 单轮 ANALYZE 的总时限；到期后从进度游标继续。 |

## 文档处理与 OCR

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `DOCUMENT_PROCESSING_MAX_RENDER_PAGES` | integer | `5` | 1–300 | 单次 OCR/PDF 任务允许渲染的最大页面数；超过时必须选择页范围，系统不会静默截断。 |
| `DOCUMENT_PROCESSING_MAX_OCR_PAGES` | integer | `5` | 1–300 | 单次 OCR 计划的最大页面数；用于限制识别资源，不改变原始文件真实页数。 |
| `DOCUMENT_PROCESSING_MAX_CONCURRENT` | integer | `2` | 1–8 | 单进程文档处理 Worker 的最大并发任务数；多实例部署还应使用持久租约避免重复执行。 |
| `DOCUMENT_PROCESSING_WORKER_ID` | string | `` | 逗号分隔的语言标记 | 可选的文档处理 Worker 实例标识。多实例部署建议配置稳定且唯一的值，用于任务租约和迟到执行保护。 |
| `DOCUMENT_PROCESSING_OUTPUT_RETENTION_DAYS` | integer | `30` | 1–365 | 未被业务引用的文档处理输出保留天数；引用输出不会被定期清理。 |
| `OCR_SERVICE_MAX_BLOCKS` | integer | `50000` | 1–100000 | 外部 OCR 服务单页允许返回的最大文字块数，超过时拒绝响应以保护浏览器和数据库。 |

## 安全

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_EMBED_ALLOWED_ORIGINS` | csv | `` | 逗号分隔的语言标记 | 工作流页面、媒体和 iframe 可使用的外部 Origin 白名单；留空时仅允许同源资源。 |
| `PIVOT_SINGLE_IP_SESSION_MODE` | boolean | `true` | true / false | 同一账号仅允许一个来源 IP 的网页登录会话；新 IP 成功登录会撤销旧 IP 的访问令牌和刷新令牌。反向代理必须通过 TRUSTED_PROXY_IPS 配置可信地址。 |

## PPT 制作

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_PRESENTATION_MAX_BYTES` | integer | `8388608` | 262144–67108864 | 单份演示文稿结构化 IR 的最大字节数，限制页面、文本和内嵌表格数据，避免编辑与渲染耗尽内存。 |
| `PIVOT_PRESENTATION_ASSET_MAX_BYTES` | integer | `20971520` | 1048576–67108864 | 单个 PPT 图片素材允许上传的最大字节数；素材仍受安全上传 MIME、真实文件头与 CAS 归属校验。 |
| `PIVOT_PPT_MASTER_ENABLED` | boolean | `false` | true / false | 仅控制直接Docker执行兼容路径；独立服务通过SERVICE_URL启用，标准PPT创建、编辑和导出不依赖此开关。 |
| `PIVOT_PPT_MASTER_MODEL_PREFLIGHT_TIMEOUT_MS` | integer | `60000` | 5000–120000 | PPT 模型兼容性预检的总等待时限（毫秒），包含排队，并受平台单轮模型请求时限约束。 |
| `PIVOT_PPT_MASTER_IMAGE` | string | `` | 逗号分隔的语言标记 | 仅供直接Docker兼容路径使用的不可变仓库摘要或完整sha256镜像ID；独立服务无需填写。 |
| `PIVOT_PPT_MASTER_SERVICE_URL` | string | `` | 逗号分隔的语言标记 | 独立PPT服务根地址的初始默认值，例如http://ppt-master:8502；admin可在模型配置页面加密保存连接，保存后立即优先于环境配置，无需挂载Docker。 |
| `PIVOT_PPT_MASTER_SERVICE_TOKEN` | string | `` | 逗号分隔的语言标记 | 独立PPT服务访问密钥的初始默认值，与PPT_MASTER_TOKEN一致；页面保存后以加密配置为准，密钥不回显、不发送给模型。 |
| `PIVOT_PPT_MASTER_WORKSPACE_DIR` | string | `` | 逗号分隔的语言标记 | 可选独立任务目录；Docker部署由更新工具配置为宿主机与容器内相同的绝对路径，留空沿用数据目录。 |
| `PIVOT_PPT_MASTER_TRUSTED_MANIFEST` | string | `` | 逗号分隔的语言标记 | 可选PPT独立签名清单，由更新工具登记；与独立公钥文件同时配置，避免覆盖其他Worker信任。 |
| `PIVOT_PPT_MASTER_SIGNING_PUBLIC_KEY_FILE` | string | `` | 逗号分隔的语言标记 | PPT独立发布公钥PEM文件；与独立签名清单同时配置，生产不保存签名私钥。 |

## 桌面交付

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_ELECTRON_LOCALES` | csv | `zh-CN,en-US` | 逗号分隔的语言标记 | 桌面安装包保留的 Electron 语言包。 |
| `PIVOT_CHROMIUM_LOCALES` | csv | `zh-CN,en-US` | 逗号分隔的语言标记 | 本地 Agent Chromium 运行时保留的语言包。 |

## 对话自适应路由

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_CHAT_AUTO_ROUTE_ENABLED` | boolean | `true` | true / false | 是否启用对话的统一自适应路由总开关。关闭后保留原有 RAG 与 MCP 流程。 |
| `PIVOT_CHAT_AUTO_RAG_ENABLED` | boolean | `true` | true / false | 是否在问题明确要求或确实依赖受控资料时，自动检索并缩小知识库 Collection 范围；普通问答不会触发检索。 |
| `PIVOT_CHAT_AUTO_TOOL_DISCOVERY_ENABLED` | boolean | `true` | true / false | 是否在用户明确需要实时数据、本机文件、指定网页或外部操作时，自动发现受治理的 MCP 工具；普通回答不会触发授权。 |
| `PIVOT_CHAT_AUTO_EXECUTION_ENABLED` | boolean | `false` | true / false | 是否开放聊天内通用任务入口（含普通对话自动转受控任务与任务草案）。默认关闭，普通对话始终直接回答且跳过任务意图模型；专用应用（/ppt、/mindmap、/ocr、/pdf、/official）与自动化工作台不受影响。 |
| `PIVOT_CHAT_INTENT_MODE` | enum | `active` | active、shadow、disabled | 任务语义裁决模式。shadow 只记录建议；disabled 关闭语义调用和自动任务。 |
| `PIVOT_CHAT_BACKGROUND_REVIEW_ENABLED` | boolean | `true` | true / false | 是否允许独立审查组件核对已知只读适配器的任务范围。不能放行策略拒绝、强制人工、写入、发送或权限变更；失败时回到原审批边界。 |
| `PIVOT_CHAT_INTENT_TIMEOUT_MS` | integer | `30000` | 1000–120000 | 统一语义判断的总超时，包含排队；失败后仅提供文本回答，不创建任务、不调用工具或检索，不伪称实际操作或文件已完成。明确问候保留快速路径，其他请求使用同一次语义判断。 |
| `PIVOT_CHAT_INTENT_MODEL_ID` | integer | `0` | 0–2147483647 | 专用意图判断模型 ID；0 沿用用户当前模型。可指定低延迟模型降低路由等待；必须对当前账号可见且上下文可容纳完整路由输入，否则沿用当前模型。按实际调用模型计量并校验日额度，不改变回答或任务执行模型。 |
| `PIVOT_CHAT_INTENT_ROLLOUT_PERCENT` | integer | `100` | 0–100 | 按用户和会话稳定分桶的任务自动处理比例。设为 0 立即回退影子模式。 |
| `PIVOT_CHAT_DIRECT_PATH_ENABLED` | boolean | `true` | true / false | 是否启用普通对话直答快路径。无资料、工具或显式范围信号时跳过决策器、偏好读取与逐条决策审计，仅保留异步聚合指标。 |
| `PIVOT_CHAT_ROUTE_SHADOW_MODE` | boolean | `false` | true / false | 是否仅记录路由建议而不改变 RAG 与 MCP 的实际候选范围。 |
| `PIVOT_CHAT_ROUTE_MAX_TOOL_CANDIDATES` | integer | `4` | 1–12 | 自动工具发现传给 MCP Planner 的最大候选工具数。 |
| `PIVOT_CHAT_ROUTE_MAX_COLLECTIONS` | integer | `2` | 1–8 | 自动知识库路由选取的最大 Collection 数。 |
| `PIVOT_CHAT_ROUTE_RAG_THRESHOLD` | number | `0.58` | 0–1 | 自动定向检索 Collection 所需的高置信度阈值。 |
| `PIVOT_CHAT_ROUTE_RAG_GRAY_THRESHOLD` | number | `0.38` | 0–1 | 知识库路由的低置信度阈值；低于该值时跳过自动检索。 |
| `PIVOT_CHAT_ROUTE_TOOL_THRESHOLD` | number | `0.34` | 0–1 | 无强规则命中时，工具候选进入 MCP Planner 的最低综合分。 |
| `PIVOT_CHAT_ROUTE_EMBEDDING_TIMEOUT_MS` | integer | `2500` | 100–30000 | 对话路由等待 Query Embedding 的最大时长；超时后安全降级。 |
| `PIVOT_CHAT_PROMPT_CACHE_ENABLED` | boolean | `true` | true / false | 是否在 Responses API 的兼容模型上请求会话隔离的 Prompt Cache；不支持的端点会自动重试并降级。 |
| `PIVOT_CHAT_PROMPT_CACHE_TTL` | enum | `30m` | 30m | Responses API Prompt Cache 的最短复用时间。 |

## 知识库问答

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_KNOWLEDGE_SEMANTIC_VERIFIER_ENABLED` | boolean | `true` | true / false | 是否在知识库回答的引用编号与原文支持性校验后，额外执行模型语义蕴含复核；不可用时安全拒绝未完成复核的结论。 |
| `PIVOT_KNOWLEDGE_SEMANTIC_VERIFIER_MAX_TOKENS` | integer | `700` | 256–1200 | 知识库结论语义复核的最大输出 Token 数。 |

## 法规索引与 Embedding

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `EMBEDDING_REQUEST_TIMEOUT_MS` | integer | `30000` | 1000–600000 | 单次 Embedding HTTP 请求超时。法规交互检索仍受更短的 4 秒降级保护。 |
| `RAG_INDEX_EMBEDDING_TIMEOUT_MS` | integer | `120000` | 1000–600000 | 后台索引单次 Embedding 请求的超时上限；不改变前台关键词检索可用性。 |
| `RAG_EMBEDDING_MAX_CONCURRENCY` | integer | `2` | 1–16 | 进程内所有 Embedding HTTP 请求的最大并发。纯 CPU 部署建议从 1 开始测量后再提高。 |
| `RAG_EMBEDDING_BATCH_MAX_INPUTS` | integer | `16` | 1–128 | 一次 Embedding HTTP 请求最多包含的文本数；服务端模型批次上限仍以其自身配置为准。 |
| `RAG_EMBEDDING_BATCH_MAX_TOKENS` | integer | `12000` | 256–1000000 | 一次 Embedding HTTP 请求的估算 Token 总预算。 |
| `RAG_EMBEDDING_QUERY_INSTRUCTION` | string | `` | 逗号分隔的语言标记 | 可选查询 Embedding 指令。留空时 gte-Qwen2-Instruct 自动使用中文法规检索指令；文档入库正文不会添加该前缀。 |
| `REGULATION_LEXICAL_QUERY_TIMEOUT_MS` | integer | `3000` | 500–15000 | 法规交互检索中词法召回的数据库超时；超过后结束该召回，避免慢 SQL 占满接口看门狗。 |
| `REGULATION_SEMANTIC_QUERY_TIMEOUT_MS` | integer | `2000` | 200–10000 | 法规交互检索中 pgvector 语义召回的数据库超时；超时立即保留词法结果，不返回接口错误。 |
| `REGULATION_SEMANTIC_CANDIDATE_LIMIT` | integer | `100` | 20–300 | 法规语义召回最多返回的候选数；用于控制向量排序成本，最终展示仍受请求 limit 限制。 |
| `REGULATION_AI_CANDIDATE_LIMIT` | integer | `120` | 20–150 | 法规 AI 问答每个检索变体的候选池上限；候选池会先融合再生成回答。 |
| `REGULATION_AI_EVIDENCE_LIMIT` | integer | `14` | 4–20 | 法规 AI 问答送入模型的直接证据条文数量上限。 |
| `REGULATION_AI_RELATED_LIMIT` | integer | `5` | 0–8 | 法规 AI 问答送入模型的已审核引用关联条文数量上限。 |
| `REGULATION_AI_MAX_OUTPUT_TOKENS` | integer | `2600` | 1200–4000 | 法规 AI 问答默认最大输出 Token 数；提高后可容纳更完整的法条分析，但仍受模型上下文窗口限制。 |
| `REGULATION_INDEX_RECOVERY_INTERVAL_MS` | integer | `5000` | 1000–300000 | 法规向量队列巡检间隔。队列状态已持久化，重启服务后会继续处理。 |
| `REGULATION_INDEX_RECOVERY_BATCH_SIZE` | integer | `3` | 1–50 | 每轮法规向量队列连续处理的当前版本数。纯 CPU 部署建议设为 1。 |
| `RERANK_ENABLED` | boolean | `false` | true / false | 是否启用外部 Cross-Encoder 重排序。仅重排已完成权限过滤的有限候选，服务异常时自动回退。 |
| `RERANK_API_URL` | string | `` | 逗号分隔的语言标记 | 外部 Reranker Base URL 或完整 /rerank 地址；建议使用局域网 TEI 服务。 |
| `RERANK_API_KEY` | string | `` | 逗号分隔的语言标记 | 外部 Reranker 服务的可选认证密钥；生产优先在系统设置安全保存，环境变量仅用于首次初始化。 |
| `RERANK_MODEL` | string | `BAAI/bge-reranker-v2-m3` | 逗号分隔的语言标记 | 外部 Reranker 模型标识，用于调用审计与服务兼容。 |
| `RERANK_PROTOCOL` | enum | `tei` | tei、llama_cpp | 外部 Reranker 接口协议：tei 使用 texts；llama_cpp 使用 documents。 |
| `RERANK_CANDIDATE_LIMIT` | integer | `20` | 1–100 | 单次 Cross-Encoder 重排序的最大候选数；默认 20 兼顾 GPU 服务延迟和精度，不扩大已授权的召回集合。 |
| `RERANK_TIMEOUT_MS` | integer | `5000` | 200–30000 | 外部重排序单次请求超时；默认 5 秒覆盖模型冷启动和短暂排队，超时后保留已有混合检索排序。 |
| `RERANK_CIRCUIT_FAILURE_THRESHOLD` | integer | `3` | 1–20 | 外部重排序连续失败达到该次数后开启熔断，避免异常服务拖慢检索。 |
| `RERANK_CIRCUIT_COOLDOWN_MS` | integer | `30000` | 1000–300000 | 外部重排序熔断冷却时长；冷却期内直接使用现有检索排序。 |

## 数据分析

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `DATA_ANALYSIS_REFRESH_INTERVAL_MS` | integer | `60000` | 10000–900000 | 数据分析仪表盘刷新与阈值告警调度器的轮询间隔；计划执行仍受数据库状态和单次运行幂等保护。 |
| `DATA_ANALYSIS_ASYNC_QUERY_POLL_INTERVAL_MS` | integer | `3000` | 1000–60000 | 可恢复异步查询 Worker 的任务领取间隔；查询仍受用户、数据集、字段和输出行数边界保护。 |
| `DATA_ANALYSIS_ASYNC_QUERY_MAX_ROWS` | integer | `200000` | 5000–1000000 | 单个异步查询任务可物化的最大结果行数；超过该范围应采用分区、聚合或专用 OLAP 服务。 |
| `DATA_ANALYSIS_ASYNC_QUERY_TIMEOUT_MS` | integer | `300000` | 10000–1800000 | 单个异步查询任务的 DuckDB 执行超时；超时后任务进入有上限退避重试。 |

## 数据建模

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `DATA_ANALYSIS_MODEL_ENABLED` | boolean | `false` | true / false | 允许正式模型接纳重型任务；需隔离执行器、数据库迁移、容量与存储就绪检查通过。个人草稿管理不依赖此开关。 |
| `DATA_ANALYSIS_SECURITY_JOURNAL_DIR` | string | `` | 逗号分隔的语言标记 | 独立安全日志绝对路径，必须位于主数据、上传和分析存储之外；生产部署需独立身份和故障域。启用建模时缺失或不可验证即关闭读取。 |
| `DATA_ANALYSIS_SECURITY_KEY_FILE` | string | `` | 逗号分隔的语言标记 | 独立安全日志 AES-256 密钥文件绝对路径，内容为至少 64 位十六进制随机串，权限仅服务身份可读；不得放在日志或主数据目录内，必须另行保管。 |
| `DATA_ANALYSIS_SECURITY_AUTHORITY_PUBLIC_KEY_FILE` | string | `` | 逗号分隔的语言标记 | 恢复时用于核验当前身份源与业务授权负责人签认的 Ed25519 公钥 PEM 文件；签名私钥由核对负责人独立保管，不交给应用或随备份存放。未提供有效当前签认时恢复读取保持关闭。 |
| `DATA_ANALYSIS_MODEL_RUNTIME` | enum | `docker` | docker、development_process | 正式部署使用有硬资源限制的 Docker 执行器；development_process 仅限隔离测试或显式开发模式，不构成生产支持。 |
| `DATA_ANALYSIS_MODEL_WORKER_IMAGE` | string | `` | 逗号分隔的语言标记 | 离线构建并审查的数据建模 Worker 镜像，需使用本机 sha256 镜像 ID 或带摘要的镜像引用，不在运行时拉取。 |
| `DATA_ANALYSIS_MODEL_RUNNING_LIMIT` | integer | `2` | 1–2 | 持久分析运行槽位上限；与单用户一个运行任务、全局十六个及单用户三个排队任务配合，不扩大方案资源边界。 |

## 知识库 LLM Wiki

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_KNOWLEDGE_WIKI_ENABLED` | boolean | `true` | true / false | 是否启用知识库的派生 LLM Wiki Space、编译和只读检索能力；关闭后不执行新的 Wiki 编译任务。 |
| `PIVOT_KNOWLEDGE_WIKI_MAX_SOURCE_BLOCKS` | integer | `12` | 1–30 | 单次 Wiki 编译最多提供给模型的已发布原始资料区块数，避免无界上下文。 |
| `PIVOT_KNOWLEDGE_WIKI_MAX_PAGES_PER_RUN` | integer | `3` | 1–10 | 单次 Wiki 编译可生成的候选页面上限；页面仍需来源校验和审核发布。 |
| `PIVOT_KNOWLEDGE_WIKI_MAX_OUTPUT_TOKENS` | integer | `2200` | 512–8000 | 单次 Wiki 编译模型输出 Token 上限。 |
| `PIVOT_KNOWLEDGE_WIKI_MAX_INPUT_TOKENS` | integer | `12000` | 2048–64000 | 单次 Wiki 编译可发送给模型的原始资料 Token 预算；按主题规划和来源配额裁剪。 |
| `PIVOT_KNOWLEDGE_WIKI_TIMEOUT_MS` | integer | `120000` | 10000–600000 | 单次 Wiki 编译模型调用超时；失败时保留旧已发布页面。 |
| `PIVOT_KNOWLEDGE_WIKI_AUTO_COMPILE` | boolean | `false` | true / false | 是否在资料变更后自动创建 Wiki 编译任务；默认关闭，先由管理员手动触发和审核。 |
| `PIVOT_KNOWLEDGE_WIKI_REQUIRE_REVIEW` | boolean | `true` | true / false | Wiki 候选页面是否必须进入 review 后才能发布；建议生产保持 true。 |
| `PIVOT_KNOWLEDGE_WIKI_SEARCH_LIMIT` | integer | `5` | 1–20 | 单次 Wiki 只读检索的最大页面数；原始资料仍保留独立检索与引用校验。 |
| `PIVOT_KNOWLEDGE_WIKI_WORKER_ENABLED` | boolean | `true` | true / false | 是否启动可恢复的 Wiki 编译 Worker；关闭后仍可创建任务，但不会由后台自动领取。 |
| `PIVOT_KNOWLEDGE_WIKI_WORKER_POLL_INTERVAL_MS` | integer | `2000` | 250–60000 | Wiki 编译 Worker 领取任务和恢复失效租约的轮询间隔。 |

## 智能决策与持续学习

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_DECISION_PROVIDER_MODE` | enum | `shadow` | disabled、shadow、active | 统一业务决策器的运行方式；默认影子模式仅记录建议，active 通过策略阈值后才可改变可执行动作。 |
| `PIVOT_DECISION_POLICY_VERSION` | string | `decision-policy-v1` | 逗号分隔的语言标记 | 当前决策策略和校准参数的版本标识，所有决策记录均携带该值以支持回溯和回滚。 |
| `PIVOT_DECISION_EVALUATION_SET_VERSION` | string | `v2` | 逗号分隔的语言标记 | active 灰度与正式比较所需的已导入、已审核冻结评测集版本。 |
| `PIVOT_DECISION_AUTO_THRESHOLD` | number | `0.58` | 0–1 | 低风险业务动作允许由决策策略自动采用的最低校准置信度。 |
| `PIVOT_DECISION_HIGH_RISK_THRESHOLD` | number | `0.85` | 0–1 | 中高风险或需审批动作的决策阈值；需审批动作仍不会被自动执行。 |
| `PIVOT_DECISION_CALIBRATION_SCALE` | number | `1` | 0.1–10 | 决策器分数校准的 logit 缩放参数；只能在离线评测通过后版本化更新。 |
| `PIVOT_DECISION_CALIBRATION_INTERCEPT` | number | `0` | -10–10 | 决策器分数校准的 logit 截距；只能在离线评测通过后版本化更新。 |
| `PIVOT_DECISION_ROLLOUT_PERCENT` | integer | `0` | 0–100 | active 模式中允许策略实际改路由的稳定灰度比例；0 可立即全量回退到影子模式。 |
| `PIVOT_DECISION_ROLLOUT_TENANTS` | csv | `` | 逗号分隔的语言标记 | 允许进入 active 灰度的租户 ID 白名单；留空时不限制租户。 |
| `PIVOT_DECISION_ROLLOUT_SCENARIOS` | csv | `` | 逗号分隔的语言标记 | 允许进入 active 灰度的业务场景白名单；留空时不限制场景。 |
| `PIVOT_DECISION_REQUIRE_ACTIVE_ARTIFACT` | boolean | `true` | true / false | active 灰度是否只允许已通过评测并在模型注册表激活的学习型决策器参与；建议生产保持 true。 |
| `PIVOT_DECISION_USE_ACTIVE_POLICY_ARTIFACT` | boolean | `true` | true / false | 是否在 active 灰度使用已激活、通过评测的策略参数制品；找不到制品时安全降回影子。 |
| `PIVOT_DECISION_ARTIFACT_TIMEOUT_MS` | integer | `100` | 25–5000 | active 灰度读取模型制品激活状态的最大等待时间；超时后学习型提供器安全不参与本轮决策。 |
| `PIVOT_DECISION_GPU_SAMPLE_TIMEOUT_MS` | integer | `3000` | 100–30000 | 决策基准和发布证据采集等待单次 GPU 采样的最大时长；采样超时只记录不可用，不阻塞发布检查。 |
| `PIVOT_DECISION_PREFERENCES_ENABLED` | boolean | `true` | true / false | 是否启用用户和租户级的显式默认路径偏好；偏好仍受当前允许候选与审批规则约束。 |
| `PIVOT_DECISION_INCLUDE_REDACTED_ROUTING_TEXT` | boolean | `false` | true / false | 是否向 Qwen 决策器发送有限长度、规则脱敏后的路由文本；该文本不写入决策日志或训练导出，启用前需完成数据治理审批。 |
| `PIVOT_DECISION_PREFERENCE_TIMEOUT_MS` | integer | `100` | 25–5000 | 读取可选用户或租户路由偏好的最大等待时间；超时后安全回退到无偏好策略。 |
| `PIVOT_DECISION_MAINTENANCE_ENABLED` | boolean | `true` | true / false | 是否启用决策学习维护巡检；巡检汇总样本与错误、清理超过保留期的决策记录，但不会自动训练或发布。 |
| `PIVOT_DECISION_BREAKER_ENABLED` | boolean | `true` | true / false | 是否启用决策模型制品熔断巡检；只有评测报告冻结了熔断阈值的 active 制品才会被自动退役。 |
| `PIVOT_DECISION_BREAKER_INTERVAL_MS` | integer | `300000` | 60000–86400000 | 决策模型制品熔断巡检间隔。 |
| `PIVOT_DECISION_BREAKER_WINDOW_MINUTES` | integer | `30` | 1–1440 | 决策模型制品熔断统计窗口。 |
| `PIVOT_DECISION_MAINTENANCE_INTERVAL_MS` | integer | `21600000` | 60000–86400000 | 决策学习维护巡检的运行间隔。 |
| `PIVOT_DECISION_MAINTENANCE_LOOKBACK_DAYS` | integer | `30` | 1–3650 | 决策学习维护报告统计的最近天数。 |
| `PIVOT_DECISION_MIN_VERIFIED_SAMPLES` | integer | `30` | 1–100000 | 场景和租户达到可训练状态所需的最少已核验样本数。 |
| `PIVOT_DECISION_RECORD_RETENTION_DAYS` | integer | `180` | 1–3650 | 决策记录与其结果的保留天数；到期记录在维护巡检中级联删除，模型制品和冻结评测审计不受影响。 |
| `PIVOT_DECISION_ALLOW_GLOBAL_TRAINING` | boolean | `false` | true / false | 是否已取得跨租户脱敏训练的数据治理批准；默认 false，即使 CLI 传入 --allow-global 也会拒绝全局训练。 |
| `PIVOT_LIGHT_DECISION_ENABLED` | boolean | `false` | true / false | 是否启用本地线性轻量决策器；仅加载已通过评测并登记的本地 JSON 模型。 |
| `PIVOT_LIGHT_DECISION_MODEL_ROOT` | string | `data/decision-models` | 逗号分隔的语言标记 | 本地轻量决策模型目录；生产应使用审核导入的只读制品路径。 |
| `PIVOT_LIGHT_DECISION_MODEL_FILE` | string | `` | 逗号分隔的语言标记 | 当前启用的轻量决策模型 JSON 文件名；留空时该提供器安全降级。 |
| `PIVOT_LIGHT_DECISION_WEIGHT` | number | `1` | 0–10 | 本地轻量决策器输出参与策略融合的相对权重。 |
| `PIVOT_QWEN_DECISION_ENABLED` | boolean | `false` | true / false | 是否让当前已选的 Qwen 模型以结构化、无思考模式提供业务决策建议。 |
| `PIVOT_QWEN_DECISION_VERSION` | string | `` | 逗号分隔的语言标记 | 审核通过的 Qwen 决策模型版本或权重哈希；active 灰度时必须与已激活制品一致。 |
| `PIVOT_QWEN_DECISION_MAX_TOKENS` | integer | `256` | 64–1024 | Qwen 结构化业务决策的最大输出 Token，避免与最终生成任务争用过多资源。 |
| `PIVOT_QWEN_DECISION_TIMEOUT_MS` | integer | `1200` | 100–30000 | Qwen 结构化决策的硬超时，包含模型排队；超时后仅保留既有路由。 |
| `PIVOT_QWEN_DECISION_MAX_CONCURRENT` | integer | `1` | 1–100 | 单进程内 Qwen 决策调用最大并发数；默认保留生成容量，达到上限时直接保持既有路由。 |
| `PIVOT_QWEN_DECISION_WEIGHT` | number | `1` | 0–10 | Qwen 结构化决策输出参与策略融合的相对权重。 |

## 长期记忆

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_LONG_TERM_MEMORY_SHADOW_MODE` | boolean | `false` | true / false | 仅影子比较旧版与新版长期记忆排序，不改变实际注入结果；用于灰度前评测。 |
| `LONG_TERM_MEMORY_MIN_RELEVANCE` | number | `0.08` | 0.01–0.95 | 长期记忆进入最终上下文的最低融合相关性，避免仅因重要度而注入无关记忆。 |
| `LONG_TERM_MEMORY_LOW_VALUE_ARCHIVE_DAYS` | integer | `180` | 30–3650 | 低重要度、低置信度且长期未使用的历史片段自动归档天数。 |

## 工具库执行治理

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `PIVOT_TOOL_MAX_CONCURRENT_PER_TOOL` | integer | `4` | 1–100 | 单进程内同一工具/连接的最大并发执行数；超过后快速拒绝，避免下游雪崩。 |
| `PIVOT_TOOL_MAX_CALLS_PER_MINUTE` | integer | `120` | 1–100000 | 单进程内同一工具/连接每分钟最大调用数；用于保护下游服务和账号配额。 |
| `PIVOT_TOOL_CIRCUIT_FAILURE_THRESHOLD` | integer | `5` | 1–100 | 同一工具/连接连续临时失败达到该阈值后开启熔断保护。 |
| `PIVOT_TOOL_CIRCUIT_COOLDOWN_MS` | integer | `30000` | 1000–1800000 | 工具熔断后的冷却时间；冷却结束只允许一次半开恢复探测。 |
| `PIVOT_ALLOW_INSECURE_OAUTH_HTTP` | boolean | `false` | true / false | 是否仅为本地开发允许 OAuth 授权端点和回调使用 HTTP；生产环境必须保持 false。 |

## 知识库局域网来源

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `KNOWLEDGE_LOCAL_SOURCE_ROOTS` | csv | `` | 逗号分隔的语言标记 | 允许被本地目录知识源扫描的绝对路径白名单，多个路径用英文逗号分隔；留空时禁用目录同步。 |
| `KNOWLEDGE_SOURCE_MAX_FILES` | integer | `5000` | 1–100000 | 单次局域网目录同步最多扫描的文件数，超出后需拆分数据源。 |
| `KNOWLEDGE_SOURCE_SCHEDULE_INTERVAL_MS` | integer | `300000` | 10000–86400000 | 后台轮询 scheduled/watch 知识来源的最短间隔；目录 watch 也以安全轮询方式实现。 |
| `KNOWLEDGE_EMBEDDING_RECOVERY_INTERVAL_MS` | integer | `300000` | 60000–86400000 | Embedding 服务恢复后扫描 lexical_ready 文档并补齐向量索引的间隔。 |

## Agent 网页检索

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `AGENT_WEB_SEARCH_ENDPOINT` | string | `` | 逗号分隔的语言标记 | 受控网页检索 Provider 的 HTTPS JSON Endpoint；运行任务仍须在网络策略中显式允许该 Origin。 |
| `AGENT_WEB_SEARCH_CREDENTIAL` | string | `` | 逗号分隔的语言标记 | 可选的工作流凭据引用名；设置后优先用其作为网页检索 Provider 凭据。 |
| `AGENT_WEB_SEARCH_API_KEY` | string | `` | 逗号分隔的语言标记 | 可选网页检索 Provider 密钥；仅在未配置凭据引用时使用，生产环境建议改用凭据引用。 |
| `AGENT_WEB_SEARCH_HEADER` | string | `Authorization` | 逗号分隔的语言标记 | 网页检索 Provider 凭据请求头名称。 |
| `AGENT_WEB_SEARCH_PREFIX` | string | `Bearer` | 逗号分隔的语言标记 | 网页检索 Provider 凭据请求头前缀；运行时会自动补一个空格。 |

## Agent 多模态 Provider

| 环境变量 | 类型 | 默认值 | 校验 | 说明 |
| --- | --- | --- | --- | --- |
| `AGENT_IMAGE_GENERATION_ENDPOINT` | string | `` | 逗号分隔的语言标记 | 受控图片生成 Provider 的 HTTPS JSON Endpoint；运行任务仍须显式允许该 Origin。 |
| `AGENT_IMAGE_GENERATION_CREDENTIAL` | string | `` | 逗号分隔的语言标记 | 可选图片生成 Provider 凭据引用名；生产环境优先使用凭据引用。 |
| `AGENT_IMAGE_GENERATION_API_KEY` | string | `` | 逗号分隔的语言标记 | 可选图片生成 Provider 密钥；仅在未设置凭据引用时使用。 |
| `AGENT_IMAGE_GENERATION_HEADER` | string | `Authorization` | 逗号分隔的语言标记 | 图片生成 Provider 凭据请求头名称。 |
| `AGENT_IMAGE_GENERATION_PREFIX` | string | `Bearer` | 逗号分隔的语言标记 | 图片生成 Provider 凭据请求头前缀；运行时自动补一个空格。 |
| `AGENT_TTS_ENDPOINT` | string | `` | 逗号分隔的语言标记 | 受控语音合成 Provider 的 HTTPS JSON Endpoint；运行任务仍须显式允许该 Origin。 |
| `AGENT_TTS_CREDENTIAL` | string | `` | 逗号分隔的语言标记 | 可选语音合成 Provider 凭据引用名；生产环境优先使用凭据引用。 |
| `AGENT_TTS_API_KEY` | string | `` | 逗号分隔的语言标记 | 可选语音合成 Provider 密钥；仅在未设置凭据引用时使用。 |
| `AGENT_TTS_HEADER` | string | `Authorization` | 逗号分隔的语言标记 | 语音合成 Provider 凭据请求头名称。 |
| `AGENT_TTS_PREFIX` | string | `Bearer` | 逗号分隔的语言标记 | 语音合成 Provider 凭据请求头前缀；运行时自动补一个空格。 |

