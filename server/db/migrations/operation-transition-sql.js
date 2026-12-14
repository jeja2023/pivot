'use strict';

// 旧版和升级版共用触发器主体，回退只还原后续写入规则，保留既有记录。
module.exports = function operationTransitionSql(expanded, useEventTime = false) {
    return `
        CREATE OR REPLACE FUNCTION pivot_operation_transition() RETURNS TRIGGER LANGUAGE plpgsql AS $$
        DECLARE
            v_status TEXT; v_result TEXT; v_run TEXT; v_owner BIGINT; v_object TEXT; v_operation TEXT; v_reason TEXT; v_ms BIGINT;
            ${useEventTime ? 'v_event_time TIMESTAMPTZ;' : ''}
        BEGIN
            IF TG_TABLE_NAME='agent_artifact_delivery_intents' THEN
                IF TG_OP='UPDATE' AND NEW.state IS NOT DISTINCT FROM OLD.state THEN RETURN NEW; END IF;
                v_status := NEW.state;
                ${expanded ? "IF TG_OP='UPDATE' AND NEW.state='pending' AND OLD.state='claimed' THEN v_status := 'retry_wait'; END IF;" : ''}
                v_owner := NEW.requested_by;
                v_run := NEW.run_id;
            ELSE
                IF TG_OP='UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
                v_status := NEW.status;
                v_owner := NEW.user_id;
                IF TG_TABLE_NAME='agent_runs' THEN v_run := NEW.id;
                ELSIF TG_TABLE_NAME='chat_conversation_turns' THEN v_run := NEW.run_id;
                ELSIF TG_TABLE_NAME='document_jobs' THEN v_run := NEW.chat_run_id;
                END IF;
            END IF;
            v_object := NEW.id::text;
            v_operation := COALESCE(NULLIF(v_run,''),v_object);
            IF TG_TABLE_NAME='chat_conversation_turns' THEN
                v_operation := NEW.id;
                IF NEW.outcome->>'status' IN ('error','failed','partial','interrupted','cancelled','awaiting_consent') THEN
                    v_status := NEW.outcome->>'status';
                END IF;
                IF NEW.outcome->>'code' ~ '^[A-Z0-9_]{1,80}$' THEN v_reason := NEW.outcome->>'code'; END IF;
                IF NEW.outcome->>'durationMs' ~ '^[0-9]{1,13}$' THEN v_ms := (NEW.outcome->>'durationMs')::bigint; END IF;
            END IF;
            v_result := CASE
                WHEN v_status IN ('completed','succeeded','delivered','ready','success') THEN 'success'
                WHEN v_status IN ('partial_success','completed_with_errors','partial') THEN 'partial'
                WHEN v_status IN ('failed','error','expired','dead','dead_letter') THEN 'failed'
                WHEN v_status IN ('cancelled','canceled','stopped') THEN 'cancelled'
                WHEN v_status='interrupted' THEN 'interrupted'
                WHEN v_status IN ('denied','rejected','blocked') THEN 'denied'
                WHEN v_status IN ('queued','processing','pending','handed_off') THEN 'accepted'
                ${expanded ? "WHEN v_status IN ('awaiting_approval','waiting_approval','claimed') THEN 'pending'" : ''}
                WHEN v_status IN ('awaiting_consent','needs_input','needs_review','approval_required','awaiting_commit','paused','retry_wait','uncertain') THEN 'pending'
                ELSE NULL END;
            IF v_result IS NULL THEN RETURN NEW; END IF;
            ${useEventTime ? `
            -- 导入旧任务沿用来源时间。实际状态更新没有同步修改业务时间时才用本次变更时间。
            IF TG_OP='INSERT' THEN
                v_event_time := NEW.created_at;
            ELSE
                v_event_time := clock_timestamp();
                IF TG_TABLE_NAME <> 'audit_export_jobs' THEN
                    IF NEW.updated_at IS NOT NULL AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
                        v_event_time := NEW.updated_at;
                    END IF;
                END IF;
            END IF;
            IF TG_TABLE_NAME IN ('agent_runs','document_jobs','analysis_query_jobs','audit_export_jobs')
                AND v_result IN ('success','failed','cancelled','partial','interrupted') THEN
                IF NEW.completed_at IS NOT NULL AND (TG_OP='INSERT' OR NEW.completed_at IS DISTINCT FROM OLD.completed_at) THEN
                    v_event_time := NEW.completed_at;
                END IF;
            END IF;
            IF TG_TABLE_NAME IN ('agent_runs','document_jobs') AND v_result='cancelled' THEN
                IF NEW.cancelled_at IS NOT NULL AND (TG_OP='INSERT' OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
                    v_event_time := NEW.cancelled_at;
                END IF;
            END IF;` : ''}
            INSERT INTO audit_logs(action,details,"timestamp",audit_meta)
            VALUES (TG_ARGV[1] || '状态变更', '状态 ' || v_status, ${useEventTime ? 'v_event_time' : 'clock_timestamp()'},
                jsonb_strip_nulls(jsonb_build_object('module', TG_ARGV[0], 'source','worker',
                    'actorType','system','initiatorId',v_owner,'operationId',v_operation,'runId',NULLIF(v_run,''),
                    'objectType',${expanded ? "CASE WHEN TG_TABLE_NAME='agent_artifact_delivery_intents' THEN 'delivery' ELSE TG_TABLE_NAME END" : 'TG_TABLE_NAME'},'objectId',v_object,'result',v_result,'reason',v_reason,'durationMs',v_ms,
                    'code',TG_TABLE_NAME || '.' || v_status)));
            RETURN NEW;
        END $$;
    `;
};
