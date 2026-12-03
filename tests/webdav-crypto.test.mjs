import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHIVE_MAGIC,
  buildOfflineDecryptorHtml,
  buildRecoveryKeyFileContent,
  decryptBinaryArchive,
  decryptString,
  encryptBinaryArchive,
  encryptString,
  formatRecoveryKey,
  generateDataEncryptionKey,
  generateRecoveryKey,
  inspectEncryptedBinaryArchive,
  isEncryptedBinaryArchive,
  isEncryptedEnvelope,
  normalizeRecoveryKey,
  unwrapDekWithSecret,
  wrapDekWithSecret
} from '../lib/webdav-crypto.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;

test('encryptString and decryptString roundtrip with PBKDF2-SHA256 + AES-256-GCM', async () => {
  const secret = 'correct-horse-battery-staple';
  const env = await encryptString('{"hello":"世界"}', secret, 1000);
  assert.equal(isEncryptedEnvelope(env), true);
  assert.equal(env.kdf, 'PBKDF2-SHA256');
  assert.equal(env.cipher, 'AES-256-GCM');
  assert.equal(await decryptString(env, secret), '{"hello":"世界"}');

  await assert.rejects(() => decryptString(env, 'wrong-password'), /解密失败/);

  const tampered = { ...env, ciphertext: env.ciphertext.slice(0, -4) + 'AAAA' };
  await assert.rejects(() => decryptString(tampered, secret), /解密失败/);
});

test('encryptBinaryArchive / decryptBinaryArchive roundtrip and header inspection', async () => {
  const plain = Buffer.from('binary-gzip-payload-测试-1234567890', 'utf8');
  const encrypted = await encryptBinaryArchive(plain, 'master-pass-99', { iterations: 1000, createdAt: 1796265000000 });
  assert.equal(isEncryptedBinaryArchive(encrypted), true);
  assert.deepEqual(encrypted.subarray(0, 4), ARCHIVE_MAGIC);

  const inspected = inspectEncryptedBinaryArchive(encrypted);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.header.app, 'agy-powertools');
  assert.equal(inspected.header.payloadType, 'json.gz');
  assert.equal(inspected.header.iterations, 1000);
  assert.equal(inspected.header.plainSize, plain.length);

  const dec = await decryptBinaryArchive(encrypted, 'master-pass-99');
  assert.deepEqual(dec.plainBytes, plain);

  await assert.rejects(() => decryptBinaryArchive(encrypted, 'wrong-pass'), /解密失败/);

  // Tamper ciphertext byte -> GCM auth tag must fail
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(() => decryptBinaryArchive(tampered, 'master-pass-99'), /解密失败/);

  assert.equal(inspectEncryptedBinaryArchive(Buffer.from('not-an-archive')).valid, false);
});

test('DEK wrapping and recovery key survive master password change', async () => {
  const dek = generateDataEncryptionKey();
  const recoveryKey = generateRecoveryKey();
  assert.equal(recoveryKey.split('-').length, 8);
  const norm = normalizeRecoveryKey(recoveryKey.toLowerCase().replaceAll('-', ' '));
  assert.equal(norm.length, 32);
  assert.equal(formatRecoveryKey(norm), recoveryKey);

  // Crockford normalization O->0, I/L->1
  assert.equal(normalizeRecoveryKey('OOOO-IIII-LLLL-ABCD-1234'), '000011111111ABCD1234');

  const wrappedPwd1 = await wrapDekWithSecret(dek, 'pass-1', 1000);
  const wrappedRec = await wrapDekWithSecret(dek, norm, 1000);
  assert.equal(await unwrapDekWithSecret(wrappedPwd1, 'pass-1'), dek);
  assert.equal(await unwrapDekWithSecret(wrappedRec, norm), dek);

  // Re-wrap with pass-2; original recovery wrapper remains valid
  const wrappedPwd2 = await wrapDekWithSecret(dek, 'pass-2', 1000);
  assert.equal(await unwrapDekWithSecret(wrappedPwd2, 'pass-2'), dek);
  assert.equal(await unwrapDekWithSecret(wrappedRec, norm), dek);
});

test('offline decryptor HTML and recovery key text are zero-CDN and dot-free', () => {
  const html = buildOfflineDecryptorHtml();
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(html.includes('PBKDF2-SHA256'));
  assert.ok(html.includes('AES-GCM'));
  assert.ok(html.includes('DecompressionStream'));
  assert.equal(/https?:\/\//i.test(html), false, 'Offline decryptor must not load external CDN resources');
  assert.equal(FORBIDDEN_DOT_RE.test(html), false);

  const recText = buildRecoveryKeyFileContent(generateRecoveryKey(), 1796265000000);
  assert.ok(recText.includes('恢复密钥'));
  assert.equal(FORBIDDEN_DOT_RE.test(recText), false);
});
