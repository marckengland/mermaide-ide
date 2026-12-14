import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Egress } from '@mermaide/egress';
import { floorContext } from '@mermaide/policy';
import { Sandbox, profileFromFloors } from '@mermaide/sandbox';
import { ExternalInstaller } from '../../core/packages/cli/src/external/install.ts';
import { fingerprint } from '../../core/packages/cli/src/external/registry.ts';

const args = process.argv.slice(2), output = args[args.indexOf('--output') + 1], selection = args.includes('--vendors') ? args[args.indexOf('--vendors') + 1] : 'kiro';
const localServers = args.includes('--allow-local-servers') ? args[args.indexOf('--allow-local-servers') + 1] : undefined;
if (localServers !== undefined && (localServers !== 'opencode' || selection !== 'all')) throw new Error('Local server authority is an explicit OpenCode-only option for --vendors all.');
if (!args.includes('--output') || !output || !isAbsolute(output) || !['kiro', 'all'].includes(selection)) throw new Error('Usage: node evals/acp/prepare.mjs --output <new-absolute-directory> [--vendors kiro|all]');
await mkdir(output, { mode: 0o700 });
const root = await realpath(output), home = join(root, 'home'); await mkdir(home);
const userConfig = join(root, 'user.npmrc'), globalConfig = join(root, 'global.npmrc'); await writeFile(userConfig, '', { mode: 0o600 }); await writeFile(globalConfig, '', { mode: 0o600 });
const baseDir = dirname(fileURLToPath(import.meta.url)), project = join(baseDir, '../..');
const registry = JSON.parse(await readFile(join(project, 'registry/external-agents.json'), 'utf8'));
const vendorLicenses = JSON.parse(await readFile(join(baseDir, 'vendor-licenses.json'), 'utf8'));
const pins = { claude: '0.100.0', codex: '2.5.0', opencode: '2.2.5', kiro: '2.37.1' }, ids = selection === 'all' ? Object.keys(pins) : ['kiro'];
const network = new Egress({ auditLog: join(root, 'downloads.jsonl') }), sandbox = await Sandbox.detect({ egress: network }), agents = [], evidence = [];
const env = { PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: root, NO_COLOR: '1', npm_config_cache: join(root, 'npm-cache') };
async function npm(target, command) {
  const base = profileFromFloors(floorContext({ workspace: root, tempDirs: [root], git: { defaultBranches: () => ['main'], currentBranch: () => 'conformance' } }), { network: ['registry.npmjs.org'], toolCaches: false });
  const wrapped = await sandbox.wrap({ file: 'npm', args: [...command, '--ignore-scripts', '--registry=https://registry.npmjs.org', `--userconfig=${userConfig}`, `--globalconfig=${globalConfig}`], cwd: target, env }, { ...base, denyRead: { ...base.denyRead, paths: [...base.denyRead.paths, await realpath(homedir())] } }, { label: 'acp-conformance-install' });
  if (!wrapped.sandboxed) { await wrapped.release(); throw new Error('Conformance preparation requires an enforced sandbox.'); }
  try { return (await promisify(execFile)(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: wrapped.env, maxBuffer: 8_388_608, timeout: 120_000 })).stdout; }
  catch (error) { if (command[0] === 'audit' && error.stdout) return error.stdout; throw new Error('Isolated vendor package step failed; no raw process output was retained.'); }
  finally { await wrapped.release(); }
}
try {
  if (!sandbox.status().available) throw new Error('Conformance preparation requires an available OS sandbox.');
  const installer = new ExternalInstaller({ directory: join(root, 'installs'), network, run: async () => { throw new Error('Binary-only installer.'); } });
  for (const id of ids) {
    const entry = registry.agents.find(agent => agent.id === id); if (!entry || entry.version !== pins[id]) throw new Error('Conformance source pin changed; review new inputs first.');
    if (id === 'claude' || id === 'codex') {
      const lockBytes = await readFile(join(baseDir, 'locks', `${id}.json`)), lock = JSON.parse(lockBytes), dependencies = lock.packages[''].dependencies;
      const packageName = id === 'claude' ? '@agentclientprotocol/claude-agent-acp' : '@agentclientprotocol/codex-acp';
      if (dependencies[packageName] !== pins[id]) throw new Error('Conformance package pin and lock disagree.');
      const target = join(root, id); await mkdir(target);
      await writeFile(join(target, 'package.json'), JSON.stringify({ name: lock.name, private: true, dependencies }), { mode: 0o600 }); await writeFile(join(target, 'package-lock.json'), lockBytes, { mode: 0o600 });
      await npm(target, ['ci', '--no-audit', '--no-fund']);
      const licenses = {};
      for (const [path, item] of Object.entries(lock.packages)) {
        if (!path) continue;
        if (!path.startsWith('node_modules/') || path.split('/').includes('..') || item.link) throw new Error('Conformance lock contains a local source.');
        let installed; try { installed = JSON.parse(await readFile(join(target, path, 'package.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        const license = installed?.license ?? item.license, name = installed?.name ?? path.slice(path.lastIndexOf('node_modules/') + 13), version = installed?.version ?? item.version;
        if (!['Apache-2.0', 'MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Unlicense', '0BSD'].includes(license)) {
          const key = name === '@anthropic-ai/claude-agent-sdk' ? `${name}@${version}` : /^@anthropic-ai\/claude-agent-sdk-(darwin-(arm64|x64)|linux-(arm64|x64)(-musl)?|win32-(arm64|x64))$/.test(name) ? `@anthropic-ai/claude-agent-sdk-platform@${version}` : '';
          const review = vendorLicenses[key];
          if (!review || !['SEE LICENSE IN README.md', 'SEE LICENSE IN LICENSE.md'].includes(license)) throw new Error('Conformance dependency license needs review.');
          if (installed && createHash('sha256').update(await readFile(join(target, path, review.file))).digest('hex') !== review.sha256) throw new Error('Vendor tool license changed; review it before execution.');
        }
        licenses[license] = (licenses[license] ?? 0) + 1;
      }
      const audit = JSON.parse(await npm(target, ['audit', '--json']));
      await writeFile(join(root, `${id}-audit.json`), JSON.stringify(audit, null, 2), { mode: 0o600 });
      if (!audit.metadata?.vulnerabilities || ['moderate', 'high', 'critical'].some(key => audit.metadata.vulnerabilities[key] > 0)) throw new Error('Conformance dependency audit needs review.');
      const packageRoot = join(target, 'node_modules', packageName), pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
      if (pkg.version !== pins[id]) throw new Error('Conformance installed version changed.');
      const bins = [...new Set(typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {}))]; if (bins.length !== 1) throw new Error('Conformance executable is ambiguous.');
      const executable = await realpath(join(packageRoot, bins[0])), rel = relative(root, executable); if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Conformance executable escapes its private directory.');
      agents.push({ id, version: pins[id], command: process.execPath, args: [executable] }); evidence.push({ id, version: pins[id], lockSha256: createHash('sha256').update(lockBytes).digest('hex'), licenses, vulnerabilities: audit.metadata.vulnerabilities });
    } else {
      const installed = await installer.install({ ...entry, source: 'curated', fingerprint: fingerprint({ source: 'curated', value: entry }) });
      if (!installed.checksumVerified) throw new Error('Vendor binary has no verified checksum.');
      agents.push({ id, version: pins[id], command: installed.command, args: installed.args, ...(id === localServers ? { localIPC: true } : {}) }); evidence.push({ id, version: pins[id], checksumVerified: true, treeSha256: installed.tree });
    }
  }
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ agents }, null, 2) + '\n', { mode: 0o600 }); await writeFile(join(root, 'inputs.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ prepared: agents.map(agent => agent.id), manifest: join(root, 'manifest.json') }) + '\n');
} finally { await network.close(); }
