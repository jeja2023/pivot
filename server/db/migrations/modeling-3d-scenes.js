'use strict';

module.exports = {
    id: '202612230004_modeling_3d_scenes',
    description: '三维建模历史场景统一迁移（功能已由 202612250001_modeling_3d_retirement 退役，保留历史占位以维持迁移序列兼容）。',
    async upPg() {
        // 已退役功能不再执行旧场景格式转换；紧随其后的退役迁移会删除全部 modeling_3d_* 表。
    }
};
