-- Staff use verified email/password authentication; super-admin MFA remains mandatory.
create or replace function saas_private.live_staff_session() returns boolean language sql stable security definer set search_path='' as $$
select exists(select 1 from auth.sessions s join public.saas_staff m on m.user_id=s.user_id join auth.users u on u.id=s.user_id
where s.id::text=auth.jwt()->>'session_id' and s.user_id=(select auth.uid()) and auth.jwt()->>'aal' in ('aal1','aal2') and s.aal in ('aal1','aal2') and s.created_at>=m.access_after and s.created_at>now()-interval '30 days' and (s.not_after is null or s.not_after>now()) and m.enabled and u.email_confirmed_at is not null and lower(u.email)=lower(m.email)
and not exists(select 1 from public.saas_admins a where a.user_id=s.user_id and a.enabled))
$$;
create or replace function saas_private.staff_permission(p text) returns boolean language sql stable set search_path='' as $$
select (select saas_private.live_staff_session()) and exists(select 1 from public.saas_staff s where s.user_id=(select auth.uid()) and s.enabled and not s.must_change_password and p=any(s.permissions))
$$;
alter policy require_mfa on public.saas_companies using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
alter policy require_mfa on public.saas_products using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
alter policy require_mfa on public.saas_plans using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
alter policy require_mfa on public.saas_subscriptions using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
alter policy require_mfa on public.saas_invoices using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
alter policy require_mfa on public.saas_tickets using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
alter policy require_mfa on public.saas_usage using (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session())) with check (((select auth.jwt()->>'aal')='aal2') or (select saas_private.live_staff_session()));
-- Audit, license credentials, issuer, tax/registration files and user management policies unchanged.
