import { useEffect, useState } from "react";
import { hashUploadChunk, listUploadCheckpoints, removeUploadCheckpoint, requestPersistentStorage, saveUploadCheckpoint, type UploadCheckpoint } from "./upload-checkpoints";

type Product = "WATCH" | "EDIT" | "CREATE";
type Mode = "automatic" | "guided" | "manual";
type View = "overview" | "media" | "activity";
type Job = {id:string;product:string;job_type:string;status:string;mode:string;stage:string|null;progress:number;attempt:number;max_attempts?:number;error_code?:string|null;created_at:string;cancel_requested_at?:string|null;last_checkpoint?:Record<string,unknown>};
type JobEvent = {id:number;event_type:string;stage:string|null;safe_details:Record<string,unknown>;created_at:string};
type Asset = {id:string;project_id:string;kind:string;original_filename:string|null;mime_type:string|null;byte_size:number;upload_status:string;created_at:string};
type UploadProgress = {phase:"preparing"|"uploading"|"waiting"|"resuming"|"verifying"|"complete"|"failed";loaded:number;total:number;percent:number};
class ApiError extends Error { requestId?:string; status:number; constructor(message:string,status:number,requestId?:string){super(message);this.name="ApiError";this.status=status;this.requestId=requestId;} }
const products: {id:Product;label:string;title:string;description:string;number:string}[] = [
  {id:"WATCH",label:"UNDERSTAND",title:"Explore every moment",description:"Analyse a video and ask questions about what happens.",number:"01"},
  {id:"EDIT",label:"TRANSFORM",title:"Shape the story",description:"Refine footage with controlled, non-destructive edits.",number:"02"},
  {id:"CREATE",label:"GENERATE",title:"Create from an idea",description:"Build motion-graphics videos without source footage.",number:"03"}
];
async function api(path:string,init?:RequestInit){
  let response:Response;
  try { response=await fetch(path,{...init,headers:{"content-type":"application/json",...init?.headers},credentials:"same-origin"}); }
  catch(error){throw error;}
  const body=await response.json().catch(()=>({}));
  const requestId=response.headers.get("x-reelforge-request-id")||(typeof body.request_id==="string"?body.request_id:undefined);
  if(!response.ok) throw new ApiError(typeof body.error==="string"?body.error:`HTTP ${response.status} ${response.statusText}`,response.status,requestId);
  return body;
}
function errorMessage(error:unknown,fallback:string){
  const message=error instanceof Error?error.message:fallback;
  return error instanceof ApiError&&error.requestId?`${message} · Request ID: ${error.requestId}`:message;
}
function readable(value:string){return value.replace(/_/g," ").replace(/\b\w/g,c=>c.toUpperCase());}

export default function App(){
  const [session,setSession]=useState<{authenticated:boolean}|null>(null);
  const [password,setPassword]=useState("");
  const [showPassword,setShowPassword]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [mode,setMode]=useState<Mode>("automatic");
  const [selected,setSelected]=useState<Product|null>(null);
  const [view,setView]=useState<View>("overview");
  const [status,setStatus]=useState("Connecting");
  const [jobs,setJobs]=useState<Job[]>([]);
  const [jobsError,setJobsError]=useState("");
  const [jobBusy,setJobBusy]=useState(false);
  const [simulateFailure,setSimulateFailure]=useState(false);
  const [events,setEvents]=useState<JobEvent[]>([]);
  const [eventsFor,setEventsFor]=useState<string|null>(null);
  const [selectedFile,setSelectedFile]=useState<File|null>(null);
  const [uploadBusy,setUploadBusy]=useState(false);
  const [uploadError,setUploadError]=useState("");
  const [uploadProgress,setUploadProgress]=useState<UploadProgress|null>(null);
  const [assets,setAssets]=useState<Asset[]>([]);
  const [checkpoints,setCheckpoints]=useState<UploadCheckpoint[]>([]);
  const [resumeTarget,setResumeTarget]=useState<UploadCheckpoint|null>(null);
  const [requestKey,setRequestKey]=useState(()=>{
    const saved=sessionStorage.getItem("rf_test_job_idempotency");
    if(saved)return saved;
    const key=crypto.randomUUID();sessionStorage.setItem("rf_test_job_idempotency",key);return key;
  });

  useEffect(()=>{
    api("/api/session").then(async s=>{
      setSession(s);
      const health=await api("/api/health").catch(()=>({database:"unavailable"}));
      setStatus(health.database==="connected"?"Connected":"Unavailable");
    }).catch(()=>{setSession({authenticated:false});setStatus("Unavailable");});
  },[]);

  async function loadAssets(){
    try{const result=await api("/api/assets");setAssets(result.assets||[]);}catch(e){setUploadError(errorMessage(e,"Could not load media."));}
  }
  async function loadCheckpoints(){
    try{setCheckpoints(await listUploadCheckpoints());}catch(e){setUploadError(errorMessage(e,"Could not load saved uploads."));}
  }
  useEffect(()=>{if(session?.authenticated)void loadCheckpoints();},[session?.authenticated]);
  useEffect(()=>{
    if(session?.authenticated&&(view==="media"||(selected&&selected!=="CREATE")))void loadAssets();
  },[session?.authenticated,selected,view]);

  async function loadJobs(){
    try{const result=await api("/api/jobs");setJobs(result.jobs||[]);setJobsError("");}
    catch(e){setJobsError(errorMessage(e,"Could not load activity."));}
  }
  useEffect(()=>{
    if(!session?.authenticated)return;
    void loadJobs();
    const timer=window.setInterval(()=>void loadJobs(),5000);
    return()=>window.clearInterval(timer);
  },[session?.authenticated]);

  async function signIn(e:React.FormEvent){
    e.preventDefault();setBusy(true);setError("");
    try{const s=await api("/api/login",{method:"POST",body:JSON.stringify({password})});setSession(s);setPassword("");setStatus("Connected");}
    catch(e){setError(errorMessage(e,"Sign-in failed."));}
    finally{setBusy(false);}
  }
  async function signOut(){
    await api("/api/logout",{method:"POST"}).catch(()=>undefined);
    setSession({authenticated:false});setSelected(null);setJobs([]);
  }
  async function startTest(){
    setJobBusy(true);setJobsError("");
    try{
      await api("/api/jobs/test",{method:"POST",body:JSON.stringify({mode,idempotency_key:requestKey,simulate_failure:simulateFailure})});
      const nextKey=crypto.randomUUID();sessionStorage.setItem("rf_test_job_idempotency",nextKey);setRequestKey(nextKey);
      await loadJobs();
    }catch(e){setJobsError(errorMessage(e,"Could not start the job."));}
    finally{setJobBusy(false);}
  }
  async function jobAction(id:string,action:"cancel"|"retry"){
    setJobBusy(true);setJobsError("");
    try{await api("/api/jobs/"+id+"/"+action,{method:"POST"});await loadJobs();}
    catch(e){setJobsError(errorMessage(e,"Job action failed."));}
    finally{setJobBusy(false);}
  }
  function waitForNetwork():Promise<void>{
    if(navigator.onLine)return Promise.resolve();
    setUploadProgress(current=>current?{...current,phase:"waiting"}:null);
    return new Promise(resolve=>{const done=()=>{window.removeEventListener("online",done);resolve();};window.addEventListener("online",done,{once:true});});
  }
  async function putPart(url:string,blob:Blob,partNumber:number):Promise<string>{
    return new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest();xhr.open("PUT",url);xhr.timeout=120000;
      xhr.onload=()=>{if(xhr.status>=200&&xhr.status<300){const etag=xhr.getResponseHeader("ETag");if(etag){resolve(etag);return;}reject(new Error("Part "+partNumber+" uploaded but storage did not expose its ETag. Check bucket CORS ExposeHeaders."));return;}reject(new Error("Storage rejected part "+partNumber+" with HTTP "+xhr.status+" at "+new URL(url).host+": "+(xhr.responseText||"").slice(0,160)));};
      xhr.onerror=()=>reject(new Error("Network error on part "+partNumber+"; host="+new URL(url).host+"; online="+navigator.onLine+"; readyState="+xhr.readyState+"; status="+xhr.status));
      xhr.ontimeout=()=>reject(new Error("Timed out uploading part "+partNumber+" to "+new URL(url).host));
      xhr.onabort=()=>reject(new Error("Upload aborted on part "+partNumber));
      xhr.send(blob);
    });
  }
  async function uploadFile(){
    if(!selectedFile||!selected||selected==="CREATE")return;
    await transferFile(selectedFile);
  }
  async function transferFile(file:File,existing?:UploadCheckpoint){
    setUploadBusy(true);setUploadError("");setUploadProgress({phase:"preparing",loaded:0,total:file.size,percent:0});
    let checkpoint=existing;
    try{
      await requestPersistentStorage();
      if(checkpoint){
        if(file.name!==checkpoint.filename||file.size!==checkpoint.size||file.lastModified!==checkpoint.lastModified)throw new Error("This is not the same file. Select the original file to resume safely.");
        const server=await api("/api/assets/"+checkpoint.assetId+"/parts?upload_id="+encodeURIComponent(checkpoint.uploadId));
        if(server.completed){await removeUploadCheckpoint(checkpoint.assetId);setCheckpoints(await listUploadCheckpoints());setUploadProgress({phase:"complete",loaded:file.size,total:file.size,percent:100});setSelectedFile(null);setResumeTarget(null);await loadAssets();return;}
        const serverParts=Array.isArray(server.parts)?server.parts as Array<{part_number:number;etag:string;size:number}>:[];
        const confirmed:Array<{PartNumber:number;ETag:string}>=[];
        let confirmedBytes=0;
        for(const remote of serverParts){
          const local=checkpoint.parts[String(remote.part_number)];
          if(!local?.sha256)throw new Error("A stored part is missing its local verification checkpoint. Discard this upload and start again.");
          const blob=file.slice((remote.part_number-1)*checkpoint.chunkSize,Math.min(remote.part_number*checkpoint.chunkSize,file.size));
          if(blob.size!==remote.size||await hashUploadChunk(blob)!==local.sha256)throw new Error("The selected file does not match the saved upload. No more data was uploaded.");
          confirmed.push({PartNumber:remote.part_number,ETag:remote.etag});confirmedBytes+=blob.size;
          checkpoint.parts[String(remote.part_number)]={...local,etag:remote.etag};
        }
        checkpoint.updatedAt=Date.now();await saveUploadCheckpoint(checkpoint);
        setUploadProgress({phase:"resuming",loaded:confirmedBytes,total:file.size,percent:Math.round(confirmedBytes/file.size*100)});
        const confirmedNumbers=new Set(confirmed.map(p=>p.PartNumber));
        for(let part=1;part<=checkpoint.totalParts;part++){
          if(confirmedNumbers.has(part))continue;
          const blob=file.slice((part-1)*checkpoint.chunkSize,Math.min(part*checkpoint.chunkSize,file.size));
          const sha256=await hashUploadChunk(blob),saved=checkpoint.parts[String(part)];
          if(saved&&saved.sha256!==sha256)throw new Error("The selected file does not match the saved upload. No more data was uploaded.");
          checkpoint.parts[String(part)]={sha256,size:blob.size,etag:null};checkpoint.updatedAt=Date.now();await saveUploadCheckpoint(checkpoint);
          let etag="";
          for(let attempt=1;attempt<=8&&!etag;attempt++){
            await waitForNetwork();
            try{
              const ticket=await api("/api/assets/"+checkpoint.assetId+"/part-url",{method:"POST",body:JSON.stringify({upload_id:checkpoint.uploadId,part_number:part})});
              etag=await putPart(ticket.url,blob,part);
            }catch(error){
              const message=error instanceof Error?error.message:String(error),retryable=!navigator.onLine||/Network error|Timed out|HTTP 5\\d\\d|HTTP 408|HTTP 429/i.test(message);
              if(!retryable||attempt===8)throw new Error("Upload stopped at part "+part+"/"+checkpoint.totalParts+" (attempt "+attempt+"): "+message);
              setUploadProgress({phase:"waiting",loaded:confirmedBytes,total:file.size,percent:Math.round(confirmedBytes/file.size*100)});
              if(!navigator.onLine)await waitForNetwork();else await new Promise(resolve=>window.setTimeout(resolve,Math.min(1000*attempt,5000)));
            }
          }
          checkpoint.parts[String(part)]={sha256,size:blob.size,etag};checkpoint.updatedAt=Date.now();await saveUploadCheckpoint(checkpoint);
          confirmed.push({PartNumber:part,ETag:etag});confirmedBytes+=blob.size;
          setUploadProgress({phase:"uploading",loaded:confirmedBytes,total:file.size,percent:Math.min(99,Math.round(confirmedBytes/file.size*100))});
        }
        const completionParts=confirmed.sort((a,b)=>a.PartNumber-b.PartNumber);
        setUploadProgress({phase:"verifying",loaded:file.size,total:file.size,percent:100});
        await api("/api/assets/"+checkpoint.assetId+"/complete",{method:"POST",body:JSON.stringify({upload_id:checkpoint.uploadId,parts:completionParts})});
        await removeUploadCheckpoint(checkpoint.assetId);setCheckpoints(await listUploadCheckpoints());
      }else{
        const projectResult=await api("/api/projects",{method:"POST",body:JSON.stringify({product:selected,title:file.name})});
        const projectId=projectResult.project.id as string;
        const signed=await api("/api/assets/upload-url",{method:"POST",body:JSON.stringify({project_id:projectId,filename:file.name,content_type:file.type||"application/octet-stream",byte_size:file.size})});
        const assetId=signed.asset.id as string,uploadId=signed.upload.upload_id as string,chunkSize=Number(signed.upload.chunk_size)||8388608,totalParts=Math.ceil(file.size/chunkSize);
        checkpoint={assetId,uploadId,projectId,filename:file.name,size:file.size,lastModified:file.lastModified,mimeType:file.type||"application/octet-stream",chunkSize,totalParts,parts:{},createdAt:Date.now(),updatedAt:Date.now()};
        await saveUploadCheckpoint(checkpoint);setCheckpoints(await listUploadCheckpoints());
        const parts:Array<{PartNumber:number;ETag:string}>=[];let confirmedBytes=0;
        for(let part=1;part<=totalParts;part++){
          const blob=file.slice((part-1)*chunkSize,Math.min(part*chunkSize,file.size)),sha256=await hashUploadChunk(blob);
          checkpoint.parts[String(part)]={sha256,size:blob.size,etag:null};checkpoint.updatedAt=Date.now();await saveUploadCheckpoint(checkpoint);
          let etag="";
          for(let attempt=1;attempt<=8&&!etag;attempt++){
            await waitForNetwork();
            if(attempt>1)setUploadProgress({phase:"resuming",loaded:confirmedBytes,total:file.size,percent:Math.round(confirmedBytes/file.size*100)});
            try{
              const ticket=await api("/api/assets/"+assetId+"/part-url",{method:"POST",body:JSON.stringify({upload_id:uploadId,part_number:part})});
              etag=await putPart(ticket.url,blob,part);
            }catch(error){
              const message=error instanceof Error?error.message:String(error),retryable=!navigator.onLine||/Network error|Timed out|HTTP 5\\d\\d|HTTP 408|HTTP 429/i.test(message);
              if(!retryable||attempt===8)throw new Error("Upload stopped at part "+part+"/"+totalParts+" (attempt "+attempt+"): "+message);
              setUploadProgress({phase:"waiting",loaded:confirmedBytes,total:file.size,percent:Math.round(confirmedBytes/file.size*100)});
              if(!navigator.onLine)await waitForNetwork();else await new Promise(resolve=>window.setTimeout(resolve,Math.min(1000*attempt,5000)));
            }
          }
          checkpoint.parts[String(part)]={sha256,size:blob.size,etag};checkpoint.updatedAt=Date.now();await saveUploadCheckpoint(checkpoint);
          parts.push({PartNumber:part,ETag:etag});confirmedBytes+=blob.size;
          setUploadProgress({phase:"uploading",loaded:confirmedBytes,total:file.size,percent:Math.min(99,Math.round(confirmedBytes/file.size*100))});
        }
        setUploadProgress({phase:"verifying",loaded:file.size,total:file.size,percent:100});
        await api("/api/assets/"+assetId+"/complete",{method:"POST",body:JSON.stringify({upload_id:uploadId,parts})});
        await removeUploadCheckpoint(assetId);setCheckpoints(await listUploadCheckpoints());
      }
      setUploadProgress({phase:"complete",loaded:file.size,total:file.size,percent:100});setSelectedFile(null);setResumeTarget(null);
      const picker=document.getElementById("media-file") as HTMLInputElement|null;if(picker)picker.value="";
      await loadAssets();
    }catch(e){setUploadProgress(current=>current?{...current,phase:"failed"}:null);setUploadError(errorMessage(e,"Upload failed."));}
    finally{setUploadBusy(false);}
  }
  async function discardUpload(assetId:string){
    try{await api("/api/assets/"+assetId+"/upload",{method:"DELETE"});await removeUploadCheckpoint(assetId);setCheckpoints(await listUploadCheckpoints());await loadAssets();}
    catch(e){setUploadError(errorMessage(e,"Could not discard this upload."));}
  }
  async function downloadAsset(id:string){
    try{const result=await api("/api/assets/"+id+"/download-url");window.open(result.download.url,"_blank","noopener,noreferrer");}
    catch(e){setUploadError(errorMessage(e,"Could not prepare download."));}
  }
  async function deleteAsset(id:string){
    try{await api("/api/assets/"+id,{method:"DELETE"});await loadAssets();}
    catch(e){setUploadError(errorMessage(e,"Could not delete media."));}
  }
  async function showEvents(id:string){
    if(eventsFor===id){setEventsFor(null);return;}
    try{const result=await api("/api/jobs/"+id+"/events");setEvents(result.events||[]);setEventsFor(id);}
    catch(e){setJobsError(errorMessage(e,"Could not load job history."));}
  }

  if(!session)return <main className="loading"><span className="brand-mark">R</span><span>{status}</span></main>;
  if(!session.authenticated)return <main className="auth-shell"><div className="auth-card">
    <div className="brand"><span className="brand-mark">R</span><span>REELFORGE</span></div>
    <p className="eyebrow">PRIVATE CREATIVE WORKSPACE</p><h1>Make every<br/><em>frame matter.</em></h1>
    <p className="auth-copy">A focused workspace for understanding, shaping and creating video.</p>
    <form onSubmit={signIn}><label htmlFor="password">Owner password</label><div className="password-field">
      <input id="password" type={showPassword?"text":"password"} autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} required/>
      <button className="password-toggle" type="button" onClick={()=>setShowPassword(value=>!value)} aria-label={showPassword?"Hide password":"Show password"} aria-pressed={showPassword}>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">{showPassword?<><path d="M3 3l18 18"/><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/><path d="M9.9 5.2A10.8 10.8 0 0 1 12 5c5 0 8.5 4.2 9.5 6.5a11.8 11.8 0 0 1-3.1 4.1"/><path d="M6.2 6.2A12.2 12.2 0 0 0 2.5 11.5C3.5 13.8 7 18 12 18c1 0 2-.2 2.9-.5"/></>:<><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></>}</svg>
      </button></div>
      {error&&<p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy||!password}>{busy?"Signing in…":"Enter studio"}<span>↗</span></button>
    </form>
    <p className="tiny">Private access · Secure session</p>
  </div></main>;

  const navItems: {id:View;label:string;icon:string}[]=[{id:"overview",label:"Overview",icon:"⌂"},{id:"media",label:"Media library",icon:"▤"},{id:"activity",label:"Activity",icon:"◷"}];
  return <main className="app-shell">
    <header className="topbar">
      <button className="brand brand-button" onClick={()=>{setView("overview");setSelected(null);}} aria-label="ReelForge overview"><span className="brand-mark">R</span><span>REELFORGE</span></button>
      <div className="top-actions"><span className="connection"><i/> {status}</span><button className="quiet" onClick={signOut}>Sign out</button></div>
    </header>
    <div className="workspace">
      <aside className="sidebar">
        <p className="side-label">WORKSPACE</p>
        <nav aria-label="Main navigation">{navItems.map(item=><button key={item.id} className={view===item.id?"nav-item active":"nav-item"} onClick={()=>{setView(item.id);setSelected(null);}}><span className="nav-icon">{item.icon}</span>{item.label}{view===item.id&&<span className="nav-indicator"/>}</button>)}</nav>
        <div className="sidebar-bottom"><span className="sidebar-status"><i/> SYSTEM ONLINE</span><span className="sidebar-version">REELFORGE STUDIO</span></div>
      </aside>
      <div className="workspace-main">
        <div className="mobile-nav" aria-label="Main navigation">{navItems.map(item=><button key={item.id} className={view===item.id?"mobile-nav-item active":"mobile-nav-item"} onClick={()=>{setView(item.id);setSelected(null);}}>{item.label}</button>)}</div>
        {view==="overview"&&<>
          <section className="welcome">
            <div><p className="eyebrow">YOUR CREATIVE WORKSPACE</p><h1>Good work starts<br/><em>with a clear frame.</em></h1><p className="welcome-copy">Choose a workspace to get started. Your original media stays untouched.</p></div>
            <div className="mode-box"><span className="mode-caption">WORKING MODE</span><div className="mode-picker" aria-label="Working mode">{(["automatic","guided","manual"] as Mode[]).map(item=><button key={item} className={mode===item?"mode active":"mode"} onClick={()=>setMode(item)}>{item}</button>)}</div><small>{mode==="automatic"?"ReelForge handles the workflow.":mode==="guided"?"Review key decisions as you go.":"Stay in control of each step."}</small></div>
          </section>
          <div className="section-heading"><div><p className="eyebrow">YOUR TOOLS</p><h2>Choose a workspace</h2></div><span className="section-note">01 — 03</span></div>
          <section className="product-grid" aria-label="ReelForge products">
            {products.map(p=><button className={selected===p.id?"product-card selected":"product-card"} key={p.id} onClick={()=>setSelected(p.id)}>
              <div className="card-top"><span className="card-index">{p.number} / WORKSPACE</span><span className="arrow">↗</span></div>
              <p className="eyebrow">{p.label}</p><h2>{p.id}</h2><h3>{p.title}</h3><p className="card-description">{p.description}</p><span className="card-link">Open workspace <span>→</span></span>
            </button>)}
          </section>
          {selected&&<section className="selection-panel">
            <div className="media-panel-main">
              <div className="panel-heading"><div><p className="eyebrow">{selected} WORKSPACE</p><h2>{selected==="WATCH"?"Video intelligence":selected==="EDIT"?"AI-assisted editing":"Motion graphics"}</h2></div><span className="workspace-state">{selected==="CREATE"?"IN DEVELOPMENT":"MEDIA INPUT"}</span></div>
              <p className="panel-description">{selected==="WATCH"?"Upload source media to prepare it for analysis. Video analysis and grounded timeline chat are not enabled yet.":selected==="EDIT"?"Add source media to your editing workspace. Editing plans and final rendering are not enabled yet.":"The creation workspace is being prepared. It will generate motion-graphics videos from an idea without requiring source footage."}</p>
              {selected!=="CREATE"&&<>{checkpoints.length>0&&<div className="asset-list"><p className="eyebrow">UNFINISHED UPLOADS</p>{checkpoints.map(cp=><div className="asset-row" key={cp.assetId}><span><strong>{cp.filename}</strong><small>{Object.values(cp.parts).filter(p=>p.etag).length} saved parts · {(cp.size/1024/1024).toFixed(1)} MB</small></span><span className="asset-actions"><button className="text-action" disabled={uploadBusy} onClick={()=>{setResumeTarget(cp);const picker=document.getElementById("media-file") as HTMLInputElement|null;picker?.click();}}>Resume</button><button className="text-action danger-action" disabled={uploadBusy} onClick={()=>void discardUpload(cp.assetId)}>Discard</button></span></div>)}</div>}<div className="media-upload">
                <input id="media-file" type="file" accept="video/*,audio/*,image/*" onChange={e=>{const file=e.target.files?.[0]||null;setSelectedFile(file);setUploadProgress(null);setUploadError("");if(file&&resumeTarget)void transferFile(file,resumeTarget);}} disabled={uploadBusy}/>
                <button className="primary" disabled={!selectedFile||uploadBusy} onClick={()=>void uploadFile()}>{uploadBusy?"Uploading…":"Upload media"}<span>↗</span></button>
              </div></>}
              {uploadProgress&&<div className={`upload-progress ${uploadProgress.phase}`} role="status" aria-live="polite">
                <div className="upload-progress-head">
                  <span className="upload-orbit"><i/></span>
                  <span className="upload-progress-copy"><strong>{uploadProgress.phase==="preparing"?"Preparing upload":uploadProgress.phase==="uploading"?"Uploading your media":uploadProgress.phase==="waiting"?"Connection lost":uploadProgress.phase==="resuming"?"Reconnecting":uploadProgress.phase==="verifying"?"Verifying file":uploadProgress.phase==="complete"?"Upload complete":"Upload interrupted"}</strong>
                    <small>{uploadProgress.phase==="uploading"?`${(uploadProgress.loaded/1024/1024).toFixed(1)} MB of ${(uploadProgress.total/1024/1024).toFixed(1)} MB`:uploadProgress.phase==="waiting"?"Connection lost — waiting to reconnect":uploadProgress.phase==="resuming"?"Connection restored — resuming upload":uploadProgress.phase==="complete"?"Your file is safely stored.":uploadProgress.phase==="failed"?"Your original file remains on your device.":uploadProgress.phase==="verifying"?"Checking the uploaded file…":"Getting secure storage ready…"}</small>
                  </span>
                  <strong className="upload-percent">{uploadProgress.phase==="preparing"?"":`${uploadProgress.percent}%`}</strong>
                </div>
                <div className="upload-meter"><span style={{width:`${uploadProgress.percent}%`}}/></div>
              </div>}
              {uploadError&&<p className="error" role="alert">{uploadError}</p>}
              {selected!=="CREATE"&&assets.length>0&&<div className="asset-list">{assets.map(asset=><div className="asset-row" key={asset.id}>
                <span><strong>{asset.original_filename||"Media file"}</strong><small>{asset.upload_status==="ready"?"Ready":readable(asset.upload_status)}</small></span>
                <span className="asset-actions">{asset.upload_status==="ready"&&<button className="text-action" onClick={()=>void downloadAsset(asset.id)}>Open</button>}<button className="text-action danger-action" onClick={()=>void deleteAsset(asset.id)}>Delete</button></span>
              </div>)}</div>}
            </div>
            <button className="quiet close-workspace" onClick={()=>setSelected(null)} aria-label="Close workspace">×</button>
          </section>}
          <section className="overview-bottom"><div><p className="eyebrow">RECENT ACTIVITY</p><h2>Processing overview</h2><p>Track jobs, retries and processing history.</p></div><button className="secondary" onClick={()=>setView("activity")}>View activity <span>→</span></button></section>
          <div className="overview-jobs">{jobs.slice(0,3).length===0?<p className="empty-jobs">No processing activity yet.</p>:jobs.slice(0,3).map(job=><div className="mini-job" key={job.id}><span className="mini-job-name">{readable(job.job_type)}</span><span className={"job-status "+job.status}>{readable(job.status)}</span><span className="mini-job-time">{new Date(job.created_at).toLocaleDateString()}</span></div>)}</div>
        </>}
        {view==="media"&&<section className="page-section"><div className="page-title"><p className="eyebrow">YOUR FILES</p><h1>Media <em>library.</em></h1><p>Private source files and project media in one place.</p></div><div className="library-toolbar"><span>{assets.length} stored assets</span><button className="secondary" onClick={()=>{setView("overview");setSelected("WATCH");}}>Add media <span>↗</span></button></div>{assets.length===0?<div className="empty-library"><span className="empty-icon">▤</span><h2>Your library is ready</h2><p>Upload a video or audio file from WATCH or EDIT to see it here.</p><button className="secondary" onClick={()=>{setView("overview");setSelected("WATCH");}}>Go to WATCH <span>→</span></button></div>:<div className="library-grid">{assets.map(asset=><article className="library-card" key={asset.id}><div className="library-file-icon">▧</div><div className="library-file-info"><strong>{asset.original_filename||"Media file"}</strong><small>{(asset.byte_size/1024/1024).toFixed(1)} MB · {readable(asset.upload_status)}</small></div><div className="library-card-actions">{asset.upload_status==="ready"&&<button className="text-action" onClick={()=>void downloadAsset(asset.id)}>Open</button>}<button className="text-action danger-action" onClick={()=>void deleteAsset(asset.id)}>Delete</button></div></article>)}</div>}</section>}
        {view==="activity"&&<section className="page-section"><div className="page-title"><p className="eyebrow">SYSTEM MONITOR</p><h1>Processing <em>activity.</em></h1><p>Review job status, progress, recovery attempts and event history.</p></div><div className="activity-toolbar"><label className="test-toggle"><input type="checkbox" checked={simulateFailure} onChange={e=>setSimulateFailure(e.target.checked)}/> Simulate one failure</label><button className="primary job-start" disabled={jobBusy} onClick={()=>void startTest()}>{jobBusy?"Working…":simulateFailure?"Run recovery test":"Run system test"}<span>↗</span></button></div>
          {jobsError&&<p className="error" role="alert">{jobsError}</p>}
          {jobs.length===0?<p className="empty-jobs">No activity yet.</p>:<div className="job-list">{jobs.map(job=><article className="job-item" key={job.id}><div className="job-title-row"><div><strong>{readable(job.job_type)}</strong><span className={"job-status "+job.status}>{readable(job.status)}</span></div><span className="job-attempt">{job.attempt}/{job.max_attempts||3}</span></div><div className="job-stage">{readable(job.stage||"queued")} · {job.progress}%</div><div className="progress-track"><span style={{width:job.progress+"%"}}/></div>{job.error_code&&<p className="error-code">{readable(job.error_code)}</p>}{job.cancel_requested_at&&<p className="error-code">Cancellation requested</p>}<div className="job-actions"><button className="text-action" onClick={()=>void showEvents(job.id)}>{eventsFor===job.id?"Hide history":"History"}</button>{(job.status==="queued"||job.status==="running")&&<button className="text-action danger-action" disabled={jobBusy} onClick={()=>void jobAction(job.id,"cancel")}>Cancel</button>}{job.status==="failed"&&job.attempt<(job.max_attempts||3)&&<button className="text-action" disabled={jobBusy} onClick={()=>void jobAction(job.id,"retry")}>Retry</button>}</div>{eventsFor===job.id&&<div className="event-list">{events.map(event=><div className="event-row" key={event.id}><span>{readable(event.event_type)}</span><span>{event.stage?readable(event.stage):""}</span><time>{new Date(event.created_at).toLocaleString()}</time></div>)}</div>}</article>)}</div>}
        </section>}
        <footer><span>REELFORGE <span className="muted">· PRIVATE STUDIO</span></span><span>Private media · Secure workspace</span></footer>
      </div>
    </div>
  </main>;
}