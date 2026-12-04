alter table public.saas_companies add column contact_person text check(length(contact_person)<=120),add column whatsapp_number text check(length(whatsapp_number)<=32),add column company_email text check(length(company_email)<=254);
alter table public.saas_plans add column trial_user_limit integer check(trial_user_limit between 1 and employee_limit);
alter table public.saas_subscriptions add column trial_days_override integer check(trial_days_override between 1 and 90);
create function saas_private.trial_guard() returns trigger language plpgsql security invoker set search_path='' as $$ declare p public.saas_plans%rowtype;begin
if new.state='trial' then select * into p from public.saas_plans where id=new.plan_id;
if new.licensed_users>coalesce(p.trial_user_limit,p.employee_limit) then raise exception 'Trial user limit exceeded';end if;
if new.trial_days_override is not null then if new.trial_days_override>p.trial_days then raise exception 'Trial duration exceeds plan allowance';end if;new.ends_at=new.starts_at+make_interval(days=>new.trial_days_override);end if;
end if;return new;end $$;
revoke all on function saas_private.trial_guard() from public,anon,authenticated;
create trigger zz_trial_guard before insert or update on public.saas_subscriptions for each row execute function saas_private.trial_guard();
alter table public.saas_documents drop constraint saas_documents_category_check;
alter table public.saas_documents add constraint saas_documents_category_check check(category in ('agreement','registration','tax','other','gst','udyam','pan'));
create policy restrict_sensitive_company_docs on public.saas_documents as restrictive for all to authenticated using(category not in ('gst','udyam','pan','tax','registration') or (exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) and (select auth.jwt()->>'aal')='aal2')) with check(category not in ('gst','udyam','pan','tax','registration') or (exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) and (select auth.jwt()->>'aal')='aal2'));
create table public.saas_company_registration(company_id uuid primary key references public.saas_companies(id),pan text check(pan is null or pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),udyam text check(length(udyam)<=40),updated_at timestamptz not null default now());
alter table public.saas_company_registration enable row level security;
revoke all on public.saas_company_registration from public,anon,authenticated;
grant select,insert,update on public.saas_company_registration to authenticated;
create policy super_admin_only on public.saas_company_registration for all to authenticated using(exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) and (select auth.jwt()->>'aal')='aal2') with check(exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) and (select auth.jwt()->>'aal')='aal2');
create function public.saas_save_company_profile(p_company_id uuid,p_profile jsonb) returns uuid language plpgsql security invoker set search_path='' as $$ declare c uuid;begin
if not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) or coalesce(auth.jwt()->>'aal','')<>'aal2' then raise exception 'Super Admin MFA required' using errcode='42501';end if;
if length(trim(coalesce(p_profile->>'name',''))) not between 1 and 200 then raise exception 'Company name required';end if;
if p_company_id is null then insert into public.saas_companies(name) values(trim(p_profile->>'name')) returning id into c;else c:=p_company_id;end if;
update public.saas_companies set name=trim(p_profile->>'name'),legal_name=nullif(trim(p_profile->>'legal_name'),''),contact_person=nullif(trim(p_profile->>'contact_person'),''),contact_email=nullif(trim(p_profile->>'contact_email'),''),company_email=nullif(trim(p_profile->>'company_email'),''),phone=nullif(trim(p_profile->>'phone'),''),whatsapp_number=nullif(trim(p_profile->>'whatsapp_number'),''),address=nullif(trim(p_profile->>'address'),''),tax_id=nullif(upper(trim(p_profile->>'tax_id')),'') where id=c;
if not found then raise exception 'Company not found';end if;
insert into public.saas_company_registration(company_id,pan,udyam) values(c,nullif(upper(trim(p_profile->>'pan')),''),nullif(upper(trim(p_profile->>'udyam')),'')) on conflict(company_id) do update set pan=excluded.pan,udyam=excluded.udyam,updated_at=now();return c;end $$;
revoke all on function public.saas_save_company_profile(uuid,jsonb) from public,anon,authenticated;grant execute on function public.saas_save_company_profile(uuid,jsonb) to authenticated;
create function public.saas_onboard_profile(p_profile jsonb,p_plan_id uuid,p_users integer,p_months integer,p_trial boolean,p_trial_days integer default null) returns jsonb language plpgsql security invoker set search_path='' as $$ declare c uuid;p public.saas_plans%rowtype;s public.saas_subscriptions%rowtype;cc text;begin
if not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) or coalesce(auth.jwt()->>'aal','')<>'aal2' then raise exception 'Super Admin MFA required' using errcode='42501';end if;
select * into p from public.saas_plans where id=p_plan_id and active;if not found or not exists(select 1 from public.saas_products where id=p.product_id and active) then raise exception 'Plan unavailable';end if;
c:=public.saas_save_company_profile(null,p_profile);
insert into public.saas_subscriptions(company_id,product_id,plan_id,state,starts_at,ends_at,licensed_users,billing_months,trial_days_override) values(c,p.product_id,p.id,case when p_trial then 'trial' else 'active' end,now(),now(),p_users,p_months,case when p_trial then p_trial_days else null end) returning * into s;
select code into cc from public.saas_companies where id=c;return jsonb_build_object('company_id',c,'company_code',cc,'subscription_id',s.id,'ends_at',s.ends_at);end $$;
revoke all on function public.saas_onboard_profile(jsonb,uuid,integer,integer,boolean,integer) from public,anon,authenticated;grant execute on function public.saas_onboard_profile(jsonb,uuid,integer,integer,boolean,integer) to authenticated;
create view public.saas_trial_alerts with(security_invoker=true) as select s.id,c.code as company_code,c.name as company_name,coalesce(c.company_email,c.contact_email) as email,s.licensed_users,s.ends_at,case when s.ends_at<=now() then 'expired' when s.ends_at<=now()+interval '1 day' then 'due_today_or_tomorrow' when s.ends_at<=now()+interval '3 days' then 'due_within_3_days' else 'due_within_7_days' end as alert_state from public.saas_subscriptions s join public.saas_companies c on c.id=s.company_id where s.state='trial' and c.status='active' and s.ends_at<=now()+interval '7 days';
revoke all on public.saas_trial_alerts from public,anon,authenticated;grant select on public.saas_trial_alerts to authenticated;
