import { describe, expect, it } from "vitest";
import { buildPositions, positionPriceIds, type PositionRowInput } from "./positions";

/**
 * Сборка размещенных позиций (Фаза 5).
 *
 * Главное, что здесь проверяется, — учет собственной доли. Она указывается
 * у позиции и образует категорию «Стейблы»; раз так, стоимость позиций
 * входит в Активы за ее вычетом, иначе те же деньги посчитались бы дважды.
 */

const BASE = {
  chain: "arbitrum",
  externalId: "0xft",
  updatedAt: "2026-07-31T03:00:00.000Z",
  walletId: "w1",
  walletLabel: null,
};

function fluidRow(
  id: string,
  quantity: string,
  coingeckoId: string | null,
  symbol = "USDC",
): PositionRowInput {
  return {
    ...BASE,
    id,
    protocol: "fluid",
    externalId: `0x${id}`,
    quantity,
    valueUsd: null,
    payload: {
      kind: "fluid_supply",
      symbol,
      fTokenSymbol: `f${symbol}`,
      coingeckoId,
      decimals: 6,
    },
  };
}

function gmRow(id: string, valueUsd: number | null): PositionRowInput {
  return {
    ...BASE,
    id,
    protocol: "gmx_v2",
    externalId: `0x${id}`,
    quantity: "1000",
    valueUsd,
    payload: {
      kind: "gmx_gm",
      marketName: "ETH/USD [ETH-USDC]",
      gmPriceUsd: 1.6,
      components: [
        { side: "long", symbol: "ETH", quantity: 0.5, valueUsd: 950 },
        { side: "short", symbol: "USDC", quantity: 650, valueUsd: 650 },
      ],
    },
  };
}

function lpRow(
  id: string,
  opts: {
    inRange?: boolean;
    fees?: number | null;
    price1?: number | null;
    /** undefined = строка старого формата, без ключа fees24h вовсе. */
    fees24h?: unknown;
  } = {},
): PositionRowInput {
  return {
    ...BASE,
    id,
    protocol: "uni_v3",
    externalId: id,
    quantity: "123456",
    valueUsd: null,
    payload: {
      kind: "univ3_lp",
      fee: 500,
      tickLower: -201000,
      tickUpper: -200000,
      inRange: opts.inRange ?? true,
      ...("fees24h" in opts ? { fees24h: opts.fees24h } : {}),
      token0: {
        symbol: "WETH",
        coingeckoId: "weth",
        quantity: 2,
        feesQuantity: opts.fees === undefined ? 0.01 : opts.fees,
      },
      token1: {
        symbol: "USDC",
        coingeckoId: opts.price1 === null ? null : "usd-coin",
        quantity: 1000,
        feesQuantity: opts.fees === undefined ? 5 : opts.fees,
      },
    },
  };
}

const PRICES = new Map<string, number>([
  ["usd-coin", 1],
  ["weth", 1900],
  ["ethereum", 1900],
]);

const marks = (
  key: string,
  ownPrincipalUsd: number | null,
  borrowedPrincipalUsd: number | null = null,
  withdrawnUsd: number | null = null,
  zone: "growth" | "yield" | "stability" | null = null,
) =>
  new Map([
    [
      key,
      {
        zone,
        ownPrincipalUsd,
        borrowedPrincipalUsd,
        withdrawnUsd,
        // Точка отсчёта уровней к разбору вложенного отношения не имеет
        entryPriceUsd: null,
      },
    ],
  ]);

describe("вложенное указывается двумя числами", () => {
  it("своя доля растет вместе со стоимостью позиции", () => {
    // Депозит Fluid: вложено 24 948 своих, заемных нет, стоит 25 243.
    // 295 — это начисленные проценты, и они ТОЖЕ свои, а не долг
    const r = buildPositions({
      rows: [fluidRow("a", "25243", "usd-coin")],
      pricesUsd: PRICES,
      marksByKey: marks("fluid:arbitrum:0xa", 24_948, 0),
    });
    const p = r.positions[0];
    expect(p.valueUsd).toBe(25_243);
    expect(p.profitUsd).toBe(295);
    expect(p.ownCurrentUsd).toBe(25_243);
    expect(p.borrowedPrincipalUsd).toBe(0);
  });

  it("доход делится между своим и заемным пропорционально вложенному", () => {
    // Вложено 10 000 своих и 30 000 заемных, стоит 44 000: доход 4 000,
    // из них своими заработана четверть
    const r = buildPositions({
      rows: [{ ...gmRow("g", 44_000) }],
      pricesUsd: PRICES,
      marksByKey: marks("gmx_v2:arbitrum:0xg", 10_000, 30_000),
    });
    const p = r.positions[0];
    expect(p.profitUsd).toBe(4_000);
    expect(p.profitPct).toBeCloseTo(10, 9);
    expect(p.ownCurrentUsd).toBe(11_000);
  });

  it("убыток тоже делится пропорционально", () => {
    const r = buildPositions({
      rows: [{ ...gmRow("g", 36_000) }],
      pricesUsd: PRICES,
      marksByKey: marks("gmx_v2:arbitrum:0xg", 10_000, 30_000),
    });
    expect(r.positions[0].profitUsd).toBe(-4_000);
    expect(r.positions[0].ownCurrentUsd).toBe(9_000);
  });

  it("вклад в Активы = стоимость минус текущая своя доля", () => {
    const r = buildPositions({
      rows: [fluidRow("a", "25243", "usd-coin")],
      pricesUsd: PRICES,
      marksByKey: marks("fluid:arbitrum:0xa", 24_948, 0),
    });
    expect(r.summary.grossUsd).toBe(25_243);
    expect(r.summary.ownUsd).toBe(25_243);
    expect(r.summary.positionsUsd).toBe(0);
    expect(r.summary.profitUsd).toBe(295);
  });
});

describe("выводы из позиции", () => {
  it("продажа части GM с переводом BTC/ETH в залог — не убыток", () => {
    // Вложено 20 800 заемных, выведено 12 000 (ушли в Growth как BTC/ETH),
    // осталось на 8 046. Без учета вывода это выглядело бы минусом 12 754
    const r = buildPositions({
      rows: [gmRow("g", 8_046)],
      pricesUsd: PRICES,
      marksByKey: marks("gmx_v2:arbitrum:0xg", 0, 20_800, 12_000),
    });
    const p = r.positions[0];
    expect(p.profitUsd).toBeCloseTo(8_046 + 12_000 - 20_800, 6);
    expect(p.withdrawnUsd).toBe(12_000);
  });

  it("без выводов формула прежняя", () => {
    const r = buildPositions({
      rows: [gmRow("g", 22_000)],
      pricesUsd: PRICES,
      marksByKey: marks("gmx_v2:arbitrum:0xg", 0, 20_800),
    });
    expect(r.positions[0].profitUsd).toBe(1_200);
    expect(r.positions[0].withdrawnUsd).toBeNull();
  });

  it("вывод не меняет текущую собственную долю", () => {
    // Доля считается от стоимости по пропорции вложенного
    const r = buildPositions({
      rows: [gmRow("g", 10_000)],
      pricesUsd: PRICES,
      marksByKey: marks("gmx_v2:arbitrum:0xg", 5_000, 5_000, 8_000),
    });
    expect(r.positions[0].ownCurrentUsd).toBe(5_000);
    expect(r.positions[0].profitUsd).toBe(8_000);
  });
});

describe("неполная разметка", () => {
  it("без заемной части доход не выводится — остаток неоднозначен", () => {
    // Это и была ошибка предыдущей версии: 295 выдавались за долг
    const r = buildPositions({
      rows: [fluidRow("a", "25243", "usd-coin")],
      pricesUsd: PRICES,
      marksByKey: marks("fluid:arbitrum:0xa", 24_948, null),
    });
    const p = r.positions[0];
    expect(p.profitUsd).toBeNull();
    // Своя доля падает обратно на вложенное: доход не распределяем
    expect(p.ownCurrentUsd).toBe(24_948);
    expect(r.summary.unmarkedCount).toBe(1);
  });

  it("совсем без разметки позиция считается целиком заемной, но помечается", () => {
    const r = buildPositions({
      rows: [fluidRow("a", "50000", "usd-coin")],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].ownPrincipalUsd).toBeNull();
    expect(r.positions[0].ownCurrentUsd).toBe(0);
    expect(r.summary.ownUsd).toBe(0);
    expect(r.summary.unmarkedCount).toBe(1);
  });

  it("ноль своих — утверждение «все заемное», а не отсутствие разметки", () => {
    const r = buildPositions({
      rows: [fluidRow("a", "50000", "usd-coin")],
      pricesUsd: PRICES,
      marksByKey: marks("fluid:arbitrum:0xa", 0, 48_000),
    });
    expect(r.positions[0].ownCurrentUsd).toBe(0);
    expect(r.positions[0].profitUsd).toBe(2_000);
    expect(r.summary.unmarkedCount).toBe(0);
  });

  it("суммарный доход неизвестен, пока размечены не все позиции", () => {
    const r = buildPositions({
      rows: [fluidRow("a", "1000", "usd-coin"), gmRow("g", 500)],
      pricesUsd: PRICES,
      marksByKey: marks("fluid:arbitrum:0xa", 900, 0),
    });
    expect(r.summary.profitUsd).toBeNull();
  });
});

describe("разметка зон", () => {
  it("по умолчанию позиция попадает в Yield", () => {
    const r = buildPositions({ rows: [gmRow("g", 100)], pricesUsd: PRICES });
    expect(r.positions[0].zone).toBe("yield");
  });

  it("разметка применяется по натуральному ключу, а не по id строки", () => {
    const row = fluidRow("a", "1000", "usd-coin");
    const r = buildPositions({
      rows: [row],
      pricesUsd: PRICES,
      marksByKey: marks("fluid:arbitrum:0xa", null, null, null, "stability"),
    });
    expect(r.positions[0].zone).toBe("stability");
    expect(r.positions[0].zoneKey).toBe("fluid:arbitrum:0xa");
  });

  it("ключ переживает пересоздание строки: id другой, ключ тот же", () => {
    const first = buildPositions({ rows: [gmRow("g", 100)], pricesUsd: PRICES });
    const again = buildPositions({
      rows: [{ ...gmRow("g", 100), id: "совсем-другой-id" }],
      pricesUsd: PRICES,
    });
    expect(again.positions[0].zoneKey).toBe(first.positions[0].zoneKey);
  });
});

describe("оценка позиций", () => {
  it("GM берет стоимость у оракула GMX, а не суммой компонентов", () => {
    // Сумма компонентов 1600, оракул дает 1550: разница — PnL трейдеров
    const r = buildPositions({
      rows: [gmRow("g", 1550)],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].valueUsd).toBe(1550);
    expect(r.summary.positionsUsd).toBe(1550);
  });

  it("GM называется рынком целиком: два ETH-пула не сливаются в «GM ETH/USD»", () => {
    const pair = gmRow("pair", 23_400);
    const single = gmRow("single", 21_000);
    const r = buildPositions({
      rows: [
        pair,
        {
          ...single,
          payload: { ...(single.payload as object), marketName: "ETH/USD [ETH-ETH]" },
        },
      ],
      pricesUsd: PRICES,
    });
    expect(r.positions.map((p) => p.title)).toEqual([
      "GM ETH/USD [ETH-USDC]",
      "GM ETH/USD [ETH-ETH]",
    ]);
    // Подзаголовок повторял бы заголовок
    expect(r.positions[0].subtitle).toBeNull();
  });

  it("GM, зачисленный внутри GMX, виден отдельной частью количества", () => {
    const row = gmRow("g", 1550);
    const r = buildPositions({
      rows: [
        {
          ...row,
          payload: {
            ...(row.payload as object),
            raw: "1000000000000000000000",
            multichainRaw: "600000000000000000000",
          },
        },
      ],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].gm).toEqual({ multichainQuantity: 600, bridged: [] });
    // Стоимость считается от всего количества, а не от кошелька
    expect(r.positions[0].valueUsd).toBe(1550);
  });

  it("GM OFT-токеном на другой сети виден отдельной частью по сети", () => {
    const row = gmRow("g", 21_067);
    const r = buildPositions({
      rows: [
        {
          ...row,
          payload: {
            ...(row.payload as object),
            raw: "26650759283000000000000",
            multichainRaw: "0",
            bridged: [{ chain: "ethereum", raw: "26650759283000000000000" }],
          },
        },
      ],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].gm).toEqual({
      multichainQuantity: 0,
      bridged: [{ chain: "ethereum", quantity: 26650.759283 }],
    });
  });

  it("строка до чтения DataStore — часть в GMX нулевая, а не ошибка", () => {
    const r = buildPositions({ rows: [gmRow("g", 1550)], pricesUsd: PRICES });
    expect(r.positions[0].gm).toEqual({ multichainQuantity: 0, bridged: [] });
  });

  it("LP оценивается суммой компонентов по текущему тику", () => {
    const r = buildPositions({
      rows: [lpRow("42")],
      pricesUsd: PRICES,
    });
    // 2 WETH * 1900 + 1000 USDC * 1
    expect(r.positions[0].valueUsd).toBe(4800);
    // Комиссии отдельной величиной: 0,01 * 1900 + 5 * 1
    expect(r.positions[0].feesUsd).toBeCloseTo(24, 6);
  });

  it("позиция вне диапазона помечается, а не считается сбоем", () => {
    const r = buildPositions({
      rows: [lpRow("42", { inRange: false })],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].inRange).toBe(false);
    expect(r.positions[0].subtitle).toContain("Вне диапазона");
  });

  it("несобранные комиссии неизвестны, если симуляция collect не удалась", () => {
    const r = buildPositions({
      rows: [lpRow("42", { fees: null })],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].feesUsd).toBeNull();
    // На стоимость самой позиции это не влияет
    expect(r.positions[0].valueUsd).toBe(4800);
  });
});

describe("комиссии за сутки", () => {
  const earned = { ok: true, token0: 0.002, token1: 3 };

  it("оценивается по обоим токенам текущей ценой", () => {
    const r = buildPositions({
      rows: [lpRow("42", { fees24h: earned })],
      pricesUsd: PRICES,
    });
    // 0,002 * 1900 + 3 * 1
    expect(r.positions[0].fees24hUsd).toBeCloseTo(6.8, 6);
    expect(r.positions[0].fees24hReason).toBeNull();
  });

  it("ноль — настоящий ответ: позиция сутки простояла вне диапазона", () => {
    const r = buildPositions({
      rows: [
        lpRow("42", {
          inRange: false,
          fees24h: { ok: true, token0: 0, token1: 0 },
        }),
      ],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].fees24hUsd).toBe(0);
    expect(r.positions[0].fees24hReason).toBeNull();
  });

  it("отказ доносит причину, а сумму оставляет неизвестной", () => {
    const r = buildPositions({
      rows: [lpRow("42", { fees24h: { ok: false, reason: "too_young" } })],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].fees24hUsd).toBeNull();
    expect(r.positions[0].fees24hReason).toBe("too_young");
  });

  it("без цены компонента сумма неизвестна целиком, а не наполовину", () => {
    const r = buildPositions({
      rows: [lpRow("42", { price1: null, fees24h: earned })],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].fees24hUsd).toBeNull();
    // Но это не отказ расчета: причины нет, цены нет
    expect(r.positions[0].fees24hReason).toBeNull();
  });

  it("строка старого формата: «еще не считалось», а не ноль и не отказ", () => {
    const r = buildPositions({ rows: [lpRow("42")], pricesUsd: PRICES });
    expect(r.positions[0].fees24hUsd).toBeNull();
    expect(r.positions[0].fees24hReason).toBeNull();
    // Остальная сборка при этом цела
    expect(r.positions[0].valueUsd).toBe(4800);
  });

  it("у не-LP позиций поля пустые, а не нулевые", () => {
    const r = buildPositions({ rows: [gmRow("g", 1550)], pricesUsd: PRICES });
    expect(r.positions[0].fees24hUsd).toBeNull();
    expect(r.positions[0].fees24hReason).toBeNull();
  });
});

describe("null-пропагация", () => {
  it("неоцененная позиция делает вклад позиций неизвестным целиком", () => {
    // Частичная сумма выглядела бы как маленькие Активы — это ложь
    const r = buildPositions({
      rows: [gmRow("g", null), fluidRow("a", "1000", "usd-coin")],
      pricesUsd: PRICES,
    });
    expect(r.summary.positionsUsd).toBeNull();
    expect(r.summary.unpricedCount).toBe(1);
  });

  it("нет цены компонента LP — нет оценки позиции, но количество остается", () => {
    const r = buildPositions({
      rows: [lpRow("42", { price1: null })],
      pricesUsd: PRICES,
    });
    expect(r.positions[0].valueUsd).toBeNull();
    expect(r.positions[0].components[1].quantity).toBe(1000);
    expect(r.positions[0].components[1].valueUsd).toBeNull();
  });

  it("пустой список позиций дает честный ноль, а не null", () => {
    const r = buildPositions({
      rows: [],
      pricesUsd: PRICES,
    });
    expect(r.summary.positionsUsd).toBe(0);
    expect(r.positions).toHaveLength(0);
  });

  it("неизвестный стейбл-депозит делает неизвестной и сверку, и вклад", () => {
    const r = buildPositions({
      rows: [fluidRow("a", "1000", null)],
      pricesUsd: PRICES,
    });
    // coingecko id нет -> цены нет -> стоимость неизвестна
    expect(r.positions[0].valueUsd).toBeNull();
    expect(r.summary.positionsUsd).toBeNull();
  });
});

describe("прочее", () => {
  it("строки чужих протоколов и без payload игнорируются", () => {
    const r = buildPositions({
      rows: [
        { ...BASE, id: "x", protocol: "aave_v3", quantity: "1", valueUsd: 1, payload: { kind: "debt" } },
        { ...BASE, id: "y", protocol: "fluid", quantity: "1", valueUsd: 1, payload: null },
      ],
      pricesUsd: PRICES,
    });
    expect(r.positions).toHaveLength(0);
  });

  it("позиции сортируются по стоимости, неоцененные — в конец", () => {
    const r = buildPositions({
      rows: [gmRow("g1", 100), gmRow("g2", null), gmRow("g3", 5000)],
      pricesUsd: PRICES,
    });
    expect(r.positions.map((p) => p.valueUsd)).toEqual([5000, 100, null]);
  });

  it("positionPriceIds не запрашивает цену GM-токена — ее не существует", () => {
    const ids = positionPriceIds([
      gmRow("g", 100),
      fluidRow("a", "1", "usd-coin"),
      lpRow("42"),
    ]);
    expect(ids).toContain("usd-coin");
    expect(ids).toContain("weth");
    expect(ids).not.toContain("gmx");
  });
});

/**
 * Pendle: PT, YT и LP. Оценка — количество × курс оракула к активу ×
 * свежая цена актива; зона без разметки — по типу токена (docs/07 §3).
 */
function pendleRow(
  id: string,
  opts: {
    tokenType?: "pt" | "yt" | "lp";
    quantity?: string;
    rateToAsset?: number | null;
    assetSymbol?: string | null;
    assetCoingeckoId?: string | null;
    heldSince?: string | null;
  } = {},
): PositionRowInput {
  const tokenType = opts.tokenType ?? "pt";
  return {
    ...BASE,
    chain: "ethereum",
    id,
    protocol: "pendle",
    externalId: `0x${id}`,
    quantity: opts.quantity ?? "10000",
    valueUsd: null,
    payload: {
      kind: "pendle",
      tokenType,
      token: `0x${id}`,
      market: "0xmarket",
      marketName: "sUSDe",
      expiry: "2026-11-26T00:00:00.000Z",
      heldSince: opts.heldSince === undefined ? "2026-09-01T00:00:00.000Z" : opts.heldSince,
      decimals: 18,
      raw: "10000000000000000000000",
      assetSymbol: opts.assetSymbol === undefined ? "USDe" : opts.assetSymbol,
      assetCoingeckoId:
        opts.assetCoingeckoId === undefined ? "ethena-usde" : opts.assetCoingeckoId,
      rateToAsset: opts.rateToAsset === undefined ? 0.995 : opts.rateToAsset,
      impliedApyPercent: 5.01,
      underlyingApyPercent: 4.2,
    },
  };
}

const PENDLE_PRICES = new Map<string, number>([
  ["ethena-usde", 1.001],
  ["staked-ether", 3000],
]);

describe("Pendle", () => {
  it("стоимость = количество × курс к активу × цена актива", () => {
    // 10 000 PT по 0,995 USDe = 9 950 USDe; USDe стоит $1,001
    const r = buildPositions({ rows: [pendleRow("pt")], pricesUsd: PENDLE_PRICES });
    const p = r.positions[0];
    expect(p.protocol).toBe("pendle");
    expect(p.valueUsd).toBeCloseTo(9_950 * 1.001, 9);
    expect(p.components).toEqual([
      { symbol: "USDe", quantity: 9_950, valueUsd: p.valueUsd, side: null },
    ]);
    expect(p.title).toBe("PT sUSDe");
    expect(p.pendle).toMatchObject({
      tokenType: "pt",
      expiry: "2026-11-26T00:00:00.000Z",
      rateToAsset: 0.995,
      impliedApyPercent: 5.01,
    });
  });

  it("дата покупки доходит до карточки; у старых строк ее нет — null", () => {
    const r = buildPositions({
      rows: [pendleRow("pt"), pendleRow("old", { heldSince: null })],
      pricesUsd: PENDLE_PRICES,
    });
    const byId = (id: string) => r.positions.find((p) => p.id === id)!.pendle!;
    expect(byId("pt").heldSince).toBe("2026-09-01T00:00:00.000Z");
    expect(byId("old").heldSince).toBeNull();
  });

  it("implied APY не выдается за ставку позиции", () => {
    // Иначе PT попал бы в сравнение «депозит дороже займа» с чужой семантикой
    const r = buildPositions({ rows: [pendleRow("pt")], pricesUsd: PENDLE_PRICES });
    expect(r.positions[0].supplyRatePercent).toBeNull();
    expect(r.positions[0].rewardsRatePercent).toBeNull();
  });

  it("PT без разметки — Stability, YT и LP — Yield", () => {
    const r = buildPositions({
      rows: [
        pendleRow("pt"),
        pendleRow("yt", { tokenType: "yt", rateToAsset: 0.005 }),
        pendleRow("lp", { tokenType: "lp", rateToAsset: 2.78 }),
      ],
      pricesUsd: PENDLE_PRICES,
    });
    const zoneOf = (t: string) =>
      r.positions.find((p) => p.pendle?.tokenType === t)?.zone;
    expect(zoneOf("pt")).toBe("stability");
    expect(zoneOf("yt")).toBe("yield");
    expect(zoneOf("lp")).toBe("yield");
  });

  it("разметка зоны побеждает умолчание PT", () => {
    // PT, купленный на заемные ради спреда, — это уже Yield
    const r = buildPositions({
      rows: [pendleRow("pt")],
      pricesUsd: PENDLE_PRICES,
      marksByKey: marks("pendle:ethereum:0xpt", 0, 9_000, null, "yield"),
    });
    expect(r.positions[0].zone).toBe("yield");
  });

  it("оракул не ответил — стоимость неизвестна, а не ноль, и позиция не теряется", () => {
    const r = buildPositions({
      rows: [pendleRow("pt", { rateToAsset: null })],
      pricesUsd: PENDLE_PRICES,
    });
    expect(r.positions).toHaveLength(1);
    expect(r.positions[0].valueUsd).toBeNull();
    expect(r.positions[0].components).toEqual([]);
    expect(r.summary.unpricedCount).toBe(1);
    expect(r.summary.positionsUsd).toBeNull();
  });

  it("нет цены актива — стоимость неизвестна; цену по похожему тикеру не берем", () => {
    const r = buildPositions({
      rows: [pendleRow("pt", { assetSymbol: "USDx", assetCoingeckoId: null })],
      pricesUsd: PENDLE_PRICES,
    });
    expect(r.positions[0].valueUsd).toBeNull();
    // Количество в активе при этом известно — его и показываем
    expect(r.positions[0].pendle?.rateToAsset).toBe(0.995);
  });

  it("погашенный YT стоит ноль — это ответ, а не «нет данных»", () => {
    const r = buildPositions({
      rows: [pendleRow("yt", { tokenType: "yt", rateToAsset: 0 })],
      pricesUsd: PENDLE_PRICES,
    });
    expect(r.positions[0].valueUsd).toBe(0);
  });

  it("у не-Pendle позиций блока pendle нет", () => {
    const r = buildPositions({
      rows: [fluidRow("a", "1", "usd-coin"), gmRow("g", 100), lpRow("42")],
      pricesUsd: PRICES,
    });
    for (const p of r.positions) expect(p.pendle).toBeNull();
  });

  it("positionPriceIds просит цену актива Pendle", () => {
    const ids = positionPriceIds([
      pendleRow("pt"),
      pendleRow("lp", { tokenType: "lp", assetCoingeckoId: "staked-ether" }),
      pendleRow("x", { assetCoingeckoId: null }),
    ]);
    expect(ids.sort()).toEqual(["ethena-usde", "staked-ether"]);
  });
});

describe("пыль GM-пулов", () => {
  it("пул дешевле $1 скрыт, но назван числом и в суммы не входит", () => {
    // Остаток после вывода из GMX: живой пример — 0,00000011 GM на $0,00000009
    const r = buildPositions({
      rows: [gmRow("big", 22_000), gmRow("dust", 0.00000009)],
      pricesUsd: PRICES,
    });

    expect(r.positions.map((p) => p.id)).toEqual(["big"]);
    expect(r.dustPositions.map((p) => p.id)).toEqual(["dust"]);
    expect(r.summary.dust.count).toBe(1);
    expect(r.summary.dust.valueUsd).toBeCloseTo(0.00000009, 12);
    // Активы и зоны считаются по тому же списку, что виден на экране
    expect(r.summary.grossUsd).toBe(22_000);
  });

  it("неоценённый пул пылью не бывает: неизвестно — не значит меньше доллара", () => {
    const r = buildPositions({ rows: [gmRow("g", null)], pricesUsd: PRICES });
    expect(r.positions).toHaveLength(1);
    expect(r.summary.dust.count).toBe(0);
    expect(r.summary.unpricedCount).toBe(1);
  });

  it("ровно доллар — уже не пыль", () => {
    const r = buildPositions({ rows: [gmRow("g", 1)], pricesUsd: PRICES });
    expect(r.positions).toHaveLength(1);
    expect(r.summary.dust.count).toBe(0);
  });

  it("правило касается только GM: дешёвый депозит Fluid остаётся на виду", () => {
    const r = buildPositions({
      rows: [fluidRow("f", "0.5", "usd-coin")],
      pricesUsd: PRICES,
    });
    expect(r.positions).toHaveLength(1);
    expect(r.positions[0].valueUsd).toBe(0.5);
    expect(r.summary.dust.count).toBe(0);
  });
});

describe("депозит стейблов на Aave", () => {
  function aaveRow(
    usedAsCollateral: boolean | null,
    supplyRatePercent: number | null = 4.2,
  ): PositionRowInput {
    return {
      ...BASE,
      id: "aave",
      protocol: "aave_v3_supply",
      externalId: "0xausdc",
      quantity: "12400",
      valueUsd: null,
      payload: {
        kind: "aave_supply",
        symbol: "USDC",
        coingeckoId: "usd-coin",
        aToken: "0xausdc",
        underlying: "0xusdc",
        decimals: 6,
        raw: "12400000000",
        supplyRatePercent,
        usedAsCollateral,
      },
    };
  }

  it("попадает в позиции: оценка по свежей цене, ставка, зона Yield", () => {
    const r = buildPositions({
      rows: [aaveRow(true)],
      pricesUsd: new Map([["usd-coin", 0.9998]]),
    });
    expect(r.positions).toHaveLength(1);
    const p = r.positions[0];
    expect(p.protocol).toBe("aave_v3_supply");
    expect(p.protocolLabel).toBe("Aave v3");
    expect(p.valueUsd).toBeCloseTo(12_400 * 0.9998, 6);
    expect(p.supplyRatePercent).toBe(4.2);
    // награды Aave не читаются — null, а не выдуманный ноль
    expect(p.rewardsRatePercent).toBeNull();
    expect(p.zone).toBe("yield");
    expect(p.zoneKey).toBe("aave_v3_supply:arbitrum:0xausdc");
    expect(p.components).toEqual([
      { symbol: "USDC", quantity: 12_400, valueUsd: p.valueUsd, side: null },
    ]);
    // входит в «Активы» так же, как любая позиция
    expect(r.summary.grossUsd).toBeCloseTo(12_400 * 0.9998, 6);
  });

  it("подпись говорит, держит ли депозит HF", () => {
    const subtitle = (used: boolean | null) =>
      buildPositions({ rows: [aaveRow(used)], pricesUsd: new Map() })
        .positions[0].subtitle;
    expect(subtitle(true)).toBe("Депозит в залоге");
    expect(subtitle(false)).toBe("Депозит, не в залоге");
    expect(subtitle(null)).toBe("Депозит");
  });

  it("цена стейбла запрашивается для оценки", () => {
    expect(positionPriceIds([aaveRow(true)])).toEqual(["usd-coin"]);
  });

  it("собственная доля образует категорию, как у Fluid", () => {
    const r = buildPositions({
      rows: [aaveRow(true)],
      pricesUsd: new Map([["usd-coin", 1]]),
      marksByKey: new Map([
        [
          "aave_v3_supply:arbitrum:0xausdc",
          {
            zone: "stability",
            ownPrincipalUsd: 12_000,
            borrowedPrincipalUsd: 0,
            withdrawnUsd: null,
            entryPriceUsd: null,
          },
        ],
      ]),
    });
    const p = r.positions[0];
    expect(p.zone).toBe("stability");
    expect(p.ownCurrentUsd).toBeCloseTo(12_400, 6);
    expect(r.summary.positionsUsd).toBeCloseTo(0, 6);
  });
});
