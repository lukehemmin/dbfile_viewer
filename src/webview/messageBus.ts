/**
 * Webview MessageBus bridging isolated Preact UI to Extension Host ProtocolRouter.
 * Handles request/response id matching, timeouts, cancellation, events, and persisted webview state.
 */

import type { Evt, HostToWebviewMessage, Req, RequestId, Res, SessionError } from '../shared/protocol';
import type { SessionSnapshot } from '../shared/sqlTypes';

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

interface PendingRequest {
  readonly resolve: (res: Res) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export type HostInitListener = (
  msg:
    | { readonly kind: 'init'; readonly snapshot: SessionSnapshot }
    | { readonly kind: 'init-error'; readonly sourceLabel: string; readonly error: SessionError },
) => void;

export type ReqBody =
  | { readonly type: 'schema.list'; readonly forceRefresh?: boolean }
  | { readonly type: 'schema.detail'; readonly table: Extract<Req, { type: 'schema.detail' }>['table'] }
  | Omit<Extract<Req, { type: 'table.page' }>, 'id'>
  | Omit<Extract<Req, { type: 'table.count' }>, 'id'>
  | Omit<Extract<Req, { type: 'cell.get' }>, 'id'>
  | Omit<Extract<Req, { type: 'blob.get' }>, 'id'>
  | Omit<Extract<Req, { type: 'row.update' }>, 'id'>
  | Omit<Extract<Req, { type: 'row.insert' }>, 'id'>
  | Omit<Extract<Req, { type: 'row.delete' }>, 'id'>
  | Omit<Extract<Req, { type: 'sql.run' }>, 'id'>
  | Omit<Extract<Req, { type: 'request.cancel' }>, 'id'>
  | Omit<Extract<Req, { type: 'mode.set' }>, 'id'>
  | { readonly type: 'edit.undo' }
  | Omit<Extract<Req, { type: 'export.data' }>, 'id'>
  | { readonly type: 'backup.openFolder' };

export class WebviewMessageBus {
  private readonly vscode: VsCodeApi | null;
  private nextId = 1;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly eventListeners = new Set<(evt: Evt) => void>();
  private readonly initListeners = new Set<HostInitListener>();

  constructor() {
    this.vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
    if (typeof window !== 'undefined') {
      window.addEventListener('message', this.handleWindowMessage);
    }
  }

  private handleWindowMessage = (event: MessageEvent<unknown>): void => {
    const data = event.data as Partial<HostToWebviewMessage> | null;
    if (!data || typeof data !== 'object') return;

    if (data.kind === 'init' && data.snapshot) {
      for (const l of this.initListeners) l({ kind: 'init', snapshot: data.snapshot });
      return;
    }
    if (data.kind === 'init-error' && data.error) {
      for (const l of this.initListeners) {
        l({ kind: 'init-error', sourceLabel: data.sourceLabel ?? '', error: data.error });
      }
      return;
    }
    if (data.kind === 'event' && data.event) {
      for (const l of this.eventListeners) l(data.event);
      return;
    }
    if (data.kind === 'res' && typeof data.id === 'number') {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      this.pending.delete(data.id);
      clearTimeout(pending.timer);
      pending.resolve(data as Res);
    }
  };

  onInit(listener: HostInitListener): () => void {
    this.initListeners.add(listener);
    return () => this.initListeners.delete(listener);
  }

  onEvent(listener: (evt: Evt) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  signalReady(): void {
    this.vscode?.postMessage({ kind: 'webview.ready' });
  }

  allocateRequestId(): number {
    return this.nextId++;
  }

  request<T = unknown>(body: ReqBody, opts?: { readonly id?: number; readonly timeoutMs?: number }): Promise<Res<T>> {
    const id = opts?.id ?? this.allocateRequestId();
    const timeoutMs = opts?.timeoutMs ?? 35_000;

    if (!this.vscode) {
      return Promise.resolve({
        id,
        ok: false,
        error: { code: 'IO_ERROR', message: 'VS Code Webview bridge is unavailable.' },
      });
    }

    return new Promise<Res<T>>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          id,
          ok: false,
          error: { code: 'CANCELLED', message: `Request timed out after ${timeoutMs}ms.` },
        });
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (res) => resolve(res as Res<T>),
        timer,
      });
      this.vscode!.postMessage({ id, ...body });
    });
  }

  cancel(targetId: RequestId): Promise<Res<{ readonly cancelled: boolean }>> {
    return this.request<{ readonly cancelled: boolean }>({ type: 'request.cancel', targetId });
  }

  getPersistedState<T>(): T | undefined {
    return this.vscode?.getState() as T | undefined;
  }

  setPersistedState(state: unknown): void {
    this.vscode?.setState(state);
  }

  dispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('message', this.handleWindowMessage);
    }
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.resolve({
        id,
        ok: false,
        error: { code: 'CANCELLED', message: 'Webview disposed.' },
      });
    }
    this.pending.clear();
  }
}
