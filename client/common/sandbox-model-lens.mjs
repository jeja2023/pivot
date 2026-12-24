import * as THREE from 'three';

// 按每个像素的线性深度计算弥散圆。跨块采样预留相邻画面，避免离焦背景在 8K 拼接处被截断。
export function portraitLens(renderer, width, height, outputHeight, aperture = 3.2) {
    const pad = Math.ceil(outputHeight / 75) + 2;
    const w = width + 2 * pad, h = height + 2 * pad;
    const target = new THREE.WebGLRenderTarget(w, h, {
        depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType),
        type: renderer.getContext().getExtension('EXT_color_buffer_float') ? THREE.HalfFloatType : THREE.UnsignedByteType,
        samples: 2
    });
    const screen = new THREE.Scene();
    const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const uniforms = {
        rgb: { value: target.texture }, depth: { value: target.depthTexture },
        full: { value: new THREE.Vector2(w, h) }, tile: { value: new THREE.Vector2(width, height) },
        limits: { value: new THREE.Vector2() }, focus: { value: 1 }, scale: { value: 1 }, maxBlur: { value: pad - 2 }
    };
    const shader = new THREE.ShaderMaterial({
        uniforms, depthTest: false, depthWrite: false,
        vertexShader: 'varying vec2 pos; void main(){ pos=uv; gl_Position=vec4(position.xy,0.,1.); }',
        fragmentShader: `varying vec2 pos;
            uniform sampler2D rgb,depth;
            uniform vec2 limits,full,tile;
            uniform float focus,scale,maxBlur;
            float distanceAt(vec2 uv) {
                float z=texture2D(depth,uv).r;
                return limits.x*limits.y/(limits.y-z*(limits.y-limits.x));
            }
            void main() {
                vec2 uv=(pos-.5)*tile/full+.5;
                float d=distanceAt(uv);
                float radius=min(maxBlur,scale*abs(d-focus)/max(.001,d));
                vec3 c=texture2D(rgb,uv).rgb;
                if (radius>.65) {
                    float wt=1.;
                    vec2 v=vec2(1.,0.);
                    for(int i=0;i<24;i++){
                        v=mat2(-.737369,.67549,-.67549,-.737369)*v;
                        vec2 st=uv+v*sqrt((float(i)+.5)/24.)*radius/full;
                        float s=distanceAt(st);
                        float k=smoothstep(.86,.99,s/d);
                        c+=texture2D(rgb,st).rgb*k;
                        wt+=k;
                    }
                    c/=wt;
                }
                gl_FragColor=vec4(c,1.);
                #include <tonemapping_fragment>
                #include <colorspace_fragment>
            }`
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), shader);
    screen.add(quad);
    return {
        render(scene, camera, x, y, outWidth, outHeight) {
            const distance = camera.focus;
            const f = 0.012 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
            uniforms.limits.value.set(camera.near, camera.far);
            uniforms.focus.value = distance;
            uniforms.scale.value = outHeight * f * f / (2 * 0.024 * aperture * Math.max(0.1, distance - f));
            camera.setViewOffset(outWidth, outHeight, x - pad, y - pad, w, h);
            renderer.setRenderTarget(target);
            try { renderer.render(scene, camera); }
            finally { renderer.setRenderTarget(null); }
            renderer.render(screen, ortho);
        },
        dispose() { target.dispose(); shader.dispose(); quad.geometry.dispose(); }
    };
}
