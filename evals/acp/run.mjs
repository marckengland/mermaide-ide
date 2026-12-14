import { readFile, writeFile } from 'node:fs/promises';
import { probeAgent } from './probe.mjs';

const args = process.argv.slice(2), config = args[args.indexOf('--config') + 1];
if (!args.includes('--config') || !config || args.some((arg, index) => index > 1 && arg !== '--output' && args[index - 1] !== '--output')) throw new Error('Usage: node evals/acp/run.mjs --config <private-manifest.json> [--output <report.json>]');
const manifest = JSON.parse(await readFile(config, 'utf8'));
if (!Array.isArray(manifest.agents) || !manifest.agents.length || manifest.agents.length > 4 || new Set(manifest.agents.map(agent => agent.id)).size !== manifest.agents.length || manifest.agents.some(agent => !['claude', 'codex', 'opencode', 'kiro'].includes(agent.id))) throw new Error('Invalid vendor conformance manifest.');
const results = [];
for (const agent of manifest.agents) {
  try { results.push(await probeAgent(agent)); }
  catch (error) { results.push({ id: agent.id, status: 'failed', modelPrompts: 0, phase: error.phase, code: error.failureCode, error: 'Handshake or sandbox setup failed; raw vendor output was discarded.' }); }
}
const report = { version: 1, platform: process.platform, arch: process.arch, results }, json = JSON.stringify(report, null, 2) + '\n';
if (args.includes('--output')) { const output = args[args.indexOf('--output') + 1]; if (!output) throw new Error('Missing report path.'); await writeFile(output, json, { mode: 0o600 }); }
process.stdout.write(json);
if (results.some(result => result.status !== 'passed')) process.exitCode = 1;
