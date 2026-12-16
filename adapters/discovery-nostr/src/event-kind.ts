/**
 * NIP-78 application-specific data, addressable by `d` tag. Addressable (not
 * ephemeral) because a node that browses once after binding has to find peers
 * that announced before it arrived; relays keep only the newest event per
 * (pubkey, kind, `d`), so re-announcing replaces rather than accumulates.
 */
export const MESH_NOSTR_KIND = 30078;

/** Scopes the address to this protocol so mesh events do not collide with other apps. */
export const MESH_NOSTR_D_TAG = "mesh/1/node";
