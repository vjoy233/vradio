// SSRF 回归：真实服务、真实回环监听；不启用任何 guard 放行测试缝。
const assert = require('assert'), http = require('http'), dns = require('dns');
const { safeTarget, guardLookup, tryUrl } = require('../update-sources');
const { boot } = require('./harness/api-client');

async function main() {
  const denied = ['::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '::ffff:a00:1', '::ffff:6440:1', '::ffff:a9fe:1', '::ffff:c0a8:1', '::ffff:ac10:1', '::ffff:0:1', '::1', '::', 'fc00::1', 'fdff::1', 'fe80::1', 'febf::1'];
  const allowed = ['::ffff:808:808', '::ffff:6440:0'.replace('6440', '643f'), '::ffff:ac20:1', '2001:4860:4860::8888', 'fec0::1'];
  // 非 ::ffff:0:0/96 的过渡地址：仅记录现行策略，不证明可达或安全。
  const policyUnchanged = ['::ffff:0:7f00:1', '::7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::'];
  allowed.push(...policyUnchanged);
  for (const ip of denied) assert.strictEqual(safeTarget('http://[' + ip + ']/'), null, ip);
  for (const ip of allowed) assert.ok(safeTarget('http://[' + ip + ']/'), ip);
  for (const ip of ['100.64.0.1', '127.0.0.1', '10.0.0.1']) assert.strictEqual(safeTarget('http://' + ip), null, ip);
  // 模拟 DNS 的地址结果（不放行 guard），逐一核对连接级和字面量策略。
  const original = dns.lookup;
  try {
    for (const ip of ['fe80::1%lo0', '::ffff:127.0.0.1%eth0', '2001:4860::1%42']) {
      dns.lookup = (host, opts, cb) => cb(null, ip, 6);
      assert.ok(await new Promise(resolve => guardLookup('fixture.invalid', {}, e => resolve(!!e))), 'zone ID 拒绝 ' + ip);
      dns.lookup = (host, opts, cb) => cb(null, [{ address: ip, family: 6 }]);
      assert.ok(await new Promise(resolve => guardLookup('fixture.invalid', { all: true }, e => resolve(!!e))), 'all zone ID 拒绝 ' + ip);
    }
    for (const ip of denied.concat(allowed)) {
      dns.lookup = (host, opts, cb) => cb(null, ip, 6);
      const rejected = await new Promise(resolve => guardLookup('fixture.invalid', {}, e => resolve(!!e)));
      assert.strictEqual(rejected, denied.includes(ip), 'lookup ' + ip);
    }
    // 保留 #99 的异常 DNS 结构与调用方异常边界；不得重复调用 callback。
    dns.lookup = (host, opts, cb) => cb(null, [null]);
    let calls = 0;
    guardLookup('fixture.invalid', { all: true }, e => { calls++; assert.match(e.message, /目标解析地址非法/); });
    assert.strictEqual(calls, 1, '异常地址应恰好回调一次');
    for (const result of [
      [undefined, 4], ['', 4], [8, 4], ['127.0.0.1', 6],
    ]) {
      dns.lookup = (host, opts, cb) => cb(null, result[0], result[1]);
      calls = 0;
      guardLookup('fixture.invalid', {}, e => { calls++; assert.match(e.message, /目标解析地址非法/); });
      assert.strictEqual(calls, 1, '异常单值地址应恰好回调一次');
    }
    for (const result of [
      undefined, [], [{ address: undefined, family: 4 }], [{ address: '', family: 4 }],
      [{ address: 2130706433, family: 4 }], [{ address: '127.0.0.1', family: 6 }],
    ]) {
      dns.lookup = (host, opts, cb) => cb(null, result);
      calls = 0;
      guardLookup('fixture.invalid', { all: true }, e => { calls++; assert.match(e.message, /目标解析地址非法/); });
      assert.strictEqual(calls, 1, '异常 all 地址应恰好回调一次');
    }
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
