import { isIpv4, reachesBeyondLoopback } from "./addresses.js";
import { LOOPBACK_HOST } from "./defaults.js";
import { assertBindAllowed, type ParsedStartNodeOptions } from "./options.js";

export interface Listeners {
  wantsHttp: boolean;
  wantsLibp2p: boolean;
  hasTls: boolean;
}

export interface BindPlan extends Listeners {
  /** Whether strangers can reach this node, by any route. */
  reachable: boolean;
}

type Rule = [broken: (options: ParsedStartNodeOptions) => boolean, message: string];

/** Refused unless libp2p is bound, checked in this order. */
const LIBP2P_ONLY_RULES: readonly Rule[] = [
  [
    (o) => o.relay || o.relayServer || o.relayPeers.length > 0,
    "circuit relay is a libp2p feature; use --transport libp2p or both",
  ],
];

const RELAY_RESERVATION_RULE: Rule = [
  (o) => o.relayPeers.length > 0 && !o.relay,
  "--relay-peer reserves a slot on a relay; pass --relay too",
];

const LIBP2P_FEATURE_RULES: readonly Rule[] = [
  [
    (o) => o.autoNat || o.dcutr,
    "NAT traversal is a libp2p feature; use --transport libp2p or both",
  ],
  [(o) => o.gossip, "gossip is a libp2p feature; use --transport libp2p or both"],
  [
    (o) => o.dht || o.bootstrapPeers.length > 0,
    "the DHT is a libp2p feature; use --transport libp2p or both",
  ],
];

function enforce(rules: readonly Rule[], options: ParsedStartNodeOptions, applies: boolean): void {
  if (!applies) return;
  for (const [broken, message] of rules) {
    if (broken(options)) throw new Error(message);
  }
}

function assertListenerFlags(options: ParsedStartNodeOptions, wantsLibp2p: boolean): void {
  const { libp2pPort, announceAddresses } = options;
  if ((libp2pPort !== 0 || announceAddresses.length > 0) && !wantsLibp2p) {
    throw new Error(
      "--libp2p-port and --announce configure the libp2p listener; use --transport libp2p or both",
    );
  }
  const announceNeedsFixedPort = announceAddresses.some(
    (address) => address.includes("/tcp/") && !address.includes("p2p-circuit"),
  );
  if (announceNeedsFixedPort && libp2pPort === 0) {
    throw new Error(
      "--announce with a /tcp/ address needs a fixed --libp2p-port; an ephemeral bind cannot match a published port",
    );
  }
}

function assertTransportFlags(options: ParsedStartNodeOptions, wantsLibp2p: boolean): void {
  enforce(LIBP2P_ONLY_RULES, options, !wantsLibp2p);
  enforce([RELAY_RESERVATION_RULE], options, true);
  enforce(LIBP2P_FEATURE_RULES, options, !wantsLibp2p);
  enforce(
    [
      [
        (o) => o.bootstrapPeers.length > 0 && !o.dht,
        "--bootstrap seeds the DHT routing table; pass --dht too",
      ],
    ],
    options,
    true,
  );
  assertListenerFlags(options, wantsLibp2p);
  if (options.allowedPeers.length > 0 && !wantsLibp2p) {
    throw new Error("--allowed-peer gates libp2p connections; use --transport libp2p or both");
  }
  if (options.requireAllowedIssuers && options.allowedCheckpointIssuers.length === 0) {
    throw new Error(
      "refusing to start: pass --allowed-issuer <nodeId> or drop --require-allowed-issuers",
    );
  }
}

/** Validates the flag combinations that decide which listeners exist. */
export function resolveListeners(options: ParsedStartNodeOptions): Listeners {
  const { tlsCertPath, tlsKeyPath, transport } = options;
  if ((tlsCertPath === undefined) !== (tlsKeyPath === undefined)) {
    throw new Error("--tls-cert and --tls-key must be provided together");
  }
  const listeners = {
    hasTls: tlsCertPath !== undefined && tlsKeyPath !== undefined,
    wantsHttp: transport === "http" || transport === "both",
    wantsLibp2p: transport === "libp2p" || transport === "both",
  };
  assertTransportFlags(options, listeners.wantsLibp2p);
  return listeners;
}

export function resolveBindPlan(options: ParsedStartNodeOptions, listeners: Listeners): BindPlan {
  const { host, insecure, relayPeers, announceAddresses, transport, peers, bootstrapPeers, dht } =
    options;
  // TLS listener does not require --insecure for non-loopback; cleartext does.
  // libp2p links are Noise-encrypted and never need the gate. This one stays
  // keyed to the bind host on purpose: it is about cleartext on the wire, not
  // about who can reach the node.
  if (listeners.wantsHttp) assertBindAllowed(host, insecure, listeners.hasTls);

  // Everything after this asks "can strangers reach this node", which the bind
  // host alone does not answer: a relay reservation is dialable from anywhere
  // while the bind stays on loopback.
  const reachable = reachesBeyondLoopback({
    host,
    relayPeers,
    announceAddresses,
    transport,
    peers: peers.map((peer) => peer.baseUrl),
    bootstrapPeers,
    dht,
  });
  return { ...listeners, reachable };
}

function assertTrustLists(options: ParsedStartNodeOptions): void {
  const malformedRoot = options.trustedGrantRoots.find((root) => !/^[0-9a-f]{64}$/.test(root));
  if (malformedRoot !== undefined) {
    throw new Error(
      `--grant-root must be 64 lowercase hex chars (an Ed25519 public key); got "${malformedRoot}"`,
    );
  }

  const malformedDeny = options.deniedSenders.find((sender) => !/^node_[0-9a-f]{32}$/.test(sender));
  if (malformedDeny !== undefined) {
    throw new Error(
      `--deny-sender must be a node id ("node_" + 32 lowercase hex chars); got "${malformedDeny}"`,
    );
  }
}

/** Refuses the configurations that would expose this node more than the operator asked. */
export function assertExposureAllowed(options: ParsedStartNodeOptions, plan: BindPlan): void {
  assertTrustLists(options);
  const { reachable, wantsHttp } = plan;

  // The cli-agent executor has tool-executing capability (file I/O, shell).
  // Refuse non-loopback binds unless the operator explicitly opts in with
  // --allow-cli-agent-public. On loopback, only local processes can reach the
  // node so the risk is bounded; beyond loopback the escape hatch is required.
  if (options.executor.includes("cli-agent") && reachable && !options.allowCliAgentPublic) {
    throw new Error(
      "refusing cli-agent executor on a node reachable beyond loopback; pass --allow-cli-agent-public, or drop --relay-peer/--announce and bind to 127.0.0.1",
    );
  }

  if (reachable && options.allowedCheckpointIssuers.length === 0 && !options.allowOpenRehydrate) {
    throw new Error(
      "refusing to start beyond loopback with an open rehydrate door; pass --allowed-issuer <nodeId> (or MESH_ALLOWED_ISSUERS), or --allow-open-rehydrate to accept the risk",
    );
  }
  if (options.mdns && !wantsHttp) {
    throw new Error("--mdns advertises an http url; use --transport http or both");
  }
  if ((options.nostr || options.nostrPeers) && options.nostrRelays.length === 0) {
    throw new Error(
      "--nostr and --nostr-peers need at least one --nostr-relay <wss://…> (or MESH_NOSTR_RELAYS); there is no default relay set",
    );
  }
}

export function listenHost(host: string): string {
  return isIpv4(host) ? host : LOOPBACK_HOST;
}
