import type * as acp from "@agentclientprotocol/sdk";

/** Two connected in-memory ACP message streams: what one side writes, the other reads. */
export function memoryPair(): [acp.Stream, acp.Stream] {
  const a = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const b = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  return [
    { readable: a.readable, writable: b.writable },
    { readable: b.readable, writable: a.writable },
  ];
}
