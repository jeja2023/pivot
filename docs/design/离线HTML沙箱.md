# 离线 HTML 沙箱

适用版本为 [v0.8.60](../../CHANGELOG.md#离线交互网页与办公文件导出)。[操作帮助](../../使用帮助.md#27-查看与保存回答里的成果) · [升级与回退](../生产环境离线部署.md#v0860-升级与回退) · [第三方声明](../licenses/THIRD_PARTY_NOTICES.md)

默认清单含 61 个库，另有 42 个 Three.js 扩展入口和 16 个 GSAP 插件。构建清单单独登记 54 个 npm 包、175 个资源文件，约 52.56 MiB。运行时还复用项目的 ECharts、Mermaid、KaTeX、Marked、DOMPurify、Highlight.js，并为 Three.js 随附的 lil-gui 提供独立入口。扩展和插件不重复计入库总数。Highcharts 属于可选组件，未计入默认清单。

聊天中的 HTML 代码块默认静态预览，用户点击「离线沙箱运行」才运行脚本。「下载离线版」将已识别的脚本和模块装入一个 HTML 文件，可用本地浏览器打开。源码下载保留原始内容。独立文件脱离 Pivot 隔离环境，打开前请确认代码可信。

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

预览页可调用 `PivotExport.save(blob, 文件名)`，支持不超过 16 MiB 的 PNG、JPEG、PDF、XLSX、DOCX 和 PPTX。宿主页核验运行实例、账号、文件类型、大小和文件头尾标识，用户确认后才下载。文件内容由页面脚本生成，请核实来源。独立文件使用浏览器原生下载。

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
