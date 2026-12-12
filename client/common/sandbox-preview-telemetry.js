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
                const rect=body.getBoundingClientRect(), bodyStyle=getComputedStyle(body);
                const canvas=body.querySelector('canvas');
                const box=canvas?.getBoundingClientRect();
                const px=value=>parseFloat(value)||0;
                const x=px(bodyStyle.paddingLeft)+px(bodyStyle.paddingRight)+px(bodyStyle.marginLeft)+px(bodyStyle.marginRight);
                const y=px(bodyStyle.paddingTop)+px(bodyStyle.paddingBottom)+px(bodyStyle.marginTop)+px(bodyStyle.marginBottom);
                // scrollHeight 至少等于视口高度，内容缩小时使用正文实际边界。
                const height=Math.max(rect.bottom+px(bodyStyle.marginBottom), box ? box.height+y : 0,
                    root.scrollHeight>root.clientHeight ? root.scrollHeight : 0);
                const width=Math.max(root.scrollWidth, box ? box.width+x : 0);
                send('resize',{width:Math.ceil(width),height:Math.ceil(height),viewportWidth:innerWidth,viewportHeight:innerHeight});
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
