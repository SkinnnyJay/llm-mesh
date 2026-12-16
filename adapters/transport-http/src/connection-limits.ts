import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import { BlockList, isIP, isIPv4 } from "node:net";
import { defined } from "./defined.js";
import { UNKNOWN_NAME } from "./unknown.js";

const HEX_RADIX = 16;
const BITS_PER_BYTE = 8;
const IPV4_FAMILY = 4;
const IPV4_BITS = 32;
const IPV6_BITS = 128;
const IPV6_GROUPS = 8;
/** A /64 is the first four 16-bit groups. */
const ROUTING_PREFIX_GROUPS = 4;
/** `::ffff:a.b.c.d` carries the marker in the sixth group. */
const MAPPED_MARKER_INDEX = 5;
const MAPPED_MARKER = 0xffff;
const NAT64_PREFIX_HIGH = 0x64;
const NAT64_PREFIX_LOW = 0xff9b;
const EMBEDDED_IPV4_INDEX = 6;
const LINK_LOCAL_MASK = 0xffc0;
const LINK_LOCAL_PREFIX = 0xfe80;
const UNIQUE_LOCAL_MASK = 0xfe00;
const UNIQUE_LOCAL_PREFIX = 0xfc00;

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

const REFUSAL =
  "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().split("%")[0] ?? "";
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted !== null) {
    if (!isIPv4(defined(dotted[1]))) return null;
    const [a, b, c, d] = defined(dotted[1]).split(".").map(Number) as [
      number,
      number,
      number,
      number,
    ];
    text = `${text.slice(0, dotted.index)}${((a << BITS_PER_BYTE) | b).toString(HEX_RADIX)}:${((c << BITS_PER_BYTE) | d).toString(HEX_RADIX)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : defined(halves[0]).split(":");
  const right = halves.length === 2 && halves[1] !== "" ? defined(halves[1]).split(":") : [];
  const fill = halves.length === 2 ? IPV6_GROUPS - left.length - right.length : 0;
  if (fill < 0) return null;
  const groups = [...left, ...Array<string>(fill).fill("0"), ...right];
  if (groups.length !== IPV6_GROUPS || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group)))
    return null;
  return groups.map((group) => Number.parseInt(group, HEX_RADIX));
}

const ipv4From = (low: number, high: number): string =>
  [low >> BITS_PER_BYTE, low & 0xff, high >> BITS_PER_BYTE, high & 0xff].join(".");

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
  if (address === undefined || address === "") return UNKNOWN_NAME;
  if (isIPv4(address)) return address;
  const groups = ipv6Groups(address);
  if (groups === null) return address;
  const hex = groups.map((group) => group.toString(HEX_RADIX));
  const mapped =
    groups.slice(0, MAPPED_MARKER_INDEX).every((group) => group === 0) &&
    groups[MAPPED_MARKER_INDEX] === MAPPED_MARKER;
  const nat64 =
    groups[0] === NAT64_PREFIX_HIGH &&
    groups[1] === NAT64_PREFIX_LOW &&
    groups.slice(2, EMBEDDED_IPV4_INDEX).every((g) => g === 0);
  if (mapped || nat64) return ipv4From(defined(groups[6]), defined(groups[7]));
  const first = defined(groups[0]);
  const linkLocal = (first & LINK_LOCAL_MASK) === LINK_LOCAL_PREFIX;
  const uniqueLocal = (first & UNIQUE_LOCAL_MASK) === UNIQUE_LOCAL_PREFIX;
  if (linkLocal || uniqueLocal) return hex.join(":");
  return `${hex.slice(0, ROUTING_PREFIX_GROUPS).join(":")}::/64`;
}

function checked(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return resolved;
}

interface UncappedRange {
  address: string;
  type: "ipv4" | "ipv6";
  bits: number | undefined;
}

/** One `address` or `address/bits` entry, or null when it is neither. */
function parseRange(entry: string): UncappedRange | null {
  const [written = "", prefix, extra] = entry.split("/");
  // An IPv4-mapped entry means its IPv4 range, and its prefix is IPv4 bits.
  // Read as IPv6, ::ffff:10.0.0.0/8 would exempt ::/8, every mapped client.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(written);
  const address = mapped === null ? written : defined(mapped[1]);
  const family = isIP(address);
  if (family === 0 || extra !== undefined) return null;
  const type = family === IPV4_FAMILY ? "ipv4" : "ipv6";
  if (prefix === undefined) return { address, type, bits: undefined };
  const max = family === IPV4_FAMILY ? IPV4_BITS : IPV6_BITS;
  const bits = Number(prefix);
  return /^\d{1,3}$/.test(prefix) && bits <= max ? { address, type, bits } : null;
}

function uncappedList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const range = parseRange(entry);
    if (range === null) {
      throw new TypeError(`uncapped address is not an IP address or CIDR range: ${entry}`);
    }
    if (range.bits === undefined) list.addAddress(range.address, range.type);
    else list.addSubnet(range.address, range.bits, range.type);
  }
  return list;
}

interface ResolvedLimits {
  maxConnectionsPerAddress: number;
  maxConnections: number;
  uncapped: BlockList;
}

/** Reads and validates the caps before the server exists, so a bad value fails `listen()`. */
export function resolveConnectionLimits(limits: ConnectionLimits): ResolvedLimits {
  return {
    uncapped: uncappedList(limits.uncappedAddresses ?? []),
    maxConnectionsPerAddress: checked(
      "maxConnectionsPerAddress",
      limits.maxConnectionsPerAddress,
      DEFAULT_MAX_CONNECTIONS_PER_ADDRESS,
    ),
    maxConnections: checked("maxConnections", limits.maxConnections, DEFAULT_MAX_CONNECTIONS),
  };
}

export interface ConnectionTracker {
  /**
   * Destroys every socket that has not yet delivered a complete request.
   * Fastify's close() drops idle keep-alive sockets and waits for active
   * requests, but Node counts a half-sent request as neither, so close()
   * would wait on it until the request timeout.
   */
  destroyUnanswered(): void;
}

/** Counts this client's socket and releases it on close; refuses it when the client is full. */
function admitSocket(socket: Socket, perClient: Map<string, number>, cap: number): boolean {
  const key = connectionKey(socket.remoteAddress);
  const count = perClient.get(key) ?? 0;
  if (count >= cap) {
    // Destroyed in the same tick: the HTTP parser is already attached, and
    // lingering would let it read and run a request from this socket. A fresh
    // socket's write reaches the kernel synchronously, so the refusal is
    // normally still delivered.
    socket.write(REFUSAL);
    socket.destroy();
    return false;
  }
  perClient.set(key, count + 1);
  socket.once("close", () => {
    const remaining = (perClient.get(key) ?? 1) - 1;
    if (remaining === 0) perClient.delete(key);
    else perClient.set(key, remaining);
  });
  return true;
}

function isUncapped(address: string, uncapped: BlockList): boolean {
  return isIP(address) !== 0 && uncapped.check(address, isIPv4(address) ? "ipv4" : "ipv6");
}

/**
 * The one place that watches sockets arrive. It refuses a socket on arrival
 * when its client, or the server as a whole, is at its cap. It counts on
 * accept rather than per request, because a socket costs a file descriptor
 * whether or not it ever sends a request. It also remembers which sockets have
 * not yet sent a request, for shutdown.
 */
export function trackConnections(server: Server, limits: ResolvedLimits): ConnectionTracker {
  const { maxConnectionsPerAddress, maxConnections, uncapped } = limits;
  if (maxConnections > 0) server.maxConnections = maxConnections;
  const perClient = new Map<string, number>();
  const unanswered = new Set<Socket>();

  server.on("connection", (socket: Socket) => {
    const capped =
      maxConnectionsPerAddress > 0 && !isUncapped(socket.remoteAddress ?? "", uncapped);
    if (capped && !admitSocket(socket, perClient, maxConnectionsPerAddress)) return;
    unanswered.add(socket);
    socket.once("close", () => unanswered.delete(socket));
  });
  server.on("request", (request: IncomingMessage) => unanswered.delete(request.socket));

  return {
    destroyUnanswered() {
      for (const socket of unanswered) socket.destroy();
    },
  };
}
