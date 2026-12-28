// A Linux machine with no screen (Mike's cloud runner, 28 Dec 2026): the
// agents' browser is the only one, and what needs the user says so. The ones
// that need Linux itself are skipped on a Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { CHROME, root, startAgentBear } from './harness.mjs';
import { homeFor, needsMac } from '../service/platform.mjs';

const run = promisify(execFile);
const LINUX = process.platform === 'linux';
const skip = !LINUX ? 'Linux only' : !fs.existsSync(CHROME) && 'no Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = (p, re) => assert.rejects(p, (e) => (assert.match(e.stderr || e.message, re), true));

async function site(t, html) {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://localhost:${server.address().port}/`;
}
function tmp(t) {
  const dir = fs.mkdtempSync('/tmp/browserbear-linux-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('where its files go', () => {
  const at = (platform, env = {}) => homeFor({ platform, env, homedir: '/home/me' });
  assert.equal(at('darwin'), '/home/me/Library/Application Support/BrowserBear');
  assert.equal(at('darwin', { XDG_STATE_HOME: '/state' }), '/home/me/Library/Application Support/BrowserBear');
  assert.equal(at('linux'), '/home/me/.local/state/browserbear');
  assert.equal(at('linux', { XDG_STATE_HOME: '/state' }), '/state/browserbear');
  assert.equal(at('linux', { XDG_STATE_HOME: 'not/absolute' }), '/home/me/.local/state/browserbear');
  for (const p of ['darwin', 'linux']) assert.equal(at(p, { BROWSERBEAR_HOME: '/mine', XDG_STATE_HOME: '/state' }), '/mine');
});

const NEEDS_USER = ['profiles', 'handoff', 'focus', 'fill', 'main-profile', 'agent-only', 'agent-window'];
test('what needs the user is refused in one sentence without a screen, and only there', () => {
  for (const cmd of [...NEEDS_USER, 'panelState', 'panelStill', 'panelShow', 'panelChromeOpen']) {
    const said = needsMac(cmd, false).message;
    assert.match(said, new RegExp(`^${cmd} doesn't work on this machine: it has no screen, so .* the user's Mac$`));
    assert.doesNotMatch(said, /\. /);
    assert.equal(needsMac(cmd, true), null);
  }
  for (const cmd of ['open', 'tabs', 'snap', 'click', 'type', 'shot', 'download', 'show', 'close', 'status', 'reload']) assert.equal(needsMac(cmd, false), null);
});

test("a sandbox that can't start is said, not turned off", async (t) => {
  const app = path.join(tmp(t), 'chrome');
  const ran = `${app}.args`;
  const refuses = (words) => fs.writeFileSync(app, `#!/bin/sh\necho "$@" >> ${ran}\necho "[1:1:FATAL:x.cc(1)] ${words}" >&2\nexit 1\n`, { mode: 0o755 });
  const b = await startAgentBear(t, undefined, { BROWSERBEAR_AGENT_APP: app });
  refuses('No usable sandbox! If you are running on Ubuntu 23.10+ ...');
  await fails(b.browserbear('open', 'https://example.com/', '--profile', 'agent'), /didn't start: its sandbox can't start on this machine, and BrowserBear won't run it without one.*Google's own package/);
  refuses('Running as root without --no-sandbox is not supported. See https://crbug.com/638180.');
  await fails(b.browserbear('open', 'https://example.com/', '--profile', 'agent'), /its sandbox can't start as root.*ordinary user/);
  assert.doesNotMatch(fs.readFileSync(ran, 'utf8'), /no-sandbox/);
});

test("with no --profile it works in the agents' browser, sandboxed, and no other", { skip }, async (t) => {
  const url = await site(t, '<title>Page</title><h1>Hello</h1>');
  const b = await startAgentBear(t);
  const at = Date.now();
  const out = await b.browserbear('open', url);
  // It waited 25 s for a desktop keyring that isn't there.
  assert.ok(Date.now() - at < 10_000, `the first page took ${Date.now() - at} ms`);
  assert.match(out, /^opened tab \d+ in the agents' browser \(Google Chrome\), with no window/);
  const tab = /tab (\d+)/.exec(out)[1];
  assert.match(await b.browserbear('tabs'), new RegExp(`^agent:\\n {2}${tab}\\* Page <`));
  assert.match(await b.browserbear('claim', 'localhost'), new RegExp(`^tab ${tab}: Page`));
  assert.match(await b.browserbear('read', tab), /Hello/);
  assert.equal(fs.readFileSync(await b.browserbear('shot', tab)).subarray(1, 4).toString(), 'PNG');

  // The page's own process is held by the kernel's filter (2) that the sandbox sets.
  assert.doesNotMatch(b.browsers()[0].args, /no-sandbox/);
  const cmdline = (p) => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8'); } catch { return ''; } };
  const pages = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d) && cmdline(d).includes('--type=renderer') && cmdline(d).includes(b.home));
  assert.ok(pages.length, 'no page processes found');
  for (const p of pages) assert.match(fs.readFileSync(`/proc/${p}/status`, 'utf8'), /^Seccomp:\s*2$/m);

  // The debugging port is this machine's alone.
  const outside = Object.values(os.networkInterfaces()).flat().find((i) => !i.internal && i.family === 'IPv4')?.address;
  const reaches = (host) => new Promise((r) => { const s = net.connect(b.port, host, () => (s.destroy(), r(true))); s.on('error', () => r(false)); });
  assert.equal(await reaches('127.0.0.1'), true);
  if (outside) assert.equal(await reaches(outside), false);

  await fails(b.browserbear('open', url, '--profile', 'Personal'), /no profile "Personal" on this machine: it has no screen.*without --profile.*on their Mac/);
  for (const cmd of NEEDS_USER) await fails(b.browserbear(cmd, tab), new RegExp(`${cmd} doesn't work on this machine: it has no screen`));
  for (const cmd of ['panelState', 'panelStill', 'panelShow', 'panelChromeWindows']) await fails(b.rpc(cmd, { tab: Number(tab) }), /doesn't work on this machine/);
  await fails(b.browserbear('show', tab), /nothing to bring forward.*on their Mac: this machine has no screen/);
});

// The usual words send the user to a handoff.
test('a sign-in page says it needs the Mac', { skip }, async (t) => {
  const url = await site(t, '<title>Sign in</title><form><input type="email" aria-label="Email"><input type="password" aria-label="Password"><button>Sign in</button></form>');
  const b = await startAgentBear(t);
  const out = await b.browserbear('open', url);
  assert.match(out, /looks like a sign-in page.*has no screen.*the user's Mac/);
  assert.doesNotMatch(out, /handoff/);
});

test("Control is the shortcut key, and the Mac's Meta stands for it", { skip }, async (t) => {
  const url = await site(t, `<title>Keys</title><input id="a" aria-label="a"><input id="b" aria-label="b"><input id="mask" aria-label="mask"><script>
// Puts its own letters in front of inserted text, as eToro's SWIFT box did, so
// type has to select it all to clear it (typeChecked in service.mjs).
mask.addEventListener('input', (e) => { if (e.data?.length > 1) mask.value = 'AU' + mask.value; });
</script>`);
  const b = await startAgentBear(t);
  const tab = await b.browserbear('open', url, '--id');
  const js = (e) => b.browserbear('eval', tab, e);
  for (const mod of ['Control', 'Meta', 'Cmd']) {
    await js("a.value = 'old text'; b.value = ''; a.focus(); a.setSelectionRange(0, 0)");
    await b.browserbear('key', tab, `${mod}+a`);
    assert.equal(await js('a.value.slice(a.selectionStart, a.selectionEnd)'), 'old text', `${mod}+a`);
    await b.browserbear('key', tab, `${mod}+x`);
    assert.equal(await js('a.value'), '', `${mod}+x`);
    await js('b.focus()');
    await b.browserbear('key', tab, `${mod}+v`);
    assert.equal(await js('b.value'), 'old text', `${mod}+v`);
    await b.browserbear('key', tab, `${mod}+z`);
    assert.equal(await js('b.value'), '', `${mod}+z`);
  }
  await js('mask.focus()');
  await b.browserbear('type', tab, '-', 'NATAAU3303M');
  assert.equal(await js('mask.value'), 'NATAAU3303M');
});

test("somebody else's browser on the port is left alone", { skip }, async (t) => {
  const b = await startAgentBear(t);
  const profile = tmp(t);
  const theirs = spawn(CHROME, ['--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${b.port}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  const gone = new Promise((r) => theirs.once('exit', r));
  t.after(async () => { theirs.kill(); await gone; });
  for (let i = 0; i < 50 && !(await fetch(`http://127.0.0.1:${b.port}/json/version`).catch(() => null)); i++) await sleep(100);
  await fails(b.browserbear('open', 'https://example.com/'), /something else \(.*chrome.*\) is on the agents' browser's port \d+; set BROWSERBEAR_AGENT_PORT/);
  assert.equal(theirs.exitCode, null);
});

test('it finds Chromium where there is no Google Chrome, and says when there is neither', { skip: !LINUX && 'Linux only' }, async (t) => {
  const bin = tmp(t);
  const b = await startAgentBear(t, undefined, { BROWSERBEAR_AGENT_APP: '', PATH: bin });
  await fails(b.browserbear('open', 'https://example.com/'), /isn't installed.*Install Google Chrome from .*or Chromium/);
  const put = (name) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "this is ${name}" >&2\nexit 1\n`, { mode: 0o755 });
  put('chromium');
  await fails(b.browserbear('open', 'https://example.com/'), /\(Chromium\) didn't start: this is chromium/);
  for (const name of ['google-chrome', 'google-chrome-stable']) {
    put(name);
    await fails(b.browserbear('open', 'https://example.com/'), new RegExp(`\\(Google Chrome\\) didn't start: this is ${name}`));
  }
});

test('an update on disk restarts it only when no pages are open', { skip }, async (t) => {
  const url = await site(t, '<title>Page</title><h1>Hello</h1>');
  const dir = tmp(t);
  const app = path.join(dir, 'google-chrome-stable');
  const version = path.join(dir, 'version');
  fs.writeFileSync(app, `#!/bin/sh\nif [ "$1" = --version ] && [ -f ${version} ]; then cat ${version}; exit; fi\nexec ${CHROME} "$@"\n`, { mode: 0o755 });
  const b = await startAgentBear(t, undefined, { BROWSERBEAR_AGENT_APP: app });
  const first = await b.browserbear('open', url, '--id');
  const { pid } = b.browsers()[0];
  fs.writeFileSync(version, 'Google Chrome 999.0.0.1\n');
  const second = await b.browserbear('open', url, '--id');
  assert.equal(b.browsers()[0].pid, pid, 'restarted with a page open');
  assert.match(await b.browserbear('read', first), /Hello/);
  await b.browserbear('close', first);
  await b.browserbear('close', second);
  await b.browserbear('open', url);
  assert.equal(b.browsers().length, 1);
  assert.notEqual(b.browsers()[0].pid, pid);
});

test('install.sh needs no root, and the command it makes works from a fresh home', { skip: !LINUX && 'Linux only' }, async (t) => {
  const home = tmp(t);
  const { stdout } = await run('sh', [path.join(root, 'scripts', 'install.sh')], { env: { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` } });
  assert.match(stdout, /Installed: ~\/\.local\/bin\/browserbear/);
  assert.match(stdout, /isn't on your PATH/);
  assert.ok(!fs.existsSync(path.join(home, 'Library')), 'a Mac folder on Linux');
  // Without node on the PATH, as over ssh with nvm.
  const browserbear = (...a) => run(path.join(home, '.local', 'bin', 'browserbear'), a, { env: { HOME: home, PATH: '/usr/bin:/bin' } }).then((r) => r.stdout);
  assert.match(await browserbear('help'), /~\/\.local\/state\/browserbear\/out\/downloads/);
  const status = JSON.parse(await browserbear('status'));
  process.kill(status.pid);
  assert.equal(status.socket, path.join(home, '.local', 'state', 'browserbear', 'browserbear.sock'));
});
