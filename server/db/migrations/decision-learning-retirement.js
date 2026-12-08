'use strict';

async function renameLearningTables(client, restore = false) {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query(`
        DO $$
        DECLARE
            schema_name text := current_schema();
            table_name text;
            source_name text;
            target_name text;
        BEGIN
            FOREACH table_name IN ARRAY ARRAY[
                'decision_evaluation_sets', 'decision_evaluation_cases',
                'decision_evaluation_reviews', 'decision_model_artifacts'
            ] LOOP
                source_name := ${restore ? "'archived_' || table_name" : 'table_name'};
                target_name := ${restore ? 'table_name' : "'archived_' || table_name"};
                IF to_regclass(format('%I.%I', schema_name, source_name)) IS NULL THEN
                    IF to_regclass(format('%I.%I', schema_name, target_name)) IS NULL THEN
                        RAISE EXCEPTION '缺少决策学习原表和归档表：%', table_name;
                    END IF;
                    CONTINUE;
                END IF;
                IF to_regclass(format('%I.%I', schema_name, target_name)) IS NOT NULL THEN
                    RAISE EXCEPTION '决策学习原表和归档表同时存在，需人工核对：%', table_name;
                END IF;
                EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', schema_name, source_name, target_name);
            END LOOP;
        END
        $$;
    `);
}

module.exports = {
    id: '202612080003_decision_learning_retirement',
    description: '归档冻结评测、审核与策略制品表，保留在线路由偏好和历史审计。',
    async upPg(client) { await renameLearningTables(client); },
    async downPg(client) { await renameLearningTables(client, true); }
};
