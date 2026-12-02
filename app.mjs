import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, createProxy } from './proxy.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const exe = path.join(root, 'desktop', 'bridge.exe');
function storageDirectory() {
  const configured = process.env.DOUBAO_STATE_DIR;
  if (configured) {
    if (!path.isAbsolute(configured)) throw new Error('DOUBAO_STATE_DIR 需要是绝对路径。');
    return configured;
  }
  if (process.platform !== 'linux') return path.join(root, '.local');
  const xdg = process.env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homedir(), '.local', 'state');
  return path.join(base, 'doubao-desktop-proxy');
}

async function readKey(stateDir) {
  const keyFile = path.join(stateDir, 'client-key.txt');
  if (process.platform === 'linux') {
    const { prepareLinuxDirectory, publishPrivateFile, readPrivateFile } = await import('./linux-store.mjs');
    await prepareLinuxDirectory(stateDir);
    let key;
    try { key = await readPrivateFile(keyFile, 'utf8'); }
    catch (err) {
      if (err.code !== 'ENOENT') throw err;
      await publishPrivateFile(stateDir, 'client-key.txt', 'db-' + randomBytes(32).toString('base64url') + '\n');
      key = await readPrivateFile(keyFile, 'utf8');
    }
    if (!key.trim()) throw new Error('本地密钥文件为空：' + keyFile);
    return key.trim();
  }
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(keyFile)) {
    try {
      writeFileSync(keyFile, 'db-' + randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  const key = readFileSync(keyFile, 'utf8').trim();
  if (!key) throw new Error('本地密钥文件为空：' + keyFile);
  return key;
}

function ensureBridge() {
  if (process.platform !== 'win32') throw new Error('桌面适配器需要 Windows。');
  const bridgeSources = ['Bridge.cs', 'ModelMenu.cs', 'build.ps1'].map(name => path.join(root, 'desktop', name));
  if (existsSync(exe) && bridgeSources.every(file => statSync(file).mtimeMs <= statSync(exe).mtimeMs)) return;
  const build = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(root, 'desktop', 'build.ps1')], { stdio: 'inherit', windowsHide: true });
  if (build.error || build.status !== 0 || !existsSync(exe)) throw new Error('桌面适配器编译失败，请检查上方的编译器输出。');
}

// The bound desktop thread already holds the conversation. Only send a client
// transcript when that transcript is not a replay of the previous round.
function desktopAdapter() {
  let lastHistory = [];
  return async ({ messages, label, signal }) => {
    signal.throwIfAborted();
    const prefix = messages.slice(0, -1);
    const matches = prefix.length === lastHistory.length &&
      prefix.every((m, i) => m.role === lastHistory[i].role && m.content === lastHistory[i].content);
    const prompt = !prefix.length || matches ? messages.at(-1).content :
      '以下为客户端提供的对话记录，请回答最后一条用户消息。\n' +
      messages.map((m) => '[' + m.role + ']\n' + m.content).join('\n\n');
    const answer = await askWindow(prompt, label);
    lastHistory = [...messages, { role: 'assistant', content: answer }];
    return answer;
  };
}

function askWindow(prompt, label) {
  return new Promise((resolve, reject) => {
    // If the client disconnects after submission, drain this turn so that the
    // next caller cannot take its reply or submit while the desktop is busy.
    const child = spawn(exe, label ? ['ask', label] : ['ask'], { cwd: root, windowsHide: true, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let overflow = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (part) => {
      if (overflow) return;
      stdout += part;
      if (stdout.length > 4 * 1024 * 1024) { overflow = true; child.kill(); }
    });
    child.stderr.on('data', (part) => { stderr = (stderr + part).slice(-4096); });
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, 5 * 60_000);
    child.stdin.on('error', () => {}); // A bridge startup error may close stdin early.
    child.once('error', (err) => { clearTimeout(timeout); reject(err); });
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (timedOut) reject(new ApiError(504, 'desktop_timeout', '读取豆包回答超时。请先查看桌面会话，确认发送状态。'));
      else if (overflow) reject(new ApiError(502, 'response_too_large', '回复超过本地代理的大小限制。'));
      else if (code === 3) reject(new ApiError(403, 'model_access_denied', stderr.trim() || '当前账号没有该模型权限。'));
      else if (code !== 0) reject(new ApiError(503, 'desktop_unavailable', stderr.trim() || '桌面适配器未就绪。'));
      else resolve(stdout);
    });
    child.stdin.end(prompt, 'utf8');
  });
}

async function accountCommand(args, stateDir) {
  const { createAccounts, validateAccountAlias } = await import('./accounts.mjs');
  const accounts = createAccounts(root, stateDir);
  const [action, alias] = args;
  if (action === 'list' && args.length === 1) {
    const entries = await accounts.list();
    console.log(entries.length ? entries.map(a => (a.active ? '* ' : '  ') + a.alias).join('\n') : '账号池为空。');
    return;
  }
  if (args.length !== 2 || !['login', 'use', 'remove'].includes(action)) {
    throw new Error('用法：account list | login <别名> | use <别名> | remove <别名>');
  }
  validateAccountAlias(alias);
  if (action === 'login') {
    const { loginAccount } = await import('./oauth.mjs');
    await loginAccount({ onCredentials: credentials => accounts.put(alias, credentials) });
    console.log('账号已授权并保存：' + alias);
  } else if (action === 'use') {
    await accounts.use(alias);
    console.log('已选择默认账号：' + alias);
  } else {
    await accounts.remove(alias);
    console.log('已移除本机保存的账号：' + alias);
  }
}

async function main() {
  const requested = process.argv[2] ?? 'start';
  const command = requested === 'start' && process.platform === 'linux' ? 'pool' : requested;
  const stateDir = storageDirectory();
  if (command === 'key') { console.log(await readKey(stateDir)); return; }
  if (command === 'account') return accountCommand(process.argv.slice(3), stateDir);
  if (!['start', 'pool', 'status', 'autobind', 'calibrate'].includes(command)) throw new Error('支持的命令为 start、pool、account、autobind、calibrate、status、key。');
  if (command !== 'pool') ensureBridge();
  if (command !== 'start' && command !== 'pool') {
    const result = spawnSync(exe, [command], { stdio: 'inherit', cwd: root });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
  const port = Number(process.env.DOUBAO_PROXY_PORT ?? (command === 'pool' ? 47833 : 47831));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DOUBAO_PROXY_PORT 需要是 1 到 65535 的整数。');
  const host = command === 'pool' ? (process.env.DOUBAO_PROXY_HOST ?? '127.0.0.1') : '127.0.0.1';
  const family = isIP(host);
  if (!family) throw new Error('DOUBAO_PROXY_HOST 需要是一个 IPv4 或 IPv6 监听地址。');
  const options = { proxyKey: await readKey(stateDir) };
  if (command === 'pool') {
    const { createAccounts } = await import('./accounts.mjs');
    const { createPoolBackend } = await import('./pool.mjs');
    options.accountBackend = createPoolBackend(createAccounts(root, stateDir));
  } else {
    options.ask = desktopAdapter();
  }
  const server = createProxy(options);
  server.once('error', (err) => { console.error(err.message); process.exitCode = 1; });
  server.listen(port, host, () => {
    console.log('Base URL   http://' + (family === 6 ? '[' + host + ']' : host) + ':' + port + '/v1');
    console.log('模型列表   GET /v1/models');
    console.log('本机密钥   ' + path.join(stateDir, 'client-key.txt'));
    console.log(command === 'pool' ? '查看账号   node app.mjs account list' : '查看绑定   node app.mjs status');
  });
}

try { await main(); } catch (err) { console.error(err.message); process.exitCode = 1; }
