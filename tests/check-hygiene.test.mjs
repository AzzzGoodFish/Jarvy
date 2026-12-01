import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanDirectory, scanText } from "../scripts/check-hygiene.mjs";

const pubV4 = (...octets) => octets.join(".");
const pubV6 = (...parts) => parts.join(":");
const homeDir = (root, name) => `${root}${name}/project`;
const pemHeader = (kind = "") => `-----BEGIN ${kind}PRIVATE` + ` KEY-----`;

test("flags public IPv4 literals in code, URLs and XML strings", () => {
  const ip1 = pubV4(47, 99, 12, 34);
  const ip2 = pubV4(8, 8, 8, 8);
  const sample = [
    `<string name="hint">https://${ip1}:8080</string>`,
    `const dns = "${ip2}";`,
  ].join("\n");
  const hits = scanText("mobile/strings.xml", sample);
  assert.equal(hits.length, 2);
  assert.match(hits[0], /public IPv4/);
  assert.match(hits[0], /RFC 5737/);
  assert.match(hits[1], /public IPv4/);
});

test("allows private, loopback, CGNAT, RFC 5737 doc IPs, OIDs and versions", () => {
  const safe = [
    "http://127.0.0.1:8080",
    "0.0.0.0",
    "10.0.0.5",
    "100.64.0.1",
    "169.254.10.20",
    "172.16.4.2",
    "192.168.1.10",
    "192.0.2.1",
    "198.51.100.42",
    "203.0.113.88",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    'oid("2.5.4.10")',
    'extension("2.5.29.17", altNames)',
    "release v1.2.3.4",
    "svg 2.006.2.7 2.53.23.022",
    "not-an-ip 300.1.2.3",
  ].join("\n");
  assert.deepEqual(scanText("src/sample.ts", safe), []);
});

test("flags global unicast IPv6 while allowing RFC 3849, ULA, link-local and loopback", () => {
  const globalV6 = pubV6("2400", "3200", "", "1");
  const sample = [
    `const live = "${globalV6}";`,
    'const doc = "2001:db8:abcd:1234::1";',
    'const ula = "fd12:3456:789a::1";',
    'const link = "fe80::1";',
    'const lo = "::1";',
  ].join("\n");
  const hits = scanText("src/net.ts", sample);
  assert.equal(hits.length, 1);
  assert.match(hits[0], /public IPv6/);
  assert.match(hits[0], /2001:db8::\/32/);
});

test("flags personal home paths while allowing container and generic placeholders", () => {
  const linux = homeDir("/home/", "janedoe");
  const mac = homeDir("/Users/", "janedoe");
  const win = ["C:", "Users", "janedoe", "Desktop"].join("\\");
  const winEscaped = ["C:", "Users", "janedoe", "Desktop"].join("\\\\");
  const sample = [
    `const a = "${linux}";`,
    `const b = "${mac}";`,
    `const c = "${win}";`,
    `const d = "${winEscaped}";`,
    'const ok1 = "/home/bot/.npm-global";',
    'const ok2 = "/home/user/workspace";',
    'const ok3 = "~/.jarvy";',
  ].join("\n");
  const hits = scanText("docs/setup.md", sample);
  assert.equal(hits.length, 4);
  for (const hit of hits) assert.match(hit, /personal home path/);
});

test("flags committed PEM private key headers", () => {
  const sample = `${pemHeader("RSA ")}\nMIIE...`;
  const hits = scanText("fixtures/key.pem", sample);
  assert.equal(hits.length, 1);
  assert.match(hits[0], /PEM private key/);
});

test("respects explicit hygiene-allow annotation", () => {
  const ip = pubV4(1, 1, 1, 1);
  const line = `const dns = "${ip}"; // hygiene-allow: documented resolver`;
  assert.deepEqual(scanText("src/dns.ts", line), []);
});

test("scanDirectory skips ignored dirs and binary files while catching violations", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvy-hygiene-test-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    const leakedIp = pubV4(198, 51, 101, 5);
    writeFileSync(join(dir, "src", "leak.ts"), `export const host = "${leakedIp}";\n`);
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), `export const host = "${leakedIp}";\n`);
    writeFileSync(join(dir, "src", "bin.dat"), Buffer.from([0, 1, 2, ...Buffer.from(leakedIp)]));

    const hits = scanDirectory(dir);
    assert.equal(hits.length, 1);
    assert.match(hits[0], /^src\/leak\.ts:1: public IPv4/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
