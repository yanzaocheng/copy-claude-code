#!/usr/bin/env node
// Operator entry point for the web console relay. It neither starts an agent nor reads ~/.claude-pro.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const help = `claude-pro-remote (Node.js 24+)
  init    --state DIR --domain example.org
  reserve --state DIR --file names.txt           # one old prefix per line; reserve before cutover
  issue   --state DIR NAME --out NEW_FILE        # a new name
  claim   --state DIR NAME --out NEW_FILE        # a reserved name, after checking the original owner
  rotate  --state DIR NAME --out NEW_FILE        # replace a credential, or re-enable a revoked one
  revoke  --state DIR NAME                       # end access, never free its name
  serve   --state DIR [--port 8791] [--allow-rename]
The HTTP listener is loopback-only; serve remote.<domain> and console names via HTTPS.
`;

// Create a private file *before* changing the DB. Bad/existing output paths cannot invalidate a working token.
function deliver(out, credential, register) {
  const fd = fs.openSync(out, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, `${JSON.stringify(credential, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    register();
  } catch (e) { fs.unlinkSync(out); throw e; }
}

async function main(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') { process.stdout.write(help); return; }
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('中继服务需要 Node.js 24 或更高版本');
  process.umask(0o077);
  const [cmd, ...rest] = args;
  const flags = { init: ['domain'], reserve: ['file'], issue: ['out'], claim: ['out'], rotate: ['out'], revoke: [], serve: ['port', 'allow-rename'] };
  if (!Object.hasOwn(flags, cmd)) throw new Error('未知命令，见 --help');
  const options = Object.fromEntries(['state', ...flags[cmd]].map((k) => [k, { type: k === 'allow-rename' ? 'boolean' : 'string' }]));
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options });
  if (!values.state) throw new Error('必须指定 --state DIR');
  if (positionals.length !== (['issue', 'claim', 'rotate', 'revoke'].includes(cmd) ? 1 : 0)) throw new Error('参数数量不正确，见 --help');
  const { Registry, newToken } = await import('../src/console-relay/registry.js');
  if (cmd === 'init') { Registry.create(values.state, values.domain); console.log('中继地址库已初始化'); return; }
  const registry = new Registry(values.state);
  try {
    const [handle] = positionals;
    if (cmd === 'reserve') {
      if (!values.file) throw new Error('需要 --file names.txt');
      const names = fs.readFileSync(values.file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      console.log(`新增预留前缀 ${registry.reserve(names)} 个。`);
    } else if (['issue', 'claim', 'rotate'].includes(cmd)) {
      if (!values.out) throw new Error('需要用 --out 指定新的私密文件；不会在屏幕或日志中打印凭据');
      const token = newToken();
      deliver(values.out, { url: `https://remote.${registry.domain}`, token }, () => {
        if (cmd === 'rotate') registry.changeToken(handle, token);
        else registry.issue(handle, token, { claim: cmd === 'claim' });
      });
      console.log(`凭据已写入 ${path.resolve(values.out)}；请通过安全渠道交付本人。`);
    } else if (cmd === 'revoke') {
      registry.changeToken(handle, null); console.log('中继凭据已吊销，前缀仍然保留。');
    } else {
      const port = Number(values.port ?? 8791);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1–65535');
      const { createConsoleRelay } = await import('../src/console-relay/server.js');
      const server = createConsoleRelay({ registry, domain: registry.domain, allowRename: Boolean(values['allow-rename']) });
      await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); ok(); }); });
      console.log(`远程控制台中继：127.0.0.1:${port}，控制地址 https://remote.${registry.domain}`);
      await new Promise((ok, fail) => {
        let stopping = false;
        const stop = () => { if (!stopping) { stopping = true; server.shutdown().then(ok, fail); } };
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
      });
    }
  } finally { registry.close(); }
}

main(process.argv.slice(2)).catch((e) => { console.error(`中继：${e.message}`); process.exitCode = 1; });
