-- Change an unbilled active subscription without altering its period. Seat decreases
-- are blocked until the live HR employee registry is available to validate occupancy.
create function public.saas_change_subscription_plan(p_subscription_id uuid,p_expected_plan_id uuid,p_expected_end timestamptz,p_expected_users integer,p_plan_id uuid) returns jsonb language plpgsql security invoker set search_path='' as $$
declare s public.saas_subscriptions%rowtype; p public.saas_plans%rowtype; original_end timestamptz;
begin
 if coalesce(auth.jwt()->>'aal','') <> 'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501';end if;
 select * into s from public.saas_subscriptions where id=p_subscription_id for update;
 if not found or s.plan_id is distinct from p_expected_plan_id or s.ends_at is distinct from p_expected_end or s.licensed_users is distinct from p_expected_users then raise exception 'Subscription changed. Refresh and retry';end if;
 if s.state<>'active' or s.starts_at>now() or s.ends_at<=now() then raise exception 'Only a currently active paid term can be changed here. Use renewal for expired terms';end if;
 if not exists(select 1 from public.saas_companies c where c.id=s.company_id and c.status='active') or not exists(select 1 from public.saas_products x where x.id=s.product_id and x.active) then raise exception 'Company or product is inactive';end if;
 select * into p from public.saas_plans where id=p_plan_id and product_id=s.product_id and active;
 if not found or p.id=s.plan_id then raise exception 'Select a different active plan for the same product';end if;
 if p.employee_limit<s.licensed_users then raise exception 'Seat reduction is locked until current HR employee usage can be verified';end if;
 if p.billing_cycle='yearly' and s.billing_months%12<>0 then raise exception 'New plan is incompatible with the current billing period';end if;
 if exists(select 1 from public.saas_invoices i where i.subscription_id=s.id and (i.term_id is null or exists(select 1 from public.saas_subscription_terms t where t.id=i.term_id and t.starts_at=s.starts_at and t.ends_at=s.ends_at))) or exists(select 1 from public.saas_billing_drafts d where d.subscription_id=s.id and d.created_at>=s.starts_at) then raise exception 'Billing documents exist for this term. Review the commercial records before changing plans';end if;
 original_end:=s.ends_at;
 update public.saas_subscriptions set plan_id=p.id,licensed_users=p.employee_limit where id=s.id returning * into s;
 if s.ends_at is distinct from original_end then raise exception 'Plan change would alter the existing term';end if;
 return jsonb_build_object('id',s.id,'company_id',s.company_id,'plan_id',s.plan_id,'licensed_users',s.licensed_users,'starts_at',s.starts_at,'ends_at',s.ends_at);
end $$;
revoke all on function public.saas_change_subscription_plan(uuid,uuid,timestamptz,integer,uuid) from public,anon,authenticated;
grant execute on function public.saas_change_subscription_plan(uuid,uuid,timestamptz,integer,uuid) to authenticated;
