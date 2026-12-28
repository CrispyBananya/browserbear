// The agents' browser runs with no window (28 Dec 2026): Mike found a second
// browser on his screen confusing. The real host and a real Chrome here, since
// what matters is what a site and macOS see of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { AGENT_APP, CHROME, macOnly, root, startAgentBear, startBear } from './harness.mjs';

const skip = !fs.existsSync(CHROME) && 'no Chrome';
const MAC = process.platform === 'darwin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!doctype html><title>Page</title><h1>Hello</h1><button id="go">Go</button>
<script>
window.clicks = [];
go.addEventListener('click', (e) => clicks.push(e.isTrusted));
document.cookie = 'kept=yes; max-age=9999';
window.workerSays = new Promise((r) => { new Worker(URL.createObjectURL(new Blob(['postMessage(navigator.userAgent)']))).onmessage = (e) => r(e.data); });
</script>`;
async function site(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') seen.push(req.headers);
    res.setHeader('content-type', 'text/html');
    // Asks for the longer hints too, which Chrome then sends on every request.
    res.setHeader('accept-ch', 'Sec-CH-UA-Full-Version-List');
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { url: `http://localhost:${server.address().port}/`, seen };
}
const fails = (p, re) => assert.rejects(p, (e) => (assert.match(e.stderr || e.message, re), true));

test('it has no window, and a site sees an ordinary Chrome', { skip }, async (t) => {
  const { url, seen } = await site(t);
  const b = await startAgentBear(t);
  const out = await b.browserbear('open', url, '--profile', 'agent');
  assert.match(out, /^opened tab \d+ in the agents' browser \(Google Chrome\), with no window, out of the user's sight\n/);
  assert.match(out, /button "Go"/);
  const tab = /tab (\d+)/.exec(out)[1];

  const [browser, ...more] = b.browsers();
  assert.equal(more.length, 0);
  assert.match(browser.args, / --headless=new /);
  assert.doesNotMatch(browser.args, /no-sandbox/);
  // No Dock icon: macOS doesn't know it as an app with one.
  if (MAC) assert.match(execFileSync('/usr/bin/lsappinfo', ['info', '-only', 'ApplicationType', String(browser.pid)]).toString(), /^\s*$|"BackgroundOnly"|"UIElement"|\[ NULL \]/);

  const js = (e) => b.browserbear('eval', tab, e);
  assert.equal(await js('navigator.webdriver'), 'false');
  const ua = await js('navigator.userAgent');
  assert.match(ua, /^Mozilla\/5\.0 .* Chrome\/\d+/);
  for (const said of [ua, await js('workerSays'), await js('JSON.stringify(navigator.userAgentData)'), ...seen.flatMap((h) => Object.values(h))]) assert.doesNotMatch(String(said), /headless/i);
  assert.equal(seen[0]['user-agent'], ua);
  assert.match(seen[0]['sec-ch-ua'], /"Google Chrome";v="\d+"/);
  // The version it's really running, not one written down somewhere.
  const { Browser } = await (await fetch(`http://127.0.0.1:${b.port}/json/version`)).json();
  assert.equal(/Chrome\/(\d+)/.exec(ua)[1], /\/(\d+)/.exec(Browser)[1]);
  assert.ok(Number(await js('screen.width')) >= Number(await js('outerWidth')), 'a window bigger than its screen');

  // Real clicks land, with nothing brought forward.
  await b.browserbear('click', tab, '--text', 'Go');
  assert.equal(await js('JSON.stringify(clicks)'), '[true]');
});

// Helium dropped npmjs.com when it was the first page after a start, and open
// said it had opened a blank tab. An empty 204 answer is dropped the same way.
test('a page dropped on the way is tried again, and one that never comes is an error', { skip }, async (t) => {
  let asked = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/file') return res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="a.zip"' }).end('zip');
    if (req.url === '/never' || (req.url === '/late' && ++asked === 1)) return res.writeHead(204).end();
    res.setHeader('content-type', 'text/html');
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://localhost:${server.address().port}`;
  const b = await startAgentBear(t);
  assert.match(await b.browserbear('open', `${url}/late`, '--profile', 'agent'), /button "Go"/);
  assert.equal(asked, 2);
  await assert.rejects(b.browserbear('open', `${url}/never`, '--profile', 'agent'), (e) => (assert.match(e.stdout + e.stderr, /the page didn't load \(net::ERR_ABORTED\): tab \d+ is still blank/), true));
  // A download leaves its tab blank too, and that's no error.
  await b.browserbear('open', `${url}/file`, '--profile', 'agent');
});

test("what needs a window is refused, saying what to do; a still and a shot aren't", { skip: macOnly || skip }, async (t) => {
  const { url } = await site(t);
  const b = await startAgentBear(t, undefined, { THREADBEAR_THREAD_ID: 'thread-one' });
  const tab = Number(await b.browserbear('open', url, '--profile', 'agent', '--id'));
  const page = { tab, profile: 'agent-chrome' };

  const still = await b.rpc('panelStill', { ...page, width: 320 });
  assert.equal(Buffer.from(still.data, 'base64').subarray(0, 2).toString('hex'), 'ffd8', 'a JPEG');
  const png = await b.browserbear('shot', String(tab));
  assert.equal(fs.readFileSync(png).subarray(1, 4).toString(), 'PNG');

  // For Threadbear's panel, to stop offering Show window.
  assert.equal((await b.rpc('panelState')).tabs.find((x) => x.tabId === tab).windowless, true);
  assert.equal(b.tabsFile().tabs.find((x) => x.tabId === tab).windowless, true);
  await fails(b.rpc('panelShow', page), /no window.*Open the page in your own Chrome/);

  // No Chrome of the user's to send them to.
  await fails(b.browserbear('show', String(tab)), /runs with no window.*real clicks work there as it is.*browserbear shot/s);
  const noChrome = /can't be handed to the user.*no window.*add the extension.*browserbear main-profile <its email>.*browserbear agent-window on/s;
  await fails(b.browserbear('handoff', String(tab)), noChrome);
  await fails(b.browserbear('focus', String(tab)), noChrome);
  await fails(b.browserbear('handoff', String(tab), '--agent-browser', '--wait', '--timeout', '5'), noChrome);

  // With one: there, and --agent-browser isn't offered, as it can't work.
  await b.browserbear('main-profile', 'me@example.com');
  const theirs = (e) => (assert.match(e.stderr, /their own Chrome.*--profile "me@example\.com".*browserbear agent-window on/s), assert.doesNotMatch(e.stderr, /--agent-browser/), true);
  await assert.rejects(b.browserbear('handoff', String(tab)), theirs);
  await fails(b.browserbear('show', String(tab)), /open the page in their own Chrome with --profile "me@example\.com"/);
  await assert.rejects(b.browserbear('handoff', String(tab), '--agent-browser'), theirs);
  // Refused, so it's still the agent's to work in and close.
  assert.equal(b.tabsFile().tabs.find((x) => x.tabId === tab).handoffs, 0);
  assert.match(await b.browserbear('close', String(tab)), /closed tab/);

  await b.browserbear('agent-only', 'on');
  const again = await b.browserbear('open', url, '--id');
  await fails(b.browserbear('handoff', again), /agent-only is on.*browserbear agent-window on/s);
});

// The browser that was running before (with windows) when this lands. The one
// here runs with a bare --headless, which has no window to put on anyone's
// screen but isn't how the host starts it, so it counts as the old one. The
// real thing, with windows, was run on another Mac.
test('one left running with windows is restarted without, keeping its pages, ids and cookies', { skip }, async (t) => {
  const { url, seen } = await site(t);
  const b = await startAgentBear(t);
  const profile = b.agentFile('chrome-profile');
  fs.mkdirSync(profile, { recursive: true });
  const old = spawn(CHROME, ['--headless', '--use-mock-keychain', '--password-store=basic', `--user-data-dir=${profile}`, `--remote-debugging-port=${b.port}`, '--no-first-run', '--no-startup-window'], { stdio: 'ignore' });
  const oldGone = new Promise((r) => old.once('exit', (code, signal) => r({ code, signal })));
  let page = null;
  for (let i = 0; i < 100 && !page; i++) {
    await sleep(100);
    page = await fetch(`http://127.0.0.1:${b.port}/json/new?${url}page`, { method: 'PUT' }).then((r) => r.json(), () => null);
  }
  for (let i = 0; i < 50 && !seen.length; i++) await sleep(100);
  await sleep(500); // its script sets the cookie
  // As the old host left them.
  fs.writeFileSync(b.agentFile('tab-ids.json'), JSON.stringify({ [page.id]: 1005 }));
  fs.writeFileSync(b.agentFile('tab-threads.json'), JSON.stringify({ [page.id]: 'thread-one' }));

  await b.browserbear('tabs', '--profile', 'agent');
  // It quit by itself, so its profile was written out, and there's just one.
  assert.deepEqual(await oldGone, { code: 0, signal: null });
  assert.equal(b.browsers().length, 1);
  assert.match(b.browsers()[0].args, / --headless=new /);
  for (let i = 0; i < 50 && seen.length < 2; i++) await sleep(100);
  assert.match(await b.browserbear('read', '1005'), /Hello/);
  assert.equal(b.tabsFile().tabs[0].thread, 'thread-one');
  assert.match(seen[1].cookie || '', /kept=yes/);

  // Right already, so a new host takes it over as it is.
  const { pid } = b.browsers()[0];
  process.kill(b.tabsFile().pid);
  for (let i = 0; i < 50 && JSON.parse(await b.browserbear('status')).profiles.includes('agent'); i++) await sleep(100);
  assert.match(await b.browserbear('tabs', '--profile', 'agent'), /1005/);
  assert.equal(b.browsers()[0].pid, pid);
});

test('the name it gives is asked for again when the browser has updated', { skip }, async (t) => {
  const { url } = await site(t);
  const b = await startAgentBear(t);
  fs.mkdirSync(b.agentFile(''), { recursive: true });
  fs.writeFileSync(b.agentFile('user-agent.json'), JSON.stringify({ exe: CHROME, version: '1.0.0.0', userAgent: 'Mozilla/5.0 Chrome/1.0' }));
  const tab = await b.browserbear('open', url, '--profile', 'agent', '--id');
  assert.doesNotMatch(await b.browserbear('eval', tab, 'navigator.userAgent'), /Chrome\/1\.0/);
  assert.notEqual(JSON.parse(fs.readFileSync(b.agentFile('user-agent.json'), 'utf8')).version, '1.0.0.0');
});

test("a browser that won't start says why, at once", async (t) => {
  const dir = fs.mkdtempSync('/tmp/browserbear-app-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'broken');
  fs.writeFileSync(app, '#!/bin/sh\necho "a library is missing" >&2\nexit 1\n', { mode: 0o755 });
  const b = await startAgentBear(t, undefined, { BROWSERBEAR_AGENT_APP: app });
  const at = Date.now();
  await fails(b.browserbear('open', 'https://example.com/', '--profile', 'agent'), /agents' browser \(broken\) didn't start: a library is missing/);
  assert.ok(Date.now() - at < 15_000, `took ${Date.now() - at} ms`);
});

test('agent-window is off unless turned on, and the environment overrides it', { skip: macOnly }, async (t) => {
  const { browserbear, home, env } = await startBear(t, ({ op }) => (op === 'tabs' ? [] : true), { BROWSERBEAR_AGENT_APP: AGENT_APP, BROWSERBEAR_AGENT_WINDOW: '' });
  const given = (value) => execFileSync(process.execPath, [path.join(root, 'cli.mjs'), 'agent-window'], { env: { ...env, BROWSERBEAR_AGENT_WINDOW: value } }).toString();
  assert.match(await browserbear('agent-window'), /^agent-window is off: the agents' browser runs with no window$/);
  assert.match(await browserbear('agent-window', 'on'), /is on: .*real windows.*browserbear reload --profile agent/);
  assert.ok(fs.existsSync(path.join(home, 'agent-window')));
  assert.match(given('0'), /is off/);
  await fails(browserbear('agent-window', 'maybe'), /takes on or off/);
  assert.match(await browserbear('agent-window', 'off'), /is off/);
  assert.match(given('1'), /is on/);
});

// Tests run beside each other, and beside the BrowserBear in use on this Mac.
test("another folder's agents' browser isn't taken for this one's", { skip }, async (t) => {
  const { url } = await site(t);
  const [a, b] = [await startAgentBear(t), await startAgentBear(t)];
  await a.browserbear('open', url, '--profile', 'agent');
  assert.match(await b.browserbear('open', url, '--profile', 'agent'), /^opened tab/);
  assert.equal(a.browsers().length, 1);
  assert.equal(b.browsers().length, 1);
  // And only one is started for each: a second copy leaves.
  const again = spawn(process.execPath, [path.join(root, 'agent', 'agent-host.mjs'), a.home], { env: a.env, stdio: 'ignore' });
  await new Promise((r) => again.once('exit', r));
  assert.match(a.log(), new RegExp(`another host is running, pid ${a.tabsFile().pid} `));
});
