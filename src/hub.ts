// QueueHub: one Durable Object (idFromName('bar')) that holds every bar-queue WebSocket and
// broadcasts queue events to them. Uses the WebSocket Hibernation API so idle sockets cost nothing.
//
// It is only reachable through the Worker (Durable Objects have no public URL). The Worker
// authenticates the ticket and Origin before forwarding the upgrade here, passing the role and
// the session expiry in headers.
import { DurableObject } from 'cloudflare:workers';
import type { Env, Role } from './env';

export interface SocketAttachment {
  role: Role;
  exp: number; // unix seconds; the socket is closed after this
}

export const CLOSE_SESSION_EXPIRED = 4001;
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';

export class QueueHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answer the exact ping string without waking the object.
    if (typeof WebSocketRequestResponsePair !== 'undefined') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const sent = this.broadcast(await request.text());
      return Response.json({ sent });
    }
    if (url.pathname === '/connect') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const role = request.headers.get('X-Hub-Role') as Role | null;
      const exp = Number(request.headers.get('X-Hub-Exp'));
      if (!role || !Number.isFinite(exp)) return new Response('Bad request', { status: 400 });

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server, [role]);
      server.serializeAttachment({ role, exp } satisfies SocketAttachment);
      server.send(JSON.stringify({ type: 'hello', role, at: new Date().toISOString() }));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('Not found', { status: 404 });
  }

  // Sends the message to every live socket; closes sockets whose session has expired.
  broadcast(message: string): number {
    const now = Math.floor(Date.now() / 1000);
    let sent = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att || att.exp <= now) {
        this.safeClose(ws, CLOSE_SESSION_EXPIRED, 'Session expired');
        continue;
      }
      try {
        ws.send(message);
        sent++;
      } catch {
        this.safeClose(ws, 1011, 'Send failed');
      }
    }
    return sent;
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att || att.exp <= Math.floor(Date.now() / 1000)) {
      this.safeClose(ws, CLOSE_SESSION_EXPIRED, 'Session expired');
      return;
    }
    if (typeof message !== 'string' || message.length > 256) return;
    let parsed: { type?: unknown } | null = null;
    try { parsed = JSON.parse(message); } catch { return; }
    // Fallback for pings the auto-response did not catch (e.g. extra whitespace).
    if (parsed?.type === 'ping') ws.send(PONG);
    // The socket is receive-only otherwise: all changes go through the HTTP API.
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // Complete the close handshake. 1005/1006 are reserved and may not be sent.
    this.safeClose(ws, code === 1005 || code === 1006 ? 1000 : code, 'Closing');
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.safeClose(ws, 1011, 'Error');
  }

  private safeClose(ws: WebSocket, code: number, reason: string) {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }
}
