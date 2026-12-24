import * as THREE from 'three';

export async function readEnvironment(lightMap) {
    if (!lightMap) return null;
    const { HDRLoader } = await import('three/addons/loaders/HDRLoader.js');
    const hdr = new HDRLoader().parse(lightMap.data);
    if (![1024, 2048].includes(hdr.width) || hdr.height * 2 !== hdr.width) throw new Error('环境贴图尺寸错误，请重新加载。');
    const environment = new THREE.DataTexture(hdr.data, hdr.width, hdr.height, THREE.RGBAFormat, hdr.type);
    environment.colorSpace = THREE.LinearSRGBColorSpace;
    environment.minFilter = environment.magFilter = THREE.LinearFilter;
    environment.flipY = true;
    environment.mapping = THREE.EquirectangularReflectionMapping;
    environment.needsUpdate = true;
    return environment;
}
