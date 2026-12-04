-- Staged migration: keep invitation completion distinct from password reset.
alter table public.saas_staff add column if not exists username text, add column if not exists password_set_at timestamptz, add column if not exists welcome_sent_at timestamptz;
update public.saas_staff set password_set_at=updated_at where not must_change_password and password_set_at is null;
alter table public.saas_staff add constraint saas_staff_username_format check(username is null or username ~ '^[a-z0-9._-]{3,32}$');
create unique index saas_staff_username_unique on public.saas_staff(username) where username is not null;
create table if not exists saas_private.username_login_window (bucket text primary key, window_at timestamptz not null, attempts integer not null);
revoke all on saas_private.username_login_window from public,anon,authenticated;
create or replace function public.saas_username_login_rate(p_username text) returns boolean language plpgsql security invoker set search_path='' as $$
declare n integer;
begin
if p_username is null or p_username !~ '^[a-z0-9._-]{3,32}$' then return false; end if;
insert into saas_private.username_login_window as w(bucket,window_at,attempts) values ('global',clock_timestamp(),1) on conflict(bucket) do update set attempts=case when w.window_at<clock_timestamp()-interval '5 minutes' then 1 else w.attempts+1 end,window_at=case when w.window_at<clock_timestamp()-interval '5 minutes' then clock_timestamp() else w.window_at end returning attempts into n;
if n>30 then return false; end if;
delete from saas_private.username_login_window where window_at<clock_timestamp()-interval '1 hour' and bucket<>'global';
insert into saas_private.username_login_window as w(bucket,window_at,attempts) values ('user:'||p_username,clock_timestamp(),1) on conflict(bucket) do update set attempts=case when w.window_at<clock_timestamp()-interval '5 minutes' then 1 else w.attempts+1 end,window_at=case when w.window_at<clock_timestamp()-interval '5 minutes' then clock_timestamp() else w.window_at end returning attempts into n;
return n<=10;
end $$;
revoke all on function public.saas_username_login_rate(text) from public,anon,authenticated;
grant usage on schema saas_private to service_role;
grant select,insert,update,delete on saas_private.username_login_window to service_role;
grant execute on function public.saas_username_login_rate(text) to service_role;

alter table saas_private.username_login_window enable row level security;
