// Someone who has just installed BrowserBear hasn't said which of their Chrome
// profiles agents may use, so none is used unless a command names it: agents
// get their own browser. It used to point at Mike's email, a profile a
// stranger hasn't got (28 Dec 2026). The agents' browser here is
// a fake (test/fakes/agent-host.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { macOnly, root, startBear } from './harness.mjs';

const fails = (p, re) => assert.rejects(p, (e) => (assert.match(e.stderr, re), true));

async function bear(t, options) {
  const ops = []; // what the user's own profile was asked to do
  const b = await startBear(t, ({ op, args }) => {
    if (!['tabs', 'mark'].includes(op)) ops.push(op);
    if (op === 'tabs') return [{ tabId: 5, url: 'https://studio.example/', title: 'Studio', active: true, agent: false, bear: false }];
    if (op === 'open') return { tabId: 6, url: args.url, title: 'Opened', active: true, agent: true, bear: true };
    if (op === 'cdp') return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' } }] };
    return true;
  }, {}, options);
  const starts = path.join(b.home, 'agent', 'fake-starts');
  t.after(() => fs.existsSync(starts) && fs.readFileSync(starts, 'utf8').trim().split('\n').forEach((pid) => { try { process.kill(Number(pid)); } catch {} }));
  return { ...b, ops, agentStarted: () => fs.existsSync(starts) };
}

test("with no main profile, a command with no --profile uses the agents' browser", { skip: macOnly }, async (t) => {
  const { browserbear, ops } = await bear(t, { main: null });
  assert.equal(await browserbear('open', 'https://example.com/', '--id'), '1001');
  assert.deepEqual(ops, []);
  assert.match(await browserbear('tabs'), /^agent:$/);
  // Their tab isn't found by a search that didn't name their profile.
  await fails(browserbear('claim', 'studio'), /no open tab matches "studio" in the agents' browser.*--profile "me@example\.com"/);

  // Named, it's used as ever.
  assert.equal(await browserbear('open', 'https://example.com/', '--profile', 'me@example.com', '--id'), '6');
  assert.match(await browserbear('tabs', '--profile', 'Work'), /5\* Studio/);
  assert.match(await browserbear('claim', 'studio', '--profile', 'Work'), /tab 5/);
  // One that isn't open stays shut, and nobody else's email is suggested.
  await fails(browserbear('open', 'https://example.com/', '--profile', 'other@example.com'), /won't open one for it unasked\. Leave --profile out.*--open-profile.*main-profile <its email>/);

  assert.match(await browserbear('main-profile'), /^main profile: none set, so agents use their own browser/);
  const list = await browserbear('profiles');
  assert.match(list, /No main profile is set.*browserbear main-profile <email>/);
  assert.doesNotMatch(list, /\(main\)/);
});

test('with one set, the only connected profile is used without being named, as before', { skip: macOnly }, async (t) => {
  const { browserbear, agentStarted } = await bear(t);
  assert.equal(await browserbear('open', 'https://example.com/', '--id'), '6');
  assert.match(await browserbear('tabs'), /5\* Studio/);
  assert.match(await browserbear('claim', 'studio'), /tab 5/);
  assert.equal(agentStarted(), false);
  assert.match(await browserbear('main-profile', 'none'), /none set/);
  assert.equal(await browserbear('open', 'https://example.com/', '--id'), '1001');
});

// Mike's Mac on the day this landed: no file, as the default was his.
test('the main profile in use before there was a file for it is kept, once', { skip: macOnly }, async (t) => {
  const { browserbear, home } = await bear(t, { main: null });
  const restartedWith = async (main) => {
    const { pid } = JSON.parse(await browserbear('status'));
    process.kill(pid);
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    fs.writeFileSync(path.join(home, 'seen-tabs.json'), JSON.stringify({ tabs: [], drops: [], main }));
    await browserbear('tabs', '--profile', 'me@example.com');
  };
  await restartedWith(null);
  assert.match(await browserbear('main-profile'), /none set/);
  await restartedWith('me@example.com');
  assert.match(await browserbear('main-profile'), /^main profile: me@example\.com\./);
  await browserbear('main-profile', 'none');
  await restartedWith('me@example.com');
  assert.match(await browserbear('main-profile'), /none set/);
});

test("nobody's email is written into what's installed", () => {
  const files = ['cli.mjs', ...['service', 'agent', 'host', 'extension', 'scripts'].flatMap((d) => fs.readdirSync(path.join(root, d)).map((f) => path.join(d, f)))].filter((f) => /\.(mjs|js|sh|html|json)$/.test(f));
  assert.ok(files.length > 10);
  for (const f of files) {
    const found = (fs.readFileSync(path.join(root, f), 'utf8').match(/[\w.+-]+@[\w-]+\.[a-z]{2,}\b/gi) || []).filter((e) => !/@(example|company)\.com$/.test(e));
    assert.deepEqual(found, [], f);
  }
});
