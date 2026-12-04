-- Required manual code for the new company-profile UI. Existing integrations remain compatible.
create function public.saas_save_company_profile_manual(p_company_id uuid,p_profile jsonb,p_code text) returns uuid language plpgsql security invoker set search_path='' as $$
declare c uuid; v_code text:=upper(trim(coalesce(p_code,'')));
begin
 if coalesce(auth.jwt()->>'aal','') <> 'aal2' or not exists(select 1 from public.saas_admins a where a.user_id=(select auth.uid()) and a.enabled) then raise exception 'Super Admin MFA required' using errcode='42501'; end if;
 if v_code !~ '^[A-Z0-9][A-Z0-9_-]{2,31}$' then raise exception 'Enter a unique company code, 3–32 letters, digits, hyphens or underscores';end if;
 if p_company_id is null then
   insert into public.saas_companies(code,name,admin_account_email) values(v_code,trim(p_profile->>'name'),nullif(lower(trim(p_profile->>'admin_account_email')),'')) returning id into c;
 else
   c:=p_company_id;
   update public.saas_companies set code=v_code where id=c;
   if not found then raise exception 'Company not found';end if;
 end if;
 perform public.saas_save_company_profile(c,p_profile);
 return c;
end $$;
revoke all on function public.saas_save_company_profile_manual(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.saas_save_company_profile_manual(uuid,jsonb,text) to authenticated;
