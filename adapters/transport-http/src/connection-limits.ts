import type { IncomingMessage, Server } from "node:http";
import { BlockList, isIP, isIPv4 } from "node:net";
import type { Socket } from "node:net";

/** Sockets one client may hold open. Well above what a gateway drives at once. */
export const DEFAULT_MAX_CONNECTIONS_PER_ADDRESS = 64;
/** Sockets the whole server may hold open, so many addresses cannot exhaust it either. */
export const DEFAULT_MAX_CONNECTIONS = 1_024;

export interface ConnectionLimits {
  /** `0` disables the cap. */
  maxConnectionsPerAddress?: number;
  /** `0` disables the cap. */
  maxConnections?: number;
  /**
   * Addresses or CIDR ranges the per-client cap does not apply to, such as a
   * reverse proxy, whose pooled sockets carry many clients' requests. The
   * total cap still counts them. None by default: a same-host tunnel makes
   * every internet client look like loopback, so exempting loopback
   * unasked would lift the cap for all of them.
   */
  uncappedAddresses?: readonly string[];
}

/**
 * Sent to a refused socket before it is closed, so a client sees a policy
 * refusal it can back off from rather than a reset that looks like a network
 * fault and invites an immediate retry.
 */
const REFUSAL =
  "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().split("%")[0]!;
  // A trailing dotted quad (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) is two groups.
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted !== null) {
    if (!isIPv4(dotted[1]!)) return null;
    const [a, b, c, d] = dotted[1]!.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1]!.split(":") : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0) return null;
  const groups = [...left, ...Array<string>(fill).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

const ipv4From = (low: number, high: number): string =>
  [low >> 8, low & 0xff, high >> 8, high & 0xff].join(".");

/**
 * What one client counts as.
 *
 * - IPv4 is one address, and so is IPv4 carried in IPv6: mapped
 *   (`::ffff:0:0/96`, dotted or hex) or NAT64 (`64:ff9b::/96`).
 * - Global IPv6 is its /64, because a single host is routinely handed a
 *   whole /64 and could otherwise rotate through it to dodge the cap.
 * - Link-local (`fe80::/10`) and unique-local (`fc00::/7`) IPv6 are one
 *   address each. Every peer on a LAN shares the link-local /64, so grouping
 *   them would put a whole mesh in one bucket.
 */
export function connectionKey(address: string | undefined): string {
  if (address === undefined || address === "") return "unknown";
  if (isIPv4(address)) return address;
  const groups = ipv6Groups(address);
  if (groups === null) return address;
  const hex = groups.map((group) => group.toString(16));
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (mapped || nat64) return ipv4From(groups[6]!, groups[7]!);
  const linkLocal = (groups[0]! & 0xffc0) === 0xfe80;
  const uniqueLocal = (groups[0]! & 0xfe00) === 0xfc00;
  if (linkLocal || uniqueLocal) return hex.join(":");
  return `${hex.slice(0, 4).join(":")}::/64`;
}

function checked(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return resolved;
}

function uncappedList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [written = "", prefix, extra] = entry.split("/");
    // An IPv4-mapped entry means its IPv4 range, and its prefix is IPv4 bits.
    // Read as IPv6, ::ffff:10.0.0.0/8 would exempt ::/8, every mapped client.
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(written);
    const address = mapped === null ? written : mapped[1]!;
    const family = isIP(address);
    const bits = prefix === undefined ? undefined : Number(prefix);
    const max = family === 4 ? 32 : 128;
    if (
      family === 0 ||
      extra !== undefined ||
      (bits !== undefined && (!/^\d{1,3}$/.test(prefix!) || bits > max))
    ) {
      throw new TypeError(`uncapped address is not an IP address or CIDR range: ${entry}`);
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) list.addAddress(address, type);
    else list.addSubnet(address, bits, type);
  }
  return list;
}

interface ResolvedLimits {
  maxConnectionsPerAddress: number;
  maxConnections: number;
  uncappedAddresses: readonly string[];
  uncapped: BlockList;
}

/** Reads and validates the caps before the server exists, so a bad value fails `listen()`. */
export function resolveConnectionLimits(limits: ConnectionLimits): ResolvedLimits {
  return {
    uncappedAddresses: [...(limits.uncappedAddresses ?? [])],
    uncapped: uncappedList(limits.uncappedAddresses ?? []),
    maxConnectionsPerAddress: checked(
      "maxConnectionsPerAddress",
      limits.maxConnectionsPerAddress,
      DEFAULT_MAX_CONNECTIONS_PER_ADDRESS,
    ),
    maxConnections: checked("maxConnections", limits.maxConnections, DEFAULT_MAX_CONNECTIONS),
  };
}

/** What the tracker sees right now, for the admin console's security panel. */
export interface ConnectionStats {
  open: number;
  maxConnections: number;
  maxConnectionsPerAddress: number;
  /** Sockets refused by the per-client cap since the server started. */
  refusedPerClient: number;
  /** The clients holding the most sockets, most first. */
  topClients: { client: string; sockets: number }[];
}

export interface ConnectionTracker {
  /**
   * Destroys every socket that has not yet delivered a complete request.
   * Fastify's close() drops idle keep-alive sockets and waits for active
   * requests, but Node counts a half-sent request as neither, so close()
   * would wait on it until the request timeout.
   */
  destroyUnanswered(): void;
  /** Applies new caps to the next socket that arrives. Open sockets are kept. */
  setLimits(limits: ConnectionLimits): void;
  stats(): ConnectionStats;
}

/**
 * The one place that watches sockets arrive. It refuses a socket on arrival
 * when its client, or the server as a whole, is at its cap. It counts on
 * accept rather than per request, because a socket costs a file descriptor
 * whether or not it ever sends a request. It also remembers which sockets have
 * not yet sent a request, for shutdown.
 */
export function trackConnections(
  server: Server,
  initial: ResolvedLimits,
): ConnectionTracker {
  let limits = initial;
  const applyTotal = (): void => {
    // Node drops a socket over this before emitting "connection" at all.
    server.maxConnections = limits.maxConnections > 0 ? limits.maxConnections : Infinity;
  };
  applyTotal();
  const perClient = new Map<string, number>();
  const unanswered = new Set<Socket>();
  let open = 0;
  let refusedPerClient = 0;

  server.on("connection", (socket: Socket) => {
    const { maxConnectionsPerAddress, uncapped } = limits;
    const address = socket.remoteAddress ?? "";
    const key = connectionKey(socket.remoteAddress);
    const capped =
      maxConnectionsPerAddress > 0 &&
      !(isIP(address) !== 0 && uncapped.check(address, isIPv4(address) ? "ipv4" : "ipv6"));
    const count = perClient.get(key) ?? 0;
    if (capped && count >= maxConnectionsPerAddress) {
      refusedPerClient += 1;
      // Destroyed in the same tick: the HTTP parser is already attached, and
      // lingering would let it read and run a request from this socket. A
      // fresh socket's write reaches the kernel synchronously, so the
      // refusal is normally still delivered.
      socket.write(REFUSAL);
      socket.destroy();
      return;
    }
    // Counted for every client, capped or not, so a cap switched on later
    // starts from the truth and the stats show exempt clients too.
    perClient.set(key, count + 1);
    open += 1;
    unanswered.add(socket);
    socket.once("close", () => {
      open -= 1;
      unanswered.delete(socket);
      const remaining = (perClient.get(key) ?? 1) - 1;
      if (remaining === 0) perClient.delete(key);
      else perClient.set(key, remaining);
    });
  });
  server.on("request", (request: IncomingMessage) => unanswered.delete(request.socket));

  return {
    destroyUnanswered() {
      for (const socket of unanswered) socket.destroy();
    },
    setLimits(next) {
      limits = resolveConnectionLimits({
        maxConnectionsPerAddress: next.maxConnectionsPerAddress ?? limits.maxConnectionsPerAddress,
        maxConnections: next.maxConnections ?? limits.maxConnections,
        uncappedAddresses: next.uncappedAddresses ?? limits.uncappedAddresses,
      });
      applyTotal();
    },
    stats() {
      return {
        open,
        maxConnections: limits.maxConnections,
        maxConnectionsPerAddress: limits.maxConnectionsPerAddress,
        refusedPerClient,
        topClients: [...perClient.entries()]
          .map(([client, sockets]) => ({ client, sockets }))
          .sort((a, b) => b.sockets - a.sockets || a.client.localeCompare(b.client))
          .slice(0, 10),
      };
    },
  };
}
