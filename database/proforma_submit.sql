alter table public.saas_billing_drafts add column document_no text unique,add column submitted_at timestamptz,add constraint saas_billing_submit_guard check((submitted_at is null and document_no is null) or (kind='proforma' and submitted_at is not null and document_no is not null));
create sequence saas_private.proforma_number_seq;
revoke all on sequence saas_private.proforma_number_seq from public,anon,authenticated;
create function saas_private.submit_proforma(p_id uuid) returns text language plpgsql security definer set search_path='' as $$ declare d public.saas_billing_drafts%rowtype;n text;begin
if (select auth.uid()) is null or coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins where user_id=(select auth.uid()) and enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
select * into d from public.saas_billing_drafts where id=p_id for update;if not found or d.kind<>'proforma' then raise exception 'Only proforma documents may be submitted here';end if;
if d.document_no is not null then return d.document_no;end if;
if not exists(select 1 from public.saas_companies where id=d.company_id and status<>'archived') then raise exception 'Company archived';end if;
n:='PF-'||to_char(now() at time zone 'Asia/Kolkata','YYYY')||'-'||lpad(nextval('saas_private.proforma_number_seq'::regclass)::text,6,'0');
update public.saas_billing_drafts set document_no=n,submitted_at=now() where id=d.id;return n;end $$;
revoke all on function saas_private.submit_proforma(uuid) from public,anon,authenticated;grant execute on function saas_private.submit_proforma(uuid) to authenticated;
create function public.saas_submit_proforma(p_id uuid) returns text language sql security invoker set search_path='' as $$ select saas_private.submit_proforma(p_id) $$;
revoke all on function public.saas_submit_proforma(uuid) from public,anon,authenticated;grant execute on function public.saas_submit_proforma(uuid) to authenticated;
create trigger audit_billing_submit after update on public.saas_billing_drafts for each row execute function saas_private.audit_change();
