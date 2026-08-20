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
  CapabilityRecordSchema,
  GOSSIP_CAPABILITIES_TOPIC,
  signCapabilityRecord,
  verifyCapabilityRecord,
  type CapabilityRecord,
  type SignableCapabilityRecord,
} from "./gossip.js";
export {
  allowedPeerId,
  createLibp2pPrivateKeyFromSeed,
  peerIdFromSeed,
} from "./peer-ids.js";
export { createLibp2pPeerTransport } from "./transport.js";
export {
  KAD_DHT_PROTOCOL,
  MAX_INBOUND_EXECUTE_STREAMS,
  type Libp2pPeerTransport,
  type Libp2pPeerTransportOptions,
} from "./types.js";
export {
  CAPABILITIES_PROTOCOL,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  EXECUTE_PROTOCOL,
} from "./wire.js";
