# 第三方组件与许可声明

### 内置影视试拍素材

随服务端 `server/assets/film-v1` 发布的模型经过选取、缩放、材质处理、重组和减面。下列素材由来源方按 [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) 提供。每个最终文件的大小与 SHA-256 记录在同目录 `manifest.json`，运行时无需访问外网。

- 人物头部、表情形态、眼部、口腔和发片来自 [VitruvianGodot](https://github.com/ibrews/VitruvianGodot/tree/8b643c3e72f39cb2f775ddeeac1612f70a9e1606) 的 Vitruvian 角色。原作者 Sean Buckley、Olaf Delgado-Friedrichs 等，详见[来源声明](https://github.com/ibrews/VitruvianGodot/blob/8b643c3e72f39cb2f775ddeeac1612f70a9e1606/NOTICE.md)。仅使用角色网格和贴图，未集成上游插件、工具代码或着色器。
- 服装基于 Mint 的 [Businesswoman Character](https://mint.gg/free-3d-models/businesswoman-character)、[Man in Business Suit](https://mint.gg/free-3d-models/man-in-business-suit)、[Chinese Woman in Hanfu](https://mint.gg/free-3d-models/chinese-woman-in-hanfu) 和 [Chinese Emperor](https://mint.gg/free-3d-models/chinese-emperor)。
- 建筑和配景选自 Mint 的 [Modern Office Building](https://mint.gg/free-3d-models/modern-office-building)、[Modern House](https://mint.gg/free-3d-models/modern-house)、[Deer](https://mint.gg/free-3d-models/deer) 和[中国主题集合](https://mint.gg/free-3d-models/collection/china)中的 Chinese Palace Hall、Chinese Paifang Archway、Chinese Pagoda、Chinese Garden Pavilion、Ancient Chinese House、Ancient Chinese Warrior。大厅、殿内装饰和树木由几何与程序材质构成。
- 临江会客厅的沙发与靠垫使用 [Sofa 02](https://polyhaven.com/a/sofa_02) 和 [Throw Pillows 01](https://polyhaven.com/a/throw_pillows_01)。扶手椅和吊灯使用 [Modern Arm Chair 01](https://polyhaven.com/a/modern_arm_chair_01) 和 [Modern Ceiling Lamp 01](https://polyhaven.com/a/modern_ceiling_lamp_01)。
- 圆茶几与盆栽组合使用 [Coffee Table Round 01](https://polyhaven.com/a/coffee_table_round_01) 和 [Potted Plant 04](https://polyhaven.com/a/potted_plant_04)。边几与花器组合使用 [Side Table 01](https://polyhaven.com/a/side_table_01) 和 [Ceramic Vase 02](https://polyhaven.com/a/ceramic_vase_02)。
- 室内结构使用 [Herringbone Parquet](https://polyhaven.com/a/herringbone_parquet)、[White Plaster 02](https://polyhaven.com/a/white_plaster_02)、[Silver Oak Veneer 01](https://polyhaven.com/a/silver_oak_veneer_01) 和 [Marble 01](https://polyhaven.com/a/marble_01) 材质。家具和材质经坐标变换、组合、贴图缩放和内嵌后随包提供。
- 环境贴图取自 Poly Haven [Shanghai Bund](https://polyhaven.com/a/shanghai_bund)、 [Modern Buildings 2](https://polyhaven.com/a/modern_buildings_2) 和 [Studio Small 09](https://polyhaven.com/a/studio_small_09)，按其[许可说明](https://polyhaven.com/license)使用。

本发行版可能包含下列第三方组件。完整的 LGPL-3.0-or-later 许可文本随发行包位于同目录的 `LGPL-3.0.txt`。

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| Tabler Icons 3.59.0（`server/assets/presentation-icons/icons.json`） | 新一代专业 PPT 矢量图标库 | MIT |
| sharp | 图片处理 Node.js 绑定 | Apache-2.0 |
| Ponytail 5.3.3 指引适配 | 中文代码审查、仓库审计与复用原则参考 | MIT |
| libvips（由 sharp 预编译二进制携带） | 图片编解码与变换 | LGPL-3.0-or-later |
| KaTeX | 公式排版 | MIT |
| ECharts | 图表渲染 | Apache-2.0 |
| Apache POI DrawingML 预设形状数据（187 类） | 原生形状的浏览器/服务端几何求值 | Apache-2.0 |
| PPT Master 形状/几何接口参考 | DrawingML 数据来源追溯与公式/圆弧行为参考 | MIT |
| PPT Master 6.10.0 完整技能发行包 | 固定工作流、模板、转换与公式工具 | MIT；包内第三方资源各自许可随原包保留 |
| LibreOffice Impress（Debian发行包） | 离线原稿静态预览 | MPL-2.0 / LGPL及所含组件各自许可，详见镜像内copyright文件 |
| Poppler（Debian poppler-utils） | 本地PDF页面栅格化 | GPL及所含组件各自许可，详见镜像内copyright文件 |
| FFmpeg / libx264（Debian发行包） | 本地页面视频与音频编码 | 构建配置决定的GPL/LGPL及相关许可，详见镜像内copyright文件 |
| Git（Debian发行包） | 主镜像内受控终端仓库状态、差异与历史查询 | GPL-2.0及所含组件各自许可，详见镜像内copyright文件 |
| ripgrep（Debian发行包） | 主镜像内受控终端文件和代码检索 | MIT或Unlicense及所含组件各自许可，详见镜像内copyright文件 |
| Matplotlib 3.11.2 及随包数学字体 | 离线预览副本中的独立公式排版 | Matplotlib许可及字体各自许可，完整声明保留在Python包与dist-info目录 |
| Mermaid 11.17.2（离线静态构建） | 回复中的图形预览 | MIT；所含依赖许可见资源清单 |
| SimpleMindMap 0.14.0-fix.3（裁剪构建） | 思维导图编辑、布局与导出 | MIT |
| Yjs 13.6.33 / lib0 | 思维导图字段级协作合并与本地撤销 | MIT |
| @xmldom/xmldom | OPML/FreeMind 的受控 XML 解析 | MIT |
| veraPDF Greenfield CLI | PDF/A 与 PDF/UA 合规验证 | GPL-3.0-or-later 或 MPL-2.0 |
| Vosk API 与 vosk-model-small-cn-0.22 | Docker 部署内离线中文语音识别 | Apache-2.0 |
| ws | 受控流式语音 WebSocket 代理 | MIT |
| CPython 3.12 | 项目 Python、Agent 与语音工作进程运行时 | Python Software Foundation License Version 2 |
| FunASR | CPU 中文双遍识别与标点模型推理 | MIT |
| PyTorch / torchaudio | CPU 张量推理与音频处理 | BSD-3-Clause |
| Silero VAD | 无语音过滤 | MIT |
| Transformers | FunASR 模型运行依赖 | Apache-2.0 |
| SeACo Paraformer、流式 Paraformer、CT-Transformer 标点模型 | 管理员离线导入的中文识别与标点权重 | Apache-2.0 |
| 内网离线 HTML 沙箱前端库集合（Three.js 0.187.0、Chart.js 4.6.3、D3 7.9.2、Vue 3.5.47、Alpine.js 3.17.6、Tailwind CSS Browser 4.3.5、Lucide 1.88.0、Anime.js 5.0.0、Matter.js 0.20.0、Cannon-es 0.20.0、Simplex Noise 4.0.3、Leaflet 1.9.4、Cytoscape 3.34.4、Rough.js 4.6.6、SortableJS 1.15.7、PapaParse 5.7.1、Canvas Confetti 1.9.4、TopoJSON Client 3.1.0、QRCode Generator 2.0.4、Day.js 1.11.23、Lodash 4.18.1、JSZip 3.10.1、js-yaml 5.4.1） | 对话与产物离线交互沙箱的本地前端运行时（含 Three.js 常用扩展） | MIT / ISC / BSD-2-Clause（JSZip 双许可选择 MIT 分支），完整许可与摘要见 `client/common/vendor/sandbox/` |
| 沙箱画板、三维控制及图表插件 | Konva 10.9.1、PixiJS 8.23.0、lil-gui 0.17.0、Chart.js DataLabels 2.2.0、Annotation 3.1.0、ECharts GL 2.1.0、ECharts WordCloud 2.1.0 | MIT、ISC、BSD。ECharts GL 的包元数据声明 MIT，随包 LICENSE 为 BSD-3-Clause，保留原文。lil-gui 和 EXRLoader 随 Three.js 分发，另附 fflate、TinyEXR、OpenEXR 及 wordcloud2.js 声明。 |
| 沙箱 JSX、数学及地图 | React 和 ReactDOM 19.3.1、Babel Standalone 7.29.20、Math.js 15.3.0、World Atlas 2.0.2 的 countries-110m | MIT、Apache-2.0、ISC。世界边界数据源自 Natural Earth，仅供示意。 |
| 沙箱交互及文件导出 | Tone.js 15.1.22、FullCalendar 标准版 6.1.22、html-to-image 1.11.13、jsPDF 4.2.1 | MIT。版本、发行文件摘要和附带声明见 `client/common/vendor/sandbox/provenance.json` 及 `LICENSES.txt`。 |
| 沙箱绘图、时间轴、截图与代码兼容 | Fabric.js 7.4.0、Prism.js 1.30.0、Tabler Icons 3.59.0、html2canvas 1.4.1、vis-timeline 8.6.0、Plotly.js 4.3.1、htm 3.1.1 | MIT、Apache-2.0。vis-timeline 在 Apache-2.0 与 MIT 中选择 MIT，Tabler Icons 的本地 SVG 路径用于生成图标遮罩。 |
| 沙箱 Office 文件 | ExcelJS 4.4.0、read-excel-file 9.3.29、write-excel-file 4.1.18、@e965/xlsx 0.20.3、docx 9.7.1、PptxGenJS 4.0.1、FileSaver.js 2.0.5 | MIT、Apache-2.0，附带组件许可见沙箱 LICENSES.txt。saxes 的 ISC 声明见 [saxes-ISC.txt](saxes-ISC.txt)。 |
| GLB 离线解码 | Three.js 0.187.0 的 examples/jsm/libs 内置 Draco glTF 和 meshoptimizer 1.1，构建时将 Draco WASM 内嵌并限制堆增长 | [Draco Apache-2.0](APACHE-2.0.txt)、[meshoptimizer MIT](meshoptimizer-MIT.txt)。来源文件和分发摘要见沙箱 provenance.json。 |
| Three.js 轻量建模、预览与导出 | three-mesh-bvh 0.10.1、three-bvh-csg 0.0.19、Three.js 自带 PLY 加载器和五个模型导出器。布尔计算工作线程由同一批锁定依赖生成，供隔离页与服务端复核共用。 | MIT。空间索引和布尔运算的声明已合入沙箱许可，另见 [cdt2d 及附带组件](three-bvh-csg-cdt2d-MIT.txt) 和 [USDZ 使用的 fflate](fflate-MIT.txt)。 |
| GSAP 3.15.1 及所列 16 个插件 | 内网 HTML 页动画与交互 | [GSAP 标准免费许可](https://gsap.com/community/standard-license/)，保留版权和专有声明。许可对特定与 Webflow 竞争的无代码动画构建工具有限制。 |
| p5.js 1.11.13 | 创意编程与画布 | [LGPL-2.1](https://p5js.org/copyright/)，完整许可及可读库代码保留在 [p5.js](../../client/common/vendor/sandbox/p5/p5.js) 和模块入口内。2026-12-18 的改动内置语言包、取消远程翻译请求并提供模块导出，允许替换库。详见[对应上游源码与构建脚本](https://github.com/processing/p5.js/tree/d38a1e3b0f91bae070a0ad26258315198960ca0d)。 |
| Highcharts 可选主库 | 仅在获授权的企业内网部署启用 | [Highsoft 授权协议](https://shop.highcharts.com/license)。默认构建不含此库。部署方核对产品、发行版本、使用与内部离线分发范围。 |

libvips 以动态链接库形式与应用分发；用户可以替换该动态库。项目未修改 libvips 本身。有关源代码和许可信息，请访问组件各自的上游发布页或本发行包内的相关许可文件。

思维导图编辑器基于 [SimpleMindMap](https://github.com/wanglin2/mind-map) 开源库构建，版权归 The MindMap Team 所有。项目只编译所需插件，未引入其闭源桌面产品。完整 MIT 许可见 `SIMPLE-MIND-MAP-MIT.txt`；实际构建依赖、精确版本和摘要见 `client/common/vendor/simple-mind-map/0.14.0-fix.3/provenance.json`，所含组件完整许可保存在同目录 `LICENSES.txt`。运行时不依赖 CDN。

Mermaid 图形预览使用 [Mermaid](https://github.com/mermaid-js/mermaid) 11.17.2，按需加载本地构建；DOMPurify 双许可部分选择 Apache-2.0 分支。D3 的表格对象转换在构建时替换为静态闭包，避免动态函数构造。完整依赖版本、原始许可和构建摘要位于 `client/common/vendor/mermaid/11.17.2/`，主界面不加载该运行时，不依赖公网服务。

Docker 发行镜像中的 veraPDF CLI 来自 veraPDF 官方固定版本安装包，构建时校验 SHA-256 后以 CLI-only 模式安装。veraPDF 仅用于验证，不执行 PDF/A 转换；其完整许可与源代码获取方式见 [veraPDF 官方项目](https://github.com/veraPDF/veraPDF-apps)。

Vosk 运行库由固定版本 Python 依赖安装，其第三方依赖许可随各包的 dist-info 一同保留。中文模型来自 [Vosk 官方模型列表](https://alphacephei.com/vosk/models)，构建时校验 SHA-256；运行时无需联网下载。完整 Apache-2.0 文本随包提供在 `APACHE-2.0.txt`，模型内容未被修改。

主镜像中的 CPython 3.12 来自 [Python 官方 Docker 镜像](https://github.com/docker-library/python)，解释器自带的 `LICENSE.txt` 随标准库目录保留；项目未修改解释器源码。系统软件可能因发行版依赖保留自己的 Python，项目通过 `/usr/local/bin/python3.12` 明确选择运行时。

CPU 语音 Python 包的许可证、作者和版本元数据随虚拟环境中的 `dist-info` 保留。模型权重由管理员单独导入，不打包进主镜像；交付时须连同模型仓库的说明及许可一并保留。

## Ponytail 指引

Ponytail 指引固定参考 [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail/tree/96608e078b2d5ea607c5c3b8b5a54d1c1fba6846) 的 5.3.3 版本，提交 `96608e078b2d5ea607c5c3b8b5a54d1c1fba6846`。原 `server/skills/code-review/SKILL.md` 和 `server/skills/code-audit/SKILL.md` 已随代码开发应用下线移除；仓库开发指引 [AGENTS.md](../../AGENTS.md) 仍保留其原则适配，完整原始 MIT 许可与版权声明见同目录 `PONYTAIL-MIT.txt`，随服务端和桌面发行保留。

## DrawingML 预设形状

原稿/视频执行镜像及终端Runner中的Debian组件通过发行包安装，未删除 `/usr/share/doc/<package>/copyright`，各包版本和对应源代码由Debian相同发行版及安全更新仓库提供。正式离线分发时须随镜像保留版权声明及适用许可，并提供与实际二进制对应的源代码获取或随附方式；不能以PPT Master的MIT许可覆盖LibreOffice、Poppler、FFmpeg或字体的独立许可。

固定来源与转换方式见 `client/vendor/presentation/NOTICE.md`。运行时目录由 Apache POI 5.4.1 的形状数据机械转换，随发行版保留 Apache-2.0 完整文本；PPT Master 的 MIT 声明同时保留。文件位于 `client/vendor/presentation/`，不依赖在线下载。
