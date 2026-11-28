// SSRF 回归：真实服务、真实回环监听；不启用任何 guard 放行测试缝。
const assert = require('assert'), http = require('http'), dns = require('dns');
const { safeTarget, guardLookup, tryUrl } = require('../update-sources');
const { boot } = require('./harness/api-client');

async function main() {
  const denied = ['::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', 'fe80::1%lo0', '::ffff:127.0.0.1%eth0', '::ffff:a00:1', '::ffff:6440:1', '::ffff:a9fe:1', '::ffff:c0a8:1', '::ffff:ac10:1', '::ffff:0:1', '::1', '::', 'fc00::1', 'fdff::1', 'fe80::1', 'febf::1'];
  // 含 mapped 公网地址和非 mapped 嵌入形式；后者沿用现有策略，放行不表示网络一定可达。
  const allowed = ['::ffff:808:808', '::ffff:6440:0'.replace('6440', '643f'), '::ffff:ac20:1', '::ffff:0:7f00:1', '::7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:4860:4860::8888', 'fec0::1'];
  for (const ip of denied) assert.strictEqual(safeTarget('http://[' + ip + ']/'), null, ip);
  for (const ip of allowed) assert.ok(safeTarget('http://[' + ip + ']/'), ip);
  for (const ip of ['100.64.0.1', '127.0.0.1', '10.0.0.1']) assert.strictEqual(safeTarget('http://' + ip), null, ip);
  // 畸形 DNS 地址不得让 lookup 回调抛出进程级异常，必须 fail closed。
  const malformed = await new Promise(resolve => {
    const originalLookup = dns.lookup;
    dns.lookup = (host, opts, cb) => cb(null, 'fe80::1%lo0', 6);
    guardLookup('fixture.invalid', {}, e => resolve(e && /非法|内网/.test(e.message)));
    dns.lookup = originalLookup;
  });
  assert.strictEqual(malformed, true, 'malformed DNS result must be rejected');
  // 模拟 DNS 的地址结果（不放行 guard），逐一核对连接级和字面量策略。
  const original = dns.lookup;
  try {
    for (const ip of denied.concat(allowed)) {
      dns.lookup = (host, opts, cb) => cb(null, ip, 6);
      const rejected = await new Promise(resolve => guardLookup('fixture.invalid', {}, e => resolve(!!e)));
      assert.strictEqual(rejected, denied.includes(ip), 'lookup ' + ip);
    }
    // 模拟 all 结果结构损坏，确实触发地址判定的 catch，而非 zone ID 提前拒绝。
    dns.lookup = (host, opts, cb) => cb(null, [null]);
    let calls = 0;
    guardLookup('fixture.invalid', { all: true }, e => { calls++; assert.match(e.message, /目标解析地址非法/); });
    assert.strictEqual(calls, 1, '异常地址应恰好回调一次');
    // 调用方异常应原样传播，不能被误认为 DNS 地址异常再调用一次。
    for (const ip of ['8.8.8.8', '127.0.0.1']) {
      dns.lookup = (host, opts, cb) => cb(null, ip, 4);
      calls = 0;
      const thrown = new Error('consumer error');
      assert.throws(() => guardLookup('fixture.invalid', {}, () => { calls++; throw thrown; }), e => e === thrown);
      assert.strictEqual(calls, 1, '调用方异常不得导致重复回调');
    }
  } finally { dns.lookup = original; }
  let hits = 0;
  const fixture = http.createServer((req, res) => { hits++; res.end('secret'); });
  await new Promise((resolve, reject) => fixture.listen(0, '127.0.0.1', resolve).on('error', reject));
  let app;
  try {
    app = await boot({ env: { VR_TEST_GUARD: '' } });
    const target = 'http://[::ffff:7f00:1]:' + fixture.address().port + '/';
    const response = await app.req('GET', '/proxy?url=' + encodeURIComponent(target));
    assert.strictEqual(response.status, 403);
    assert.strictEqual(hits, 0, '不得触及回环 fixture');
    assert.strictEqual(safeTarget(tryUrl(target, 'http://example.com/')), null, '重定向目标拒绝');
  } finally {
    if (app) await app.close();
    await new Promise(resolve => fixture.close(resolve));
  }
  console.log('ssrf-mapped: ok');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
