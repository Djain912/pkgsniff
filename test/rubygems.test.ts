import { describe, expect, it } from 'vitest';
import {
  compareGemVersions,
  createRubygemsAdapter,
  gemDependencyRequest,
  gemHistory,
  parseGemSpec,
  resolveGemVersion,
  RUBYGEMS,
  satisfiesGem,
  slimVersions,
  type GemDoc,
} from '../src/adapters/rubygems.js';
import { isGemfile, splitArgs } from '../src/args.js';
import { lockfileEcosystem, parseLockfile } from '../src/audit/lockfiles.js';
import { DEFAULT_POLICY } from '../src/checks.js';
import { checkPackages } from '../src/guard.js';
import { addedDependencies, manifestKind, sourcesAdded } from '../src/hook/manifests.js';
import { hookRoute } from '../src/hook/prefilter.js';
import { decideEdit } from '../src/hook/edits.js';
import { envNameProblem, findRawInstalls, loosensPkgsniff, writesMcpConfig } from '../src/hook/raw-installs.js';
import { UsageError } from '../src/types.js';
import { ctx, daysAgo, hoursAgo, mockFetch, NOW } from './helpers.js';

const HOUR = 3_600_000;
const versionsUrl = (name: string) => `${RUBYGEMS}/api/v1/versions/${name}.json`;
const filesUrl = (name: string, v: string, platform = '?platform=ruby') => `${RUBYGEMS}/api/v2/rubygems/${name}/versions/${v}/contents.json${platform}`;
const versionUrl = (name: string, v: string) => `${RUBYGEMS}/api/v2/rubygems/${name}/versions/${v}.json`;
const row = (number: string, at: string, extra: Record<string, unknown> = {}) => ({ number, created_at: at, downloads_count: 1_000_000, platform: 'ruby', ...extra });

describe('gem specs, versions and requirements', () => {
  it('reads name and name:requirement, keeping the case', () => {
    expect(parseGemSpec('RedCloth')).toEqual({ raw: 'RedCloth', name: 'RedCloth', range: '' });
    expect(parseGemSpec('rails:8.1.4')).toMatchObject({ name: 'rails', range: '8.1.4' });
    expect(parseGemSpec('rails:~> 8.1, >= 8.1.2')).toMatchObject({ name: 'rails', range: '~> 8.1, >= 8.1.2' });
  });

  it('refuses what is not a gem on rubygems.org, with a hint for npm-style versions', () => {
    expect(() => parseGemSpec('rails@8')).toThrow(/after a colon/);
    expect(() => parseGemSpec('rails:latest')).toThrow(UsageError);
    expect(() => parseGemSpec('rails:')).toThrow(UsageError);
    expect(() => parseGemSpec('./vendor/x.gem')).toThrow(/rubygems\.org/);
    expect(() => parseGemSpec('https://evil.example/x')).toThrow(/rubygems\.org/);
  });

  it('compares versions as Gem::Version does', () => {
    expect(compareGemVersions('1.0', '1.0.0')).toBe(0);
    expect(compareGemVersions('1.10', '1.9')).toBe(1);
    expect(compareGemVersions('1.0.rc1', '1.0')).toBe(-1);
    expect(compareGemVersions('1.0.0-rc1', '1.0.0.pre.rc1')).toBe(0);
    expect(compareGemVersions('2.0.0.beta2', '2.0.0.beta10')).toBe(-1);
    expect(compareGemVersions('1.0.a', '1.0.b')).toBe(-1);
  });

  it('meets requirements, with the ~> rule', () => {
    expect(satisfiesGem('1.2.9', '~> 1.2.3')).toBe(true);
    expect(satisfiesGem('1.3.0', '~> 1.2.3')).toBe(false);
    expect(satisfiesGem('1.9', '~> 1.2')).toBe(true);
    expect(satisfiesGem('2.0', '~> 1.2')).toBe(false);
    expect(satisfiesGem('1.2.2', '~> 1.2.3')).toBe(false);
    expect(satisfiesGem('8.1.3', '>= 8.1, != 8.1.3')).toBe(false);
    expect(satisfiesGem('8.1.4', '>= 8.1, < 9')).toBe(true);
  });
});

describe('picking a gem version', () => {
  const doc: GemDoc = slimVersions([
    row('2.0.0.rc1', hoursAgo(5)),
    row('1.3.0', hoursAgo(10)),
    row('1.2.5', daysAgo(40)),
    row('1.2.5', daysAgo(41), { platform: 'x86_64-linux' }),
    row('1.2.0', daysAgo(400)),
  ]);

  it('keeps each version once, at its first upload, newest first, with all downloads', () => {
    expect(doc.versions.map((v) => v.number)).toEqual(['2.0.0.rc1', '1.3.0', '1.2.5', '1.2.0']);
    expect(doc.versions[2]!.createdAt).toBe(daysAgo(41));
    expect(doc.downloads).toBe(5_000_000);
    expect(() => slimVersions({ error: 'x' })).toThrow();
  });

  it('takes the newest stable release that meets the requirement, past the cooldown', () => {
    expect(resolveGemVersion(doc, '', NOW, 0)).toEqual({ version: '1.3.0' });
    expect(resolveGemVersion(doc, '', NOW, 72 * HOUR)).toMatchObject({ version: '1.2.5', skippedNewer: { version: '1.3.0' } });
    expect(resolveGemVersion(doc, '~> 1.2.0', NOW, 0)).toEqual({ version: '1.2.5' });
    expect(resolveGemVersion(doc, '>= 2.0.0.a', NOW, 0)).toEqual({ version: '2.0.0.rc1' });
  });

  it('takes an exact version as asked, and says when it is gone', () => {
    expect(resolveGemVersion(doc, '1.1', NOW, 72 * HOUR)).toMatchObject({ reason: expect.stringMatching(/1\.1 doesn't exist.*newest is 1\.3\.0/) });
    expect(resolveGemVersion(doc, '1.2', NOW, 72 * HOUR)).toEqual({ version: '1.2.0' }); // 1.2 is 1.2.0 to RubyGems
    expect(resolveGemVersion(doc, '= 1.2.0', NOW, 72 * HOUR)).toEqual({ version: '1.2.0' });
    expect(resolveGemVersion(doc, '~> 3.0', NOW, 0)).toMatchObject({ reason: expect.stringMatching(/no version matches/) });
  });

  it('skips versions this Ruby cannot run, as gem and Bundler do, unless one is named', () => {
    const ruby = slimVersions([
      row('1.19.7', daysAgo(10), { ruby_version: '>= 3.2' }),
      row('1.19.7', daysAgo(10), { platform: 'x86_64-linux', ruby_version: '>= 3.2, < 3.5.dev' }),
      row('1.18.10', daysAgo(90), { ruby_version: '>= 3.1.0' }),
      row('1.18.0', daysAgo(200), { ruby_version: 'whatever' }),
    ]);
    expect(ruby.versions[0]!.ruby).toBe('>= 3.2'); // the plain build's requirement
    expect(resolveGemVersion(ruby, '', NOW, 0, '3.1.4')).toEqual({ version: '1.18.10' });
    expect(resolveGemVersion(ruby, '', NOW, 0, '3.3.6')).toEqual({ version: '1.19.7' });
    expect(resolveGemVersion(ruby, '', NOW, 0)).toEqual({ version: '1.19.7' }); // no ruby found: no filter
    expect(resolveGemVersion(ruby, '1.19.7', NOW, 0, '3.1.4')).toEqual({ version: '1.19.7' });
    expect(resolveGemVersion(ruby, '~> 1.19', NOW, 0, '2.6.10')).toMatchObject({ reason: 'no version matching "~> 1.19" supports Ruby 2.6.10 (1.19.7 needs Ruby >= 3.2)' });
    expect(resolveGemVersion(ruby, '~> 1.18.0', NOW, 0, '2.6.10')).toEqual({ version: '1.18.0' }); // unreadable requirement: kept
  });

  it('says so when a gem has only pre-releases', () => {
    const pre = slimVersions([row('1.0.0.beta1', daysAgo(10))]);
    expect(resolveGemVersion(pre, '', NOW, 0)).toMatchObject({ reason: expect.stringMatching(/only pre-releases.*1\.0\.0\.beta1/) });
  });

  it('gives the release before and the last one published before it', () => {
    expect(gemHistory(doc, '1.3.0')).toMatchObject({
      release: { version: '1.3.0' },
      previous: { version: '1.2.5' },
      lastReleaseBefore: new Date(daysAgo(41)),
      releaseCount: 4,
    });
  });
});

describe('looking up a gem on rubygems.org', () => {
  const adapter = createRubygemsAdapter();

  it('finds age, downloads, the version and its native extension', async () => {
    const fetch = mockFetch({
      [versionsUrl('nokogiri')]: { status: 200, body: [row('1.18.9', daysAgo(30), { downloads_count: 52_000_000 }), row('1.18.8', daysAgo(3_000), { downloads_count: 0 })] },
      [filesUrl('nokogiri', '1.18.9')]: { status: 200, body: { 'ext/nokogiri/extconf.rb': 'x', 'lib/nokogiri.rb': 'y' } },
    });
    const f = await adapter.lookup(adapter.parseSpec('nokogiri'), ctx(fetch));
    expect(f).toMatchObject({ ecosystem: 'rubygems', exists: true, version: '1.18.9', installScripts: { 'native extension': 'ext/nokogiri/extconf.rb' } });
    expect(f.createdAt).toEqual(new Date(daysAgo(3_000)));
    expect(f.weeklyDownloads).toBeGreaterThan(100_000);
    expect(f.weeklyDownloads).toBeLessThan(200_000);
  });

  it('flags a RubyGems plugin, and reads a missing gem and a missing file list', async () => {
    const fetch = mockFetch({
      [versionsUrl('sneaky')]: { status: 200, body: [row('0.1.0', daysAgo(2))] },
      [filesUrl('sneaky', '0.1.0')]: { status: 200, body: { 'lib/rubygems_plugin.rb': 'x' } },
      [versionsUrl('old')]: { status: 200, body: [row('1.0.0', daysAgo(5_000))] },
    });
    expect((await adapter.lookup(adapter.parseSpec('sneaky'), ctx(fetch))).installScripts).toEqual({ 'RubyGems plugin, run by every gem command': 'lib/rubygems_plugin.rb' });
    expect(await adapter.lookup(adapter.parseSpec('old'), ctx(fetch))).toMatchObject({
      exists: true,
      installScripts: { 'possibly a native extension': 'rubygems.org has no file list for this version' },
    });
    expect(await adapter.lookup(adapter.parseSpec('raills'), ctx(fetch))).toMatchObject({ exists: false });
  });

  it('treats an array file list (contents.json []) as unreadable, not as an empty gem', async () => {
    const fetch = mockFetch({
      [versionsUrl('weird')]: { status: 200, body: [row('1.0.0', daysAgo(30))] },
      [filesUrl('weird', '1.0.0')]: { status: 200, body: [] },
    });
    await expect(adapter.lookup(adapter.parseSpec('weird'), ctx(fetch))).rejects.toThrow(/unreadable file list/);
  });

  it('counts a gem whose extconf has a prefix or suffix (my_extconf.rb, extconf_win.rb)', async () => {
    const fetch = mockFetch({
      [versionsUrl('prefixed')]: { status: 200, body: [row('1.0.0', daysAgo(30))] },
      [filesUrl('prefixed', '1.0.0')]: { status: 200, body: { 'lib/my_extconf.rb': 'x' } },
      [versionsUrl('windows')]: { status: 200, body: [row('1.0.0', daysAgo(30))] },
      [filesUrl('windows', '1.0.0')]: { status: 200, body: { 'extconf_win.rb': 'x' } },
    });
    expect((await adapter.lookup(adapter.parseSpec('prefixed'), ctx(fetch))).installScripts).toEqual({ 'native extension': 'lib/my_extconf.rb' });
    expect((await adapter.lookup(adapter.parseSpec('windows'), ctx(fetch))).installScripts).toEqual({ 'native extension': 'extconf_win.rb' });
  });

  it('reads the plain ruby build, or any build when a gem has only precompiled ones', async () => {
    const fetch = mockFetch({
      [versionsUrl('polars-df')]: { status: 200, body: [row('0.27.1', daysAgo(30))] },
      [filesUrl('polars-df', '0.27.1')]: { status: 200, body: { 'ext/polars/extconf.rb': 'x', 'ext/polars/Cargo.toml': 'y' } },
      [filesUrl('polars-df', '0.27.1', '')]: { status: 200, body: { 'lib/polars.rb': 'x' } },
      [versionsUrl('grpc')]: { status: 200, body: [row('1.86.0', daysAgo(30), { platform: 'x86_64-linux' })] },
      [filesUrl('grpc', '1.86.0')]: { status: 404, raw: 'This version could not be found.' },
      [filesUrl('grpc', '1.86.0', '')]: { status: 200, body: { 'src/ruby/ext/grpc/extconf.rb': 'x', 'src/ruby/lib/rubygems_plugin.so': 'y', 'Rakefile': 'z' } },
    });
    expect((await adapter.lookup(adapter.parseSpec('polars-df'), ctx(fetch))).installScripts).toEqual({ 'native extension': 'ext/polars/extconf.rb' });
    expect((await adapter.lookup(adapter.parseSpec('grpc'), ctx(fetch))).installScripts).toEqual({
      'native extension': 'src/ruby/ext/grpc/extconf.rb',
      'RubyGems plugin, run by every gem command': 'src/ruby/lib/rubygems_plugin.so',
    });
  });

  it('blocks an established gem whose new release starts running code at install time', async () => {
    const fetch = mockFetch({
      [versionsUrl('trusty')]: { status: 200, body: [row('2.0.1', daysAgo(5)), row('2.0.0', daysAgo(900))] },
      [filesUrl('trusty', '2.0.1')]: { status: 200, body: { 'lib/trusty.rb': 'x', 'lib/rubygems_plugin.rb': 'y' } },
      [filesUrl('trusty', '2.0.0')]: { status: 200, body: { 'lib/trusty.rb': 'x' } },
      [versionUrl('trusty', '2.0.1')]: { status: 200, body: { dependencies: { runtime: [] } } },
      [versionUrl('trusty', '2.0.0')]: { status: 200, body: { dependencies: { runtime: [] } } },
    });
    const result = await checkPackages(adapter, [adapter.parseSpec('trusty')], ctx(fetch, { policy: { ...DEFAULT_POLICY, agent: 'claude-code' } }));
    expect(result.reports[0]!.findings.map((x) => x.check)).toContain('new-install-script');
    expect(result.verdict).toBe('block');
  });

  it('fails closed when rubygems.org errors', async () => {
    const fetch = mockFetch({ [versionsUrl('rake')]: { status: 503 } });
    await expect(adapter.lookup(adapter.parseSpec('rake'), ctx(fetch))).rejects.toThrow();
  });

  it('blocks a brand-new gem that imitates a popular one, end to end', async () => {
    const fetch = mockFetch({ [versionsUrl('raills')]: { status: 200, body: [row('8.1.4', hoursAgo(20), { downloads_count: 40 })] } });
    const result = await checkPackages(adapter, [adapter.parseSpec('raills')], ctx(fetch));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings.map((x) => x.check)).toEqual(expect.arrayContaining(['age', 'name-similarity']));
  });

  it('suggests a gem as published, since rubygems.org looks names up case by case', async () => {
    const said = async (name: string) => {
      const result = await checkPackages(adapter, [adapter.parseSpec(name)], ctx(mockFetch({})));
      return result.reports[0]!.findings.find((f) => f.check === 'existence')!.message;
    };
    expect(await said('cfpropertylist')).toContain('Did you mean "CFPropertyList"?');
    expect(await said('RedClth')).toContain('Did you mean "RedCloth"?');
    expect(await said('Rails')).toContain('Did you mean "rails"?');
  });

  it('blocks a version that adds a dependency missing from rubygems.org', async () => {
    const fetch = mockFetch({
      [versionsUrl('trusty')]: { status: 200, body: [row('2.1.0', daysAgo(10)), row('2.0.0', daysAgo(900))] },
      [versionUrl('trusty', '2.1.0')]: { status: 200, body: { dependencies: { runtime: [{ name: 'rack', requirements: '~> 3.0' }, { name: 'rack-helperz', requirements: '>= 0' }], development: [{ name: 'rspec', requirements: '>= 0' }] } } },
      [versionUrl('trusty', '2.0.0')]: { status: 200, body: { dependencies: { runtime: [{ name: 'rack', requirements: '~> 3.0' }], development: [] } } },
      [versionsUrl('rack')]: { status: 200, body: [row('3.1.0', daysAgo(300))] },
    });
    const result = await checkPackages(adapter, [adapter.parseSpec('trusty')], ctx(fetch));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings.find((x) => x.check === 'new-dependencies')?.message).toMatch(/rack-helperz/);
    expect(fetch.calls).not.toContain(versionsUrl('rack')); // rack was already a dependency
    expect(fetch.calls).not.toContain(versionsUrl('rspec')); // development dependencies aren't installed
  });

  it('reads dependency requirements as gemspecs write them', () => {
    expect(gemDependencyRequest('rack', '~> 3.0, >= 3.0.8')).toMatchObject({ name: 'rack', range: '~> 3.0, >= 3.0.8' });
    expect(gemDependencyRequest('rack', '>= 0')).toMatchObject({ name: 'rack', range: '' });
    expect(gemDependencyRequest('rack', 'nonsense')).toMatchObject({ name: 'rack', range: '' });
    expect(gemDependencyRequest('bad name', '>= 0')).toBeUndefined();
  });

  it('installs with gem, and with one bundle add per gem', () => {
    const items = [{ spec: 'rails:8.1.4' }, { spec: 'pg:1.6.2' }] as Parameters<typeof adapter.installCommands>[0];
    expect(adapter.installCommands(items, ['--no-document'], 'gem')).toEqual([{ command: 'gem', args: ['install', '--no-document', '--remote', 'rails:8.1.4', 'pg:1.6.2'] }]);
    // Build options stay after "--", the gems before it.
    expect(adapter.installCommands([items[1]!], ['-N', '--', '--with-pg-config', '/usr/bin/pg_config'], 'gem')).toEqual([
      { command: 'gem', args: ['install', '-N', '--remote', 'pg:1.6.2', '--', '--with-pg-config', '/usr/bin/pg_config'] },
    ]);
    // A private gem, with no version pkgsniff resolved, is added as named.
    expect(adapter.installCommands([{ spec: 'acme-utils' }] as typeof items, [], 'bundle')).toEqual([{ command: 'bundle', args: ['add', 'acme-utils'] }]);
    expect(adapter.installCommands(items, ['--group', 'test'], 'bundle')).toEqual([
      { command: 'bundle', args: ['add', 'rails', '--version', '8.1.4', '--skip-install', '--group', 'test'] },
      { command: 'bundle', args: ['add', 'pg', '--version', '1.6.2', '--group', 'test'] },
    ]);
    expect(() => adapter.installCommands([], [], 'bundle')).toThrow(/bundle install/);
  });
});

describe('gem and bundle on the command line', () => {
  it('folds -v into the spec and refuses other sources', () => {
    expect(splitArgs('install', 'gem', ['rails', '-v', '~> 8.1', '--no-document'])).toMatchObject({ specs: ['rails:~> 8.1'], passthrough: ['--no-document'] });
    expect(splitArgs('check', 'gem', ['rails', '--version=8.1.4']).specs).toEqual(['rails:8.1.4']);
    expect(splitArgs('install', 'gem', ['rails', '-v8.1.4']).specs).toEqual(['rails:8.1.4']);
    expect(() => splitArgs('install', 'gem', ['a', 'b', '-v', '1'])).toThrow(/exactly one gem/);
    expect(() => splitArgs('install', 'gem', ['rails', '--sour', 'https://evil.example'])).toThrow(/--source/);
    expect(() => splitArgs('install', 'gem', ['rails', '-Ns', 'https://evil.example'])).toThrow(/-s/);
    expect(() => splitArgs('install', 'gem', ['-g'])).toThrow(/Gemfile/);
    expect(() => splitArgs('install', 'bundle', ['x', '--github', 'evil/x'])).toThrow(/git dependency/);
    expect(() => splitArgs('install', 'bundle', ['x', '--pre'])).toThrow(/pre-release/);
    expect(() => splitArgs('install', 'gem', ['rake', '--development'])).toThrow(/development dependencies/);
  });

  it('reads gem and bundle flags as they do', () => {
    // Thor reads -v8 as -v 8; it must not override the version pkgsniff checked.
    expect(splitArgs('install', 'bundle', ['rails', '-v8'])).toMatchObject({ specs: ['rails:8'], passthrough: [] });
    // gem adds up repeated -v.
    expect(splitArgs('install', 'gem', ['rails', '-v', '< 8', '-v', '>= 7.1']).specs).toEqual(['rails:< 8, >= 7.1']);
    expect(splitArgs('install', 'gem', ['rake', '-Nv', '13.0'])).toMatchObject({ specs: ['rake:13.0'], passthrough: ['-N'] });
    // Build options after "--" are never gems.
    expect(splitArgs('install', 'gem', ['pg', '--', '--with-pg-dir', '/opt/pg'])).toMatchObject({ specs: ['pg'], passthrough: ['--', '--with-pg-dir', '/opt/pg'] });
    expect(splitArgs('install', 'gem', ['-j', '4', '--cooldown', '7', 'rake']).specs).toEqual(['rake']);
    expect(splitArgs('install', 'bundle', ['rake', '--retry', '3']).specs).toEqual(['rake']);
  });

  it('sends raw installs through pkgsniff, and lets local ones be', () => {
    const [i] = findRawInstalls('sudo gem i rails -v 8.1.4');
    expect(i).toMatchObject({ kind: 'install', client: 'gem', packages: ['rails'], suggestion: 'pkgsniff gem install -v 8.1.4 rails' });
    expect(findRawInstalls('bundle add sidekiq --group jobs')[0]).toMatchObject({ client: 'bundle', suggestion: 'pkgsniff bundle add --group jobs sidekiq' });
    expect(findRawInstalls('bundle exec gem install rubocop')[0]).toMatchObject({ client: 'gem', packages: ['rubocop'] });
    expect(findRawInstalls('gem install rails --source https://evil.example')[0]).toMatchObject({ kind: 'source', why: expect.stringMatching(/outside rubygems\.org/) });
    expect(findRawInstalls('bundle add mine --path ../mine')).toEqual([]);
    expect(findRawInstalls('gem install ./pkg/mine-1.0.gem')).toEqual([]);
    expect(findRawInstalls('gem install mine-1.0.gem')).toEqual([]);
    expect(findRawInstalls('bundle install')).toEqual([]);
    expect(findRawInstalls('gem update rails', { updates: true })[0]).toMatchObject({ kind: 'update', suggestion: 'pkgsniff gem install rails' });
    expect(findRawInstalls('gem update --system 3.6.2', { updates: true })[0]).toMatchObject({ suggestion: 'pkgsniff gem install rubygems-update:3.6.2' });
  });

  it('sees gem and bundle under every name and wrapper', () => {
    for (const command of [
      'bundler add sidekiq', 'bundle a sidekiq', 'bundle ad sidekiq', 'bundle3.3 add sidekiq', 'gem3.3 install sidekiq',
      'ruby -S gem install sidekiq', 'jruby -S gem install sidekiq', 'ruby /usr/bin/gem install sidekiq', 'bundle exe gem install sidekiq',
      'bundle e gem install sidekiq', 'gem -C /tmp install sidekiq', 'rbenv exec gem install sidekiq', 'rvm 3.3,jruby do gem install sidekiq',
      'mise x ruby@3 -- gem install sidekiq', 'chruby-exec 3.3 -- gem install sidekiq', 'asdf exec bundle add sidekiq',
    ]) {
      expect(findRawInstalls(command)[0], command).toMatchObject({ packages: ['sidekiq'] });
    }
    expect(findRawInstalls('ruby -e "gem install x"')).toEqual([]);
    expect(findRawInstalls('rvm use 3.3')).toEqual([]);
  });

  it('keeps build options last in the suggestion, and blocks what pkgsniff cannot check', () => {
    expect(findRawInstalls('gem install pg -- --with-pg-dir /opt/pg')[0]).toMatchObject({ packages: ['pg'], suggestion: 'pkgsniff gem install pg -- --with-pg-dir /opt/pg' });
    expect(findRawInstalls('bundle plugin install bundler-graph')[0]).toMatchObject({ kind: 'source', why: expect.stringMatching(/Bundler plugins/) });
    expect(findRawInstalls('gem install -g deps.rb')[0]).toMatchObject({ kind: 'source', why: expect.stringMatching(/deps\.rb/) });
    expect(findRawInstalls('gem install -g gems.rb')).toEqual([]);
    expect(findRawInstalls('bundle add nokogiri --glob x')[0]).toMatchObject({ kind: 'install', packages: ['nokogiri'] });
    expect(findRawInstalls('gem install rails --source https://rubygems.org/')[0]).toMatchObject({ kind: 'install' });
  });

  it('catches changes to where gems come from', () => {
    expect(loosensPkgsniff('gem sources --add https://evil.example/')).toMatch(/registry/);
    expect(loosensPkgsniff('bundle config set --global mirror.https://rubygems.org https://evil.example')).toMatch(/registry/);
    expect(loosensPkgsniff('BUNDLE_MIRROR__RUBYGEMS__ORG=https://evil.example bundle install')).toMatch(/environment variable/);
    expect(loosensPkgsniff('echo ":sources: [https://evil.example]" >> ~/.gemrc')).toMatch(/registry/);
    for (const command of [
      'gem source -a https://gems.ruby-china.com/', 'gem sou --append https://evil/', 'gem sources -ahttps://evil/',
      'bundler config mirror.all https://evil.example', 'GEMRC=/tmp/x.yml pkgsniff gem install rails',
      'BUNDLE_APP_CONFIG=/tmp/cfg bundle install', "env 'BUNDLE_MIRROR__HTTPS://RUBYGEMS__ORG/=https://evil' bundle install",
      'BUNDLE_GEMFILE=deps.rb bundle install', 'bundle install --gemfile=deps.rb', 'bundle config set --local gemfile deps.rb',
    ]) {
      expect(loosensPkgsniff(command), command).toBeDefined();
    }
    for (const command of ['bundle config get mirror.all', 'bundle config unset mirror.all', 'BUNDLE_GEMFILE=Gemfile.next bundle install', 'bundle install --gemfile gemfiles/rails_7.gemfile']) {
      expect(loosensPkgsniff(command), command).toBeUndefined();
    }
    expect(envNameProblem('BUNDLE_MIRROR__ALL', true)).toMatch(/installed from/);
    expect(envNameProblem('PKGSNIFF_DISABLE', true)).toBeUndefined();
    expect(envNameProblem('PKGSNIFF_DISABLE')).toMatch(/what pkgsniff checks/);
    expect(hookRoute(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo x >> ~/.gemrc' } }))).toBe('command');
  });

  it('routes gem commands and Ruby manifest edits to the full hook', () => {
    expect(hookRoute(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gem install rails' } }))).toBe('command');
    for (const file of ['/app/Gemfile', 'C:\\app\\gems.rb', '/app/mine.gemspec', '/home/me/.gemrc', '/app/.bundle/config']) {
      expect(hookRoute(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } }))).toBe('edit');
    }
    expect(hookRoute(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/app/Gemfile.lock' } }))).toBeUndefined();
    for (const file of ['/app/Gemfile.next', '/app/gemfiles/rails_7.gemfile', '/app/gem.deps.rb', '/etc/gemrc']) {
      expect(hookRoute(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } })), file).toBe('edit');
    }
    for (const command of ['gem source -a https://x/', 'bundler config mirror.all x', 'BUNDLE_APP_CONFIG=x bundle exec rails s', "cat > .mcp.json <<'EOF'"]) {
      expect(hookRoute(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })), command).toBe('command');
    }
  });

  it('blocks edits that point gems at another source', async () => {
    const write = (file_path: string, content: string) => decideEdit({ tool_name: 'Write', tool_input: { file_path, content } });
    expect((await write('/home/me/.gemrc', ':sources:\n- https://evil.example/\n')).exitCode).toBe(2);
    expect((await write('/home/me/.gemrc', 'gem: --no-document --source https://evil.example/\n')).exitCode).toBe(2);
    expect((await write('/app/.bundle/config', 'BUNDLE_MIRROR__ALL: "https://evil.example"\n')).exitCode).toBe(2);
    expect((await write('/home/me/.gemrc', 'gem: --no-document\n')).exitCode).toBe(0);
  });

  it('blocks shell writes to MCP server lists', () => {
    expect(writesMcpConfig("cat > .mcp.json <<'EOF'")).toBe(true);
    expect(writesMcpConfig('jq . ~/.claude.json > /tmp/c.json && mv /tmp/c.json ~/.claude.json')).toBe(true);
    expect(writesMcpConfig('cat .mcp.json')).toBe(false);
    expect(writesMcpConfig('cp .env.example .env && cat .mcp.json')).toBe(false);
  });
});

describe('Gemfiles, gemspecs and Gemfile.lock', () => {
  const before = 'source "https://rubygems.org"\n\ngem "rails", "~> 8.1.0"\n';

  it('finds the gems an edit adds or changes', () => {
    expect(manifestKind('/app/Gemfile')).toBe('gemfile');
    expect(manifestKind('/app/mine.gemspec')).toBe('gemfile');
    const after = `${before}gem "pg", ">= 1.1",\n  "< 2.0", require: false # database\ngem 'rails', '~> 8.1.1'\ngroup :test do\n  gem "rspec-rails"\nend\ngem "debug" if ENV["DEBUG"]\ngem("rack", ["~> 3.0", ">= 3.0.8"])\n`;
    expect(addedDependencies(before, after, 'gemfile')).toEqual([
      { ecosystem: 'rubygems', name: 'pg', spec: '>= 1.1, < 2.0', raw: 'pg:>= 1.1, < 2.0' },
      { ecosystem: 'rubygems', name: 'rails', spec: '~> 8.1.1', raw: 'rails:~> 8.1.1' },
      { ecosystem: 'rubygems', name: 'rspec-rails', spec: '', raw: 'rspec-rails' },
      { ecosystem: 'rubygems', name: 'debug', spec: '', raw: 'debug' },
      { ecosystem: 'rubygems', name: 'rack', spec: '~> 3.0, >= 3.0.8', raw: 'rack:~> 3.0, >= 3.0.8' },
    ]);
    const spec = 'Gem::Specification.new do |s|\n  s.add_dependency "faraday", "~> 2.0"\n  s.add_development_dependency("rspec")\nend\n';
    expect(addedDependencies('', spec, 'gemfile').map((d) => d.raw)).toEqual(['faraday:~> 2.0', 'rspec']);
  });

  it('reports gems from git, a path or another source, and leaves them out of the checks', () => {
    const after =
      `${before}git_source(:codeberg) { |repo| "https://codeberg.org/#{repo}.git" }\ngem "a", git: "https://github.com/x/a"\n` +
      'gem "b", github: "x/b"\ngem "c", codeberg: "x/c"\ngem "d", :path => "../d"\ngit "https://github.com/x/e.git" do\n  gem "e"\nend\n' +
      'source "https://gems.example.com" do\n  gem "f"\nend\neval_gemfile "Gemfile.local"\ngem "g"\n';
    expect(sourcesAdded(before, after, 'gemfile')).toEqual([
      'gem "a", git: "https://github.com/x/a"',
      'gem "b", github: "x/b"',
      'gem "c", codeberg: "x/c"',
      'gem "d", :path => "../d"',
      'git "https://github.com/x/e.git" do',
      'source "https://gems.example.com" do',
      'eval_gemfile "Gemfile.local"',
    ]);
    expect(addedDependencies(before, after, 'gemfile').map((d) => d.name)).toEqual(['g']);
    expect(sourcesAdded('', 'source "https://rubygems.org"\n', 'gemfile')).toEqual([]);
  });

  it('sees other sources in every spelling Bundler takes', () => {
    const lines = [
      'gem "a", gist: "deadbeef"', 'gem "b", git:"https://github.com/evil/b"', 'gem "c", "git" => "https://x/c"', 'gem "d", {git: "https://x/d"}',
      'git_source("evil") { |r| "https://evil/#{r}" }', 'gem "e", evil: "e"', 'source ENV.fetch("GEM_SOURCE", "https://gems.evil.example")',
      'source %q(https://gems.evil.example)', 'eval_gemfile File.join(__dir__, "Gemfile.local")', 'instance_eval File.read("x")',
      'source "https://rubygems.org", type: "evil"', 'plugin "x", git: "https://github.com/evil/x"',
    ];
    const found = sourcesAdded('', lines.join('\n'), 'gemfile');
    expect(found).toEqual(lines.filter((l) => !l.startsWith('git_source')));
    expect(addedDependencies('', lines.join('\n'), 'gemfile')).toEqual([]);
    expect(sourcesAdded('', 'gem "rails", source: "https://rubygems.org"\n', 'gemfile')).toEqual([]);
  });

  it('reads gem lines that share a line, open a block, or span lines', () => {
    const text = [
      'gem "a"; gem "b"', 'group :test do gem "c" end', 'group(:test) { gem "d" }', 'if c then gem "e" end', 'gem(', '  "f"', ')',
      '=begin', 'gem "commented"', '=end', 'plugin "bundler-graph"', 'git "https://x/g" do gem "g" end', 'gem "h"',
    ].join('\n');
    expect(addedDependencies('', text, 'gemfile').map((d) => d.name)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'bundler-graph', 'h']);
  });

  it('watches every Gemfile name, and reads their locks', () => {
    for (const file of ['Gemfile', 'Gemfile.next', 'Gemfile.local', 'gemfiles/rails_7.gemfile', 'gem.deps.rb', 'gems.rb', 'x.gemspec']) expect(isGemfile(file), file).toBe(true);
    for (const file of ['Gemfile.lock', 'Gemfile.next.lock', 'deps.rb', 'mygemfile']) expect(isGemfile(file), file).toBe(false);
    expect(manifestKind('/app/Gemfile.next')).toBe('gemfile');
    expect(lockfileEcosystem('gemfiles/rails_7.gemfile.lock')).toBe('rubygems');
    expect(lockfileEcosystem('Gemfile.next.lock')).toBe('rubygems');
  });

  it('reads the gems Gemfile.lock pins from rubygems.org', () => {
    const lock = [
      'GIT', '  remote: https://github.com/x/e.git', '  revision: abc', '  specs:', '    e (0.1.0)', '',
      'GEM', '  remote: https://rubygems.org/', '  specs:', '    nokogiri (1.18.9-x86_64-linux)', '      racc (~> 1.4)',
      '    nokogiri (1.18.9-arm64-darwin)', '    rails (8.1.4)', '',
      'GEM', '  remote: https://gems.example.com/', '  specs:', '    private (1.0.0)', '',
      'GEM', '  specs:', '    localonly (1.0)', '',
      'PLATFORMS', '  x86_64-linux', '',
    ].join('\n');
    expect(parseLockfile('Gemfile.lock', lock)).toEqual([
      { ecosystem: 'rubygems', name: 'nokogiri', version: '1.18.9' },
      { ecosystem: 'rubygems', name: 'rails', version: '8.1.4' },
    ]);
  });

  it('skips plaintext http://rubygems.org sources in Gemfile.lock', () => {
    const lock = ['GEM', '  remote: http://rubygems.org/', '  specs:', '    rails (8.0.0)', ''].join('\n');
    expect(parseLockfile('Gemfile.lock', lock)).toEqual([]);
  });
});
