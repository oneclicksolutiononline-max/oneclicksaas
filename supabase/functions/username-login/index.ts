const BASE=Deno.env.get("SUPABASE_URL"), SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), PUBLIC=Deno.env.get("SUPABASE_ANON_KEY");
Deno.serve(async req=>{
const origin=req.headers.get("origin")||"",allowed=origin==="https://saas.oneclicksolution.online"||/^https:\/\/oneclicksaas-[a-z0-9-]+-oneclicksolutiononline-3409\.vercel\.app$/.test(origin);
const headers={"Content-Type":"application/json","Cache-Control":"no-store","Vary":"Origin",...(allowed?{"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"authorization,apikey,content-type","Access-Control-Allow-Methods":"POST,OPTIONS"}:{})};
const reply=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers});
if(req.method==="OPTIONS")return new Response(null,{status:allowed?204:403,headers});
if(!allowed||req.method!=="POST")return reply({error:"Not permitted"},403);
try{
if(!BASE||!SERVICE||!PUBLIC)return reply({error:"Service unavailable"},503);
const reader=req.body?.getReader();if(!reader)return reply({error:"Invalid login"},401);let raw="",n=0;const decoder=new TextDecoder();while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>2048){await reader.cancel();return reply({error:"Invalid login"},401)}raw+=decoder.decode(value,{stream:true})}raw+=decoder.decode();const body=JSON.parse(raw),username=typeof body.username==="string"?body.username.trim().toLowerCase():"",password=body.password;
if(!/^[a-z0-9._-]{3,32}$/.test(username)||typeof password!=="string"||!password||password.length>128)return reply({error:"Invalid username or password"},401);
const call=(path,key,method="GET",body)=>fetch(BASE+path,{method,headers:{apikey:key,Authorization:"Bearer "+key,"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
const limiter=await call("/rest/v1/rpc/saas_username_login_rate",SERVICE,"POST",{p_username:username});
if(!limiter.ok)return reply({error:"Service unavailable"},503);if(await limiter.json()!==true)return reply({error:"Too many requests"},429);
const lookup=await call("/rest/v1/saas_staff?username=eq."+encodeURIComponent(username)+"&enabled=eq.true&password_set_at=not.is.null&select=email,user_id&limit=1",SERVICE);
if(!lookup.ok)return reply({error:"Service unavailable"},503);const rows=await lookup.json();
const email=rows[0]?.email||"invalid-"+crypto.randomUUID()+"@example.invalid";
const auth=await call("/auth/v1/token?grant_type=password",PUBLIC,"POST",{email,password});if(!auth.ok||!rows.length)return reply({error:"Invalid username or password"},auth.status===429?429:401);
const data=await auth.json();if(data.user?.id!==rows[0].user_id||!data.access_token||!data.refresh_token)return reply({error:"Invalid username or password"},401);return reply({access_token:data.access_token,refresh_token:data.refresh_token});
}catch{return reply({error:"Sign-in unavailable"},503)}
});
