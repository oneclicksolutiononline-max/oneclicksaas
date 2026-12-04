create table public.saas_staff (
user_id uuid primary key references auth.users(id) on delete cascade,
display_name text not null check(length(trim(display_name)) between 1 and 120),
email text not null check(length(email) between 3 and 254),
role_name text not null check(length(trim(role_name)) between 1 and 80),
enabled boolean not null default false,
must_change_password boolean not null default true,
permissions text[] not null default '{}',
created_at timestamptz not null default now(),
updated_at timestamptz not null default now(),
check(cardinality(permissions)<=40),
check(permissions <@ array['companies.read','companies.create','companies.edit','products.read','plans.read','plans.create','plans.edit','subscriptions.read','subscriptions.create','subscriptions.edit','subscription_terms.read','invoices.read','invoices.create','invoices.edit','payments.read','payments.create','documents.read','documents.create','documents.edit','tickets.read','tickets.create','tickets.edit','usage.read','usage.create','usage.edit']::text[]),
check(not ('companies.create'=any(permissions) or 'companies.edit'=any(permissions)) or 'companies.read'=any(permissions)),
check(not ('plans.create'=any(permissions) or 'plans.edit'=any(permissions)) or ('plans.read'=any(permissions) and 'products.read'=any(permissions))),
check(not ('subscriptions.create'=any(permissions) or 'subscriptions.edit'=any(permissions)) or ('subscriptions.read'=any(permissions) and 'companies.read'=any(permissions) and 'products.read'=any(permissions) and 'plans.read'=any(permissions))),
check(not ('invoices.create'=any(permissions) or 'invoices.edit'=any(permissions)) or ('invoices.read'=any(permissions) and 'subscriptions.read'=any(permissions))),
check(not ('payments.create'=any(permissions)) or ('payments.read'=any(permissions) and 'invoices.read'=any(permissions) and 'invoices.edit'=any(permissions))),
check(not ('documents.create'=any(permissions) or 'documents.edit'=any(permissions)) or ('documents.read'=any(permissions) and 'companies.read'=any(permissions))),
check(not ('tickets.create'=any(permissions) or 'tickets.edit'=any(permissions)) or ('tickets.read'=any(permissions) and 'companies.read'=any(permissions))),
check(not ('usage.create'=any(permissions) or 'usage.edit'=any(permissions)) or ('usage.read'=any(permissions) and 'subscriptions.read'=any(permissions)))
);
create unique index saas_staff_email_unique on public.saas_staff(lower(email));
alter table public.saas_staff enable row level security;
revoke all on public.saas_staff from public,anon,authenticated;
grant select on public.saas_staff to authenticated;
grant select,insert,update on public.saas_staff to service_role;
create policy staff_self_or_super_admin on public.saas_staff for select to authenticated using(user_id=(select auth.uid()) or (exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) and (select auth.jwt()->>'aal')='aal2'));
create function saas_private.staff_permission(p text) returns boolean language sql stable security invoker set search_path='' as $$ select coalesce((select auth.jwt()->>'aal')='aal2',false) and exists(select 1 from public.saas_staff s where s.user_id=(select auth.uid()) and s.enabled and not s.must_change_password and p=any(s.permissions)) $$;
revoke all on function saas_private.staff_permission(text) from public,anon,authenticated;
grant execute on function saas_private.staff_permission(text) to authenticated;
do $$ declare t text; m text; begin
for t,m in select * from (values ('saas_companies','companies'),('saas_products','products'),('saas_plans','plans'),('saas_subscriptions','subscriptions'),('saas_subscription_terms','subscription_terms'),('saas_invoices','invoices'),('saas_payments','payments'),('saas_documents','documents'),('saas_tickets','tickets'),('saas_usage','usage')) as x(t,m) loop
execute format('create policy staff_read on public.%I for select to authenticated using ((select saas_private.staff_permission(%L)))',t,m||'.read');
if m not in ('products','subscription_terms') then
execute format('create policy staff_create on public.%I for insert to authenticated with check ((select saas_private.staff_permission(%L)))',t,m||'.create');
if m<>'payments' then execute format('create policy staff_edit on public.%I for update to authenticated using ((select saas_private.staff_permission(%L))) with check ((select saas_private.staff_permission(%L)))',t,m||'.edit',m||'.edit');end if;
end if;end loop;end $$;
create policy staff_doc_read on storage.objects for select to authenticated using(bucket_id='saas-company-documents' and (select saas_private.staff_permission('documents.read')) and exists(select 1 from public.saas_documents d where d.object_path=storage.objects.name and d.status in ('uploaded','pending')));
create policy staff_doc_upload on storage.objects for insert to authenticated with check(bucket_id='saas-company-documents' and (select saas_private.staff_permission('documents.create')) and exists(select 1 from public.saas_documents d where d.object_path=storage.objects.name and d.status='pending'));
create function public.saas_my_access() returns jsonb language sql stable security invoker set search_path='' as $$
select case when exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then jsonb_build_object('kind','super_admin','enabled',true,'must_change_password',false,'permissions','[]'::jsonb) else coalesce((select jsonb_build_object('kind','staff','enabled',enabled,'must_change_password',must_change_password,'role_name',role_name,'display_name',display_name,'permissions',to_jsonb(permissions)) from public.saas_staff where user_id=(select auth.uid())),'{"kind":"none","enabled":false}'::jsonb) end $$;
revoke all on function public.saas_my_access() from public,anon,authenticated;grant execute on function public.saas_my_access() to authenticated;
create function saas_private.staff_audit() returns trigger language plpgsql security definer set search_path='' as $$ begin insert into public.saas_audit(actor,entity,entity_id,action) values(auth.uid(),'saas_staff',new.user_id,TG_OP);return new;end $$;
revoke all on function saas_private.staff_audit() from public,anon,authenticated;
create trigger staff_audit after insert or update on public.saas_staff for each row execute function saas_private.staff_audit();