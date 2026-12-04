import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetEntry, readRelease, releasePublication, releaseUrl, run, writeRelease, publishRelease } from '../tools/public-release.mjs';
test('release version selects a stable or preview GitHub channel', () => {
  assert.deepEqual(releasePublication('0.1.0'), { preview: false, prerelease: false, latest: true, channel: 'stable' });
  assert.deepEqual(releasePublication('0.1.0-preview.7.2'), { preview: true, prerelease: true, latest: false, channel: 'preview' });
  assert.throws(() => releasePublication('preview'), /Invalid SDK release version/);
});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'weapp-public-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.gitignore'), 'artifacts/\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.1.0-preview.7.0' }));
  run('git', ['init', '-q'], root); run('git', ['add', '.'], root);
  run('git', ['-c', 'user.name=Publication Test', '-c', 'user.email=publication@example.invalid', 'commit', '-qm', 'Fixture'], root);
  const out = join(root, 'artifacts'); mkdirSync(out);
  writeFileSync(join(out, 'sdk.tar.gz'), 'inert archive fixture');
  return { root, out, manifest: join(out, 'release.json') };
}
test('the frozen release verifies offline and rejects changed archive bytes before publication', async t => {
  const f = fixture(t);
  const value = writeRelease(f.root, f.out, 'weapp-container/sdk-desktop', [assetEntry(f.out, 'sdk.tar.gz')]);
  assert.equal((await publishRelease(f.root, f.manifest)).published, false);
  assert.equal(releaseUrl(value, value.assets[0]), `https://github.com/weapp-container/sdk-desktop/releases/download/v0.1.0-preview.7.0/sdk.tar.gz`);
  assert.throws(() => readRelease(f.manifest, 'weapp-container/sdk-ios', value.sdkVersion), /identity/);
  assert.throws(() => readRelease(f.manifest, value.repository, '0.1.0-preview.6.0'), /identity/);
  writeFileSync(join(f.out, 'sdk.tar.gz'), 'changed bytes');
  await assert.rejects(() => publishRelease(f.root, f.manifest), /changed/);
});
test('publication refuses a dirty checkout and uncontained archive input', t => {
  const f = fixture(t);
  assert.throws(() => assetEntry(f.out, '../package.json'), /path/);
  symlinkSync(join(f.root, 'package.json'), join(f.out, 'linked.zip'));
  assert.throws(() => assetEntry(f.out, 'linked.zip'), /symlink/);
  writeFileSync(join(f.root, 'unreviewed.txt'), 'new source');
  assert.throws(() => writeRelease(f.root, f.out, 'weapp-container/sdk-desktop', [assetEntry(f.out, 'sdk.tar.gz')]), /clean/);
});
test('release metadata rejects duplicate assets and invalid hashes', t => {
  const f = fixture(t), entry = assetEntry(f.out, 'sdk.tar.gz');
  assert.throws(() => writeRelease(f.root, f.out, 'weapp-container/sdk-desktop', [entry, entry]), /duplicate/);
  assert.throws(() => writeRelease(f.root, f.out, 'weapp-container/sdk-desktop', [{ ...entry, sha256: '0' }]), /unverified/);
});
test('publication verifies and publishes a retained draft by ID', async t => {
  const f = fixture(t);
  const release = writeRelease(f.root, f.out, 'weapp-container/sdk-android', [assetEntry(f.out, 'sdk.tar.gz')]);
  writeFileSync(join(f.out, 'SHA256SUMS'), 'fixture checksums\n');
  const files = [...release.assets, assetEntry(f.out, 'release.json'), assetEntry(f.out, 'SHA256SUMS')];
  const calls = [];
  const draft = {
    id: 123,
    draft: true,
    prerelease: true,
    tag_name: release.tag,
    target_commitish: release.sourceCommit,
    assets: files.map(file => ({ name: file.fileName, size: file.size, state: 'uploaded', digest: `sha256:${file.sha256}` })),
  };
  const invoke = (command, args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === '--paginate') return JSON.stringify([[]]);
    if (args[0] === 'api' && args[1].includes('/git/ref/tags/')) throw Error('gh failed: Not Found (HTTP 404)');
    if (args[0] === 'api' && args[1] === 'repos/weapp-container/sdk-android/releases' && args.includes('POST')) return JSON.stringify({ id: 123 });
    if (args[0] === 'release' && args[1] === 'upload') return '';
    if (args[0] === 'api' && args[1].endsWith('/releases/123') && args.includes('PATCH')) return JSON.stringify({ ...draft, draft: false });
    if (args[0] === 'api' && args[1].endsWith('/releases/123')) return JSON.stringify(draft);
    throw Error(`Unexpected invocation: ${command} ${args.join(' ')}`);
  };
  const result = await publishRelease(f.root, f.manifest, true, invoke);
  assert.equal(result.status, 'published');
  assert.ok(calls.some(args => args[0] === 'api' && args[1].endsWith('/releases/123') && args.includes('PATCH')));
  assert.ok(!calls.some(args => args[0] === 'api' && args[1].includes('/releases/tags/')));
});
