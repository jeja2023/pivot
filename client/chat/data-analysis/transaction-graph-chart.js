(function () {
    'use strict';

    const app = window.Pivot.legacy.PivotDataAnalysis;
    const seriesId = 'finance-transaction-network';

    function parallelCurves(links) {
        const pairs = new Map();
        for (const link of links) {
            const pair = [link.source, link.target].sort().join('|');
            if (!pairs.has(pair)) pairs.set(pair, []);
            pairs.get(pair).push(link);
        }
        for (const parallel of pairs.values()) {
            const step = Math.min(0.22, 1.1 / Math.max(1, parallel.length - 1));
            parallel.forEach((link, index) => {
                const sign = link.source < link.target ? 1 : -1;
                link.lineStyle.curveness = (index - (parallel.length - 1) / 2) * step * sign;
            });
        }
        return links;
    }

    function mount(host, legend, pick, isCurrent, onError) {
        let chart;
        let graph;
        let selected;
        let highlighted;
        let autoFit = true;
        let fitPending = false;
        let fitTimer;
        const color = kind => getComputedStyle(legend.querySelector(`.finance-graph-${kind}`)).color;

        function fit() {
            fitPending = false;
            if (!chart || !graph?.nodes.length || !isCurrent()) return;
            const series = chart.getModel().getSeriesByIndex(0);
            const data = series.getData();
            const points = graph.nodes.map((_node, index) => data.getItemLayout(index)).filter(Boolean)
                .map(position => series.coordinateSystem.dataToPoint(position)).filter(point => point.every(Number.isFinite));
            if (!points.length) return;
            const xs = points.map(point => point[0]);
            const ys = points.map(point => point[1]);
            const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
            const [width, height] = [chart.getWidth(), chart.getHeight()];
            const zoom = series.get('zoom');
            const availableWidth = Math.min(width * 0.76, Math.max(width * 0.5, width - 112));
            const ratio = Math.min(availableWidth / Math.max(1, maxX - minX), height * 0.68 / Math.max(1, maxY - minY));
            const targetZoom = points.length === 1 ? 1 : Math.max(0.25, Math.min(3.2, zoom * ratio));
            const [originX, originY] = [(minX + maxX) / 2, (minY + maxY) / 2];
            chart.dispatchAction({ type: 'graphRoam', seriesId, zoom: targetZoom / zoom, originX, originY }, { silent: true });
            chart.dispatchAction({ type: 'graphRoam', seriesId, dx: width / 2 - originX, dy: height / 2 - originY }, { silent: true });
        }

        function scheduleFit() {
            if (!fitPending) return;
            clearTimeout(fitTimer);
            // 力导向布局持续重绘。画布稳定后再适配，避免缩放与节点移动相互打断。
            fitTimer = setTimeout(fit, 120);
        }

        function stopAutoFit() {
            autoFit = false;
            fitPending = false;
            clearTimeout(fitTimer);
        }

        function select(key) {
            selected = key;
            if (!chart || !graph) return;
            if (highlighted) chart.dispatchAction({ type: 'downplay', seriesId, ...highlighted });
            const dataType = key?.startsWith('edge:') ? 'edge' : 'node';
            const data = dataType === 'edge' ? graph.edges : graph.nodes;
            const dataIndex = data.findIndex(item => item.id === key);
            highlighted = dataIndex < 0 ? null : { dataType, dataIndex };
            if (highlighted) chart.dispatchAction({ type: 'highlight', seriesId, ...highlighted });
        }

        function render() {
            if (!chart || !graph || !isCurrent()) return;
            const style = getComputedStyle(host);
            const surface = style.getPropertyValue('--surface').trim();
            const text = style.getPropertyValue('--text-main').trim();
            const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const palette = Object.fromEntries(['root', 'own', 'peer', 'in', 'out', 'neutral'].map(kind => [kind, color(kind)]));
            const nodeSize = { root: 27, own: 17, peer: 13, neutral: 10 };
            const smallGraph = graph.nodes.length <= 12;
            const edgeLength = smallGraph ? Math.max(108, Math.min(225, host.clientWidth / 2.6, host.clientHeight / 2.1)) : 65;
            const nodes = graph.nodes.map(node => ({
                id: node.id, name: node.label, tooltipText: node.text, symbol: node.kind === 'neutral' ? 'diamond' : 'circle',
                symbolSize: nodeSize[node.kind], draggable: true,
                label: { show: node.kind === 'root' || graph.nodes.length <= 16, position: node.kind === 'root' ? 'top' : 'bottom' },
                itemStyle: { color: palette[node.kind], borderColor: surface, borderWidth: 2 }
            }));
            const links = parallelCurves(graph.edges.map(edge => ({
                id: edge.id, source: edge.source, target: edge.target, tooltipText: edge.text,
                symbol: ['none', edge.directed ? 'arrow' : 'none'],
                lineStyle: { color: palette[edge.kind], width: 1.5, opacity: edge.directed ? 0.72 : 0.6, type: edge.directed ? 'solid' : 'dashed' }
            })));
            highlighted = null;
            fitPending = autoFit;
            chart.setOption({
                animation: false,
                tooltip: {
                    trigger: 'item', renderMode: 'richText', confine: true,
                    backgroundColor: surface, borderColor: style.getPropertyValue('--border').trim(), textStyle: { color: text },
                    formatter: item => item.data.tooltipText
                },
                series: [{
                    id: seriesId, type: 'graph', layout: 'force', roam: true, draggable: true,
                    left: 32, right: 32, top: 28, bottom: 44,
                    scaleLimit: { min: 0.25, max: 4 },
                    // 分帧布局允许拖动时先更新节点坐标，再松弛邻接连线。
                    force: {
                        initLayout: 'circular', repulsion: edgeLength * 0.9, edgeLength,
                        gravity: 0.18, friction: reducedMotion ? 0.05 : 0.18, layoutAnimation: true
                    },
                    edgeSymbolSize: 8,
                    label: { color: text, fontSize: 12 },
                    labelLayout: { hideOverlap: true },
                    emphasis: { focus: 'adjacency', label: { show: true }, lineStyle: { width: 3, opacity: 1 } },
                    data: nodes, links
                }]
            });
            select(selected);
            scheduleFit();
        }

        const resize = new ResizeObserver(() => {
            if (!chart || !isCurrent() || !host.clientWidth || !host.clientHeight) return;
            fitPending = autoFit;
            chart.resize();
            scheduleFit();
        });
        const appearance = new window.MutationObserver(render);

        void (async () => {
            try {
                if (!window.echarts) await window.Pivot.loadScriptOnce('/common/vendor/echarts.min.js');
                if (!isCurrent()) return;
                chart = window.echarts.init(host, null, { renderer: 'canvas' });
                chart.on('click', { seriesId }, params => pick(params.data.id));
                chart.on('rendered', scheduleFit);
                chart.on('graphRoam', stopAutoFit);
                chart.getZr().on('dragstart', stopAutoFit);
                resize.observe(host);
                for (const element of [document.body, document.documentElement]) {
                    appearance.observe(element, { attributes: true, attributeFilter: ['class', 'data-theme'] });
                }
                render();
            } catch (_) {
                if (isCurrent()) onError();
            }
        })();

        return {
            update(next) { graph = next; render(); },
            select,
            zoom(factor) {
                stopAutoFit();
                if (chart) chart.dispatchAction({ type: 'graphRoam', seriesId, zoom: factor, originX: chart.getWidth() / 2, originY: chart.getHeight() / 2 });
            },
            fit() { autoFit = true; clearTimeout(fitTimer); fit(); },
            dispose() {
                stopAutoFit();
                resize.disconnect();
                appearance.disconnect();
                chart?.dispose();
                chart = null;
            }
        };
    }

    app.mountTransactionGraphChart = mount;
})();
