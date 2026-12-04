const BASE="https://yfcrmmjlvzwamzfbmvgc.supabase.co",KEY="sb_publishable_vPNMh3IscOcba9vTuJM2fg_KKSI06z8",COOKIE="__Host-oc_saas",REMEMBER_SECONDS=30*86400;
function claims(token){return JSON.parse(Buffer.from(token.split(".")[1],"base64url").toString("utf8"))}
function deadline(c,profile){const staff=profile?.kind==="staff",methods=staff?["password","otp","invite","recovery","magiclink","email/signup","oauth"]:["totp"];const t=Math.max(0,...(Array.isArray(c.amr)?c.amr:[]).filter(x=>methods.includes(x.method)&&Number.isFinite(x.timestamp)).map(x=>x.timestamp));return (staff?["aal1","aal2"].includes(c.aal):c.aal==="aal2")&&t>0&&t<=Date.now()/1000+60?t+REMEMBER_SECONDS:0}
function cookie(token,seconds){return COOKIE+"="+encodeURIComponent(token)+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+Math.max(0,Math.floor(seconds))}
function readCookie(req){const v=(req.headers.cookie||"").split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="));return v?decodeURIComponent(v.slice(COOKIE.length+1)):""}
async function auth(path,body,token){return fetch(BASE+path,{method:"POST",headers:{apikey:KEY,"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)})}
module.exports=async(req,res)=>{
res.setHeader("Cache-Control","no-store, private");res.setHeader("X-Content-Type-Options","nosniff");
const host=req.headers.host||"",origin=req.headers.origin||"";
if(req.method!=="POST"||origin!=="https://"+host||!req.headers["x-oc-session"]||!(host==="saas.oneclicksolution.online"||host==="oneclicksaas.vercel.app"||/^oneclicksaas-[a-z0-9-]+-oneclicksolutiononline-3409\.vercel\.app$/.test(host)))return res.status(403).json({error:"Request not permitted"});
try{const body=typeof req.body==="string"?JSON.parse(req.body):req.body||{};const action=body.action;if(action==="clear"){res.setHeader("Set-Cookie",cookie("",0));return res.status(200).json({ok:true})}
if(action!=="remember"&&action!=="restore")return res.status(400).json({error:"Invalid action"});
const token=action==="remember"?body.refresh_token:readCookie(req);if(typeof token!=="string"||!token||token.length>2048){res.setHeader("Set-Cookie",cookie("",0));return res.status(401).json({error:"Sign in required"})}
const reply=await auth("/auth/v1/token?grant_type=refresh_token",{refresh_token:token});if(!reply.ok){if(reply.status===429||reply.status>=500)return res.status(503).json({error:"Authentication temporarily unavailable"});res.setHeader("Set-Cookie",cookie("",0));return res.status(401).json({error:"Sign in required"})}
const session=await reply.json();const c=claims(session.access_token);
if(!session.refresh_token||c.role!=="authenticated"){res.setHeader("Set-Cookie",cookie("",0));return res.status(401).json({error:"Fresh MFA required"})}
const admin=await auth("/rest/v1/rpc/saas_my_access",{},session.access_token);
if(!admin.ok)return res.status(503).json({error:"Authorization check unavailable"});
const profile=await admin.json();if(!profile?.enabled||profile.must_change_password||!["super_admin","staff"].includes(profile.kind)||profile.kind==="staff"&&!profile.session_valid){res.setHeader("Set-Cookie",cookie("",0));return res.status(403).json({error:"Not authorized"})}
const end=deadline(c,profile),remaining=end-Date.now()/1000;if(remaining<=0){res.setHeader("Set-Cookie",cookie("",0));return res.status(401).json({error:"Fresh authentication required"})}
res.setHeader("Set-Cookie",cookie(session.refresh_token,remaining));return res.status(200).json({access_token:session.access_token,expires_at:c.exp,remember_until:end});
}catch{return res.status(503).json({error:"Session service unavailable"})}
};