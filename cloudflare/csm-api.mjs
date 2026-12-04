import {createCsmService} from "./csm-service.mjs";
const BASE="https://yfcrmmjlvzwamzfbmvgc.supabase.co",KEY="sb_publishable_vPNMh3IscOcba9vTuJM2fg_KKSI06z8";
const origin="https://saas.oneclicksolution.online";
const json=(body,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"}});
function claims(token){const parts=token.split(".");if(parts.length!==3)throw Error("invalid token");const s=parts[1].replace(/-/g,"+").replace(/_/g,"/");return JSON.parse(atob(s+"=".repeat((4-s.length%4)%4)));}
async function actor(request,fetcher){
 const h=request.headers.get("Authorization")||"";
 if(!/^Bearer [A-Za-z0-9_.-]{1,8192}$/.test(h))return null;
 const token=h.slice(7);let c;try{c=claims(token)}catch{return null}
 if(c.role!=="authenticated"||c.aal!=="aal2"||typeof c.sub!=="string"||!Number.isFinite(c.exp)||c.exp<=Date.now()/1000)return null;
 // Trust claims only after the same JWT is verified by the existing identity provider.
 const headers={apikey:KEY,Authorization:h,"Content-Type":"application/json"};
 const user=await fetcher(BASE+"/auth/v1/user",{headers,signal:AbortSignal.timeout(10000)});
 if(user.status===429||user.status>=500)throw Error("AUTH_UNAVAILABLE");
 if(!user.ok)return null;
 const u=await user.json();if(u.id!==c.sub)return null;
 const profile=await fetcher(BASE+"/rest/v1/rpc/saas_my_access",{method:"POST",headers,body:"{}",signal:AbortSignal.timeout(10000)});
 if(!profile.ok)throw Error("AUTH_UNAVAILABLE");
 const p=await profile.json();if(p?.kind!=="super_admin"||p.enabled!==true||p.must_change_password!==false||p.session_valid!==true)return null;
 const now=Date.now()/1000;
 const totp=Math.max(0,...(Array.isArray(c.amr)?c.amr:[]).filter(x=>x.method==="totp"&&Number.isFinite(x.timestamp)).map(x=>x.timestamp));
 if(!totp||totp>now+60||now-totp>30*86400)return null;
 return {id:u.id,kind:"super_admin",aal:"aal2"};
}
async function readJson(request){
 const reader=request.body?.getReader();if(!reader)throw Error("CSM_INVALID_BODY");
 let size=0;const pieces=[];try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>16384){await reader.cancel();throw Error("CSM_INVALID_BODY")}pieces.push(value)}}finally{reader.releaseLock()}
 const bytes=new Uint8Array(size);let i=0;for(const x of pieces){bytes.set(x,i);i+=x.length}
 let body;try{body=JSON.parse(new TextDecoder().decode(bytes))}catch{throw Error("CSM_INVALID_BODY")}
 if(!body||typeof body!=="object"||Array.isArray(body))throw Error("CSM_INVALID_BODY");return body;
}
// Transitional verified Supabase identity. Do not enable until release testing is complete.
export async function handleCsm(request,env,fetcher=fetch){
 if(env.CSM_ENABLED!=="true")return json({error:"CSM not enabled"},503);
 const u=new URL(request.url);
 if(u.origin!==origin||u.pathname!=="/api/csm"||request.method!=="POST"||request.headers.get("Origin")!==origin||request.headers.get("X-OC-CSM")!=="1"||!/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type")||""))return json({error:"Request not permitted"},403);
 try{
 const a=await actor(request,fetcher);if(!a)return json({error:"Super Admin MFA required"},403);
 if(!env.HR_DB)return json({error:"CSM database unavailable"},503);
 const b=await readJson(request),s=createCsmService(env.HR_DB);let data;
 switch(b.action){
 case "catalogue":data=await s.listCatalogue(a);break;
 case "plans":data=await s.listPlans(a);break;
 case "usage":data=await s.listUsage(a);break;
 case "feature_status":data=await s.featureStatus(a,b.company_id);break;
 case "storage_breakdown":data=await s.storageBreakdown(a,b.company_id);break;
 case "addons":data=await s.listAddons(a,b.company_id);break;
 case "register_feature":data=await s.registerFeature(a,b.input);break;
 case "template_feature":data=await s.setTemplateFeature(a,b.tier,b.feature_key,b.enabled);break;
 case "create_plan":data=await s.createPlan(a,b.input);break;
 case "provision_draft":data=await s.provisionDraft(a,b.input);break;
 case "update_policy":data=await s.updatePolicy(a,b.company_id,b.revision,b.input);break;
 case "tenant_feature":data=await s.setTenantFeature(a,b.company_id,b.revision,b.feature_key,b.enabled);break;
 case "draft_addon":data=await s.draftAddon(a,b.company_id,b.revision,b.input);break;
 default:return json({error:"Unknown CSM action"},400);
 }
 return json({ok:true,data});
 }catch(e){
 const m=String(e?.message||"");
 if(m.includes("CSM_REVISION_CONFLICT"))return json({error:"Configuration changed. Reload and retry."},409);
 if(/^CSM_INVALID_/.test(m))return json({error:"Invalid configuration"},400);
 if(m.includes("CSM_FEATURE_OUTSIDE_PLAN_OR_ADDON")||m.includes("CSM_STORAGE_IN_USE")||m.includes("HR_ACTIVE_EMPLOYEE_COUNT_EXCEEDS_LIMIT"))return json({error:"Configuration conflicts with current subscription or usage"},409);
 return json({error:"CSM request unavailable"},503);
 }
}
