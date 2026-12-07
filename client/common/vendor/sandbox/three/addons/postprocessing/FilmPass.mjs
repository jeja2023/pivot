import{ShaderMaterial as p,UniformsUtils as g}from"three";import{BufferGeometry as f,Float32BufferAttribute as n,OrthographicCamera as c,Mesh as h}from"three";var t=class{constructor(){this.isPass=!0,this.enabled=!0,this.needsSwap=!0,this.clear=!1,this.renderToScreen=!1}setSize(){}render(){console.error("THREE.Pass: .render() must be implemented in derived pass.")}dispose(){}},d=new c(-1,1,1,-1,0,1),o=class extends f{constructor(){super(),this.setAttribute("position",new n([-1,3,0,-1,-1,0,3,-1,0],3)),this.setAttribute("uv",new n([0,2,0,0,2,0],2))}},v=new o,r=class{constructor(e){this._mesh=new h(v,e)}dispose(){this._mesh.geometry.dispose()}render(e){e.render(this._mesh,d)}get material(){return this._mesh.material}set material(e){this._mesh.material=e}};var m={name:"FilmShader",uniforms:{tDiffuse:{value:null},time:{value:0},intensity:{value:.5},grayscale:{value:!1}},vertexShader:`

		varying vec2 vUv;

		void main() {

			vUv = uv;
			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );

		}`,fragmentShader:`

		#include <common>

		uniform float intensity;
		uniform bool grayscale;
		uniform float time;

		uniform sampler2D tDiffuse;

		varying vec2 vUv;

		void main() {

			vec4 base = texture2D( tDiffuse, vUv );

			float noise = rand( fract( vUv + time ) );

			vec3 color = base.rgb + base.rgb * clamp( 0.1 + noise, 0.0, 1.0 );

			color = mix( base.rgb, color, intensity );

			if ( grayscale ) {

				color = vec3( luminance( color ) ); // assuming linear-srgb

			}

			gl_FragColor = vec4( color, base.a );

		}`};var l=class extends t{constructor(e=.5,a=!1){super();let s=m;this.uniforms=g.clone(s.uniforms),this.material=new p({name:s.name,uniforms:this.uniforms,vertexShader:s.vertexShader,fragmentShader:s.fragmentShader}),this.uniforms.intensity.value=e,this.uniforms.grayscale.value=a,this._fsQuad=new r(this.material)}render(e,a,s,u){this.uniforms.tDiffuse.value=s.texture,this.uniforms.time.value+=u,this.renderToScreen?(e.setRenderTarget(null),this._fsQuad.render(e)):(e.setRenderTarget(a),this.clear&&e.clear(),this._fsQuad.render(e))}dispose(){this.material.dispose(),this._fsQuad.dispose()}};export{l as FilmPass};
