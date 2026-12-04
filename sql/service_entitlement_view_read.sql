-- Trusted SaaS Edge Function needs the existing security-invoker entitlement view.
grant select on public.saas_entitlements to service_role;
