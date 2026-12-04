-- B2B INR full-term taxable service invoices. Issuer review is mandatory.
alter table public.saas_invoices add column billing_document_id uuid unique references public.saas_billing_drafts(id),add column issued_at timestamptz,add column reviewed_by uuid references auth.users(id);
alter table public.saas_invoices add constraint tax_issue_fields check(billing_document_id is null or (term_id is not null and issued_at is not null and reviewed_by is not null and status in ('issued','paid')));
revoke insert,update on public.saas_invoices from authenticated;
grant insert(subscription_id,invoice_no,amount_minor,currency,status,due_on,term_id),update(subscription_id,invoice_no,amount_minor,currency,status,due_on,term_id) on public.saas_invoices to authenticated;
create table saas_private.tax_invoice_counters(fy text primary key, last_no integer not null check(last_no between 1 and 999999));
alter table saas_private.tax_invoice_counters enable row level security;
revoke all on saas_private.tax_invoice_counters from public,anon,authenticated;
create or replace function saas_private.validate_invoice_term() returns trigger language plpgsql set search_path='' as $$
declare t public.saas_subscription_terms%rowtype; d public.saas_billing_drafts%rowtype;
begin
if tg_op='UPDATE' then
if old.term_id is distinct from new.term_id then raise exception 'Invoice term cannot be reassigned';end if;
if old.billing_document_id is not null and row(new.subscription_id,new.amount_minor,new.currency,new.invoice_no,new.billing_document_id,new.issued_at,new.reviewed_by,new.due_on) is distinct from row(old.subscription_id,old.amount_minor,old.currency,old.invoice_no,old.billing_document_id,old.issued_at,old.reviewed_by,old.due_on) then raise exception 'Issued invoice is immutable';end if;
if old.term_id is not null and old.billing_document_id is null and new.billing_document_id is null and row(new.subscription_id,new.amount_minor,new.currency,new.invoice_no) is distinct from row(old.subscription_id,old.amount_minor,old.currency,old.invoice_no) then raise exception 'Generated invoice financial terms are immutable';end if;
if old.status<>'draft' and new.status='draft' then raise exception 'Cannot revert issued invoice to draft';end if;
end if;
if new.status in ('issued','paid') and new.billing_document_id is null then raise exception 'Issue from a reviewed GST billing document';end if;
if tg_op='INSERT' and new.status='paid' and new.amount_minor>0 then raise exception 'Record payment first';end if;
if new.term_id is not null then select * into t from public.saas_subscription_terms where id=new.term_id and subscription_id=new.subscription_id;
if not found or t.term_state<>'active' or t.agreed_total_minor<=0 or t.agreed_currency<>new.currency then raise exception 'Invoice must match paid subscription term';end if;
if new.billing_document_id is null then if t.agreed_total_minor<>new.amount_minor then raise exception 'Draft must match subscription term';end if;
else select * into d from public.saas_billing_drafts where id=new.billing_document_id;
if not found or d.subscription_id<>new.subscription_id or d.company_id<>t.company_id or d.subtotal_minor<>t.agreed_total_minor or d.total_minor<>new.amount_minor or d.currency<>new.currency then raise exception 'Tax invoice snapshot must match term';end if;end if;end if;return new;end $$;
create or replace function saas_private.issue_tax_invoice(p_document uuid,p_term uuid,p_reviewed boolean) returns uuid language plpgsql security definer set search_path='' as $$
declare d public.saas_billing_drafts%rowtype;t public.saas_subscription_terms%rowtype;i public.saas_invoices%rowtype; n integer;fy text;dt date;number text;v_tax numeric;id_out uuid;
begin
if coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
if p_reviewed is distinct from true then raise exception 'Review GST registration, tax rate, place of supply, signature and e-invoice applicability first';end if;
select * into d from public.saas_billing_drafts where id=p_document for update;
if not found or (d.kind='proforma' and d.submitted_at is null) then raise exception 'Submit proforma or select tax draft first';end if;
select * into i from public.saas_invoices where billing_document_id=d.id;if found then return i.id;end if;
select * into t from public.saas_subscription_terms where id=p_term and subscription_id=d.subscription_id and company_id=d.company_id and term_state='active' for update;
if not found or t.agreed_currency<>'INR' or d.currency<>'INR' or t.agreed_total_minor<>d.subtotal_minor or t.billing_months<>d.billing_months or t.licensed_users<>d.licensed_users or t.agreed_unit_minor<>d.unit_minor or t.agreed_pricing_mode<>d.pricing_mode then raise exception 'Select the matching paid subscription term';end if;
if not exists(select 1 from public.saas_companies c where c.id=d.company_id and c.status='active') then raise exception 'Company not active';end if;
if coalesce(d.issuer->>'gstin','') !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$' or coalesce(d.recipient->>'gstin','') !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$' or length(trim(coalesce(d.issuer->>'address','')))=0 or length(trim(coalesce(d.recipient->>'address','')))=0 or length(trim(coalesce(d.issuer->>'legal_name','')))=0 or length(trim(coalesce(d.recipient->>'name','')))=0 then raise exception 'Registered B2B supplier and recipient GST details required';end if;
if d.sac !~ '^[0-9]{4,8}$' or length(trim(d.place_of_supply))=0 or d.gst_rate<=0 or d.tax_mode not in ('igst','cgst_sgst') or d.total_minor<=0 or d.total_minor>100000000000 or trunc(d.total_minor)<>d.total_minor then raise exception 'Review taxable service and amount';end if;
v_tax:=case when d.tax_mode='cgst_sgst' then 2*round(d.subtotal_minor*d.gst_rate/200) else round(d.subtotal_minor*d.gst_rate/100) end;
if d.tax_minor<>v_tax or d.total_minor<>d.subtotal_minor+v_tax then raise exception 'Tax computation mismatch';end if;
if exists(select 1 from public.saas_invoices x where x.subscription_id=d.subscription_id and x.term_id is null and x.status<>'void') then raise exception 'Resolve any legacy unallocated invoice before issuing';end if;
select * into i from public.saas_invoices where term_id=t.id for update;
if found and (i.status<>'draft' or i.billing_document_id is not null) then raise exception 'Subscription term already invoiced';end if;
dt:=(now() at time zone 'Asia/Kolkata')::date;fy:=to_char(case when extract(month from dt)<4 then dt-interval '1 year' else dt::timestamp end,'YY')||to_char(case when extract(month from dt)<4 then dt::timestamp else dt+interval '1 year' end,'YY');
insert into saas_private.tax_invoice_counters as c(fy,last_no) values(fy,1) on conflict on constraint tax_invoice_counters_pkey do update set last_no=c.last_no+1 returning last_no into n;
number:='OC-'||fy||'-'||lpad(n::text,6,'0');
if i.id is null then insert into public.saas_invoices(subscription_id,term_id,invoice_no,amount_minor,currency,status,due_on,billing_document_id,issued_at,reviewed_by) values(t.subscription_id,t.id,number,d.total_minor::bigint,'INR','issued',dt+7,d.id,now(),auth.uid()) returning id into id_out;
else update public.saas_invoices set invoice_no=number,amount_minor=d.total_minor::bigint,status='issued',due_on=dt+7,billing_document_id=d.id,issued_at=now(),reviewed_by=auth.uid() where id=i.id returning id into id_out;end if;
return id_out;end $$;
revoke all on function saas_private.issue_tax_invoice(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function saas_private.issue_tax_invoice(uuid,uuid,boolean) to authenticated;
create function public.saas_issue_tax_invoice(p_document uuid,p_term uuid,p_reviewed boolean) returns uuid language sql security invoker set search_path='' as $$select saas_private.issue_tax_invoice(p_document,p_term,p_reviewed)$$;
revoke all on function public.saas_issue_tax_invoice(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.saas_issue_tax_invoice(uuid,uuid,boolean) to authenticated;
-- Receivables exclude unissued drafts.
create or replace view public.saas_invoice_balances with(security_invoker=true) as
select i.id,i.invoice_no,i.subscription_id,i.currency,i.amount_minor,coalesce(sum(p.amount_minor),0) as paid_minor,i.amount_minor::numeric-coalesce(sum(p.amount_minor),0) as balance_minor,case when i.status='void' then 'void' when coalesce(sum(p.amount_minor),0)>=i.amount_minor then 'paid' when coalesce(sum(p.amount_minor),0)>0 then 'partial' when i.due_on<current_date then 'overdue' else i.status end as payment_state,i.due_on from public.saas_invoices i left join public.saas_payments p on p.invoice_id=i.id where i.status<>'draft' group by i.id;
-- Payment reference de-duplication for non-cash electronic payments.
create unique index saas_payment_electronic_ref_unique on public.saas_payments(method,lower(trim(reference))) where method in ('bank_transfer','upi','card');
create function public.saas_client_ledger(p_company uuid) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;begin
if coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
if not exists(select 1 from public.saas_companies c where c.id=p_company) then raise exception 'Company unavailable';end if;
with entries as (
select i.id as entry_id,coalesce(i.issued_at,i.created_at) as occurred_at, 'Invoice'::text as kind,i.invoice_no as reference,i.id as invoice_id,i.currency,i.amount_minor::numeric as debit_minor,0::numeric as credit_minor from public.saas_invoices i join public.saas_subscriptions s on s.id=i.subscription_id where s.company_id=p_company and i.status in ('issued','paid')
union all select p.id,p.paid_at,'Payment',p.reference,i.id,p.currency,0::numeric,p.amount_minor::numeric from public.saas_payments p join public.saas_invoices i on i.id=p.invoice_id join public.saas_subscriptions s on s.id=i.subscription_id where s.company_id=p_company and i.status in ('issued','paid')
),ordered as(select *,sum(debit_minor-credit_minor) over(partition by currency order by occurred_at,case when kind='Invoice' then 0 else 1 end,entry_id rows unbounded preceding) as balance_minor from entries), totals as(select currency,sum(debit_minor) invoiced_minor,sum(credit_minor) received_minor,sum(debit_minor-credit_minor) outstanding_minor from entries group by currency)
select jsonb_build_object('entries',coalesce((select jsonb_agg(to_jsonb(o) order by occurred_at,case when kind='Invoice' then 0 else 1 end,entry_id) from ordered o),'[]'::jsonb),'totals',coalesce((select jsonb_agg(to_jsonb(t) order by currency) from totals t),'[]'::jsonb)) into result;return result;end $$;
revoke all on function public.saas_client_ledger(uuid) from public,anon,authenticated;
grant execute on function public.saas_client_ledger(uuid) to authenticated;
