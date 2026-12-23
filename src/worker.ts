import { neon } from "@neondatabase/serverless";
import { DOMParser } from "@xmldom/xmldom";

// Cloudflare Workers do not expose the browser DOMParser used by AWS SDK XML responses.
Object.defineProperty(globalThis, "DOMParser", { value: DOMParser, configurable: true, writable: true });
import { S3Client, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, ListPartsCommand, AbortMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, PutBucketCorsCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

interface Env {
  DATABASE_URL: string;
  OWNER_PASSWORD: string;
  SESSION_SECRET: string;
  GITHUB_DISPATCH_TOKEN?: string;
  JOB_CALLBACK_SECRET?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_ENDPOINT_URL_S3?: string;
  AWS_REGION?: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}
const COOKIE = "rf_session";
const SESSION_SECONDS = 604800;
const GITHUB_REPOSITORY = "blinkzdlfx-cell/reeel-forge";
const MAX_ATTEMPTS = 3;
const MEDIA_BUCKET = "reelforge-media";
const OWNER_ID = "00000000-0000-4000-8000-000000000001";
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

function logError(event:string,error:unknown,context:Record<string,string|number|boolean|null>={}) {
  const value=error instanceof Error?{name:error.name,message:error.message,stack:error.stack}: {name:"UnknownError",message:String(error)};
  console.error(JSON.stringify({level:"error",service:"reelforge",event,timestamp:new Date().toISOString(),...context,error:value}));
}

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store, no-cache, must-revalidate",
    "x-content-type-options": "nosniff", ...headers
  }});
}
async function healthResponse(method: string, env: Env) {
  let status = 200; let payload: {ok:boolean;service:string;database:string};
  try { await neon(env.DATABASE_URL)`select 1 as ok`; payload={ok:true,service:"reelforge",database:"connected"}; }
  catch(error) { logError("health_database_check_failed",error);status=503; payload={ok:false,service:"reelforge",database:"unavailable"}; }
  const response=json(payload,status); return method==="HEAD"?new Response(null,{status,headers:response.headers}):response;
}
function b64url(bytes: Uint8Array) { let s=""; for(const b of bytes)s+=String.fromCharCode(b); return btoa(s).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_"); }
function unb64(value:string) { const s=value.replace(/-/g,"+").replace(/_/g,"/")+"===".slice((value.length+3)%4); return Uint8Array.from(atob(s),c=>c.charCodeAt(0)); }
async function sign(secret:string,value:string) { const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]); return new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(value))); }
async function sessionToken(secret:string) { const p=b64url(new TextEncoder().encode(JSON.stringify({exp:Math.floor(Date.now()/1000)+SESSION_SECONDS,v:1}))); return p+"."+b64url(await sign(secret,p)); }
async function valid(request:Request,secret:string) {
  const raw=request.headers.get("cookie")||""; const part=raw.split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="));
  if(!part||!secret)return false; const [p,s,...rest]=decodeURIComponent(part.slice(COOKIE.length+1)).split(".");
  if(!p||!s||rest.length)return false;
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  if(!await crypto.subtle.verify("HMAC",key,unb64(s),new TextEncoder().encode(p)))return false;
  try{return JSON.parse(new TextDecoder().decode(unb64(p))).exp>Math.floor(Date.now()/1000)}catch{return false}
}
function setCookie(value:string,age:number){return COOKIE+"="+value+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+age}
async function verifyInternal(request:Request,raw:string,secret:string) {
  if(!secret)return false; const timestamp=request.headers.get("x-rf-timestamp")||"";
  const signature=request.headers.get("x-rf-signature")||""; const eventId=request.headers.get("x-rf-event-id")||"";
  if(!/^\d{10}$/.test(timestamp)||Math.abs(Math.floor(Date.now()/1000)-Number(timestamp))>300||! /^[0-9a-f-]{36}$/i.test(eventId))return false;
  try{const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);return await crypto.subtle.verify("HMAC",key,unb64(signature),new TextEncoder().encode(timestamp+"."+eventId+"."+raw))}catch{return false}
}
async function dispatchJob(jobId:string,token:string) {
  return fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/test-job.yml/dispatches`,{
    method:"POST",headers:{authorization:"Bearer "+token,accept:"application/vnd.github+json","content-type":"application/json","x-github-api-version":"2022-11-28","user-agent":"ReelForge"},
    body:JSON.stringify({ref:"main",inputs:{job_id:jobId}})
  });
}
async function recordDispatchFailure(env:Env,jobId:string,status:number) {
  const sql=neon(env.DATABASE_URL);
  await sql`update jobs set status='failed',error_code='dispatch_failed',stage='dispatch_failed',completed_at=now(),updated_at=now() where id=${jobId}::uuid and status='queued'`;
  await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${jobId}::uuid,'failed','dispatch_failed',jsonb_build_object('reason','github_dispatch_rejected','http_status',${status}::int))`;
}
async function sendJob(jobId:string,env:Env) {
  if(!env.GITHUB_DISPATCH_TOKEN)return false;
  const sql=neon(env.DATABASE_URL);
  const reserved=await sql`update jobs set dispatch_attempts=dispatch_attempts+1,updated_at=now() where id=${jobId}::uuid and status='queued' and dispatch_attempts < 5 returning id`;
  if(!reserved.length){
    await sql`update jobs set status='failed',error_code='dispatch_attempts_exhausted',stage='dispatch_attempts_exhausted',completed_at=now(),updated_at=now() where id=${jobId}::uuid and status='queued' and dispatch_attempts >= 5`;
    return false;
  }
  try{const response=await dispatchJob(jobId,env.GITHUB_DISPATCH_TOKEN);if(response.ok)return true;const detail=(await response.text().catch(()=>"" )).slice(0,1200);logError("github_dispatch_rejected",new Error("GitHub Actions workflow dispatch was rejected"),{job_id:jobId,http_status:response.status,response_body:detail});await recordDispatchFailure(env,jobId,response.status);return false}
  catch(error){logError("github_dispatch_exception",error,{job_id:jobId});await recordDispatchFailure(env,jobId,503);return false}
}
async function recoverJobs(env:Env) {
  if(!env.GITHUB_DISPATCH_TOKEN)return;
  const sql=neon(env.DATABASE_URL);
  const stale=await sql`update jobs set status=case when cancel_requested_at is not null then 'cancelled' when attempt < ${MAX_ATTEMPTS} then 'queued' else 'failed' end,
    error_code=case when cancel_requested_at is not null then null when attempt < ${MAX_ATTEMPTS} then null else 'attempts_exhausted' end,
    stage=case when cancel_requested_at is not null then 'cancelled_after_lease_expiry' when attempt < ${MAX_ATTEMPTS} then 'requeued_after_lease_expiry' else 'timed_out' end,
    completed_at=case when cancel_requested_at is not null or attempt >= ${MAX_ATTEMPTS} then now() else null end,
    heartbeat_at=null,updated_at=now()
    where status='running' and (heartbeat_at is null or heartbeat_at < now()-interval '3 minutes')
    returning id,status,attempt,last_checkpoint`;
  for(const job of stale){
    await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,${job.status==='queued'?'recovered':job.status==='cancelled'?'cancelled':'timed_out'},${job.status==='queued'?'requeued_after_lease_expiry':job.status==='cancelled'?'cancelled_after_lease_expiry':'timed_out'},jsonb_build_object('attempt',${job.attempt},'checkpoint',${job.last_checkpoint}))`;
    if(job.status==='queued')await sendJob(String(job.id),env);
  }
  const retryable=await sql`update jobs set status='queued',error_code=null,completed_at=null,heartbeat_at=null,stage='automatic_retry_queued',updated_at=now()
    where status='failed' and error_code in ('simulated_failure','runner_timeout','lease_expired') and attempt < max_attempts and updated_at < now()-interval '15 seconds'
    returning id,attempt`;
  for(const job of retryable){await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'automatic_retry','automatic_retry_queued',jsonb_build_object('attempt',${job.attempt}))`;await sendJob(String(job.id),env)}
  const stranded=await sql`select id from jobs where status='queued' and updated_at < now()-interval '3 minutes' order by created_at limit 10`;
  for(const job of stranded)await sendJob(String(job.id),env);
}

function storageClient(env:Env) {
  if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY||!env.AWS_ENDPOINT_URL_S3)throw new Error("Private media storage is not configured.");
  return new S3Client({region:env.AWS_REGION||"eu-central-1",endpoint:env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,requestChecksumCalculation:"WHEN_REQUIRED",credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY}});
}
async function storedObjectSize(s3:S3Client,bucket:string,key:string):Promise<number|null> {
  try {
    const result=await s3.send(new HeadObjectCommand({Bucket:bucket,Key:key}));
    const size=Number(result.ContentLength);
    return Number.isSafeInteger(size)&&size>=0?size:null;
  } catch(error) {
    const value=error as {$metadata?:{httpStatusCode?:number};name?:string};
    if(value.$metadata?.httpStatusCode===404||value.name==="NotFound"||value.name==="NoSuchKey")return null;
    throw error;
  }
}
function safeFilename(value:string) {
  const name=value.split(/[\\/]/).pop()||"upload";
  return name.replace(/[^a-zA-Z0-9._ -]/g,"_").slice(0,180)||"upload";
}
async function deleteStoredObject(s3:S3Client,bucket:string,key:string) {
  const signedUrl=await getSignedUrl(s3,new DeleteObjectCommand({Bucket:bucket,Key:key}),{expiresIn:60});
  const response=await fetch(signedUrl,{method:"DELETE"});
  if(!response.ok)throw new Error("Object deletion failed with HTTP "+response.status);
}
async function cleanupAbandonedUploads(env:Env) {
  const sql=neon(env.DATABASE_URL);
  const rows=await sql`select id,object_key,bucket_name,upload_id from assets where upload_status in ('pending','uploading') and created_at < now()-interval '24 hours' order by created_at limit 25`;
  if(!rows.length)return;
  const s3=storageClient(env);
  for(const asset of rows) {
    try {
      if(asset.upload_id)await s3.send(new AbortMultipartUploadCommand({Bucket:String(asset.bucket_name||MEDIA_BUCKET),Key:String(asset.object_key),UploadId:String(asset.upload_id)}));
      await deleteStoredObject(s3,String(asset.bucket_name||MEDIA_BUCKET),String(asset.object_key));
      await sql`update assets set upload_status='failed',deleted_at=now(),upload_id=null where id=${asset.id}::uuid and upload_status in ('pending','uploading')`;
    } catch(error) { logError("asset_cleanup_failed",error,{asset_id:String(asset.id)}); }
  }
}

async function route(request:Request,env:Env) {
  const url=new URL(request.url); const pathname=url.pathname.replace(/\/+$/,"")||"/";
  if((pathname==="/api/health"||pathname==="/health")&&(request.method==="GET"||request.method==="HEAD"))return healthResponse(request.method,env);
  if(pathname==="/api/login"&&request.method==="POST"){
    const origin=request.headers.get("origin");if(origin&&origin!==url.origin)return json({error:"Invalid request origin."},403);
    let body:{password?:string};try{body=await request.json() as typeof body}catch{return json({error:"Invalid request."},400)}
    if(!env.OWNER_PASSWORD||!env.SESSION_SECRET)return json({error:"Owner sign-in has not been configured yet."},503);
    const enc=new TextEncoder();const supplied=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(body.password||"")));const expected=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(env.OWNER_PASSWORD)));
    let mismatch=0;for(let i=0;i<supplied.length;i++)mismatch|=supplied[i]^expected[i];if(mismatch!==0)return json({error:"Incorrect password."},401);
    return json({authenticated:true},200,{"set-cookie":setCookie(await sessionToken(env.SESSION_SECRET),SESSION_SECONDS)});
  }
  if(pathname==="/api/logout"&&request.method==="POST")return json({authenticated:false},200,{"set-cookie":setCookie("",0)});
  if(pathname==="/api/session"&&request.method==="GET")return json({authenticated:await valid(request,env.SESSION_SECRET||"")});

  const internal=pathname.startsWith("/api/internal/jobs/");
  if(internal&&request.method==="POST"){
    const raw=await request.text();if(!await verifyInternal(request,raw,env.JOB_CALLBACK_SECRET||""))return json({error:"Invalid or expired callback signature."},401);
    const eventId=request.headers.get("x-rf-event-id")!;let body:Record<string,unknown>;
    try{body=JSON.parse(raw) as Record<string,unknown>}catch{return json({error:"Invalid request."},400)}
    const jobId=String(body.job_id||"");if(!/^[0-9a-f-]{36}$/i.test(jobId))return json({error:"Invalid job ID."},400);
    const sql=neon(env.DATABASE_URL);
    if(pathname==="/api/internal/jobs/claim"){
      const rows=await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        select id,'claimed','claim_received','{}'::jsonb,${eventId} from jobs where id=${jobId}::uuid and status='queued'
        on conflict(callback_id) where callback_id is not null do nothing returning job_id
      ), claimed as (
        update jobs set status='running',attempt=attempt+1,stage='claimed',claimed_at=now(),heartbeat_at=now(),updated_at=now()
        where id=${jobId}::uuid and status='queued' and attempt < ${MAX_ATTEMPTS} and exists(select 1 from accepted)
        returning id,product,job_type,mode,payload,attempt,last_checkpoint,cancel_requested_at
      ) select * from claimed`;
      if(!rows.length)return json({error:"Job is not queued, was already claimed, or this callback was already used."},409);
      return json({job:rows[0]});
    }
    if(pathname==="/api/internal/jobs/heartbeat"){
      if(typeof body.stage!=="string"||body.stage.length>80||!Number.isInteger(body.progress)||Number(body.progress)<0||Number(body.progress)>99)return json({error:"Invalid heartbeat."},400);
      const checkpoint=body.checkpoint&&typeof body.checkpoint==="object"?JSON.stringify(body.checkpoint):null;
      const rows=await sql`with accepted as (
        insert into job_events(job_id,event_type,stage,safe_details,callback_id)
        values(${jobId}::uuid,'heartbeat',${body.stage},jsonb_build_object('progress',${Number(body.progress)}::int),${eventId})
        on conflict(callback_id) where callback_id is not null do nothing returning id
      ), changed as (
        update jobs set stage=${body.stage},progress=greatest(progress,${Number(body.progress)}::int),
          heartbeat_at=now(),updated_at=now(),last_checkpoint=case when ${checkpoint}::text is null then last_checkpoint else ${checkpoint}::jsonb end
        where id=${jobId}::uuid and status='running' and exists(select 1 from accepted)
        returning cancel_requested_at
      ) select cancel_requested_at from changed`;
      if(!rows.length){const dup=await sql`select id from job_events where callback_id=${eventId} limit 1`;if(dup.length)return json({accepted:true,duplicate:true,cancel_requested:false});return json({error:"Job is not running or callback was already consumed."},409)}
      return json({accepted:true,cancel_requested:Boolean(rows[0].cancel_requested_at)});
    }
    if(pathname==="/api/internal/jobs/finish"){
      const finalStatus=body.status;if(finalStatus!=="succeeded"&&finalStatus!=="failed"&&finalStatus!=="cancelled")return json({error:"Invalid final status."},400);
      const stage=typeof body.stage==="string"?body.stage.slice(0,80):String(finalStatus);
      const errorCode=finalStatus==="failed"?(typeof body.error_code==="string"?body.error_code.slice(0,80):"processing_failed"):null;
      let rows: Record<string, any>[];
      try {
        rows=await sql`with accepted as (
          insert into job_events(job_id,event_type,stage,safe_details,callback_id)
          values(${jobId}::uuid,${finalStatus},${stage},jsonb_build_object('error_code',${errorCode}::text),${eventId})
          on conflict(callback_id) where callback_id is not null do nothing returning id
        ), changed as (
          update jobs set status=${finalStatus},stage=${stage},progress=case when ${finalStatus}='succeeded' then 100 else progress end,
            error_code=${errorCode},completed_at=now(),heartbeat_at=now(),updated_at=now()
          where id=${jobId}::uuid and status='running' and exists(select 1 from accepted)
          returning id
        ) select id from changed`;
      } catch(error) {
        logError("job_finish_callback_failed",error,{job_id:jobId,final_status:String(finalStatus)});
        throw error;
      }
      if(!rows.length){const dup=await sql`select id from job_events where callback_id=${eventId} limit 1`;if(dup.length)return json({accepted:true,duplicate:true});return json({error:"Job is not running or callback was already consumed."},409)}
      return json({accepted:true});
    }
    return json({error:"Unknown internal endpoint."},404);
  }

  if(pathname.startsWith("/api/")){
    if(!await valid(request,env.SESSION_SECRET||""))return json({error:"Authentication required."},401);

    if(pathname==="/api/projects"&&request.method==="POST") {
      const origin=request.headers.get("origin");if(origin&&origin!==url.origin)return json({error:"Invalid request origin."},403);
      let body:{product?:string;title?:string};try{body=await request.json() as typeof body}catch{return json({error:"Invalid request."},400)}
      const product=body.product;const title=typeof body.title==="string"?body.title.trim().slice(0,120):"";
      if(!["WATCH","EDIT","CREATE"].includes(String(product))||!title)return json({error:"A product and project title are required."},400);
      const sql=neon(env.DATABASE_URL);await sql`insert into app_owner(id) values(${OWNER_ID}::uuid) on conflict(id) do nothing`;
      const rows=await sql`insert into projects(owner_id,product,title) values(${OWNER_ID}::uuid,${product},${title}) returning id,product,title,status,created_at`;
      return json({project:rows[0]},201);
    }
    if(pathname==="/api/assets/upload-url"&&request.method==="POST") {
      const origin=request.headers.get("origin");if(origin&&origin!==url.origin)return json({error:"Invalid request origin."},403);
      let body:{project_id?:string;filename?:string;content_type?:string;byte_size?:number};try{body=await request.json() as typeof body}catch{return json({error:"Invalid request."},400)}
      const projectId=String(body.project_id||""),filename=safeFilename(String(body.filename||"")),contentType=String(body.content_type||"").toLowerCase(),size=Number(body.byte_size);
      if(!/^[0-9a-f-]{36}$/i.test(projectId)||!filename||!Number.isSafeInteger(size)||size<1||size>MAX_UPLOAD_BYTES)return json({error:"Invalid upload details or file exceeds the 5 GB limit."},400);
      if(!(contentType.startsWith("video/")||contentType.startsWith("audio/")||contentType.startsWith("image/")))return json({error:"Only video, audio, and image files are supported."},415);
      const sql=neon(env.DATABASE_URL);await sql`insert into app_owner(id) values(${OWNER_ID}::uuid) on conflict(id) do nothing`;
      const project=await sql`select id from projects where id=${projectId}::uuid and owner_id=${OWNER_ID}::uuid and status='active' limit 1`;if(!project.length)return json({error:"Project not found."},404);
      const assetId=crypto.randomUUID(),ext=(filename.split(".").pop()||"bin").toLowerCase().replace(/[^a-z0-9]/g,"").slice(0,10)||"bin",objectKey=`projects/${projectId}/originals/${assetId}.${ext}`;
      await sql`insert into assets(id,project_id,kind,object_key,bucket_name,original_filename,mime_type,byte_size,upload_status) values(${assetId}::uuid,${projectId}::uuid,'original',${objectKey},${MEDIA_BUCKET},${filename},${contentType},${size},'uploading')`;
      try {
        const s3=storageClient(env);await s3.send(new PutBucketCorsCommand({Bucket:MEDIA_BUCKET,CORSConfiguration:{CORSRules:[{AllowedOrigins:[url.origin],AllowedMethods:["PUT","GET","HEAD"],AllowedHeaders:["*"],ExposeHeaders:["ETag"],MaxAgeSeconds:3600}]}}));
        const started=await s3.send(new CreateMultipartUploadCommand({Bucket:MEDIA_BUCKET,Key:objectKey,ContentType:contentType}));if(!started.UploadId)throw new Error("Storage did not return a multipart upload ID.");
        await sql`update assets set upload_id=${started.UploadId} where id=${assetId}::uuid`;
        return json({asset:{id:assetId,project_id:projectId,filename,content_type:contentType,byte_size:size,status:"uploading"},upload:{upload_id:started.UploadId,chunk_size:8388608}},201);
      }catch(error){await sql`update assets set upload_status='failed' where id=${assetId}::uuid`;logError("storage_multipart_start_failed",error,{asset_id:assetId,stage:"create_multipart"});throw error;}
    }
    const partUrl=pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/part-url$/i);
    if(partUrl&&request.method==="POST"){
      let body:{part_number?:number;upload_id?:string};try{body=await request.json() as typeof body}catch{return json({error:"Invalid request."},400)}
      const n=Number(body.part_number);if(!Number.isInteger(n)||n<1||n>10000)return json({error:"Invalid part number."},400);
      const sql=neon(env.DATABASE_URL),rows=await sql`select a.object_key,a.bucket_name,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${partUrl[1]}::uuid and p.owner_id=${OWNER_ID}::uuid and a.upload_status='uploading' and a.deleted_at is null limit 1`;
      if(!rows.length||!rows[0].upload_id||rows[0].upload_id!==body.upload_id)return json({error:"Upload session not found or expired."},404);
      const signed=await getSignedUrl(storageClient(env),new UploadPartCommand({Bucket:String(rows[0].bucket_name),Key:String(rows[0].object_key),UploadId:String(rows[0].upload_id),PartNumber:n}),{expiresIn:900});return json({url:signed});
    }
    const listParts=pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/parts$/i);
    if(listParts&&request.method==="GET"){
      const uploadId=url.searchParams.get("upload_id")||"";
      if(!uploadId)return json({error:"Upload session is required."},400);
      const sql=neon(env.DATABASE_URL),rows=await sql`select a.object_key,a.bucket_name,a.upload_id,a.upload_status,a.byte_size from assets a join projects p on p.id=a.project_id where a.id=${listParts[1]}::uuid and p.owner_id=${OWNER_ID}::uuid and a.deleted_at is null limit 1`;
      if(!rows.length)return json({error:"Upload session not found or expired."},404);
      if(rows[0].upload_status==="ready")return json({completed:true,parts:[]});
      if(rows[0].upload_status!=="uploading"||!rows[0].upload_id||rows[0].upload_id!==uploadId)return json({error:"Upload session not found or expired."},404);
      const s3=storageClient(env);
      const storedSize=await storedObjectSize(s3,String(rows[0].bucket_name),String(rows[0].object_key));
      if(storedSize!==null) {
        if(storedSize!==Number(rows[0].byte_size))return json({error:"Stored file size does not match the selected file."},409);
        await sql`update assets set upload_status='ready',uploaded_at=coalesce(uploaded_at,now()),upload_id=null where id=${listParts[1]}::uuid and upload_status='uploading'`;
        return json({completed:true,parts:[]});
      }
      const parts:Array<{part_number:number;etag:string;size:number}>=[];let marker:string|undefined;
      for(let page=0;page<10;page++){
        const result=await storageClient(env).send(new ListPartsCommand({Bucket:String(rows[0].bucket_name),Key:String(rows[0].object_key),UploadId:uploadId,PartNumberMarker:marker}));
        for(const part of result.Parts||[])if(part.PartNumber&&part.ETag)parts.push({part_number:part.PartNumber,etag:part.ETag,size:Number(part.Size||0)});
        if(!result.IsTruncated)break;
        marker=result.NextPartNumberMarker;
        if(!marker)throw new Error("Storage returned an incomplete multipart part listing.");
      }
      return json({parts});
    }
    const abortUpload=pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/upload$/i);
    if(abortUpload&&request.method==="DELETE"){
      const sql=neon(env.DATABASE_URL),rows=await sql`select a.id,a.object_key,a.bucket_name,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${abortUpload[1]}::uuid and p.owner_id=${OWNER_ID}::uuid and a.upload_status='uploading' and a.deleted_at is null limit 1`;
      if(!rows.length)return json({error:"Unfinished upload not found."},404);
      const asset=rows[0];
      if(asset.upload_id)await storageClient(env).send(new AbortMultipartUploadCommand({Bucket:String(asset.bucket_name),Key:String(asset.object_key),UploadId:String(asset.upload_id)}));
      await sql`update assets set upload_status='failed',upload_id=null where id=${asset.id}::uuid`;
      return json({discarded:true});
    }
    const completeAsset=pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/complete$/i);
    if(completeAsset&&request.method==="POST"){
      let body:{upload_id?:string;parts?:Array<{PartNumber:number;ETag:string}>};try{body=await request.json() as typeof body}catch{return json({error:"Invalid completion data."},400)}
      if(!Array.isArray(body.parts)||!body.parts.length||body.parts.length>10000||body.parts.some(p=>!Number.isInteger(p.PartNumber)||p.PartNumber<1||typeof p.ETag!=="string"||!p.ETag))return json({error:"Invalid part list."},400);
      const sql=neon(env.DATABASE_URL);await sql`insert into app_owner(id) values(${OWNER_ID}::uuid) on conflict(id) do nothing`;
      const rows=await sql`select a.id,a.object_key,a.bucket_name,a.byte_size,a.upload_status,a.upload_id from assets a join projects p on p.id=a.project_id where a.id=${completeAsset[1]}::uuid and p.owner_id=${OWNER_ID}::uuid and a.deleted_at is null limit 1`;
      if(!rows.length)return json({error:"Asset not found."},404);const asset=rows[0];if(asset.upload_status==="ready")return json({asset:{id:asset.id,status:"ready",byte_size:asset.byte_size}});
      if(asset.upload_status!=="uploading"||!asset.upload_id||asset.upload_id!==body.upload_id)return json({error:"Upload session is not active."},409);
      const parts=body.parts.sort((a,b)=>a.PartNumber-b.PartNumber).map(p=>({PartNumber:p.PartNumber,ETag:p.ETag}));
      const s3=storageClient(env);
      let actual=await storedObjectSize(s3,String(asset.bucket_name),String(asset.object_key));
      if(actual===null) {
        try {
          await s3.send(new CompleteMultipartUploadCommand({Bucket:String(asset.bucket_name),Key:String(asset.object_key),UploadId:String(asset.upload_id),MultipartUpload:{Parts:parts}}));
        } catch(error) {
          // A previous completion may have succeeded even if its verification response was lost.
          actual=await storedObjectSize(s3,String(asset.bucket_name),String(asset.object_key));
          if(actual===null) {
            logError("storage_multipart_complete_failed",error,{asset_id:String(asset.id),part_count:parts.length,stage:"complete_multipart"});
            throw error;
          }
        }
        if(actual===null)actual=await storedObjectSize(s3,String(asset.bucket_name),String(asset.object_key));
      }
      if(actual===null)throw new Error("Storage verification failed: completed object was not found.");
      if(actual!==Number(asset.byte_size))return json({error:"Uploaded file size does not match the selected file."},409);
      const updated=await sql`update assets set upload_status='ready',uploaded_at=now(),upload_id=null where id=${asset.id}::uuid returning id,project_id,original_filename,mime_type,byte_size,created_at,uploaded_at`;return json({asset:{...updated[0],status:"ready"}});
    }
    if(pathname==="/api/assets"&&request.method==="GET") {
      const sql=neon(env.DATABASE_URL);await sql`insert into app_owner(id) values(${OWNER_ID}::uuid) on conflict(id) do nothing`;
      const rows=await sql`select a.id,a.project_id,a.kind,a.original_filename,a.mime_type,a.byte_size,a.upload_status,a.created_at,a.uploaded_at from assets a join projects p on p.id=a.project_id where p.owner_id=${OWNER_ID}::uuid and a.deleted_at is null order by a.created_at desc limit 100`;
      return json({assets:rows});
    }
    const downloadAsset=pathname.match(/^\/api\/assets\/([0-9a-f-]{36})\/download-url$/i);
    if(downloadAsset&&request.method==="GET") {
      const sql=neon(env.DATABASE_URL);await sql`insert into app_owner(id) values(${OWNER_ID}::uuid) on conflict(id) do nothing`;
      const rows=await sql`select a.object_key,a.bucket_name,a.mime_type,a.original_filename from assets a join projects p on p.id=a.project_id where a.id=${downloadAsset[1]}::uuid and p.owner_id=${OWNER_ID}::uuid and a.upload_status='ready' and a.deleted_at is null limit 1`;
      if(!rows.length)return json({error:"Asset not found."},404);
      const asset=rows[0];const s3=storageClient(env);
      const urlSigned=await getSignedUrl(s3,new GetObjectCommand({Bucket:String(asset.bucket_name),Key:String(asset.object_key),ResponseContentType:String(asset.mime_type||"application/octet-stream"),ResponseContentDisposition:`attachment; filename="${safeFilename(String(asset.original_filename||"download"))}"`}),{expiresIn:300});
      return json({download:{url:urlSigned,expires_in:300}});
    }
    const deleteAsset=pathname.match(/^\/api\/assets\/([0-9a-f-]{36})$/i);
    if(deleteAsset&&request.method==="DELETE") {
      const sql=neon(env.DATABASE_URL);await sql`insert into app_owner(id) values(${OWNER_ID}::uuid) on conflict(id) do nothing`;
      const rows=await sql`select a.id,a.object_key,a.bucket_name from assets a join projects p on p.id=a.project_id where a.id=${deleteAsset[1]}::uuid and p.owner_id=${OWNER_ID}::uuid and a.deleted_at is null limit 1`;
      if(!rows.length)return json({error:"Asset not found."},404);
      const asset=rows[0];const s3=storageClient(env);
      await deleteStoredObject(s3,String(asset.bucket_name),String(asset.object_key));
      await sql`update assets set upload_status='deleted',deleted_at=now(),upload_id=null where id=${asset.id}::uuid`;
      return json({deleted:true});
    }

    if(pathname==="/api/jobs"&&request.method==="GET"){
      const rows=await neon(env.DATABASE_URL)`select id,product,job_type,status,mode,stage,progress,attempt,error_code,created_at,updated_at,completed_at,cancel_requested_at,last_checkpoint from jobs order by created_at desc limit 30`;
      return json({jobs:rows});
    }
    if(pathname==="/api/jobs/test"&&request.method==="POST"){
      const origin=request.headers.get("origin");if(origin&&origin!==url.origin)return json({error:"Invalid request origin."},403);
      if(!env.GITHUB_DISPATCH_TOKEN)return json({error:"Job dispatch is not configured yet.",diagnostic_stage:"github_dispatch_configuration"},503);
      let body:{mode?:string;idempotency_key?:string;simulate_failure?:boolean};try{body=await request.json() as typeof body}catch{return json({error:"Invalid request."},400)}
      const mode=body.mode||"automatic";if(!["automatic","guided","manual"].includes(mode))return json({error:"Invalid job mode."},400);
      if(body.idempotency_key!==undefined&&(typeof body.idempotency_key!=="string"||body.idempotency_key.length<1||body.idempotency_key.length>128))return json({error:"Invalid idempotency key."},400);
      let diagnosticStage="database_job_insert";
      try {
        const key=body.idempotency_key||crypto.randomUUID();const sql=neon(env.DATABASE_URL);
        const rows=await sql`insert into jobs(product,job_type,status,mode,idempotency_key,payload,max_attempts)
          values('CREATE','foundation_test','queued',${mode},${key},jsonb_build_object('kind','foundation_test','simulate_failure',${body.simulate_failure===true}::boolean),${MAX_ATTEMPTS})
          on conflict(idempotency_key) do nothing returning id,product,job_type,status,mode,progress,stage,attempt,created_at`;
        let job=rows[0];if(!job){diagnosticStage="database_idempotency_lookup";const existing=await sql`select id,product,job_type,status,mode,progress,stage,attempt,created_at from jobs where idempotency_key=${key} limit 1`;job=existing[0];if(!job)throw new Error("Job insert returned no row and no existing idempotent job was found.");return json({job,reused:true})}
        diagnosticStage="database_job_event_insert";
        await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${job.id}::uuid,'created','queued',jsonb_build_object('source','owner_dashboard'))`;
        diagnosticStage="github_dispatch";
        if(!await sendJob(String(job.id),env))return json({error:"GitHub Actions dispatch did not complete. Check the Worker error log for the dispatch result.",diagnostic_stage:diagnosticStage,job_id:job.id},502);
        return json({job},202);
      } catch(error) {
        const detail=error instanceof Error?error.message:String(error);
        logError("job_start_stage_failed",error,{diagnostic_stage:diagnosticStage});
        const safeDetail=detail.replace(/(postgres(?:ql)?:\/\/)[^\s]+/gi,"[database connection details redacted]").slice(0,400);
        return json({error:"Job start failed.",diagnostic_stage:diagnosticStage,diagnostic_message:safeDetail},500);
      }
    }
    const cancel=pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/cancel$/i);
    if(cancel&&request.method==="POST"){
      const sql=neon(env.DATABASE_URL);const rows=await sql`update jobs set status=case when status='queued' then 'cancelled' else status end,
        cancel_requested_at=now(),completed_at=case when status='queued' then now() else completed_at end,
        stage=case when status='queued' then 'cancelled' else 'cancellation_requested' end,updated_at=now()
        where id=${cancel[1]}::uuid and status in ('queued','running') returning id,status`;
      if(!rows.length)return json({error:"This job can no longer be cancelled."},409);
      await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${cancel[1]}::uuid,'cancellation_requested',${rows[0].status==='cancelled'?'cancelled':'cancellation_requested'},'{}'::jsonb)`;
      return json({job:rows[0]});
    }
    const retry=pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/retry$/i);
    if(retry&&request.method==="POST"){
      const sql=neon(env.DATABASE_URL);const rows=await sql`update jobs set status='queued',error_code=null,completed_at=null,cancel_requested_at=null,heartbeat_at=null,stage='retry_queued',updated_at=now()
        where id=${retry[1]}::uuid and status='failed' and attempt < max_attempts returning id`;
      if(!rows.length)return json({error:"Only failed jobs with attempts remaining can be retried."},409);
      await sql`insert into job_events(job_id,event_type,stage,safe_details) values(${retry[1]}::uuid,'retry_queued','retry_queued',jsonb_build_object('source','owner_dashboard'))`;
      if(!await sendJob(String(rows[0].id),env))return json({error:"Retry could not be dispatched."},502);
      return json({queued:true});
    }
    const events=pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/events$/i);
    if(events&&request.method==="GET"){
      const rows=await neon(env.DATABASE_URL)`select id,event_type,stage,safe_details,created_at from job_events where job_id=${events[1]}::uuid order by created_at desc limit 100`;
      return json({events:rows});
    }
    const jobMatch=pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/i);
    if(jobMatch&&request.method==="GET"){
      const rows=await neon(env.DATABASE_URL)`select id,product,job_type,status,mode,stage,progress,attempt,max_attempts,error_code,created_at,updated_at,completed_at,cancel_requested_at,last_checkpoint from jobs where id=${jobMatch[1]}::uuid limit 1`;
      return rows.length?json({job:rows[0]}):json({error:"Job not found."},404);
    }
    return json({error:"Not found."},404);
  }
  return env.ASSETS.fetch(request);
}
export default {
  async fetch(request:Request,env:Env){
    const requestId=crypto.randomUUID();
    try {
      const response=await route(request,env);
      const headers=new Headers(response.headers);
      headers.set("x-reelforge-request-id",requestId);
      return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
    } catch(error) {
      const url=new URL(request.url);
      logError("unhandled_request_exception",error,{request_id:requestId,method:request.method,path:url.pathname});
      return json({error:"Internal service error.",request_id:requestId},500,{"x-reelforge-request-id":requestId});
    }
  },
  async scheduled(_controller:unknown,env:Env,ctx:{waitUntil(promise:Promise<unknown>):void}) {
    ctx.waitUntil(recoverJobs(env).catch(error=>{logError("scheduled_recovery_failed",error);}));
    ctx.waitUntil(cleanupAbandonedUploads(env).catch(error=>{logError("scheduled_asset_cleanup_failed",error);}));
  }
};
