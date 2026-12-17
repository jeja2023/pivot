'use strict';

const { normalizeRegulationDateValue } = require('./shared');

// 条文废止日从当日开始排除，历史缺少可靠日期时不能推定其有效。
function articleInForce(dateSql) {
    return `(COALESCE(a.status, 'active') <> 'repealed' OR
        (a.amended_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND a.amended_date > to_char(${dateSql}, 'YYYY-MM-DD')))`;
}

function applicableVersion({ effectiveAt, effectiveOnly, versionId, effectStatus, filters, params }) {
    const date = normalizeRegulationDateValue(effectiveAt);
    if (effectiveAt && !date) throw Object.assign(new Error('适用日期无效，请核对年月日。'), { statusCode: 400 });
    if (versionId) {
        filters.push('a.version_id = ?');
        params.push(versionId);
    } else if (!date) {
        filters.push('a.version_id = d.current_version_id');
    }
    if (effectiveOnly || effectStatus === 'effective') {
        filters.push("v.effect_status = 'effective' AND v.review_status = 'approved'");
        const asOf = date ? '?::date' : 'CURRENT_DATE';
        filters.push(`(v.effective_from IS NULL OR v.effective_from <= ${asOf}) AND (v.effective_to IS NULL OR v.effective_to >= ${asOf})`, articleInForce(asOf));
        if (date) params.push(date, date, date);
        // 历史日期检索不可先锁定现行版本。冲突版本交给治理队列处理。
        if (date && !versionId) {
            filters.push(`NOT EXISTS (SELECT 1 FROM regulation_versions other
                WHERE other.document_id = d.id AND other.id <> v.id
                AND other.review_status = 'approved' AND other.effect_status = 'effective'
                AND (other.effective_from IS NULL OR other.effective_from <= ?::date)
                AND (other.effective_to IS NULL OR other.effective_to >= ?::date))`);
            params.push(date, date);
        }
    } else {
        if (effectStatus && effectStatus !== 'all') {
            filters.push('v.effect_status = ?');
            params.push(effectStatus);
        }
        if (date) {
            filters.push('(v.effective_from IS NULL OR v.effective_from <= ?::date) AND (v.effective_to IS NULL OR v.effective_to >= ?::date)');
            params.push(date, date);
        }
    }
}

module.exports = { articleInForce, applicableVersion };
