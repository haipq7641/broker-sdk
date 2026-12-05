import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { parseDnseEvent, subscribeDnseAccountEvents } from "../src/dnse-events";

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

// The shapes DNSE documents for `order.STOCK.json` and `position.STOCK.json` (Trading Data WebSocket): a bare payload, no `T`, no `action`.
const order = (over: Record<string, unknown> = {}) => ({
  id: "596", side: "NB", accountNo: "0001", symbol: "FPT", orderType: "LO", price: 94000, priceSecure: 94000, averagePrice: 94000,
  quantity: 200, fillQuantity: 100, canceledQuantity: 0, leaveQuantity: 100, orderStatus: "PartiallyFilled", loanPackageId: 1775,
  marketType: "STOCK", orderCategory: "NORMAL", transDate: "2026-04-06T00:00:00Z", createdDate: "2026-04-13T04:24:05.274Z",
  modifiedDate: "2026-04-13T04:28:27.749Z", ...over,
});
const position = (over: Record<string, unknown> = {}) => ({
  id: 8426, accountNo: "0001", symbol: "FPT", status: "OPEN", loanPackageId: 5757, side: "NB", accumulateQuantity: 300, tradeQuantity: 100,
  closedQuantity: 0, costPrice: 93000.5, marketPrice: 94000, breakEvenPrice: 93100, openQuantity: 300, overNightQuantity: null,
  averageClosePrice: 0, marketType: "STOCK", createdDate: "2026-04-13T04:24:05.274Z", modifiedDate: "2026-04-13T04:28:27.749Z", ...over,
});

it("subscribes the order and position channels with the Account's own key and delivers typed events", () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  try {
    const wire = new Wire();
    const onStatus = vi.fn();
    const onEvent = vi.fn();
    subscribeDnseAccountEvents({
      credentials: { apiKey: "account-key", apiSecret: "account-secret" },
      mode: "demo",
      signal: abort.signal,
      connect: vi.fn().mockReturnValue(wire),
      onStatus,
      onEvent,
    });
    wire.receive({ action: "welcome" });
    const auth = wire.sent()[0];
    expect(auth).toMatchObject({
      action: "auth",
      api_key: "account-key",
      signature: createHmac("sha256", "account-secret").update(`account-key:${auth.timestamp}:${auth.nonce}`).digest("hex"),
    });
    wire.receive({ action: "auth_success" });
    expect(wire.sent()[1]).toEqual({
      action: "subscribe",
      channels: [{ name: "order.STOCK.json", symbols: [] }, { name: "position.STOCK.json", symbols: [] }],
    });
    wire.receive({ action: "subscribed" });
    expect(onStatus).toHaveBeenLastCalledWith("subscribed");

    wire.receive(order());
    expect(onEvent).toHaveBeenLastCalledWith({
      kind: "order",
      order: {
        id: "596", accountNo: "0001", symbol: "FPT", side: "NB", orderType: "LO", price: 94000, quantity: 200, loanPackageId: 1775,
        status: "partially_filled", rawStatus: "PartiallyFilled", filledQuantity: 100, leaveQuantity: 100, canceledQuantity: 0,
        averagePrice: 94000, transDate: "2026-04-06T00:00:00Z", createdAt: "2026-04-13T04:24:05.274Z", modifiedAt: "2026-04-13T04:28:27.749Z",
      },
    });
    // A numeric id arrives as the same string a string id would.
    wire.receive(order({ id: 597, orderStatus: "Filled", fillQuantity: 200, leaveQuantity: 0 }));
    expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "order", order: expect.objectContaining({ id: "597", status: "filled" }) }));
    wire.receive(position());
    expect(onEvent).toHaveBeenLastCalledWith({
      kind: "position",
      position: {
        id: "8426", accountNo: "0001", symbol: "FPT", side: "NB", status: "OPEN", openQuantity: 300, costPrice: 93000.5, marketPrice: 94000,
        modifiedAt: "2026-04-13T04:28:27.749Z",
      },
    });

    const delivered = onEvent.mock.calls.length;
    // Not this slice: conditional (STOP, OCO) orders, derivatives and anything else on the wire.
    wire.receive(order({ orderCategory: "STOP", orderStatus: "Activated", id: "dc3qr7q3l9js73f7o500" }));
    wire.receive(order({ marketType: "DERIVATIVE", symbol: "41I1G5000" }));
    wire.receive(position({ marketType: "DERIVATIVE" }));
    wire.receive({ T: "b", symbol: "FPT" });
    expect(onEvent).toHaveBeenCalledTimes(delivered);

    // An event that claims to be an order or a position but does not decode asks the caller to read REST again.
    wire.receive(order({ quantity: "many" }));
    expect(onEvent).toHaveBeenLastCalledWith({ kind: "unparsed" });
    wire.receive(position({ openQuantity: -1 }));
    expect(onEvent).toHaveBeenLastCalledWith({ kind: "unparsed" });
  } finally {
    abort.abort();
    vi.useRealTimers();
  }
});

it("parses an order of any subaccount the key owns, so the caller can scope by accountNo", () => {
  expect(parseDnseEvent(order({ accountNo: "0002", id: "596" }))).toMatchObject({ kind: "order", order: { accountNo: "0002", id: "596" } });
  expect(parseDnseEvent(order({ accountNo: undefined }))).toEqual({ kind: "unparsed" });
});
