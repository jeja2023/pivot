import{Color as X,ColorManagement as w,Matrix3 as N,SRGBColorSpace as B,Vector2 as I,Vector3 as z}from"three";var C=class{parse(S){let e="",c=0,A=0,M=0,l=new z,s=new X,p=new z,j=new I,y=[];function W(o){let g=0,b=0,a=0,f=o.geometry,r=new N,t=f.getAttribute("position"),i=f.getAttribute("normal"),u=f.getAttribute("uv"),v=f.getAttribute("color"),V=f.getIndex();if(e+="o "+o.name+`
`,o.material&&o.material.name&&(e+="usemtl "+o.material.name+`
`),t!==void 0)for(let n=0,m=t.count;n<m;n++,g++)l.fromBufferAttribute(t,n),l.applyMatrix4(o.matrixWorld),e+="v "+l.x+" "+l.y+" "+l.z,v!==void 0&&(s.fromBufferAttribute(v,n),w.workingToColorSpace(s,B),e+=" "+s.r+" "+s.g+" "+s.b),e+=`
`;if(u!==void 0)for(let n=0,m=u.count;n<m;n++,a++)j.fromBufferAttribute(u,n),e+="vt "+j.x+" "+j.y+`
`;if(i!==void 0){r.getNormalMatrix(o.matrixWorld);for(let n=0,m=i.count;n<m;n++,b++)p.fromBufferAttribute(i,n),p.applyMatrix3(r).normalize(),e+="vn "+p.x+" "+p.y+" "+p.z+`
`}if(V!==null)for(let n=0,m=V.count;n<m;n+=3){for(let x=0;x<3;x++){let d=V.getX(n+x)+1;y[x]=c+d+(i||u?"/"+(u?A+d:"")+(i?"/"+(M+d):""):"")}e+="f "+y.join(" ")+`
`}else for(let n=0,m=t.count;n<m;n+=3){for(let x=0;x<3;x++){let d=n+x+1;y[x]=c+d+(i||u?"/"+(u?A+d:"")+(i?"/"+(M+d):""):"")}e+="f "+y.join(" ")+`
`}c+=g,A+=a,M+=b}function k(o){let g=0,b=o.geometry,a=o.type,f=b.getAttribute("position"),r=b.getIndex();if(e+="o "+o.name+`
`,f!==void 0)for(let t=0,i=f.count;t<i;t++,g++)l.fromBufferAttribute(f,t),l.applyMatrix4(o.matrixWorld),e+="v "+l.x+" "+l.y+" "+l.z+`
`;if(a==="Line"){if(e+="l ",r!==null)for(let t=0,i=r.count;t<i;t++){let u=r.getX(t)+1;e+=c+u+" "}else for(let t=1,i=f.count;t<=i;t++)e+=c+t+" ";e+=`
`}if(a==="LineSegments")if(r!==null)for(let t=0,i=r.count-1;t<i;t+=2){let u=r.getX(t)+1,v=r.getX(t+1)+1;e+="l "+(c+u)+" "+(c+v)+`
`}else for(let t=1,i=t+1,u=f.count;t<u;t+=2,i=t+1)e+="l "+(c+t)+" "+(c+i)+`
`;c+=g}function L(o){let g=0,b=o.geometry,a=b.getAttribute("position"),f=b.getAttribute("color");if(e+="o "+o.name+`
`,a!==void 0){for(let r=0,t=a.count;r<t;r++,g++)l.fromBufferAttribute(a,r),l.applyMatrix4(o.matrixWorld),e+="v "+l.x+" "+l.y+" "+l.z,f!==void 0&&(s.fromBufferAttribute(f,r),w.workingToColorSpace(s,B),e+=" "+s.r+" "+s.g+" "+s.b),e+=`
`;e+="p ";for(let r=1,t=a.count;r<=t;r++)e+=c+r+" ";e+=`
`}c+=g}return S.traverse(function(o){o.isMesh===!0&&W(o),o.isLine===!0&&k(o),o.isPoints===!0&&L(o)}),e}};export{C as OBJExporter};
