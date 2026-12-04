
-- Central provider configuration. No key values are part of this migration.
create table saas_private.ai_config(id int primary key check(id=1),vault_id uuid,enabled boolean not null default false,model text not null default 'claude-haiku-5-5' check(model in ('claude-haiku-5-5','claude-haiku-4-5-20251001','claude-sonnet-5-5')),daily_limit int not null default 5 check(daily_limit between 1 and 30),monthly_limit int not null default 50 check(monthly_limit between 1 and 300),updated_at timestamptz,updated_by uuid);
insert into saas_private.ai_config(id) values(1);
alter table saas_private.ai_config enable row level security;
revoke all on saas_private.ai_config from public,anon,authenticated;
create table saas_private.ai_usage(id uuid primary key default gen_random_uuid(),actor uuid not null,scope text not null check(scope='saas'),operation text not null check(operation='company_extract'),model text not null,created_at timestamptz not null default now(),status text not null default 'reserved' check(status in ('reserved','succeeded','failed','rejected')),input_tokens int not null default 0 check(input_tokens>=0),output_tokens int not null default 0 check(output_tokens>=0));
create index ai_usage_created_idx on saas_private.ai_usage(created_at);
alter table saas_private.ai_usage enable row level security;
revoke all on saas_private.ai_usage from public,anon,authenticated;
create function saas_private.ai_assert_admin(p_actor uuid) returns void language plpgsql security definer set search_path='' as $$begin if p_actor is null or not exists(select 1 from public.saas_admins where user_id=p_actor and enabled) then raise exception 'AI access denied' using errcode='42501';end if;end$$;
revoke all on function saas_private.ai_assert_admin(uuid) from public,anon,authenticated;
create function public.saas_ai_status(p_actor uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare c saas_private.ai_config%rowtype;d timestamptz; m timestamptz;begin
perform saas_private.ai_assert_admin(p_actor);select * into c from saas_private.ai_config where id=1;
d:=date_trunc('day',now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';m:=date_trunc('month',now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
return jsonb_build_object('configured',c.vault_id is not null,'enabled',c.enabled,'model',c.model,'daily_limit',c.daily_limit,'monthly_limit',c.monthly_limit,'updated_at',c.updated_at,'today_attempts',(select count(*) from saas_private.ai_usage where created_at>=d),'month_attempts',(select count(*) from saas_private.ai_usage where created_at>=m),'month_input_tokens',(select coalesce(sum(input_tokens),0) from saas_private.ai_usage where created_at>=m),'month_output_tokens',(select coalesce(sum(output_tokens),0) from saas_private.ai_usage where created_at>=m));end$$;
create function public.saas_ai_configure(p_actor uuid,p_new_key text,p_enabled boolean,p_model text,p_daily int,p_monthly int) returns jsonb language plpgsql security definer set search_path='' as $$
declare c saas_private.ai_config%rowtype;sid uuid;begin
perform saas_private.ai_assert_admin(p_actor);
if p_enabled is null or p_model not in ('claude-haiku-5-5','claude-haiku-4-5-20251001','claude-sonnet-5-5') or p_daily not between 1 and 30 or p_monthly not between 1 and 300 or p_daily>p_monthly then raise exception 'Invalid AI settings';end if;
select * into c from saas_private.ai_config where id=1 for update;sid:=c.vault_id;
if p_new_key is not null then
if length(p_new_key) not between 20 and 512 or p_new_key !~ '^sk-ant-[A-Za-z0-9_-]+$' then raise exception 'Invalid credential format';end if;
if sid is null then sid:=vault.create_secret(p_new_key,'oneclick_claude_api','Central AI provider credential');else perform vault.update_secret(sid,p_new_key,'oneclick_claude_api','Central AI provider credential');end if;
end if;
if p_enabled and sid is null then raise exception 'Configure the provider first';end if;
update saas_private.ai_config set vault_id=sid,enabled=p_enabled,model=p_model,daily_limit=p_daily,monthly_limit=p_monthly,updated_at=now(),updated_by=p_actor where id=1;
return public.saas_ai_status(p_actor);end$$;
-- Only the gateway's runtime role can reserve a bounded request. The secret is never a user-facing response.
create function public.saas_ai_reserve(p_actor uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare c saas_private.ai_config%rowtype;rid uuid;k text;d timestamptz;m timestamptz;begin
perform saas_private.ai_assert_admin(p_actor);
select * into c from saas_private.ai_config where id=1 for update;
if not c.enabled or c.vault_id is null then return jsonb_build_object('status','disabled');end if;
d:=date_trunc('day',now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';m:=date_trunc('month',now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
if (select count(*) from saas_private.ai_usage where created_at>=d)>=c.daily_limit or (select count(*) from saas_private.ai_usage where created_at>=m)>=c.monthly_limit then return jsonb_build_object('status','limit');end if;
if exists(select 1 from saas_private.ai_usage where status='reserved' and created_at>now()-interval '2 minutes') then return jsonb_build_object('status','busy');end if;
select decrypted_secret into k from vault.decrypted_secrets where id=c.vault_id;
if k is null then return jsonb_build_object('status','disabled');end if;
insert into saas_private.ai_usage(actor,scope,operation,model) values(p_actor,'saas','company_extract',c.model) returning id into rid;
return jsonb_build_object('status','ready','request_id',rid,'model',c.model,'provider_key',k);end$$;
create function public.saas_ai_finish(p_request uuid,p_status text,p_input int,p_output int) returns void language plpgsql security definer set search_path='' as $$begin if p_status not in ('succeeded','failed','rejected') or p_input not between 0 and 2000000 or p_output not between 0 and 2000000 then raise exception 'Invalid usage result';end if;update saas_private.ai_usage set status=p_status,input_tokens=p_input,output_tokens=p_output where id=p_request and status='reserved';end$$;
revoke all on function public.saas_ai_status(uuid),public.saas_ai_configure(uuid,text,boolean,text,int,int),public.saas_ai_reserve(uuid),public.saas_ai_finish(uuid,text,int,int) from public,anon,authenticated;
grant execute on function public.saas_ai_status(uuid),public.saas_ai_configure(uuid,text,boolean,text,int,int),public.saas_ai_reserve(uuid),public.saas_ai_finish(uuid,text,int,int) to service_role;
