// Server-to-server SaaS license check. No client secrets or privileged keys embedded.
const respond = (body, status=200) => new Response(JSON.stringify(body), {status,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
Deno.serve(async (req) => {
  if(req.method!=="POST")return respond({allowed:false},405);
  const token=(req.headers.get("authorization")||"").match(/^Bearer (ocls_[a-f0-9]{64})$/);
  if(!token)return respond({allowed:false},403);
  try{
    if(Number(req.headers.get("content-length")||0)>4096)return respond({allowed:false},413);
    const reader=req.body?.getReader(); if(!reader)return respond({allowed:false},400);
    const decoder=new TextDecoder();let raw="",size=0;
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>4096){await reader.cancel();return respond({allowed:false},413)}raw+=decoder.decode(value,{stream:true})}
    raw+=decoder.decode();let body;try{body=JSON.parse(raw)}catch{return respond({allowed:false},400)}
    const code=body?.company_code;
    if(typeof code!=="string"||!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code))return respond({allowed:false},400);
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token[1])))).map(x=>x.toString(16).padStart(2,"0")).join("");
    const base=Deno.env.get("SUPABASE_URL"), serviceKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if(!base||!serviceKey)return respond({allowed:false},503);
    const res=await fetch(base+"/rest/v1/rpc/saas_license_check",{method:"POST",headers:{apikey:serviceKey,Authorization:"Bearer "+serviceKey,"Content-Type":"application/json"},body:JSON.stringify({p_token_hash:hash,p_company_code:code}),signal:AbortSignal.timeout(5000)});
    if(!res.ok)return respond({allowed:false},503);
    const result=await res.json();return result?.allowed===true?respond(result):respond({allowed:false},403);
  }catch{return respond({allowed:false},503)}
});
