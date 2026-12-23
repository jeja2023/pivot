/* 原始网格只在隔离页读取。当前应用实例仅交换参数、操作状态和用户选择的导出结果。 */
(function (scope) {
    'use strict';
    function mount(content, signal, active, close, options) {
        const token = Array.from(scope.crypto.getRandomValues(new Uint32Array(4))).join('-');
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.title = '三维建模预览与编辑';
        const current = () => active() && content.contains(frame) && frame.isConnected;
        const theme = ['dark-mode', 'light-mode'].find(item => document.body.classList.contains(item)) || '';
        const modelPolicy = scope.Pivot.moduleApi('chat.modelPolicy');
        const dimensions = modelPolicy.geometry.dimensions.items;
        const cutters = modelPolicy.modelProperties(true).cutters.items.properties;
        const modelFlags = modelPolicy.features(scope.Pivot.moduleApi('chat.sandboxEdition')?.model);
        const html = scope.Pivot.moduleApi('chat.sandboxOffline').buildOfflineSandboxDocument(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="pivot-model" content='${JSON.stringify(modelFlags)}'>
<link rel="stylesheet" href="/common/sandbox-assets/model/theme.css">
<link rel="stylesheet" href="/common/sandbox-assets/model/viewer.css">
</head><body class="${theme}${options.preview ? ' preview-only' : ''}" data-source="${options.runId ? 'chat' : 'local'}" data-loading="${options.runId || options.openProjectId ? 'true' : 'false'}">
<header>
    <div class="header-group project-bar">
        <button type="button" class="btn-secondary" id="back-projects" title="返回项目列表">
            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
            <span>项目列表</span>
        </button>
        <span class="header-sep" aria-hidden="true"></span>
        <strong id="project-title" class="project-title">未命名项目</strong>
    </div>
    <div class="header-group status-bar">
        <button type="button" class="btn-secondary" id="toggle-ai" aria-pressed="false" aria-controls="assistant" title="打开或收起 AI 建模助手">
            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/></svg>
            <span>AI 助手</span>
        </button>
        <span class="header-sep" aria-hidden="true"></span>
        <button type="button" class="btn-secondary" id="to-chat">
            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg>
            <span>带到对话</span>
        </button>
        <button type="button" class="btn-secondary" id="toggle-inspector" aria-pressed="false" aria-controls="inspector-drawer" title="打开或收起对象属性抽屉">
            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4"/></svg>
            <span>对象属性</span>
        </button>
        <button type="button" class="btn-secondary" id="save-project" disabled>
            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>
            <span>保存</span>
        </button>
        <span class="header-sep" aria-hidden="true"></span>
        <input type="file" id="file" accept=".glb,.gltf,.obj,.stl,.ply" multiple hidden>
        <button type="button" class="btn-secondary" id="open" disabled title="导入本地 GLB、glTF、OBJ、STL 或 PLY 模型（支持多选和叠加导入）">
            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/></svg>
            <span>导入模型</span>
        </button>
        <div class="export-dropdown">
            <button type="button" class="btn-secondary" id="save" aria-haspopup="menu" aria-expanded="false" aria-controls="export-menu" disabled>
                <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>
                <span>导出模型</span>
            </button>
            <div id="export-menu" class="export-menu" role="menu" hidden>
                <button type="button" class="btn-secondary export-menu-item" role="menuitem" data-export-format="glb">GLB 模型</button>
                <button type="button" class="btn-secondary export-menu-item" role="menuitem" data-export-format="gltf">glTF 模型</button>
                <button type="button" class="btn-secondary export-menu-item" role="menuitem" data-export-format="obj">OBJ 网格</button>
                <button type="button" class="btn-secondary export-menu-item" role="menuitem" data-export-format="stl">STL 网格</button>
                <button type="button" class="btn-secondary export-menu-item" role="menuitem" data-export-format="ply">PLY 网格</button>
                <button type="button" class="btn-secondary export-menu-item" role="menuitem" data-export-format="usdz">USDZ 模型</button>
            </div>
        </div>
        <span class="header-sep" aria-hidden="true"></span>
        <button type="button" class="btn-secondary" id="connection" title="刷新 Blender 连接状态">检查 Blender 连接</button>
    </div>
</header>
<main>
    <section class="viewport-stage" aria-label="三维视图">
        <div class="viewport-frame">
            <div class="view-actions" role="toolbar" aria-label="视图工具">
                <select id="quality" class="form-input" aria-label="预览画质" hidden>
                    <option value="light">轻量</option><option value="standard">标准</option><option value="professional">专业</option>
                </select>
                <button type="button" class="btn-secondary" id="proxy" aria-pressed="false" hidden>代理</button>
                <button type="button" class="btn-secondary" id="select-box" aria-pressed="false" hidden title="拖动框选要移除的导入模型">框选</button>
                <button type="button" class="btn-secondary" id="fit" title="复位视角">
                    <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
                    <span>复位视角</span>
                </button>
                <button type="button" class="btn-secondary" id="wire" aria-pressed="false" title="切换线框显示">
                    <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 22V12"/></svg>
                    <span>线框</span>
                </button>
                <button type="button" class="btn-secondary" id="grid" aria-pressed="true" title="切换参考网格">
                    <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/></svg>
                    <span>网格</span>
                </button>
                <span class="toolbar-sep" aria-hidden="true"></span>
                <button type="button" class="btn-secondary" id="undo" title="撤销" disabled>
                    <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>
                    <span>撤销</span>
                </button>
                <button type="button" class="btn-secondary" id="redo" title="重做" disabled>
                    <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13"/></svg>
                    <span>重做</span>
                </button>
            </div>
            <div id="viewport"><canvas tabindex="0" aria-label="三维视图，点击选择对象，方向键旋转，加减键缩放"></canvas><svg id="selection" hidden aria-hidden="true"><rect/></svg></div>
            <div class="view-details">
                <strong id="model-name">正在加载模型…</strong>
                <span id="stats"></span>
            </div>
            <div id="assistant" class="assistant-popover" role="dialog" aria-label="AI 建模助手" hidden>
                <div class="assistant-head">
                    <strong class="assistant-title">
                        <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/></svg>
                        <span>AI 建模助手</span>
                    </strong>
                    <div class="assistant-meta">
                        <div class="app-model-combo" id="model-combo">
                            <select id="model-select" class="form-input app-model-combo-select" aria-label="选择大模型" title="选择用于建模助手的大模型" disabled><option value="">正在加载模型…</option></select>
                            <div class="thinking-chip-wrap" id="thinking-control" hidden>
                                <button type="button" class="btn-secondary app-thinking-chip" id="thinking-chip" aria-haspopup="dialog" aria-expanded="false" aria-label="思考程度：高" title="点击调节思考程度">
                                    <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 22h4M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14"/></svg>
                                    <span id="thinking-chip-text">高</span>
                                </button>
                                <div id="thinking-popover" class="thinking-popover" role="dialog" aria-label="调节思考程度" hidden>
                                    <div class="thinking-popover-head">
                                        <div class="thinking-popover-titles">
                                            <strong id="thinking-popover-title">思考 · 高</strong>
                                            <span id="thinking-popover-model" class="thinking-popover-model"></span>
                                        </div>
                                        <button type="button" class="btn-secondary thinking-reset-icon" id="thinking-reset" title="恢复模型默认档位" aria-label="恢复模型默认档位">
                                            <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
                                        </button>
                                    </div>
                                    <div id="thinking-slider" class="thinking-slider" role="radiogroup" aria-label="思考程度滑块">
                                        <div class="thinking-track" aria-hidden="true"><div class="thinking-fill"></div></div>
                                        <div class="thinking-stops">
                                            <button type="button" class="btn-secondary thinking-stop" role="radio" data-thinking-effort="off" data-effort-index="0" aria-label="无思考"><span class="thinking-dot" aria-hidden="true"></span></button>
                                            <button type="button" class="btn-secondary thinking-stop" role="radio" data-thinking-effort="low" data-effort-index="1" aria-label="低档思考"><span class="thinking-dot" aria-hidden="true"></span></button>
                                            <button type="button" class="btn-secondary thinking-stop" role="radio" data-thinking-effort="high" data-effort-index="2" aria-label="高档思考"><span class="thinking-dot" aria-hidden="true"></span></button>
                                            <button type="button" class="btn-secondary thinking-stop" role="radio" data-thinking-effort="xhigh" data-effort-index="3" aria-label="极高档思考"><span class="thinking-dot" aria-hidden="true"></span></button>
                                        </div>
                                        <span class="thinking-thumb" aria-hidden="true"></span>
                                    </div>
                                    <div class="thinking-scale" aria-hidden="true">
                                        <span data-effort-scale="off">无</span>
                                        <span data-effort-scale="low">低</span>
                                        <span data-effort-scale="high">高</span>
                                        <span data-effort-scale="xhigh">极高</span>
                                    </div>
                                </div>
                            </div>
                        </div>
                        <button type="button" class="btn-secondary btn-xs" id="close-ai" title="收起 AI 助手">收起</button>
                    </div>
                </div>
                <div id="conversation" role="log" aria-live="polite"></div>
                <div id="pending-patch" hidden>
                    <span id="patch-summary" class="field-hint" role="status"></span>
                    <button type="button" class="btn-primary" id="apply-patch">应用并保存</button>
                    <button type="button" class="btn-secondary" id="discard-patch">放弃建议</button>
                </div>
                <div id="ask">
                    <textarea id="instruction" class="form-input" rows="2" maxlength="2000" aria-label="建模要求" placeholder="描述新模型，或修改选中对象"></textarea>
                    <button class="btn-primary" id="submit-ai" type="button">
                        <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
                        <span>发送</span>
                    </button>
                    <button class="btn-danger-outline" id="stop-ai" type="button" hidden>停止</button>
                </div>
                <p class="assistant-hint" id="assistant-hint">先保存手动改动。发送时附上所选节点和场景摘要，确认应用后保存新版本。Enter 发送，Shift+Enter 换行。</p>
            </div>
        </div>
    </section>
    <aside id="inspector-drawer" class="inspector" inert aria-label="对象属性" data-open="false">
        <div class="inspector-head">
            <strong>对象属性</strong>
            <button type="button" class="btn-secondary btn-xs" id="close-inspector" title="收起对象属性">收起</button>
        </div>
        <div class="settings">
            <details id="tour-panel" class="panel-section blender-details">
                <summary>漫游视频 · MP4</summary>
                <fieldset id="tour-settings" class="blender-inner">
                    <p id="tour-path" class="field-hint" role="status"></p>
                    <div class="pair">
                        <button type="button" id="tour-record" class="btn-secondary">记录当前机位</button>
                        <button type="button" id="tour-remove" class="btn-secondary">移除末尾机位</button>
                    </div>
                    <div class="pair">
                        <button type="button" id="tour-orbit" class="btn-secondary">改为自动环绕</button>
                        <button type="button" id="tour-reset" class="btn-secondary">还原项目路线</button>
                    </div>
                    <div class="pair">
                        <label>分辨率<select class="form-input" id="tour-height">
                            <option value="720">720p</option><option value="1080" selected>1080p</option>
                            <option value="2160">4K 超高清</option><option value="4320">8K 超高清</option>
                        </select></label>
                        <label>帧率<select class="form-input" id="tour-fps"><option>24</option><option>30</option></select></label>
                    </div>
                    <div class="pair">
                        <label>时长（秒）<input id="tour-seconds" class="form-input" type="number" min="1" max="60" value="12"></label>
                        <label>天空<select class="form-input" id="tour-sky"><option value="day">晴日</option>
                            <option value="dawn">清晨</option><option value="dusk">日落</option></select></label>
                    </div>
                    <p class="field-hint" id="tour-info"></p>
                    <div class="pair">
                        <button type="button" id="tour-preview" class="btn-secondary">预览漫游</button>
                        <button type="button" id="tour-export" class="btn-primary">导出 MP4</button>
                    </div>
                    <button type="button" id="tour-keep" class="btn-secondary">将路线应用到项目</button>
                    <label>画质参考（1 至 3 张）<input type="file" id="film-references" class="form-input" accept="image/jpeg,image/png" multiple></label>
                    <button type="button" class="btn-secondary" id="film-compare">AI 对照参考图检查试拍</button>
                    <p class="field-hint" id="film-feedback" role="status" hidden></p>
                    <p class="field-hint">先旋转、平移或缩放画布，再记录下一个机位。应用路线后点「保存」保留。视频由本浏览器逐帧生成，请勿关闭页面。</p>
                </fieldset>
            </details>
            <details id="asset-panel" class="panel-section blender-details" hidden>
                <summary>资产库与地形</summary>
                <fieldset class="blender-inner" id="asset-controls">
                    <select class="form-input" id="asset-select" aria-label="选择资产版本"></select>
                    <p class="field-hint" id="asset-source" role="status"></p>
                    <div class="pair">
                        <button type="button" class="btn-secondary" id="assets-prev">上一页</button>
                        <button type="button" class="btn-secondary" id="assets-next">下一页</button>
                    </div>
                    <div class="pair">
                        <button type="button" class="btn-secondary" id="assets-refresh">刷新目录</button>
                        <button type="button" class="btn-primary" id="asset-add" disabled>加入场景</button>
                    </div>
                    <p class="field-hint">仅预览代理，可提交服务器渲染。导出普通网格前请隐藏资产和地形。</p>
                </fieldset>
            </details>
            <details id="queue-panel" class="panel-section blender-details" hidden>
                <summary>渲染队列 · 服务器 GPU</summary>
                <div class="blender-inner">
                    <p class="field-hint" id="queue-health" role="status"></p>
                    <fieldset id="queue-settings" class="blender-inner">
                        <div class="pair">
                            <label>分辨率<select class="form-input" id="queue-resolution"></select></label>
                            <label>采样<select class="form-input" id="queue-samples"></select></label>
                        </div>
                        <div class="pair">
                            <label>格式<select class="form-input" id="queue-format"><option value="png">PNG 图片</option><option value="exr">16 位 EXR</option></select></label>
                            <label class="still-blend"><input type="checkbox" id="queue-high">使用高模</label>
                        </div>
                        <p class="field-hint">使用已保存版本和当前机位，Cycles 输出 16∶9 静帧。结果保留 24 小时。</p>
                        <button type="button" class="btn-primary" id="queue-submit" disabled>提交服务器渲染</button>
                        <div id="queue-film" hidden>
                            <label>漫游每帧采样<select id="queue-film-samples" class="form-input">
                                <option>16</option><option selected>32</option><option>64</option><option>128</option>
                            </select></label>
                            <p class="field-hint" id="queue-film-info"></p>
                            <button type="button" class="btn-secondary" id="queue-film-submit" disabled>提交漫游视频</button>
                        </div>
                    </fieldset>
                    <label>项目任务<select class="form-input" id="job-select"></select></label>
                    <p class="field-hint" id="job-detail" role="status"></p>
                    <div class="pair">
                        <button type="button" class="btn-secondary" id="jobs-prev">上一页</button>
                        <button type="button" class="btn-secondary" id="jobs-next">下一页</button>
                    </div>
                    <div class="pair">
                        <button type="button" class="btn-secondary" id="jobs-refresh">刷新进度</button>
                        <button type="button" class="btn-secondary" id="job-action" hidden></button>
                    </div>
                </div>
            </details>
            <section id="empty-properties" class="panel-section empty-inspector" hidden>
                <p class="empty-inspector-title">当前为空白画布</p>
                <p class="field-hint">可先添加一个基础几何体，或直接通过 AI 助手生成、导入本地模型开始编辑。</p>
                <div class="empty-inspector-actions">
                    <button type="button" class="btn-secondary" id="empty-add-cube">添加长方体</button>
                    <button type="button" class="btn-secondary" id="empty-add-cylinder">添加圆柱体</button>
                    <button type="button" class="btn-secondary" id="empty-add-sphere">添加球体</button>
                </div>
            </section>
            <fieldset id="properties" class="panel-section">
                <legend>几何与尺寸</legend>
                <div class="pair action-pair">
                    <button type="button" class="btn-secondary" id="add-part">添加对象</button>
                    <button type="button" class="btn-danger-outline" id="remove-part">移除当前对象</button>
                </div>
                <label class="inline-field" id="part-select-row" hidden>
                    <span>当前对象</span>
                    <select class="form-input" id="part-select" aria-label="切换当前编辑对象"></select>
                </label>
                <div class="field-group node-fields-group" id="node-fields">
                    <div class="pair">
                        <label>节点名称<input class="form-input" id="node-name" maxlength="60" placeholder="使用默认名称"></label>
                        <label>所属分组<select class="form-input" id="node-parent"></select></label>
                    </div>
                    <div class="node-action-row">
                        <label class="inline-check"><input type="checkbox" id="node-visible"><span>显示节点</span></label>
                        <button type="button" id="group-node" class="btn-secondary">建立分组</button>
                    </div>
                    <div class="pair">
                        <label id="array-field">构件阵列<select class="form-input" id="array-kind">
                            <option value="none">单个构件</option><option value="linear">线性阵列</option>
                            <option value="grid">网格阵列</option><option value="floors">标准层阵列</option>
                        </select></label>
                        <label title="仅修改单位标记，不缩放几何尺寸">场景单位<select class="form-input" id="scene-unit">
                            <option value="unit">场景单位</option><option value="mm">毫米</option>
                            <option value="cm">厘米</option><option value="m">米</option>
                        </select></label>
                    </div>
                    <div id="array-fields"></div>
                    <div id="resource-transform" hidden>
                        <div id="actor-fields" hidden>
                            <label>人物表情<select id="actor-emotion" class="form-input">
                                <option value="neutral">平静</option><option value="happy">微笑</option>
                                <option value="thinking">沉思</option><option value="angry">愤怒</option><option value="sad">悲伤</option>
                            </select></label>
                            <label class="inline-check"><input id="actor-speaking" type="checkbox">无声说话示意</label>
                        </div>
                        <p class="field-hint" id="resource-label"></p>
                        <label>整体缩放<input class="form-input" id="resource-scale" type="number" min="0.001" max="1000" step="any" value="1"></label>
                    </div>
                    <div class="scene-env-row">
                        <label>场景灯光<select class="form-input" id="node-light"><option value="studio">摄影棚</option>
                            <option value="soft">柔光</option><option value="contrast">高反差</option></select></label>
                        <button type="button" id="capture-camera" class="btn-secondary">记住机位</button>
                        <button type="button" id="clear-camera" class="btn-secondary">自动取景</button>
                    </div>
                </div>
                <label class="inline-field">
                    <span>形状</span>
                    <select class="form-input" id="shape"><option value="box">长方体</option><option value="round">圆柱体</option><option value="sphere">球体</option>
                        <option value="rectangle">矩形拉伸体</option><option value="polygon">多边形拉伸体</option></select>
                </label>
                <label id="polygon-field" hidden>轮廓顶点（每行 X 和 Y，用空格分隔，范围 −0.5 至 0.5）
                    <textarea class="form-input" id="polygon-points" rows="4" maxlength="2400" spellcheck="false"></textarea>
                </label>
                <div class="field-group">
                    <span class="group-label">尺寸（宽 / 深 / 高）</span>
                    <div class="triple">
                        <label class="axis-field"><span id="width-label" class="axis-label" data-axis="x">宽 X</span><input class="form-input" id="width" type="number" min="${dimensions.minimum}" max="${dimensions.maximum}" value="80" step="any"></label>
                        <label id="depth-field" class="axis-field"><span class="axis-label" data-axis="y">深 Y</span><input class="form-input" id="depth" type="number" min="${dimensions.minimum}" max="${dimensions.maximum}" value="48" step="any"></label>
                        <label class="axis-field"><span class="axis-label" data-axis="z">高 Z</span><input class="form-input" id="height" type="number" min="${dimensions.minimum}" max="${dimensions.maximum}" value="16" step="any"></label>
                    </div>
                </div>
                <div class="field-group" id="location-group">
                    <span class="group-label">位置坐标</span>
                    <div class="triple" id="location"></div>
                </div>
                <div class="field-group" id="rotation-group">
                    <span class="group-label">旋转角度（度）</span>
                    <div class="triple" id="rotation"></div>
                </div>
                <div class="field-group material-group">
                    <span class="group-label">外观材质</span>
                    <div class="material-grid">
                        <label>
                            <span>颜色</span>
                            <span class="color-picker-wrap">
                                <input id="color" type="color" class="form-input" aria-label="对象颜色">
                                <span id="color-hex" class="color-hex"></span>
                            </span>
                        </label>
                        <label>金属度<input id="metallic" type="number" min="0" max="1" step="any" class="form-input"></label>
                        <label>粗糙度<input id="roughness" type="number" min="0" max="1" step="any" class="form-input"></label>
                    </div>
                </div>
                <div class="field-group boolean-group">
                    <span class="group-label">布尔工具</span>
                    <label id="cutter-kind-field" class="inline-field">工具形状<select class="form-input" id="cutter-kind">
                        <option value="cylinder">圆柱</option><option value="rectangle">矩形</option>
                    </select></label>
                    <div class="boolean-action-row">
                        <label class="inline-field boolean-op-field">
                            <span>加工方式</span>
                            <select class="form-input" id="operation">
                                <option value="subtract">贯穿孔（差集）</option><option value="add">凸台（并集）</option>
                                <option value="intersect">保留相交体（交集）</option><option value="none">无</option>
                            </select>
                        </label>
                        <button type="button" class="btn-secondary" id="add-cutter">添加圆柱工具</button>
                    </div>
                    <div id="diameter-field" class="triple">
                        <label id="tool-depth-field" hidden>工具深度<input class="form-input" id="tool-depth" type="number" min="${cutters.diameter.minimum}" max="${cutters.diameter.maximum}" step="any"></label>
                        <label><span id="tool-width-label">工具直径</span><input class="form-input" id="diameter" type="number" min="${cutters.diameter.minimum}" max="${cutters.diameter.maximum}" value="24" step="any"></label>
                        <label>偏移 X<input class="form-input" id="offset-x" min="${cutters.x.minimum}" max="${cutters.x.maximum}" type="number" step="any" value="0"></label>
                        <label>偏移 Y<input class="form-input" id="offset-y" min="${cutters.y.minimum}" max="${cutters.y.maximum}" type="number" step="any" value="0"></label>
                    </div>
                    <div id="extra-cutters"></div>
                </div>
                <div class="properties-actions">
                    <p class="field-hint properties-hint">右侧使用 Blender 坐标，视图包围盒按宽、高、深显示。</p>
                    <button type="button" class="btn-primary" id="generate">按参数生成</button>
                </div>
            </fieldset>
            <fieldset id="imported-properties" class="panel-section" hidden>
                <legend>导入模型编辑</legend>
                <div class="field-group" id="import-select-row" hidden>
                    <span class="group-label">已导入模型</span>
                    <div class="blender-row">
                        <select class="form-input" id="import-select" aria-label="切换已导入模型"></select>
                        <button type="button" class="btn-secondary btn-danger-outline" id="remove-import" title="移除当前选中的导入模型">移除</button>
                    </div>
                </div>
                <div class="field-group">
                    <span class="group-label">整体缩放倍数</span>
                    <input class="form-input" id="import-scale" type="number" min="0.01" max="100" value="1" step="any">
                </div>
                <div class="field-group">
                    <span class="group-label">位置偏移（X / Y / Z）</span>
                    <div class="triple">
                        <label class="axis-field"><span class="axis-label" data-axis="x">X</span><input class="form-input" id="import-pos-x" type="number" min="-10000" max="10000" value="0" step="any"></label>
                        <label class="axis-field"><span class="axis-label" data-axis="y">Y</span><input class="form-input" id="import-pos-y" type="number" min="-10000" max="10000" value="0" step="any"></label>
                        <label class="axis-field"><span class="axis-label" data-axis="z">Z</span><input class="form-input" id="import-pos-z" type="number" min="-10000" max="10000" value="0" step="any"></label>
                    </div>
                </div>
                <div class="field-group">
                    <span class="group-label">旋转角度（度）</span>
                    <div class="triple">
                        <label class="axis-field"><span class="axis-label" data-axis="x">X</span><input class="form-input" id="import-rot-x" type="number" min="-360" max="360" value="0" step="any"></label>
                        <label class="axis-field"><span class="axis-label" data-axis="y">Y</span><input class="form-input" id="import-rot-y" type="number" min="-360" max="360" value="0" step="any"></label>
                        <label class="axis-field"><span class="axis-label" data-axis="z">Z</span><input class="form-input" id="import-rot-z" type="number" min="-360" max="360" value="0" step="any"></label>
                    </div>
                </div>
                <div class="field-group">
                    <span class="group-label">外观材质</span>
                    <label class="inline-field">
                        <span>覆盖原材质</span>
                        <input id="import-override-material" type="checkbox">
                    </label>
                    <div class="material-grid">
                        <label>
                            <span>颜色</span>
                            <input id="import-color" type="color" class="form-input" value="#8fb6a9" aria-label="导入模型颜色">
                        </label>
                        <label>金属度<input id="import-metallic" type="number" min="0" max="1" step="0.05" value="0.1" class="form-input"></label>
                        <label>粗糙度<input id="import-roughness" type="number" min="0" max="1" step="0.05" value="0.45" class="form-input"></label>
                    </div>
                </div>
                <div class="pair action-pair">
                    <button type="button" class="btn-secondary" id="reset-import">重置</button>
                    <button type="button" class="btn-primary" id="apply-import">应用调整</button>
                </div>
                <p class="field-hint">支持在文件选择器中多选或多次点击顶栏「导入模型」叠加，新模型会自动并排错开；调整后可通过「导出模型」合并导出。</p>
            </fieldset>
            <fieldset id="transform-section" class="panel-section">
                <legend>整体变换</legend>
                <div class="transform-row">
                    <label>缩放倍数<input class="form-input" id="scale" type="number" min="0.01" max="100" value="1" step="any"></label>
                    <label>竖轴旋转（度）<input class="form-input" id="angle" type="number" min="-360" max="360" value="0" step="any"></label>
                    <button type="button" class="btn-secondary" id="transform">应用调整</button>
                </div>
            </fieldset>
            <details id="project-history" class="panel-section blender-details" hidden>
                <summary>项目历史版本</summary>
                <div class="blender-row">
                    <select class="form-input" id="project-revision" aria-label="选择历史版本"></select>
                    <button type="button" class="btn-secondary" id="restore-revision">恢复到画布</button>
                </div>
                <p class="field-hint">恢复后可撤销，点击「保存」才会生成新版本。</p>
            </details>
            <details id="blender-section" class="panel-section blender-details">
                <summary>Blender · 本机执行</summary>
                <fieldset id="blender" class="blender-inner">
                    <div class="pair">
                        <label id="preview-view">视角<select id="view" class="form-input"><option value="perspective">透视</option><option value="front">正面</option><option value="side">侧面</option><option value="top">俯视</option></select></label>
                        <label id="still-size" hidden>分辨率<select id="still-resolution" class="form-input"></select></label>
                        <label>灯光<select id="lighting" class="form-input"><option value="studio">摄影棚</option><option value="soft">柔光</option><option value="contrast">高对比</option></select></label>
                    </div>
                    <div id="still-options" hidden>
                        <div class="pair">
                            <label>渲染引擎<select id="still-engine" class="form-input"></select></label>
                            <label>采样上限<select id="still-samples" class="form-input"></select></label>
                        </div>
                        <label>降噪<select id="still-denoiser" class="form-input"></select></label>
                        <label class="still-blend"><input type="checkbox" id="include-blend">另存同机位 .blend 工程</label>
                        <p class="field-hint">按当前机位输出 16∶9 画面，保留垂直视野，左右范围可能变化。每个文件单独确认。</p>
                    </div>
                    <div class="blender-row">
                        <select id="blender-format" class="form-input" aria-label="Blender 输出"><option value="png">PNG 预览</option><option value="blend">保存 .blend</option><option value="glb">导出 GLB</option><option value="obj">导出 OBJ</option><option value="stl">导出 STL</option></select>
                        <button type="button" class="btn-primary" id="run-blender">提交操作</button>
                    </div>
                    <p class="field-hint">仅提交参数场景，请在本机确认并选择输出目录。</p>
                    <p class="field-hint" id="still-hint" hidden></p>
                </fieldset>
            </details>
            <div id="job" hidden>
                <p id="job-text" role="status"></p>
                <progress id="job-progress" hidden aria-label="本机静帧执行进度"></progress>
                <button type="button" class="btn-primary" id="approve" hidden>核对并批准</button>
                <button type="button" class="btn-secondary" id="reject" hidden>拒绝</button>
                <button type="button" class="btn-secondary" id="cancel" hidden>停止操作</button>
                <button type="button" class="btn-secondary" id="refresh" hidden>重查进度</button>
            </div>
        </div>
    </aside>
</main>
<div id="tour-player" class="modal-overlay" role="dialog" aria-modal="true" aria-label="漫游视频" hidden>
    <div class="workspace-modal">
        <div class="workspace-modal-header"><strong id="tour-progress" role="status"></strong>
            <button id="tour-stop" type="button" class="btn-secondary">停止</button>
        </div>
        <div class="workspace-modal-body"><div id="tour-display"></div>
            <progress id="tour-meter" aria-label="漫游进度" value="0" max="1"></progress>
        </div>
    </div>
</div>
<footer>
    <div id="import-progress" hidden>
        <progress id="progress" max="100" value="0" aria-label="模型导入进度"></progress>
        <button type="button" id="cancel-import" class="btn-secondary">取消导入</button>
    </div>
    <div id="budget-actions" hidden>
        <button type="button" class="btn-secondary" id="simplify">简化显示</button>
        <button type="button" class="btn-secondary" id="choose-proxy">选择离线代理</button>
        <button type="button" class="btn-secondary" id="handoff">转交 Blender</button>
    </div>
    <span id="status" role="status" aria-live="polite">正在准备三维视图…</span>
    <button type="button" class="btn-secondary" id="cancel-build" hidden>取消计算</button>
</footer>
<script type="module">
    const version = /(?:Chrome|Edg)\\/(\\d+)/.exec(navigator.userAgent);
    if (version && Number(version[1]) < 94) {
        document.getElementById('status').textContent = '浏览器版本过低，请升级至 Chrome 或 Edge 94 以上并启用 WebGL 2。';
    } else import('/common/sandbox-assets/model/viewer.mjs').catch(() => {
        document.getElementById('status').textContent = '三维组件加载失败，请关闭后重试，或检查站点资源是否完整。';
    });
</script></body></html>`, { origin: scope.location.origin, exportToken: token }).html;
        let delivered = false;
        const post = message => {
            if (current()) frame.contentWindow.postMessage({ ...message, token }, '*');
        };
        const receive = options.preview ? null : scope.Pivot.moduleApi('apps.modelingBridge').bind({
            signal, active: current, post, owner: scope.Pivot.legacy.currentUser.id,
            options: {
                ...options,
                onBackToProjects: () => showProjects(),
                onClose: () => {
                    if (!current()) return;
                    const target = session.exitTarget;
                    session.exitTarget = null;
                    if (target) {
                        session.requestClose = null;
                        target.click();
                    }
                }
            }
        });
        const timer = scope.setTimeout(() => {
            if (current() && !delivered) content.textContent = '三维预览启动超时，请关闭后重试。';
        }, 20000);
        signal.addEventListener('abort', () => scope.clearTimeout(timer), { once: true });
        scope.addEventListener('message', event => {
            if (!current() || event.source !== frame.contentWindow || event.origin !== 'null' || event.data?.token !== token) return;
            if (event.data.type === 'pivot-model-close') return close();
            if (delivered && event.data.type === 'pivot-studio') {
                if (!options.preview) {
                    if (event.data.action === 'ready') session.requestClose = () => post({ type: 'studio-request-close' });
                    return receive(event.data);
                }
                if (event.data.action === 'ready') post({ type: 'studio-scene', parameters: options.parameters });
                return;
            }
            if (delivered || event.data.type !== 'pivot-sandbox-ready') return;
            delivered = true;
            scope.clearTimeout(timer);
            frame.contentWindow.postMessage({ type: 'pivot-sandbox-load', token, html }, '*');
        }, { signal });
        if (!options.preview) scope.Pivot.moduleApi('chat.sandboxDelivery').bindFrame(frame, token, current);
        frame.src = '/common/sandbox-runner.html#' + token;
        content.replaceChildren(frame);
    }

    const PAGE_SIZE = 15;
    let session = null;
    function suspend() {
        if (!session) return false;
        session.controller.abort();
        session.content.replaceChildren();
        session.content.classList.add('hidden');
        session = null;
        return true;
    }

    function createEl(tag, className, text) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    function formatTime(value) {
        if (!value) return '—';
        try { return new Date(value).toLocaleString('zh-CN'); }
        catch (_) { return '—'; }
    }

    function createBtn(label, className, onClick, disabled = false) {
        const btn = createEl('button', className, label);
        btn.type = 'button';
        btn.disabled = disabled;
        btn.addEventListener('click', onClick);
        return btn;
    }

    function enterStudio(source = {}) {
        if (!session) return;
        session.mode = 'studio';
        session.content.classList.remove('is-projects-list');
        mount(session.content, session.controller.signal, session.active, session.close, source);
    }

    function showProjects() {
        if (!session || !session.active()) return;
        const currentSession = session;
        const { content, active } = currentSession;
        const projectsApi = scope.Pivot.moduleApi('apps.modelingProjects');
        const confirm = scope.Pivot.legacy.showConfirm;
        currentSession.mode = 'projects';
        currentSession.requestClose = null;
        currentSession.exitTarget = null;
        content.classList.add('is-projects-list');

        const state = { rows: [], query: '', page: 1, loading: true, error: '' };
        const page = createEl('div', 'm3d-projects-page');

        const filters = createEl('div', 'm3d-projects-filters');
        const searchGroup = createEl('div', 'm3d-projects-search-group');
        const search = createEl('input', 'form-input m3d-projects-search');
        search.type = 'search';
        search.id = 'm3d-project-search';
        search.placeholder = '搜索项目名称';
        search.setAttribute('aria-label', '搜索三维项目');
        const runSearch = () => {
            state.query = search.value;
            state.page = 1;
            renderTable();
        };
        const searchBtn = createBtn('查询', 'btn-secondary', runSearch);
        searchBtn.id = 'm3d-search-btn';
        const resetBtn = createBtn('重置', 'btn-secondary', () => {
            search.value = '';
            state.query = '';
            state.page = 1;
            renderTable();
            search.focus();
        });
        resetBtn.classList.add('m3d-projects-reset-btn');
        searchGroup.append(search, searchBtn, resetBtn);

        const actions = createEl('div', 'm3d-projects-actions');
        const createNewBtn = createBtn('新建项目', 'btn-primary', () => {
            scope.Pivot.moduleApi('apps.modelingCreate').openCreateModal({ createEl, createBtn, currentSession, load, enterStudio });
        });
        createNewBtn.id = 'm3d-new-project';
        const refreshBtn = createBtn('刷新', 'btn-secondary', () => void load());
        actions.append(createNewBtn, refreshBtn);
        filters.append(searchGroup, actions);

        const tableWrap = createEl('div', 'table-container m3d-projects-table-wrap');
        const table = createEl('table', 'data-table compact-table m3d-projects-table');
        const thead = createEl('thead');
        const headRow = createEl('tr');
        [
            { label: '序号', cls: 'm3d-col-idx text-center' },
            { label: '项目名称', cls: 'm3d-col-name' },
            { label: '对象数', cls: 'm3d-col-num text-center' },
            { label: '版本', cls: 'm3d-col-num text-center' },
            { label: '更新时间', cls: 'm3d-col-time text-center' },
            { label: '操作', cls: 'm3d-col-actions text-center' }
        ].forEach(({ label, cls }) => headRow.append(createEl('th', cls, label)));
        thead.append(headRow);
        const tbody = createEl('tbody');
        table.append(thead, tbody);
        tableWrap.append(table);

        const pagination = createEl('div', 'pagination workspace-pagination');
        page.append(filters, tableWrap, pagination);
        content.replaceChildren(page);

        function renderTable() {
            const keyword = state.query.trim().toLowerCase();
            const filtered = keyword ? state.rows.filter(item => String(item.name || '').toLowerCase().includes(keyword)) : state.rows;
            const total = filtered.length;
            const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
            state.page = Math.min(Math.max(1, state.page), totalPages);
            const start = (state.page - 1) * PAGE_SIZE;
            const slice = filtered.slice(start, start + PAGE_SIZE);
            tbody.replaceChildren();
            if (state.loading) {
                const tr = createEl('tr');
                const td = createEl('td', 'm3d-projects-empty', '正在读取项目列表…');
                td.colSpan = 6;
                tr.append(td);
                tbody.append(tr);
            } else if (state.error) {
                const tr = createEl('tr');
                const td = createEl('td', 'm3d-projects-empty', state.error);
                td.colSpan = 6;
                tr.append(td);
                tbody.append(tr);
            } else if (!slice.length) {
                const tr = createEl('tr');
                const td = createEl('td', 'm3d-projects-empty', keyword
                    ? `未找到匹配「${state.query.trim()}」的项目，请调整搜索关键词。`
                    : '暂未保存任何三维项目，点击右上角「新建项目」开始建模。');
                td.colSpan = 6;
                tr.append(td);
                tbody.append(tr);
            } else {
                slice.forEach((item, idx) => {
                    const tr = createEl('tr');
                    tr.append(createEl('td', 'm3d-col-idx text-center', String(start + idx + 1)));
                    const nameTd = createEl('td', 'm3d-col-name');
                    const nameWrap = createEl('div', 'm3d-project-name-cell');
                    nameWrap.append(createEl('span', 'm3d-project-dot'), createEl('strong', '', item.name || '未命名项目'));
                    nameTd.title = item.name || '未命名项目';
                    nameTd.append(nameWrap);
                    tr.append(nameTd);
                    tr.append(createEl('td', 'm3d-col-num text-center', item.restricted ? '—' : `${item.objectCount ?? 1} 个`));
                    tr.append(createEl('td', 'm3d-col-num text-center', item.restricted ? '—' : `第 ${item.revision || item.versionCount || 1} 版`));
                    tr.append(createEl('td', 'm3d-col-time text-center', formatTime(item.updated)));
                    const opTd = createEl('td', 'm3d-col-actions text-center');
                    const opWrap = createEl('div', 'm3d-row-actions');
                    const openBtn = createBtn('打开', 'btn-primary btn-sm', () => enterStudio({ openProjectId: item.id }));
                    openBtn.dataset.m3dOpen = item.id;
                    if (item.restricted) {
                        openBtn.disabled = true;
                        openBtn.textContent = '资产受限';
                        openBtn.title = '请联系管理员恢复资产授权后刷新列表。';
                    }
                    const delBtn = createBtn('删除', 'btn-secondary btn-sm btn-danger-outline', async () => {
                        if (!active()) return;
                        if (typeof confirm !== 'function' || !await confirm(`删除项目「${item.name}」？`, '项目、历史版本、服务器渲染任务及结果将一并删除，无法恢复。')) return;
                        if (!active()) return;
                        try {
                            await projectsApi.access(active, 'delete', { id: item.id });
                            await load();
                        } catch (error) {
                            scope.Pivot.moduleApi('chat.ui')?.showToast?.(error?.message || '删除项目失败，请重试。', 'error');
                        }
                    });
                    delBtn.dataset.m3dDelete = item.id;
                    opWrap.append(openBtn, delBtn);
                    opTd.append(opWrap);
                    tr.append(opTd);
                    tbody.append(tr);
                });
            }

            const atFirst = state.page <= 1;
            const atLast = state.page >= totalPages;
            const info = createEl('span', 'workspace-pagination-info', `第 ${state.page} / ${totalPages} 页（共 ${total} 条，每页 ${PAGE_SIZE} 条）`);
            pagination.replaceChildren(
                createBtn('首页', 'btn-secondary', () => { state.page = 1; renderTable(); }, atFirst),
                createBtn('上一页', 'btn-secondary', () => { state.page -= 1; renderTable(); }, atFirst),
                info,
                createBtn('下一页', 'btn-secondary', () => { state.page += 1; renderTable(); }, atLast),
                createBtn('末页', 'btn-secondary', () => { state.page = totalPages; renderTable(); }, atLast)
            );
        }

        async function load() {
            state.loading = true;
            state.error = '';
            renderTable();
            try {
                const rows = await projectsApi.access(active, 'list');
                if (!active() || session !== currentSession || currentSession.mode !== 'projects') return;
                state.rows = Array.isArray(rows) ? rows : [];
            } catch (error) {
                if (!active() || session !== currentSession || currentSession.mode !== 'projects') return;
                state.error = error?.message || '读取项目列表失败，请重试。';
            } finally {
                if (active() && session === currentSession && currentSession.mode === 'projects') {
                    state.loading = false;
                    renderTable();
                }
            }
        }

        search.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                runSearch();
            }
        });
        search.addEventListener('input', () => {
            state.query = search.value;
            state.page = 1;
            renderTable();
        });
        void load();
    }

    function show(source = {}) {
        const content = document.getElementById('modeling-3d-view');
        const api = scope.Pivot.moduleApi('workspaces.apps');
        const available = scope.Pivot.moduleApi('apps.availability');
        const owner = scope.Pivot.legacy.currentUser?.id;
        if (!content || !owner || !available.isEnabled('modeling-3d')) throw new Error('三维建模暂不可用，请刷新应用中心。');
        if (!source.runId && session?.content === content && session.owner === owner && !content.classList.contains('hidden')) return;
        suspend();
        const controller = new AbortController();
        const { signal } = controller;
        const active = () => !signal.aborted && document.body.dataset.activeWorkspace === 'apps'
            && owner === scope.Pivot.legacy.currentUser?.id && available.isEnabled('modeling-3d');
        const back = document.getElementById('apps-back-btn');
        const close = () => { if (active()) back?.click(); };
        session = { owner, content, controller, active, close, mode: source.runId ? 'studio' : 'projects', requestClose: null, exitTarget: null };
        const interceptAppClose = event => {
            if (!session?.requestClose || !active()) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            session.exitTarget = event.currentTarget;
            session.requestClose();
        };
        for (const target of [back, document.getElementById('apps-modal-close')]) {
            target?.addEventListener('click', interceptAppClose, { capture: true, signal });
        }
        const options = { signal };
        scope.addEventListener('pagehide', suspend, options);
        document.addEventListener('pivot:app-shown', () => {
            if (owner !== scope.Pivot.legacy.currentUser?.id) suspend();
        }, options);
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !event.defaultPrevented) close();
        }, options);
        for (const sibling of content.parentElement.children) {
            if (sibling !== content && sibling.id.endsWith('-view')) sibling.classList.add('hidden');
        }
        content.classList.remove('hidden');
        back?.classList.remove('hidden');
        api.setAppsTitle('三维建模', '项目永久保存在服务端（按账号隔离）。使用助手或 Blender 时仅提交文字与场景参数。');
        api.setStoredAppsActiveApp('modeling-3d');
        if (source.runId) enterStudio(source);
        else showProjects();
        back?.focus();
    }

    async function preview(container, options) {
        if (!container) return;
        const existing = container.querySelector('.modeling-inline-preview');
        if (existing) { existing.remove(); return; }
        const owner = scope.Pivot.legacy.currentUser?.id;
        const content = document.createElement('div');
        content.className = 'modeling-inline-preview';
        content.textContent = '正在读取建模参数…';
        container.append(content);
        const controller = new AbortController();
        const { signal } = controller;
        const active = () => !signal.aborted && content.isConnected && owner === scope.Pivot.legacy.currentUser?.id;
        const close = () => { controller.abort(); content.remove(); };
        const observer = new scope.MutationObserver(() => { if (!active()) close(); });
        observer.observe(container, { childList: true });
        signal.addEventListener('abort', () => observer.disconnect(), { once: true });
        document.addEventListener('pivot:chat-session-changing', close, { signal });
        document.addEventListener('pivot:app-shown', close, { signal });
        scope.addEventListener('pagehide', close, { signal });
        try {
            await Promise.all(['/common/sandbox-model-scene.js', '/chat/modeling-3d-bridge.js'].map(path => scope.Pivot.loadScriptOnce(path)));
            if (!active()) return close();
            const data = await scope.Pivot.moduleApi('apps.modelingBridge').request('/apps/modeling-3d/scenes/' + encodeURIComponent(options.runId), signal);
            if (!active() || data.sessionId !== options.sessionId) return close();
            mount(content, signal, active, close, { ...options, preview: true, parameters: scope.Pivot.moduleApi('chat.modelScene').validate(data.parameters) });
        } catch (error) {
            const present = active();
            close();
            if (present) throw error;
        }
    }
    scope.Pivot.exposeModule('apps.modeling3d', { show, suspend, preview });
})(window);
