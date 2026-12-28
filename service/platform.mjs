// What differs between a Mac and a Linux machine with no screen (a cloud
// runner, 28 Dec 2026). On Linux there's no Chrome of the user's, only the
// agents' own browser, signed out and with no window.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAC = process.platform === 'darwin';

// Where BrowserBear keeps its files. BROWSERBEAR_HOME wins on both.
export function homeFor({ platform = process.platform, env = process.env, homedir }) {
  if (env.BROWSERBEAR_HOME) return env.BROWSERBEAR_HOME;
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'BrowserBear');
  // The spec says to ignore a relative one.
  const state = path.isAbsolute(env.XDG_STATE_HOME || '') ? env.XDG_STATE_HOME : path.join(homedir, '.local', 'state');
  return path.join(state, 'browserbear');
}

// Commands that are about the user's own Chrome, or need them at the screen:
// refused where there's neither, in one sentence, before anything's tried.
const NEEDS_USER = {
  profiles: "there are no Chrome profiles of the user's to list",
  handoff: "there's nobody to hand a tab to",
  focus: "there's no window to bring forward",
  fill: '1Password has nobody to ask for the sign-in',
  'main-profile': "there's no Chrome profile of the user's to make the main one",
  'agent-only': "agents have only their own browser here",
  'agent-window': "the agents' browser can't have windows",
  panel: "there's no Browser panel to show a page in",
};
export function needsMac(cmd, mac = MAC) {
  const why = !mac && NEEDS_USER[/^panel[A-Z]/.test(cmd) ? 'panel' : cmd];
  return why ? new Error(`${cmd} doesn't work on this machine: it has no screen, so ${why}, and a job that needs that has to be done on the user's Mac`) : null;
}

const ps = (...args) => execFileSync('/bin/ps', args, { maxBuffer: 16 * 1024 * 1024 }).toString();
// From /proc on Linux: ps isn't always installed, and cuts names to 15 letters.
const cmdline = (pid) => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();

// Every process, as { pid, args }.
export function processes() {
  if (MAC) return ps('-axwwo', 'pid=,args=').split('\n').map((row) => /^\s*(\d+)\s+(.*)$/.exec(row)).filter(Boolean).map(([, pid, args]) => ({ pid: Number(pid), args: args.trim() }));
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).flatMap((d) => {
    try {
      return [{ pid: Number(d), args: cmdline(d) }];
    } catch {
      return []; // it ended while we looked
    }
  });
}

// One process's command line and program, or '' if it has gone.
export function argsOf(pid) {
  try {
    return MAC ? ps('-ww', '-o', 'args=', '-p', String(pid)).trim() : cmdline(pid);
  } catch {
    return '';
  }
}
export function programOf(pid) {
  try {
    return MAC ? ps('-o', 'comm=', '-p', String(pid)).trim() : fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return '';
  }
}

// The agents' browser's hosts for this BrowserBear folder: Node running that
// very file, not an editor that has it open. They're started with the folder as
// their argument, since a test's host, with a folder of its own, was taken for
// the one the service was waiting on. One without is from before that (or its
// reload), when there was only the usual folder.
export function agentHosts(file, home) {
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const usual = home === homeFor({ env: { ...process.env, BROWSERBEAR_HOME: '' }, homedir: os.homedir() });
  const running = new RegExp(`^(?:.*/)?node\\s+${literal(file)}(?:\\s+${literal(home)})${usual ? '?' : ''}$`);
  return processes().filter(({ args }) => running.test(args)).map(({ pid }) => pid);
}
