import type { ClosedLpDto, TokenAmountDto } from "@/lib/api/types";
import { buildLpRange } from "./lp-range";

/**
 * История закрытой LP-позиции Uniswap v3: что хранится в
 * closed_positions.lp_history и как из этого собрать показ.
 * Чистый слой без I/O — поиск по цепочке живёт в lib/chains/uniswap-history.ts.
 *
 * СУММЫ В СЫРЫХ ЕДИНИЦАХ. uint256 в number не помещается без потери, а
 * decimals токенов уже лежат в payload той же записи. Перевод в человеческие
 * единицы — на показе, как у живой карточки.
 *
 * ЗАБРАНО = COLLECT + НЕСОБРАННЫЙ ОСТАТОК. DecreaseLiquidity не отдаёт
 * токены, а переводит их в tokensOwed позиции; забирает их Collect — часто
 * в той же транзакции, но не всегда (на живом примере — через 19 блоков).
 * Остаток tokensOwed после блока закрытия — это ровно то, что заберёт
 * следующий Collect, поэтому искать его транзакцию не нужно.
 *
 * КОМИССИИ = ЗАБРАНО − ВЫВЕДЕННАЯ ЛИКВИДНОСТЬ. Комиссии зачисляются в тот
 * же tokensOwed, отдельно их сумму событие не сообщает. Это комиссии с
 * последнего сбора: собранные раньше, по ходу жизни позиции, сюда не входят.
 */

export interface LpTokenAmounts {
  /** Сырые единицы token0 / token1, десятичной строкой. */
  amount0: string;
  amount1: string;
}

export interface LpHistory {
  v: 1;
  /**
   * «closed» — ликвидность обнулилась; «transferred» — к моменту закрытия
   * ликвидность на месте, то есть NFT ушёл из кошелька, а не был закрыт.
   */
  outcome: "closed" | "transferred";
  /** Время mint NFT (или поступления в кошелёк); null = не найдено. */
  openedAt: string | null;
  openTx: string | null;
  /** IncreaseLiquidity транзакции открытия; null = открытие не mint. */
  deposited: (LpTokenAmounts & { liquidity: string }) | null;
  /** Время блока, в котором ликвидность стала нулём. */
  closedAt: string | null;
  closeTx: string | null;
  /** DecreaseLiquidity в блоке закрытия — тело позиции. */
  withdrawn: LpTokenAmounts | null;
  /** Collect в блоке закрытия плюс остаток tokensOwed после него. */
  collected: LpTokenAmounts | null;
  /** Когда искали — для диагностики. */
  checkedAt: string;
}

/** Событие позиции в блоке закрытия. */
export interface LpEventAmounts {
  amount0: bigint;
  amount1: bigint;
  tx: string;
}

/**
 * Выведенное и забранное по событиям блока закрытия и остатку tokensOwed.
 * owedAfter = null — NFT сожжён в этом блоке: сжечь можно только пустую
 * позицию, значит остатка нет.
 */
export function closeAmounts(input: {
  decreases: LpEventAmounts[];
  collects: LpEventAmounts[];
  owedAfter: { owed0: bigint; owed1: bigint } | null;
}): { withdrawn: LpTokenAmounts; collected: LpTokenAmounts; closeTx: string | null } {
  const sum = (events: LpEventAmounts[], key: "amount0" | "amount1") =>
    events.reduce((acc, e) => acc + e[key], 0n);
  const owed0 = input.owedAfter?.owed0 ?? 0n;
  const owed1 = input.owedAfter?.owed1 ?? 0n;
  // Транзакция закрытия — та, что обнулила ликвидность, то есть последний
  // DecreaseLiquidity блока; Collect без него — запасной ответ
  const closeTx =
    input.decreases.at(-1)?.tx ?? input.collects.at(-1)?.tx ?? null;
  return {
    withdrawn: {
      amount0: sum(input.decreases, "amount0").toString(),
      amount1: sum(input.decreases, "amount1").toString(),
    },
    collected: {
      amount0: (sum(input.collects, "amount0") + owed0).toString(),
      amount1: (sum(input.collects, "amount1") + owed1).toString(),
    },
    closeTx,
  };
}

const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null =>
  v === null || typeof v === "string";

function asAmounts(v: unknown): LpTokenAmounts | null {
  const o = v as Partial<LpTokenAmounts> | null;
  if (!o || !isString(o.amount0) || !isString(o.amount1)) return null;
  return { amount0: o.amount0, amount1: o.amount1 };
}

/** jsonb из базы — данные, а не доверенный тип: битое поле даёт null. */
export function parseLpHistory(value: unknown): LpHistory | null {
  const o = value as Partial<LpHistory> | null;
  if (!o || typeof o !== "object") return null;
  if (o.outcome !== "closed" && o.outcome !== "transferred") return null;
  if (!isNullableString(o.openedAt ?? null) || !isNullableString(o.closedAt ?? null)) {
    return null;
  }
  const deposited = asAmounts(o.deposited);
  const liquidity = (o.deposited as { liquidity?: unknown } | null)?.liquidity;
  return {
    v: 1,
    outcome: o.outcome,
    openedAt: o.openedAt ?? null,
    openTx: isString(o.openTx) ? o.openTx : null,
    deposited:
      deposited && isString(liquidity) ? { ...deposited, liquidity } : null,
    closedAt: o.closedAt ?? null,
    closeTx: isString(o.closeTx) ? o.closeTx : null,
    withdrawn: asAmounts(o.withdrawn),
    collected: asAmounts(o.collected),
    checkedAt: isString(o.checkedAt) ? o.checkedAt : "",
  };
}

interface LpPayloadToken {
  symbol: string;
  decimals: number;
}

interface LpPayload {
  tickLower: number;
  tickUpper: number;
  tick: number | null;
  liquidity: string | null;
  token0: LpPayloadToken;
  token1: LpPayloadToken;
}

function asToken(v: unknown): LpPayloadToken | null {
  const t = v as Partial<LpPayloadToken> | null;
  if (!t || !isString(t.symbol) || typeof t.decimals !== "number") return null;
  return { symbol: t.symbol, decimals: t.decimals };
}

/** Снимок payload строки uni_v3 — только то, что нужно показу. */
function asLpPayload(payload: unknown): LpPayload | null {
  const p = payload as Record<string, unknown> | null;
  if (!p || typeof p !== "object") return null;
  const token0 = asToken(p.token0);
  const token1 = asToken(p.token1);
  if (
    token0 === null ||
    token1 === null ||
    typeof p.tickLower !== "number" ||
    typeof p.tickUpper !== "number"
  ) {
    return null;
  }
  return {
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    tick: typeof p.tick === "number" ? p.tick : null,
    liquidity: isString(p.liquidity) ? p.liquidity : null,
    token0,
    token1,
  };
}

/** Сырые единицы в человеческие; битая строка — null, а не ноль. */
function toQuantity(raw: string, decimals: number): number | null {
  try {
    return Number(BigInt(raw)) / 10 ** decimals;
  } catch {
    return null;
  }
}

/**
 * Пара количеств в порядке показа: базовый актив первым, как в подписи
 * диапазона («USDC за WETH» → сначала WETH).
 */
function tokenPair(
  amounts: LpTokenAmounts | null,
  payload: LpPayload,
  baseFirst: boolean,
): TokenAmountDto[] | null {
  if (amounts === null) return null;
  const q0 = toQuantity(amounts.amount0, payload.token0.decimals);
  const q1 = toQuantity(amounts.amount1, payload.token1.decimals);
  if (q0 === null || q1 === null) return null;
  const pair = [
    { symbol: payload.token0.symbol, quantity: q0 },
    { symbol: payload.token1.symbol, quantity: q1 },
  ];
  return baseFirst ? pair : pair.reverse();
}

/** Комиссии = забрано − выведенная ликвидность; отрицательное — ноль. */
function feesOf(history: LpHistory): LpTokenAmounts | null {
  const { collected, withdrawn } = history;
  if (collected === null || withdrawn === null) return null;
  try {
    const diff = (a: string, b: string) => {
      const d = BigInt(a) - BigInt(b);
      return (d > 0n ? d : 0n).toString();
    };
    return {
      amount0: diff(collected.amount0, withdrawn.amount0),
      amount1: diff(collected.amount1, withdrawn.amount1),
    };
  } catch {
    return null;
  }
}

/**
 * Показ закрытой LP-позиции из снимка payload и найденной истории.
 * null — payload не разобрался: без токенов и тиков показывать нечего.
 */
export function buildClosedLp(
  payload: unknown,
  history: LpHistory | null,
): ClosedLpDto | null {
  const lp = asLpPayload(payload);
  if (lp === null) return null;

  const range = buildLpRange({
    tickLower: lp.tickLower,
    tickUpper: lp.tickUpper,
    tick: lp.tick,
    token0: lp.token0,
    token1: lp.token1,
  });
  // Порядок показа следует ориентации диапазона: базовый актив первым
  const baseFirst = range === null || range.baseSymbol === lp.token0.symbol;

  if (history === null) {
    return {
      range,
      history: "pending",
      openedAt: null,
      closedAt: null,
      deposited: null,
      collected: null,
      fees: null,
      liquidityChanged: false,
      openTx: null,
      closeTx: null,
    };
  }

  // Ликвидность при открытии против последнего чтения: расхождение значит,
  // что позицию довносили или частично выводили, и «внесено» — не весь вклад
  const liquidityChanged =
    history.deposited !== null &&
    lp.liquidity !== null &&
    history.deposited.liquidity !== lp.liquidity;

  return {
    range,
    history: history.outcome === "closed" ? "found" : "transferred",
    openedAt: history.openedAt,
    closedAt: history.closedAt,
    deposited: tokenPair(history.deposited, lp, baseFirst),
    collected: tokenPair(history.collected, lp, baseFirst),
    fees: tokenPair(feesOf(history), lp, baseFirst),
    liquidityChanged,
    openTx: history.openTx,
    closeTx: history.closeTx,
  };
}
