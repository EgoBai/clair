-- 先运行 005。旧行维持原样，无凭据前不参加筛选。
ALTER TABLE stock_fundamentals ADD COLUMN IF NOT EXISTS evidence jsonb;
ALTER TABLE stock_fundamentals ADD COLUMN IF NOT EXISTS evidence_id text;
CREATE TABLE IF NOT EXISTS stock_fundamental_history (
    evidence_id text PRIMARY KEY,
    stock_id integer NOT NULL,
    snapshot jsonb NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_fundamental_history_stock ON stock_fundamental_history(stock_id,recorded_at);
CREATE OR REPLACE FUNCTION protect_fundamental_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '基本面版本只可追加';
END;
$$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='stock_fundamental_history'::regclass
                 AND tgname='immutable_fundamental_history') THEN
    CREATE TRIGGER immutable_fundamental_history BEFORE UPDATE OR DELETE OR TRUNCATE
      ON stock_fundamental_history FOR EACH STATEMENT EXECUTE FUNCTION protect_fundamental_history();
  END IF;
END;
$$;
COMMENT ON COLUMN stock_fundamentals.debt_to_equity IS '仅兼容旧模板键名。总负债/期末总资产 × 100，绝非负债/权益。';
COMMENT ON COLUMN stock_fundamentals.evidence IS 'v3 原始字段、公告日、报价、缺失原因与采集区间。仅作当前快照。';
-- 在写入事务结束时核对归档，避免每次列表查询都解析整张历史表。
CREATE OR REPLACE FUNCTION verify_fundamental_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.evidence_id IS NULL AND NEW.evidence IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_fundamental_history
      WHERE evidence_id=NEW.evidence_id AND stock_id=NEW.stock_id AND snapshot=to_jsonb(NEW))
    THEN RAISE EXCEPTION '基本面当前值与归档不一致'; END IF;
  RETURN NEW;
END;
$$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='stock_fundamentals'::regclass
                 AND tgname='verify_fundamental_revision') THEN
    CREATE CONSTRAINT TRIGGER verify_fundamental_revision AFTER INSERT OR UPDATE
      ON stock_fundamentals DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      EXECUTE FUNCTION verify_fundamental_revision();
  END IF;
END;
$$;
