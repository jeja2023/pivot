'use strict';

module.exports = [{
    id: '202612080004_chat_stream_usage',
    description: 'Keep chat display tokens separate from model consumption settled at the stream boundary.',
    async upPg(client) {
        await client.query(`
            ALTER TABLE messages ADD COLUMN IF NOT EXISTS usage_recorded_separately BOOLEAN NOT NULL DEFAULT false;
            CREATE OR REPLACE FUNCTION pivot_capture_model_consumption() RETURNS trigger LANGUAGE plpgsql AS $body$
            DECLARE amount BIGINT;
            BEGIN
                IF NEW.user_id IS NULL OR NEW.model_id IS NULL OR NEW.created_at IS NULL THEN RETURN NEW; END IF;
                IF TG_TABLE_NAME = 'messages' THEN
                    IF NEW.usage_recorded_separately THEN RETURN NEW; END IF;
                END IF;
                amount := GREATEST(COALESCE(NEW.token_count,0),0);
                IF TG_OP = 'UPDATE' AND OLD.user_id = NEW.user_id AND OLD.model_id = NEW.model_id
                    AND (OLD.created_at AT TIME ZONE 'Asia/Shanghai')::date = (NEW.created_at AT TIME ZONE 'Asia/Shanghai')::date THEN
                    amount := GREATEST(amount - GREATEST(COALESCE(OLD.token_count,0),0),0);
                END IF;
                IF amount > 0 THEN
                    INSERT INTO model_daily_consumption(user_id,model_id,usage_day,token_count)
                    VALUES(NEW.user_id,NEW.model_id,(NEW.created_at AT TIME ZONE 'Asia/Shanghai')::date,amount)
                    ON CONFLICT(user_id,model_id,usage_day) DO UPDATE
                    SET token_count = model_daily_consumption.token_count + EXCLUDED.token_count;
                END IF;
                RETURN NEW;
            END $body$;
        `);
    }
}];
