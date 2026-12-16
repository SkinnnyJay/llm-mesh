/**
 * libp2p PeerTransport adapter.
 *
 * A barrel: every export below is defined in a sibling module, one concern per
 * file, so a reader looking for the dial path or the serve path can find it by
 * name instead of by scrolling.
 */
export { pickDialAddress } from "./addresses.js";
export {
  fetchCapabilitiesLibp2p,
  fetchCheckpointLibp2p,
  rehydrateCheckpointLibp2p,
} from "./client.js";
export {
  type CapabilityRecord,
  CapabilityRecordSchema,
  GOSSIP_CAPABILITIES_TOPIC,
  type SignableCapabilityRecord,
  signCapabilityRecord,
  verifyCapabilityRecord,
} from "./gossip.js";
export {
  allowedPeerId,
  createLibp2pPrivateKeyFromSeed,
  peerIdFromSeed,
} from "./peer-ids.js";
export { createLibp2pPeerTransport } from "./transport.js";
export {
  KAD_DHT_PROTOCOL,
  type Libp2pPeerTransport,
  type Libp2pPeerTransportOptions,
  MAX_INBOUND_EXECUTE_STREAMS,
} from "./types.js";
export {
  CAPABILITIES_PROTOCOL,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  EXECUTE_PROTOCOL,
} from "./wire.js";
