alter table public.saas_companies alter column code set default ('OC-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)));
create function saas_private.set_subscription_terms() returns trigger language plpgsql security invoker set search_path='' as $$ declare plan public.saas_plans%rowtype; begin
select * into plan from public.saas_plans where id=new.plan_id and product_id=new.product_id;
if not found then raise exception 'Plan does not match product'; end if;
if new.licensed_users>plan.employee_limit then raise exception 'Licensed users exceed plan limit'; end if;
if TG_OP='UPDATE' then
 if new.company_id<>old.company_id or new.product_id<>old.product_id then raise exception 'Company and product cannot be reassigned'; end if;
 if new.plan_id=old.plan_id and new.starts_at=old.starts_at and new.billing_months=old.billing_months and new.licensed_users=old.licensed_users and (new.state='trial')=(old.state='trial') then
 new.agreed_unit_minor=old.agreed_unit_minor;new.agreed_currency=old.agreed_currency;new.agreed_pricing_mode=old.agreed_pricing_mode;new.ends_at=old.ends_at;return new; end if;
end if;
if not plan.active then raise exception 'Plan is inactive'; end if;
if new.state='trial' then
 if plan.trial_days=0 then raise exception 'Plan does not include a trial'; end if;
 new.ends_at=new.starts_at+make_interval(days=>plan.trial_days);new.agreed_unit_minor=0;
else
 if plan.billing_cycle='yearly' and new.billing_months%12<>0 then raise exception 'Yearly plan requires a multiple of 12 months'; end if;
 new.ends_at=(new.starts_at at time zone 'UTC' + make_interval(months=>new.billing_months)) at time zone 'UTC';new.agreed_unit_minor=plan.price_minor;
end if;
new.agreed_currency=plan.currency;new.agreed_pricing_mode=plan.pricing_mode;return new;end $$;
revoke all on function saas_private.set_subscription_terms() from public,anon,authenticated;
create trigger set_subscription_terms before insert or update on public.saas_subscriptions for each row execute function saas_private.set_subscription_terms();
create function saas_private.protect_invoice() returns trigger language plpgsql security invoker set search_path='' as $$ declare paid numeric; begin select coalesce(sum(amount_minor),0) into paid from public.saas_payments where invoice_id=new.id;
if paid>0 and (new.amount_minor<>old.amount_minor or new.currency<>old.currency or new.subscription_id<>old.subscription_id or new.status='void') then raise exception 'Invoice has payments; financial terms cannot be changed or voided'; end if;
if new.status='paid' and paid<new.amount_minor then raise exception 'Record payments before marking invoice paid'; end if; return new;end $$;
revoke all on function saas_private.protect_invoice() from public,anon,authenticated;
create trigger protect_invoice before update on public.saas_invoices for each row execute function saas_private.protect_invoice();
create or replace function saas_private.check_payment() returns trigger language plpgsql security invoker set search_path='' as $$ declare inv public.saas_invoices%rowtype; paid numeric; begin select * into inv from public.saas_invoices where id=new.invoice_id for update; if not found or inv.status not in ('issued','paid') or inv.currency<>new.currency then raise exception 'Issue invoice first and match its currency'; end if; select coalesce(sum(amount_minor),0) into paid from public.saas_payments where invoice_id=new.invoice_id; if paid+new.amount_minor>inv.amount_minor then raise exception 'Payment exceeds outstanding invoice amount'; end if; return new; end $$;
create or replace view public.saas_entitlements with (security_invoker=true) as select s.id,s.company_id,c.code as company_code,s.product_id,p.code as product_code,s.plan_id,l.name as plan_name,least(l.employee_limit,s.licensed_users) as employee_limit,l.features,s.starts_at,s.ends_at,case when c.status<>'active' or not p.active or not l.active then 'disabled' when s.state in ('suspended','cancelled') then s.state when now()<s.starts_at then 'pending' when now()>=s.ends_at then 'expired' else s.state end as effective_state from public.saas_subscriptions s join public.saas_companies c on c.id=s.company_id join public.saas_products p on p.id=s.product_id join public.saas_plans l on l.id=s.plan_id;
