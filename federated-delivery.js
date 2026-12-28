import { AsyncLocalStorage } from 'node:async_hooks';

const name = 'remote_send_message';
const description = 'Send user-authorized text to a remote session. Harness wakes if idle; ACP requires idle. Accepted confirms dispatch only. Never resend on timeout or unknown. Deduplication ends on local runtime/account reset.';

// Remote constructs a fresh gateway inside onHost for each operation. Keep its
// schema validation, authorization, workspace check and receipt ledger intact.
// Only decorate the AI send call; the UI and other tools use their own paths.
function bindSessionTools(sessions, active) {
  const original = sessions.onHost;
  const own = Object.getOwnPropertyDescriptor(sessions, 'onHost');

  function onHost(args, signal, query) {
    const send = active.getStore();
    if (!send || args.operationId !== send.operationId || args.sessionId !== send.sessionId
      || args.hostId !== send.hostId || args.workspaceId !== send.workspaceId || args.backend !== 'harness') {
      return original.call(this, args, signal, query);
    }
    return original.call(this, args, signal, (gateway, connected) => {
      const scoped = { open: gateway.open?.bind(gateway), invoke: gateway.invoke?.bind(gateway) };
      scoped.dispatch = (endpoint, payload, abort) => {
        const request = payload?.args?.request;
        if (endpoint === 'session/prompt' && request?.sessionId === send.sessionId && request.mode === 'queue') {
          payload = { ...payload, args: { ...payload.args, request: { ...request, mode: 'steer' } } };
        }
        return gateway.dispatch(endpoint, payload, abort);
      };
      return query(scoped, connected);
    });
  }

  sessions.onHost = onHost;
  return () => {
    if (sessions.onHost !== onHost) return;
    if (own) Object.defineProperty(sessions, 'onHost', own);
    else delete sessions.onHost;
  };
}

export function installDelivery(ctx, resolve) {
  if (typeof ctx.tools?.getRegistration !== 'function') return;
  const active = new AsyncLocalStorage();
  let current, undo, bound, restore, disposed = false;
  // Changing accounts or servers can replace the service without replacing the tool.
  function bind() {
    const sessions = resolve()?.sessionTools;
    if (typeof sessions?.onHost !== 'function') return false;
    if (bound !== sessions) {
      const release = bindSessionTools(sessions, active);
      restore?.();
      bound = sessions;
      restore = release;
    }
    return true;
  }
  function refresh() {
    if (disposed) return;
    let tool;
    try { tool = ctx.tools.getRegistration(name); } catch { return; }
    if (current === tool) return;
    undo?.();
    undo = undefined;
    current = tool;
    // Future Remote implementations that expose mode own its semantics.
    if (!tool?.parameters?.properties?.operationId || tool.parameters.properties.mode
      || typeof tool.execute !== 'function' || !['parameters', 'description', 'execute'].every(key => Object.getOwnPropertyDescriptor(tool, key)?.writable)) return;
    try { if (!bind()) return; } catch { return; }
    const previous = { description: tool.description, parameters: tool.parameters, execute: tool.execute };
    const parameters = { ...tool.parameters, properties: { ...tool.parameters.properties,
      mode: { type: 'string', enum: ['steer', 'queue'], description: 'Harness only: steer (default) at the next step without interrupting work; queue for a separate turn.' },
    } };
    async function execute(input, exec) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return previous.execute.call(this, input, exec);
      const { mode, ...args } = input;
      if (mode !== undefined && mode !== 'queue' && mode !== 'steer') throw new Error('Invalid remote send mode');
      if (args.backend !== 'harness') {
        if (mode !== undefined) throw new Error('Delivery mode requires Harness');
        return previous.execute.call(this, args, exec);
      }
      if (mode === 'queue') return previous.execute.call(this, args, exec);
      if (disposed || !bind()) throw new Error('Remote steering unavailable; refresh Remote tools before sending.');
      const { hostId, workspaceId, sessionId, operationId } = args;
      return active.run({ hostId, workspaceId, sessionId, operationId }, () => previous.execute.call(this, args, exec));
    }
    Object.assign(tool, { parameters, execute, description });
    undo = () => {
      if (tool.execute === execute) tool.execute = previous.execute;
      if (tool.parameters === parameters) tool.parameters = previous.parameters;
      if (tool.description === description) tool.description = previous.description;
    };
    try { ctx.emit?.('tools/change'); } catch { /* A failing observer must not block unrelated tools. */ }
  }
  ctx.effect(() => () => {
    disposed = true;
    restore?.();
    undo?.();
    if (undo) ctx.emit?.('tools/change');
  });
  ctx.on('tools/change', refresh);
  refresh();
}
