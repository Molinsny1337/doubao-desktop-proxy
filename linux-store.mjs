import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';

async function enforceOwnerMode(handle, mode, directory) {
  const info = await handle.stat();
  if (info.uid !== process.getuid() || (directory ? !info.isDirectory() : !info.isFile())) {
    throw new Error('账号库须使用当前 Linux 用户拥有的普通文件及目录。');
  }
  if (directory && (info.mode & 0o7777) !== mode) {
    throw new Error('请为账号库选择专用的私有目录，并对该目录执行 chmod 700 后重试。');
  }
  if ((info.mode & 0o7777) !== mode) await handle.chmod(mode);
}

export async function prepareLinuxDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { await enforceOwnerMode(handle, 0o700, true); } finally { await handle.close(); }
}

export async function readPrivateFile(filename, encoding) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(filename, flags);
  try {
    await enforceOwnerMode(file, 0o600, false);
    return await file.readFile(encoding);
  } finally { await file.close(); }
}

export async function syncDirectory(directory) {
  const file = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await file.sync(); } finally { await file.close(); }
}

// The caller prepares the private directory first. link() publishes a fully
// written file without replacing a destination that another process created.
export async function publishPrivateFile(directory, name, contents) {
  if (name !== path.basename(name) || !name || name === '.' || name === '..') {
    throw new Error('私有文件需要目录内的文件名。');
  }
  const destination = path.join(directory, name);
  const temp = path.join(directory, name + '.' + randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally { await file.close(); }
    try { await link(temp, destination); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await syncDirectory(directory);
  } finally { await rm(temp, { force: true }); }
}

export async function loadLinuxKey(directory, allowCreate) {
  const keyPath = path.join(directory, 'accounts.key');
  try {
    const key = await readPrivateFile(keyPath);
    if (key.length !== 32) throw new Error('Linux 账号库密钥长度异常，现有文件已保留。');
    return key;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!allowCreate) throw new Error('存储目录中缺少与账号库配对的 accounts.key，请从备份恢复。');
  }
  await publishPrivateFile(directory, 'accounts.key', randomBytes(32));
  return loadLinuxKey(directory, false);
}

// A fresh nonce is generated for every encryption. AAD binds an envelope to its
// account alias and format version, so ciphertext cannot be moved to another entry.
export function encryptLinuxRecord(key, alias, text) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from('doubao-account-v1\0' + alias));
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return 'gcm1.' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function decryptLinuxRecord(key, alias, sealed) {
  if (!sealed.startsWith('gcm1.')) throw new Error('此账号记录不是 Linux 账号库格式。');
  try {
    const data = Buffer.from(sealed.slice(5), 'base64url');
    if (data.length < 28) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from('doubao-account-v1\0' + alias));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  } catch { throw new Error('Linux 账号库解密校验失败，请核对数据文件与密钥。'); }
}
