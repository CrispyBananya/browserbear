// The two wire formats BrowserBear speaks, and where its files live.
//  - Chrome native messaging: 4-byte little-endian length, then JSON.
//  - Everything on the local socket: one JSON object per line.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { MAC, homeFor } from './platform.mjs';

export const HOME = homeFor({ homedir: os.homedir() });
export const SOCKET = path.join(HOME, 'browserbear.sock');
export const LOGS = path.join(HOME, 'logs');
export const OUT = path.join(HOME, 'out'); // screenshots and page dumps

// The one Chrome profile the user keeps open (19 Dec 2026: windows of several
// profiles at once kept confusing Mike). Another profile that isn't
// connected is refused rather than opened, unless the agent asks with
// --open-profile. Its email (or whole name) is in this file, written by
// `browserbear main-profile <email>`. Null until the user has said which:
// then agents work in their own browser, and the user's Chrome only when a
// command names a profile. (It was Mike's own email until 28 Dec 2026, a
// profile nobody else has.)
export const MAIN_PROFILE_FILE = path.join(HOME, 'main-profile');
export function mainProfile() {
  try {
    return fs.readFileSync(MAIN_PROFILE_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// Whether the agents' browser has windows. It hasn't unless this file is there,
// written by `browserbear agent-window on` (28 Dec 2026: a second browser on
// the screen confused Mike). BROWSERBEAR_AGENT_WINDOW=1 or 0 overrides it.
// Never on Linux, which has no screen to put them on.
export const AGENT_WINDOW_FILE = path.join(HOME, 'agent-window');
export function agentWindowWanted() {
  if (!MAC) return false;
  const env = process.env.BROWSERBEAR_AGENT_WINDOW;
  return env ? env !== '0' : fs.existsSync(AGENT_WINDOW_FILE);
}
// Why the agents' browser last failed to start, from its host for the service.
export const AGENT_START_ERROR = path.join(HOME, 'agent', 'start-error.txt');

export function encodeNative(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

// Feed it chunks from stdin; it calls onMessage once per complete frame. Pieces
// are kept apart until a frame is all there, so a big screenshot coming in 64 KB
// at a time isn't copied again for every piece. A frame that isn't JSON is
// skipped, as on the socket: thrown, it took the host down with it.
export function nativeReader(onMessage) {
  let pieces = [];
  let have = 0;
  let want = 4; // bytes needed before there's anything to do
  return (chunk) => {
    pieces.push(chunk);
    have += chunk.length;
    while (have >= want) {
      let buf = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, have);
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) {
        pieces = [buf];
        want = 4 + len;
        break;
      }
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      pieces = buf.length ? [buf] : [];
      have = buf.length;
      want = 4;
      let msg;
      try {
        msg = JSON.parse(body.toString('utf8'));
      } catch {
        continue;
      }
      // A message is an object, as on the socket: a bare null threw in the host.
      if (msg && typeof msg === 'object') onMessage(msg);
    }
  };
}

// Sockets hand over bytes in pieces that can end inside a character, so they're
// decoded across pieces: decoding each on its own turned "—" and "🐻" in a page
// that came in more than 8 KB at a time into "���". A line that isn't JSON is
// skipped: thrown from a socket's data handler it took the whole service, and
// every agent's commands, down with it.
export function lineReader(onMessage) {
  const decoder = new StringDecoder('utf8');
  let parts = []; // the line so far, joined once it ends, so a long one isn't rescanned per piece
  return (chunk) => {
    let text = decoder.write(chunk);
    let nl;
    while ((nl = text.indexOf('\n')) >= 0) {
      parts.push(text.slice(0, nl));
      const line = parts.join('');
      parts = [];
      text = text.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      // A message is an object: a bare null or number would throw in the handler.
      if (msg && typeof msg === 'object') onMessage(msg);
    }
    if (text) parts.push(text);
  };
}

export const line = (msg) => JSON.stringify(msg) + '\n';

// A host's connection to the service, which comes back by itself: at once
// after one that worked, else after 250 ms, doubling to 5 s. Left doubled, a
// host took 5 s to come back after every restart once the service had
// restarted a few times. onClose(wasUp) after each try, sock while it's up.
export function serviceLink({ onConnect, onMessage, onError = () => {}, onClose = () => {} }) {
  const link = { sock: null };
  const open = (delay) =>
    setTimeout(() => {
      const s = net.createConnection(SOCKET);
      s.on('connect', () => {
        delay = 0;
        link.sock = s;
        onConnect(s);
      });
      s.on('data', lineReader(onMessage));
      s.on('error', onError);
      s.on('close', () => {
        const wasUp = link.sock === s;
        if (wasUp) link.sock = null;
        onClose(wasUp);
        open(Math.min(5000, delay * 2 || 250));
      });
    }, delay);
  open(0);
  return link;
}
