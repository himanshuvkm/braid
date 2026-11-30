import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SyncClient, type ConnectionStatus, type WebSocketLike } from '../lib/sync-client';
import { getWebSocketUrl, validateWebSocketUrl } from '../lib/ws-config';
import { RGA } from '../crdt-engine/src/index';

class MockWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sentMessages: string[] = [];
  url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string) {
    this.sentMessages.push(data);
  }

  close(code = 1000, reason = 'Normal') {
    this.readyState = 3; // CLOSED
    this.onclose?.({ code, reason });
  }

  simulateOpen() {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  simulateMessage(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

describe('WebSocket Reliability, Diagnostics, & URL Resolution', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('URL Resolution & Validation', () => {
    it('prioritizes explicit component propUrl over environment variables', () => {
      process.env.NEXT_PUBLIC_WS_URL = 'wss://env.braid.app';
      const resolved = getWebSocketUrl('wss://custom.braid.app');
      expect(resolved).toBe('wss://custom.braid.app');
    });

    it('uses NEXT_PUBLIC_WS_URL when propUrl is omitted', () => {
      process.env.NEXT_PUBLIC_WS_URL = 'wss://sync.production.com';
      const resolved = getWebSocketUrl();
      expect(resolved).toBe('wss://sync.production.com');
    });

    it('falls back to ws://localhost:4444 in local development when unset', () => {
      delete process.env.NEXT_PUBLIC_WS_URL;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
      const resolved = getWebSocketUrl();
      expect(resolved).toBe('ws://localhost:4444');
    });

    it('validates WebSocket URLs and rejects invalid protocols', () => {
      expect(validateWebSocketUrl('wss://sync.example.com').valid).toBe(true);
      expect(validateWebSocketUrl('ws://localhost:4444').valid).toBe(true);
      expect(validateWebSocketUrl('http://invalid.com').valid).toBe(false);
      expect(validateWebSocketUrl('not-a-url').valid).toBe(false);
    });

    it('rejects localhost WebSocket targets in production environment', () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      const result = validateWebSocketUrl('ws://localhost:4444');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('must not point to localhost');
    });
  });

  describe('Connection Lifecycle States', () => {
    it('retries operations that were sent but not acknowledged before a reconnect', async () => {
      const sockets: MockWebSocket[] = [];
      const client = new SyncClient({
        serverUrl: 'ws://localhost:4444',
        docId: 'doc-retry-unacked-op',
        siteId: 'site-retry',
        autoConnect: false,
        reconnectIntervalMs: 5,
        maxReconnectIntervalMs: 5,
        WebSocketClass: class extends MockWebSocket {
          constructor(url: string) {
            super(url);
            sockets.push(this);
          }
        },
      });

      await client.connect();
      sockets[0].simulateOpen();
      sockets[0].simulateMessage({ type: 'sync', docId: 'doc-retry-unacked-op', history: [], peers: [] });

      const op = new RGA('site-retry').localInsert(null, 'x');
      client.sendOperation(op);
      expect(client.pendingOutgoingCount).toBe(1);

      sockets[0].close(1006, 'Network dropped before server acknowledgement');
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(sockets).toHaveLength(2);
      sockets[1].simulateOpen();
      sockets[1].simulateMessage({ type: 'sync', docId: 'doc-retry-unacked-op', history: [], peers: [] });

      const retriedOps = sockets[1].sentMessages
        .map((message) => JSON.parse(message))
        .filter((message) => message.type === 'op');
      expect(retriedOps).toHaveLength(1);
      expect(retriedOps[0].op).toEqual(op);

      sockets[1].simulateMessage({
        type: 'op_ack',
        docId: 'doc-retry-unacked-op',
        opId: { siteId: op.id.siteId, counter: op.id.counter },
      });
      expect(client.pendingOutgoingCount).toBe(0);
      client.disconnect();
    });

    it('waits for room sync before transitioning from connecting to connected', () => {
      const statusLog: ConnectionStatus[] = [];
      let activeSocket: MockWebSocket | null = null;

      const setActiveSocket = (s: MockWebSocket) => {
        activeSocket = s;
      };

      const client = new SyncClient({
        serverUrl: 'ws://localhost:4444',
        docId: 'doc-test-1',
        siteId: 'site-test-1',
        autoConnect: false,
        WebSocketClass: class extends MockWebSocket {
          constructor(url: string) {
            super(url);
            setActiveSocket(this);
          }
        },
        onStatusChange: (status) => statusLog.push(status),
      });

      // 1. Connect
      client.connect();
      expect(client.connectionStatus).toBe('connecting');

      // 2. Server Open
      activeSocket!.simulateOpen();
      expect(client.connectionStatus).toBe('connecting');
      const queuedOp = new RGA('site-test-1').localInsert(null, 'x');
      client.sendOperation(queuedOp);
      expect(client.pendingOutgoingCount).toBe(1);
      expect(activeSocket!.sentMessages).toHaveLength(1);

      // 3. Room joined and initial sync completed
      activeSocket!.simulateMessage({ type: 'sync', docId: 'doc-test-1', history: [], peers: [] });
      expect(client.connectionStatus).toBe('connected');
      expect(JSON.parse(activeSocket!.sentMessages[1]).type).toBe('op');
      expect(client.pendingOutgoingCount).toBe(1);
      activeSocket!.simulateMessage({
        type: 'op_ack',
        docId: 'doc-test-1',
        opId: { siteId: queuedOp.id.siteId, counter: queuedOp.id.counter },
      });
      expect(client.pendingOutgoingCount).toBe(0);

      // 4. Server Close (with network available)
      activeSocket!.close(1006, 'Server restart');
      expect(client.connectionStatus).toBe('reconnecting');

      client.disconnect();
    });

    it('stops reconnect loops on 401 Unauthorized or 403 Forbidden', () => {
      let activeSocket: MockWebSocket | null = null;
      let caughtError: { message: string; code?: number } | null = null;
      const setActiveSocket = (s: MockWebSocket) => {
        activeSocket = s;
      };

      const client = new SyncClient({
        serverUrl: 'ws://localhost:4444',
        docId: 'proj-secret-1',
        siteId: 'site-test-2',
        autoConnect: false,
        WebSocketClass: class extends MockWebSocket {
          constructor(url: string) {
            super(url);
            setActiveSocket(this);
          }
        },
        onError: (err) => {
          caughtError = err;
        },
      });

      client.connect();
      activeSocket!.simulateOpen();

      // Server returns 403 authorization error
      activeSocket!.simulateMessage({
        type: 'error',
        docId: 'proj-secret-1',
        error: 'Forbidden: Access denied',
        code: 403,
      });

      expect(client.connectionStatus).toBe('error');
      expect((caughtError as { message: string; code?: number } | null)?.code).toBe(403);

      // Trigger socket close after error
      activeSocket!.close(1008, 'Policy violation');

      // Must remain in error state, not reconnecting!
      expect(client.connectionStatus).toBe('error');

      client.disconnect();
    });

    it('redacts sensitive query parameters like sessionId in connection logs', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const client = new SyncClient({
        serverUrl: 'ws://localhost:4444',
        docId: 'proj-1',
        siteId: 'site-1',
        sessionId: 'secret-session-token-xyz-123',
        autoConnect: false,
        WebSocketClass: MockWebSocket,
      });

      client.connect();

      const connectionLog = logSpy.mock.calls.find((call) =>
        String(call[0]).includes('[SyncClient] connecting')
      );

      expect(connectionLog).toBeDefined();
      expect(String(connectionLog?.[0])).toContain('[REDACTED]');
      expect(String(connectionLog?.[0])).not.toContain('secret-session-token-xyz-123');

      client.disconnect();
      logSpy.mockRestore();
    });

    it('refreshes token via getToken on 401 and avoids falling back to expired initial token on reconnect', async () => {
      const sockets: MockWebSocket[] = [];
      let getTokenCalls = 0;

      const client = new SyncClient({
        serverUrl: 'ws://localhost:4444',
        docId: 'proj-token-refresh',
        siteId: 'site-refresh',
        token: 'expired-ssr-token',
        getToken: async () => {
          getTokenCalls++;
          return getTokenCalls === 1 ? 'fresh-token-1' : null;
        },
        reconnectIntervalMs: 10,
        autoConnect: false,
        WebSocketClass: class extends MockWebSocket {
          constructor(url: string) {
            super(url);
            sockets.push(this);
          }
        },
      });

      await client.connect();
      expect(sockets[0].url).toContain('token=expired-ssr-token');
      sockets[0].simulateOpen();

      // Server rejects expired SSR token with 401 -> client should refresh via getToken
      sockets[0].simulateMessage({
        type: 'error',
        docId: 'proj-token-refresh',
        error: 'Token expired',
        code: 401,
      });

      expect(client.connectionStatus).toBe('reconnecting');
      await new Promise((r) => setTimeout(r, 40));

      expect(getTokenCalls).toBe(1);
      expect(sockets.length).toBe(2);
      expect(sockets[1].url).toContain('token=fresh-token-1');

      sockets[1].simulateOpen();
      sockets[1].simulateMessage({ type: 'sync', docId: 'proj-token-refresh', history: [], peers: [] });
      expect(client.isConnected).toBe(true);

      // Force a normal disconnect when getToken subsequently returns null:
      // must NOT fall back to expired-ssr-token
      sockets[1].close(1006, 'Network drop');
      await new Promise((r) => setTimeout(r, 50));

      expect(getTokenCalls).toBe(2);
      expect(sockets.length).toBe(3);
      expect(sockets[2].url).not.toContain('expired-ssr-token');

      client.disconnect();
    });

    it('reconnects automatically if heartbeat ping times out without pong', async () => {
      const sockets: MockWebSocket[] = [];

      const client = new SyncClient({
        serverUrl: 'ws://localhost:4444',
        docId: 'proj-heartbeat',
        siteId: 'site-hb',
        heartbeatIntervalMs: 25,
        heartbeatTimeoutMs: 30,
        reconnectIntervalMs: 10,
        autoConnect: false,
        WebSocketClass: class extends MockWebSocket {
          constructor(url: string) {
            super(url);
            sockets.push(this);
          }
        },
      });

      await client.connect();
      sockets[0].simulateOpen();
      sockets[0].simulateMessage({ type: 'sync', docId: 'proj-heartbeat', history: [], peers: [] });
      expect(client.isConnected).toBe(true);

      // Wait past heartbeatIntervalMs + heartbeatTimeoutMs + reconnectIntervalMs without sending pong
      await new Promise((r) => setTimeout(r, 120));

      expect(sockets.length).toBeGreaterThanOrEqual(2);
      client.disconnect();
    });
  });
});
