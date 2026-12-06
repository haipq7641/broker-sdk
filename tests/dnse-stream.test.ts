import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { subscribeDnseStream } from "../src/dnse";

class Wire extends EventTarget {
  readyState = 1;
  send = vi.fn<(data: string) => void>();
  close = vi.fn();
  receive(message: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  sent() {
    return this.send.mock.calls.map(([text]) => JSON.parse(text));
  }
}

it("authenticates and resubscribes on Sandbox, responds to heartbeat, and aborts the stream", () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  try {
    const first = new Wire();
    const second = new Wire();
    const connect = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const onStatus = vi.fn();
    const onMessage = vi.fn();
    const channels = [{ name: "order.STOCK.json", symbols: [] }];
    subscribeDnseStream({
      apiKey: "fixture-key",
      apiSecret: "fixture-secret",
      mode: "demo",
      channels,
      signal: abort.signal,
      connect,
      onStatus,
      onMessage,
    });

    expect(connect).toHaveBeenCalledWith("wss://ws-sb-openapi.dnse.com.vn/v1/stream?encoding=json");
    expect(first.sent()).toEqual([]);
    first.receive({ action: "welcome" });
    const auth = first.sent()[0];
    expect(auth).toEqual({
      action: "auth",
      api_key: "fixture-key",
      nonce: expect.stringMatching(/^\d{16}$/),
      timestamp: Math.floor(Date.now() / 1000),
      signature: createHmac("sha256", "fixture-secret")
        .update(`fixture-key:${auth.timestamp}:${auth.nonce}`).digest("hex"),
    });
    first.receive({ action: "auth_success" });
    expect(first.sent()[1]).toEqual({ action: "subscribe", channels });
    first.receive({ action: "subscribed" });
    expect(onStatus).toHaveBeenLastCalledWith("subscribed");
    first.receive({ action: "ping", timestamp: 123 });
    expect(first.sent()[2]).toEqual({ action: "pong", timestamp: 123 });
    const update = { T: "eo", order: { id: "712", accountNo: "0001" } };
    first.receive(update);
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(update);

    vi.advanceTimersByTime(25_000);
    expect(first.sent()[3]).toEqual({ action: "ping" });
    vi.advanceTimersByTime(50_000);
    expect(first.close).toHaveBeenCalledOnce();
    expect(onStatus).toHaveBeenLastCalledWith("reconnecting");
    vi.advanceTimersByTime(1000);
    second.receive({ action: "welcome" });
    expect(second.sent()[0].nonce).not.toEqual(auth.nonce);
    second.receive({ action: "auth_success" });
    expect(second.sent()[1]).toEqual({ action: "subscribe", channels });
    second.receive({ action: "subscribed" });
    first.receive(update);
    expect(onMessage).toHaveBeenCalledTimes(1);

    abort.abort();
    expect(second.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    second.receive(update);
    expect(onMessage).toHaveBeenCalledTimes(1);
  } finally {
    abort.abort();
    vi.useRealTimers();
  }
});
