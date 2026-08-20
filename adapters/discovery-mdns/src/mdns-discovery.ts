import Bonjour from 'bonjour-service';

export interface DiscoveredPeer {
  baseUrl: string;
  nodeId?: string;
  host: string;
  port: number;
}

export interface MdnsDiscoveryOptions {
  nodeId: string;
  port: number;
  /**
   * Host address to advertise in the mDNS record.
   * Defaults to 127.0.0.1 for local demos.
   * For real LAN discovery set this to the machine's LAN interface IP
   * (e.g. 192.168.x.x) so remote nodes can reach the service.
   */
  host?: string;
  /** Service instance name; defaults to nodeId. */
  name?: string;
  /**
   * Internal testing seam — production callers should omit this.
   * Allows injecting a mock Bonjour instance in unit tests.
   */
  _bonjourFactory?: () => InstanceType<typeof Bonjour>;
}

export interface MdnsDiscovery {
  advertise(): Promise<void>;
  browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer>;
  close(): Promise<void>;
}

/** Minimal shape we need from a published service handle. */
interface ServiceHandle {
  stop(cb?: () => void): void;
}

/** Minimal shape we need from a browser handle. */
interface BrowserHandle {
  stop(): void;
}

const SERVICE_TYPE = 'mesh-node';
const MAX_BUFFERED_DISCOVERED_PEERS = 256;

/**
 * Creates an mDNS discovery handle for a mesh node.
 *
 * Advertising and browsing are independent; you may call either or both.
 * Static `--peer` URLs continue to work regardless; mDNS is supplemental.
 *
 * Wire format: service type `_mesh-node._tcp`, TXT keys `nodeId` + `protocol=mesh/1`.
 */
export function createMdnsDiscovery(options: MdnsDiscoveryOptions): MdnsDiscovery {
  const {
    nodeId,
    port,
    host = '127.0.0.1',
    name = nodeId,
    _bonjourFactory = () => new Bonjour(),
  } = options;

  let bonjour: InstanceType<typeof Bonjour> | null = null;
  let service: ServiceHandle | null = null;
  /**
   * Terminators for browses that are still running. Without this, close() could
   * tear down the bonjour instance while an iterator still had done === false
   * and pending waiters, so `for await (const peer of browse())` hung forever —
   * and browse(signal?) makes the signal optional, so a signal-less browse had
   * no termination path at all.
   */
  const liveBrowses = new Set<() => void>();

  function getInstance(): InstanceType<typeof Bonjour> {
    if (bonjour === null) {
      bonjour = _bonjourFactory();
    }
    return bonjour;
  }

  return {
    async advertise(): Promise<void> {
      if (service !== null) return; // idempotent
      const b = getInstance();
      service = b.publish({
        name,
        type: SERVICE_TYPE,
        port,
        host,
        txt: { nodeId, protocol: 'mesh/1' },
      }) as unknown as ServiceHandle;
    },

    browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer> {
      return {
        [Symbol.asyncIterator]() {
          const queue: DiscoveredPeer[] = [];
          const waiters: Array<(r: IteratorResult<DiscoveredPeer>) => void> = [];
          let done = false;
          let browser: BrowserHandle | null = null;
          let abortListener: (() => void) | null = null;

          function enqueue(svc: { host: string; port: number; txt: unknown }): void {
            if (done) return;
            const txt = svc.txt as Record<string, string> | null | undefined;
            const rawId: string | undefined = txt?.['nodeId'];
            const peer: DiscoveredPeer = {
              host: svc.host,
              port: svc.port,
              baseUrl: `http://${svc.host}:${svc.port}`,
              ...(rawId !== undefined ? { nodeId: rawId } : {}),
            };
            if (waiters.length > 0) {
              // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
              waiters.shift()!({ value: peer, done: false });
            } else if (queue.length < MAX_BUFFERED_DISCOVERED_PEERS) {
              // mDNS replies are untrusted LAN input. A stalled consumer must
              // not let service announcements allocate unbounded process memory.
              queue.push(peer);
            }
          }

          function finish(): void {
            if (done) return;
            done = true;
            liveBrowses.delete(finish);
            browser?.stop();
            browser = null;
            if (abortListener !== null && signal !== undefined) {
              signal.removeEventListener('abort', abortListener);
              abortListener = null;
            }
            const pending = waiters.splice(0);
            for (const resolve of pending) {
              resolve({ value: undefined as unknown as DiscoveredPeer, done: true });
            }
          }

          browser = getInstance().find(
            { type: SERVICE_TYPE },
            enqueue as Parameters<InstanceType<typeof Bonjour>['find']>[1],
          ) as BrowserHandle;

          liveBrowses.add(finish);

          if (signal?.aborted === true) {
            // One teardown path: the inline copy this replaced omitted listener
            // removal and waiter draining.
            finish();
          } else if (signal !== undefined) {
            abortListener = finish;
            signal.addEventListener('abort', abortListener, { once: true });
          }

          return {
            async next(): Promise<IteratorResult<DiscoveredPeer>> {
              if (queue.length > 0) {
                return { value: queue.shift()!, done: false };
              }
              if (done) {
                return { value: undefined as unknown as DiscoveredPeer, done: true };
              }
              return new Promise<IteratorResult<DiscoveredPeer>>((resolve) => {
                waiters.push(resolve);
              });
            },
            async return(): Promise<IteratorResult<DiscoveredPeer>> {
              finish();
              return { value: undefined as unknown as DiscoveredPeer, done: true };
            },
          };
        },
      };
    },

    async close(): Promise<void> {
      // Terminate live browses before destroying the instance they are bound to.
      for (const end of [...liveBrowses]) end();
      liveBrowses.clear();
      if (service !== null) {
        const svc = service;
        service = null;
        await new Promise<void>((resolve) => {
          svc.stop(() => resolve());
        });
      }
      if (bonjour !== null) {
        bonjour.destroy();
        bonjour = null;
      }
    },
  };
}
