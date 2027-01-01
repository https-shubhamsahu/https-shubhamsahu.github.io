import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Run against the published checkout after GitHub Pages completes, never on build.
const args = process.argv.slice(2);
const root = path.resolve(args.find(arg => !arg.startsWith('--')) || '.');
const origin = 'https://shubham-sahu.me';
const sitemap = await fs.readFile(path.join(root, 'sitemap.xml'), 'utf8');
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
if (!urls.length || urls.some(url => new URL(url).origin !== origin)) throw new Error('Invalid portfolio sitemap');
const files = await fs.readdir(root);
const keyFile = files.find(file => /^[a-f0-9]{32}\.txt$/.test(file));
if (!keyFile) throw new Error('Missing IndexNow verification file');
const key = (await fs.readFile(path.join(root, keyFile), 'utf8')).trim();
if (keyFile !== key + '.txt') throw new Error('IndexNow key does not match filename');
let selected = urls;
if (!args.includes('--all')) {
  const changed = new Set(execFileSync('git', ['diff', '--name-only', 'HEAD^', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim().split('\n'));
  const git = spec => execFileSync('git', ['show', spec], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'ignore'] });
  // What a searcher can see. Analytics snippets, asset hashes and link attributes alone are not worth a ping.
  const content = html => {
    const main = html.match(/<main[\s>][\s\S]*<\/main>/)?.[0];
    if (!main) return html;
    const head = [/<title>[\s\S]*?<\/title>/, /<meta name="description"[^>]*>/, /<link rel="canonical"[^>]*>/].map(pattern => html.match(pattern)?.[0]);
    const text = main.replace(/<script[\s\S]*?<\/script>|<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return JSON.stringify([...head, text]);
  };
  selected = urls.filter(url => {
    const file = path.posix.join(new URL(url).pathname.slice(1), 'index.html');
    if (!changed.has(file)) return false;
    let before;
    try { before = git(`HEAD^:${file}`); } catch { return true; } // new in HEAD
    return content(before) !== content(git(`HEAD:${file}`));
  });
}
if (!selected.length) { console.log('No changed indexable pages; nothing submitted.'); process.exit(0); }
const payload = { host: new URL(origin).host, key, keyLocation: `${origin}/${keyFile}`, urlList: selected };
if (args.includes('--dry-run')) { console.log(JSON.stringify({ dryRun: true, urlList: selected }, null, 2)); process.exit(0); }
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// Cloudflare rewrites live HTML (email obfuscation, hidden links, the analytics beacon), so a byte match
// never holds for pages. The content-hashed asset names it leaves untouched prove the same build is live.
const assets = html => [...new Set(html.match(/\/assets\/[\w.-]+\.(?:js|css)/g) || [])].sort().join(' ');
// Guard against notifying engines before this exact page content is actually live.
for (const url of [...selected, payload.keyLocation]) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000), cache: 'no-store' });
  if (response.status !== 200) throw new Error(`Live page returned ${response.status}: ${url}`);
  const isKey = url === payload.keyLocation;
  const localPath = isKey ? keyFile : path.posix.join(new URL(url).pathname.slice(1), 'index.html');
  const live = Buffer.from(await response.arrayBuffer());
  const local = await fs.readFile(path.join(root, localPath));
  const same = isKey ? hash(live) === hash(local) : assets(local.toString()) !== '' && assets(live.toString()) === assets(local.toString());
  if (!same) throw new Error(`Live content differs from deployment: ${url}`);
}
const response = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(payload), signal: AbortSignal.timeout(30000),
});
if (![200, 202].includes(response.status)) throw new Error(`IndexNow rejected submission: HTTP ${response.status}`);
console.log(`IndexNow received ${selected.length} URLs: HTTP ${response.status}. Receipt does not prove indexing or ranking.`);
