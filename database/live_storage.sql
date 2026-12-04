create function saas_private.current_storage_metrics() returns table(database_bytes bigint,storage_bytes numeric,stored_objects bigint,observed_at timestamptz) language plpgsql security definer set search_path='' as $$ begin
if (select auth.uid()) is null or coalesce((select auth.jwt()->>'aal'),'')<>'aal2' or not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then raise exception 'Admin MFA required' using errcode='42501'; end if;
return query select pg_catalog.pg_database_size(pg_catalog.current_database()),coalesce(sum(case when metadata->>'size' ~ '^[0-9]+$' then (metadata->>'size')::numeric else 0 end),0),count(*),now() from storage.objects;
end $$;
revoke all on function saas_private.current_storage_metrics() from public,anon,authenticated;
grant usage on schema saas_private to authenticated;
grant execute on function saas_private.current_storage_metrics() to authenticated;
create function public.saas_current_storage_metrics() returns table(database_bytes bigint,storage_bytes numeric,stored_objects bigint,observed_at timestamptz) language sql security invoker set search_path='' as $$ select * from saas_private.current_storage_metrics() $$;
revoke all on function public.saas_current_storage_metrics() from public,anon,authenticated;
grant execute on function public.saas_current_storage_metrics() to authenticated;
create function saas_private.validate_document_status() returns trigger language plpgsql security invoker set search_path='' as $$ begin if new.status='uploaded' and not exists(select 1 from storage.objects where bucket_id='saas-company-documents' and name=new.object_path) then raise exception 'Document object not found'; end if; return new; end $$;
revoke all on function saas_private.validate_document_status() from public,anon,authenticated;
create trigger verify_document_upload before update on public.saas_documents for each row execute function saas_private.validate_document_status();
create or replace function saas_private.set_subscription_terms() returns trigger language plpgsql security invoker set search_path='' as $$ declare plan public.saas_plans%rowtype; begin
select * into plan from public.saas_plans where id=new.plan_id and product_id=new.product_id;
if not found then raise exception 'Plan does not match product'; end if;
if TG_OP='UPDATE' then
if new.company_id<>old.company_id or new.product_id<>old.product_id then raise exception 'Company and product cannot be reassigned'; end if;
if new.plan_id=old.plan_id and new.starts_at=old.starts_at and new.billing_months=old.billing_months and new.licensed_users=old.licensed_users and (new.state in ('suspended','cancelled') or new.state=old.state or (old.state in ('suspended','cancelled') and new.state='active' and old.agreed_unit_minor>0)) then
new.agreed_unit_minor=old.agreed_unit_minor;new.agreed_currency=old.agreed_currency;new.agreed_pricing_mode=old.agreed_pricing_mode;new.ends_at=old.ends_at;return new;end if;end if;
if new.licensed_users>plan.employee_limit then raise exception 'Licensed users exceed plan limit'; end if;
if not plan.active then raise exception 'Plan is inactive'; end if;
if new.state='trial' then if plan.trial_days=0 then raise exception 'Plan does not include a trial'; end if;new.ends_at=new.starts_at+make_interval(days=>plan.trial_days);new.agreed_unit_minor=0;
else if plan.billing_cycle='yearly' and new.billing_months%12<>0 then raise exception 'Yearly plan requires a multiple of 12 months';end if;new.ends_at=(new.starts_at at time zone 'UTC' + make_interval(months=>new.billing_months)) at time zone 'UTC';new.agreed_unit_minor=plan.price_minor;end if;
new.agreed_currency=plan.currency;new.agreed_pricing_mode=plan.pricing_mode;return new;end $$;