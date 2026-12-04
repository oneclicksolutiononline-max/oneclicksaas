const BASE=Deno.env.get("SUPABASE_URL"), SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), PUBLIC=Deno.env.get("SUPABASE_ANON_KEY");
const permissionNames=["companies.read","companies.create","companies.edit","products.read","plans.read","plans.create","plans.edit","subscriptions.read","subscriptions.create","subscriptions.edit","subscription_terms.read","invoices.read","invoices.create","invoices.edit","payments.read","payments.create","documents.read","documents.create","documents.edit","tickets.read","tickets.create","tickets.edit","usage.read","usage.create","usage.edit"];
function claims(t){try{return JSON.parse(atob(t.split(".")[1].replaceAll("-","+").replaceAll("_","/")))}catch{return {}}}
function goodUuid(x){return typeof x==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x)}
function randomPassword(){return "Oc!"+Array.from(crypto.getRandomValues(new Uint8Array(24))).map(x=>x.toString(16).padStart(2,"0")).join("")}
async function call(path,method="GET",body=undefined,token=SERVICE,key=SERVICE){return fetch(BASE+path,{method,headers:{apikey:key,Authorization:"Bearer "+token,"Content-Type":"application/json",Prefer:"return=representation"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)})}
async function json(r){if(!r.ok)throw Error("Upstream request failed");return r.json()}
function cleanAccess(body){const display=typeof body.display_name==="string"?body.display_name.trim():"",role=typeof body.role_name==="string"?body.role_name.trim():"";const permissions=Array.isArray(body.permissions)?[...new Set(body.permissions)]:null;if(!display||display.length>120||!role||role.length>80||!permissions||permissions.some(x=>!permissionNames.includes(x))||typeof body.enabled!=="boolean")throw Error("Invalid role or permissions");return {display_name:display,role_name:role,permissions,enabled:body.enabled}}
Deno.serve(async req=>{
const origin=req.headers.get("origin")||"";
const allowed=origin==="https://saas.oneclicksolution.online"||/^https:\/\/oneclicksaas-[a-z0-9-]+-oneclicksolutiononline-3409\.vercel\.app$/.test(origin);
const headers={"Content-Type":"application/json","Cache-Control":"no-store","Vary":"Origin",...(allowed?{"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"authorization,apikey,content-type","Access-Control-Allow-Methods":"POST,OPTIONS"}:{})};
const reply=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers});
if(req.method==="OPTIONS")return new Response(null,{status:allowed?204:403,headers});
if(!allowed||req.method!=="POST")return reply({error:"Not permitted"},403);
try{
if(!BASE||!SERVICE||!PUBLIC)return reply({error:"Service unavailable"},503);
const token=(req.headers.get("authorization")||"").match(/^Bearer (.+)$/)?.[1];if(!token||token.length>12000)return reply({error:"Sign in required"},401);
const userResponse=await call("/auth/v1/user","GET",undefined,token,PUBLIC);if(!userResponse.ok)return reply({error:"Sign in required"},401);
const user=await userResponse.json(),c=claims(token);if(c.sub!==user.id||c.aal!=="aal2"||!user.email_confirmed_at)return reply({error:"Verified email and MFA required"},403);
const reader=req.body?.getReader();if(!reader)return reply({error:"Invalid request"},400);let bytes=0,raw="";const decoder=new TextDecoder();while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>8192){await reader.cancel();return reply({error:"Request too large"},413)}raw+=decoder.decode(value,{stream:true})}raw+=decoder.decode();let body;try{body=JSON.parse(raw)}catch{return reply({error:"Invalid request"},400)}
const profile=await json(await call("/rest/v1/rpc/saas_my_access","POST",{},token,PUBLIC));
if(!profile?.enabled||!["super_admin","staff"].includes(profile.kind))return reply({error:"Access denied"},403);
const rate=await json(await call("/rest/v1/rpc/saas_staff_rate","POST",{p_actor:user.id}));if(rate!==true)return reply({error:"Too many requests. Try again in a minute."},429);
if(body.action==="self_password"){
if(profile.kind==="staff"&&profile.session_valid!==true)return reply({error:"Sign in again with the registered email"},403);
const fresh=Math.max(0,...(Array.isArray(c.amr)?c.amr:[]).filter(x=>x.method==="totp"&&Number.isFinite(x.timestamp)).map(x=>x.timestamp));
if(!fresh||Date.now()/1000-fresh>600||fresh>Date.now()/1000+60)return reply({error:"Fresh MFA required"},403);
if(typeof body.password!=="string"||body.password.length<6||body.password.length>128)return reply({error:"Use a password of 6–128 characters. A longer unique password is recommended."},400);
let staff=null;if(profile.kind==="staff"){const rows=await json(await call("/rest/v1/saas_staff?user_id=eq."+user.id+"&select=enabled,updated_at,access_after"));staff=rows[0];if(!staff?.enabled)return reply({error:"Access denied"},403)}
const changed=await call("/auth/v1/user","PUT",{password:body.password},token,PUBLIC);if(!changed.ok)return reply({error:"Password rejected by Auth. Check password policy or fresh reauthentication."},400);
if(staff){const now=new Date().toISOString();const updated=await json(await call("/rest/v1/saas_staff?user_id=eq."+user.id+"&enabled=eq.true&updated_at=eq."+encodeURIComponent(staff.updated_at),"PATCH",{must_change_password:false,access_after:now,updated_at:now,updated_by:user.id}));if(updated.length!==1)return reply({error:"Account settings changed. Contact your administrator."},409)}
try{await call("/auth/v1/logout?scope=global","POST",{},token,PUBLIC)}catch{}return reply({ok:true,sign_in_again:true});
}
if(profile.kind!=="super_admin")return reply({error:"Super Admin only"},403);
if(body.action==="create"){
const email=typeof body.email==="string"?body.email.trim().toLowerCase():"";if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return reply({error:"Enter a valid email"},400);
let access;try{access=cleanAccess(body)}catch{return reply({error:"Invalid role or permissions"},400)}
const temporary=randomPassword();const created=await call("/auth/v1/admin/users","POST",{email,password:temporary,email_confirm:false});if(!created.ok)return reply({error:"Account creation failed. The email may already be registered."},409);const newUser=await created.json();const id=newUser.id??newUser.user?.id;if(!goodUuid(id))return reply({error:"Account creation response invalid"},503);
const added=await call("/rest/v1/saas_staff","POST",{user_id:id,email,...access,enabled:false,must_change_password:true,updated_by:user.id});if(!added.ok){try{await call("/auth/v1/admin/users/"+id,"DELETE")}catch{}return reply({error:"Role creation failed. Check permission dependencies."},400)}
return reply({ok:true,user_id:id,temporary_password:temporary,enabled:false});
}
if(!goodUuid(body.user_id)||body.user_id===user.id)return reply({error:"Invalid staff account"},400);
const rows=await json(await call("/rest/v1/saas_staff?user_id=eq."+body.user_id+"&select=user_id,email,enabled,updated_at"));const staff=rows[0];if(!staff)return reply({error:"Staff account not found"},404);
if(body.action==="update"){let access;try{access=cleanAccess(body)}catch{return reply({error:"Invalid role or permissions"},400)}const now=new Date().toISOString();const change={...access,updated_at:now,updated_by:user.id,...(staff.enabled!==access.enabled?{access_after:now}:{})};const r=await call("/rest/v1/saas_staff?user_id=eq."+staff.user_id+"&updated_at=eq."+encodeURIComponent(staff.updated_at),"PATCH",change);if(!r.ok)return reply({error:"Invalid permission dependencies"},400);if((await r.json()).length!==1)return reply({error:"Account changed. Reload and retry."},409);return reply({ok:true})}
if(body.action==="reset"){if(!staff.enabled)return reply({error:"Enable the staff account before sending a reset code"},400);const now=new Date().toISOString();const locked=await json(await call("/rest/v1/saas_staff?user_id=eq."+staff.user_id+"&updated_at=eq."+encodeURIComponent(staff.updated_at),"PATCH",{must_change_password:true,access_after:now,updated_at:now,updated_by:user.id}));if(locked.length!==1)return reply({error:"Account changed. Retry."},409);
const sent=await call("/auth/v1/recover","POST",{email:staff.email},PUBLIC,PUBLIC);if(!sent.ok)return reply({error:"Account locked for password change, but recovery email failed. Check SMTP and resend."},502);return reply({ok:true})}
return reply({error:"Unknown action"},400);
}catch{return reply({error:"Staff service unavailable. No secrets were returned."},503)}
});