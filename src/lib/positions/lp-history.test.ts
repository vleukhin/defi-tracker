import { describe, expect, it } from "vitest";
import {
  buildClosedLp,
  closeAmounts,
  parseLpHistory,
  type LpHistory,
} from "./lp-history";

/**
 * Числа — с живой позиции на Base (#1104042, WETH/USDC): выведена одной
 * транзакцией, собрана другой через 19 блоков. Ровно этот случай и
 * отличает «забрано» от «выведено».
 */

const payload = {
  kind: "univ3_lp",
  poolAddress: "0xpool",
  fee: 500,
  tickLower: -199_980,
  tickUpper: -196_980,
  tick: -195_000,
  inRange: false,
  liquidity: "586285347791074",
  token0: { symbol: "WETH", decimals: 18 },
  token1: { symbol: "USDC", decimals: 6 },
};

const history: LpHistory = {
  v: 1,
  outcome: "closed",
  openedAt: "2024-11-05T16:36:03.000Z",
  openTx: "0xopen",
  deposited: {
    amount0: "51900622531021277",
    amount1: "89959537",
    liquidity: "586285347791074",
  },
  closedAt: "2024-11-05T18:15:23.000Z",
  closeTx: "0xclose",
  withdrawn: { amount0: "86121535399459500", amount1: "5911007" },
  collected: { amount0: "86215866266118476", amount1: "6100975" },
  checkedAt: "2026-12-18T10:00:00.000Z",
};

describe("closeAmounts", () => {
  it("Collect в той же транзакции — забрано равно сумме Collect", () => {
    const r = closeAmounts({
      decreases: [{ amount0: 10n, amount1: 20n, tx: "0xa" }],
      collects: [{ amount0: 11n, amount1: 23n, tx: "0xa" }],
      owedAfter: { owed0: 0n, owed1: 0n },
    });
    expect(r.withdrawn).toEqual({ amount0: "10", amount1: "20" });
    expect(r.collected).toEqual({ amount0: "11", amount1: "23" });
    expect(r.closeTx).toBe("0xa");
  });

  it("Collect позже — забранное берётся из остатка tokensOwed", () => {
    // Искать транзакцию сбора не нужно: остаток и есть то, что она заберёт
    const r = closeAmounts({
      decreases: [{ amount0: 86121535399459500n, amount1: 5911007n, tx: "0xd" }],
      collects: [],
      owedAfter: { owed0: 86215866266118476n, owed1: 6100975n },
    });
    expect(r.collected).toEqual({ amount0: "86215866266118476", amount1: "6100975" });
    expect(r.closeTx).toBe("0xd");
  });

  it("частичный Collect в блоке плюс остаток", () => {
    const r = closeAmounts({
      decreases: [{ amount0: 100n, amount1: 0n, tx: "0xd" }],
      collects: [{ amount0: 60n, amount1: 0n, tx: "0xd" }],
      owedAfter: { owed0: 45n, owed1: 2n },
    });
    expect(r.collected).toEqual({ amount0: "105", amount1: "2" });
  });

  it("NFT сожжён в блоке закрытия — остатка нет", () => {
    const r = closeAmounts({
      decreases: [{ amount0: 5n, amount1: 5n, tx: "0xb" }],
      collects: [{ amount0: 6n, amount1: 5n, tx: "0xb" }],
      owedAfter: null,
    });
    expect(r.collected).toEqual({ amount0: "6", amount1: "5" });
  });
});

describe("parseLpHistory", () => {
  it("читает то, что записал поиск", () => {
    expect(parseLpHistory(JSON.parse(JSON.stringify(history)))).toEqual(history);
  });

  it("null и мусор — null, а не исключение", () => {
    expect(parseLpHistory(null)).toBeNull();
    expect(parseLpHistory({ outcome: "maybe" })).toBeNull();
    expect(parseLpHistory("closed")).toBeNull();
  });

  it("битая сумма роняет только своё поле", () => {
    const parsed = parseLpHistory({ ...history, collected: { amount0: 1 } });
    expect(parsed?.collected).toBeNull();
    expect(parsed?.withdrawn).toEqual(history.withdrawn);
  });
});

describe("buildClosedLp", () => {
  it("история ещё не найдена — диапазон уже есть", () => {
    const lp = buildClosedLp(payload, null);
    expect(lp?.history).toBe("pending");
    expect(lp?.range?.baseSymbol).toBe("WETH");
    expect(lp?.range?.quoteSymbol).toBe("USDC");
    expect(lp?.range?.lowerPrice).toBeLessThan(lp?.range?.upperPrice ?? 0);
    expect(lp?.collected).toBeNull();
  });

  it("найдено — количества в человеческих единицах, базовый актив первым", () => {
    const lp = buildClosedLp(payload, history)!;
    expect(lp.history).toBe("found");
    expect(lp.openedAt).toBe(history.openedAt);
    expect(lp.closedAt).toBe(history.closedAt);
    expect(lp.deposited?.map((t) => t.symbol)).toEqual(["WETH", "USDC"]);
    expect(lp.deposited?.[0].quantity).toBeCloseTo(0.0519006, 6);
    expect(lp.deposited?.[1].quantity).toBeCloseTo(89.959537, 6);
    expect(lp.collected?.[0].quantity).toBeCloseTo(0.0862158, 6);
    expect(lp.collected?.[1].quantity).toBeCloseTo(6.100975, 6);
    expect(lp.liquidityChanged).toBe(false);
  });

  it("комиссии — забранное сверх выведенной ликвидности", () => {
    const lp = buildClosedLp(payload, history)!;
    expect(lp.fees?.[0].quantity).toBeCloseTo(0.0000943, 7);
    expect(lp.fees?.[1].quantity).toBeCloseTo(0.189968, 6);
  });

  it("стейбл в token0 — порядок показа переворачивается вместе с диапазоном", () => {
    const flipped = {
      ...payload,
      tickLower: 196_980,
      tickUpper: 199_980,
      tick: 198_000,
      token0: { symbol: "USDC", decimals: 6 },
      token1: { symbol: "WETH", decimals: 18 },
    };
    const lp = buildClosedLp(flipped, {
      ...history,
      collected: { amount0: "6100975", amount1: "86215866266118476" },
    })!;
    expect(lp.range?.baseSymbol).toBe("WETH");
    expect(lp.collected?.map((t) => t.symbol)).toEqual(["WETH", "USDC"]);
    expect(lp.collected?.[1].quantity).toBeCloseTo(6.100975, 6);
  });

  it("ликвидность при открытии не та, что при последнем чтении — флаг", () => {
    const lp = buildClosedLp({ ...payload, liquidity: "1" }, history)!;
    expect(lp.liquidityChanged).toBe(true);
  });

  it("NFT ушёл из кошелька — сумм закрытия нет", () => {
    const lp = buildClosedLp(payload, {
      ...history,
      outcome: "transferred",
      closedAt: null,
      withdrawn: null,
      collected: null,
    })!;
    expect(lp.history).toBe("transferred");
    expect(lp.collected).toBeNull();
    expect(lp.fees).toBeNull();
  });

  it("payload не разобрался — показывать нечего", () => {
    expect(buildClosedLp({ kind: "univ3_lp" }, history)).toBeNull();
  });
});
