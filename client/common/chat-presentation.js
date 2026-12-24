/* 对话文稿只接受声明式文本，前后端共用同一个字段白名单。 */
(function (scope) {
    'use strict';

    function text(value, max, label, required = true) {
        if (typeof value !== 'string' || (required && !value.trim()) || value.length > max) {
            throw new Error(label + '无效，请检查内容或拆分过长的页面。');
        }
        return value.trim();
    }

    function fields(value, allowed) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
            throw new Error('文稿包含不支持的字段，请重新生成逐页内容。');
        }
    }

    function parse(source) {
        if (typeof source !== 'string' || source.length > 160000) throw new Error('文稿过长，请拆分后重试。');
        let data;
        try { data = JSON.parse(source); } catch (_) { throw new Error('文稿数据不完整，请重新生成。'); }
        fields(data, ['title', 'slides']);
        const title = text(data.title, 160, '文稿标题');
        if (!Array.isArray(data.slides) || !data.slides.length || data.slides.length > 40) throw new Error('文稿需要包含 1 至 40 页。');
        const slides = data.slides.map((slide, i) => {
            fields(slide, ['layout', 'title', 'points', 'speakerNotes']);
            const layout = slide.layout ?? (i === 0 ? 'cover' : 'content');
            const label = '第 ' + (i + 1) + ' 页';
            const points = slide.points ?? [];
            if (!['cover', 'content', 'section', 'two-column'].includes(layout) || !Array.isArray(points)
                || points.length > 8 || (!points.length && !['cover', 'section'].includes(layout))) {
                throw new Error(label + '版式或要点无效，请重新生成。');
            }
            return { title: text(slide.title, 90, label + '标题'), layout,
                points: points.map(point => text(point, 280, label + '要点')),
                speakerNotes: text(slide.speakerNotes ?? '', 4000, label + '讲稿', false) };
        });
        return { title, slides };
    }
    if (typeof module === 'object' && module.exports) module.exports = { parse };
    else scope.Pivot.exposeModule('chat.presentationData', { parse });
})(globalThis);
