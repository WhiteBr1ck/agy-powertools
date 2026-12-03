import { createCipheriv, createDecipheriv, createHash, pbkdf2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(pbkdf2);

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PBKDF2_ITERATIONS = 1;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;
export const ARCHIVE_MAGIC = Buffer.from([0x41, 0x47, 0x59, 0x57]); // "AGYW"
export const ARCHIVE_FORMAT_VERSION = 1;
export const ARCHIVE_APP_ID = 'agy-powertools';
export const MAX_ARCHIVE_HEADER_BYTES = 16 * 1024;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const AUTH_TAG_BYTES = 16;
const RECOVERY_KEY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_KEY_LENGTH = 32;
const RECOVERY_KEY_MIN_LENGTH = 16;

function normalizeIterations(iterations) {
  if (iterations === undefined) return DEFAULT_PBKDF2_ITERATIONS;
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new Error(`Invalid PBKDF2 iterations: ${String(iterations)}`);
  }
  return iterations;
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('Binary payload must be a Buffer or Uint8Array');
}

async function deriveKeyFromPassword(password, salt, iterations) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('密码不能为空');
  }
  const pwdBuf = Buffer.from(password, 'utf8');
  try {
    return await pbkdf2Async(pwdBuf, salt, iterations, KEY_BYTES, 'sha256');
  } finally {
    pwdBuf.fill(0);
  }
}

function aesGcmEncrypt(plainBuf, keyBuf, ivBuf) {
  const cipher = createCipheriv('aes-256-gcm', keyBuf, ivBuf, { authTagLength: AUTH_TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([encrypted, tag]);
}

function aesGcmDecrypt(cipherAndTagBuf, keyBuf, ivBuf) {
  if (cipherAndTagBuf.length < AUTH_TAG_BYTES) {
    throw new Error('密文数据不完整或已损坏');
  }
  const body = cipherAndTagBuf.subarray(0, cipherAndTagBuf.length - AUTH_TAG_BYTES);
  const tag = cipherAndTagBuf.subarray(cipherAndTagBuf.length - AUTH_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, ivBuf, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function isEncryptedEnvelope(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  return (
    val.version === 1 &&
    val.kdf === 'PBKDF2-SHA256' &&
    Number.isInteger(val.iterations) &&
    val.iterations >= MIN_PBKDF2_ITERATIONS &&
    val.iterations <= MAX_PBKDF2_ITERATIONS &&
    typeof val.salt === 'string' &&
    val.salt.length > 0 &&
    val.cipher === 'AES-256-GCM' &&
    typeof val.iv === 'string' &&
    val.iv.length > 0 &&
    typeof val.ciphertext === 'string' &&
    val.ciphertext.length > 0
  );
}

export async function encryptString(plaintext, password, iterations = DEFAULT_PBKDF2_ITERATIONS) {
  if (typeof plaintext !== 'string') throw new TypeError('明文必须为字符串');
  const effectiveIterations = normalizeIterations(iterations);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKeyFromPassword(password, salt, effectiveIterations);
  const plainBuf = Buffer.from(plaintext, 'utf8');
  try {
    const cipherBuf = aesGcmEncrypt(plainBuf, key, iv);
    return {
      version: 1,
      kdf: 'PBKDF2-SHA256',
      iterations: effectiveIterations,
      salt: salt.toString('base64'),
      cipher: 'AES-256-GCM',
      iv: iv.toString('base64'),
      ciphertext: cipherBuf.toString('base64')
    };
  } finally {
    key.fill(0);
    plainBuf.fill(0);
  }
}

export async function decryptString(envelope, password) {
  if (!isEncryptedEnvelope(envelope)) throw new Error('无效的加密信封格式');
  if (typeof password !== 'string' || password.length === 0) throw new Error('解密密码不能为空');
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const cipherBuf = Buffer.from(envelope.ciphertext, 'base64');
  if (salt.length < 8 || iv.length !== IV_BYTES || cipherBuf.length < AUTH_TAG_BYTES) {
    throw new Error('加密信封参数无效');
  }
  const key = await deriveKeyFromPassword(password, salt, envelope.iterations);
  let plainBuf = null;
  try {
    plainBuf = aesGcmDecrypt(cipherBuf, key, iv);
    return plainBuf.toString('utf8');
  } catch {
    throw new Error('解密失败：密码不正确或数据已损坏');
  } finally {
    key.fill(0);
    plainBuf?.fill(0);
  }
}

export function generateDataEncryptionKey() {
  const raw = randomBytes(KEY_BYTES);
  try {
    return raw.toString('base64');
  } finally {
    raw.fill(0);
  }
}

export function formatRecoveryKey(raw) {
  const clean = String(raw || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  const groups = [];
  for (let i = 0; i < clean.length; i += 4) {
    groups.push(clean.slice(i, i + 4));
  }
  return groups.join('-');
}

export function generateRecoveryKey() {
  const bytes = randomBytes(RECOVERY_KEY_LENGTH);
  let raw = '';
  for (let i = 0; i < RECOVERY_KEY_LENGTH; i += 1) {
    raw += RECOVERY_KEY_ALPHABET[bytes[i] & 31];
  }
  bytes.fill(0);
  return formatRecoveryKey(raw);
}

export function normalizeRecoveryKey(input) {
  if (typeof input !== 'string') return '';
  const normalized = input
    .toUpperCase()
    .replace(/[\s\-_]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (normalized.length < RECOVERY_KEY_MIN_LENGTH || !/^[0-9A-Z]+$/.test(normalized)) {
    return '';
  }
  return normalized;
}

export async function wrapDekWithSecret(dek, secret, iterations = DEFAULT_PBKDF2_ITERATIONS) {
  if (typeof dek !== 'string' || dek.length < 16) throw new Error('数据加密密钥无效');
  return encryptString(JSON.stringify({ v: 1, dek }), secret, iterations);
}

export async function unwrapDekWithSecret(wrapped, secret) {
  const plain = await decryptString(wrapped, secret);
  let parsed;
  try {
    parsed = JSON.parse(plain);
  } catch {
    throw new Error('密钥信封内容损坏');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1 || typeof parsed.dek !== 'string' || parsed.dek.length < 16) {
    throw new Error('无效的数据密钥信封结构');
  }
  return parsed.dek;
}

export function isEncryptedBinaryArchive(input) {
  if (!input || input.byteLength < 9) return false;
  const buf = toBuffer(input);
  return (
    buf[0] === ARCHIVE_MAGIC[0] &&
    buf[1] === ARCHIVE_MAGIC[1] &&
    buf[2] === ARCHIVE_MAGIC[2] &&
    buf[3] === ARCHIVE_MAGIC[3] &&
    buf[4] === ARCHIVE_FORMAT_VERSION
  );
}

function isValidArchiveHeader(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (
    raw.v === ARCHIVE_FORMAT_VERSION &&
    raw.app === ARCHIVE_APP_ID &&
    raw.payloadType === 'json.gz' &&
    raw.kdf === 'PBKDF2-SHA256' &&
    Number.isInteger(raw.iterations) &&
    raw.iterations >= MIN_PBKDF2_ITERATIONS &&
    raw.iterations <= MAX_PBKDF2_ITERATIONS &&
    typeof raw.salt === 'string' &&
    raw.salt.length > 0 &&
    raw.cipher === 'AES-256-GCM' &&
    typeof raw.iv === 'string' &&
    raw.iv.length > 0
  );
}

export function inspectEncryptedBinaryArchive(input) {
  if (!isEncryptedBinaryArchive(input)) {
    return { valid: false, error: '不是有效的 Agy Powertools 加密归档文件（缺少 AGYW 文件头）' };
  }
  const buf = toBuffer(input);
  const headerLen = buf.readUInt32BE(5);
  const payloadOffset = 9 + headerLen;
  if (headerLen === 0 || headerLen > MAX_ARCHIVE_HEADER_BYTES || payloadOffset + AUTH_TAG_BYTES > buf.length) {
    return { valid: false, error: '加密归档头长度无效或文件被截断' };
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.subarray(9, payloadOffset).toString('utf8'));
  } catch {
    return { valid: false, error: '加密归档头 JSON 损坏' };
  }
  if (!isValidArchiveHeader(parsed)) {
    return { valid: false, error: '加密归档头参数不受支持' };
  }
  return { valid: true, header: parsed, payloadOffset };
}

export async function encryptBinaryArchive(plainGzipBytes, password, { iterations = DEFAULT_PBKDF2_ITERATIONS, createdAt = Date.now() } = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('归档加密主密码不能为空');
  }
  const plainBuf = toBuffer(plainGzipBytes);
  const effectiveIterations = normalizeIterations(iterations);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKeyFromPassword(password, salt, effectiveIterations);
  try {
    const cipherBuf = aesGcmEncrypt(plainBuf, key, iv);
    const header = {
      v: ARCHIVE_FORMAT_VERSION,
      app: ARCHIVE_APP_ID,
      payloadType: 'json.gz',
      kdf: 'PBKDF2-SHA256',
      iterations: effectiveIterations,
      salt: salt.toString('base64'),
      cipher: 'AES-256-GCM',
      iv: iv.toString('base64'),
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
      plainSize: plainBuf.length
    };
    const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.allocUnsafe(9);
    ARCHIVE_MAGIC.copy(prefix, 0);
    prefix[4] = ARCHIVE_FORMAT_VERSION;
    prefix.writeUInt32BE(headerBuf.length, 5);
    return Buffer.concat([prefix, headerBuf, cipherBuf]);
  } finally {
    key.fill(0);
  }
}

export async function decryptBinaryArchive(archiveBytes, password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('请输入解密主密码');
  }
  const buf = toBuffer(archiveBytes);
  const inspected = inspectEncryptedBinaryArchive(buf);
  if (!inspected.valid) throw new Error(inspected.error);
  const { header, payloadOffset } = inspected;
  const salt = Buffer.from(header.salt, 'base64');
  const iv = Buffer.from(header.iv, 'base64');
  if (salt.length < 8 || iv.length !== IV_BYTES) {
    throw new Error('加密归档头密钥参数无效');
  }
  const key = await deriveKeyFromPassword(password, salt, header.iterations);
  try {
    const plainBytes = aesGcmDecrypt(buf.subarray(payloadOffset), key, iv);
    return { plainBytes, header };
  } catch {
    throw new Error('解密失败：主密码不正确或归档文件已损坏');
  } finally {
    key.fill(0);
  }
}

export function buildRecoveryKeyFileContent(recoveryKey, createdAt = Date.now()) {
  const formatted = formatRecoveryKey(recoveryKey);
  const createdStr = new Date(createdAt).toLocaleString();
  return [
    '====================================================',
    'Agy Powertools - 同步主密码应急恢复密钥',
    '====================================================',
    '',
    `恢复密钥：${formatted}`,
    `生成时间：${createdStr}`,
    '',
    '重要安全须知：',
    '1. 本密钥仅在生成时展示一次，插件本地配置文件与云端均不保存其明文；修改主密码后仍保持有效。',
    '2. 当您忘记本机同步主密码时，可在 Powertools -> 设置 -> WebDAV 同步 -> 同步主密码 中点击「使用恢复密钥找回」，输入上方密钥即可重设新的同步主密码。',
    '3. 请注意：历史上已上传到 WebDAV 的 .enc.json.gz 密文备份由当时生效的主密码直接加密，换机或离线解密仍需输入对应备份时的主密码。',
    '4. 请将本文件妥善离线保管（如加密密码箱、U 盘或纸质记录），切勿上传至公开位置。',
    '5. 若您在设置中重新生成恢复密钥，本文件中的旧密钥将立即失效。',
    ''
  ].join('\n');
}

const OFFLINE_DECRYPTOR_CSS = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;padding:24px 16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f5f7fb;color:#1f2430;line-height:1.55}
@media(prefers-color-scheme:dark){
  body{background:#11151e;color:#e7ebf3}
  .card{background:#181d29!important;border-color:#2a3142!important}
  input,pre{background:#11151e!important;color:#e7ebf3!important;border-color:#2f374a!important}
  .dropzone{background:#141925!important;border-color:#354057!important}
  .sub{color:#9aa4ba!important}
}
.wrap{max-width:740px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.card{background:#fff;border:1px solid #e3e7f0;border-radius:14px;padding:18px 20px;box-shadow:0 2px 10px rgba(15,23,42,.04)}
.between{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.row{display:flex;align-items:center;gap:8px}
.grid{display:grid;grid-template-columns:1fr 164px;gap:12px;margin-top:14px;align-items:end}
@media(max-width:560px){.grid{grid-template-columns:1fr}}
h1{margin:0;font-size:18px}
.sub{margin:4px 0 0;font-size:12.5px;color:#616b80}
.badge{font-size:11px;font-weight:600;padding:4px 10px;border-radius:999px;background:#eef2ff;color:#4338ca}
label{display:block;font-size:12.5px;font-weight:600;margin-bottom:6px}
.dropzone{border:1.5px dashed #b9c3d8;border-radius:12px;padding:24px 16px;text-align:center;cursor:pointer;font-size:13px;background:#fafbfd;transition:.15s}
.dropzone.drag{border-color:#4f46e5;background:#eef2ff}
input{width:100%;padding:9px 11px;border:1px solid #d1d8e6;border-radius:9px;font-size:13px}
button{border:1px solid #d1d8e6;background:#fff;color:#1f2430;border-radius:9px;padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer}
button.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}
button:disabled{opacity:.55;cursor:not-allowed}
.msg{margin-top:12px;padding:10px 12px;border-radius:9px;font-size:12.5px}
.msg.ok{background:#ecfdf5;color:#047857;border:1px solid #a7f3d0}
.msg.err{background:#fef2f2;color:#b91c1c;border:1px solid #fecaca}
.meta{margin-top:10px;padding:10px 12px;border-radius:9px;background:rgba(79,70,229,.06);font-size:12px}
pre{margin:12px 0 0;padding:12px;border-radius:9px;border:1px solid #d1d8e6;background:#fafbfd;max-height:260px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-word}
.hidden{display:none!important}
`;

const OFFLINE_DECRYPTOR_SCRIPT = `
(function(){
  const $=id=>document.getElementById(id);
  const dropzone=$('dropzone'),fileInput=$('fileInput'),fileMeta=$('fileMeta'),passwordInput=$('passwordInput');
  const togglePwdBtn=$('togglePwdBtn'),decryptBtn=$('decryptBtn'),statusBox=$('statusBox');
  const resultCard=$('resultCard'),resultSub=$('resultSub'),downloadBtn=$('downloadBtn'),previewBox=$('previewBox');
  let selectedBytes=null,selectedName='agy-powertools-backup.enc.json.gz',decryptedBlob=null,decryptedExt='.json';

  function fmtBytes(n){if(!Number.isFinite(n)||n<=0)return'0 B';if(n<1024)return n+' B';if(n<1048576)return(n/1024).toFixed(1)+' KB';return(n/1048576).toFixed(2)+' MB';}
  function showStatus(msg,isErr){statusBox.textContent=msg;statusBox.className='msg '+(isErr?'err':'ok');}
  function b64ToBytes(b64){const bin=atob(b64),out=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;}

  function parseHeader(bytes){
    if(!bytes||bytes.byteLength<10)throw new Error('文件内容为空或过短');
    if(bytes[0]!==0x41||bytes[1]!==0x47||bytes[2]!==0x59||bytes[3]!==0x57||bytes[4]!==1)throw new Error('不是有效的 Agy Powertools 加密归档（缺少 AGYW 标识）');
    const headerLen=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(5,false);
    const offset=9+headerLen;
    if(headerLen===0||headerLen>16384||offset+16>bytes.byteLength)throw new Error('加密归档头损坏或被截断');
    const header=JSON.parse(new TextDecoder().decode(bytes.subarray(9,offset)));
    if(!header||header.v!==1||header.cipher!=='AES-256-GCM'||header.kdf!=='PBKDF2-SHA256')throw new Error('不支持的加密算法或版本');
    return{header,offset};
  }

  async function tryGunzip(bytes){
    if(typeof DecompressionStream!=='function')return null;
    const ds=new DecompressionStream('gzip');
    const stream=new Blob([bytes]).stream().pipeThrough(ds);
    return await new Response(stream).text();
  }

  async function decryptArchive(bytes,password){
    if(!window.crypto||!window.crypto.subtle)throw new Error('当前浏览器不支持 Web Crypto API');
    const{header,offset}=parseHeader(bytes);
    const baseKey=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveKey']);
    const aesKey=await crypto.subtle.deriveKey({name:'PBKDF2',salt:b64ToBytes(header.salt),iterations:header.iterations,hash:'SHA-256'},baseKey,{name:'AES-GCM',length:256},false,['decrypt']);
    const plainBuf=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64ToBytes(header.iv)},aesKey,bytes.subarray(offset));
    return{plain:new Uint8Array(plainBuf),header};
  }

  function loadFile(file){
    if(!file)return;
    selectedName=file.name||'agy-powertools-backup.enc.json.gz';
    decryptedBlob=null;resultCard.classList.add('hidden');previewBox.classList.add('hidden');
    const reader=new FileReader();
    reader.onload=()=>{
      selectedBytes=new Uint8Array(reader.result);
      dropzone.textContent='已加载文件：'+selectedName+'（'+fmtBytes(selectedBytes.byteLength)+'）';
      try{
        const{header}=parseHeader(selectedBytes);
        const timeStr=header.createdAt?new Date(header.createdAt).toLocaleString():'未知';
        fileMeta.textContent='归档头校验通过 / 备份时间：'+timeStr+' / 压缩载荷体积：'+fmtBytes(header.plainSize||0)+' / PBKDF2 迭代：'+header.iterations;
        fileMeta.classList.remove('hidden');statusBox.classList.add('hidden');
      }catch(err){
        fileMeta.classList.add('hidden');showStatus(err&&err.message?err.message:'无法解析文件头',true);
      }
    };
    reader.readAsArrayBuffer(file);
  }

  dropzone.addEventListener('click',()=>fileInput.click());
  dropzone.addEventListener('dragover',e=>{e.preventDefault();dropzone.classList.add('drag');});
  dropzone.addEventListener('dragleave',()=>dropzone.classList.remove('drag'));
  dropzone.addEventListener('drop',e=>{e.preventDefault();dropzone.classList.remove('drag');loadFile(e.dataTransfer&&e.dataTransfer.files[0]);});
  fileInput.addEventListener('change',e=>loadFile(e.target.files&&e.target.files[0]));
  togglePwdBtn.addEventListener('click',()=>{const show=passwordInput.type==='password';passwordInput.type=show?'text':'password';togglePwdBtn.textContent=show?'隐藏':'显示';});
  downloadBtn.addEventListener('click',()=>{
    if(!decryptedBlob)return;
    const base=selectedName.replace(/\\.enc\\.json\\.gz$/i,'').replace(/\\.json\\.gz$/i,'');
    const url=URL.createObjectURL(decryptedBlob);
    const a=document.createElement('a');a.href=url;a.download=base+'-decrypted'+decryptedExt;
    document.body.appendChild(a);a.click();document.body.removeChild(a);
    setTimeout(()=>URL.revokeObjectURL(url),2000);
  });
  decryptBtn.addEventListener('click',async()=>{
    if(!selectedBytes){showStatus('请先选择需要解密的 .enc.json.gz 归档文件',true);return;}
    const pwd=passwordInput.value||'';
    if(!pwd){showStatus('请输入解密主密码',true);return;}
    decryptBtn.disabled=true;decryptBtn.textContent='解密中...';
    try{
      const{plain}=await decryptArchive(selectedBytes,pwd);
      let jsonText=null;
      try{jsonText=await tryGunzip(plain);}catch{}
      if(jsonText!==null){
        let pretty=jsonText;
        try{pretty=JSON.stringify(JSON.parse(jsonText),null,2);}catch{}
        decryptedBlob=new Blob([pretty],{type:'application/json;charset=utf-8'});
        decryptedExt='.json';
        previewBox.textContent=pretty.slice(0,8000)+(pretty.length>8000?'\\n... (完整内容请点击上方下载按钮保存)':'');
        previewBox.classList.remove('hidden');
        resultSub.textContent='已还原为明文 JSON 快照（'+fmtBytes(decryptedBlob.size)+'）';
      }else{
        decryptedBlob=new Blob([plain],{type:'application/gzip'});
        decryptedExt='.json.gz';
        resultSub.textContent='已解密为标准 Gzip 归档（'+fmtBytes(plain.byteLength)+'），可用系统解压查看 JSON';
      }
      resultCard.classList.remove('hidden');
      showStatus('解密成功，请点击下方按钮保存明文文件',false);
    }catch(err){
      resultCard.classList.add('hidden');
      showStatus(err&&err.message?err.message:'解密失败：主密码不正确或归档已损坏',true);
    }finally{
      decryptBtn.disabled=false;decryptBtn.textContent='立即解密还原';
    }
  });
})();
`;

export function buildOfflineDecryptorHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Agy Powertools 离线加密归档解密器</title>
<style>${OFFLINE_DECRYPTOR_CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="between">
      <div>
        <h1>Agy Powertools 离线加密归档解密器</h1>
        <p class="sub">完全在本地浏览器运行（零外部依赖、不联网），可将 .enc.json.gz 密文备份还原为标准可读 JSON 快照。</p>
      </div>
      <span class="badge">PBKDF2-SHA256 + AES-256-GCM</span>
    </div>
  </div>
  <div class="card">
    <label for="fileInput">1. 选择或拖拽加密备份文件（.enc.json.gz）</label>
    <div id="dropzone" class="dropzone">点击此处选择 .enc.json.gz 文件，或将文件拖拽到这里</div>
    <input id="fileInput" type="file" accept=".gz,.enc.json.gz,application/octet-stream" class="hidden" />
    <div id="fileMeta" class="meta hidden"></div>
    <div class="grid">
      <div>
        <label for="passwordInput">2. 输入加密该备份时使用的同步主密码</label>
        <div class="row">
          <input id="passwordInput" type="password" placeholder="输入同步主密码..." style="flex:1" />
          <button id="togglePwdBtn" type="button">显示</button>
        </div>
      </div>
      <button id="decryptBtn" type="button" class="primary">立即解密还原</button>
    </div>
    <div id="statusBox" class="msg hidden"></div>
  </div>
  <div id="resultCard" class="card hidden">
    <div class="between">
      <div>
        <strong>解密成功</strong>
        <p id="resultSub" class="sub"></p>
      </div>
      <button id="downloadBtn" type="button" class="primary">下载解密文件</button>
    </div>
    <pre id="previewBox" class="hidden"></pre>
  </div>
</div>
<script>${OFFLINE_DECRYPTOR_SCRIPT}</script>
</body>
</html>`;
}
