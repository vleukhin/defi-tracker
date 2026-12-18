import type {
  Fees24hReason,
  PositionComponentDto,
  PositionDto,
  PositionProtocol,
  PositionsSummaryDto,
  StrategyZone,
} from "@/lib/api/types";
import { tableDate } from "@/lib/format";
import { FREE_DUST_USD } from "@/lib/portfolio/portfolio";
import { rawToQuantity } from "@/lib/portfolio/raw-amount";
import { buildLpRange } from "./lp-range";
import { POSITION_SOURCES, PROTOCOL_LABELS } from "./sources";
import { DEFAULT_POSITION_ZONE, defaultZoneForPendle } from "./zones";

/**
 * Сборка размещенных позиций (Фаза 5) — чистая функция без I/O.
 *
 * Что здесь решается и почему:
 *
 *  1. Позиции НЕ входят в три категории портфеля (решение S5.1): портфель
 *     ведется по собственным средствам, а в пулах лежат заемные. Доли и
 *     отклонения от целей остаются про свои деньги.
 *
 *  2. Позиции ВХОДЯТ в «Активы» пяти чисел. Без этого Чистая = Активы − Долг
 *     занижена ровно на размещенную заемную сумму: деньги ушли в пул, долг
 *     остался в формуле, а актива, в который они превратились, нет.
 *
 *  3. Собственная доля указывается У ПОЗИЦИИ (Фаза 6). По стратегии свои
 *     стейблы всегда распределены по позициям зон Yield и Stability, и
 *     категория «Стейблы» складывается именно из этих долей. Раз своя часть
 *     попадает в категорию, стоимость позиций входит в «Активы» за ее
 *     вычетом — иначе те же деньги посчитались бы дважды.
 *
 *     Фаза 5 угадывала эту величину, вычитая ручные записи из депозита
 *     Fluid. Допущение сломалось сразу же: собственные стейблы уехали
 *     с Fluid в CLMM-позицию (docs/07 §9.4). Теперь это данные, а не
 *     догадка, и к протоколу они не привязаны.
 *
 *     null в ownUsd = «не размечено», и это НЕ ноль: после перезаливки
 *     диапазона CLMM позиция приходит без разметки. В расчет она идет как
 *     целиком заемная, но считается отдельно (unmarkedCount) и помечается
 *     в интерфейсе — молча занижать собственные средства нельзя.
 *
 * Null-пропагация как везде в проекте: неизвестная стоимость слагаемого
 * делает неизвестной сумму. Ноль вместо «нет данных» не подставляется.
 */

/** Протоколы размещения — в отличие от aave_v3, это не залог и не долг. */
export const POSITION_PROTOCOLS: PositionProtocol[] = [...POSITION_SOURCES];

/** Payload'ы, которые пишут читатели цепочек. */
interface FluidPayload {
  kind: "fluid_supply";
  symbol: string;
  fTokenSymbol: string;
  coingeckoId: string | null;
  decimals: number;
  /** Ставки на момент чтения; необязательны — строки до Фазы 7 их не хранят. */
  supplyRatePercent?: number | null;
  rewardsRatePercent?: number | null;
}
/** Зеркало AaveSupplyPositionPayload читателя (chains/aave-supply.ts). */
interface AaveSupplyPayload {
  kind: "aave_supply";
  symbol: string;
  coingeckoId: string | null;
  decimals: number;
  /** Ставка депозита на момент чтения; null = не прочитана. */
  supplyRatePercent: number | null;
  /** Держит ли депозит health factor; null = не прочитано, не «нет». */
  usedAsCollateral: boolean | null;
}
interface GmPayload {
  kind: "gmx_gm";
  marketName: string;
  gmPriceUsd: number;
  /**
   * Сырая часть количества, лежащая в хранилище GMX (кросс-чейн покупка).
   * Необязателен: строки, записанные до её чтения, его не хранят — и это
   * «не читалось», а не «в кошельке лежит всё».
   */
  multichainRaw?: string | null;
  /** Части количества OFT-токеном на других сетях; старые строки его не хранят. */
  bridged?: { chain: string; raw: string }[] | null;
  components: {
    /** null — рынок на одном активе: компонент один, сторон у него нет. */
    side: "long" | "short" | null;
    symbol: string;
    quantity: number;
    valueUsd: number;
  }[];
}
interface UniV3Payload {
  kind: "univ3_lp";
  fee: number;
  tickLower: number;
  tickUpper: number;
  inRange: boolean;
  token0: LpToken;
  token1: LpToken;
  /** Необязателен: строки, записанные до появления таймера, его не хранят. */
  outOfRangeSince?: string | null;
  /** Текущий тик пула; необязателен по той же причине. */
  tick?: number | null;
  /** Ликвидность позиции — из нее считаются количества на границах. */
  liquidity?: string | null;
  /**
   * Комиссии за последние сутки на момент чтения. Необязателен: строки,
   * записанные до появления расчета, его не хранят — и это не «ноль
   * комиссий», а «еще не считалось».
   */
  fees24h?: Fees24hPayload | null;
}

/** Зеркало Fees24h читателя цепочки; сюда доходит уже разобранным из jsonb. */
type Fees24hPayload =
  | { ok: true; token0: number; token1: number }
  | { ok: false; reason: Fees24hReason };

interface LpToken {
  symbol: string;
  coingeckoId: string | null;
  decimals: number;
  quantity: number;
  feesQuantity: number | null;
}

/** Зеркало PendlePositionPayload читателя (chains/pendle.ts). */
interface PendlePayload {
  kind: "pendle";
  tokenType: "pt" | "yt" | "lp";
  token: string;
  market: string;
  marketName: string;
  expiry: string;
  /** Необязателен: строки, записанные до появления шкалы, его не хранят. */
  heldSince?: string | null;
  assetSymbol: string | null;
  assetCoingeckoId: string | null;
  rateToAsset: number | null;
  impliedApyPercent: number | null;
  underlyingApyPercent: number | null;
}

type PositionPayload =
  | FluidPayload
  | AaveSupplyPayload
  | GmPayload
  | UniV3Payload
  | PendlePayload;

export interface PositionRowInput {
  id: string;
  protocol: string;
  chain: string;
  externalId: string;
  /** Десятичная строка из numeric. */
  quantity: string | null;
  /** Стоимость на момент чтения; для Fluid пересчитывается по свежей цене. */
  valueUsd: number | null;
  payload: unknown;
  updatedAt: string;
  walletId: string;
  walletLabel: string | null;
}

export interface BuildPositionsInput {
  rows: PositionRowInput[];
  /** Цены по coingecko id (только кэш). */
  pricesUsd: Map<string, number>;
  /** Разметка по натуральному ключу позиции; отсутствие = умолчания. */
  marksByKey?: Map<string, PositionMark>;
}

/** Пользовательская разметка позиции. */
export interface PositionMark {
  /** null = зона не задана, берется умолчание. */
  zone: StrategyZone | null;
  /** Вложено своих; null = не размечено (не ноль). */
  ownPrincipalUsd: number | null;
  /** Вложено заемных; null = не размечено. */
  borrowedPrincipalUsd: number | null;
  /** Выведено из позиции по стоимости на момент вывода; null = ноль. */
  withdrawnUsd: number | null;
  /**
   * Точка отсчёта падения — цена базового актива рынка на момент входа
   * (docs/07 §5, §7). null = не задана, и уровни не считаются: подставлять
   * сюда цену входа «по стоимости позиции» нельзя, это разные величины.
   */
  entryPriceUsd: number | null;
  entryPriceSetAt?: string | null;
}

/**
 * Разложение позиции на свое, заемное и доход.
 *
 * Вычитанием «стоимость − свое» обойтись нельзя: остаток бывает и заемной
 * частью, и начисленными процентами, и убытком пула. На депозите Fluid
 * такой остаток целиком был доходом, а показывался как долг.
 *
 * Доход считается денежно-взвешенно, с учетом выводов:
 *
 *   доход = стоимость + выведено − вложено
 *
 * Иначе продажа части GM с переводом BTC/ETH в залог выглядела бы убытком,
 * хотя капитал не потерян, а переехал в Growth Zone.
 *
 * Доход относится на свое и заемное ПРОПОРЦИОНАЛЬНО вложенному — капитал
 * в позиции работает одинаково, чей бы он ни был.
 */
export function splitPosition(
  valueUsd: number | null,
  mark: PositionMark | undefined,
): {
  ownPrincipalUsd: number | null;
  borrowedPrincipalUsd: number | null;
  withdrawnUsd: number | null;
  ownCurrentUsd: number | null;
  profitUsd: number | null;
  profitPct: number | null;
} {
  const own = mark?.ownPrincipalUsd ?? null;
  const borrowed = mark?.borrowedPrincipalUsd ?? null;
  const withdrawn = mark?.withdrawnUsd ?? null;

  // Вложенное известно только когда размечены ОБЕ части: иначе непонятно,
  // доход перед нами или незаявленная заемная доля
  const principal = own !== null && borrowed !== null ? own + borrowed : null;

  // Отсутствие выводов — обычное состояние, поэтому null здесь равен нулю
  // (в отличие от вложенного, где null означает «не сказали»)
  const profitUsd =
    valueUsd !== null && principal !== null
      ? valueUsd + (withdrawn ?? 0) - principal
      : null;
  const profitPct =
    profitUsd !== null && principal !== null && principal > 0
      ? (profitUsd / principal) * 100
      : null;

  let ownCurrentUsd: number | null;
  if (own === null) {
    // Не размечено — считаем целиком заемной, но позиция помечена в интерфейсе
    ownCurrentUsd = 0;
  } else if (principal === null || principal === 0) {
    // Заемная часть неизвестна: доход не распределяем, берем вложенное как есть
    ownCurrentUsd = own;
  } else {
    ownCurrentUsd = valueUsd === null ? null : (valueUsd * own) / principal;
  }

  return {
    ownPrincipalUsd: own,
    borrowedPrincipalUsd: borrowed,
    withdrawnUsd: withdrawn,
    ownCurrentUsd,
    profitUsd,
    profitPct,
  };
}

/**
 * Натуральный ключ разметки позиции. Не id строки: читатель пересоздает
 * строки, а CLMM при перезаливке диапазона выдает новый tokenId.
 */
export function zoneKeyOf(row: {
  protocol: string;
  chain: string;
  externalId: string;
}): string {
  return `${row.protocol}:${row.chain}:${row.externalId}`;
}

export interface BuildPositionsResult {
  /** Позиции экрана: без пыли (см. isDustPosition). */
  positions: PositionDto[];
  /**
   * Пыль: оценена, но на экран не выходит и в суммы не входит. Отдельным
   * списком, а не выброшена: архиву закрытий (closures.ts) нужна оценка
   * КАЖДОЙ исчезнувшей строки, и пыли тоже.
   */
  dustPositions: PositionDto[];
  summary: PositionsSummaryDto;
}

/**
 * Пыль — GM-пул дешевле доллара. Порог тот же, что у свободных средств
 * (FREE_DUST_USD): одно правило «что считать пылью» на приложение.
 *
 * Откуда она берётся. После вывода из GM внутри GMX остаётся остаток
 * округления — у реального кошелька это 0,00000011 GM на $0,00000009, —
 * и с чтением мультичейн-баланса (chains/gmx.ts) он стал бы карточкой
 * на $0,00 со своими сигналами «нет точки отсчёта».
 *
 * Решение принимается здесь, после оценки, а не в читателе: кэш хранит
 * показания, а не решения, и порог можно передумать без чтения сети.
 * Неоценённая позиция пылью не бывает никогда — «меньше доллара» по
 * неизвестной стоимости было бы ровно тем NULL = 0, которого здесь нет
 * нигде. Только GM: у остальных протоколов такой хвост не возникает,
 * и правило, которое никто не просил, их не трогает.
 */
export function isDustPosition(position: PositionDto): boolean {
  return (
    position.protocol === "gmx_v2" &&
    position.valueUsd !== null &&
    position.valueUsd < FREE_DUST_USD
  );
}

const isProtocol = (p: string): p is PositionProtocol =>
  (POSITION_SOURCES as readonly string[]).includes(p);

function payloadOf(value: unknown): PositionPayload | null {
  if (value === null || typeof value !== "object") return null;
  const kind = (value as { kind?: unknown }).kind;
  if (
    kind === "fluid_supply" ||
    kind === "aave_supply" ||
    kind === "gmx_gm" ||
    kind === "univ3_lp" ||
    kind === "pendle"
  ) {
    return value as PositionPayload;
  }
  return null;
}

/** GM-токены всегда 18 знаков (chains/gmx.ts); тот модуль server-only. */
const GM_DECIMALS = 18;

/** Доля процента комиссии из fee tier Uniswap (500 => 0,05%). */
function feeLabel(fee: number): string {
  return `${(fee / 10_000).toString().replace(".", ",")}%`;
}

/** Сумма с null-пропагацией: неизвестное слагаемое — неизвестная сумма. */
function sumOrNull(values: (number | null)[]): number | null {
  let sum = 0;
  for (const v of values) {
    if (v === null) return null;
    sum += v;
  }
  return sum;
}

function buildFluid(
  row: PositionRowInput,
  payload: FluidPayload,
  prices: Map<string, number>,
  mark: PositionMark | undefined,
): PositionDto {
  const quantity = row.quantity === null ? null : Number(row.quantity);
  const price =
    payload.coingeckoId !== null ? prices.get(payload.coingeckoId) : undefined;

  // Депозит Fluid — это обычный баланс токена, поэтому оценивается по СВЕЖЕЙ
  // цене, как залог Aave. value_usd из БД остается запасным вариантом.
  const valueUsd =
    quantity !== null && price !== undefined
      ? quantity * price
      : row.valueUsd;

  return {
    id: row.id,
    protocol: "fluid",
    protocolLabel: PROTOCOL_LABELS.fluid,
    chain: row.chain,
    zone: mark?.zone ?? DEFAULT_POSITION_ZONE,
    zoneKey: zoneKeyOf(row),
    ...splitPosition(valueUsd, mark),
    // Точка отсчёта падения: разметка, а не показание читателя
    entryPriceUsd: mark?.entryPriceUsd ?? null,
    entryPriceSetAt: mark?.entryPriceSetAt ?? null,
    title: payload.fTokenSymbol,
    subtitle: `Депозит ${payload.symbol}`,
    quantity: row.quantity,
    valueUsd,
    components: [
      { symbol: payload.symbol, quantity: quantity ?? 0, valueUsd, side: null },
    ],
    feesUsd: null,
    fees24hUsd: null,
    fees24hReason: null,
    inRange: null,
    outOfRangeSince: null,
    range: null,
    // Ставка депозита — то, ради чего Fluid и держат: доход тут начисляется
    // процентом, а не переоценкой, и его сравнивают со ставкой займа
    supplyRatePercent: payload.supplyRatePercent ?? null,
    rewardsRatePercent: payload.rewardsRatePercent ?? null,
    pendle: null,
    gm: null,
    walletId: row.walletId,
    walletLabel: row.walletLabel,
    updatedAt: row.updatedAt,
  };
}

/**
 * Депозит стейблов на Aave — та же сборка, что у Fluid: оба держат обычный
 * баланс токена, доход начисляют ставкой и сравниваются со ставкой займа.
 *
 * Отличие одно и важное: тот же депозит может быть залогом, то есть держать
 * health factor. Это сказано подписью, потому что от неё зависит решение:
 * вывести депозит, который в залоге, значит двинуть HF, а не просто забрать
 * деньги. «Не прочитано» (null) подписью не притворяется ни тем, ни другим.
 */
function buildAaveSupply(
  row: PositionRowInput,
  payload: AaveSupplyPayload,
  prices: Map<string, number>,
  mark: PositionMark | undefined,
): PositionDto {
  const quantity = row.quantity === null ? null : Number(row.quantity);
  const price =
    payload.coingeckoId !== null ? prices.get(payload.coingeckoId) : undefined;

  // Депозит — обычный баланс aToken'а, поэтому оценивается по СВЕЖЕЙ цене,
  // как залог Aave и депозит Fluid. value_usd из БД — запасной вариант
  const valueUsd =
    quantity !== null && price !== undefined ? quantity * price : row.valueUsd;

  return {
    id: row.id,
    protocol: "aave_v3_supply",
    protocolLabel: PROTOCOL_LABELS.aave_v3_supply,
    chain: row.chain,
    zone: mark?.zone ?? DEFAULT_POSITION_ZONE,
    zoneKey: zoneKeyOf(row),
    ...splitPosition(valueUsd, mark),
    entryPriceUsd: mark?.entryPriceUsd ?? null,
    entryPriceSetAt: mark?.entryPriceSetAt ?? null,
    title: payload.symbol,
    subtitle:
      payload.usedAsCollateral === true
        ? "Депозит в залоге"
        : payload.usedAsCollateral === false
          ? "Депозит, не в залоге"
          : "Депозит",
    quantity: row.quantity,
    valueUsd,
    components: [
      { symbol: payload.symbol, quantity: quantity ?? 0, valueUsd, side: null },
    ],
    feesUsd: null,
    fees24hUsd: null,
    fees24hReason: null,
    inRange: null,
    outOfRangeSince: null,
    range: null,
    // Ставка депозита — то же, ради чего держат Fluid; её и сравнивают
    // со ставкой заёмных стейблов
    supplyRatePercent: payload.supplyRatePercent,
    // Награды Aave (кампании Merit) начисляются вне рынка и в
    // getReserveData не приходят: ноль здесь был бы выдумкой
    rewardsRatePercent: null,
    pendle: null,
    gm: null,
    walletId: row.walletId,
    walletLabel: row.walletLabel,
    updatedAt: row.updatedAt,
  };
}

function buildGm(
  row: PositionRowInput,
  payload: GmPayload,
  mark: PositionMark | undefined,
): PositionDto {
  // Оценка — из оракула GMX (Reader.getMarketTokenPrice): включает
  // незакрытый PnL трейдеров, чего сумма компонентов не показывает
  const valueUsd = row.valueUsd;
  const components: PositionComponentDto[] = payload.components.map((c) => ({
    symbol: c.symbol,
    quantity: c.quantity,
    valueUsd: c.valueUsd,
    side: c.side,
  }));
  // Часть количества, лежащая внутри GMX. Ноль и «не читалось» здесь
  // различать нечем и незачем: карточка говорит только о положительной
  // части, а её у старых строк просто нет
  const multichainQuantity = Number(
    rawToQuantity(payload.multichainRaw ?? null, GM_DECIMALS),
  );
  return {
    id: row.id,
    protocol: "gmx_v2",
    protocolLabel: PROTOCOL_LABELS.gmx_v2,
    chain: row.chain,
    zone: mark?.zone ?? DEFAULT_POSITION_ZONE,
    zoneKey: zoneKeyOf(row),
    ...splitPosition(valueUsd, mark),
    // Точка отсчёта падения: разметка, а не показание читателя
    entryPriceUsd: mark?.entryPriceUsd ?? null,
    entryPriceSetAt: mark?.entryPriceSetAt ?? null,
    // Имя рынка целиком, как его пишет GMX: «ETH/USD» — лишь индекс, который
    // торгуют трейдеры, а состав пула — в скобках. Без скобок ETH/USD
    // [ETH-ETH] и ETH/USD [ETH-USDC] неотличимы, а у одноактивного пула
    // «/USD» ещё и обещает доллары, которых в нём нет. Короче, одним
    // составом («GM ETH-ETH»), нельзя: при одинаковом составе бывают разные
    // индексы — BTC/USD [USDG-USDG] и ETH/USD [USDG-USDG]
    title: `GM ${payload.marketName}`,
    // Подзаголовок повторял бы заголовок: история закрытых показывает оба
    subtitle: null,
    quantity: row.quantity,
    valueUsd,
    components,
    feesUsd: null,
    fees24hUsd: null,
    fees24hReason: null,
    inRange: null,
    outOfRangeSince: null,
    range: null,
    // Пул не начисляет процент: доход GM считается переоценкой стоимости
    supplyRatePercent: null,
    rewardsRatePercent: null,
    pendle: null,
    gm: {
      multichainQuantity,
      bridged: (payload.bridged ?? []).map((h) => ({
        chain: h.chain,
        quantity: Number(rawToQuantity(h.raw, GM_DECIMALS)),
      })),
    },
    walletId: row.walletId,
    walletLabel: row.walletLabel,
    updatedAt: row.updatedAt,
  };
}

function buildLp(
  row: PositionRowInput,
  payload: UniV3Payload,
  prices: Map<string, number>,
  mark: PositionMark | undefined,
): PositionDto {
  const priceOf = (t: LpToken) =>
    t.coingeckoId !== null ? (prices.get(t.coingeckoId) ?? null) : null;

  const tokens = [payload.token0, payload.token1];
  const components: PositionComponentDto[] = tokens.map((t) => {
    const price = priceOf(t);
    return {
      symbol: t.symbol,
      quantity: t.quantity,
      valueUsd: price === null ? null : t.quantity * price,
      side: null,
    };
  });

  // Стоимость LP = сумма компонентов по текущему тику: другого источника
  // цены у позиции нет, и это ровно то, что вернет вывод ликвидности
  const valueUsd = sumOrNull(components.map((c) => c.valueUsd));

  const feesUsd = sumOrNull(
    tokens.map((t) => {
      if (t.feesQuantity === null) return null; // симуляция collect не удалась
      const price = priceOf(t);
      return price === null ? null : t.feesQuantity * price;
    }),
  );

  // Комиссии за сутки оцениваются СЕГОДНЯШНЕЙ ценой, и это осознанно: токены
  // никуда не делись, они лежат в позиции. Цена вчерашнего момента отвечала бы
  // на другой вопрос — «сколько это стоило тогда»
  const fees24h = payload.fees24h ?? null;
  const fees24hUsd =
    fees24h === null || !fees24h.ok
      ? null
      : sumOrNull([
          { q: fees24h.token0, t: payload.token0 },
          { q: fees24h.token1, t: payload.token1 },
        ].map(({ q, t }) => {
          const price = priceOf(t);
          return price === null ? null : q * price;
        }));

  return {
    id: row.id,
    protocol: "uni_v3",
    protocolLabel: PROTOCOL_LABELS.uni_v3,
    chain: row.chain,
    zone: mark?.zone ?? DEFAULT_POSITION_ZONE,
    zoneKey: zoneKeyOf(row),
    ...splitPosition(valueUsd, mark),
    // Точка отсчёта падения: разметка, а не показание читателя
    entryPriceUsd: mark?.entryPriceUsd ?? null,
    entryPriceSetAt: mark?.entryPriceSetAt ?? null,
    title: `${payload.token0.symbol}/${payload.token1.symbol} ${feeLabel(payload.fee)}`,
    subtitle: payload.inRange
      ? `Тики ${payload.tickLower}…${payload.tickUpper}`
      : "Вне диапазона — позиция целиком в одном активе",
    quantity: row.quantity,
    valueUsd,
    components,
    feesUsd,
    fees24hUsd,
    // Причина нужна и когда поля нет вовсе: «еще не считалось» — это тоже
    // ответ, и на карточке он должен отличаться от «не прочитано»
    fees24hReason: fees24h === null ? null : fees24h.ok ? null : fees24h.reason,
    inRange: payload.inRange,
    // В диапазоне таймер не идет: момент выхода сбрасывается читателем
    outOfRangeSince: payload.inRange ? null : (payload.outOfRangeSince ?? null),
    range: buildLpRange({
      tickLower: payload.tickLower,
      tickUpper: payload.tickUpper,
      tick: payload.tick ?? null,
      liquidity: payload.liquidity ?? row.quantity,
      token0: payload.token0,
      token1: payload.token1,
    }),
    // У LP дохода-процента нет: он складывается из комиссий и переоценки
    supplyRatePercent: null,
    rewardsRatePercent: null,
    pendle: null,
    gm: null,
    walletId: row.walletId,
    walletLabel: row.walletLabel,
    updatedAt: row.updatedAt,
  };
}

const PENDLE_TOKEN_LABEL: Record<PendlePayload["tokenType"], string> = {
  pt: "PT",
  yt: "YT",
  lp: "LP",
};

function buildPendle(
  row: PositionRowInput,
  payload: PendlePayload,
  prices: Map<string, number>,
  mark: PositionMark | undefined,
): PositionDto {
  const quantity = row.quantity === null ? null : Number(row.quantity);
  const price =
    payload.assetCoingeckoId !== null
      ? (prices.get(payload.assetCoingeckoId) ?? null)
      : null;

  // Позиция в единицах базового актива: курс оракула на момент чтения.
  // Оценка — по СВЕЖЕЙ цене актива: курс к активу меняется медленно
  // (к погашению PT сходится к 1), а цена актива — с рынком
  const assetQuantity =
    quantity !== null && payload.rateToAsset !== null
      ? quantity * payload.rateToAsset
      : null;
  const valueUsd =
    assetQuantity !== null && price !== null ? assetQuantity * price : null;

  const kind = PENDLE_TOKEN_LABEL[payload.tokenType];
  return {
    id: row.id,
    protocol: "pendle",
    protocolLabel: PROTOCOL_LABELS.pendle,
    chain: row.chain,
    // По стратегии PT — инструмент Stability, YT и LP — Yield (docs/07 §3)
    zone: mark?.zone ?? defaultZoneForPendle(payload.tokenType),
    zoneKey: zoneKeyOf(row),
    ...splitPosition(valueUsd, mark),
    entryPriceUsd: mark?.entryPriceUsd ?? null,
    entryPriceSetAt: mark?.entryPriceSetAt ?? null,
    title: `${kind} ${payload.marketName}`,
    subtitle: `Погашение ${tableDate(payload.expiry)}`,
    quantity: row.quantity,
    valueUsd,
    // Составляющая — актив, в который позиция превратится: для PT это
    // и есть ответ на вопрос «что я получу к погашению»
    components:
      payload.assetSymbol !== null && assetQuantity !== null
        ? [
            {
              symbol: payload.assetSymbol,
              quantity: assetQuantity,
              valueUsd,
              side: null,
            },
          ]
        : [],
    feesUsd: null,
    fees24hUsd: null,
    fees24hReason: null,
    inRange: null,
    outOfRangeSince: null,
    range: null,
    // implied APY — доходность рынка для нового покупателя, а не ставка
    // этой позиции; в сравнение со ставкой займа ее не подаем
    supplyRatePercent: null,
    rewardsRatePercent: null,
    gm: null,
    pendle: {
      tokenType: payload.tokenType,
      marketName: payload.marketName,
      expiry: payload.expiry,
      heldSince: payload.heldSince ?? null,
      assetSymbol: payload.assetSymbol,
      rateToAsset: payload.rateToAsset,
      impliedApyPercent: payload.impliedApyPercent,
      underlyingApyPercent: payload.underlyingApyPercent,
    },
    walletId: row.walletId,
    walletLabel: row.walletLabel,
    updatedAt: row.updatedAt,
  };
}

/**
 * coingecko id, нужные для оценки позиций.
 *
 * GM-пулы сюда не попадают: их стоимость приходит от оракула GMX и лежит
 * в value_usd — цена CoinGecko для GM-токена не существует в принципе.
 */
export function positionPriceIds(rows: PositionRowInput[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    const payload = payloadOf(row.payload);
    if (payload === null) continue;
    if (payload.kind === "fluid_supply" || payload.kind === "aave_supply") {
      if (payload.coingeckoId) ids.push(payload.coingeckoId);
    } else if (payload.kind === "univ3_lp") {
      for (const t of [payload.token0, payload.token1]) {
        if (t.coingeckoId) ids.push(t.coingeckoId);
      }
    } else if (payload.kind === "pendle") {
      if (payload.assetCoingeckoId) ids.push(payload.assetCoingeckoId);
    }
  }
  return [...new Set(ids)];
}

export function buildPositions(
  input: BuildPositionsInput,
): BuildPositionsResult {
  const positions: PositionDto[] = [];
  const dustPositions: PositionDto[] = [];
  const values: (number | null)[] = [];

  for (const row of input.rows) {
    if (!isProtocol(row.protocol)) continue;
    const payload = payloadOf(row.payload);
    if (payload === null) continue;

    const mark = input.marksByKey?.get(zoneKeyOf(row));

    const dto =
      payload.kind === "fluid_supply"
        ? buildFluid(row, payload, input.pricesUsd, mark)
        : payload.kind === "aave_supply"
          ? buildAaveSupply(row, payload, input.pricesUsd, mark)
          : payload.kind === "gmx_gm"
            ? buildGm(row, payload, mark)
            : payload.kind === "univ3_lp"
              ? buildLp(row, payload, input.pricesUsd, mark)
              : buildPendle(row, payload, input.pricesUsd, mark);

    // Пыль в суммы не входит — как у свободных средств: иначе «Активы»
    // и зоны разошлись бы с тем, что на экране, на её стоимость
    if (isDustPosition(dto)) {
      dustPositions.push(dto);
      continue;
    }
    positions.push(dto);
    values.push(dto.valueUsd);
  }

  // Крупные позиции сверху; неоцененные — в конец, но не теряются
  positions.sort(
    (a, b) =>
      (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || a.title.localeCompare(b.title),
  );

  const grossUsd = sumOrNull(values);
  // Неразмеченная позиция считается целиком заемной — решение принято
  // осознанно: иначе до первой разметки дашборд был бы пустым. Ее видно
  // по unmarkedCount и по пометке на карточке.
  const ownUsd = positions.reduce((s, p) => s + (p.ownCurrentUsd ?? 0), 0);
  // Доход по портфелю позиций известен, только если размечены все:
  // частичная сумма выглядела бы как маленький доход, а это ложь
  const profitUsd = sumOrNull(positions.map((p) => p.profitUsd));

  return {
    positions,
    dustPositions,
    summary: {
      // Вклад в Активы = стоимость позиций минус своя доля внутри них:
      // та уже посчитана категорией «Стейблы»
      positionsUsd: grossUsd === null ? null : grossUsd - ownUsd,
      grossUsd,
      ownUsd,
      profitUsd,
      unpricedCount: positions.filter((p) => p.valueUsd === null).length,
      unmarkedCount: positions.filter(
        (p) => p.ownPrincipalUsd === null || p.borrowedPrincipalUsd === null,
      ).length,
      dust: {
        count: dustPositions.length,
        valueUsd: dustPositions.reduce((s, p) => s + (p.valueUsd ?? 0), 0),
      },
    },
  };
}
