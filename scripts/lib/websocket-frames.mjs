// The slice of RFC 6455 framing the relay test double needs.

const FINAL_TEXT_FRAME = 0x81;
const BASE_HEADER_BYTES = 2;
const LENGTH_IS_16_BIT = 126;
const LENGTH_IS_64_BIT = 127;
const MAX_16_BIT_LENGTH = 0xffff;
const LENGTH_16_BYTES = 2;
const LENGTH_64_BYTES = 8;
const MASK_BYTES = 4;

export function encodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const length = payload.length;
  let header;
  if (length < LENGTH_IS_16_BIT) {
    header = Buffer.from([FINAL_TEXT_FRAME, length]);
  } else if (length <= MAX_16_BIT_LENGTH) {
    header = Buffer.alloc(BASE_HEADER_BYTES + LENGTH_16_BYTES);
    header[0] = FINAL_TEXT_FRAME;
    header[1] = LENGTH_IS_16_BIT;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(BASE_HEADER_BYTES + LENGTH_64_BYTES);
    header[0] = FINAL_TEXT_FRAME;
    header[1] = LENGTH_IS_64_BIT;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** The payload length and where it ends in the header, or null until enough has arrived. */
function readLength(buffer) {
  const short = buffer[1] & 0x7f;
  if (short === LENGTH_IS_16_BIT) {
    const end = BASE_HEADER_BYTES + LENGTH_16_BYTES;
    return buffer.length < end ? null : { length: buffer.readUInt16BE(BASE_HEADER_BYTES), end };
  }
  if (short === LENGTH_IS_64_BIT) {
    const end = BASE_HEADER_BYTES + LENGTH_64_BYTES;
    if (buffer.length < end) return null;
    return { length: Number(buffer.readBigUInt64BE(BASE_HEADER_BYTES)), end };
  }
  return { length: short, end: BASE_HEADER_BYTES };
}

function unmask(payload, mask) {
  for (let i = 0; i < payload.length; i++) {
    payload[i] ^= mask[i % MASK_BYTES];
  }
}

export function decodeFrame(buffer) {
  if (buffer.length < BASE_HEADER_BYTES) return null;
  const header = readLength(buffer);
  if (header === null) return null;
  const masked = (buffer[1] & 0x80) !== 0;
  const offset = header.end + (masked ? MASK_BYTES : 0);
  const end = offset + header.length;
  if (buffer.length < end) return null;

  const payload = Buffer.from(buffer.subarray(offset, end));
  if (masked) unmask(payload, buffer.subarray(header.end, offset));
  return {
    fin: (buffer[0] & 0x80) !== 0,
    opcode: buffer[0] & 0x0f,
    payload,
    rest: buffer.subarray(end),
  };
}
