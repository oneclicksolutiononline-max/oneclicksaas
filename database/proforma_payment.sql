-- A submitted proforma has a single term and a stable opaque payment link.
alter table public.saas_billing_drafts add column payment_token uuid unique,add column payment_term_id uuid references public.saas_subscription_terms(id),add column payment_received_at timestamptz,add column payment_record_id uuid unique references public.saas_payments(id),add column payment_cancelled_at timestamptz;
alter table public.saas_billing_drafts add constraint proforma_payment_state check((payment_token is null and payment_term_id is null and payment_received_at is null and payment_record_id is null and payment_cancelled_at is null) or (kind='proforma' and submitted_at is not null and payment_token is not null and payment_term_id is not null and (payment_received_at is null)=(payment_record_id is null) and not(payment_received_at is not null and payment_cancelled_at is not null)));
create unique index saas_one_active_proforma_per_term on public.saas_billing_drafts(payment_term_id) where payment_token is not null and payment_cancelled_at is null;
-- Only the reviewed super-admin flow is permitted to set collection state.
create function saas_private.prepare_proforma_payment(p_document uuid,p_term uuid) returns text language plpgsql security definer set search_path='' as $$
declare d public.saas_billing_drafts%rowtype;t public.saas_subscription_terms%rowtype;n text;begin
if coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
select * into d from public.saas_billing_drafts where id=p_document for update;
if not found or d.kind<>'proforma' or d.total_minor<=0 or d.total_minor>100000000000 or trunc(d.total_minor)<>d.total_minor then raise exception 'Valid positive proforma required';end if;
if d.payment_token is not null then if d.payment_term_id<>p_term then raise exception 'Proforma already allocated';end if;return d.document_no;end if;
select * into t from public.saas_subscription_terms where id=p_term and subscription_id=d.subscription_id and company_id=d.company_id and term_state='active' for update;
if not found or t.agreed_currency<>'INR' or d.currency<>'INR' or t.agreed_total_minor<>d.subtotal_minor or t.billing_months<>d.billing_months or t.licensed_users<>d.licensed_users or t.agreed_unit_minor<>d.unit_minor or t.agreed_pricing_mode<>d.pricing_mode then raise exception 'Select matching paid subscription term';end if;
if exists(select 1 from public.saas_invoices i where i.term_id=t.id and i.status<>'draft') then raise exception 'Term already invoiced';end if;
if not exists(select 1 from public.saas_companies c where c.id=d.company_id and c.status='active') then raise exception 'Company not active';end if;
n:=saas_private.submit_proforma(p_document);
update public.saas_billing_drafts set payment_token=gen_random_uuid(),payment_term_id=t.id where id=d.id;
return n;end$$;
revoke all on function saas_private.prepare_proforma_payment(uuid,uuid) from public,anon,authenticated;
grant execute on function saas_private.prepare_proforma_payment(uuid,uuid) to authenticated;
create function public.saas_prepare_proforma_payment(p_document uuid,p_term uuid) returns text language sql security invoker set search_path='' as $$select saas_private.prepare_proforma_payment(p_document,p_term)$$;
revoke all on function public.saas_prepare_proforma_payment(uuid,uuid) from public,anon,authenticated;grant execute on function public.saas_prepare_proforma_payment(uuid,uuid) to authenticated;
-- Token-only lookup deliberately exposes no company identity, user data or billing documents.
create function public.saas_payment_link_lookup(p_token uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare d public.saas_billing_drafts%rowtype;i public.saas_issuer_profile%rowtype;begin
select * into d from public.saas_billing_drafts where payment_token=p_token and kind='proforma' and submitted_at is not null;
if not found then return jsonb_build_object('status','unavailable');end if;
if d.payment_received_at is not null then return jsonb_build_object('status','received','document_no',d.document_no);end if;
if d.payment_cancelled_at is not null or not exists(select 1 from public.saas_companies c where c.id=d.company_id and c.status='active') or exists(select 1 from public.saas_invoices x where x.term_id=d.payment_term_id and x.status<>'draft') then return jsonb_build_object('status','closed','document_no',d.document_no);end if;
select * into i from public.saas_issuer_profile where id=1;
return jsonb_build_object('status','pending','document_no',d.document_no,'amount_minor',d.total_minor,'currency',d.currency,'payee',i.legal_name,'upi_id',case when i.upi_id ~ '^[A-Za-z0-9._-]{1,128}@[A-Za-z0-9.-]{2,80}$' then i.upi_id else null end);
end$$;
revoke all on function public.saas_payment_link_lookup(uuid) from public,anon,authenticated;
grant execute on function public.saas_payment_link_lookup(uuid) to anon,authenticated;
-- Record a payment already independently confirmed by the operator, not a charge.
create function saas_private.confirm_proforma_received(p_document uuid,p_amount bigint,p_reference text,p_method text,p_paid_at timestamptz,p_reviewed boolean) returns jsonb language plpgsql security definer set search_path='' as $$
declare d public.saas_billing_drafts%rowtype;inv uuid;receipt uuid;existing public.saas_payments%rowtype;begin
if coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
select * into d from public.saas_billing_drafts where id=p_document for update;
if not found or d.payment_token is null or d.payment_cancelled_at is not null then raise exception 'Active proforma required';end if;
if p_amount is distinct from d.total_minor::bigint or p_amount<=0 or p_method not in ('bank_transfer','upi','card','cash','other') or length(trim(coalesce(p_reference,''))) not between 1 and 160 or p_paid_at is null or p_paid_at>now()+interval '1 minute' or p_paid_at<d.submitted_at then raise exception 'Exact amount, valid reference and payment date required';end if;
if d.payment_record_id is not null then select * into existing from public.saas_payments where id=d.payment_record_id;if existing.amount_minor=p_amount and existing.reference=trim(p_reference) and existing.method=p_method then return jsonb_build_object('invoice_id',existing.invoice_id,'payment_id',existing.id,'already_recorded',true);end if;raise exception 'Payment already recorded for this proforma';end if;
if p_reviewed is distinct from true then raise exception 'Verify bank receipt and GST compliance before recording';end if;
inv:=saas_private.issue_tax_invoice(d.id,d.payment_term_id,true);
if exists(select 1 from public.saas_payments x where x.invoice_id=inv) then raise exception 'Invoice already has recorded payments; reconcile separately';end if;
insert into public.saas_payments(invoice_id,amount_minor,currency,method,reference,paid_at,notes) values(inv,p_amount,d.currency,p_method,trim(p_reference),p_paid_at,'Manually verified against proforma '||d.document_no) returning id into receipt;
update public.saas_invoices set status='paid' where id=inv;
update public.saas_billing_drafts set payment_received_at=now(),payment_record_id=receipt where id=d.id;
return jsonb_build_object('invoice_id',inv,'payment_id',receipt,'already_recorded',false);end$$;
revoke all on function saas_private.confirm_proforma_received(uuid,bigint,text,text,timestamptz,boolean) from public,anon,authenticated;grant execute on function saas_private.confirm_proforma_received(uuid,bigint,text,text,timestamptz,boolean) to authenticated;
create function public.saas_confirm_proforma_received(p_document uuid,p_amount bigint,p_reference text,p_method text,p_paid_at timestamptz,p_reviewed boolean) returns jsonb language sql security invoker set search_path='' as $$select saas_private.confirm_proforma_received(p_document,p_amount,p_reference,p_method,p_paid_at,p_reviewed)$$;
revoke all on function public.saas_confirm_proforma_received(uuid,bigint,text,text,timestamptz,boolean) from public,anon,authenticated;grant execute on function public.saas_confirm_proforma_received(uuid,bigint,text,text,timestamptz,boolean) to authenticated;
create function saas_private.cancel_proforma_payment(p_document uuid) returns boolean language plpgsql security definer set search_path='' as $$begin
if coalesce(auth.jwt()->>'aal','')<>'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
update public.saas_billing_drafts set payment_cancelled_at=now() where id=p_document and payment_token is not null and payment_received_at is null and payment_cancelled_at is null;return found;end$$;
revoke all on function saas_private.cancel_proforma_payment(uuid) from public,anon,authenticated;grant execute on function saas_private.cancel_proforma_payment(uuid) to authenticated;
create function public.saas_cancel_proforma_payment(p_document uuid) returns boolean language sql security invoker set search_path='' as $$select saas_private.cancel_proforma_payment(p_document)$$;
revoke all on function public.saas_cancel_proforma_payment(uuid) from public,anon,authenticated;grant execute on function public.saas_cancel_proforma_payment(uuid) to authenticated;
-- Prevent the old prepayment tax-issue route for this prepaid workflow. Statutory exceptions require a reviewed separate process.
revoke execute on function public.saas_issue_tax_invoice(uuid,uuid,boolean) from authenticated;
revoke execute on function saas_private.issue_tax_invoice(uuid,uuid,boolean) from authenticated;
-- Internal renewal queue; no automatic external messages are sent by this view.
create view public.saas_renewal_alerts with(security_invoker=true) as select s.id,c.name company_name,c.code company_code,c.admin_account_email,s.licensed_users,s.ends_at,case when s.ends_at<=now() then 'expired' when s.ends_at<=now()+interval '1 day' then 'due_within_1_day' when s.ends_at<=now()+interval '3 days' then 'due_within_3_days' when s.ends_at<=now()+interval '7 days' then 'due_within_7_days' else 'due_within_15_days' end as alert_state from public.saas_subscriptions s join public.saas_companies c on c.id=s.company_id where s.state='active' and c.status='active' and s.ends_at<=now()+interval '15 days';
revoke all on public.saas_renewal_alerts from public,anon,authenticated;grant select on public.saas_renewal_alerts to authenticated;
