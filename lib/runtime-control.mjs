import { createServer } from 'node:http';
import { mkdirSync,writeFileSync,readFileSync,readdirSync,unlinkSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID,randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { devToolsPortFile } from './paths.mjs';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export function pruneStaleRuntimeRecords(directory,{currentPid=process.pid,isAlive=pid=>{try{process.kill(pid,0);return true;}catch(e){return e?.code!=='ESRCH';}}}={}){
  if(!existsSync(directory))return[];
  const removed=[];
  for(const name of readdirSync(directory)){
    const match=name.match(/^(\d+)-[\da-f-]+\.json$/);
    if(!match)continue;
    const pid=Number(match[1]);
    if(!Number.isInteger(pid)||pid<=0||pid===currentPid)continue;
    if(!isAlive(pid)){
      const target=join(directory,name);
      try{unlinkSync(target);removed.push(target);}catch{}
    }
  }
  return removed;
}
export async function serveRuntime({directory,version,stop,health,exit=()=>process.exit(0)}){
  const token=randomBytes(24).toString('hex'),file=join(directory,`${process.pid}-${randomUUID()}.json`);
  const server=createServer(async(request,response)=>{
    if(request.headers.authorization!==`Bearer ${token}`){response.writeHead(403).end();return;}
    if(request.method==='GET'&&request.url==='/health'){
      try{response.setHeader('content-type','application/json');response.end(JSON.stringify({id:'agy-powertools',version,...await health()}));}catch{response.writeHead(503).end();}return;
    }
    if(request.method==='POST'&&request.url==='/stop'){
      try{await Promise.race([Promise.resolve().then(()=>stop({purge:request.headers['x-agy-purge']==='true'})),pause(3500)]);response.end('{}');}
      catch{response.writeHead(500).end('{}');}
      finally{try{unlinkSync(file);}catch{}server.close();setTimeout(exit,100).unref();}return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  mkdirSync(directory,{recursive:true});
  pruneStaleRuntimeRecords(directory);
  writeFileSync(file,JSON.stringify({id:'agy-powertools',version,port:server.address().port,token}),{mode:0o600});
  return async()=>{try{unlinkSync(file);}catch{}await new Promise(resolve=>server.close(resolve));};
}

export function runtimeRecords(directory){
  if(!existsSync(directory))return[];
  return readdirSync(directory).filter(name=>/^\d+-[\da-f-]+\.json$/.test(name)).flatMap(name=>{
    try{const record=JSON.parse(readFileSync(join(directory,name),'utf8'));return record.id==='agy-powertools'&&Number.isInteger(record.port)&&record.port>0&&record.port<65536&&/^[a-f\d]{48}$/.test(record.token)?[{...record,file:join(directory,name)}]:[];}catch{return[];}
  });
}
const isPidAlive=pid=>{try{process.kill(pid,0);return true;}catch(e){return e?.code!=='ESRCH';}};
const pidFromFile=file=>{const m=String(file||'').match(/(?:^|[\\/])(\d+)-[\da-f-]+\.json$/);return m?Number(m[1]):null;};
export async function stopRuntimes(directory,{purge=false}={}){
  pruneStaleRuntimeRecords(directory);
  const stoppedPids=[];
  await Promise.all(runtimeRecords(directory).map(async record=>{
    const pid=pidFromFile(record.file);
    try{
      const response=await fetch(`http://127.0.0.1:${record.port}/stop`,{method:'POST',headers:{authorization:`Bearer ${record.token}`,'x-agy-purge':String(purge)},signal:AbortSignal.timeout(8000)});
      if(response.status!==200&&response.status!==403)throw Error('插件暂时无法停止');
      if(pid&&pid!==process.pid)stoppedPids.push(pid);
    }catch(error){
      const code=error?.cause?.code||error?.code||'';
      const socketClosed=['ECONNREFUSED','ECONNRESET','UND_ERR_SOCKET','EPIPE'].includes(code);
      if(!socketClosed){
        await pause(150);
        if(!pid||pid===process.pid||isPidAlive(pid))throw Error('插件暂时无法停止，请重新打开客户端后重试');
      }
    }
    try{unlinkSync(record.file);}catch{}
  }));
  await pause(200);
  const waitUntil=Date.now()+1500;
  while(stoppedPids.length&&Date.now()<waitUntil){
    if(stoppedPids.every(pid=>!isPidAlive(pid)))break;
    await pause(100);
  }
}
// A hot-loaded window can be ready while the sidecar's first discovery poll is blocked.
export async function verifyRendererReadiness({installed,home,portFile},version){
  try{
    const port=Number(readFileSync(devToolsPortFile({home,portFile}),'utf8').split(/\r?\n/,1)[0]);
    if(!Number.isInteger(port)||port<1||port>65535)return null;
    const nativePath=join(installed,'lib','native-host.mjs');
    const {isHubTarget,connectCdp,nativeBundleHash}=await import(pathToFileURL(nativePath).href);
    if(typeof nativeBundleHash!=='function')return null;
    const expectedHash=nativeBundleHash();
    if(!/^[a-f\d]{16}$/.test(expectedHash))return null;
    const response=await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(1200)});
    if(!response.ok)return null;
    const targets=(await response.json()).filter(isHubTarget);
    const ready=await Promise.all(targets.map(async target=>{
      let client,timer;
      try{
        const url=new URL(target.webSocketDebuggerUrl);
        if(url.protocol!=='ws:'||url.hostname!=='127.0.0.1'||Number(url.port)!==port)return false;
        client=await connectCdp(url.href);
        const result=await Promise.race([
          client.send('Runtime.evaluate',{
            expression:'({origin:location.origin,top:window===window.top,version:globalThis.__agyPowertools?.version,hash:globalThis.__agyPowertools?.bundleHash,adapter:globalThis.__agyNativeAdapter?.version,healthy:globalThis.__agyPowertools?.status?.healthy})',
            returnByValue:true
          }),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1500);})
        ]);
        const view=result?.result?.value;
        return view?.top===true&&view.origin===new URL(target.url).origin&&view.version===version&&
          view.adapter===version&&view.hash===expectedHash&&view.healthy===true;
      }catch{return false;}
      finally{clearTimeout(timer);client?.socket.close();}
    }));
    return ready.some(Boolean)?{id:'agy-powertools',version,healthy:true,verification:'renderer'}:null;
  }catch{return null;}
}

export async function waitForRuntime(directory,version,{timeout=25000,verifyRenderer}={}){
  const end=Date.now()+timeout;
  let bootedStatus=null,bootedAt=0;
  while(Date.now()<end){
    for(const record of runtimeRecords(directory).filter(record=>record.version===version)){
      try{
        const response=await fetch(`http://127.0.0.1:${record.port}/health`,{headers:{authorization:`Bearer ${record.token}`},signal:AbortSignal.timeout(1500)});
        const status=await response.json();
        if(status.id==='agy-powertools'&&status.version===version){
          if(status.healthy===true)return status;
          if(!status.compatibilityError){
            if(!bootedAt)bootedAt=Date.now();
            bootedStatus=status;
          }else{
            bootedStatus=null;bootedAt=0;
          }
        }
      }catch(error){
        const pid=pidFromFile(record.file);
        if(verifyRenderer&&error?.name==='TimeoutError'&&pid&&isPidAlive(pid)){
          const ready=await verifyRenderer();
          if(ready)return ready;
        }
      }
    }
    if(bootedStatus&&Date.now()-bootedAt>=3500)return bootedStatus;
    await pause(250);
  }
  if(bootedStatus)return bootedStatus;
  throw Error('新版本未能正常启动');
}
