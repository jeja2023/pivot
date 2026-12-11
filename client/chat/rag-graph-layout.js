/* 知识图谱布局辅助函数 Knowledge graph layout helpers */



(function () {
    function graphRelationTone(type) {
        return ({
            responsible_for: 'is-owner',
            belongs_to: 'is-belong',
            depends_on: 'is-depend',
            contains: 'is-contain',
            affects: 'is-affect',
            applies_to: 'is-belong',
            references: 'is-depend',
            supersedes: 'is-affect',
            prohibits: 'is-affect',
            requires: 'is-owner',
            calls: 'is-depend',
            integrates_with: 'is-contain',
            implements: 'is-owner',
            owned_by: 'is-belong'
        })[type] || 'is-related';
    }

    function getGraphRelationEndpointIds(row = {}) {
        return {
            sourceId: Number(row.source_entity_id),
            targetId: Number(row.target_entity_id)
        };
    }

    function buildGraphNodeLayout(ids, relations, width, height, { centerId = ids[0], previousPositions, anchorId } = {}) {
        if (!ids.length) return new Map();
        const degree = createGraphDegreeMap(relations);
        const spacing = Math.min(86, Math.sqrt(width * height / Math.max(ids.length, 4)) * 0.82);
        const size = Math.max(5, Math.min(22, spacing * (ids.length <= 18 ? 0.27 : 0.15)));
        const repulsion = spacing ** 3 * 0.09;
        const clampNode = node => {
            const margin = node.radius + 9;
            node.x = Math.max(margin, Math.min(width - margin, node.x));
            node.y = Math.max(margin, Math.min(height - margin - 14, node.y));
        };
        const nodes = ids.map((id, index) => {
            const angle = index * Math.PI * (3 - Math.sqrt(5));
            const offset = Math.sqrt(index / ids.length) * 0.36;
            const previous = previousPositions?.get(id);
            const isCenter = id === centerId;
            return {
                id, x: previous?.x ?? width * (0.5 + Math.cos(angle) * offset), y: previous?.y ?? height * (0.5 + Math.sin(angle) * offset),
                radius: size + (isCenter ? size * 0.48 : Math.min(size * 0.45, Math.sqrt(degree.get(id) || 0) * 2)),
                fixed: id === anchorId || isCenter,
                fx: 0, fy: 0
            };
        });
        const positions = new Map(nodes.map(node => [node.id, node]));
        const springs = new Map();
        for (const row of relations) {
            const { sourceId, targetId } = getGraphRelationEndpointIds(row);
            if (sourceId === targetId) continue;
            const key = `${Math.min(sourceId, targetId)}:${Math.max(sourceId, targetId)}`;
            springs.set(key, [positions.get(sourceId), positions.get(targetId)]);
        }
        const connected = new Map(ids.map(id => [id, []]));
        for (const [a, b] of springs.values()) {
            connected.get(a.id).push(b);
            connected.get(b.id).push(a);
        }
        const visited = new Set([centerId]);
        const queue = !previousPositions && positions.has(centerId) ? [positions.get(centerId)] : [];
        for (let index = 0; index < queue.length; index++) {
            const parent = queue[index];
            const children = connected.get(parent.id).filter(node => !visited.has(node.id));
            const direction = Math.atan2(parent.y - height / 2, parent.x - width / 2);
            const spread = index === 0 ? 2 * Math.PI : Math.PI * 1.25;
            children.forEach((child, offset) => {
                const angle = direction + ((offset + 0.5) / children.length - 0.5) * spread;
                child.x = parent.x + Math.cos(angle) * spacing * (1 + (offset % 3) * 0.1);
                child.y = parent.y + Math.sin(angle) * spacing * (1 + (offset % 3) * 0.1);
                visited.add(child.id);
                queue.push(child);
            });
        }
        // 概览中的所有节点参与力平衡。聚焦或拖动时保留锚点，其他节点重新分布。
        const steps = previousPositions ? 32 : 100;
        for (let step = 0; step < steps; step++) {
            for (const node of nodes) {
                const inset = node.radius + 32;
                const edgeX = Math.max(inset - node.x, 0) - Math.max(node.x - (width - inset), 0);
                const edgeY = Math.max(inset - node.y, 0) - Math.max(node.y - (height - inset - 14), 0);
                node.fx = (width / 2 - node.x) * 0.018 + edgeX * 0.8;
                node.fy = (height / 2 - node.y) * 0.018 + edgeY * 0.8;
            }
            for (let i = 0; i < nodes.length; i++) {
                for (let j = i + 1; j < nodes.length; j++) {
                    const a = nodes[i], b = nodes[j];
                    const dy = b.y - a.y;
                    const dx = b.x - a.x || (dy === 0 ? 0.01 : 0);
                    const distance = Math.hypot(dx, dy) || 0.01;
                    const gap = a.radius + b.radius + 6 - distance;
                    const force = repulsion / Math.max(distance, spacing / 3) ** 2 + Math.max(gap, 0) * 0.58;
                    const x = dx / distance * force, y = dy / distance * force;
                    a.fx -= x; a.fy -= y;
                    b.fx += x; b.fy += y;
                }
            }
            for (const [a, b] of springs.values()) {
                const dx = b.x - a.x, dy = b.y - a.y;
                const distance = Math.hypot(dx, dy) || 0.01;
                const length = Math.max(spacing * 1.14, a.radius + b.radius + 12);
                const force = (distance - length) * 0.43 / Math.sqrt(Math.min(degree.get(a.id), degree.get(b.id)));
                const x = dx / distance * force, y = dy / distance * force;
                a.fx += x; a.fy += y;
                b.fx -= x; b.fy -= y;
            }
            const pace = 0.32 - 0.26 * step / steps;
            for (const node of nodes) {
                if (node.fixed) continue;
                node.x += node.fx * pace;
                node.y += node.fy * pace;
                clampNode(node);
            }
        }
        // 力平衡后只分开相碰的圆，避免高密度画布的命中区域互相覆盖。
        for (let pass = 0; pass < 44; pass++) {
            let collision = false;
            for (let i = 0; i < nodes.length; i++) {
                for (let j = i + 1; j < nodes.length; j++) {
                    const a = nodes[i], b = nodes[j];
                    if (a.fixed && b.fixed) continue;
                    const dy = b.y - a.y;
                    const dx = b.x - a.x || (dy === 0 ? 0.01 : 0);
                    const minimum = a.radius + b.radius + 3;
                    if (dx * dx + dy * dy >= minimum * minimum) continue;
                    const distance = Math.hypot(dx, dy) || 0.01;
                    const ratio = (minimum - distance) / distance * (a.fixed || b.fixed ? 1 : 0.5);
                    if (!a.fixed) {
                        a.x -= dx * ratio; a.y -= dy * ratio;
                        clampNode(a);
                    }
                    if (!b.fixed) {
                        b.x += dx * ratio; b.y += dy * ratio;
                        clampNode(b);
                    }
                    collision = true;
                }
            }
            if (!collision) break;
        }
        return positions;
    }

    function clampGraphZoom(scale, minZoom, maxZoom) {
        return Math.min(maxZoom, Math.max(minZoom, scale));
    }

    function createGraphDegreeMap(relations = []) {
        const degreeMap = new Map();
        relations.forEach(row => {
            const { sourceId, targetId } = getGraphRelationEndpointIds(row);
            degreeMap.set(sourceId, (degreeMap.get(sourceId) || 0) + 1);
            degreeMap.set(targetId, (degreeMap.get(targetId) || 0) + 1);
        });
        return degreeMap;
    }

    function collectVisibleGraphEdges(relations, ids) {
        return relations.filter(row => {
            const { sourceId, targetId } = getGraphRelationEndpointIds(row);
            return ids.has(sourceId) && ids.has(targetId);
        });
    }

    function buildGraphEdgePathData(graphEdges, positions) {
        const pairs = new Map();
        for (const row of graphEdges) {
            const { sourceId, targetId } = getGraphRelationEndpointIds(row);
            const key = `${Math.min(sourceId, targetId)}:${Math.max(sourceId, targetId)}`;
            const group = pairs.get(key) || [];
            group.push(row);
            pairs.set(key, group);
        }
        return [...pairs.values()].flatMap(group => group.map((row, index) => {
            const { sourceId, targetId } = getGraphRelationEndpointIds(row);
            const source = positions.get(sourceId);
            const target = positions.get(targetId);
            if (sourceId === targetId) {
                const side = source.radius * 0.7;
                const spread = source.radius + 22 + index * 12;
                return { row, d: `M ${source.x - side} ${source.y - side} C ${source.x - spread} ${source.y - spread * 1.6}, ${source.x + spread} ${source.y - spread * 1.6}, ${source.x + side} ${source.y - side}`,
                    x: source.x, y: source.y - side * 0.25 - spread * 1.2 };
            }
            const dx = target.x - source.x;
            const dy = target.y - source.y;
            const distance = Math.hypot(dx, dy) || 1;
            const offset = (index - (group.length - 1) / 2) * Math.min(30, 90 / group.length) * (sourceId < targetId ? 1 : -1);
            const control = { x: (source.x + target.x) / 2 - dy / distance * offset, y: (source.y + target.y) / 2 + dx / distance * offset };
            const clip = (node, gap) => {
                const run = control.x - node.x;
                const rise = control.y - node.y;
                const scale = (node.radius + gap) / (Math.hypot(run, rise) || 1);
                return { x: node.x + run * scale, y: node.y + rise * scale };
            };
            const start = clip(source, 1);
            const end = clip(target, 2);
            return {
                row,
                d: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`,
                x: (start.x + 2 * control.x + end.x) / 4,
                y: (start.y + 2 * control.y + end.y) / 4
            };
        }));
    }

    window.Pivot.ragGraphLayout = {
        buildGraphEdgePathData,
        buildGraphNodeLayout,
        clampGraphZoom,
        collectVisibleGraphEdges,
        createGraphDegreeMap,
        getGraphRelationEndpointIds,
        graphRelationTone
    };
})();
