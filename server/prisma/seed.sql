-- psql -X -v ON_ERROR_STOP=1 -v tenant_id=... -f seed.sql
BEGIN;
INSERT INTO public.tenant_authz(tenant_id) VALUES (:'tenant_id') ON CONFLICT DO NOTHING;
SELECT seed_version FROM public.tenant_authz WHERE tenant_id=:'tenant_id' FOR UPDATE;
SELECT CASE seed_version
  WHEN 0 THEN public.seed_builtin_v3(tenant_id)
  WHEN 3 THEN public.verify_builtin_v3(tenant_id)
  ELSE false END AS initialized
FROM public.tenant_authz WHERE tenant_id=:'tenant_id' \gset
\if :initialized
COMMIT;
\else
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'Unsupported seed version'; END $$;
\endif
