/* 宿主在隔离页初始化前装配固定模板，项目名称与助手回复均由沙箱以纯文本填充。 */
(function () {
    'use strict';

    const assistant = `    <aside id="assistant" aria-label="AI 建模助手" hidden>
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
        <div class="assistant-body">
            <div class="assistant-scope">
                <strong id="assistant-target"></strong>
                <span class="field-hint" id="assistant-context"></span>
                <button type="button" class="btn-secondary" id="assistant-choose">选择对象</button>
            </div>
            <div id="quick-prompts" aria-label="快捷要求"></div>
            <div id="conversation" role="log" aria-live="polite"></div>
        </div>
        <div id="pending-patch" hidden>
            <span id="patch-summary" class="field-hint" role="status"></span>
            <div id="patch-diff" tabindex="0" role="region" aria-label="修改前后参数对比"></div>
            <button type="button" class="btn-secondary" id="compare-patch" hidden>对比原模型</button>
            <button type="button" class="btn-secondary" id="preview-route" hidden>预览运镜</button>
            <button type="button" class="btn-secondary" id="refine-patch">继续调整</button>
            <button type="button" class="btn-primary" id="apply-patch">应用并保存</button>
            <button type="button" class="btn-secondary" id="discard-patch">放弃建议</button>
        </div>
        <div id="assistant-feedback" role="status" hidden></div>
        <button class="btn-secondary" id="retry-ai" type="button" hidden>重试上次要求</button>
        <button class="btn-secondary" id="save-and-ask" type="button" hidden>保存并发送</button>
        <div id="ask">
            <textarea id="instruction" class="form-input" rows="2" maxlength="2000" aria-label="建模要求" placeholder="描述新模型，或修改选中对象"></textarea>
            <button class="btn-primary" id="submit-ai" type="button">
                <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
                <span>发送</span>
            </button>
            <button class="btn-danger-outline" id="stop-ai" type="button" hidden>停止</button>
        </div>
        <p class="assistant-hint" id="assistant-hint">发送所选对象、场景摘要和最近对话。Enter 发送，Shift+Enter 换行。</p>
    </aside>`;
    const sceneTree = `    <details id="scene-panel" class="panel-section blender-details" hidden>
        <summary>场景树 <span id="tree-count"></span></summary>
        <fieldset id="tree-controls">
            <input class="form-input" type="search" id="tree-search" placeholder="查找对象或分组" aria-label="查找对象或分组" maxlength="60">
            <p class="field-hint" id="tree-hint">勾选多个对象，或按住 Ctrl、⌘ 或 Shift 点击画布。</p>
            <div id="scene-tree" role="group" aria-label="场景对象"></div>
            <div class="pair">
                <button type="button" id="tree-select-all" class="btn-secondary">全选匹配项</button>
                <button type="button" id="tree-clear" class="btn-secondary">仅保留主对象</button>
            </div>
            <fieldset id="batch-edit" hidden>
                <legend>批量编辑</legend>
                <div class="triple">
                    <button type="button" class="btn-secondary" id="batch-show">显示</button>
                    <button type="button" class="btn-secondary" id="batch-hide">隐藏</button>
                    <button type="button" class="btn-secondary" id="batch-group">编组</button>
                </div>
                <div class="triple" id="batch-offset"></div>
                <button type="button" class="btn-secondary" id="batch-move">按偏移量移动</button>
                <div class="pair">
                    <label>构件颜色<input class="form-input" type="color" id="batch-color"></label>
                    <button type="button" id="batch-paint" class="btn-secondary">应用颜色</button>
                </div>
                <div class="pair">
                    <label>表面纹理<select id="batch-finish" class="form-input"></select></label>
                    <button type="button" id="batch-surface" class="btn-secondary">应用材质</button>
                </div>
                <button type="button" id="batch-remove" class="btn-danger-outline">移除所选对象</button>
                <div id="batch-confirm" hidden>
                    <p id="batch-warning" role="alert"></p>
                    <div class="pair">
                        <button type="button" id="batch-cancel" class="btn-secondary">取消</button>
                        <button type="button" id="batch-delete" class="btn-danger">确认移除</button>
                    </div>
                </div>
            </fieldset>
        </fieldset>
    </details>`;
    const collection = `<details id="set-library" class="panel-section blender-details" hidden>
        <summary>内置素材库</summary>
        <fieldset class="blender-inner" id="set-controls">
            <div class="pair">
                <label>类别<select class="form-input" id="set-category">
                    <option value="cast">表演角色</option><option value="room">室内与家具</option>
                    <option value="buildings">建筑</option><option value="props">配景</option>
                </select></label>
                <label>素材<select class="form-input" id="set-model"></select></label>
            </div>
            <div class="triple" id="set-location"></div>
            <p class="field-hint" id="set-info"></p>
            <button class="btn-secondary" type="button" id="set-add">加入场景</button>
            <p class="field-hint">素材采用米制比例，供场景预览和出片。包含可见内置素材时无法导出网格。</p>
        </fieldset>
    </details>`;
    const lighting = `<details class="blender-details" id="stage-lighting">
        <summary>环境光与阴影</summary>
        <div class="pair">
            <label>环境贴图<select class="form-input" id="look-environment">
                <option value="">自动</option><option value="none">不使用</option><option value="studio_small_09">室内摄影棚</option>
                <option value="modern_buildings_2">城市日景</option><option value="shanghai_bund">外滩夜景</option>
            </select></label>
            <label>投影<select class="form-input" id="look-shadows">
                <option value="">跟随画质</option><option value="soft">柔和</option><option value="sharp">清晰</option><option value="off">关闭</option>
            </select></label>
            <label>环境强度<input class="form-input" id="look-intensity" type="number" min="0" max="3" step="any" placeholder="自动"></label>
            <label>曝光倍数<input class="form-input" id="look-exposure" type="number" min="0.25" max="3" step="any" placeholder="1"></label>
        </div>
        <p class="field-hint">应用后在画布、漫游和服务器出图中使用。网格文件不包含环境光。</p>
    </details>`;
    const performance = `<div class="pair">
        <label>身体动作<select class="form-input" id="actor-motion">
            <option value="auto">跟随发言</option><option value="idle">站立</option><option value="nod">点头</option>
            <option value="present">讲解</option><option value="wave">挥手</option><option value="walk">向前走</option><option value="sit">坐姿</option>
        </select></label>
        <label>视线<select class="form-input" id="actor-gaze">
            <option value="auto">自动对视</option><option value="front">前方</option><option value="left">向左</option><option value="right">向右</option>
        </select></label>
    </div>
    <div class="triple">
        <label>动作强度<input class="form-input" type="number" min="0" max="1" step="any" id="actor-strength" placeholder="自动"></label>
        <label>开始秒<input class="form-input" type="number" min="0" max="60" step="any" id="actor-start" placeholder="0"></label>
        <label>结束秒<input class="form-input" type="number" min="0" max="60" step="any" id="actor-end" placeholder="片尾"></label>
    </div>
    <p class="field-hint">动作在漫游中播放。坐姿为全程姿态，座椅需手动摆放。行走沿人物正前方，不自动避障。</p>
    <details class="blender-details" id="dialogue-panel">
        <summary>对白与口型</summary>
        <label>本机对白 WAV<input class="form-input" type="file" accept=".wav,audio/wav" id="speech-file"></label>
        <button class="btn-secondary" id="speech-analyze" type="button">从对白提取口型</button>
        <p id="speech-status" class="field-hint" role="status"></p>
        <label>起秒、止秒、口型、强度（每行一段）
            <textarea class="form-input" rows="4" maxlength="44000" id="actor-cues" placeholder="0.2 0.5 A 0.8"></textarea>
        </label>
        <p class="field-hint">A 张口，O 圆唇，M 闭唇，F 齿唇。空档保持安静，清空全部标记使用自动口型。原音频仅在本机处理，项目只保存时间和口型。</p>
    </details>`;
    const shots = `<details id="voice-panel" class="blender-details">
        <summary>本机视频原声（可选）</summary>
        <label>选择已获授权的对白 WAV<input class="form-input" id="tour-voice" type="file" accept=".wav,audio/wav"></label>
        <button id="voice-clear" class="btn-secondary" type="button">移除原声</button>
        <p class="field-hint">仅随本机预览和导出使用，从第 0 秒播放。文件不得长于视频。服务器出片保持无声，重新打开需再次选择。</p>
    </details>
    <details id="shot-panel" class="blender-details">
        <summary>镜头编排与景深</summary>
        <label>景深光圈<select id="tour-aperture" class="form-input">
            <option value="">自动</option><option value="0">关闭</option><option value="1.4">f/1.4</option><option value="2.8">f/2.8</option>
            <option value="4">f/4</option><option value="8">f/8</option><option value="16">f/16</option>
        </select></label>
        <label>机位顺序<select id="shot-index" class="form-input"></select></label>
        <fieldset id="shot-fields" class="blender-inner">
            <div class="pair">
                <label>至下一机位<select id="shot-transition" class="form-input">
                    <option value="spline">平滑曲线</option><option value="linear">匀速直线</option>
                    <option value="ease">缓入缓出</option><option value="cut">停留后切换</option>
                </select></label>
                <label>时长权重<input type="number" min="0.1" max="60" step="any" class="form-input" id="shot-span"></label>
                <label>视野角度<input type="number" step="any" class="form-input" id="shot-fov"></label>
                <label>对焦距离<input type="number" min="0.01" max="1000000" step="any" class="form-input" id="shot-focus" placeholder="注视点"></label>
            </div>
            <p class="field-hint" id="shot-time"></p>
            <div class="pair">
                <button type="button" class="btn-secondary" id="shot-visit">查看机位</button>
                <button type="button" class="btn-secondary" id="shot-replace">用当前视角替换</button>
                <button type="button" class="btn-secondary" id="shot-up">前移</button>
                <button type="button" class="btn-secondary" id="shot-down">后移</button>
            </div>
            <button type="button" class="btn-secondary" id="shot-delete">移除此机位</button>
        </fieldset>
    </details>`;
    const inspection = `<details class="panel-section blender-details" id="inspection-panel" hidden>
        <summary>画面检查与优化</summary>
        <fieldset class="blender-inner" id="inspection-controls">
            <p id="inspection-scope" class="field-hint"></p>
            <div class="pair">
                <label>检查重点<select class="form-input" id="inspection-goal">
                    <option value="balanced">综合画面</option><option value="portrait">人物表演</option>
                    <option value="product">产品材质</option><option value="architecture">建筑空间</option>
                </select></label>
                <label>AI 检查上限<select class="form-input" id="inspection-rounds">
                    <option value="1">1 轮</option><option value="2">2 轮</option><option value="3">3 轮</option>
                </select></label>
            </div>
            <label>参考图（可选，最多 3 张）<input type="file" id="film-references" class="form-input" accept="image/jpeg,image/png" multiple></label>
            <div class="pair">
                <button type="button" class="btn-secondary" id="film-local">本机检查</button>
                <button type="button" class="btn-primary" id="film-compare">AI 检查与优化</button>
            </div>
            <p class="field-hint">本机仅分析首、中、尾帧。AI 每轮确认发送并消耗额度，生成建议后自动重拍。三帧无法证明整片质量。</p>
            <div id="inspection-report" hidden>
                <label>查看试拍版本<select id="inspection-result" class="form-input"></select></label>
                <div id="inspection-stills" class="inspection-stills"></div>
                <button type="button" class="btn-secondary" id="inspection-view-again" hidden>在主视图查看试拍</button>
                <p class="field-hint" id="inspection-stats"></p>
                <p class="field-hint" id="film-feedback" role="status" hidden></p>
                <ul id="inspection-findings"></ul>
                <button id="inspection-use" type="button" class="btn-primary" hidden>在助手中预览此方案</button>
                <button id="inspection-deliver" type="button" class="btn-secondary">前往渲染交付</button>
                <button id="inspection-clear" type="button" class="btn-secondary">清除本次检查</button>
            </div>
        </fieldset>
    </details>`;
    const delivery = `<details class="panel-section blender-details" id="delivery-panel" hidden>
        <summary>渲染交付</summary>
        <fieldset id="delivery-settings" class="blender-inner">
            <label>输出目标<select id="delivery-format" class="form-input">
                <option value="png">本机 · PNG 静帧</option>
                <option value="movie">本机 · MP4 漫游</option>
                <option value="cycles">服务器 · Cycles PNG</option>
                <option value="exr">服务器 · 16 位 EXR</option>
                <option value="serverMovie">服务器 · Cycles MP4</option>
            </select></label>
            <div class="pair" id="delivery-still">
                <label>静帧尺寸<select id="delivery-size" class="form-input">
                    <option value="1080">1080p</option><option value="2160">4K 超高清</option>
                </select></label>
                <label>画面<select class="form-input" id="delivery-position">
                    <option value="first">首帧</option><option value="middle">中帧</option><option value="last">尾帧</option>
                    <option value="custom">指定帧</option>
                </select></label>
            </div>
            <label id="delivery-frame-field" hidden>帧序号（从 1 开始）<input id="delivery-frame" class="form-input" type="number" step="1" min="1" value="1"></label>
            <label id="delivery-sampling" hidden>采样档位<select id="delivery-tier" class="form-input">
                <option value="proof">校样</option><option value="final">精细</option>
            </select></label>
            <p class="field-hint" id="delivery-info" role="status"></p>
            <button type="button" class="btn-primary" id="delivery-start">生成静帧</button>
        </fieldset>
    </details>`;
    window.Pivot.exposeModule('apps.modelingPanels', { assistant, sceneTree, collection, lighting, performance, shots, inspection, delivery });
}());
