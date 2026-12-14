export const version = '1.0.0';
export const extensionApi = '1';
export interface Disposable { dispose(): void; }
export interface SessionSummary { readonly id: string; readonly title: string; }
export interface SpecSummary { readonly id: string; readonly name: string; }
export interface UsageSummary { readonly inputTokens: number | null; readonly outputTokens: number | null; readonly costUsd: number | null; readonly incomplete: boolean; }
export interface SessionEvent { readonly type: string; readonly sessionId: string; }
export interface ChatReference { readonly label: string; readonly text: string; readonly paths: readonly string[]; }
export interface ChatReferenceProvider { readonly label: string; resolve(query: string, signal: AbortSignal): Promise<ChatReference>; }
export interface SlashCommand { readonly description: string; run(args: string, context: { readonly sessionId: string | null; readonly signal: AbortSignal }): Promise<string>; }
export type BoardStatus = 'queued' | 'working' | 'waiting' | 'review' | 'done';
export interface BoardItem { readonly id: string; readonly title: string; readonly status: BoardStatus; }
export interface BoardSource { readonly label: string; items(signal: AbortSignal): Promise<readonly BoardItem[]>; }
export interface View { readonly title: string; render(signal: AbortSignal): Promise<string>; }
export interface MermaideApi {
  readonly version: string;
  readonly extensionApi: '1';
  registerChatReference(id: string, provider: ChatReferenceProvider): Disposable;
  registerSlashCommand(id: string, command: SlashCommand): Disposable;
  registerBoardSource(id: string, source: BoardSource): Disposable;
  registerView(id: string, view: View): Disposable;
  onSessionEvent(listener: (event: SessionEvent) => void): Disposable;
  readonly sessions: { list(): Promise<readonly SessionSummary[]> };
  readonly specs: { list(): Promise<readonly SpecSummary[]> };
  readonly usage: { read(): Promise<UsageSummary> };
}
/** Await vscode.extensions.getExtension('mermaide.mermaide').activate(), then negotiate its major. */
export function requireApi(value: unknown): MermaideApi {
  if (!value || typeof value !== 'object' || !('extensionApi' in value) || value.extensionApi !== extensionApi || !('version' in value) || typeof value.version !== 'string' || !/^1\.\d+\.\d+$/.test(value.version)) throw Error('Mermaide Extension API major 1 is required.');
  for (const method of ['registerChatReference','registerSlashCommand','registerBoardSource','registerView','onSessionEvent']) if (!(method in value) || typeof (value as Record<string,unknown>)[method] !== 'function') throw Error('Incomplete Mermaide Extension API.');
  for(const[key,method]of [['sessions','list'],['specs','list'],['usage','read']] as const){const port=(value as Record<string,unknown>)[key];if(!port||typeof port!=='object'||!(method in port)||typeof(port as Record<string,unknown>)[method]!=='function')throw Error('Incomplete Mermaide read API.');}
  return value as MermaideApi;
}
