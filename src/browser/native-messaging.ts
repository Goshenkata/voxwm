/**
 * The browsers' native messaging framing: each message is UTF-8 JSON preceded by its length as a
 * 32-bit little-endian integer.
 */

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Splits a byte stream into messages. */
export async function* decodeMessages(input: AsyncIterable<Buffer>): AsyncGenerator<unknown> {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 4) {
      const length = pending.readUInt32LE(0);
      if (pending.length < 4 + length) break;
      yield JSON.parse(pending.subarray(4, 4 + length).toString("utf8"));
      pending = pending.subarray(4 + length);
    }
  }
}
