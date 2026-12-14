export type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { LanguageModelV4 } from '@ai-sdk/provider';
export const version = '1.0.0';
export const pluginApi = '1';
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export interface PluginContext {
  callTool(name: 'read' | 'write' | 'edit' | 'apply_patch' | 'shell' | 'data_read' | 'data_write', args: unknown): Promise<PluginOutput>;
  secret(name: string): Promise<string>;
  fetch: typeof globalThis.fetch;
}
export interface PluginOutput { readonly output: string; readonly isError?: boolean; }
export interface Definition { readonly name: string; readonly description: string; }
export interface Operation extends Definition { readonly run: (input: unknown, context: PluginContext) => Promise<PluginOutput>; }
export interface ToolDefinition extends Operation { readonly kind: 'tool'; readonly inputSchema: Readonly<Record<string,unknown>>; }
export interface ProviderDefinition extends Definition { readonly kind: 'provider'; readonly createModel: (modelId: string, context: PluginContext) => LanguageModelV4 | Promise<LanguageModelV4>; }
export type HookTrigger = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop' | 'PreCompact' | 'SessionStart' | 'PreTaskExec' | 'PostTaskExec';
export interface HookDefinition extends Operation { readonly kind: 'hook'; readonly trigger: HookTrigger; }
export interface ConnectorDefinition extends Operation { readonly kind: 'connector'; }
export interface ContextSourceDefinition extends Operation { readonly kind: 'context'; }
export interface UsageExporterDefinition extends Operation { readonly kind: 'usage'; }
export type Contribution = ToolDefinition | ProviderDefinition | HookDefinition | ConnectorDefinition | ContextSourceDefinition | UsageExporterDefinition;
export interface Plugin { readonly apiVersion: '1'; readonly contributions: readonly Contribution[]; }
function definition<T extends Definition>(value: T): T {
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(value.name)) throw Error('Invalid contribution name.');
  if (typeof value.description !== 'string' || !value.description.trim() || value.description.length > 2000) throw Error('Invalid contribution description.');
  return Object.freeze(value);
}
function operation<T extends Operation>(value: T): T { if (typeof value.run !== 'function') throw Error('A run callback is required.'); return definition(value); }
export function defineTool(value: Omit<ToolDefinition,'kind'>): ToolDefinition { if (!value.inputSchema || typeof value.inputSchema !== 'object' || Array.isArray(value.inputSchema)) throw Error('An input schema is required.'); return operation({ ...value, kind: 'tool' }); }
export function defineProvider(value: Omit<ProviderDefinition,'kind'>): ProviderDefinition { if (typeof value.createModel !== 'function') throw Error('A model factory is required.'); return definition({ ...value, kind: 'provider' }); }
export function onHook(value: Omit<HookDefinition,'kind'>): HookDefinition { if (!['PreToolUse','PostToolUse','UserPromptSubmit','Stop','PreCompact','SessionStart','PreTaskExec','PostTaskExec'].includes(value.trigger)) throw Error('Invalid hook trigger.'); return operation({ ...value, kind: 'hook' }); }
export function defineConnector(value: Omit<ConnectorDefinition,'kind'>): ConnectorDefinition { return operation({ ...value, kind: 'connector' }); }
export function defineContextSource(value: Omit<ContextSourceDefinition,'kind'>): ContextSourceDefinition { return operation({ ...value, kind: 'context' }); }
export function defineUsageExporter(value: Omit<UsageExporterDefinition,'kind'>): UsageExporterDefinition { return operation({ ...value, kind: 'usage' }); }
export function definePlugin(value: Plugin): Plugin {
  if (value.apiVersion !== pluginApi) throw Error('Unsupported plugin API version.');
  if (!Array.isArray(value.contributions) || value.contributions.length < 1 || value.contributions.length > 32) throw Error('Use between 1 and 32 contributions.');
  const names = new Set<string>();
  for (const item of value.contributions) { definition(item); if (names.has(item.name)) throw Error('Duplicate contribution name.'); names.add(item.name); }
  return Object.freeze({ apiVersion: pluginApi, contributions: Object.freeze([...value.contributions]) });
}
