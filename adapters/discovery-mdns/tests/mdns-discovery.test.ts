import { describe, expect, it, vi } from 'vitest';
import { createMdnsDiscovery } from '../src/mdns-discovery.js';
import type { DiscoveredPeer } from '../src/mdns-discovery.js';

// ---------------------------------------------------------------------------
// Helpers to build minimal Bonjour mocks
// ---------------------------------------------------------------------------

function makeServiceMock() {
  return {
    stop: vi.fn((cb?: () => void) => {
      if (cb) cb();
    }),
  };
}

type FindCallback = (svc: {
  host: string;
  port: number;
  txt: Record<string, string> | null;
}) => void;

function makeBonjourMock() {
  const service = makeServiceMock();
  let findCallback: FindCallback | null = null;
  const browserMock = { stop: vi.fn() };

  const bonjour = {
    publish: vi.fn().mockReturnValue(service),
    find: vi.fn((_opts: unknown, cb?: FindCallback) => {
      if (cb) findCallback = cb;
      return browserMock;
    }),
    destroy: vi.fn(),
    unpublishAll: vi.fn(),
    _fireFind(svc: { host: string; port: number; txt: Record<string, string> | null }) {
      findCallback?.(svc);
    },
    _browser: browserMock,
    _service: service,
  };

  return bonjour;
}

// ---------------------------------------------------------------------------
// advertise()
// ---------------------------------------------------------------------------

describe('advertise()', () => {
  it('calls bonjour.publish with correct type, port, host and TXT record', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-abc',
      port: 4321,
      host: '192.168.1.5',
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();

    expect(mock.publish).toHaveBeenCalledOnce();
    const opts = mock.publish.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts['type']).toBe('mesh-node');
    expect(opts['port']).toBe(4321);
    expect(opts['host']).toBe('192.168.1.5');
    expect(opts['txt']).toEqual({ nodeId: 'node-abc', protocol: 'mesh/1' });
  });

  it('uses nodeId as service name when no name is provided', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-xyz',
      port: 8787,
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();

    const opts = mock.publish.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts['name']).toBe('node-xyz');
  });

  it('uses the provided name when given', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-xyz',
      port: 8787,
      name: 'my-mesh-node',
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();

    const opts = mock.publish.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts['name']).toBe('my-mesh-node');
  });

  it('defaults host to 127.0.0.1', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-xyz',
      port: 8787,
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();

    const opts = mock.publish.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts['host']).toBe('127.0.0.1');
  });

  it('is idempotent — second call does not publish again', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-abc',
      port: 9000,
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();
    await discovery.advertise();

    expect(mock.publish).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// browse()
// ---------------------------------------------------------------------------

describe('browse()', () => {
  it('yields a DiscoveredPeer when a matching service fires', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });

    const iter = discovery.browse()[Symbol.asyncIterator]();

    mock._fireFind({ host: '10.0.0.5', port: 7000, txt: { nodeId: 'found-node', protocol: 'mesh/1' } });

    const result = await iter.next();
    expect(result.done).toBe(false);

    const peer = result.value as DiscoveredPeer;
    expect(peer.host).toBe('10.0.0.5');
    expect(peer.port).toBe(7000);
    expect(peer.nodeId).toBe('found-node');
    expect(peer.baseUrl).toBe('http://10.0.0.5:7000');

    await iter.return?.();
  });

  it('yields multiple peers in order', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });

    const iter = discovery.browse()[Symbol.asyncIterator]();

    mock._fireFind({ host: 'a.local', port: 1111, txt: { nodeId: 'node-a', protocol: 'mesh/1' } });
    mock._fireFind({ host: 'b.local', port: 2222, txt: { nodeId: 'node-b', protocol: 'mesh/1' } });

    const r1 = await iter.next();
    const r2 = await iter.next();
    expect((r1.value as DiscoveredPeer).nodeId).toBe('node-a');
    expect((r2.value as DiscoveredPeer).nodeId).toBe('node-b');

    await iter.return?.();
  });

  it('tolerates null txt record (nodeId undefined)', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });

    const iter = discovery.browse()[Symbol.asyncIterator]();

    mock._fireFind({ host: '1.2.3.4', port: 9090, txt: null });

    const result = await iter.next();
    expect((result.value as DiscoveredPeer).nodeId).toBeUndefined();

    await iter.return?.();
  });

  it('stops the browser when AbortSignal fires', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });

    const controller = new AbortController();
    const iter = discovery.browse(controller.signal)[Symbol.asyncIterator]();

    // Abort before any service fires
    const nextPromise = iter.next();
    controller.abort();

    const result = await nextPromise;
    expect(result.done).toBe(true);
    expect(mock._browser.stop).toHaveBeenCalled();
  });

  it('removes its abort listener when iteration ends early', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const signal = {
      aborted: false,
      addEventListener,
      removeEventListener,
    } as unknown as AbortSignal;

    const iterator = discovery.browse(signal)[Symbol.asyncIterator]();

    await iterator.return?.();

    const listener = addEventListener.mock.calls[0]?.[1];
    expect(listener).toEqual(expect.any(Function));
    expect(removeEventListener).toHaveBeenCalledWith('abort', listener);
  });

  it('returns done immediately when signal is already aborted', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });

    const controller = new AbortController();
    controller.abort();

    const iter = discovery.browse(controller.signal)[Symbol.asyncIterator]();
    const result = await iter.next();
    expect(result.done).toBe(true);
  });

  it('bounds queued peers while a consumer is idle', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'consumer',
      port: 0,
      _bonjourFactory: () => mock as never,
    });
    const iter = discovery.browse()[Symbol.asyncIterator]();

    for (let index = 0; index < 300; index += 1) {
      mock._fireFind({
        host: `10.0.0.${index}`,
        port: 7000 + index,
        txt: { nodeId: `node-${index}`, protocol: 'mesh/1' },
      });
    }

    const peers = await Promise.all(Array.from({ length: 256 }, () => iter.next()));
    expect((peers.at(-1)?.value as DiscoveredPeer).nodeId).toBe('node-255');
    await expect(
      Promise.race([
        iter.next(),
        new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), 20)),
      ]),
    ).resolves.toBe('quiet');

    await iter.return?.();
  });
});

// ---------------------------------------------------------------------------
// close()
// ---------------------------------------------------------------------------

describe('close()', () => {
  it('stops the service and destroys bonjour after advertise', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-abc',
      port: 4000,
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();
    await discovery.close();

    expect(mock._service.stop).toHaveBeenCalled();
    expect(mock.destroy).toHaveBeenCalled();
  });

  it('is safe to call before advertise (no-op)', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-abc',
      port: 4000,
      _bonjourFactory: () => mock as never,
    });

    await expect(discovery.close()).resolves.toBeUndefined();
    expect(mock.destroy).not.toHaveBeenCalled();
  });

  it('is idempotent — second close does not throw', async () => {
    const mock = makeBonjourMock();
    const discovery = createMdnsDiscovery({
      nodeId: 'node-abc',
      port: 4000,
      _bonjourFactory: () => mock as never,
    });

    await discovery.advertise();
    await discovery.close();
    await expect(discovery.close()).resolves.toBeUndefined();

    // destroy called exactly once
    expect(mock.destroy).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Live test — runs only when MESH_MDNS_LIVE=1
// Advertises and browses on the same host using real multicast DNS.
// ---------------------------------------------------------------------------

describe.skipIf(process.env['MESH_MDNS_LIVE'] !== '1')('live mDNS (MESH_MDNS_LIVE=1)', () => {
  it('discovers an advertised mesh node on localhost within 3 s', async () => {
    // Use two separate discovery instances — one to advertise, one to browse.
    const advertiser = createMdnsDiscovery({
      nodeId: 'live-test-node',
      port: 17890,
      name: 'mesh-live-test',
    });
    const browser = createMdnsDiscovery({
      nodeId: 'live-test-browser',
      port: 0,
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    try {
      await advertiser.advertise();

      const peers: DiscoveredPeer[] = [];
      for await (const peer of browser.browse(controller.signal)) {
        peers.push(peer);
        if (peers.some((p) => p.nodeId === 'live-test-node')) break;
      }

      expect(peers.some((p) => p.nodeId === 'live-test-node')).toBe(true);
    } finally {
      clearTimeout(timeout);
      controller.abort();
      await advertiser.close();
      await browser.close();
    }
  }, 5000);
});

it('resolves a pending browse when close() runs', async () => {
  const mock = makeBonjourMock();
  const discovery = createMdnsDiscovery({
    nodeId: 'node_close',
    port: 8787,
    _bonjourFactory: () => mock as never,
  });

  const pending = discovery.browse()[Symbol.asyncIterator]().next();
  await discovery.close();

  // Without a registry of live browses, close() destroyed the bonjour instance
  // while this iterator still had done === false and a pending waiter.
  await expect(pending).resolves.toMatchObject({ done: true });
  expect(mock._browser.stop).toHaveBeenCalled();
});
