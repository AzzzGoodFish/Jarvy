// Repository hygiene guardrails (AGENTS.md): prevent accidental commits of real public IPs,
// personal local home paths, or PEM private keys across source, clients, scripts, docs and tests.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { basename, extname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.test-dist',
  'build',
  'release',
  '.gradle',
  '.idea',
  '.kotlin',
  '.cxx',
  'out',
  'coverage',
]);

const SKIP_FILES = new Set([
  'package-lock.json',
  'go.sum',
  'local.properties',
]);

const SKIP_REL_PREFIXES = [
  'mobile/android/app/src/main/assets/web/',
];

const SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg',
  '.woff', '.woff2', '.ttf', '.otf',
  '.jar', '.keystore', '.jks', '.apk', '.aab', '.exe', '.appimage',
  '.pdf', '.zip', '.tar', '.gz', '.wasm', '.node', '.so', '.dylib', '.dll',
  '.sqlite', '.db',
]);

const SAFE_HOME_USERS = new Set([
  'bot', 'user', 'username', 'alice', 'bob', 'ubuntu', 'runner',
  'example', 'you', 'yourname', 'me', 'dev', 'admin', 'root', 'jarvy', 'test',
]);

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const IPV4_RE = /(?<![\d.])(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})(?![\d.])/g;
const IPV6_GLOBAL_RE = /(?<![0-9a-fA-F:])([23][0-9a-fA-F]{3}:(?:[0-9a-fA-F]{0,4}:){1,6}[0-9a-fA-F]{0,4})(?![0-9a-fA-F:])/g;
const HOME_PATH_RE = /(?:\/home\/([a-zA-Z0-9._-]+)\/|\/Users\/([a-zA-Z0-9._-]+)\/|[A-Za-z]:\\{1,2}Users\\{1,2}([a-zA-Z0-9._-]+)\\{1,2})/g;
const PEM_KEY_RE = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/;

/** Returns true for non-routable, private, loopback, CGNAT, link-local, or RFC 5737 documentation IPv4s. */
export function isSafeIpv4(a, b, c, _d) {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 RFC 6598 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 RFC 5737 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 RFC 2544 benchmarking / TUN
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 RFC 5737 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 RFC 5737 TEST-NET-3
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

/** Returns true when a 4-part dotted number is an ASN.1 OID or explicit version literal, not an IPv4. */
function isNonIpDottedLiteral(line, matchIndex) {
  const before = line.slice(Math.max(0, matchIndex - 16), matchIndex);
  if (/(?:oid|extension)\(\s*["']$/.test(before)) return true;
  if (/\bv$/i.test(before)) return true;
  return false;
}

/** Scan a single text file's contents and return human-readable violation lines. */
export function scanText(relPath, content) {
  if (content.includes('\0')) return [];
  const failures = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('hygiene-allow:')) continue;
    const lineNo = i + 1;

    for (const match of line.matchAll(IPV4_RE)) {
      const a = Number(match[1]), b = Number(match[2]), c = Number(match[3]), d = Number(match[4]);
      if (a > 255 || b > 255 || c > 255 || d > 255) continue;
      if (isSafeIpv4(a, b, c, d)) continue;
      if (isNonIpDottedLiteral(line, match.index ?? 0)) continue;
      failures.push(
        `${relPath}:${lineNo}: public IPv4 "${match[0]}" — use https://jarvy.example.com or an RFC 5737 documentation IP (192.0.2.x, 198.51.100.x, 203.0.113.x)`,
      );
    }

    for (const match of line.matchAll(IPV6_GLOBAL_RE)) {
      const candidate = match[1];
      if (!isIPv6(candidate)) continue;
      if (/^2001:0?db8:/i.test(candidate)) continue; // RFC 3849 documentation prefix
      failures.push(
        `${relPath}:${lineNo}: public IPv6 "${candidate}" — use an RFC 3849 documentation IPv6 (2001:db8::/32)`,
      );
    }

    for (const match of line.matchAll(HOME_PATH_RE)) {
      const user = (match[1] ?? match[2] ?? match[3] ?? '').toLowerCase();
      if (SAFE_HOME_USERS.has(user)) continue;
      failures.push(
        `${relPath}:${lineNo}: personal home path "${match[0]}" — use ~/, $HOME, or a placeholder like /home/user/`,
      );
    }

    if (PEM_KEY_RE.test(line)) {
      failures.push(
        `${relPath}:${lineNo}: PEM private key header — never commit private keys; generate ephemeral keys at runtime in tests`,
      );
    }
  }
  return failures;
}

function shouldSkipRel(rel) {
  const name = basename(rel);
  if (SKIP_FILES.has(name)) return true;
  if (SKIP_EXTS.has(extname(name).toLowerCase())) return true;
  if (SKIP_REL_PREFIXES.some(prefix => rel.startsWith(prefix))) return true;
  return false;
}

function listFilesViaGit(root) {
  if (!existsSync(resolve(root, '.git'))) return null;
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return out.split('\0').filter(Boolean).map(rel => rel.replace(/\\/g, '/'));
  } catch {
    return null;
  }
}

function walkFiles(dir, root) {
  const out = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, item.name);
    if (item.isDirectory()) {
      if (SKIP_DIRS.has(item.name)) continue;
      out.push(...walkFiles(full, root));
    } else if (item.isFile()) {
      out.push(relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

/** Recursively scan a directory tree (respecting .gitignore when inside a git repo) and return violations. */
export function scanDirectory(rootDir) {
  const root = resolve(rootDir);
  const relFiles = listFilesViaGit(root) ?? walkFiles(root, root);
  const failures = [];
  for (const rel of relFiles) {
    if (shouldSkipRel(rel)) continue;
    const full = resolve(root, rel);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
    const content = readFileSync(full, 'utf8');
    failures.push(...scanText(rel, content));
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const target = process.argv[2] ?? '.';
  const failures = scanDirectory(target);
  if (failures.length) {
    console.error(`Hygiene violations:\n${failures.map(line => `  ${line}`).join('\n')}`);
    process.exit(1);
  }
  console.log('Hygiene: OK');
}
