import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  decryptLinuxRecord, encryptLinuxRecord, loadLinuxKey, prepareLinuxDirectory, readPrivateFile, syncDirectory,
} from './linux-store.mjs';

const aliasPattern = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,63}$/u;

export class AccountError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AccountError';
    this.status = status;
    this.code = code;
  }
}

export function validateAccountAlias(alias) {
  if (typeof alias !== 'string' || !aliasPattern.test(alias)) {
    throw new AccountError(400, 'invalid_account_alias', '账号别名须为 1 到 64 个字母、数字、点、下划线或连字符，且不能以点开头。');
  }
  return alias;
}

function credentialsOnly(value) {
  if (!value || typeof value.accessToken !== 'string' || !value.accessToken.trim()) {
    throw new Error('授权结果缺少 accessToken。');
  }
  const { alias, ...credentials } = value;
  return credentials;
}

function knownIdentity(credentials) {
  return typeof credentials.appId === 'string' && credentials.appId.length > 0 &&
    typeof credentials.openId === 'string' && credentials.openId.length > 0;
}

function sameIdentity(left, right) {
  return left.appId === right.appId && left.openId === right.openId;
}

// A Windows first-instance named pipe or a Linux abstract Unix socket is released
// when its owner exits, even if it crashes mid-refresh. No data travels over it.
async function withLock(directory, action) {
  const linux = process.platform === 'linux';
  if (linux) await prepareLinuxDirectory(directory);
  else if (process.platform === 'win32') await mkdir(directory, { recursive: true });
  else throw new Error('本地账号库存储支持 Linux 和 Windows。');
  const canonical = await realpath(directory);
  const id = createHash('sha256').update(linux ? canonical : canonical.toLowerCase()).digest('hex');
  const lockName = (linux ? '\0' : '\\\\.\\pipe\\') + 'doubao-proxy-accounts-' + id;
  const deadline = Date.now() + 120_000;
  for (;;) {
    const lock = net.createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        lock.once('error', reject);
        lock.listen(lockName, resolve);
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      if (Date.now() >= deadline) throw new Error('等待本地账号库操作超时，请稍后重试。');
      await delay(80 + Math.floor(Math.random() * 100));
      continue;
    }
    try {
      return await action();
    } finally {
      await new Promise((resolve) => lock.close(resolve));
    }
  }
}

// Only fixed code is passed on the command line. Both plaintext and ciphertext
// use anonymous pipes. DPAPI binds the encrypted bytes to the current Windows user.
function dpapi(protect, input) {
  if (process.platform !== 'win32') throw new Error('本地账号库需要 Windows 当前用户的 DPAPI。');
  const operation = protect
    ? '$bytes = $utf8.GetBytes($inputText); ' +
      '$sealed = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($sealed))'
    : '$sealed = [Convert]::FromBase64String($inputText); ' +
      '$bytes = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, $scope); ' +
      '[Console]::Out.Write($utf8.GetString($bytes))';
  const script = "$ErrorActionPreference = 'Stop'; " +
    '$utf8 = [Text.UTF8Encoding]::new($false); ' +
    '[Console]::InputEncoding = $utf8; [Console]::OutputEncoding = $utf8; ' +
    'Add-Type -AssemblyName System.Security; $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser; ' +
    '$inputText = [Console]::In.ReadToEnd(); ' + operation;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const failure = new Error(protect ? 'Windows DPAPI 加密失败，账号未保存。'
      : 'Windows DPAPI 解密失败，请使用保存凭据的 Windows 用户登录。');
    const chunks = [];
    const timeout = setTimeout(() => child.kill(), 30_000);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timeout); reject(failure); });
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(failure);
    });
    child.stdin.end(input, 'utf8');
  });
}

export function createAccounts(root, directory = path.join(root, '.local')) {
  if (!path.isAbsolute(root)) throw new Error('账号库需要项目的绝对路径。');
  if (!path.isAbsolute(directory)) throw new Error('账号库存储目录需要绝对路径。');
  const linux = process.platform === 'linux';
  const filename = path.join(directory, 'accounts.json');

  async function read() {
    let text;
    try {
      if (linux) {
        await prepareLinuxDirectory(directory);
        text = await readPrivateFile(filename, 'utf8');
      } else text = await readFile(filename, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, active: null, accounts: [] };
      throw error;
    }
    let state;
    try { state = JSON.parse(text); } catch { /* reject corrupted storage below */ }
    if (state?.version !== 1 || !Array.isArray(state.accounts) ||
        !state.accounts.every((a) => a && typeof a.alias === 'string' && aliasPattern.test(a.alias) &&
          typeof a.sealed === 'string' && a.sealed.length > 0) ||
        new Set(state.accounts.map((a) => a.alias)).size !== state.accounts.length ||
        (state.accounts.length ? !state.accounts.some((a) => a.alias === state.active) : state.active !== null)) {
      throw new Error('本地账号库的格式无效，现有文件已保留。');
    }
    return state;
  }

  async function write(state) {
    const temporary = path.join(directory, 'accounts.' + randomUUID() + '.tmp');
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(state) + '\n', 'utf8');
        await file.sync();
      } finally { await file.close(); }
      await rename(temporary, filename);
      if (linux) await syncDirectory(directory);
    } finally { await rm(temporary, { force: true }); }
  }

  function find(state, alias) {
    const requested = alias === undefined ? state.active : validateAccountAlias(alias);
    const entry = state.accounts.find((a) => a.alias === requested);
    if (!entry && requested) throw new AccountError(404, 'account_not_found', '本地账号不存在。');
    if (!entry) throw new AccountError(409, 'no_accounts', '尚未添加本地账号。');
    return entry;
  }

  async function pack(alias, value, allowKeyCreation) {
    const text = JSON.stringify(value);
    if (!linux) return dpapi(true, text);
    const key = await loadLinuxKey(directory, allowKeyCreation);
    return encryptLinuxRecord(key, alias, text);
  }

  async function unpack(entry) {
    const text = linux
      ? decryptLinuxRecord(await loadLinuxKey(directory, false), entry.alias, entry.sealed)
      : await dpapi(false, entry.sealed);
    let value;
    try { value = JSON.parse(text); } catch { throw new Error('已解密的账号记录格式无效。'); }
    return { ...credentialsOnly(value), alias: entry.alias };
  }

  async function verifyIdentity(accounts, entry, current, replacement) {
    if (current && knownIdentity(current)) {
      if (!sameIdentity(current, replacement)) {
        throw new AccountError(409, 'account_identity_mismatch', '此别名已绑定其他身份。请核对浏览器中登录的账号。');
      }
      return;
    }
    if (!knownIdentity(replacement)) return;
    for (const other of accounts) {
      if (other !== entry && sameIdentity(await unpack(other), replacement)) {
        throw new AccountError(409, 'identity_already_added', '此登录身份已绑定其他账号别名。');
      }
    }
  }

  return {
    async list() {
      const state = await read();
      return state.accounts.map(({ alias }) => ({ alias, active: alias === state.active }));
    },
    async get(alias) {
      return unpack(find(await read(), alias));
    },
    async put(alias, credentials) {
      validateAccountAlias(alias);
      const replacement = credentialsOnly(credentials);
      await withLock(directory, async () => {
        const state = await read();
        const entry = state.accounts.find((a) => a.alias === alias);
        const current = entry ? await unpack(entry) : null;
        await verifyIdentity(state.accounts, entry, current, replacement);
        const sealed = await pack(alias, replacement, state.accounts.length === 0);
        if (entry) entry.sealed = sealed;
        else state.accounts.push({ alias, sealed });
        state.active ??= alias;
        await write(state);
      });
    },
    async use(alias) {
      validateAccountAlias(alias);
      await withLock(directory, async () => {
        const state = await read();
        state.active = find(state, alias).alias;
        await write(state);
      });
    },
    async remove(alias) {
      validateAccountAlias(alias);
      await withLock(directory, async () => {
        const state = await read();
        const entry = find(state, alias);
        state.accounts = state.accounts.filter((a) => a !== entry);
        if (state.active === alias) state.active = state.accounts[0]?.alias ?? null;
        await write(state);
      });
    },
    async credentialsFor(alias, refreshFn) {
      return withLock(directory, async () => {
        const state = await read();
        const entry = find(state, alias);
        const current = await unpack(entry);
        const refreshed = await refreshFn({ ...current });
        if (refreshed == null) return current;
        const credentials = credentialsOnly(refreshed);
        await verifyIdentity(state.accounts, entry, current, credentials);
        entry.sealed = await pack(entry.alias, credentials, false);
        await write(state);
        return { ...credentials, alias: entry.alias };
      });
    },
  };
}
