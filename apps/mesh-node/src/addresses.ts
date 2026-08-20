/** Address predicates shared by option validation and the start path. */
import { z } from "zod";


/** libp2p peers are multiaddrs, optionally written with a `libp2p:` scheme. */
export function isLibp2pAddress(address: string): boolean {
  return address.startsWith("/") || address.startsWith("libp2p:");
}

export function toMultiaddr(address: string): string {
  return address.startsWith("libp2p:")
    ? address.slice("libp2p:".length)
    : address;
}

export function isDialableAddress(address: string): boolean {
  return isLibp2pAddress(address)
    ? toMultiaddr(address).startsWith("/")
    : z.url().safeParse(address).success;
}


export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}


export function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}
