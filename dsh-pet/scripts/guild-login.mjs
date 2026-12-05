#!/usr/bin/env node
/**
 * 登录公会后台（Creator Network OS），把会话令牌存到 $DSH_HOME/dsh-pet/guild.json（权限 0600）。
 *
 * 用法（在终端里由本人运行，账号密码只在这里输入）：
 *   npm run guild:login -- --env /path/to/newWith/.env.local [--api http://localhost:3100]
 *
 * - Supabase 地址与匿名 key 是公开值，从后台仓库的 env 文件里只读这两项（与浏览器扩展同源配置）。
 * - 密码只用于这一次换令牌，不落盘、不打印；落盘的是 access / refresh token，桌宠按需自动续期。
 * - 退出登录：删除 guild.json 即可（桌宠随即不再挂公会工具）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** 只从 env 文件里取两个公开值，其余变量一概不读。 */
function readPublicSupabase(envPath) {
  const wanted = new Set(['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']);
  const out = {};
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || !wanted.has(m[1])) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  if (!out.NEXT_PUBLIC_SUPABASE_URL || !out.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    throw new Error('env 文件里缺少 NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY');
  }
  return { url: out.NEXT_PUBLIC_SUPABASE_URL.replace(/\/+$/, ''), anonKey: out.NEXT_PUBLIC_SUPABASE_ANON_KEY };
}

function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), resolve(a.trim()))));
}

/** 不回显地读一行（密码）。 */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('请在交互式终端里运行（需要隐藏输入密码）'));
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (c === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const envPath = arg('--env');
  if (!envPath || !existsSync(envPath)) {
    console.error('用法：npm run guild:login -- --env /path/to/newWith/.env.local [--api http://localhost:3100]');
    process.exit(2);
  }
  const apiBase = arg('--api', 'http://localhost:3100').replace(/\/+$/, '');
  const supabase = readPublicSupabase(envPath);

  const email = await ask('公会后台帐号（邮箱）：');
  const password = await askHidden('密码（输入时不显示）：');
  if (!email || !password) {
    console.error('帐号或密码为空，已取消');
    process.exit(1);
  }

  const res = await fetch(`${supabase.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: supabase.anonKey },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') {
    console.error(`登录失败（HTTP ${res.status}）：请检查帐号密码`);
    process.exit(1);
  }

  const now = Math.floor(Date.now() / 1000);
  const session = {
    apiBase,
    supabaseUrl: supabase.url,
    supabaseAnonKey: supabase.anonKey,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: typeof body.expires_at === 'number' ? body.expires_at : now + (body.expires_in ?? 3600),
    email,
  };
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const dir = join(home, 'dsh-pet');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'guild.json');
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  console.log(`已登录 ${email}，令牌已存到 ${file}（权限 600）。后台地址：${apiBase}`);
}

main().catch((e) => {
  console.error('登录出错：', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
