# Pivot (智枢) —— AI 智能中枢管理系统

![版本](https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.7.275-%2310b981)
![授权](https://img.shields.io/badge/%E6%8E%88%E6%9D%83-%E5%85%A8%E6%A0%88%E7%89%88-blue)
![Node.js](https://img.shields.io/badge/Node.js-20%20%7C%2022%20%7C%2024-339933)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169e1)

**Pivot（智枢）** 是面向组织内部的全场景智能协同与业务自动化中枢平台，专为私有化、离线化和企业内网场景设计。系统以统一的工作台连接智能对话、专业应用、知识库、工具库与自动化流程，覆盖从资料检索、内容生产、数据分析到多步骤任务执行、流程编排与结果沉淀的完整业务链路，同时提供多模型治理、审计日志、系统监控和企业级权限控制。

> **快速入口**：普通用户操作手册见 [使用帮助](使用帮助.md)（站内直接访问 `/manual`）；产品设计源头见 [设计规范](docs/design/DESIGN.md)；工程落地约束见 [开发规范](开发规范.md)；完整发版历史见 [CHANGELOG.md](CHANGELOG.md)。

---

## 核心能力一览

### 1. 个人工作台与智能对话

- **整理与分享对话**　在最近会话或搜索结果的「⋯」菜单中查看分支、分享对话或保存知识库草稿。可选择整个会话、指定轮次，或从回复菜单只处理单条回复。左侧「收到的分享」集中查看其他账号发来的只读内容。
- **个人工作台首页**：聚合快捷提问、全局搜索（会话 / 运行记录 / 工作流）、自定义常用入口、待处理审批与待办、继续工作记录、已发布工作流与近期计划，以及单位公告中心。
- **多模型接入与思考档位**：支持 OpenAI 兼容的 Chat Completions / Responses 上游模型，按全局、部门和个人隔离可见性；提供能力图标、一键模型探测、端点并发排队与熔断保护，并支持思考/推理档位行内滑块调节（`无` / `低` / `高` / `极高`）。
- **多模态与附件协同**：
  - 选择、拖入或粘贴的附件先保留在本机。点击发送或按 Enter 后上传，上传成功才提交本轮提问。跨设备同步草稿时不会上传新选的本机文件。
  - 图片：`png`、`jpg`、`jpeg`、`gif`、`webp`、`bmp`
  - 文档：`pdf`、`txt`、`md`、`csv`、`doc`、`docx`、`xls`、`xlsx`（上传阶段自动抽取文本，扫描件支持视觉/OCR 兜底，加密文件提前提示）
  - 短视频：`mp4`、`mkv`、`webm`、`mov`、`m4v`、`avi`（单轮 1 个、最长 60 秒、最大 20 MB，发送前抽帧并去除音轨，历史消息支持回看与下载）
  - 支持从对话直接带入「文字识别」「PDF 工具」等应用处理，或将应用成果带回当前对话继续追问。
- **深度阅读与交互体验**：居中阅读轨道、流式上滚自由回看、页内悬浮查找、提问目录与收藏筛选、划词引用追问、原文来源抽屉核验、同一消息多回答版本对比、行内编辑重发、会话分叉、表格放大/导出 CSV/制表符复制、图表独立放大、HTML 离线沙箱预览与打包下载，以及手动/自动上下文压缩整理。
- **语音输入与实时语音**：支持网页端与桌面端语音转文字及实时语音对话；内置 Vosk 离线识别，支持在 **设置 → 应用服务 → 语音识别服务** 可视化切换独立 FunASR 中文双遍网关或内嵌模式，支持热词与参数加密保存。
- **对外兼容接口**：提供 OpenAI 兼容的 `/v1/chat/completions` 与 `/v1/completions`（支持 `stream: true` SSE 流式返回），统一纳入 API Key 鉴权、调用留痕与每日 Token 额度治理。

### 2. 应用中心（专业业务工作台）

| 业务应用 | 核心能力概述 |
| --- | --- |
| **PPT 制作** | 支持「智能制作 PPT」（大纲确认、待核对事实定位、逐页 AI 精排与质量核验）、PPT Master 模板制稿、自由排版候选、在线协作与版本保护、演示者模式与远程投屏、导出 PPTX/PDF/PNG 及带旁白离线 MP4 |
| **公文写作** | 多文种与规范库管理、参考材料解析与知识库引用溯源、AI 全文起草与划词润色、审校建议、红头/普通版式预览、发文要素设置、历史版本、整篇备份与 DOCX/PDF 导出 |
| **数据分析** | Excel/CSV 及数据库导入（含大 CSV 后台分批断点续传）、非破坏性四步数据清洗与版本谱系、数据查询/透视/比对/图表/仪表盘、全量长文本语义分析、图表一键转汇报 PPT 与字段权限治理 |
| **数据建模** | 独立全宽可视化 DuckDB 算子画布（输入、关联、筛选、计算、聚合、清洗、合并、只读 SQL），支持实时节点预览、维度指标定义、试算校验、版本发布与共享复核 |
| **资金分析** | 银行流水自动字段匹配与收支口径确认、多币种与高精度金额/日期解析、前导零账号保留、待核验线索与无效行溯源、力导向资金关系图与多层流水追溯、报告与思维导图生成 |
| **法规查询** | 版本化法规库、历史适用日期检索、条文级混合检索与原页定位、AI 依据问答、按制度逐条材料审查与修订后 Word 报告导出 |
| **文字识别** | 图片与扫描 PDF 文字识别、原图并排校对与人工修订、导出纯文本与可搜索 PDF；支持「文档解析（VL）」处理多栏/复杂表格/公式并导出 Markdown |
| **PDF 工具** | 合并、拆分、旋转、删页、重排、文字提取、可视化页面工作区，以及将敏感区域转为不可还原图像的永久脱敏（栅格化） |
| **思维导图** | 空白/模板/AI 生成与多格式导入、大纲联动编辑、样式备注、历史版本恢复、协作共享与多格式/原生备份导出 |
| **音视频转写** | 拖放上传音频与带声音视频（单文件上限 256 MB / 2 小时）、分段进度与断点重试、时间轴回听修订、个人/项目/共享三级纠错词表与 TXT/SRT/VTT 导出 |

### 3. 知识库与长期记忆

- **知识治理工作台**：支持专题库与多标签分类、单位/个人共享目标树、SHA-256 重复文档检测、软删除审计与可恢复后台索引队列（重建向量期间始终保留关键词检索）。
- **混合检索与重排序**：基于 PostgreSQL `pgvector` 与词法检索融合，支持 `Alibaba-NLP/gte-Qwen2-1.5B-instruct` 等兼容 `/v1/embeddings`、Ollama 接口的向量服务，并可选接入外部 Cross-Encoder（如 `BAAI/bge-reranker-v2-m3`，支持 TEI / llama.cpp 协议）精排。
- **质量核验闭环**：提供「检索证据」有据问答、「召回测试」得分可视化与有用/无用反馈小样本调序，以及基于规则与质量信号的知识图谱辅助线索。
- **长期记忆**：记录用户长期表达偏好与工作习惯，支持查看、修改、删除与开关控制；模型抽取失败时自动降级启发式规则并按模型冷却，避免阻塞主链路。

### 4. 工具库、MCP 接入与本机协同

- **工具治理与目录契约**：兼容外部 MCP Server 与受控工具包（`pivot.toolkit.json` + RSA 签名审核），刷新生成不可变目录版本与冻结 Schema 契约；支持渐进式工具发现（`tools.search` → `tools.describe` → `tools.execute`）与 OAuth（PKCE）凭据隔离。
- **内置业务工具集**：统一数据库只读连接（PostgreSQL、MySQL/MariaDB、SQL Server、SQLite、MongoDB，严格限制单语句只读 SQL）、局域网报表目录读取、图表与报告编排、局域网消息通知。
- **桌面本机能力与 Windows 独立助手**：桌面客户端通过「本机授权中心」安全授权本地目录、数据库、浏览器与前台应用，执行时逐次确认；网页端支持通过短期一次性配对码绑定 Windows 独立本机助手（详见 [Windows 独立本机助手](docs/deployment/Windows独立本机助手.md)）。

### 5. 自动化中心（工作流、计划任务、自主任务与技能）

- **可视化 DAG 工作流**：支持拖拽编排、条件分支、并行执行、聚合与内容校对、草稿保存、发布版本对比与历史回滚、单位/个人共享权限与接收者依赖绑定。
- **计划任务与持续目标**：支持按日/周/间隔（5–1440 分钟）调度已发布工作流或单项任务；支持通过自然语言草案创建定时巡检、变化监控或完成即停止的持续目标。
- **持久化自主 Agent**：按规划、执行、观察、审批、核验与提交阶段受控运行，支持 SSE 实时同步、6 种模型路由策略、轮次与 Token 预算治理、安全检查点断点续跑与幂等提交。
- **技能与配套资料**：支持创建、导入带配套资料的声明式技能，在自主任务或定时计划中按当前账号权限复用工作规程与正式分析报告工具。

### 6. 企业级安全、监控与审计

- **权限与数据隔离**：仅内置 `admin` 具备系统级超级管理员权限；上传附件按用户与会话隔离并通过限时签名令牌访问；核心业务资产均采用软删除与审计留痕。
- **纵深安全防护**：Helmet + CSP 加固、DOMPurify 渲染净化、出站 SSRF 与内网主机白名单防护、Office ZIP 解压上限防护、生产 JSON 日志自动脱敏。
- **运行监控与端点保护**：内置系统监控面板、`/api/health` 与 `/api/health/details` 健康检查、受令牌保护的 `/api/metrics` Prometheus 指标、本机 GPU 显存动态并发保护，以及远端模型端点健康探针与熔断状态视图。

---

## 技术栈与运行基线

| 维度 | 说明 |
| --- | --- |
| **Node.js** | `>=20.19.0 <21 \|\| >=22.23.4 <23 \|\| >=24.0.0 <25`（标准容器固定 Node `22.23.4`） |
| **Python** | `3.12`（见 `.python-version`，用于 Agent Python、内置语音及可选独立语音容器） |
| **主业务数据库** | **PostgreSQL-only**（启用 `pgvector` 与 `pg_trgm`），启动自动执行增量 `upPg` 迁移 |
| **分析计算引擎** | **DuckDB**（独立列式分析与可视化数据建模算子执行） |
| **桌面客户端** | **Electron**（Windows NSIS / Linux deb & AppImage；SQLite 仅用于本机授权、局部状态与导入分析） |
| **前端界面** | 模块化原生 JS + CSS 主题变量体系（支持浅/深色主题、移动端响应式与 PWA） |

---

## 本地快速启动

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

复制配置模板并按需填写数据库连接与密钥：

```bash
# Windows
copy .env.example .env

# Linux / macOS
cp .env.example .env
```

- 首次启动至少需要配置 `.env` 中的 `DATABASE_URL`、`JWT_SECRET`、`DATA_ENCRYPTION_KEY` 与 `PORT`（两项密钥须相互独立且至少 32 位强随机字符）。
- 核心配置项由 [类型化配置注册表](docs/configuration-registry.md) 统一定义；修改注册表后运行 `npm run generate:config-docs` 同步模板与说明。
- 局域网纯 HTTP 部署可将 `PUBLIC_URL` 留空、`COOKIE_SECURE=false`，并把内网模型/MCP/反代主机加入 `PIVOT_LOCAL_MODEL_HOSTS` 与 `MODEL_URL_ALLOWLIST`。

### 3. 启动服务

```bash
# 生产模式启动
npm start

# 开发模式启动（监听服务端改动）
npm run dev

# 启动桌面客户端（开发态）
npm run desktop
```

默认访问地址：`http://localhost:3000`。首次初始化会在 `data/initial-admin-password.txt` 生成一次性随机 `admin` 密码，请登录后立即修改密码并删除该文件。

### 4. 可选本地环境准备

- **Windows 源码启用内置离线语音**：运行 `python scripts/setup_speech_runtime.py` 创建 `.venv-speech` 环境，使用 `python scripts/setup_speech_runtime.py --check` 校验依赖；离线模型存放于 `data/speech-models/`。
- **正式镜像公文字体准备**：首次构建正式镜像前，执行 `npm run prepare:official-fonts -- <已授权字体目录>` 与 `npm run check:official-fonts`，详见 [公文字体配置](assets/fonts/official/README.md)。
- **清理开发与测试遗留物**：运行 `npm run clean:workspace` 预览、`npm run clean:workspace -- --yes` 执行（自动保护桌面打包输入与发布产物目录）。

---

## 生产部署与升级（Docker / 离线内网）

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

- 生产主 `docker-compose.yml` 已直接启用 NVIDIA GPU 透传（需宿主机安装 NVIDIA 驱动、NVIDIA Container Toolkit 及 Docker Compose 2.30.0+，不再需要额外 GPU 覆盖文件）。无 NVIDIA GPU 的主机移除 `gpus` 段及对应 NVIDIA 环境变量后启动即可。
- 详细离线与数据库方案见 [生产环境离线部署](docs/生产环境离线部署.md) 与 [PostgreSQL 主库运行与升级说明](docs/生产环境PostgreSQL主库运行与升级说明.md)。

### 3. 升级已有部署

升级前务必备份 PostgreSQL 及同一恢复点的 `uploads/` 与 `data/` 目录，离线环境只重建主服务容器：

```bash
docker load -i pivot-image.tar
docker compose up -d --no-build --pull never --force-recreate pivot
docker compose exec -T pivot node -p "require('./package.json').version"
docker compose logs --tail=200 pivot
```

启动会自动执行尚未应用的 PostgreSQL 增量迁移；升级完成后建议执行 `npm run verify:knowledge-migration -- --strict` 校验知识库数据与向量投影一致性。

### 4. 可选配套服务

- **PPT 独立渲染引擎**：优先按 [PPT Master 独立服务部署与更新](docs/deployment/PPTMaster独立服务部署与更新.md) 独立运行并在系统设置配置地址与密钥（旧直接执行维护方式见 [PPT 引擎一键离线更新](docs/deployment/PPT引擎一键离线更新.md)）。
- **中文语音离线服务**：标准镜像默认 `PIVOT_VOICE_PROVIDER=local`（内置 Vosk）；需要 FunASR 中文双遍识别时按 [中文语音服务离线部署与验收](docs/deployment/中文语音服务离线部署与验收.md) 部署并切换 `gateway`。
- **音视频转写服务**：部署与验收边界见 [音视频转写部署与发布验收](docs/deployment/音视频转写部署与发布验收.md)。
- **远端模型端点保护**：若模型部署在独立 GPU 服务器，建议在「模型配置」中配置端点并发上限与远端健康检查 URL；同机不同域名/内网 IP 请加入 `PIVOT_LOCAL_MODEL_HOSTS` 或 `PIVOT_ADVERTISE_HOSTS`，以便监控页正确识别本地端点。

---

## 关键环境变量参考

> 以下运行时业务参数仅作为首次初始化数据库 `app_settings` 的默认值；系统启动后若管理员在「系统设置 → 全局参数 / 用户管理 / 应用服务」修改并保存，将以数据库保存值为准。完整参数见 `.env.example` 与 [类型化配置注册表](docs/configuration-registry.md)。

```env
# 基础服务（最小启动集）
PORT=3000
DATA_DIR=./data
DATABASE_URL=postgresql://pivot:YOUR_PASSWORD@localhost:5432/pivot
JWT_SECRET=替换为至少32位强随机字符串
DATA_ENCRYPTION_KEY=替换为另一条至少32位强随机字符串

# 登录态与注册策略
ACCESS_TOKEN_EXPIRES_MINUTES=480
REFRESH_TOKEN_EXPIRES_DAYS=30
ALLOW_PUBLIC_REGISTRATION=false

# 全局 AI 并发与模型端点保护
MAX_CONCURRENT_AI_REQUESTS=1
MAX_AI_QUEUE_SIZE=20
AI_QUEUE_TIMEOUT_MS=300000
MODEL_ENDPOINT_DEFAULT_CONCURRENCY=1
MODEL_ENDPOINT_QUEUE_TIMEOUT_MS=300000
PIVOT_LOCAL_MODEL_HOSTS=localhost,127.0.0.1
PIVOT_TRUST_CONTAINER_LOCAL_HOSTS=false

# 智能体与工作流治理
AGENT_MAX_CONCURRENT_RUNS=2
CHAT_AGENT_EXECUTION_ENABLED=1
PIVOT_CHAT_AUTO_EXECUTION_ENABLED=false
AGENT_DAG_NODE_CONCURRENCY=4
AGENT_RUN_TIMEOUT_MS=600000
AGENT_MODEL_REQUEST_TIMEOUT_MS=600000
AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS=300000
AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS=120000
AGENT_AUTO_CONTINUE_ON_TIMEOUT=true
AGENT_AUTO_CONTINUE_ON_STEP_LIMIT=true
AGENT_MAX_AUTO_CONTINUATIONS=12
AGENT_MAX_TOTAL_RUNTIME_MS=7200000
AGENT_TOOL_TIMEOUT_MS=120000
AGENT_CONTEXT_WINDOW_TOKENS=32768
# 0 表示按模型窗口自动分配累计预算（8 倍窗口，范围 500000 ~ 10000000）
AGENT_TASK_MAX_TOKENS_TOTAL=0
AGENT_STREAMING_TOOLS=false

# 对话上下文压缩与长期记忆
MEMORY_THRESHOLD=12000
MEMORY_MIN_MESSAGES_TO_COMPRESS=1
MEMORY_SUMMARY_KEEP_COUNT=6
MEMORY_COMPRESSION_TIMEOUT_MS=180000
MEMORY_COMPRESSION_MAX_CONCURRENT=2
LONG_TERM_MEMORY_LLM_EXTRACTION_TIMEOUT_MS=30000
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
EMBEDDING_REQUEST_TIMEOUT_MS=30000
RAG_INDEX_EMBEDDING_TIMEOUT_MS=120000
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

---

## 验证、运维与打包命令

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

### 运维检查与数据库备份

```bash
# 数据库热备份（pg_dump 自定义格式，自动轮转）
npm run backup

# 外部链路配置体检（静态只读检查 .env）
npm run check:external

# 外部链路真实连通验收（模型目录 / Embedding / MCP / 只读数据库）
npm run check:external:live
```

### 桌面客户端构建

```bash
# Windows 内网发布安装包（NSIS）
npm run dist:win

# Windows 离线发布包 / 开发测试包
npm run dist:win:offline
npm run dist:win:dev

# Linux 桌面安装包
npm run dist:linux:x64
npm run dist:linux:arm64
```

桌面端远程模式与企业托管配置详见 [远程模式部署说明](docs/远程模式部署说明.md)。

---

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
├── docs/            # 产品设计规范、部署运维手册、安全协议与第三方许可声明
├── data/            # 运行时状态、一次性初始化凭据与默认备份目录
└── uploads/         # 用户附件隔离存储目录
```

---

## 相关文档

- **使用与设计**：[普通用户使用帮助](使用帮助.md) · [产品设计规范](docs/design/DESIGN.md) · [开发规范](开发规范.md)
- **部署与运维**：[PostgreSQL 运行与升级](docs/生产环境PostgreSQL主库运行与升级说明.md) · [生产环境离线部署](docs/生产环境离线部署.md) · [桌面远程模式部署](docs/远程模式部署说明.md) · [类型化配置注册表](docs/configuration-registry.md)
- **扩展与治理**：[工具包发布与签名规范](docs/工具包发布与签名规范.md) · [第三方声明](docs/licenses/THIRD_PARTY_NOTICES.md)

---

**当前版本** v0.7.275（源码）。对话页精简了顶部和输入栏，分享与知识库草稿共用内容选择，附件在发送时上传，中断提醒可关闭并在 30 秒后自动收起。升级需应用数据库迁移 `202612120001_chat_sidebar`。 [v0.7.275 发布说明](docs/releases/v0.7/v0.7.275-对话交互与会话协作优化.md) · [完整更新日志](CHANGELOG.md)
