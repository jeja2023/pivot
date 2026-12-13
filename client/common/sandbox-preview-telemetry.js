/* 沙箱尺寸与运行错误遥测。 */
(function (scope) {
    'use strict';
    function buildTelemetryBridgeScript(token) {
        const safeToken = JSON.stringify(String(token || ''));
        return `<script>(function(){`
            + `var T=${safeToken};`
            + `function send(kind,payload){try{window.parent.postMessage(Object.assign({type:'pivot-sandbox-event',token:T,kind:kind},payload||{}),'*');}catch(_){}}`
            + `window.addEventListener('error',function(e){var error=e.error;`
            + `send('error',{message:(error&&error.message)||e.message||'脚本运行出错',syntaxError:!!(error&&error.name==='SyntaxError')});});`
            + `window.addEventListener('unhandledrejection',function(e){var r=e&&e.reason;send('error',{message:(r&&r.message)||String(r||'未处理的异步异常')});});`
            + `function reportSize(){
                const root=document.documentElement, body=document.body;
                if(!body)return;
                const rootStyle=getComputedStyle(root), bodyStyle=getComputedStyle(body);
                const rect=body.getBoundingClientRect();
                const overflowLocked=rootStyle.overflowY==='hidden'||rootStyle.overflowY==='clip'
                    ||bodyStyle.overflowY==='hidden'||bodyStyle.overflowY==='clip';
                const canvas=body.querySelector('canvas');
                const box=canvas?.getBoundingClientRect();
                const canvasPos=canvas?getComputedStyle(canvas).position:'';
                const canvasInFlow=!!box&&canvasPos!=='fixed'&&canvasPos!=='absolute';
                const px=value=>parseFloat(value)||0;
                const x=px(bodyStyle.paddingLeft)+px(bodyStyle.paddingRight)+px(bodyStyle.marginLeft)+px(bodyStyle.marginRight);
                const y=px(bodyStyle.paddingTop)+px(bodyStyle.paddingBottom)+px(bodyStyle.marginTop)+px(bodyStyle.marginBottom);
                // 视口裁剪且高度贴合视口的交互页面（如 100vh 3D/动画舞台）不应向外请求继续撑高。
                const viewportLocked=overflowLocked&&(
                    (Math.abs(rect.height-innerHeight)<=4&&(!canvasInFlow||box.height<=innerHeight+4))
                    ||(!!box&&Math.abs(box.height-innerHeight)<=4)
                );
                // scrollHeight 至少等于视口高度，内容缩小时使用正文实际边界；视口裁剪态不读取溢出 scrollHeight。
                const height=viewportLocked
                    ? innerHeight
                    : Math.max(
                        rect.bottom+px(bodyStyle.marginBottom),
                        canvasInFlow?box.height+y:0,
                        !overflowLocked&&root.scrollHeight>root.clientHeight?root.scrollHeight:0
                    );
                const width=Math.max(
                    overflowLocked?innerWidth:root.scrollWidth,
                    canvasInFlow?box.width+x:0
                );
                send('resize',{
                    width:Math.ceil(width),
                    height:Math.ceil(height),
                    viewportWidth:innerWidth,
                    viewportHeight:innerHeight,
                    viewportLocked:viewportLocked
                });
            }
            window.addEventListener('resize',reportSize);
            window.addEventListener('load',function(){
                reportSize();
                if(typeof ResizeObserver==='function'){
                    const observer=new ResizeObserver(reportSize);
                    observer.observe(document.documentElement);
                    if(document.body)observer.observe(document.body);
                    document.querySelectorAll('canvas').forEach(item=>observer.observe(item));
                }
                setTimeout(reportSize,180);setTimeout(reportSize,600);
            });`
            + `setTimeout(reportSize,80);`
            + `})();</script>`;
    }

    if (typeof module === 'object' && module.exports) module.exports = buildTelemetryBridgeScript;
    else scope.Pivot.exposeModule('chat.sandboxTelemetry', { buildTelemetryBridgeScript });
})(typeof window !== 'undefined' ? window : globalThis);
