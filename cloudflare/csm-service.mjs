// Internal service only. Callers MUST authenticate the super-admin before invoking.
// No HTTP endpoint or browser binding is exported. HR_DB is a private Worker binding.
const MODULES=Object.freeze(["employees","attendance","leave","payroll","reports","documents","branding","geofence","device_binding"]);
const MAX=Number.MAX_SAFE_INTEGER;
const fail=(message)=>{throw new Error(message)};
function actorId(actor){if(!actor||actor.kind!=="super_admin"||actor.aal!=="aal2"||typeof actor.id!=="string"||!actor.id.trim())fail("CSM_ADMIN_MFA_REQUIRED");return actor.id}
function clean(s,max){if(typeof s!=="string"||!s.trim()||s.trim().length>max)fail("CSM_INVALID_TEXT");return s.trim()}
function integer(n,min=0,max=MAX){if(!Number.isSafeInteger(n)||n<min||n>max)fail("CSM_INVALID_INTEGER");return n}
function code(s){s=clean(s,32).toUpperCase();if(!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(s))fail("CSM_INVALID_CODE");return s}
function iso(s){const date=new Date(s);if(!Number.isFinite(date.valueOf())||date.valueOf()<=Date.now())fail("CSM_INVALID_EXPIRY");return date.toISOString()}
function flags(input,full=true){if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(k=>!MODULES.includes(k)||typeof input[k]!=="boolean"))fail("CSM_INVALID_MODULES");return MODULES.filter(m=>full||Object.hasOwn(input,m)).map(m=>[m,input[m]===true?1:0])}
const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const audit=(db,id,company,actor,action,details)=>stmt(db,"INSERT INTO csm_audit(id,company_id,actor_id,action,details_json) VALUES(?,?,?,?,?)",id,company,actor,action,JSON.stringify(details));
function changes(result){return result?.meta?.changes??0}
export function createCsmService(db){
 if(!db||typeof db.batch!=="function")fail("CSM_DB_NOT_BOUND");
 return {
 async createPlan(actor,input){
  const a=actorId(actor),id=crypto.randomUUID(),pcode=code(input.plan_code),name=clean(input.display_name,128),employees=integer(input.employee_limit,0,1000000),storage=integer(input.storage_bytes);
  await db.batch([stmt(db,"INSERT INTO csm_plan_versions(id,plan_code,version,display_name,employee_limit,storage_bytes) SELECT ?,?,COALESCE(MAX(version),0)+1,?,?,? FROM csm_plan_versions WHERE plan_code=?",id,pcode,name,employees,storage,pcode),audit(db,crypto.randomUUID(),null,a,"plan.version.create",{id,plan_code:pcode,employee_limit:employees,storage_bytes:storage})]);
  return {id,plan_code:pcode};
 },
 async provisionDraft(actor,input){
  const a=actorId(actor),id=crypto.randomUUID(),companyCode=code(input.company_code),name=clean(input.name,200),plan=clean(input.plan_version_id,128),expiry=iso(input.expires_at),modules=flags(input.modules);
  const batch=[
   stmt(db,"INSERT INTO hr_client_companies(id,company_code,name,subscription_state,licensed_users,expires_at) SELECT ?,?,?,'suspended',employee_limit,? FROM csm_plan_versions WHERE id=? AND active=1",id,companyCode,name,expiry,plan),
   stmt(db,"INSERT INTO csm_tenant_settings(company_id,plan_version_id,lifecycle,storage_quota_bytes) SELECT ?,id,'pending_invite',storage_bytes FROM csm_plan_versions WHERE id=? AND active=1",id,plan),
   ...modules.map(([m,on])=>stmt(db,"INSERT INTO csm_tenant_modules(company_id,module,enabled) VALUES(?,?,?)",id,m,on)),
   audit(db,crypto.randomUUID(),id,a,"company.provision.draft",{plan_version_id:plan,company_code:companyCode})
  ];
  await db.batch(batch);
  return {company_id:id,company_code:companyCode,lifecycle:"pending_invite",sign_in_enabled:false};
 },
 async listUsage(actor){actorId(actor);return (await db.prepare("SELECT * FROM csm_tenant_usage ORDER BY name,company_id LIMIT 500").all()).results??[]},
 async storageBreakdown(actor,company){actorId(actor);return (await stmt(db,"SELECT category,object_count,charged_bytes,stored_bytes FROM csm_storage_breakdown WHERE company_id=? ORDER BY charged_bytes DESC",clean(company,128)).all()).results??[]},
 async updatePolicy(actor,company,expectedRevision,input){
  const a=actorId(actor),id=clean(company,128),rev=integer(expectedRevision,1),event=crypto.randomUUID();
  const allowed=["storage_quota_bytes","modules","suspend","company_code"];
  if(!input||typeof input!=="object"||Array.isArray(input)||!Object.keys(input).length||Object.keys(input).some(k=>!allowed.includes(k)))fail("CSM_INVALID_POLICY");
  if("suspend" in input&&input.suspend!==true)fail("CSM_USE_VERIFIED_ACTIVATION");
  const quota="storage_quota_bytes" in input?integer(input.storage_quota_bytes):null;
  const newCode="company_code" in input?code(input.company_code):null;
  const mods="modules" in input?flags(input.modules,false):null;
  const details={expected_revision:rev,storage_quota_bytes:quota,company_code:newCode,modules:mods,suspend:input.suspend===true};
  const exists="EXISTS(SELECT 1 FROM csm_audit WHERE id=? AND company_id=?)";
  const batch=[stmt(db,"INSERT INTO csm_audit(id,company_id,actor_id,action,details_json) SELECT ?,company_id,?,'company.policy.update',? FROM csm_tenant_settings WHERE company_id=? AND revision=?",event,a,JSON.stringify(details),id,rev)];
  if(newCode!==null)batch.push(stmt(db,"UPDATE hr_client_companies SET company_code=? WHERE id=? AND "+exists,newCode,id,event,id));
  if(input.suspend===true)batch.push(stmt(db,"UPDATE hr_client_companies SET subscription_state='suspended' WHERE id=? AND "+exists,id,event,id));
  if(mods)for(const [m,on] of mods)batch.push(stmt(db,"INSERT INTO csm_tenant_modules(company_id,module,enabled) SELECT ?,?,? WHERE "+exists+" ON CONFLICT(company_id,module) DO UPDATE SET enabled=excluded.enabled",id,m,on,event,id));
  batch.push(stmt(db,"UPDATE csm_tenant_settings SET storage_quota_bytes=COALESCE(?,storage_quota_bytes),lifecycle=CASE WHEN ?=1 THEN 'suspended' ELSE lifecycle END,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE company_id=? AND revision=? AND "+exists,quota,input.suspend===true?1:0,id,rev,event,id));
  const results=await db.batch(batch);
  if(changes(results[0])!==1)fail("CSM_REVISION_CONFLICT");
  return {company_id:id,revision:rev+1};
 }
 };
}
export {MODULES};
