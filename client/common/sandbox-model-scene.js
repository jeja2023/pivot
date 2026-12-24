/* global require -- 服务端加载同一份参数校验规则。 */
/* 参数场景契约。组只组织场景与显隐，构件始终使用 Z 向上的场景坐标。 */
(function (scope) {
    'use strict';
    const node = typeof module === 'object' && module.exports;
    const policy = node ? require('./sandbox-model-policy') : scope.PivotModelPolicy || scope.Pivot.moduleApi('chat.modelPolicy');
    const limits = Object.freeze({ nodes: 512, instances: 4096, depth: 16, operations: 32, edges: 48, bytes: 256 * 1024 });
    const common = ['id', 'type', 'name', 'parentId', 'visible'];
    const fields = policy.modelProperties(true);
    const solid = ['shape', 'dimensions', 'location', 'rotation', 'color', 'roughness', 'metallic', 'cutters', 'points', 'surface'];
    const surfaces = Object.freeze(['oak', 'walnut', 'marble', 'concrete', 'brass', 'steel', 'canvas', 'ceramic']);
    const motions = Object.freeze(['auto', 'idle', 'nod', 'present', 'wave', 'walk', 'sit']);
    const actorFields = Object.freeze(['emotion', 'speaking', 'motion', 'gaze', 'strength', 'cues', 'start', 'end']);
    const lightingFields = Object.freeze(['environment', 'intensity', 'exposure', 'shadows']);
    const bounded = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
    const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
    const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
    function check(valid, message = '场景字段或数值无效，请检查节点、尺寸和材质。') {
        if (!valid) throw Object.assign(new Error(message), { status: 400, expose: true, code: 'MODELING_SCENE_INVALID' });
    }
    function keys(item, allowed, required = []) {
        check(item && typeof item === 'object' && !Array.isArray(item)
            && Object.keys(item).every(key => allowed.includes(key)) && required.every(key => owns(item, key)));
    }
    function field(value, spec) {
        try { policy.validateField(value, spec); } catch { check(false); }
    }
    function vector(value, length, max) {
        check(Array.isArray(value) && value.length === length && value.every(n => Number.isFinite(n) && Math.abs(n) <= max));
    }

    // 轮廓采用以中心为原点的归一化坐标，改变尺寸不改变轮廓。相邻边以外的端点接触也算自交。
    function polygon(points) {
        const message = '请使用 3 至 48 个顶点的简单多边形，移除重复点、共线点和交叉边。';
        const eps = 1e-8;
        check(Array.isArray(points) && points.length >= 3 && points.length <= limits.edges, message);
        for (const p of points) vector(p, 2, 0.5);
        const n = points.length;
        const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        const sign = v => Math.abs(v) < eps ? 0 : Math.sign(v);
        const straddle = (a, b, c, d) => sign(cross(a, b, c)) * sign(cross(a, b, d)) <= 0;
        let area = 0;
        for (let i = 0; i < n; i++) {
            const a = points[i], b = points[(i + 1) % n];
            area += a[0] * b[1] - a[1] * b[0];
            check(Math.abs(cross(a, b, points[(i + 2) % n])) >= eps, message);
            for (let j = i + 2; j < n; j++) {
                if (!i && j === n - 1) continue;
                const c = points[j], d = points[(j + 1) % n];
                const separate = [0, 1].some(k => Math.max(a[k], b[k]) < Math.min(c[k], d[k])
                    || Math.max(c[k], d[k]) < Math.min(a[k], b[k]));
                check(separate || !straddle(a, b, c, d) || !straddle(c, d, a, b), message);
            }
        }
        check(Math.abs(area) >= 0.0002, message);
    }

    function validateSolid(item) {
        const { shape, dimensions, cutters } = item;
        if (owns(item, 'surface')) check(surfaces.includes(item.surface), '请从内置材质库选择表面材质。');
        for (const key of ['dimensions', 'location', 'rotation', 'color', 'roughness', 'metallic']) {
            if (owns(item, key) || key === 'dimensions') field(item[key], fields[key]);
        }
        if (shape === 'polygon') polygon(item.points);
        else {
            check(!owns(item, 'points'));
            if (shape !== 'rectangle') field(shape, fields.shape);
        }
        if (!owns(item, 'cutters')) return;
        check(Array.isArray(cutters) && cutters.length >= 1 && cutters.length <= policy.limits.partTools);
        for (const tool of cutters) {
            if (tool?.shape === 'rectangle') {
                keys(tool, ['shape', 'width', 'depth', 'x', 'y', 'operation'], ['width', 'depth', 'operation']);
                for (const key of ['width', 'depth']) field(tool[key], fields.cutters.items.properties.diameter);
                const { shape: _shape, width, depth: _depth, ...rest } = tool;
                field({ ...rest, diameter: width }, fields.cutters.items);
            } else field(tool, fields.cutters.items);
            check(Math.abs(tool.x || 0) * 2 + (tool.width ?? tool.diameter) < dimensions[0]
                && Math.abs(tool.y || 0) * 2 + (tool.depth ?? tool.diameter) < dimensions[1],
            '布尔工具必须位于构件宽深范围内，请缩小工具或调整偏移。');
        }
    }
    function count(item) {
        if (item.type === 'Group') return 0;
        if (item.type !== 'Instance') return 1;
        const a = item.array;
        check(a && ['linear', 'grid', 'floors'].includes(a.kind));
        const grid = a.kind === 'grid', floors = a.kind === 'floors';
        const names = grid ? ['kind', 'columns', 'rows', 'step'] : ['kind', 'count', 'step'];
        keys(a, grid ? [...names, 'angle'] : names, names);
        if (owns(a, 'angle')) field(a.angle, fields.rotation.items);
        const sizes = grid ? [a.columns, a.rows] : [a.count];
        check(sizes.every(n => Number.isSafeInteger(n) && n > 0 && n <= limits.instances));
        const total = sizes.reduce((p, n) => p * n);
        check(total >= 2 && total <= limits.instances, '阵列数量须为 2 到 4096，请调整行列数。');
        if (floors) check(Number.isFinite(a.step) && a.step >= 0.001 && a.step <= 10000);
        else {
            vector(a.step, grid ? 2 : 3, 10000);
            check(grid ? sizes.every((n, k) => n === 1 || Math.abs(a.step[k]) >= 0.001) : Math.hypot(...a.step) >= 0.001);
        }
        return total;
    }
    function offset(array, i) {
        if (array.kind === 'grid') {
            const angle = (array.angle || 0) * Math.PI / 180;
            const x = i % array.columns * array.step[0], y = Math.floor(i / array.columns) * array.step[1];
            return [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle), 0];
        }
        if (array.kind === 'floors') return [0, 0, i * array.step];
        return array.step.map(n => n * i);
    }
    const resource = item => item?.type === 'AssetRef' || item?.type === 'Terrain';
    const piece = item => item?.type === 'SetPiece';
    const external = item => piece(item) || resource(item);
    const cast = ['envoy', 'lady', 'director', 'architect', 'host', 'guest'];
    const furniture = ['armchair', 'tea', 'settee', 'pendant', 'endtable'];
    const sets = [...cast, ...furniture, 'loft', 'hall', 'palace', 'house', 'pavilion', 'tower', 'guard', 'gate', 'office', 'atrium', 'oak', 'villa', 'deer'];
    const environments = ['modern_buildings_2', 'studio_small_09', 'shanghai_bund'];
    const pieceNames = Object.freeze({
        atrium: '现代接待大厅', hall: '宫殿内景', loft: '临江会客厅', armchair: '皮质扶手椅', tea: '圆茶几与绿植',
        settee: '双人沙发', pendant: '玻璃吊灯', endtable: '边几与花器', host: '现代女主持', guest: '现代男嘉宾',
        office: '写字楼', villa: '住宅', gate: '牌楼', tower: '古塔', pavilion: '凉亭', palace: '宫殿', house: '院落',
        oak: '乔木', deer: '鹿', guard: '侍卫', architect: '女建筑师', director: '男主管', lady: '古装女子', envoy: '朝臣'
    });
    function validateActor(item) {
        check(emotions.includes(item.emotion) && typeof item.speaking === 'boolean'
            && (!owns(item, 'motion') || motions.includes(item.motion))
            && (!owns(item, 'gaze') || ['auto', 'front', 'left', 'right'].includes(item.gaze))
            && (!owns(item, 'strength') || bounded(item.strength, 0, 1))
            && (!owns(item, 'start') || bounded(item.start, 0, 60))
            && (!owns(item, 'end') || bounded(item.end, 0, 60))
            && (item.start ?? 0) < (item.end ?? 60), '请检查动作、视线和表演起止时间。');
        if (!owns(item, 'cues')) return;
        check(Array.isArray(item.cues) && item.cues.length <= 1200, '口型轨道最多可记录 1200 个片段。');
        let prior = 0;
        for (const cue of item.cues) {
            check(Array.isArray(cue) && cue.length === 4 && bounded(cue[0], prior, 60) && bounded(cue[1], 0, 60)
                && cue[1] > cue[0] && ['A', 'O', 'M', 'F'].includes(cue[2]) && bounded(cue[3], 0, 1),
            '口型片段需按时间排序且不能重叠，使用 A、O、M 或 F，强度为 0 至 1。');
            prior = cue[1];
        }
    }
    function environmentMap(visible, sky) {
        if (sky === 'night') return 'shanghai_bund';
        if (visible.some(n => n.model === 'loft')) return sky === 'day' ? 'modern_buildings_2' : 'shanghai_bund';
        return visible.some(n => ['office', 'villa'].includes(n.model)) ? 'modern_buildings_2' : 'studio_small_09';
    }
    // 按独立文件预留解码与贴图空间。茶几和边几各有一件小摆设。
    function pieceBudget(model) {
        if (cast.includes(model)) return { faces: 80000, mib: 96 };
        if (model === 'loft') return { faces: 16000, mib: 40 };
        if (furniture.includes(model)) return { faces: model === 'pendant' ? 6000 : 14000, mib: model === 'pendant' ? 4 : 17 };
        if (['hall', 'atrium'].includes(model)) return { faces: 40000, mib: 56 };
        return { faces: 20000, mib: 28 };
    }
    const emotions = ['neutral', 'happy', 'sad', 'angry', 'thinking'];
    function reference(item) {
        check(identifier(item.assetId) && Number.isSafeInteger(item.version) && item.version > 0 && item.version <= 2147483647
            && typeof item.digest === 'string' && /^[a-f0-9]{64}$/.test(item.digest), '资产版本或摘要无效，请重新从目录选择。');
    }
    function validateNode(item) {
        check(external(item) || ['Group', 'Primitive', 'Instance'].includes(item?.type), '不支持此节点，请从目录选择资产或使用基础构件。');
        if (external(item)) {
            const shared = [...common, 'location', 'rotation', 'scale'];
            if (piece(item)) {
                const actor = cast.includes(item.model);
                keys(item, [...shared, 'model', 'edition', ...(actor ? actorFields : [])], ['type', 'id']);
                check(sets.includes(item.model) && item.edition === 1, '角色、表演或布景版本无效，请重新选择。');
                if (actor) validateActor(item);
            } else {
                keys(item, [...shared, 'assetId', 'version', 'digest'], ['type', 'id']);
                reference(item);
            }
            for (const key of ['location', 'rotation']) if (owns(item, key)) field(item[key], fields[key]);
            if (owns(item, 'scale')) check(Number.isFinite(item.scale) && item.scale >= 0.001 && item.scale <= 1000);
        } else keys(item, item.type === 'Group' ? common : [...common, ...solid, ...(item.type === 'Instance' ? ['array'] : [])], ['type', 'id']);
        check(identifier(item.id) && (!owns(item, 'parentId') || identifier(item.parentId)));
        if (owns(item, 'visible')) check(typeof item.visible === 'boolean');
        if (owns(item, 'name')) check(typeof item.name === 'string' && /^[\p{L}\p{N} _（）()\-]{1,60}$/u.test(item.name)
            && item.name.trim(), '节点名称仅允许文字、数字、空格、括号、短横线和下划线。');
        if (item.type !== 'Group' && !external(item)) validateSolid(item);
        const copies = count(item);
        if (copies > 1) {
            const ends = item.array.kind === 'grid' ? [copies - 1, item.array.columns - 1, copies - item.array.columns] : [copies - 1];
            check(ends.every(i => offset(item.array, i).every((v, k) => Math.abs(v + (item.location?.[k] || 0)) <= 10000)),
                '阵列末端超出场景坐标范围，请缩小间距或数量。');
        }
        return copies;
    }
    function environment(value) {
        const { camera, light } = value;
        if (camera !== null) {
            keys(camera, ['id', 'type', 'position', 'target', 'fov']);
            check(camera.type === 'Camera' && identifier(camera.id));
            vector(camera.position, 3, 1e7);
            vector(camera.target, 3, 1e6);
            field(camera.fov, policy.stillSchema.properties.camera.properties.fov);
            check(Math.hypot(...camera.position.map((v, k) => v - camera.target[k])) >= 0.001);
        }
        keys(light, ['id', 'type', 'preset', ...lightingFields]);
        check((!owns(light, 'environment') || environments.includes(light.environment) || light.environment === 'none')
            && (!owns(light, 'intensity') || bounded(light.intensity, 0, 3))
            && (!owns(light, 'exposure') || bounded(light.exposure, 0.25, 3))
            && (!owns(light, 'shadows') || ['off', 'soft', 'sharp'].includes(light.shadows)), '请检查环境贴图、光照强度、曝光或阴影选项。');
        check(identifier(light.id) && light.type === 'Light' && camera?.id !== light.id);
        field(light.preset, policy.environment.lighting);
    }
    // 漫游关键帧沿用项目坐标，空路线表示按当前包围盒自动环绕。
    function validateTour(tour) {
        const fields = ['points', 'height', 'fps', 'seconds', 'sky'];
        keys(tour, [...fields, 'aperture'], fields);
        if (owns(tour, 'aperture')) check(tour.aperture === 0 || bounded(tour.aperture, 1.4, 22), '光圈应为 1.4 至 22，设为 0 关闭景深。');
        check([720, 1080, 2160, 4320].includes(tour.height) && [24, 30].includes(tour.fps)
            && Number.isInteger(tour.seconds) && tour.seconds >= 1 && tour.seconds <= 60
            && ['day', 'dusk', 'dawn', 'night'].includes(tour.sky), '请检查视频分辨率、帧率、光照和时长（1 至 60 秒）。');
        check(Array.isArray(tour.points) && tour.points.length !== 1 && tour.points.length <= 24,
            '请选择自动环绕，或记录 2 至 24 个漫游机位。');
        let moved = false;
        for (const point of tour.points) {
            keys(point, ['position', 'target', 'fov', 'span', 'transition', 'focus']);
            check((!owns(point, 'span') || bounded(point.span, 0.1, 60))
                && (!owns(point, 'transition') || ['spline', 'linear', 'ease', 'cut'].includes(point.transition))
                && (!owns(point, 'focus') || bounded(point.focus, 0.01, 1e6)), '请检查镜头时长权重、过渡和对焦距离。');
            vector(point.position, 3, 1e7);
            vector(point.target, 3, 1e6);
            field(point.fov, policy.stillSchema.properties.camera.properties.fov);
            check(Math.hypot(...point.position.map((v, i) => v - point.target[i])) >= 0.001, '机位与注视点不能重合。');
            if (point.position.some((v, i) => v !== tour.points[0].position[i])) moved = true;
        }
        check(!tour.points.length || moved, '请移动相机后再记录下一个机位。');
        return tour;
    }
    function inspect(value, actual = new Map()) {
        keys(value, ['unit', 'nodes', 'camera', 'light', 'tour']);
        if (owns(value, 'tour')) validateTour(value.tour);
        check(['unit', 'mm', 'cm', 'm'].includes(value.unit)
            && Array.isArray(value.nodes) && value.nodes.length <= limits.nodes, '请检查场景单位和节点数，最多 512 个节点。');
        environment(value);
        const byId = new Map();
        const budget = policy.budget();
        let objects = 0, tools = 0, triangles = 0, vertices = 0, decoded = 0, resources = 0, terrains = 0;
        let images = 0, textures = 0, primitives = 0, encoded = 0;
        let studioBytes = 0, actors = 0;
        const maps = new Set();
        for (const item of value.nodes) {
            const copies = validateNode(item);
            check(!byId.has(item.id) && item.id !== value.camera?.id && item.id !== value.light.id, '节点标识重复，请重新打开项目。');
            byId.set(item.id, item);
            if (!copies) continue;
            objects += copies;
            tools += item.cutters?.length || 0;
            const measured = actual.get(item.id);
            if (piece(item)) {
                // 固定离线素材有单独的贴图驻留预算。保守上界通过发布清单测试逐文件复核。
                if (cast.includes(item.model)) actors++;
                const { faces, mib } = pieceBudget(item.model);
                triangles += faces;
                vertices += faces * 3;
                studioBytes += mib * 1048576;
                check(actors <= 2 && studioBytes <= 384 * 1048576, '同场最多两位表演角色，布景超过显存预算时请减少配景。');
                continue;
            }
            if (resource(item)) {
                check(++resources <= 32 && (item.type !== 'Terrain' || ++terrains <= 1), '每个项目最多 32 个资产引用，其中地形最多一处。');
                triangles += measured?.triangles || 0;
                vertices += measured?.vertices || 0;
                decoded += measured?.decoded || 0;
                images += measured?.images || 0;
                textures += measured?.textures || 0;
                primitives += measured?.primitives || 0;
                encoded += measured?.encoded || 0;
                continue;
            }
            if (item.surface) maps.add(item.surface);
            const faces = measured?.triangles ?? ({ sphere: 2976, cylinder: 256, polygon: (item.points?.length || 0) * 4 - 4 }[item.shape] || 12);
            const size = measured?.vertices ?? (item.shape === 'cube' || item.shape === 'rectangle' ? 24 : faces * 3);
            triangles += copies * faces;
            vertices += copies * size;
            decoded += size * 32 + faces * 12 + (copies > 1 ? copies * 64 : 0);
        }
        for (const item of value.nodes) {
            let cur = item, depth = 0;
            while (cur.parentId) {
                cur = byId.get(cur.parentId);
                check(cur?.type === 'Group' && ++depth <= limits.depth, '父组无效、循环引用或嵌套超过 16 层，请检查分组。');
            }
        }
        decoded += maps.size * 3 * 256 * 256 * 4;
        images += maps.size * 3;
        textures += maps.size * 3;
        check(images <= budget.images && textures <= budget.textures && primitives <= budget.primitives && encoded <= budget.decoded,
            '资产组合超出贴图、图元或文件预算，请减少引用。');
        const memory = decoded * 2 + triangles * 32 + encoded;
        check(objects <= limits.instances && tools <= policy.limits.tools && triangles <= budget.triangles && vertices <= budget.vertices
            && decoded <= budget.decoded && studioBytes <= 384 * 1048576 && memory + studioBytes * 2 <= 1024 * 1048576
            && new TextEncoder().encode(JSON.stringify(value)).length <= limits.bytes,
        '场景超出构件、布尔工具、三角面或内存预算，请精简阵列和几何。');
        return { objects, tools, triangles, vertices, decoded: decoded + studioBytes, memory: memory + studioBytes };
    }
    function validate(value) {
        inspect(value);
        return value;
    }
    function create(primitives = [], issueId = key => 'draft_' + key) {
        const nodes = primitives.map((part, i) => ({ ...part, id: issueId(i), type: 'Primitive' }));
        return validate({ unit: 'unit', nodes, camera: null, light: { type: 'Light', id: issueId('light'), preset: 'studio' } });
    }
    function visible(value) {
        const nodes = new Map(value.nodes.map(item => [item.id, item]));
        return value.nodes.filter(item => {
            if (item.type === 'Group') return false;
            for (let cur = item; cur; cur = nodes.get(cur.parentId)) if (cur.visible === false) return false;
            return true;
        });
    }
    function toBlender(value, selectedId) {
        validate(value);
        const parts = [];
        let selected = 0;
        for (const item of visible(value)) {
            check(!resource(item), '本机交接不读取受控资产，请使用服务器渲染或隐藏资产和地形。');
            check(!piece(item), '内置影视资产请在漫游视频中出片。');
            check(!item.surface, '本机基础构件交接不包含纹理，请导出 GLB、使用服务器渲染或先改为纯色。');
            const copies = count(item);
            check(parts.length + copies <= policy.limits.objects && item.shape !== 'polygon' && !item.cutters?.some(t => t.shape),
                '本机交接只支持最多 16 个基础构件和圆柱工具，请隐藏其他组或导出网格。');
            if (item.id === selectedId) selected = parts.length;
            const spec = Object.fromEntries(solid.filter(k => owns(item, k)).map(k => [k, item[k]]));
            if (spec.shape === 'rectangle') spec.shape = 'cube';
            for (let i = 0; i < copies; i++) {
                if (copies === 1) parts.push(spec);
                else parts.push({ ...spec, location: offset(item.array, i).map((v, k) => v + (spec.location?.[k] || 0)) });
            }
        }
        const [first, ...rest] = parts;
        check(first, '当前没有可交接的可见构件，请先添加或显示对象。');
        const parameters = policy.validateModelParameters(rest.length ? { ...first, parts: rest } : first, false);
        return { parameters, selected };
    }
    const api = Object.freeze({ validate, validateTour, inspect, validateNode, resource, external, piece, cast: Object.freeze(cast),
        sets: Object.freeze(sets), environments: Object.freeze(environments), environmentMap, pieceBudget,
        surfaces, motions, actorFields, lightingFields, pieceNames, emotions: Object.freeze(emotions),
        reference, check, identifier, keys, create, toBlender, visible, count, offset, limits, solid });
    if (node) module.exports = api;
    else if (scope.Pivot?.exposeModule) scope.Pivot.exposeModule('chat.modelScene', api);
    else scope.PivotModelScene = api;
})(globalThis);
