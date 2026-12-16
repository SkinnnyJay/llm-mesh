import type {
  ExecutionEvent,
  IncomingExecuteHandler,
  PeerTransport,
  SignedGrant,
} from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEnvelope,
  buildGrant,
  collect,
  hangingHandler,
  makeNodeHandler,
  type PeerTransportPair,
} from "./transport-fixtures.js";

export type { PeerTransportPair } from "./transport-fixtures.js";

const PING_PROMPT = "PING!";
const PONG_REPLY = "PONG!";
const PING_REQUEST_ID = "req_contract_ping";

type ExpectedEvents = Array<Partial<ExecutionEvent>>;
type OpenPair = () => Promise<PeerTransportPair>;

function describeDelivery(pair: OpenPair): void {
  it("carries PING! to a signing node and streams PONG! back", async () => {
    const { listener, dialer } = await pair();
    const { baseUrl } = await listener.listen(await makeNodeHandler());
    const connection = await dialer.dial(baseUrl);

    const events = await collect(
      connection.execute(await buildEnvelope(PING_PROMPT, "contract_ping")),
    );

    expect(events).toMatchObject([
      { requestId: PING_REQUEST_ID, sequence: 0, type: "accepted" },
      { requestId: PING_REQUEST_ID, sequence: 1, type: "token", text: PONG_REPLY },
      { requestId: PING_REQUEST_ID, sequence: 2, type: "completed" },
      { requestId: PING_REQUEST_ID, sequence: 3, type: "checkpoint" },
    ] satisfies ExpectedEvents);

    await connection.close();
  });

  it("carries a capability grant to the handler byte-for-byte", async () => {
    const grant = await buildGrant();
    let seen: SignedGrant | undefined;
    const handler: IncomingExecuteHandler = async function* (envelope) {
      seen = envelope.grant;
      yield { requestId: envelope.requestId, sequence: 0, type: "completed" };
    };

    const { listener, dialer } = await pair();
    const { baseUrl } = await listener.listen(handler);
    const connection = await dialer.dial(baseUrl);

    await collect(connection.execute(await buildEnvelope(PING_PROMPT, "contract_grant", grant)));

    expect(seen).toEqual(grant);
    await connection.close();
  });

  it("forwards resumeFromSequence so earlier events are skipped", async () => {
    const seen: Array<number | undefined> = [];
    const handler: IncomingExecuteHandler = async function* (envelope, options) {
      seen.push(options?.resumeFromSequence);
      const all: ExecutionEvent[] = [
        { requestId: envelope.requestId, sequence: 0, type: "accepted" },
        { requestId: envelope.requestId, sequence: 1, type: "token", text: PONG_REPLY },
        { requestId: envelope.requestId, sequence: 2, type: "completed" },
      ];
      for (const event of all) {
        const from = options?.resumeFromSequence;
        if (from === undefined || event.sequence > from) {
          yield event;
        }
      }
    };

    const { listener, dialer } = await pair();
    const { baseUrl } = await listener.listen(handler);
    const connection = await dialer.dial(baseUrl);

    const events = await collect(
      connection.execute(await buildEnvelope(PING_PROMPT, "contract_resume"), {
        resumeFromSequence: 0,
      }),
    );

    expect(seen).toEqual([0]);
    expect(events).toEqual([
      { requestId: "req_contract_resume", sequence: 1, type: "token", text: PONG_REPLY },
      { requestId: "req_contract_resume", sequence: 2, type: "completed" },
    ] satisfies ExpectedEvents);

    await connection.close();
  });
}

function describeCancellation(pair: OpenPair): void {
  it("aborts the handler signal when the caller stops mid-stream", async () => {
    const { handler, wasAborted } = hangingHandler();

    const { listener, dialer } = await pair();
    const { baseUrl } = await listener.listen(handler);
    const connection = await dialer.dial(baseUrl);

    const controller = new AbortController();
    const events = connection.execute(await buildEnvelope(PING_PROMPT, "contract_cancel"), {
      signal: controller.signal,
    });
    const iterator = events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { sequence: 0, type: "accepted" } satisfies Partial<ExecutionEvent>,
    });

    controller.abort();
    await iterator.return?.(undefined);

    await expect.poll(wasAborted).toBe(true);
    await connection.close();
  });

  it("aborts the handler when the caller stops reading without a signal", async () => {
    const { handler, wasAborted } = hangingHandler();

    const { listener, dialer } = await pair();
    const { baseUrl } = await listener.listen(handler);
    const connection = await dialer.dial(baseUrl);

    const events = connection.execute(await buildEnvelope(PING_PROMPT, "contract_hangup"));
    const iterator = events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { sequence: 0, type: "accepted" } satisfies Partial<ExecutionEvent>,
    });

    await iterator.return?.(undefined);
    await connection.close();

    await expect.poll(wasAborted).toBe(true);
  });
}

function describeReuse(pair: OpenPair): void {
  it("serves two sequential executes over one dialled connection", async () => {
    const { listener, dialer } = await pair();
    const { baseUrl } = await listener.listen(await makeNodeHandler());
    const connection = await dialer.dial(baseUrl);

    const first = await collect(
      connection.execute(await buildEnvelope(PING_PROMPT, "contract_seq_a")),
    );
    const second = await collect(
      connection.execute(await buildEnvelope(PING_PROMPT, "contract_seq_b")),
    );

    expect(first.map((event) => event.type)).toEqual(second.map((event) => event.type));
    expect(second).toContainEqual(
      expect.objectContaining({
        type: "token",
        text: PONG_REPLY,
      } satisfies Partial<ExecutionEvent>),
    );

    await connection.close();
  });
}

/**
 * Behavioural contract every {@link PeerTransport} adapter must satisfy: it
 * must carry an envelope to a handler without mutating it (a signing node
 * rejects any tampering) and must forward the resume cursor.
 */
export function describePeerTransportContract(
  name: string,
  factory: () => Promise<PeerTransportPair>,
): void {
  describe(`PeerTransport contract: ${name}`, () => {
    const open: PeerTransport[] = [];

    async function pair(): Promise<PeerTransportPair> {
      const created = await factory();
      open.push(created.listener, created.dialer);
      return created;
    }

    afterEach(async () => {
      while (open.length > 0) {
        await open.pop()?.close();
      }
    });

    describeDelivery(pair);
    describeCancellation(pair);
    describeReuse(pair);
  });
}
