create function saas_private.live_staff_session() returns boolean language sql stable security definer set search_path='' as $$ select exists(select 1 from auth.sessions s where s.id::text=auth.jwt()->>'session_id' and s.user_id=(select auth.uid()) and s.aal='aal2' and (s.not_after is null or s.not_after>now())) $$;
revoke all on function saas_private.live_staff_session() from public,anon,authenticated;grant execute on function saas_private.live_staff_session() to authenticated;
create or replace function saas_private.staff_permission(p text) returns boolean language sql stable security invoker set search_path='' as $$ select coalesce((select auth.jwt()->>'aal')='aal2',false) and (select saas_private.live_staff_session()) and exists(select 1 from public.saas_staff s where s.user_id=(select auth.uid()) and s.enabled and not s.must_change_password and p=any(s.permissions)) $$;
create table saas_private.staff_action_limits(actor uuid not null,window_start timestamptz not null,action_count integer not null default 1,primary key(actor,window_start));
revoke all on saas_private.staff_action_limits from public,anon,authenticated;
create function saas_private.staff_rate(p_actor uuid) returns boolean language plpgsql security definer set search_path='' as $$ declare n integer; w timestamptz:=date_trunc('minute',now());begin
delete from saas_private.staff_action_limits where window_start<now()-interval '1 hour';
insert into saas_private.staff_action_limits(actor,window_start) values(p_actor,w) on conflict(actor,window_start) do update set action_count=saas_private.staff_action_limits.action_count+1 returning action_count into n;
return n<=10;end $$;
revoke all on function saas_private.staff_rate(uuid) from public,anon,authenticated;
grant usage on schema saas_private to service_role;
grant execute on function saas_private.staff_rate(uuid) to service_role;
create function public.saas_staff_rate(p_actor uuid) returns boolean language sql security invoker set search_path='' as $$ select saas_private.staff_rate(p_actor) $$;
revoke all on function public.saas_staff_rate(uuid) from public,anon,authenticated;grant execute on function public.saas_staff_rate(uuid) to service_role;