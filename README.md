# Pivot（智枢）

![版本](https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.9.47-%2310b981)
![授权](https://img.shields.io/badge/%E6%8E%88%E6%9D%83-%E5%85%A8%E6%A0%88%E7%89%88-blue)
![Node.js](https://img.shields.io/badge/Node.js-20%20%7C%2022%20%7C%2024-339933)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169e1)


Pivot 是面向企业内网和离线环境的办公与业务自动化平台。用户可以查询内部制度、核对业务数据、编写公文和制作汇报，也可以把反复执行的步骤保存成自己的工作流。

> **正式架构基线 · 分层混合架构**
>
> **统一工作台 + 普通对话 + 专业应用 + 自动化，底层共享业务能力，AI 按需参与，智能体可选启用。**


[使用帮助](使用帮助.md) · [正式架构方案](docs/design/分层混合架构.md) · [发展路线图](docs/roadmap.md) · [本地快速启动](#本地快速启动) · [生产部署与升级](#生产部署与升级docker--离线内网) · [离线部署手册](docs/生产环境离线部署.md) · [更新日志](CHANGELOG.md)

**当前版本** v0.9.47（源码） · [本版更新](CHANGELOG.md#对话工具调用知识库追问与-ppt-预览编辑) · [开发验证](docs/design/对话工具知识库与演示文稿验收.md) · [升级与回退](docs/生产环境离线部署.md#v0946-升级与回退)

**对话工具与知识库**　在对话中[指定工具或继续查询资料](使用帮助.md#指定工具和追问资料)。例如，先问“@财务 报销需要哪些材料？”，再问“那期限呢？”。独立问题不再因为字数少而拼接上一题。选定的工具不可用时，仍可核对知识库依据和工具状态。

**对话里的 PPT**　[在回复里翻页、全屏播放和修改指定页](使用帮助.md#在对话中查看和修改-ppt)，需要时再保存到文稿库、进入工作台精修或导出。历史沙箱网页生成的 PPTX 通过检查后可先在浏览器预览。[兼容范围和限制](docs/design/离线HTML沙箱.md#对话演示文稿与历史网页)

**对话里的 Word 和 Excel**　[在回复里阅读文档、切换工作表](使用帮助.md#在对话中查看-word-和-excel)，确认后再生成 DOCX 或 XLSX。任务文件和离线网页生成的常规办公文件也可先预览。[格式与限制](docs/design/离线HTML沙箱.md#对话中的-word-和-excel)

**三维建模**　新建项目可「先预览」。在[AI 助手和场景树](使用帮助.md#使用分组阵列和-ai-增量编辑)中选中一个或多个对象，连续调整尺寸、材质和机位，核对画面与参数差异后一次保存。手动修改后可点「保存并发送」。

从 24 件内置素材和 8 种表面纹理开始，设置[环境光、角色动作、对白口型和镜头](使用帮助.md#用一句描述生成场景与漫游视频)。浏览器可选本机 WAV 原声，服务器视频保持无声。

在「对象属性」展开[画面检查与优化](使用帮助.md#检查画面与渲染交付)，可在本机检查试拍，也可逐轮确认视觉模型复检。对比原版与调整后的同一帧，再从「渲染交付」输出指定帧 PNG、服务器 EXR 或整段 MP4。人物试拍尚未通过[影视级写实验收](docs/design/三维建模优化改造方案.md#v0945-工作台改造与验证)。

三维建模可从[授权资产库](使用帮助.md#使用受控资产和地形)添加固定版本的模型和分块地形，在画布中调整位置、比例和机位。已部署[服务器 GPU 队列](使用帮助.md#使用服务器渲染队列)的站点可提交静帧，支持视频的工作进程还可按已保存路线渲染 MP4。

资产库默认开启。管理员需先[发布资产并按版本授权](docs/design/三维建模阶段4验收.md#发布资产)。服务器渲染队列默认关闭，需[部署独立工作进程](docs/design/三维建模阶段4验收.md#启动独立渲染进程)并在目标 GPU 上验收。[阶段 4 审查与实测](docs/design/三维建模阶段4验收.md#阶段-4-复核记录)

PPT Master 自主制作会记录分批清单进度，区分总页数、起始位置和批次大小问题。任务中断后，可查看[如何从已登记页面继续](使用帮助.md#分批清单出错后如何继续)。

## 智能体执行与交付

试用账号可以在原任务里重新核验已生成的报告，缺少格式时只补缺项。外部操作等待真实回执，结果未知时请先核对原系统。普通对话沿用原有开关，分级执行默认只记录建议，固定工作流保留原有审批和提交规则。

[任务操作](使用帮助.md#核验未完成时如何处理) · [按账号和场景试用](docs/design/智能体核验恢复实施说明.md#开启与回退) · [开发验收记录](docs/design/智能体验收与试用记录.md#开发环境工程验收)

## 本机操作与桌面协作

在完整桌面端打开「应用中心 → 代码开发」，登记 Git 仓库并创建项目对话。可在执行中追加要求、截图或日志，确认允许修改的文件，按轮查看差异、核对复测次数和恢复中断任务。撤销后须重新测试并审查。限时授权仅对指定试用账号开放，交付仍需人工确认。[操作指南](使用帮助.md#在项目对话中连续开发) · [C5–C9 验收记录](docs/design/代码开发项目对话第二阶段验收.md)

在「应用中心 → 三维建模」使用[分组、阵列和 AI 增量编辑](使用帮助.md#使用分组阵列和-ai-增量编辑)，也可以使用[一句话人物与实景试拍](使用帮助.md#用一句描述生成场景与漫游视频)。参数项目按账号保存在服务端，本地导入网格只在本机处理。Draco、Meshopt 压缩 GLB 导入和三档画质默认开启。影视素材使用固定版本和摘要校验，普通 GLB 默认上限为 100 MiB、200 万个三角面，受控代理限 16 MiB、30 万个三角面。[开关及上限](docs/design/离线HTML沙箱.md#三维导入的部署和回退)

需要本机 Blender 渲染和导出时，在完整桌面客户端的「本机授权中心」选择可信程序。可从工作台点击「带到对话」继续编辑基础构件。交接前请隐藏受控资产、地形和内置影视素材，并将可见基础构件改回纯色。要保留表面纹理可导出 GLB。[三维建模使用帮助](使用帮助.md#311-三维建模)

[本机静帧](docs/design/三维建模阶段2验收.md)默认开启，执行时仍需授权并逐项确认。工作台按设备能力提供 1080p、1440p 和 4K，支持当前机位 PNG、16 位 EXR 及配套 .blend 工程。[操作步骤](使用帮助.md#从当前机位输出静帧)

从早于 v0.9.42 的版本升级时，请提前将仅存于浏览器的项目迁入服务端。数据库迁移会转换已有项目历史和渲染快照。含受控资产的项目仍需开启资产读取并获得对应版本的授权。[升级与回退](docs/生产环境离线部署.md#v0945-升级与回退)

授权浏览器与站点后，用 `/task @browser` 启动单站点任务。通过「文件」菜单查看活动会话、定位已保存文件或打开外部编辑器协作。操作前请核对设备、目标和交付范围。

[浏览器操作](使用帮助.md#在独立浏览器完成多步任务) · [Blender 建模](使用帮助.md#使用-blender-建模和导出) · [编辑器协作](使用帮助.md#用外部编辑器协作) · [实测与限制](docs/design/本机浏览器与专业软件验收.md)

## 项目定位

Pivot 面向需要私有化部署、资料使用可追溯、工作成果可复核的组织。即使没有公网连接、算力有限或自部署模型暂时不可用，用户也应能继续完成不依赖该模型的工作。

| 工作入口 | 主要用途 |
| --- | --- |
| **统一工作台** | 从个人首页开始工作，搜索会话、运行记录和工作流，处理待办，继续近期工作 |
| **普通对话** | 日常问答、附件分析、知识库检索、文字起草和授权工具直调，将选定材料带入应用 |
| **专业应用** | 制作 PPT、公文和思维导图，分析数据与资金流水，建立数据模型，制作简单三维零件，查询法规，处理 OCR、PDF 和音视频转写 |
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
| 在哪里查看本地三维模型、制作零件和导出文件 | [应用中心 → 三维建模](使用帮助.md#311-三维建模) · [三维格式与限制](docs/design/离线HTML沙箱.md#轻量三维建模与本地预览) |
| 如何生成可离线运行的网页、动效、图表与办公文件 | [离线 HTML 沙箱](docs/design/离线HTML沙箱.md) · [第三方许可](docs/licenses/THIRD_PARTY_NOTICES.md) |
| 如何从应用中心管理代码项目、从空目录建工程和按项目切换对话 | [代码工作区应用](docs/design/本机编程工作区.md#代码工作区应用与项目对话) · [编程项目管理](使用帮助.md#管理多个项目和新建工程) · [多语言断网检查](docs/design/本机编程工作区.md#多语言断网检查) |
| 如何审查差异、恢复任务和交付代码 | [任务与交付](使用帮助.md#查看项目任务审查差异和交付) · [第六至九阶段验收](docs/design/本机编程工作区第六至九阶段验收.md) |
| 如何从聊天发起项目任务并与外部编辑器协作 | [聊天编程与审批](使用帮助.md#从聊天发起本机编程任务) · [VS Code 和 Cursor](使用帮助.md#用外部编辑器协作) · [编辑器验收](docs/design/本机编程工作区编辑器验收.md) |
| 如何让智能体跨模块开发、处理冲突并在独立审查后合并 | [收藏功能示例](使用帮助.md#让智能体完成跨模块开发) · [工程开发说明](docs/design/本机编程工作区.md#第三阶段工程开发) · [第三阶段验收](docs/design/本机编程工作区第三阶段验收.md) |
| 如何让智能体在隔离分支修改代码、离线测试并按失败结果修复 | [使用帮助](使用帮助.md#56-让智能体修改本机代码) · [离线开发镜像](docs/design/本机编程工作区.md#离线开发镜像) · [隔离修改验收](docs/design/本机编程工作区第一阶段验收.md#开发验证) · [自动测试与修复验收](docs/design/本机编程工作区第二阶段验收.md) |
| 报告已生成但核验超时，如何只复核原结果 | [任务恢复操作](使用帮助.md#核验未完成时如何处理) · [按账号和场景试用](docs/design/智能体核验恢复实施说明.md) · [验收记录](docs/design/智能体验收与试用记录.md) |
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
npm run test:e2e -- smoke.spec.js  # 日常浏览器冒烟
npm run test:e2e
```

### GitHub Actions 分级回归

| [CI](.github/workflows/ci.yml) 触发条件 | 执行内容 |
|---|---|
| 推送到 `main` 或向 `main` 提交 PR | Node 22.23.4 全量测试与覆盖率、浏览器冒烟、Docker 基础镜像、Windows 桌面冒烟包 |
| 每天北京时间 02:17 | Node 20.19.0、22.23.4、24 全量测试和完整浏览器回归 |
| 手动运行 CI 或推送 `v*` 标签 | 三个 Node 版本、完整浏览器回归和两项构建，共 6 项。另在 Node 22 中独立检查 Agent 发布质量、故障恢复与资源争用 |

每轮只在 Node 22 执行静态检查，覆盖率步骤同时运行全量 Node 测试。同一 PR 或 `main` 连续提交时，新提交会取消上一轮日常回归，夜间和发布验收独立运行。

发布前在 **Actions → CI → Run workflow** 选择候选分支，或使用对应版本标签触发的完整验收。核对同一提交的 6 项均通过后再发布。工作流本身不发布制品。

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
