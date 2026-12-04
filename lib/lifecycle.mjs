import { existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,readdirSync,lstatSync,statSync,realpathSync,unlinkSync,openSync,closeSync,cpSync,rmdirSync } from 'node:fs';
import { join,resolve,relative,dirname,isAbsolute,sep } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { collectPackage,validatePackage,writePackage,sha256,safePackagePath,optionalComponentSetting } from './package.mjs';
import { atomicWriteFile,atomicWriteJson } from './atomic-fs.mjs';
import { createSettingsStore } from './settings.mjs';
import { stopRuntimes } from './runtime-control.mjs';
import { configureLaunchers,restoreLaunchers } from './launcher.mjs';

function pathsAt(home,root,configRoot=join(root,'config'),antigravityRoot=join(root,'antigravity'),linked={root:false,config:false,antigravity:false}){
  return {home,root,configRoot,antigravityRoot,linked,config:join(configRoot,'config.json'),hooks:join(configRoot,'hooks.json'),installed:join(configRoot,'plugins','agy-powertools'),data:join(antigravityRoot,'plugin_data','agy-powertools'),sidecars:join(antigravityRoot,'sidecar_data','agy-powertools'),brain:join(antigravityRoot,'brain')};
}
export function installationPaths(home=homedir()){
  home=resolve(home);
  return pathsAt(home,join(home,'.gemini'));
}
function safeLstat(path){try{return lstatSync(path);}catch(error){if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return null;throw error;}}
function escapesParent(rel){return rel==='..'||rel.startsWith('..'+sep)||(process.platform==='win32'&&rel.startsWith('../'));}
function isStrictSubpath(parent,child){const rel=relative(resolve(parent),resolve(child));return Boolean(rel&&!escapesParent(rel)&&!isAbsolute(rel));}
function isSameOrSubpath(parent,child){const rel=relative(resolve(parent),resolve(child));return !rel||(!escapesParent(rel)&&!isAbsolute(rel));}
function canonicalizePath(target){
  const resolved=resolve(target),tail=[];
  let cur=resolved;
  while(!existsSync(cur)){const parent=dirname(cur);if(parent===cur)return resolved;tail.unshift(relative(parent,cur));cur=parent;}
  let real=cur;
  try{real=realpathSync.native(cur);}catch{}
  return tail.length?join(real,...tail):real;
}
function resolveAllowedRootLink(resolvedRoot){
  let realRoot;
  try{realRoot=realpathSync.native(resolvedRoot);}catch{throw Error('目标目录符号链接无效');}
  if(!statSync(realRoot).isDirectory())throw Error('目标目录符号链接必须指向文件夹');
  if(resolve(dirname(realRoot))===resolve(realRoot))throw Error('目标目录符号链接不能指向根目录');
  return realRoot;
}
function assertDisjointLayout(paths){
  const homeReal=canonicalizePath(paths.home),rootReal=canonicalizePath(paths.root),cfgReal=canonicalizePath(paths.configRoot),agReal=canonicalizePath(paths.antigravityRoot);
  const managed=[join(cfgReal,'plugins','agy-powertools'),join(agReal,'plugin_data','agy-powertools'),join(agReal,'sidecar_data','agy-powertools')];
  for(let i=0;i<managed.length;i++)for(let j=0;j<managed.length;j++)if(i!==j&&isSameOrSubpath(managed[i],managed[j]))throw Error('目标目录结构冲突');
  for(const m of managed)for(const c of [homeReal,rootReal,cfgReal,agReal])if(isSameOrSubpath(m,c))throw Error('目标目录结构冲突');
  if((paths.linked.config&&isSameOrSubpath(cfgReal,rootReal))||(paths.linked.antigravity&&isSameOrSubpath(agReal,rootReal)))throw Error('目标目录结构冲突');
  if(isSameOrSubpath(cfgReal,agReal)||isSameOrSubpath(agReal,cfgReal))throw Error('目标目录结构冲突');
}
export function maintenancePaths(home=homedir(),{allowRootLink=true}={}){
  const logical=installationPaths(home);
  if(safeLstat(logical.home)?.isSymbolicLink())throw Error('目标目录不能是符号链接');
  // Pin relocated user containers (.gemini, config, antigravity) to their physical
  // destinations, but never resolve descendants: each must pass assertOwnedPath.
  const linked={root:false,config:false,antigravity:false};
  let root=logical.root;
  if(safeLstat(root)?.isSymbolicLink()){
    if(!allowRootLink)throw Error('目标目录不能是符号链接');
    root=resolveAllowedRootLink(root);
    linked.root=true;
  }
  let configRoot=join(root,'config');
  if(safeLstat(configRoot)?.isSymbolicLink()){
    if(!allowRootLink)throw Error('目标路径包含符号链接');
    configRoot=resolveAllowedRootLink(configRoot);
    linked.config=true;
  }
  let antigravityRoot=join(root,'antigravity');
  if(safeLstat(antigravityRoot)?.isSymbolicLink()){
    if(!allowRootLink)throw Error('目标路径包含符号链接');
    antigravityRoot=resolveAllowedRootLink(antigravityRoot);
    linked.antigravity=true;
  }
  const paths=pathsAt(logical.home,root,configRoot,antigravityRoot,linked);
  assertDisjointLayout(paths);
  return paths;
}
export function assertOwnedPath(root,target,{allowRootLink=false}={}){
  const resolvedRoot=resolve(root),resolvedTarget=resolve(target);
  const rel=relative(resolvedRoot,resolvedTarget);if(!rel||escapesParent(rel)||isAbsolute(rel))throw Error('目标路径越界');
  let base=resolvedRoot;
  const rootStat=safeLstat(resolvedRoot);
  if(rootStat?.isSymbolicLink()){
    if(!allowRootLink)throw Error('目标目录不能是符号链接');
    base=resolveAllowedRootLink(resolvedRoot);
  }
  let path=base;
  for(const part of rel.split(process.platform==='win32'?/[\\/]/:'/')){path=join(path,part);if(safeLstat(path)?.isSymbolicLink())throw Error('目标路径包含符号链接');}
  return resolvedTarget;
}
export function assertOwnedIn(paths,target){
  const resolvedTarget=resolve(target),resolvedRoot=resolve(paths.root),resolvedCfg=resolve(paths.configRoot??join(paths.root,'config')),resolvedAg=resolve(paths.antigravityRoot??join(paths.root,'antigravity'));
  if(resolvedTarget===resolvedRoot||resolvedTarget===resolvedCfg||resolvedTarget===resolvedAg)throw Error('目标路径越界');
  const candidates=[];
  if(paths.linked?.config&&isStrictSubpath(resolvedCfg,resolvedTarget))candidates.push(resolvedCfg);
  if(paths.linked?.antigravity&&isStrictSubpath(resolvedAg,resolvedTarget))candidates.push(resolvedAg);
  if(candidates.length){
    candidates.sort((a,b)=>b.length-a.length);
    return assertOwnedPath(candidates[0],resolvedTarget);
  }
  return assertOwnedPath(resolvedRoot,resolvedTarget);
}
export function assertExpectedRoots(paths,{expectedRoot,expectedConfigRoot,expectedAntigravityRoot}={},message='.gemini 目录已更改，请重新检查更新',{requireExpectedRoot=false}={}){
  if(expectedRoot==null){
    if(requireExpectedRoot||expectedConfigRoot!=null||expectedAntigravityRoot!=null)throw Error(message);
    return;
  }
  if(typeof expectedRoot!=='string'||!expectedRoot||!isAbsolute(expectedRoot))throw Error(message);
  if((expectedConfigRoot!=null&&(typeof expectedConfigRoot!=='string'||!expectedConfigRoot||!isAbsolute(expectedConfigRoot)))||
     (expectedAntigravityRoot!=null&&(typeof expectedAntigravityRoot!=='string'||!expectedAntigravityRoot||!isAbsolute(expectedAntigravityRoot))))throw Error(message);
  const expectedCfg=expectedConfigRoot??join(expectedRoot,'config');
  const expectedAg=expectedAntigravityRoot??join(expectedRoot,'antigravity');
  if(relative(expectedRoot,paths.root)||relative(expectedCfg,paths.configRoot??join(paths.root,'config'))||relative(expectedAg,paths.antigravityRoot??join(paths.root,'antigravity')))throw Error(message);
}
// Call at mutation boundaries, including after callbacks and Windows rename retries.
export function assertPinnedPath(paths,target,{allowRootLink=true}={}){
  const current=maintenancePaths(paths.home,{allowRootLink});
  assertExpectedRoots(current,{expectedRoot:paths.root,expectedConfigRoot:paths.configRoot,expectedAntigravityRoot:paths.antigravityRoot});
  return assertOwnedIn(paths,target);
}
function assertTree(path){const stat=safeLstat(path);if(!stat)return;if(stat.isSymbolicLink())throw Error('清理目录中包含符号链接');if(stat.isDirectory())for(const name of readdirSync(path))assertTree(join(path,name));}
function removeTree(root,path,options){assertOwnedPath(root,path,options);assertTree(path);rmSync(path,{recursive:true,force:true,maxRetries:8,retryDelay:100});}
function removeOwnedTree(paths,path){assertOwnedIn(paths,path);assertTree(path);rmSync(path,{recursive:true,force:true,maxRetries:8,retryDelay:100});}
function checkReplacement(paths,from,to){
  assertPinnedPath(paths,from);assertPinnedPath(paths,to);
  if(!lstatSync(from).isDirectory())throw Error('替换来源必须是目录');
  assertTree(from);assertTree(to);
}
async function move(paths,from,to,{allowCopy=true}={}){
  for(let i=0;;i++){
    checkReplacement(paths,from,to);
    try{renameSync(from,to);return;}
    catch(error){
      if(error.code==='EXDEV'&&allowCopy){
        checkReplacement(paths,from,to);
        try{cpSync(from,to,{recursive:true,force:true});}catch(copyError){try{removeOwnedTree(paths,assertPinnedPath(paths,to));}catch{}throw copyError;}
        removeOwnedTree(paths,assertPinnedPath(paths,from));
        return;
      }
      if(i>=20||!['EPERM','EACCES','EBUSY'].includes(error.code))throw error;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }
}
function synchronize(paths,from,to){
  checkReplacement(paths,from,to);
  function prepare(source,target){
    const directory=lstatSync(source).isDirectory();
    if(existsSync(target)&&lstatSync(target).isDirectory()!==directory)removeTree(to,target);
    if(directory){mkdirSync(target,{recursive:true});for(const name of readdirSync(source))prepare(join(source,name),join(target,name));}
  }
  prepare(from,to);cpSync(from,to,{recursive:true,force:true});
  function prune(source,target){for(const name of readdirSync(target)){
    const path=join(target,name),original=join(source,name);
    if(existsSync(original)){if(lstatSync(path).isDirectory())prune(original,path);continue;}
    if(lstatSync(path).isDirectory()){prune(original,path);try{rmdirSync(path);}catch(error){if(!['EPERM','EACCES','EBUSY'].includes(error.code))throw error;}}
    else unlinkSync(path);
  }}prune(from,to);
}
export function atomicJson(path,value){
  mkdirSync(dirname(path),{recursive:true});const temp=join(dirname(path),'.agy-'+randomUUID()+'.tmp');
  try{writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600});renameSync(temp,path);}finally{try{unlinkSync(temp);}catch{}}
}
function readConfig(path){if(!existsSync(path))return{};const value=JSON.parse(readFileSync(path,'utf8'));if(!value||typeof value!=='object'||Array.isArray(value))throw Error('客户端配置格式无效');return value;}
function changeConfig(paths,fn){assertPinnedPath(paths,paths.config);const config=readConfig(paths.config);fn(config);atomicJson(paths.config,config);}
function acquireMaintenanceLock(paths){
  const path=assertOwnedIn(paths,join(paths.data,'maintenance.lock')),nonce=randomUUID();mkdirSync(paths.data,{recursive:true});let handle;
  try{handle=openSync(path,'wx');}catch(error){
    if(error.code!=='EEXIST')throw error;
    const lock=JSON.parse(readFileSync(path,'utf8'));let alive=true;try{process.kill(lock.pid,0);}catch(e){if(e.code==='ESRCH')alive=false;}
    if(alive)throw Error('已有安装或更新正在进行');unlinkSync(path);handle=openSync(path,'wx');
  }
  writeFileSync(handle,JSON.stringify({pid:process.pid,nonce}));closeSync(handle);
  return ()=>{try{if(JSON.parse(readFileSync(assertOwnedIn(paths,path),'utf8')).nonce===nonce)unlinkSync(path);}catch{}};
}
async function withLock(paths,fn){
  const release=acquireMaintenanceLock(paths);
  try{return await fn();}finally{release();}
}

const installRecoveryPath = paths => assertPinnedPath(paths, join(paths.data, 'install-recovery.json'));

export function recoverInterruptedInstall(paths) {
  const marker = installRecoveryPath(paths);
  if (!existsSync(marker)) return false;
  let release;
  try { release = acquireMaintenanceLock(paths); }
  catch (error) {
    if (error.message === '已有安装或更新正在进行') return false;
    throw error;
  }
  try {
    if (!existsSync(marker)) return false;
    const { id, previous, replacement, hadInstallation, expectedRoot, expectedConfigRoot, expectedAntigravityRoot } = JSON.parse(readFileSync(marker, 'utf8'));
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || !['directory','in-place'].includes(replacement) || typeof hadInstallation !== 'boolean') {
      throw Error('安装恢复记录无效');
    }
    if (expectedRoot !== undefined || expectedConfigRoot !== undefined || expectedAntigravityRoot !== undefined) {
      assertExpectedRoots(paths, { expectedRoot, expectedConfigRoot, expectedAntigravityRoot }, '.gemini 目录已更改，请重新检查更新', { requireExpectedRoot: true });
    } else if (paths.linked?.config || paths.linked?.antigravity || (process.platform !== 'win32' && paths.linked?.root)) {
      throw Error('.gemini 目录已更改，请重新检查更新');
    }
    const backup = assertPinnedPath(paths, join(paths.data, 'backups', id, 'plugin'));
    const stage = assertPinnedPath(paths, join(paths.data, 'staging', id));
    const installed = assertPinnedPath(paths, paths.installed);
    let copiedCrossDeviceBackup = false;
    if (previousPlugin(paths)?.enabled === false) {
      if (existsSync(backup)) {
        if (replacement === 'in-place') synchronize(paths, backup, installed);
        else {
          checkReplacement(paths, backup, installed);
          if (existsSync(installed)) removeOwnedTree(paths, installed);
          mkdirSync(dirname(installed), { recursive: true });
          try { renameSync(backup, installed); }
          catch (error) {
            if (error.code !== 'EXDEV') throw error;
            cpSync(backup, installed, { recursive: true, force: true });
            copiedCrossDeviceBackup = true;
          }
        }
      } else if (!hadInstallation && existsSync(installed)) {
        removeOwnedTree(paths, installed);
      }
      setPlugin(paths, previous === null ? undefined : previous);
    }
    unlinkSync(marker);
    if (copiedCrossDeviceBackup) {
      try { if (existsSync(backup)) removeOwnedTree(paths, backup); } catch {}
    }
    try { if (existsSync(stage)) removeOwnedTree(paths, stage); } catch {}
    return true;
  } finally { release(); }
}

const minimumSidecarNode = [22, 13];
const hasNonAscii = value => typeof value === 'string' && /[^\x00-\x7f]/.test(value);
const isAsciiNodePath = value => typeof value === 'string' && value.length > 0 && !/[^\x20-\x7e]/.test(value) && /(?:^|[\\/])node\.exe$/i.test(value);
function getEnvValue(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string') return env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string') return value;
  }
  return '';
}
function parseNodeVersion(value) {
  const match = String(value || '').match(/v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  return match ? [Number(match[1]), Number(match[2])] : null;
}
function isSupportedNodeVersion(value) {
  const version = parseNodeVersion(value);
  return Boolean(version && (version[0] > minimumSidecarNode[0] || version[0] === minimumSidecarNode[0] && version[1] >= minimumSidecarNode[1]));
}
function defaultProbeNode(command) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n]/.test(command)) {
    return { exit: 1, version: '' };
  }
  let result;
  if (/\.(?:cmd|bat)$/i.test(command)) {
    if (command.includes('"')) return { exit: 1, version: '' };
    result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${command}" --version"`], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 5000
    });
  } else {
    result = spawnSync(command, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
  }
  if (result.error) return { exit: 1, version: '' };
  return { exit: result.status ?? 1, version: `${result.stdout || ''}${result.stderr || ''}` };
}
function defaultFindNodeInPath(env) {
  const result = spawnSync('where.exe', ['node'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    ...(env ? { env } : {})
  });
  if (result.error || result.status !== 0) return [];
  return String(result.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}
function probeSucceeded(result) {
  if (typeof result === 'boolean') return result;
  if (typeof result === 'number') return result === 0;
  if (result && typeof result === 'object') {
    if ('ok' in result) return Boolean(result.ok);
    const exit = result.exit ?? result.status ?? result.exitCode;
    return Number(exit) === 0;
  }
  return false;
}
function probeVersion(result) {
  if (typeof result === 'string') return result;
  return String(result?.version ?? result?.stdout ?? '');
}
export function resolveWindowsSidecarNodeCommand({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execPath = process.execPath,
  probeNode = defaultProbeNode,
  findNodeInPath = defaultFindNodeInPath
} = {}) {
  if (platform !== 'win32') return { patched: false, command: 'node', reason: 'non-windows' };
  const appData = getEnvValue(env, 'APPDATA');
  const userProfile = getEnvValue(env, 'USERPROFILE');
  const sidecarPath = appData ? join(appData, 'Antigravity', 'bin', 'agy-node.cmd') : null;
  const nonAsciiTrigger = [home, userProfile, appData].some(hasNonAscii);
  let brokenAgyNodeTrigger = false;
  if (!nonAsciiTrigger && sidecarPath && existsSync(sidecarPath)) {
    try {
      const result = probeNode(sidecarPath);
      const versionText = probeVersion(result).trim();
      brokenAgyNodeTrigger = !probeSucceeded(result) || (versionText.length > 0 && !parseNodeVersion(versionText));
    } catch {
      brokenAgyNodeTrigger = true;
    }
  }
  if (!nonAsciiTrigger && !brokenAgyNodeTrigger) {
    return { patched: false, command: 'node', reason: 'not-needed' };
  }
  const trigger = nonAsciiTrigger ? 'non-ascii-path' : 'broken-agy-node';
  const candidates = [];
  const trimmedExec = typeof execPath === 'string' ? execPath.trim() : '';
  if (isAsciiNodePath(trimmedExec)) candidates.push(trimmedExec);
  try {
    for (const rawCandidate of findNodeInPath(env) || []) {
      const candidate = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
      if (isAsciiNodePath(candidate)) candidates.push(candidate);
    }
  } catch {}
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = probeNode(candidate);
      if (probeSucceeded(result) && isSupportedNodeVersion(probeVersion(result))) {
        return { patched: true, command: candidate, reason: 'ascii-node', trigger };
      }
    } catch {}
  }
  return {
    patched: false,
    command: 'node',
    reason: 'node-not-found',
    trigger,
    warning: '检测到 Windows 用户目录包含非 ASCII 字符或 Antigravity 的 agy-node.cmd 无法正常执行，但未找到可用的纯 ASCII 路径 Node.js（>= 22.13）。请将 Node.js 22.13 或更高版本安装到纯 ASCII 路径（例如 C:\\Program Files\\nodejs\\），然后重新安装插件。'
  };
}
function patchStagedSidecar(stage, receipt, command) {
  if (!command || command === 'node') return;
  const path = join(stage, 'sidecars', 'inspector', 'sidecar.json');
  const sidecar = JSON.parse(readFileSync(path, 'utf8'));
  sidecar.command = command;
  const bytes = Buffer.from(JSON.stringify(sidecar, null, 2) + '\n', 'utf8');
  writeFileSync(path, bytes);
  const entry = receipt.files.find(file => file.path === 'sidecars/inspector/sidecar.json');
  if (entry) entry.sha256 = sha256(bytes);
}
function previousPlugin(paths){const config=readConfig(assertOwnedIn(paths,paths.config));return config.plugins?.['agy-powertools'];}
function setPlugin(paths,value){changeConfig(paths,config=>{config.plugins||={};if(value===undefined)delete config.plugins['agy-powertools'];else config.plugins['agy-powertools']=value;});}
function legacyBackups(source){
  const directory=join(source,'.backups');if(!existsSync(directory))return[];
  return readdirSync(directory).filter(name=>/^installed-\d{4}-[\dTZ.-]+$/.test(name)).flatMap(name=>{
    const path=join(directory,name);try{assertOwnedPath(source,path);const file=join(path,'plugin.json'),bytes=readFileSync(file);return JSON.parse(bytes).name==='agy-powertools'?[{name,pluginHash:sha256(bytes)}]:[];}catch{return[];}
  });
}

const receiptName = '.agy-install.json';

function isSourceDestination(destination, source) {
  const realDest = canonicalizePath(destination);
  if (source && !relative(canonicalizePath(source), realDest)) return true;
  for (let directory = realDest; ; directory = dirname(directory)) {
    if (safeLstat(join(directory, '.git'))) return true;
    if (directory === dirname(directory)) return false;
  }
}

function optionalCachePath(paths, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid optional component hash');
  return assertPinnedPath(paths, join(paths.data, 'optional-components', hash));
}

function cacheOptionalFiles(paths, root, files) {
  for (const file of files) {
    const cachePath = optionalCachePath(paths, file.sha256);
    if (existsSync(cachePath) && sha256(readFileSync(cachePath)) === file.sha256) continue;
    const bytes = readFileSync(assertPinnedPath(paths, join(root, file.path)));
    if (sha256(bytes) !== file.sha256) throw Error('Optional component checksum mismatch');
    atomicWriteFile(cachePath, bytes, { mode: 0o600 });
  }
}

function syncOptionalFiles(paths, receipt, settings) {
  const optionalFiles = receipt.optionalFiles ?? receipt.files.filter(file => optionalComponentSetting(file.path));
  const installedFiles = receipt.files.filter(file => !optionalComponentSetting(file.path));
  for (const file of optionalFiles) {
    if (!safePackagePath(file.path) || !optionalComponentSetting(file.path)) throw Error('Invalid optional component path');
  }
  if (!receipt.optionalFiles) cacheOptionalFiles(paths, paths.installed, optionalFiles);
  const changes = [];
  for (const file of optionalFiles) {
    const enabled = settings[optionalComponentSetting(file.path)];
    const target = assertPinnedPath(paths, join(paths.installed, file.path));
    const stat = safeLstat(target);
    if (stat && !stat.isFile()) throw Error('Optional component target is not a file');
    const original = stat ? readFileSync(target) : null;
    if (enabled) {
      installedFiles.push(file);
      if (original && sha256(original) === file.sha256) continue;
      const bytes = readFileSync(optionalCachePath(paths, file.sha256));
      if (sha256(bytes) !== file.sha256) throw Error('Optional component checksum mismatch');
      changes.push({ target, original, bytes });
    } else if (original) {
      changes.push({ target, original, bytes: null });
    }
  }
  const previousPaths = new Set(receipt.files.map(file => file.path));
  if (!changes.length && receipt.optionalFiles && installedFiles.length === previousPaths.size && installedFiles.every(file => previousPaths.has(file.path))) return receipt;
  const nextReceipt = { ...receipt, optionalFiles, files: installedFiles.sort((a,b) => a.path.localeCompare(b.path)) };
  const applied = [];
  try {
    for (const change of changes) {
      const { target, bytes } = change;
      assertPinnedPath(paths, target);
      if (bytes) atomicWriteFile(target, bytes, { mode: 0o644 });
      else unlinkSync(target);
      applied.push(change);
      if (!bytes) {
        for (let parent = dirname(target); parent !== paths.installed; parent = dirname(parent)) {
          try { rmdirSync(assertPinnedPath(paths, parent)); }
          catch (error) { if (['ENOTEMPTY','EEXIST'].includes(error.code)) break; throw error; }
        }
      }
    }
    atomicWriteJson(assertPinnedPath(paths, join(paths.installed, receiptName)), nextReceipt, { mode: 0o600 });
  } catch (error) {
    for (const { target, original } of applied.reverse()) {
      assertPinnedPath(paths, target);
      if (original) atomicWriteFile(target, original, { mode: 0o644 });
      else unlinkSync(target);
    }
    throw error;
  }
  return nextReceipt;
}

export async function updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, update, { legacyOnly = false } = {}) {
  const logical = installationPaths(home);
  const hasContainerLink = [logical.root, logical.configRoot, logical.antigravityRoot].some(p => safeLstat(p)?.isSymbolicLink());
  if (relative(logical.installed, pluginDir) && !hasContainerLink) return update();
  const paths = maintenancePaths(home);
  if ((relative(paths.installed, pluginDir) && relative(logical.installed, pluginDir)) ||
      (relative(paths.data, dataDir) && relative(logical.data, dataDir))) return update();
  assertPinnedPath(paths, paths.installed);
  if (isSourceDestination(paths.installed)) return update();
  const receiptPath = assertPinnedPath(paths, join(paths.installed, receiptName));
  return withLock(paths, () => {
    if (isSourceDestination(paths.installed) || !existsSync(receiptPath)) return update();
    const receipt = JSON.parse(readFileSync(assertPinnedPath(paths, receiptPath), 'utf8'));
    const previous = settings.get();
    if (legacyOnly && receipt.optionalFiles) return previous;
    const next = update();
    try { syncOptionalFiles(paths, receipt, next); }
    catch (error) { if (!legacyOnly) settings.set(previous); throw error; }
    return next;
  });
}

export async function installPlugin({source,bundle,crossVersion=false,home=homedir(),expectedRoot,expectedConfigRoot,expectedAntigravityRoot,stop=stopRuntimes,verify,retainBackup=true,recoverOnInterrupt=false,platform=process.platform,env=process.env,execPath=process.execPath,probeNode,findNodeInPath}={}){
  const paths=maintenancePaths(home);
  assertExpectedRoots(paths,{expectedRoot,expectedConfigRoot,expectedAntigravityRoot});
  const payload=bundle?validatePackage(bundle,undefined,{crossVersion}):collectPackage(resolve(source));
  assertOwnedIn(paths,paths.installed);
  if (isSourceDestination(paths.installed, source)) throw Error('安装位置是源码仓库');
  return withLock(paths,async()=>{
    const previous=previousPlugin(paths),id=randomUUID(),stage=join(paths.data,'staging',id),backup=join(paths.data,'backups',id,'plugin');
    assertOwnedIn(paths,stage);assertOwnedIn(paths,backup);
    const runtime=assertOwnedIn(paths,join(paths.data,'runtime'));
    const launcherStatePath=assertOwnedIn(paths,join(paths.data,'launcher-state.json'));
    const marker = recoverOnInterrupt ? installRecoveryPath(paths) : null;
    if (marker && existsSync(marker)) throw Error('有待恢复的安装');
    const hadInstallation = existsSync(paths.installed);
    const markReplacement = replacement => {
      if (marker) atomicJson(installRecoveryPath(paths), { id, previous: previous ?? null, replacement, hadInstallation, expectedRoot: paths.root, expectedConfigRoot: paths.configRoot, expectedAntigravityRoot: paths.antigravityRoot });
    };
    const clearMarker = () => {
      if (marker && existsSync(marker)) unlinkSync(installRecoveryPath(paths));
    };
    let moved=false,promoted=false,inPlace=false,disabled=false,receipt;
    try{
      if(existsSync(assertOwnedIn(paths,paths.installed))&&JSON.parse(readFileSync(assertOwnedIn(paths,join(paths.installed,'plugin.json')),'utf8')).name!=='agy-powertools')throw Error('安装位置包含其他项目');
      receipt=writePackage(payload,stage,{crossVersion});
      const sidecarNode=resolveWindowsSidecarNodeCommand({platform,env,home:paths.home,execPath,...(probeNode?{probeNode}:{}),...(findNodeInPath?{findNodeInPath}:{})});
      if(sidecarNode.patched)patchStagedSidecar(stage,receipt,sidecarNode.command);
      const previousReceiptPath=join(paths.installed,receiptName);
      const previousReceipt=existsSync(previousReceiptPath)?JSON.parse(readFileSync(assertOwnedIn(paths,previousReceiptPath),'utf8')):{};
      receipt.sourceRoot=source?resolve(source):previousReceipt.sourceRoot;
      receipt.legacyBackups=source?legacyBackups(resolve(source)):previousReceipt.legacyBackups||[];
      receipt.optionalFiles = receipt.files.filter(file => optionalComponentSetting(file.path));
      cacheOptionalFiles(paths, stage, receipt.optionalFiles);
      atomicJson(join(stage,receiptName),receipt);
      markReplacement('directory');
      disabled=true;
      setPlugin(paths,{...previous,enabled:false});await stop(runtime);
      assertPinnedPath(paths,stage);
      if (isSourceDestination(paths.installed, source)) throw Error('安装位置是源码仓库');
      if(existsSync(assertPinnedPath(paths,paths.installed))){
        mkdirSync(dirname(assertPinnedPath(paths,backup)),{recursive:true});
        try{await move(paths,paths.installed,backup,{allowCopy:!marker});}catch(error){if(!['EPERM','EACCES','EBUSY','EXDEV'].includes(error.code))throw error;checkReplacement(paths,paths.installed,backup);
          // Copy to a separate path so recovery cannot mistake a partial copy for a backup.
          const copy = assertPinnedPath(paths, join(dirname(backup), 'copying'));
          cpSync(paths.installed,copy,{recursive:true,force:true});
          markReplacement('in-place');
          renameSync(copy,backup);
          inPlace=true;}moved=true;
      }
      mkdirSync(dirname(assertPinnedPath(paths,paths.installed)),{recursive:true});
      if(inPlace)synchronize(paths,stage,paths.installed);else await move(paths,stage,paths.installed);promoted=true;
      assertPinnedPath(paths, join(paths.data, 'settings.json'));
      receipt = syncOptionalFiles(paths, receipt, createSettingsStore(paths.data).get());
      for(const file of receipt.files)if(sha256(readFileSync(assertPinnedPath(paths,join(paths.installed,file.path))))!==file.sha256)throw Error('安装后校验失败');
      setPlugin(paths,{...previous,enabled:true});
      if(verify)await verify({paths,version:payload.version});
      assertPinnedPath(paths,launcherStatePath);
      let launcherResult=null;
      let skipLauncherConfig=false;
      if(verify&&process.platform!=='darwin'&&existsSync(launcherStatePath)){
        try{
          const ls=JSON.parse(readFileSync(launcherStatePath,'utf8'));
          if((Array.isArray(ls?.shortcuts)&&ls.shortcuts.length>0)||(Array.isArray(ls?.desktopEntries)&&ls.desktopEntries.length>0))skipLauncherConfig=true;
        }catch{}
      }
      if(!skipLauncherConfig){try{launcherResult=configureLaunchers({home:paths.home,dataDir:paths.data});}catch{}}
      if(!retainBackup&&moved)removeOwnedTree(paths,assertPinnedPath(paths,dirname(backup)));
      try{
        const statePath=assertPinnedPath(paths,join(paths.data,'update-state.json'));
        if(existsSync(statePath)){
          const prev=JSON.parse(readFileSync(statePath,'utf8'));
          if(['completed','failed','rolled-back'].includes(prev?.status))unlinkSync(statePath);
        }
      }catch{}
      clearMarker();
      return{version:payload.version,destination:paths.installed,backup:moved&&retainBackup?backup:null,restartRequired:!verify,replacement:inPlace?'in-place':'directory',...(sidecarNode.warning?{sidecarNodeWarning:sidecarNode.warning}:{}),...(process.platform==='darwin'?{removedLegacyMacApps:launcherResult?.removedLegacyMacApps||[]}:{})};
    }catch(error){
      if(!disabled)throw error;
      setPlugin(paths,{...previous,enabled:false});await stop(assertPinnedPath(paths,runtime)).catch(()=>{});
      if(moved)checkReplacement(paths,backup,paths.installed);
      if(inPlace&&moved)synchronize(paths,backup,paths.installed);
      else{if(promoted)removeOwnedTree(paths,assertPinnedPath(paths,paths.installed));if(moved){mkdirSync(dirname(paths.installed),{recursive:true});await move(paths,backup,paths.installed);}}
      setPlugin(paths,previous);clearMarker();error.rolledBack=true;throw error;
    }finally{if(existsSync(assertPinnedPath(paths,stage)))removeOwnedTree(paths,stage);}
  });
}

function ownTelemetry(path){
  try{return readFileSync(path,'utf8').split('\n').filter(Boolean).every(line=>{
    const value=JSON.parse(line);return value.pluginId==='agy-powertools'||['PreInvocation','PostInvocation'].includes(value.event)&&Number.isFinite(value.ts)&&typeof value.iso==='string'&&'invocationNum'in value&&'initialNumSteps'in value&&Object.keys(value).every(key=>['event','ts','iso','conversationId','invocationNum','initialNumSteps','modelName'].includes(key));
  });}catch{return false;}
}
function cleanBrain(paths){
  const retained=[],brainStat=safeLstat(paths.brain);
  if(!brainStat)return retained;
  if(brainStat.isSymbolicLink()||!brainStat.isDirectory()){retained.push(paths.brain);return retained;}
  for(const id of readdirSync(paths.brain)){
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id))continue;
    for(const name of ['telemetry.jsonl','powertools-telemetry.jsonl']){
      const path=join(paths.brain,id,'.system_generated','logs',name);try{assertPinnedPath(paths,path);}catch{retained.push(path);continue;}
      if(existsSync(path)){if(ownTelemetry(path))unlinkSync(path);else retained.push(path);}
    }
  }
  return retained;
}

export async function uninstallPlugin({home=homedir(),purge=true,stop=stopRuntimes}={}){
  const paths=maintenancePaths(home);assertOwnedIn(paths,paths.installed);
  const runtime=assertOwnedIn(paths,join(paths.data,'runtime'));
  assertOwnedIn(paths,join(paths.data,'launcher-state.json'));
  const result=await withLock(paths,async()=>{
    if(existsSync(assertOwnedIn(paths,paths.installed))){
      if(isSourceDestination(paths.installed))throw Error('安装位置是源码仓库');
      if(JSON.parse(readFileSync(assertOwnedIn(paths,join(paths.installed,'plugin.json')),'utf8')).name!=='agy-powertools')throw Error('安装位置包含其他项目');
    }
    const previousReceiptPath=join(paths.installed,receiptName);
    const receipt=existsSync(previousReceiptPath)?JSON.parse(readFileSync(assertOwnedIn(paths,previousReceiptPath),'utf8')):{};
    setPlugin(paths,{...previousPlugin(paths),enabled:false});await stop(runtime,{purge});
    removeOwnedTree(paths,assertPinnedPath(paths,paths.installed));
    changeConfig(paths,config=>{delete config.plugins?.['agy-powertools'];for(const key of Object.keys(config.sidecars||{}))if(key==='agy-powertools'||key.startsWith('agy-powertools/'))delete config.sidecars[key];});
    const hooks=paths.hooks;assertPinnedPath(paths,hooks);
    if(existsSync(hooks)){const config=readConfig(hooks);for(const key of Object.keys(config))if(key==='agy-powertools-telemetry'||key.startsWith('agy-powertools/'))delete config[key];atomicJson(hooks,config);}
    const retained=purge?cleanBrain(paths):[];
    if(purge){
      removeOwnedTree(paths,assertPinnedPath(paths,paths.sidecars));
      if(receipt.sourceRoot)for(const backup of receipt.legacyBackups||[]){
        const path=join(receipt.sourceRoot,'.backups',backup.name);if(!/^installed-\d{4}-[\dTZ.-]+$/.test(backup.name))continue;
        try{assertOwnedPath(join(receipt.sourceRoot,'.backups'),path);if(sha256(readFileSync(join(path,'plugin.json')))===backup.pluginHash)removeTree(join(receipt.sourceRoot,'.backups'),path);}catch{if(existsSync(path))retained.push(path);}
      }
    }
    return{removed:true,purged:purge,retained};
  });
  assertPinnedPath(paths,join(paths.data,'launcher-state.json'));
  try{restoreLaunchers({home:paths.home,dataDir:paths.data});}catch{}
  if(purge)removeOwnedTree(paths,assertPinnedPath(paths,paths.data));
  return result;
}
