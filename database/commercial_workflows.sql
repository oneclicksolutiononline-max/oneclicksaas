create table public.saas_subscription_terms(
id uuid primary key default gen_random_uuid(),
subscription_id uuid not null references public.saas_subscriptions(id),
company_id uuid not null references public.saas_companies(id),
product_id uuid not null references public.saas_products(id),
plan_id uuid not null references public.saas_plans(id),
term_state text not null check(term_state in ('active','trial')),
starts_at timestamptz not null,ends_at timestamptz not null check(ends_at>starts_at),
licensed_users integer not null,billing_months integer not null,
agreed_unit_minor bigint not null,agreed_currency text not null,agreed_pricing_mode text not null,agreed_total_minor numeric not null,
created_at timestamptz not null default now(),
unique(id,subscription_id));
create index saas_terms_subscription_recent on public.saas_subscription_terms(subscription_id,created_at desc,id desc);
alter table public.saas_subscription_terms enable row level security;
revoke all on public.saas_subscription_terms from public,anon,authenticated;
grant select on public.saas_subscription_terms to authenticated;
create policy admin_read_terms on public.saas_subscription_terms for select to authenticated using(exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) and (select auth.jwt()->>'aal')='aal2');
create function saas_private.snapshot_term() returns trigger language plpgsql security definer set search_path='' as $$ begin
if new.state not in ('active','trial') then return new;end if;
if TG_OP='UPDATE' and row(new.plan_id,new.starts_at,new.ends_at,new.licensed_users,new.billing_months,new.agreed_unit_minor,new.agreed_currency,new.agreed_pricing_mode) is not distinct from row(old.plan_id,old.starts_at,old.ends_at,old.licensed_users,old.billing_months,old.agreed_unit_minor,old.agreed_currency,old.agreed_pricing_mode) then return new;end if;
insert into public.saas_subscription_terms(subscription_id,company_id,product_id,plan_id,term_state,starts_at,ends_at,licensed_users,billing_months,agreed_unit_minor,agreed_currency,agreed_pricing_mode,agreed_total_minor) values(new.id,new.company_id,new.product_id,new.plan_id,new.state,new.starts_at,new.ends_at,new.licensed_users,new.billing_months,new.agreed_unit_minor,new.agreed_currency,new.agreed_pricing_mode,new.agreed_total_minor);return new;end $$;
revoke all on function saas_private.snapshot_term() from public,anon,authenticated;
create trigger snapshot_term after insert or update on public.saas_subscriptions for each row execute function saas_private.snapshot_term();
insert into public.saas_subscription_terms(subscription_id,company_id,product_id,plan_id,term_state,starts_at,ends_at,licensed_users,billing_months,agreed_unit_minor,agreed_currency,agreed_pricing_mode,agreed_total_minor) select id,company_id,product_id,plan_id,state,starts_at,ends_at,licensed_users,billing_months,agreed_unit_minor,agreed_currency,agreed_pricing_mode,agreed_total_minor from public.saas_subscriptions where state in ('active','trial');
create trigger audit_change after insert on public.saas_subscription_terms for each row execute function saas_private.audit_change();
alter table public.saas_invoices add column term_id uuid,add constraint saas_invoice_term_fk foreign key(term_id,subscription_id) references public.saas_subscription_terms(id,subscription_id);
create unique index saas_invoice_one_per_term on public.saas_invoices(term_id) where term_id is not null;
create function saas_private.validate_invoice_term() returns trigger language plpgsql security invoker set search_path='' as $$ declare t public.saas_subscription_terms%rowtype; begin
if TG_OP='UPDATE' then
if old.term_id is distinct from new.term_id then raise exception 'Invoice term cannot be reassigned';end if;
if old.term_id is not null and row(new.subscription_id,new.amount_minor,new.currency,new.invoice_no) is distinct from row(old.subscription_id,old.amount_minor,old.currency,old.invoice_no) then raise exception 'Generated invoice financial terms are immutable';end if;
end if;
if TG_OP='INSERT' and new.status='paid' and new.amount_minor>0 then raise exception 'Record payment against an issued invoice first';end if;
if new.term_id is not null then select * into t from public.saas_subscription_terms where id=new.term_id and subscription_id=new.subscription_id;
if not found or t.term_state<>'active' or t.agreed_total_minor<=0 or t.agreed_total_minor<>new.amount_minor or t.agreed_currency<>new.currency then raise exception 'Invoice must match paid subscription term';end if;end if;return new;end $$;
revoke all on function saas_private.validate_invoice_term() from public,anon,authenticated;
create trigger validate_invoice_term before insert or update on public.saas_invoices for each row execute function saas_private.validate_invoice_term();
create function public.saas_generate_term_invoice(p_term_id uuid,p_due_on date default null) returns jsonb language plpgsql security invoker set search_path='' as $$ declare t public.saas_subscription_terms%rowtype; i public.saas_invoices%rowtype; begin
if (select auth.uid()) is null or coalesce((select auth.jwt()->>'aal'),'')<>'aal2' or not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then raise exception 'Admin MFA required' using errcode='42501';end if;
select * into t from public.saas_subscription_terms where id=p_term_id;
if not found or t.term_state<>'active' or t.agreed_total_minor<=0 or t.agreed_total_minor>9223372036854775807 then raise exception 'No billable subscription term';end if;
insert into public.saas_invoices(subscription_id,term_id,invoice_no,amount_minor,currency,status,due_on) values(t.subscription_id,t.id,'OC-'||to_char(current_date,'YYYYMM')||'-'||upper(replace(t.id::text,'-','')),t.agreed_total_minor::bigint,t.agreed_currency,'draft',coalesce(p_due_on,current_date+7)) on conflict(term_id) where term_id is not null do nothing returning * into i;
if not found then select * into i from public.saas_invoices where term_id=t.id;end if;
return jsonb_build_object('id',i.id,'invoice_no',i.invoice_no,'status',i.status,'amount_minor',i.amount_minor,'currency',i.currency);end $$;
revoke all on function public.saas_generate_term_invoice(uuid,date) from public,anon,authenticated;grant execute on function public.saas_generate_term_invoice(uuid,date) to authenticated;
create function public.saas_renew_subscription(p_subscription_id uuid,p_expected_end timestamptz,p_plan_id uuid,p_users integer,p_months integer) returns jsonb language plpgsql security invoker set search_path='' as $$ declare s public.saas_subscriptions%rowtype; begin
if (select auth.uid()) is null or coalesce((select auth.jwt()->>'aal'),'')<>'aal2' or not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then raise exception 'Admin MFA required' using errcode='42501';end if;
select * into s from public.saas_subscriptions where id=p_subscription_id for update;
if not found or s.ends_at is distinct from p_expected_end then raise exception 'Subscription changed. Reload and try again';end if;
if s.ends_at>now() then raise exception 'Current term is still valid. Renewal is available after expiry';end if;
if not exists(select 1 from public.saas_companies where id=s.company_id and status='active') or not exists(select 1 from public.saas_products where id=s.product_id and active) then raise exception 'Company or product disabled';end if;
update public.saas_subscriptions set plan_id=p_plan_id,licensed_users=p_users,billing_months=p_months,starts_at=now(),state='active' where id=s.id returning * into s;
return jsonb_build_object('id',s.id,'starts_at',s.starts_at,'ends_at',s.ends_at,'amount_minor',s.agreed_total_minor,'currency',s.agreed_currency);end $$;
revoke all on function public.saas_renew_subscription(uuid,timestamptz,uuid,integer,integer) from public,anon,authenticated;grant execute on function public.saas_renew_subscription(uuid,timestamptz,uuid,integer,integer) to authenticated;
create function public.saas_onboard_company(p_name text,p_email text,p_plan_id uuid,p_users integer,p_months integer,p_trial boolean) returns jsonb language plpgsql security invoker set search_path='' as $$ declare c public.saas_companies%rowtype; p public.saas_plans%rowtype; s public.saas_subscriptions%rowtype; t uuid; inv jsonb; begin
if (select auth.uid()) is null or coalesce((select auth.jwt()->>'aal'),'')<>'aal2' or not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then raise exception 'Admin MFA required' using errcode='42501';end if;
if length(trim(coalesce(p_name,''))) not between 1 and 200 or p_users is null or p_months is null or p_trial is null then raise exception 'Invalid onboarding details';end if;
select * into p from public.saas_plans where id=p_plan_id and active;
if not found or not exists(select 1 from public.saas_products where id=p.product_id and active) then raise exception 'Plan or product unavailable';end if;
insert into public.saas_companies(name,contact_email) values(trim(p_name),nullif(trim(p_email),'')) returning * into c;
insert into public.saas_subscriptions(company_id,product_id,plan_id,state,starts_at,ends_at,licensed_users,billing_months) values(c.id,p.product_id,p.id,case when p_trial then 'trial' else 'active' end,now(),now(),p_users,p_months) returning * into s;
if s.state='active' and s.agreed_total_minor>0 then select id into t from public.saas_subscription_terms where subscription_id=s.id order by created_at desc,id desc limit 1;inv:=public.saas_generate_term_invoice(t,null);end if;
return jsonb_build_object('company_id',c.id,'company_code',c.code,'subscription_id',s.id,'ends_at',s.ends_at,'invoice',inv);end $$;
revoke all on function public.saas_onboard_company(text,text,uuid,integer,integer,boolean) from public,anon,authenticated;grant execute on function public.saas_onboard_company(text,text,uuid,integer,integer,boolean) to authenticated;