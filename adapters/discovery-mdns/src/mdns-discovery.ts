import { createBrowseQueue } from "@mesh/domain";
import Bonjour from "bonjour-service";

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

interface ServiceHandle {
  stop(cb?: () => void): void;
}

interface BrowserHandle {
  stop(): void;
}

const SERVICE_TYPE = "mesh-node";
const MAX_BUFFERED_DISCOVERED_PEERS = 256;

function toPeer(svc: { host: string; port: number; txt: unknown }): DiscoveredPeer {
  const txt = svc.txt as Record<string, string> | null | undefined;
  const rawId: string | undefined = txt?.nodeId;
  return {
    host: svc.host,
    port: svc.port,
    baseUrl: `http://${svc.host}:${svc.port}`,
    ...(rawId !== undefined ? { nodeId: rawId } : {}),
  };
}

function startBrowse(
  getInstance: () => InstanceType<typeof Bonjour>,
  liveBrowses: Set<() => void>,
  signal: AbortSignal | undefined,
): AsyncIterator<DiscoveredPeer> {
  let browser: BrowserHandle | null = null;
  const queue = createBrowseQueue<DiscoveredPeer>(MAX_BUFFERED_DISCOVERED_PEERS, () => {
    liveBrowses.delete(queue.finish);
    browser?.stop();
    browser = null;
    signal?.removeEventListener("abort", queue.finish);
  });

  browser = getInstance().find({ type: SERVICE_TYPE }, ((svc: Parameters<typeof toPeer>[0]) => {
    if (!queue.done) queue.push(toPeer(svc));
  }) as Parameters<InstanceType<typeof Bonjour>["find"]>[1]) as BrowserHandle;

  liveBrowses.add(queue.finish);

  if (signal?.aborted === true) {
    queue.finish();
  } else {
    signal?.addEventListener("abort", queue.finish, { once: true });
  }
  return queue.iterator();
}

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
    host = "127.0.0.1",
    name = nodeId,
    _bonjourFactory = () => new Bonjour(),
  } = options;

  let bonjour: InstanceType<typeof Bonjour> | null = null;
  let service: ServiceHandle | null = null;
  const liveBrowses = new Set<() => void>();

  function getInstance(): InstanceType<typeof Bonjour> {
    if (bonjour === null) {
      bonjour = _bonjourFactory();
    }
    return bonjour;
  }

  return {
    async advertise(): Promise<void> {
      if (service !== null) return;
      const b = getInstance();
      service = b.publish({
        name,
        type: SERVICE_TYPE,
        port,
        host,
        txt: { nodeId, protocol: "mesh/1" },
      }) as unknown as ServiceHandle;
    },

    browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer> {
      return {
        [Symbol.asyncIterator]: () => startBrowse(getInstance, liveBrowses, signal),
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
