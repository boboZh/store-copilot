BEGIN;
ALTER TABLE biz_tag_relations ADD COLUMN tag_name_snapshot text;

-- Preserve the source snapshot when copying a card to an action. Existing
-- rows without a snapshot continue to resolve through their tenant/tag FK.
CREATE FUNCTION capture_tag_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tag_name_snapshot IS DISTINCT FROM OLD.tag_name_snapshot OR
       (NEW.tenant_id, NEW.biz_type, NEW.biz_id, NEW.tag_item_id) IS DISTINCT FROM
       (OLD.tenant_id, OLD.biz_type, OLD.biz_id, OLD.tag_item_id) THEN
      RAISE EXCEPTION 'Replace the tag association instead of rewriting history'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.tag_name_snapshot IS NULL THEN
    SELECT name INTO NEW.tag_name_snapshot FROM tag_items
      WHERE tenant_id = NEW.tenant_id AND id = NEW.tag_item_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capture_tag_name_at_link BEFORE INSERT OR UPDATE ON biz_tag_relations
  FOR EACH ROW EXECUTE FUNCTION capture_tag_name();
COMMIT;
