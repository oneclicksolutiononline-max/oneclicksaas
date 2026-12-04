-- HR product onboarding address only; no SaaS Auth identity or SaaS privileges created.
alter table public.saas_companies add column admin_account_email text;
alter table public.saas_companies add constraint saas_companies_hr_admin_email_format check(admin_account_email is null or (length(admin_account_email)<=254 and admin_account_email=lower(trim(admin_account_email)) and admin_account_email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'));
create unique index saas_companies_hr_admin_email_unique on public.saas_companies(admin_account_email) where admin_account_email is not null;
create or replace function saas_private.guard_hr_admin_email() returns trigger language plpgsql security definer set search_path='' as $$
begin
if tg_op='UPDATE' then if new.admin_account_email is not distinct from old.admin_account_email then return new;end if;end if;
if tg_op='INSERT' and new.admin_account_email is null then return new;end if;
if (select auth.uid()) is not null and (coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled)) then raise exception 'Super Admin required to change HR admin email' using errcode='42501';end if;
if new.admin_account_email is null then if tg_op='UPDATE' and exists(select 1 from public.saas_subscriptions s where s.company_id=new.id) then raise exception 'HR admin email required for subscribed company';end if;return new;end if;
new.admin_account_email=lower(trim(new.admin_account_email));
perform pg_advisory_xact_lock(hashtextextended(new.admin_account_email,0));
if exists(select 1 from public.saas_staff s where lower(s.email)=new.admin_account_email) or exists(select 1 from public.saas_admins a join auth.users u on u.id=a.user_id where lower(u.email)=new.admin_account_email) then raise exception 'Use a separate HR client email, not a SaaS account email';end if;
return new;end $$;
revoke all on function saas_private.guard_hr_admin_email() from public,anon,authenticated;
create trigger guard_hr_admin_email before insert or update of admin_account_email on public.saas_companies for each row execute function saas_private.guard_hr_admin_email();
create or replace function saas_private.guard_internal_hr_email() returns trigger language plpgsql security definer set search_path='' as $$
declare e text;begin
if tg_table_name='saas_staff' then e=lower(trim(new.email));else select lower(trim(u.email)) into e from auth.users u where u.id=new.user_id;end if;
if e is not null then perform pg_advisory_xact_lock(hashtextextended(e,0));if exists(select 1 from public.saas_companies c where c.admin_account_email=e) then raise exception 'HR client admin email cannot be assigned a SaaS role';end if;end if;return new;end $$;
revoke all on function saas_private.guard_internal_hr_email() from public,anon,authenticated;
create trigger guard_staff_hr_email before insert or update of email on public.saas_staff for each row execute function saas_private.guard_internal_hr_email();
create trigger guard_super_admin_hr_email before insert or update of user_id on public.saas_admins for each row execute function saas_private.guard_internal_hr_email();
create or replace function public.saas_save_company_profile(p_company_id uuid,p_profile jsonb) returns uuid language plpgsql security invoker set search_path='' as $$
declare c uuid;e text;begin
if not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) or coalesce(auth.jwt()->>'aal','')<>'aal2' then raise exception 'Super Admin MFA required' using errcode='42501';end if;
if length(trim(coalesce(p_profile->>'name',''))) not between 1 and 200 then raise exception 'Company name required';end if;
e=lower(trim(coalesce(p_profile->>'admin_account_email','')));
if e='' or length(e)>254 or e !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then raise exception 'Valid HR Admin Account Email required';end if;
if p_company_id is null then insert into public.saas_companies(name,admin_account_email) values(trim(p_profile->>'name'),e) returning id into c;else c:=p_company_id;end if;
update public.saas_companies set name=trim(p_profile->>'name'),legal_name=nullif(trim(p_profile->>'legal_name'),''),contact_person=nullif(trim(p_profile->>'contact_person'),''),company_email=nullif(trim(p_profile->>'company_email'),''),admin_account_email=e,phone=nullif(trim(p_profile->>'phone'),''),whatsapp_number=nullif(trim(p_profile->>'whatsapp_number'),''),address=nullif(trim(p_profile->>'address'),''),tax_id=nullif(upper(trim(p_profile->>'tax_id')),'') where id=c;
if not found then raise exception 'Company not found';end if;
insert into public.saas_company_registration(company_id,pan,udyam) values(c,nullif(upper(trim(p_profile->>'pan')),''),nullif(upper(trim(p_profile->>'udyam')),'')) on conflict(company_id) do update set pan=excluded.pan,udyam=excluded.udyam,updated_at=now();return c;end $$;
create or replace function saas_private.require_hr_admin_for_subscription() returns trigger language plpgsql set search_path='' as $$begin
if not exists(select 1 from public.saas_companies c where c.id=new.company_id and c.admin_account_email is not null) then raise exception 'Set HR Admin Account Email in Company Profile before creating a subscription';end if;return new;end$$;
revoke all on function saas_private.require_hr_admin_for_subscription() from public,anon,authenticated;
create trigger require_hr_admin_for_subscription before insert or update of company_id on public.saas_subscriptions for each row execute function saas_private.require_hr_admin_for_subscription();
-- Legacy quick-onboarding RPC uses p_email as HR admin email, not billing email.
CREATE OR REPLACE FUNCTION public.saas_onboard_company(p_name text, p_email text, p_plan_id uuid, p_users integer, p_months integer, p_trial boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$ declare c public.saas_companies%rowtype; p public.saas_plans%rowtype; s public.saas_subscriptions%rowtype; t uuid; inv jsonb; begin
if (select auth.uid()) is null or coalesce((select auth.jwt()->>'aal'),'')<>'aal2' or not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then raise exception 'Admin MFA required' using errcode='42501';end if;
if length(trim(coalesce(p_name,''))) not between 1 and 200 or p_users is null or p_months is null or p_trial is null then raise exception 'Invalid onboarding details';end if;
select * into p from public.saas_plans where id=p_plan_id and active;
if not found or not exists(select 1 from public.saas_products where id=p.product_id and active) then raise exception 'Plan or product unavailable';end if;
insert into public.saas_companies(name,admin_account_email) values(trim(p_name),nullif(lower(trim(p_email)),'')) returning * into c;
insert into public.saas_subscriptions(company_id,product_id,plan_id,state,starts_at,ends_at,licensed_users,billing_months) values(c.id,p.product_id,p.id,case when p_trial then 'trial' else 'active' end,now(),now(),p_users,p_months) returning * into s;
if s.state='active' and s.agreed_total_minor>0 then select id into t from public.saas_subscription_terms where subscription_id=s.id order by created_at desc,id desc limit 1;inv:=public.saas_generate_term_invoice(t,null);end if;
return jsonb_build_object('company_id',c.id,'company_code',c.code,'subscription_id',s.id,'ends_at',s.ends_at,'invoice',inv);end $function$
;
