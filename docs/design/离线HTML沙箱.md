# 离线 HTML 沙箱

[v0.9.46 对话演示文稿与历史网页](#对话演示文稿与历史网页) · [用户操作](../../使用帮助.md#在对话中查看和修改-ppt) · [验收记录](对话工具知识库与演示文稿验收.md#演示文稿) · [升级与回退](../生产环境离线部署.md#v0946-升级与回退)

[v0.9.28 多模型导入与工作台更新](../../CHANGELOG.md#三维建模多模型导入与工作台控件清理) · [v0.9.6 应用入口调整](../../CHANGELOG.md#三维建模独立应用与对话入口调整) · [v0.9.3 三维建模更新](../../CHANGELOG.md#轻量三维建模与本地模型预览) · [操作示例](../../使用帮助.md#311-三维建模) · [升级与回退](../生产环境离线部署.md#v0928-升级与回退) · [问题排查](../deployment/日志审计与运维.md#排查轻量三维建模与导出) · [第三方声明](../licenses/THIRD_PARTY_NOTICES.md)

离线交互网页与办公导出始于 [v0.8.60](../changelog/v0.8-archive.md#离线交互网页与办公文件导出)。以下清单按 v0.9.6 默认构建统计。

默认清单含 63 个库，另有 48 个 Three.js 扩展入口和 16 个 GSAP 插件。构建清单单独登记 56 个 npm 包、185 个资源文件，约 53.28 MiB。运行时还复用项目的 ECharts、Mermaid、KaTeX、Marked、DOMPurify、Highlight.js，并为 Three.js 随附的 lil-gui 提供独立入口。扩展和插件不重复计入库总数。Highcharts 属于可选组件，未计入默认清单。

聊天中的 HTML 代码块在对话内显示为带自动派生文件名的紧凑文件卡片，点击后在右侧非模态分屏抽屉中默认进入无脚本静态预览，用户显式点击「离线沙箱运行」才运行脚本；关闭右侧抽屉或切换其他预览时立即销毁沙箱实例。「下载离线版」将已识别的脚本和模块装入一个 HTML 文件，可用本地浏览器打开。源码下载保留原始内容。独立文件脱离 Pivot 隔离环境，打开前请确认代码可信。

## 写法

使用完整 HTML 文档或 HTML 片段。经典脚本的 `src` 可以直接填清单里的包名，浏览器模块使用 `type="module"` 和裸模块名。预览与下载都识别常用 CDN 写法，统一使用项目锁定版本。自定义构建、任意 npm 子路径和动态拼接的资源地址没有通用映射。

| 场景 | 入口与注意事项 |
| --- | --- |
| 三维控制 | `import GUI from 'lil-gui'`，经典脚本用 `new lil.GUI()`。Three.js 可用 `three/addons/controls/ArcballControls.js`、`loaders/MTLLoader.js`、`loaders/EXRLoader.js`、`misc/GPUComputationRenderer.js`、`utils/SkeletonUtils.js`，后三类路径也需要 `three/addons/` 前缀。模型与纹理需自带，加载器可用 `parse` 处理内存数据。 |
| 画板和动画 | `konva` 使用 `Konva` 或 ESM 默认导出，`pixi.js` 使用 `PIXI` 或命名导出。PixiJS 8 的应用初始化需等待 `app.init()`。 |
| 图表 | 先用 `chart.js` 再加载 `chartjs-plugin-datalabels` 和 `chartjs-plugin-annotation`。标签需显式调用 `Chart.register(ChartDataLabels)`。用 `echarts` 配合 `echarts-gl` 或 `echarts-wordcloud`。这四个插件使用经典脚本。三维渲染需要设备支持 WebGL。 |
| 科学计算 | `mathjs` 可用全局 `math.evaluate` 或命名导出 `evaluate`。 |
| 地图 | `world-atlas` 经典脚本提供 `worldAtlas.countries110m`，模块默认导出同一份 TopoJSON。配合 `d3` 和 `topojson-client` 绘制。兼容常见 jsDelivr 和 unpkg 上 world-atlas 2 的 countries-110m.json 固定地址，数据来自本地。底图仅供示意，不含在线瓦片和高精度行政边界。 |
| 音乐与日历 | `tone` 提供 `Tone` 和模块导出，用户点击后再调用 `await Tone.start()`。使用内置合成器或自带音频数据。`fullcalendar` 使用标准版全局 `FullCalendar.Calendar`。 |
| 导出 | `html-to-image` 可用全局 `htmlToImage` 或模块导出。`jspdf` 经典入口为 `new jspdf.jsPDF()`。中文 PDF 文本需要自行嵌入字体，也可将页面转成 PNG 后插入 PDF。 |

### 轻量三维建模与本地预览

[v0.9.45 三维工作台](三维建模优化改造方案.md#v0945-工作台改造与验证)通过宿主读取固定清单内的模型与环境贴图。离线隔离页只为随包表演角色建立骨骼、蒙皮和口型驱动，普通 GLB 和 glTF 仍按静态模型校验。可见的内置影视节点不能导出为普通网格、带入聊天或交接本机基础构件工具。程序化表面纹理可随 GLB 导出，交接本机基础构件前需切回纯色。

本地出片走三维工作台专用消息通道，普通离线 HTML 的导出白名单不变。视频编码需安全上下文和 VP9 编码支持。隔离页按机位和帧号渲染，宿主校验运行实例、账号、帧头、尺寸、帧数和容量后封装 MP4。可选的 WAV 原声由宿主复核采样格式与时长后封装，不复制输入文件元数据。指定帧 PNG 只接收固定尺寸的 RGBA 像素，宿主编码并在下载确认后核对项目和版本。

本机试拍在隔离页采集首、中、尾帧。视觉模型检查每轮须经宿主确认，复检另发原版三帧，参考图可选。受控资产与地形不能参与本机试拍。检查记录随工作台释放，选定优化方案仍走项目版本检查和确认保存。[画面检查与渲染交付](三维建模优化改造方案.md#画面检查与渲染交付)

[v0.9.41 受控资产和地形](三维建模阶段4验收.md)默认开启。工作台宿主页按当前账号、版本和摘要请求内嵌贴图的 GLB 或高度区块，再传给隔离页。隔离页沿用既有来源、实例、令牌和离开时销毁检查。服务器队列独立于本机 Blender，须确认提交和下载。普通本地导入不进入资产库。

从「应用中心 → 三维建模」或个人工作台常用入口进入。应用标识为 `modeling-3d`，与「数据建模」的开关相互独立。可从聊天里已完成的参数建模结果打开交互预览，或选择「在三维建模中打开」。应用内点击「带到对话」可将当前场景与选中对象带回建模对话。三维预览要求 Chrome 或 Edge 94 及以上版本和 WebGL 2。无法启动时请检查浏览器硬件加速。

- **项目和版本**　参数项目按账号保存在服务端数据库。每次手动保存记录一版，保留最近 30 版。恢复旧版后保存会生成新版本。项目列表、打开、删除和版本恢复均经过当前账号权限校验。原始导入网格仍只在隔离页处理，不进入项目库。
- **按参数生成**　点击画布或通过「对象属性 → 当前对象」选择对象，可编辑长方体、圆柱体或球体的宽、深、高、位置、旋转角度、颜色、金属度和粗糙度。每个物体可用至多 4 个圆柱或矩形工具制作贯穿孔、凸台和相交体，可调直径与偏移。参数场景最多 512 个节点、4,096 个展开构件和 16 个布尔工具。可撤销与重做。
- **建模助手**　新建时可先预览。编辑时助手按已保存的修订、所选节点与上轮待确认操作生成建议。服务器重放操作并校验每一步，隔离页临时显示结果。确认后才创建项目或保存新版本。场景树支持多选，快捷要求只填入文字。[连续预览与场景选择](三维建模优化改造方案.md#连续预览与场景选择)
- **Blender 执行**　在完整桌面端授权程序，选择视角、布光和输出格式，提交操作后核对设备与参数，在本机选择目录。支持 .blend、PNG、GLB、OBJ 和 STL。开启静帧后可按设备能力使用当前机位生成 PNG、16 位 EXR 及配套工程。带布尔操作的参数需要具有对应能力的新版桌面端。查看[本机授权与限制](本机浏览器与专业软件.md#blender)。
- **查看与调整**　拖动旋转，滚轮或双指缩放。键盘聚焦画布后可用方向键和加减键。Blender 参数按 X、Y、Z 填写，视图包围盒按宽、高、深显示。整体变换可调整比例和竖轴角度。视角、辅助网格和线框不会写入模型文件。
- **本地网格**　项目加载完成后，隔离页按选择顺序读取文件并汇总每批失败原因。首个有效文件替换参数场景，后续文件追加。每个文件独立维护位置、旋转、缩放、材质和撤销记录。组合 GLB 回读后按单个文件管理。原始文件不会上传给模型，也不会转换为可编辑的参数项目。离开前请先导出。
- **导入**　支持在同一场景中批量或分次叠加多个静态网格，本地 GLB 和组合场景默认使用标准档，其他格式单文件及受控资产代理各不超过 16 MiB、30 万个三角面。GLB 与 glTF 2.0 只使用内嵌数据，贴图限内嵌 PNG、JPEG。OBJ 使用单文件几何，不读取外置 MTL。STL 支持文本或二进制，PLY 支持常见三角面结构。不处理外部引用、未知扩展、骨骼动画、纯点云或工程图纸。可按部署开关开启 GLB 的 Draco 和 Meshopt 解码。
- **导出**　GLB、内嵌 glTF、OBJ、STL、PLY 可重新载入，USDZ 只导出。顶栏菜单直接传入格式，宿主页复核当前账号、运行实例、扩展名、内容和格式对应的资源上限，用户确认后才下载。不同格式可能丢失材质或贴图，优先选 GLB。尺寸没有自动换算为毫米，打印或加工前请在专业软件中复核单位、孔径与网格闭合性。

在交互式 HTML 里可以使用 `three-bvh-csg` 和 `three-mesh-bvh` 模块，或使用同名经典脚本。经典脚本提供 `ThreeBvhCsg` 与 `MeshBVHLib`，主库按依赖顺序补齐。所有导出器均从 `three/addons/exporters/` 导入，导出前应先更新世界矩阵，仅传入模型对象。以下示例在按钮点击时生成一个带孔长方体，下载后可在应用中心打开「三维建模」，点击「导入模型」查看。

```html
<button id="part">导出带孔零件</button>
<script type="module">
import { BoxGeometry, CylinderGeometry } from 'three';
import { Brush, Evaluator, SUBTRACTION } from 'three-bvh-csg';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
document.querySelector('#part').onclick = async () => {
    const base = new Brush(new BoxGeometry(80, 16, 48));
    const cutter = new Brush(new CylinderGeometry(12, 12, 32, 48));
    base.updateMatrixWorld();
    cutter.updateMatrixWorld();
    const evaluator = new Evaluator();
    evaluator.useCDTClipping = true;
    const part = evaluator.evaluate(base, cutter, SUBTRACTION);
    const data = await new GLTFExporter().parseAsync(part, { binary: true });
    PivotExport.save(data, '带孔零件.glb');
};
</script>
```

### 三维导入的部署和回退

按需在服务端环境中设置下表变量，重启服务并刷新宿主页。开关通过现有沙箱版本配置下发，交付复核以宿主读取的值为准。浏览器和本机 Blender 共用基础几何字段约束，三轴尺寸为 0.001～1,000，位置为 −10,000～10,000，旋转为 −360°～360°。导入的本地网格和代理文件不进入参数项目或本机审批，受控资产仅以固定版本引用保存。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PIVOT_MODEL_COMPRESSION` | `true` | 仅对 GLB 接受 `KHR_draco_mesh_compression` 与 `EXT_meshopt_compression`。允许 Meshopt 声明无 URI 的虚拟解码缓冲区。 |
| `PIVOT_MODEL_QUALITY` | `true` | 显示画质、框选和可用的代理选项。启用后从轻量开始，标准和专业启用 ACES、PMREM 和软阴影。 |
| `PIVOT_MODEL_CEILING` | `standard` | 控制 GLB 的硬限制，独立于画质选择。其它格式沿用默认限制。 |
| `PIVOT_MODEL_ASSETS` | `true` | 按账号授权浏览资产目录、读取代理和地形。 |
| `PIVOT_MODEL_RENDER_QUEUE` | `false` | 已保存项目的服务器静帧队列，需要独立 GPU 工作进程。 |
| `PIVOT_MODEL_RENDER_SLOTS` | `2` | 所有工作进程共享的运行上限，可设 1 至 32，每个账号同时最多运行 1 项。 |
| `PIVOT_MODEL_LONG_RENDER` | `true` | 开启已授权的本机异步静帧和配套工程。详见[阶段 2 协议与复测](三维建模阶段2验收.md)。 |

| GLB 上限 | 编码 MiB | 三角面 | 顶点 | 解码 MiB | 预计内存 MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| legacy | 16 | 300,000 | 900,000 | 64 | 192 |
| light | 30 | 500,000 | 1,500,000 | 96 | 256 |
| standard | 100 | 2,000,000 | 6,000,000 | 256 | 512 |
| professional | 250 | 5,000,000 | 15,000,000 | 512 | 1,024 |

- 文件、组合场景、导出候选分别校验。预计值包含缓冲区、法线、纹理、实例和空间索引。最多 5,000 节点、5,000 网格、1,024 材质、128 纹理、64 图片，图片单边最多 8,192 像素，网格压缩比上限为 256。策略见 `client/common/sandbox-model-policy.js`。
- 静态材质允许 `KHR_materials_unlit`。实例化只按 `EXT_mesh_gpu_instancing` 中相同网格与材质的显式声明执行。启用画质选项时，非实例叶节点可在 `extras.pivotProxyMesh` 指向同文件内面数更少的网格，拖动和缩放时使用代理，导出始终读取原网格。普通重复节点保持独立。
- 预检、解码、创建几何、上传纹理和完成分阶段显示。取消会保留先前已成功挂载的文件。工作线程或 OffscreenCanvas 不可用时转为主线程分批处理。任一解码器内部的单次运算仍为同步操作。大模型应优先使用 Worker。
- 遇到超预算可降低画质、选择离线代理，或在 Blender 中手动打开原始网格。服务端禁用压缩后，请先在本机解压再导入。回退时关闭压缩与画质，设为 legacy 档位并刷新，已保存项目无需迁移。
- 维护时执行 `npm run build:sandbox-vendor` 和 `npm run check:sandbox-vendor`。解码器来自锁定的 Three.js 和内嵌 WASM。向隔离页提供固定 Blob 工作线程，宿主以同一源代码创建受控模块工作线程。两端均禁止工作线程发起数据连接。变更工作线程或校验器后必须重新生成摘要。详见[阶段基准与复测](三维建模阶段0和1验收.md)。

### 三维建模验证范围

浏览器端沿用 Three.js 0.187.0。新增 `three-mesh-bvh@0.10.1` 和 `three-bvh-csg@0.0.19`，导入 PLY 时使用 `PLYLoader`。经典脚本会按依赖顺序加载，独立页面按需递归内联模块，空间索引、布尔工具和导出器共享同一份 Three.js。

| 文件 | 本地打开 | 导出器 | 使用建议 |
| --- | --- | --- | --- |
| GLB | 支持 | `GLTFExporter` 二进制模式 | 优先用于单文件交换与回读 |
| glTF | 支持内嵌数据 | `GLTFExporter` 文本模式 | JSON 内保留缓冲区和贴图，不能引用外置文件 |
| OBJ | 支持单文件几何 | `OBJExporter` | 不加载外置材质库，跨软件使用时核对外观 |
| STL | 支持文本和二进制 | `STLExporter` | 导出二进制网格，打印前核对单位与闭合性 |
| PLY | 支持三角网格 | `PLYExporter` | 不支持仅含点云的文件 |
| USDZ | 仅导出 | `USDZExporter` | 只验证本地导出器生成的包结构，未在原生增强现实设备验收 |

v0.9.6 将入口迁至应用中心，保持原有网格处理和导出能力。迁移测试覆盖卡片搜索、常用入口直达、独立开关、访问记录、账号切换和延迟加载取消。

初版 v0.9.3 开发回归覆盖 64 项用例，分布在沙箱运行时、浏览器预览、聊天输入菜单、对话流程与附件预览五组测试中。带孔零件开启线框并调整尺寸后，六种导出均经过确认，五种可读格式回读的包围盒均为 96 × 32 × 144。STL 样例核对每条无向边均属于两个三角面。测试也覆盖拒绝无效索引、非有限坐标、外部引用、伪造格式和取消下载后不交付。

v0.9.28 将两项旧控件回归迁至属性抽屉和导出菜单。浏览器测试使用模拟助手与 Blender 回执，另用隔离 PostgreSQL 验证项目鉴权、版本和冲突处理。在配置好测试数据库的开发环境中，可用项目入口串行复核。

```powershell
node scripts/run_node_tests.js tests/modeling-3d.test.js tests/app-availability.test.js tests/personal-workbench.test.js tests/attachment-office-preview-integration.test.js tests/chat-direct-answer-convergence.test.js tests/code-preview-browser.test.js tests/sandbox-offline-runtime.test.js tests/chat-input-menu.test.js
```

### 更多模型常用写法

| 功能 | 使用方式 |
| --- | --- |
| 交互图表及时间轴 | `plotly.js-dist-min` 提供完整 `Plotly`，兼容常用 `cdn.plot.ly` 地址。三维图表仍需设备支持 WebGL。地图瓦片、远程数据和外部数学字体不随包提供。`vis-timeline` 含 `vis.Timeline`、`vis.DataSet` 和 `vis.Graph2d`，使用本地样式。 |
| 画布、模板 | `fabric` 使用 Fabric.js 7 的 `fabric.Canvas` 等接口，旧版回调写法可能需要改成 Promise。`htm` 提供经典脚本的 `htm.bind` 和 ESM 默认导出。 |
| 图标 | 引用 `<link rel="stylesheet" href="@tabler/icons">` 后可写 `<i class="ti ti-home"></i>`。使用 SVG 遮罩，无远程字体。脚本或模块还提供 `outline` 和 `filled` 路径数据。 |
| 代码高亮 | `prismjs` 提供 `Prism`、常用语言、亮色和暗色样式。未引入动态语言下载器。 |
| 页面截图 | `html2canvas` 在隔离预览中通过 html-to-image 绘制，兼容常用的尺寸、缩放和背景参数。离线文件直接打开时使用原版 html2canvas。复杂样式和特殊回调的效果可能不同。 |

### GSAP 动画与 p5.js

GSAP 3.15.1 支持经典脚本和模块导入。经典脚本引用 `gsap/ScrollTrigger` 等插件时自动补齐核心。模块支持 `import { gsap } from 'gsap'` 和 `import { ScrollTrigger } from 'gsap/ScrollTrigger'`，插件子入口与核心共享同一实例。已内置 ScrollTrigger、ScrollToPlugin、MotionPathPlugin、DrawSVGPlugin、MorphSVGPlugin、Flip、Draggable、SplitText、TextPlugin、Observer、CustomEase、ScrambleTextPlugin、InertiaPlugin、Physics2DPlugin、PhysicsPropsPlugin 和 PixiPlugin。使用前显式调用 `gsap.registerPlugin(...)`。仅在 GSAP 标准许可覆盖的用途内使用，保留版权声明。

p5.js 采用 1.11.13，支持全局模式和模块默认导出的构造器。库的可读代码、LGPL-2.1 文本及内置翻译会随页面提供。替换库时保持独立脚本边界，维护者可在 [构建脚本](../../scripts/build_sandbox_extras.js) 中核对本地化改动。未收录 p5.sound，音频请使用 Tone.js 或浏览器原生接口。

```html
<div id="stage"></div>
<script src="gsap"></script>
<script src="p5"></script>
<script>
function setup() {
    const canvas = createCanvas(320, 180);
    canvas.parent('stage');
    noLoop();
    background(248);
    circle(160, 90, 60);
    gsap.from('#stage', { opacity: 0, duration: 0.5 });
}
</script>
```

### 企业可选 Highcharts

默认构建不包含 Highcharts，模型不会推荐该库。Highsoft 将企业内部工具纳入商业许可范围，详见[官方许可问答](https://shop.highcharts.com/faq)。未启用时请使用 ECharts 或 Plotly。

仅在获得相应授权后，在访问范围限于获授权人员的内网部署中，使用本地官方发行包目录。目录应包含 `package.json` 和 `highcharts.js`，构建不会自动下载或运行该包。不要向仓库提交企业专有库或授权凭据。

```powershell
npm run build:sandbox-vendor -- --highcharts-dir="E:\licensed\highcharts"
npm run check:sandbox-vendor
```

上述构建仅开放经典脚本 `<script src="highcharts"></script>` 的内部预览。只有已确认授权覆盖内部离线文件分发时，才在同一构建命令末尾添加 `--highcharts-offline`。构建会记录版本、摘要和范围。部署时同步携带本地生成的 `highcharts/highcharts.js` 和清单，重启服务。不要将此构建发布到公网，或将带有该库的独立页面转发给授权范围外的人员。

恢复默认时执行不带参数的 `npm run build:sandbox-vendor`，复核清单并同步清除旧部署中的可选文件，再重启服务。预览和下载入口的限制无法撤回已分发的副本，也不代替企业网络访问控制。

### React 单文件示例

```html
<div id="root"></div>
<script type="text/babel">
function App() {
    const [count, setCount] = React.useState(0);
    return <button onClick={() => setCount(count + 1)}>已点击 {count} 次</button>;
}
ReactDOM.createRoot(document.getElementById('root')).render(<App />);
</script>
```

`text/babel` 和 `text/jsx` 按需加载 Babel。模块 JSX 可加 `data-type="module"`，从 `react` 和 `react-dom/client` 导入。编译后的模块也可引用 `react/jsx-runtime`。交互空间的 React 源码可提供默认导出的组件、名为 App 的组件或自行挂载到 root。该入口不安装第三方组件包，也不提供服务端渲染。

### 下载图片

```html
<script src="html-to-image"></script>
<article id="poster">我的离线海报</article>
<button id="save">导出图片</button>
<script>
document.getElementById('save').onclick = async () => {
    const blob = await htmlToImage.toBlob(document.getElementById('poster'));
    PivotExport.save(blob, '海报.png');
};
</script>
```

预览页可调用 `PivotExport.save(blob, 文件名)`，支持不超过 16 MiB 的 PNG、JPEG、PDF、XLSX、DOCX、PPTX、GLB、glTF、OBJ、STL、PLY 和 USDZ。宿主页核验运行实例、账号、文件类型、大小和文件头尾标识，用户确认后才下载。文件内容由页面脚本生成，请核实来源。独立文件使用浏览器原生下载。

### 对话演示文稿与历史网页

普通对话明确要求制作 PPT 时，系统提示模型按 `pivot-ppt` 代码块输出标题及逐页文字。交互网页使用 HTML，提示模型在运行后先展示首张幻灯片。知识库回答保留来源核验，已启用的任务交付沿用原有执行和审批流程。文稿卡片仅在数据完整时解析，不自动执行模型脚本。

文稿在对话中以带文件名与页数摘要的紧凑文件卡片展示，点击后在右侧非模态分屏抽屉（`chat.previewDrawer`）按需打开并先显示本地草稿；消息保存后，打开抽屉时用当前用户、会话、回复和原始文稿内容请求工作台排版预览。预览不写入文稿库，返回的 SVG 仅作为隔离图片显示。用户选择保存、编辑或导出时，工作台复核原回复后创建源稿，并在关闭重开时保留页码、模板与文稿库状态；通过输入框发起单页改写时若抽屉未打开会自动唤起右侧抽屉。重复操作复用同一文稿。单页修改和导出都携带文稿版本和内容摘要，冲突时保留输入并提示刷新。受控知识资料不能经聊天卡片直接转存。演示文稿草稿支持 1 至 40 页，版式支持封面、章节、正文和双栏。

历史沙箱生成 PPTX 后，宿主在原有文件校验通过后按演示文稿关系表读取页序，用画布显示常见文字、基本形状、表格和内嵌 PNG、JPEG。轻量预览最多 100 页，不加载外部关系、不执行文件内脚本或宏。预览失败保留返回网页和确认下载入口。「原稿编辑」需用户确认上传，复用 PPT 制作的原稿导入、任务和访问检查。原生动画、复杂对象和母版不保证还原。

| 工作台接口 | 输入和结果 |
| --- | --- |
| `POST /api/apps/presentations/chat/document` | `sessionId`、`messageId` 和 `source` 必须对应当前账号已保存的助手回复。`create=false` 返回未保存的排版预览或已有文稿；`create=true` 复用或创建文稿。客户端带回预览的 `templateVersion`，模板更新后重新预览 |
| `GET /api/apps/presentations/:id/chat-preview/:page` | 已保存的对话文稿按从 0 开始的页码以及 `version`、`digest` 读取 PNG。服务复核所有权、版本和资源访问权限。旧版本需刷新，不切换到其他页面 |
| 单页修改和导出 | 调用现有 `/ai/rewrite` 生成单页建议，确认后经 `/:id/content` 保存。导出沿用 `/:id/export` 与受控下载。保存和导出提交 `baseVersion` 与 `baseDigest`。返回聊天时重新核对已保存的文稿，未提交的编辑保留在当前卡片 |

### 对话中的 Word、PDF 和 Excel

明确要求制作单一格式的普通回复使用独立代码块。只有完整、通过字段校验的 JSON 才渲染为可点击的紧凑文件卡片，并在点击后于右侧非模态分屏抽屉（`chat.previewDrawer`）中按需预览与导出；校验失败或不完整数据保留源码与错误提示。Word 使用 `pivot-word`（兼容 `pivot-docx`），PDF 使用 `pivot-pdf`，Excel 使用 `pivot-excel`（兼容 `pivot-xlsx`）。普通代码块、知识库引用和已进入任务的交付保持原有流程。

```pivot-word
{"title":"评审纪要","blocks":[{"type":"heading","level":1,"text":"下一步"},{"type":"paragraph","text":"核对本期验收清单。"},{"type":"list","items":["汇总问题","安排复核"]},{"type":"table","header":["事项","状态"],"rows":[["复核","待安排"]]}]}
```

```pivot-excel
{"title":"项目台账","sheets":[{"name":"明细","rows":[["编号","数量"],["001",12]]},{"name":"汇总","rows":[["合计"],[12]]}]}
```

文稿最多 16 万字符。Word 支持 1 至 4 级标题、段落、列表、表格和 `page_break`，共 1 至 500 块。工作簿支持 1 至 15 张不同名称的工作表，首行为文字表头。表格最多 50 列、1000 行数据，文稿共计最多 2 万格。值限文本、数值、布尔值和空值，公式样式的字符串按文本写入。命名工作表保留表名与标量类型，旧文档渲染沿用原命名和文本规则。

预览由浏览器按文本节点构建。确认导出后调用 `POST /api/agents/chat-office-renditions`，提交 `sessionId`、`messageId`、`language` 和 `source`。服务端核对当前账号、会话、原回复版本、完整代码块及来源权限，拒绝将受控知识资料转存为独立产物。通过 Document IR、受控产物和下载令牌或本机授权目录交付，重复导出复用未删除的同版文件。

任务结果中的 DOCX 和 XLSX 优先使用已配置的 ONLYOFFICE 只读预览。未配置时，DOCX 使用受控版本的隔离排版预览，XLSX 按原文件校验后本地读取。沙箱导出的两类文件均先做宿主校验，预览不上传。轻量预览只提取正文或单元格值，不加载外链、不执行公式、宏或脚本。工作簿最多显示前 15 张可见表各 200 行、50 列，超出范围提示下载原件。图片、图表、日期格式、复杂表格及分页以原文件为准。

### 办公文件

经典脚本支持以下入口。将文件交给 `PivotExport.save` 时使用匹配的扩展名。用户通过文件选择器指定输入文件，页面不访问本机目录，也不会自动读取聊天附件。

| 包名 | 入口 |
| --- | --- |
| `exceljs` | `new ExcelJS.Workbook()`，支持样式、多个工作表以及 `workbook.xlsx.load` 和 `writeBuffer()`。 |
| `xlsx` 或 `@e965/xlsx` | 使用项目已有 SheetJS 0.20.3 的 `XLSX.read`、`XLSX.utils` 和 `XLSX.writeFile`。历史链接同样映射到此版本。 |
| `read-excel-file` | `await readXlsxFile(file)` 读取单表，`await readExcelFile(file)` 读取整个文件。模块默认导出读取全文件，单表采用 `import { readSheet } from 'read-excel-file/browser'`。 |
| `write-excel-file` | `await writeXlsxFile(rows).toBlob()`，模块入口为 `write-excel-file/browser`。 |
| `docx` | `await docx.Packer.toBlob(documentObject)` 生成 Word 文档。 |
| `pptxgenjs` | `new PptxGenJS()` 添加幻灯片，`await ppt.write({outputType:'blob'})` 生成演示文稿。 |
| `file-saver` | 可调用 `saveAs(blob, '文件名.xlsx')`，预览下载仍受宿主检查和用户确认约束。 |

```html
<script src="exceljs"></script>
<button id="export">导出工作簿</button>
<script>
document.getElementById('export').onclick = async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('明细');
    sheet.addRow(['名称', '数量']);
    sheet.addRow(['样品', 42]);
    sheet.getRow(1).font = { bold: true };
    PivotExport.save(await book.xlsx.writeBuffer(), '明细.xlsx');
};
</script>
```

宿主页校验 Office 包目录、文件类型声明及主文档根节点。加密、多卷、包含宏部件或嵌入对象的文件不支持通过预览下载。检查仅用于识别输出格式，不提供内容安全保证。表格导出不替代项目现有的业务查询、受控交付与审计流程。

## 维护与验证

- [共享清单](../../client/common/sandbox-library-catalog.js) 为运行时、模型提示和构建提供库名与入口。新增库还需更新构建源、锁文件、许可和回归样例。
- 运行 `npm run build:sandbox-vendor` 后核对生成物，再运行 `npm run check:sandbox-vendor`、`npm run check:licenses` 和 `node --test --test-concurrency=1 tests/sandbox-offline-runtime.test.js tests/code-preview-browser.test.js`。
- 资源由服务启动时读取的摘要清单控制。部署须同步更新服务和客户端静态资源并重启服务。替换已有资源时注意不可变缓存，更新资源路径或版本。
- 保留隔离页的 `connect-src 'none'` 及无同源权限策略。交互页不能直接读取站内接口、下载任意类型文件或加载远程素材。
