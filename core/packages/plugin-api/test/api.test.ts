import { describe, it, expect } from 'vitest';
import { definePlugin, defineTool, defineProvider, onHook, defineConnector, defineContextSource, defineUsageExporter } from '../src/index.ts';
describe('public plugin definitions', () => {
  it('defines every contribution without granting host authority', () => {
    const run = async () => ({ output: 'sample' });
    const plugin = definePlugin({ apiVersion: '1', contributions: [
      defineTool({ name: 'sample', description: 'Sample tool', inputSchema: { type: 'object' }, run }),
      defineProvider({ name: 'model', description: 'Sample provider', createModel: () => { throw Error('not invoked'); } }),
      onHook({ name: 'guard', description: 'Sample hook', trigger: 'PreToolUse', run }),
      defineConnector({ name: 'config', description: 'Sample connector', run }),
      defineContextSource({ name: 'context', description: 'Sample context', run }),
      defineUsageExporter({ name: 'usage', description: 'Sample exporter', run }),
    ] });
    expect(plugin.contributions.map(item => item.kind)).toEqual(['tool','provider','hook','connector','context','usage']);
    expect(Object.isFrozen(plugin.contributions)).toBe(true);
  });
  it('rejects incompatible majors and duplicate names before activation', () => {
    expect(() => definePlugin({ apiVersion: '2' as '1', contributions: [] })).toThrow(/version/i);
    const tool = defineTool({ name: 'same', description: 'Sample', inputSchema: {}, run: async () => ({ output: '' }) });
    expect(() => definePlugin({ apiVersion: '1', contributions: [tool,tool] })).toThrow(/duplicate/i);
    expect(() => defineTool({ name: '../escape', description: 'Invalid', inputSchema: {}, run: async () => ({ output: '' }) })).toThrow(/name/i);
  });
});
