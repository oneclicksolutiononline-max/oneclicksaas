// Public boolean-only binding validation for the HR server. No company or employee records returned.
const base=Deno.env.get("SUPABASE_URL")||"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"";
const reply=(current:boolean,status=200)=>new Response(JSON.stringify({current}),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
async function rows(table:string,params:Record<string,string>){
 const r=await fetch(base+"/rest/v1/"+table+"?"+new URLSearchParams(params),{headers:{apikey:service,Authorization:"Bearer "+service},cache:"no-store",signal:AbortSignal.timeout(6000)});
 if(!r.ok)throw Error("Lookup unavailable");return r.json();
}
Deno.serve(async req=>{
 if(req.method!=="POST")return reply(false,405);
 if(!base||!service)return reply(false,503);
 try{
 const rd=req.body?.getReader();if(!rd)return reply(false,400);
 let total=0,raw="";const dec=new TextDecoder();for(;;){const {done,value}=await rd.read();if(done)break;total+=value.byteLength;if(total>1024){await rd.cancel();return reply(false,400)}raw+=dec.decode(value,{stream:true})}
 let b;try{b=JSON.parse(raw+dec.decode())}catch{return reply(false,400)}
 if(!b||typeof b!=="object"||typeof b.id!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.id)||typeof b.code!=="string"||!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(b.code)||!Number.isSafeInteger(b.limit)||b.limit<1||b.limit>1000000||!["active","trial"].includes(b.state)||typeof b.expires!=="string"||!Number.isFinite(Date.parse(b.expires)))return reply(false,400);
 const co=await rows("saas_companies",{select:"id,code,status",id:"eq."+b.id,limit:"2"});
 if(co.length!==1||co[0].code!==b.code||co[0].status!=="active")return reply(false);
 const en=await rows("saas_entitlements",{select:"effective_state,employee_limit,starts_at,ends_at",company_id:"eq."+b.id,product_code:"eq.HR",limit:"2"});
 const t=en[0];const now=Date.now();
 return reply(en.length===1&&t.effective_state===b.state&&t.employee_limit===b.limit&&Date.parse(t.starts_at)<=now&&Date.parse(t.ends_at)>now&&Date.parse(t.ends_at)===Date.parse(b.expires));
 }catch{return reply(false,503)}
});
