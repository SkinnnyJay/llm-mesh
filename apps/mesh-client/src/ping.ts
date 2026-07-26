import { chat } from "./chat.js";

export const PING_PROMPT = "PING!";
export const PONG_RESPONSE = "PONG!";

/** Sends a signed `PING!` to a node and returns the joined token text. */
export async function ping(url: string): Promise<string> {
  return chat({ url, message: PING_PROMPT });
}
