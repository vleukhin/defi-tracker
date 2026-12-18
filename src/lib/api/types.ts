/**
 * Типы ответов API для клиентских компонентов.
 * Зеркалят route handlers (src/app/api/*) и движок портфеля
 * (src/lib/portfolio/portfolio.ts) — camelCase, количества строками.
 */

export type PortfolioCategory = "btc" | "eth" | "stable";

/**
 * Происхождение свободных средств на кошельке: свои или заемные.
 *
 * ОТСУТСТВИЕ метки (null) — третье состояние, «не размечено», и это не
 * синоним own. Неразмеченный баланс считается своим (деньги на кошельке
 * по умолчанию ваши, заемные там — транзит между займом и размещением),
 * но выводится отдельным числом и помечается на экране.
 *
 * Расхождение с трактовкой позиций (там «не размечено» идет в заемные)
 * намеренное: позиция по стратегии создается на заемные, а баланс кошелька
 * не создается вовсе — он просто остаток.
 */
export type FundsMark = "own" | "borrowed";

/**
 * Почему не посчитались комиссии LP за сутки.
 *
 * Живет здесь, а не рядом с читателем цепочки: значение проходит весь путь
 * от payload до карточки, а этот файл — единственный, который видят и сервер,
 * и клиент (у читателей цепочек стоит server-only). Код, а не готовая фраза:
 * текст в базе заморозил бы формулировку, подписи собираются на экране.
 */
export type Fees24hReason =
  | "no_archive"
  | "too_young"
  | "liquidity_changed"
  | "tick_uninitialized"
  | "implausible";

export interface WalletDto {
  id: string;
  address: string;
  label: string | null;
  lastRefreshedAt: string | null;
  createdAt?: string;
}

export interface CollateralDetailDto {
  walletId: string;
  walletLabel: string | null;
  chain: string;
  symbol: string;
  /** Десятичная строка — не гонять через float. */
  quantity: string;
  priceUsd: number | null;
  valueUsd: number;
  priceStale: boolean;
}

export interface ManualEntryDto {
  id: string;
  label: string;
  amount: string;
  valueUsd: number;
}

/**
 * Блок леджера в строке портфеля (Фаза 2, S2.2). Null-safe: без сделок
 * средняя и unrealized равны null («нет данных о цене покупки»), не нулям.
 */
export interface PortfolioRowLedgerDto {
  /** null — покупок еще не было. */
  avgPriceUsd: number | null;
  /** ledgerQty × (текущая цена − средняя); null без средней или цены. */
  unrealizedPnlUsd: number | null;
  /** (текущая / средняя − 1) × 100; null без средней или цены. */
  unrealizedPnlPct: number | null;
  /** Суммарный realized P/L по продажам (0 — честный ноль без продаж). */
  realizedPnlUsd: number;
  /** Количество по леджеру в единицах категории. */
  ledgerQty: number;
  /**
   * Мягкое предупреждение о расхождении леджера с фактом (залог + ручные,
   * >1%); diff = ledgerQty − actualQty. null — нет сделок / нет факта /
   * расхождение в пределах порога. Никогда не блокирует отображение.
   */
  discrepancy: { ledgerQty: number; actualQty: number; diff: number } | null;
  /** Oversell и прочие аномалии реплея. */
  warnings: string[];
}

export interface PortfolioRowDto {
  category: PortfolioCategory;
  label: string;
  /** Единица количества: BTC, ETH или USD. */
  unit: string;
  /**
   * СЧЕТЧИК МОНЕТ категории — главная метрика стратегии (docs/07 §4):
   * сумма количеств токенов по номиналу (1 wstETH = 1 ETH), у стейблов —
   * доллары. От цен не зависит и поэтому не бывает неизвестным.
   */
  amountCoins: number;
  /**
   * Долларовый ЭКВИВАЛЕНТ: стоимость / цена категории. Дрейфует вместе
   * с ценами — главной метрикой не является, нужен долевой арифметике
   * (amountToBalance). null = нет цены категории, эквивалент не выводится.
   */
  amount: number | null;
  amountUsd: number;
  price: number | null;
  priceStale: boolean;
  percent: number;
  targetPercent: number | null;
  percentDiff: number | null;
  /** В единицах категории: минус — продать, плюс — купить. */
  amountToBalance: number | null;
  breakdown: { collateralUsd: number; manualUsd: number; freeUsd: number };
  collateralDetail: CollateralDetailDto[];
  manualEntries: ManualEntryDto[];
  /** Свободные средства категории: свои, неразмеченные И заемные. */
  freeBalances: FreeBalanceDto[];
  warnings: string[];
  ledger: PortfolioRowLedgerDto;
}

/**
 * Свободный баланс на кошельке: не в залоге и не в позиции.
 *
 * Заемные остаются в списке с countedInCategory: false — их видно, но
 * в стоимость категории они не входят. Прятать их было бы хуже: сумма
 * на экране не сошлась бы с тем, что пользователь видит в кошельке.
 */
export interface FreeBalanceDto {
  /** `${walletId}:${chain}:${token}` — им же адресуется PUT разметки. */
  key: string;
  walletId: string;
  walletLabel: string | null;
  chain: string;
  /** 'native' или lowercase-адрес контракта. */
  token: string;
  symbol: string;
  quantity: string;
  priceUsd: number | null;
  valueUsd: number;
  priceStale: boolean;
  /** null = не размечено (считается своим, но помечается). */
  funds: FundsMark | null;
  countedInCategory: boolean;
  /** Момент чтения баланса — не путать со свежестью цены. */
  updatedAt: string;
}

/**
 * Связка пяти чисел (Фаза 4, S4.2): Активы · Долг · Чистая · Внесено · Прибыль.
 *
 * Методика (утверждена): Чистая = Активы − Долг; Прибыль = Чистая − Внесено.
 * «Внесено» — только собственные деньги, заведенные извне (журнал deposits).
 *
 * Null-семантика честная: если долг ни разу не прочитан (кошельки есть,
 * а строк aave_account_health нет) — debtUsd = null, и netUsd/profitUsd
 * каскадно null. «Нет данных о долге» НИКОГДА не выдается за «долга нет».
 * Без кошельков on-chain долга быть не может — debtUsd = 0.
 */
export interface PortfolioOverviewDto {
  /**
   * Активы = портфель + размещенные позиции (Фаза 5).
   *
   * До Фазы 5 здесь был только итог портфеля, и это занижало Чистую: заемные
   * деньги, ушедшие в пулы и на Fluid, из Активов выпадали, а Долг вычитался
   * целиком. null = стоимость части позиций неизвестна.
   */
  assetsUsd: number | null;
  /** Итог трех категорий — только собственные средства (S5.1: пулы сюда не входят). */
  portfolioUsd: number;
  /** Размещенные позиции с неттингом Fluid; null = оценка части позиций неизвестна. */
  positionsUsd: number | null;
  /**
   * Свободные заемные средства на кошельках. В portfolioUsd не входят
   * (категории — про собственные деньги), в assetsUsd входят: иначе Долг
   * вычитался бы целиком, а занятые и еще не размещенные деньги в Активах
   * не значились бы.
   */
  freeBorrowedUsd: number;
  /** Долг по оракулу Aave (getUserAccountData); null = ни разу не прочитан. */
  debtUsd: number | null;
  netUsd: number | null;
  /** Подписанная сумма журнала deposits (вывод собственных средств — минус). */
  depositedUsd: number;
  profitUsd: number | null;
}

export interface PortfolioDto {
  totalUsd: number;
  overview: PortfolioOverviewDto;
  rows: PortfolioRowDto[];
  targetSumPct: number;
  freshness: {
    oldestPriceAt: string | null;
    oldestCollateralAt: string | null;
    anyPriceStale: boolean;
  };
  chains: { chain: string; ok: boolean; error?: string; checkedAt: string }[];
  /** Статус последнего чтения свободных балансов (source = erc20). */
  freeChains: {
    chain: string;
    ok: boolean;
    error?: string;
    checkedAt: string;
  }[];
  /** Свод по свободным средствам — отдельно от раскладки по категориям. */
  freeSummary: {
    /** Свои и неразмеченные: то, что вошло в категории. */
    ownUsd: number;
    /** Заемные: в категории не вошли, в Активы вошли. */
    borrowedUsd: number;
    unmarkedCount: number;
    /** Пыль ниже порога: скрыта из списков, но названа числом. */
    dust: { count: number; valueUsd: number };
    /** Токены вне трех категорий: только количества, без оценки. */
    other: {
      walletId: string;
      walletLabel: string | null;
      chain: string;
      symbol: string;
      quantity: string;
    }[];
  };
  wallets: WalletDto[];
  /**
   * Разрез по зонам, позиции и стоимость заёмных стейблов.
   *
   * Едут здесь, а не отдельным ответом: движок считает их тем же проходом,
   * что и категории (см. lib/portfolio/load), и раньше они просто
   * выбрасывались, а экран запрашивал ровно тот же расчёт вторым запросом
   * в /api/zones. Один капитал в двух разрезах — и один ответ.
   *
   * Отдельный /api/zones остаётся: им пользуется экран «Долг», которому
   * категории не нужны.
   */
  zones: ZonesSummaryDto;
  positions: PositionDto[];
  positionsSummary: PositionsSummaryDto;
  stableBorrow: StableBorrowRateDto;
}

export interface RefreshResponseDto {
  results: {
    walletId: string;
    debounced: boolean;
    /** null у debounced-кошельков. */
    chains:
      | {
          chain: string;
          ok: boolean;
          error?: string;
          reservesRead: number;
          reservesFailed: number;
        }[]
      | null;
  }[];
  prices: { requested: number; priced: number; stale: number };
  refreshedAt: string;
}

export interface TargetsResponseDto {
  targets: { category: PortfolioCategory; targetPct: number }[];
  sumPct: number;
  warning: string | null;
}

export interface ManualListDto {
  entries: {
    id: string;
    category: PortfolioCategory;
    label: string;
    amount: string;
    createdAt: string;
  }[];
}

export interface WalletsResponseDto {
  wallets: WalletDto[];
}

// --- Фаза 2: журнал сделок ---

export interface TradeDto {
  id: string;
  category: PortfolioCategory;
  side: "buy" | "sell";
  /** Количество в единицах категории, десятичной строкой (точность numeric). */
  quantity: string;
  /** Цена за единицу в USD на момент сделки, строкой. */
  priceUsd: string;
  tradedAt: string;
  note: string | null;
  createdAt: string;
}

/** Итог реплея леджера по категории (GET /api/trades). */
export interface LedgerSummaryDto {
  ledgerQty: number;
  /** null — покупок еще не было. */
  avgPriceUsd: number | null;
  realizedPnlUsd: number;
  warnings: string[];
  /** Число сделок — отличает пустой леджер от «все продано». */
  tradeCount: number;
}

/** Постраничная навигация списка сделок. */
export interface PageInfoDto {
  /** Текущая страница, 1-based. */
  page: number;
  pageSize: number;
  /** Всего сделок, подходящих под фильтр (не всего в леджере). */
  total: number;
  totalPages: number;
}

/**
 * GET /api/trades[?category=&from=&to=&q=&page=&pageSize=]:
 * сделки новыми вперед (traded_at desc), постранично.
 *
 * summary ВСЕГДА по всем сделкам всех трех категорий и не зависит от
 * фильтров и страницы: средняя цена — свойство всего леджера.
 */
export interface TradesResponseDto {
  trades: TradeDto[];
  summary: Record<PortfolioCategory, LedgerSummaryDto>;
  page: PageInfoDto;
}

/** POST /api/trades (201) и PUT /api/trades/{id} (200). */
export interface TradeResponseDto {
  trade: TradeDto;
}

// --- Фаза 3: снепшоты и история ---

/** Состав снепшота: ровно три строки, по одной на категорию. */
/**
 * Сырые количества монет на дату — то, что нельзя восстановить задним числом.
 * Доллары пересчитываются из исторической цены, количество BTC — нет.
 */
export interface SnapshotCompositionDto {
  collateral: { symbol: string; chain: string; quantity: string }[];
  manual: { label: string; amount: string }[];
  /**
   * Свободные средства на кошельках (Фаза 7). Поле необязательное: точки,
   * снятые до чтения балансов, о них не знали, и пустой массив в них означал
   * бы «свободных не было» вместо «мы их не видели».
   */
  free?: {
    symbol: string;
    chain: string;
    quantity: string;
    funds: FundsMark | null;
  }[];
}

export interface SnapshotItemDto {
  category: PortfolioCategory;
  /**
   * Долларовый ЭКВИВАЛЕНТ в единицах категории: стоимость, делённая на цену
   * категории. Зависит от цен и поэтому дрейфует сам по себе — главной
   * метрикой не является, счётчик монет выводится из composition ниже
   * (`coinCount`). Остаётся как оценка стоимости в монетах категории.
   *
   * null = цены категории на момент съема не было, эквивалент не выводится.
   */
  quantity: number | null;
  /**
   * Сырой состав: количества монет, не зависящие от наличия цен. Из него
   * выводится счётчик монет категории (`coinCount`) — главная метрика
   * стратегии, в отличие от `quantity` выше.
   *
   * null = состава в точке нет (снята до того, как его начали писать).
   * Именно null, а не пустой состав: «не записали» и «монет не было» —
   * разные вещи, и на графике накопления разница принципиальная.
   */
  composition: SnapshotCompositionDto | null;
  /** Цена категории на момент съема; null — цены не было. */
  priceUsd: number | null;
  valueUsd: number;
  percent: number;
  /** Разбивка «залог / вручную» (S3.1). */
  collateralUsd: number;
  manualUsd: number;
  /** Свободные средства категории (Фаза 7); заемные сюда не входят. */
  freeUsd: number;
}

export interface SnapshotDto {
  id: string;
  /** Календарный день UTC, YYYY-MM-DD — ключ идемпотентности. */
  takenOn: string;
  /** Точный момент съема (ISO). */
  takenAt: string;
  totalUsd: number;
  /**
   * Долг Aave на момент съема (Фаза 4): как и composition, задним числом
   * невосстановим. null = долг на момент съема известен не был.
   */
  debtUsd: number | null;
  /**
   * Залог по оракулу Aave на момент съема — тот же базис, что у debtUsd,
   * поэтому LTV точки = debtUsd / collateralUsd. Не путать с
   * items[].collateralUsd: там залог оценен по CoinGecko и разложен
   * по трем категориям портфеля. null = здоровье в тот день не читалось.
   */
  collateralUsd: number | null;
  /**
   * МИНИМАЛЬНЫЙ health factor по (кошелек, сеть): ликвидация приходит
   * к худшей позиции. null двузначен и различается по debtUsd — 0 означает
   * «долга нет» («∞»), null — «здоровье не читалось».
   */
  healthFactor: number | null;
  /**
   * Размещенные позиции (Фаза 5) на момент съема. totalUsd — это ТОЛЬКО
   * портфель; Активы точки = totalUsd + positionsUsd + freeBorrowedUsd.
   * null = не было известно.
   */
  positionsUsd: number | null;
  /**
   * Свободные средства на кошельках (свои и неразмеченные) на момент съема.
   * Уже входят в totalUsd — выделены отдельно, чтобы ступеньку в истории
   * в день включения чтения балансов можно было объяснить числом.
   * null = снепшот снят до того, как балансы начали читаться.
   */
  freeUsd: number | null;
  /**
   * Свободные ЗАЕМНЫЕ средства на кошельках на момент съема. В totalUsd
   * и freeUsd НЕ входят (те ведутся по собственным средствам), в Активы
   * точки входят целиком — иначе Долг вычитался бы полностью, а занятые
   * и еще не размещенные деньги в Активах не значились бы.
   * null = балансы на эту дату не читались (или точка снята до колонки).
   */
  freeBorrowedUsd: number | null;
  /**
   * true = данные заведомо неполные: упало чтение сети либо цена
   * категории/залогового токена отсутствовала или устарела. Такую точку
   * на графике нужно помечать, а не выдавать за настоящую просадку.
   */
  isPartial: boolean;
  items: SnapshotItemDto[];
}

/** Периоды графика истории (S3.2). */
export type SnapshotPeriod = "7d" | "30d" | "90d" | "1y" | "all";

/**
 * GET /api/snapshots[?period=7d|30d|90d|1y|all] — по умолчанию 30d.
 *
 * Порядок: takenOn ПО ВОЗРАСТАНИЮ (график читается слева направо).
 * Пропущенные дни не интерполируются и не добиваются нулями — в ответе
 * только реально снятые точки, разрывы рисует клиент (S3.2).
 */
export interface SnapshotsResponseDto {
  snapshots: SnapshotDto[];
  period: SnapshotPeriod;
  count: number;
}

/** POST /api/snapshots (201) и GET /api/snapshots/{id} (200). */
export interface SnapshotResponseDto {
  snapshot: SnapshotDto;
  /** Только у POST: почему снепшот помечен частичным (пусто — не помечен). */
  partialReasons?: string[];
}

// --- Фаза 4: долг, внесенные средства, health factor ---

/**
 * Запись журнала «Внесено» (S4.0). amount ПОДПИСАННАЯ десятичная строка:
 * положительная — пополнение собственными деньгами, отрицательная — вывод
 * собственных средств. Заемные средства в журнал не попадают никогда.
 */
export interface DepositDto {
  id: string;
  amount: string;
  /** Календарный день, YYYY-MM-DD. */
  happenedOn: string;
  note: string | null;
  createdAt: string;
}

/** GET /api/deposits — записи новыми вперед (happened_on desc). */
export interface DepositsResponseDto {
  deposits: DepositDto[];
  /** Подписанная сумма всего журнала — «Внесено» для связки пяти чисел. */
  summary: { totalDeposited: number };
}

/** POST /api/deposits (201) и PUT /api/deposits/{id} (200). */
export interface DepositResponseDto {
  deposit: DepositDto;
}

/** GET/PUT /api/settings — настройки пользователя (S4.1/S4.3). */
export interface SettingsDto {
  /** Порог предупреждения по health factor; по умолчанию 1.5. */
  hfWarningThreshold: number;
  /**
   * Целевой LTV в процентах (долг / залог), к которому выравнивается плечо;
   * по умолчанию 50 — рабочее значение стратегии. Не порог ликвидации:
   * тот приходит от протокола и не настраивается.
   */
  targetLtvPct: number;
}

// --- Фаза 6: уведомления ---

/**
 * Канал доставки уведомлений о health factor.
 *
 * chat_id наружу не отдаётся: интерфейсу он не нужен, а лишний адрес
 * в ответе — лишний адрес в логах браузера. Вместо него — chatTitle,
 * по которому владелец узнаёт свой чат.
 */
export interface NotificationChannelDto {
  kind: "telegram";
  enabled: boolean;
  /** false = код привязки ещё не отработал, слать некуда. */
  verified: boolean;
  /** «@vasya» или имя чата; null, пока канал не привязан. */
  chatTitle: string | null;
  lastSentAt: string | null;
  /** Последняя ошибка доставки — почему канал молчит. */
  lastError: string | null;
}

/** GET /api/notifications/telegram — состояние канала. */
export interface NotificationStatusDto {
  /** null = канал не заводили. */
  channel: NotificationChannelDto | null;
  /** Имя бота для ссылки t.me; null = переменная окружения не задана. */
  botUsername: string | null;
  /**
   * Задан ли на сервере токен бота. Факт, а не сам токен: без него
   * привязывать нечего, и предлагать её интерфейс не должен.
   */
  botConfigured: boolean;
  /** Действующий код привязки — показывается, пока не истёк. */
  linkCode: string | null;
  linkCodeExpiresAt: string | null;
}

/** Долговая позиция из разбивки по v-токенам (best-effort). */
export interface DebtItemDto {
  symbol: string;
  chain: string;
  /** Количество занятого актива десятичной строкой. */
  quantity: string;
  /** null = coingecko id токена неизвестен или цены нет — показывать количество. */
  valueUsd: number | null;
}

/**
 * Базовый актив залога: стейблов в залоге стратегия не держит, поэтому
 * это `PortfolioCategory` без стейблов, а не отдельный список символов.
 */
export type CollateralCategory = Exclude<PortfolioCategory, "stable">;

/**
 * Долг по одной сети (S4.3): totals и HF — из оракула Aave
 * (getUserAccountData), разбивка — по v-токенам.
 */
export interface DebtChainDto {
  chain: string;
  totalCollateralUsd: number | null;
  totalDebtUsd: number | null;
  /** null = долга нет («∞») либо HF неизвестен. */
  healthFactor: number | null;
  /** totalDebtUsd / totalCollateralUsd; null без данных или без залога. */
  utilization: number | null;
  items: DebtItemDto[];
  /**
   * Чем обеспечен залог сети — по кэшу залоговых строк protocol_positions.
   * Нужен сценариям падения: они переводят падение залога в цены базовых
   * активов, и колонку по активу, которого в залоге нет, показывать незачем.
   * Пустой список = залог ещё не читался, а не «залога нет».
   */
  collateralCategories: CollateralCategory[];
  /** Момент последнего успешного чтения getUserAccountData. */
  checkedAt: string;
}

export interface DebtSummaryDto {
  /** null = кошельки есть, а долг ни разу не прочитан («нет данных» ≠ 0). */
  totalDebtUsd: number | null;
  /**
   * Минимальный HF среди сетей С ДОЛГОМ — связывающее ограничение:
   * ликвидация приходит на ту сеть, где HF ниже. null = долга нет нигде.
   */
  minHealthFactor: number | null;
  hfWarningThreshold: number;
  /** true = minHealthFactor ниже порога — заметное предупреждение (S4.3). */
  belowThreshold: boolean;
  /**
   * Целевой LTV, % (docs/07 §8, `user_settings.target_ltv_pct`). Приходит
   * вместе с долгом по той же причине, что и порог HF: сравнивать цель
   * с плечом можно только зная и то, и другое, а подставлять умолчание,
   * пока едет отдельный запрос настроек, значило бы показать отклонение
   * от чужой цели и через мгновение его убрать.
   */
  targetLtvPct: number;
}

/**
 * GET /api/debt — только кэш (aave_account_health + protocol_positions +
 * coin_prices), без RPC. Пустое состояние (долга нет нигде) — это
 * chains с нулевым долгом и totalDebtUsd 0, а не ошибка.
 */
export interface DebtResponseDto {
  chains: DebtChainDto[];
  summary: DebtSummaryDto;
  /**
   * Цены базовых активов из того же кэша coin_prices — чтобы сценарии
   * падения залога назывались ценой BTC и ETH, а не только процентом.
   * null = цены в кэше нет; экран покажет прочерк, а не выдуманное число.
   */
  basePricesUsd: Record<CollateralCategory, number | null>;
}

// --- Фаза 5: размещение заемных средств ---

/**
 * Протоколы размещения. `aave_v3_supply` — депозит стейблов на Aave:
 * размещение, а не залог, поэтому значение отдельное от 'aave_v3'
 * (обоснование — в positions/sources.ts).
 */
export type PositionProtocol =
  | "fluid"
  | "gmx_v2"
  | "uni_v3"
  | "pendle"
  | "aave_v3_supply";

/**
 * Зоны стратегии Capital Growth (docs/07-strategia-capital-growth.md).
 *
 * НЕ то же самое, что три категории портфеля: категория отвечает «в чем
 * лежит» (BTC / ETH / стейблы), зона — «какую задачу решает». Стейблкоины
 * есть и в Stability, и в Yield, поэтому одно через другое не выражается.
 */
export type StrategyZone = "growth" | "yield" | "stability";

/** Составляющая позиции: во что она разложена (S5.1/S5.2). */
export interface PositionComponentDto {
  symbol: string;
  quantity: number;
  /** null = цены компонента нет — показываем количество, не ноль. */
  valueUsd: number | null;
  /** «long» / «short» для GM, иначе null. */
  side: "long" | "short" | null;
}

/**
 * Размещенная позиция. В три категории портфеля НЕ входит (решение S5.1):
 * портфель ведется по собственным средствам, а здесь лежат преимущественно
 * заемные. В «Активы» пяти чисел входит — иначе Чистая занижена.
 */
export interface PositionDto {
  /** protocol_positions.id — им же оперируют связки «займ → позиция». */
  id: string;
  protocol: PositionProtocol;
  protocolLabel: string;
  chain: string;
  /** Зона стратегии; по умолчанию Yield, размечается пользователем (Фаза 6). */
  zone: StrategyZone;
  /** Натуральный ключ разметки: переживает пересоздание строки читателем. */
  zoneKey: string;
  /**
   * Сколько СОБСТВЕННЫХ средств вложено в позицию (не текущая доля).
   * null = не размечено; такая позиция идет в расчет как целиком заемная,
   * но помечается — после перезаливки диапазона CLMM разметка не переносится.
   */
  ownPrincipalUsd: number | null;
  /** Сколько ЗАЕМНЫХ средств вложено. null = не размечено. */
  borrowedPrincipalUsd: number | null;
  /**
   * Сколько выведено из позиции по стоимости на момент вывода. Продажа части
   * GM с переводом BTC/ETH в залог — это не убыток, а переезд капитала.
   * null трактуется как ноль: отсутствие выводов — обычное состояние.
   */
  withdrawnUsd: number | null;
  /**
   * Точка отсчёта падения: цена базового актива рынка на момент входа.
   * От нее считаются уровни действий −7 / −15 / −30 / −50 / −70 (docs/07 §5).
   * Осмысленна у GM-пулов; null = не задана, уровни не считаются.
   */
  entryPriceUsd: number | null;
  /** Когда была установлена текущая точка; null = момент старой точки неизвестен. */
  entryPriceSetAt?: string | null;
  /**
   * Текущая собственная доля стоимости позиции: доход и убыток относятся
   * на свое и заемное пропорционально вложенному. Из этих величин
   * складывается категория «Стейблы».
   */
  ownCurrentUsd: number | null;
  /**
   * Доход позиции = стоимость + выведено − вложено. null, пока вложенное
   * размечено не полностью: остаток мог бы оказаться и заемной частью,
   * и начисленными процентами.
   */
  profitUsd: number | null;
  profitPct: number | null;
  /** «fUSDC», «GM ETH/USD», «WETH/USDC 0,05%». */
  title: string;
  subtitle: string | null;
  /** Количество в единицах позиции; у LP это ликвидность, поэтому строкой. */
  quantity: string | null;
  /** null = оценка неизвестна (не ноль). */
  valueUsd: number | null;
  components: PositionComponentDto[];
  /** Несобранные комиссии LP в долларах; null — неизвестны или неприменимо. */
  feesUsd: number | null;
  /**
   * Комиссии, начисленные пулу за последние сутки, в долларах.
   *
   * В отличие от feesUsd это поток, а не остаток: сбор комиссий внутри окна
   * на него не влияет. Ноль — содержательный ответ (позиция простояла сутки
   * вне диапазона), а null означает «не посчитано», и почему именно —
   * в fees24hReason. Неприменимо ко всему, кроме LP.
   */
  fees24hUsd: number | null;
  /** Почему комиссии за сутки неизвестны; null = известны или неприменимо. */
  fees24hReason: Fees24hReason | null;
  /** false = LP вне диапазона (позиция целиком в одном активе); null — неприменимо. */
  inRange: boolean | null;
  /**
   * С какого момента позиция замечена вне диапазона (ISO); null = в диапазоне
   * или неприменимо. От него считается правило 48 часов (docs/07 §5–§7):
   * сам факт выхода читается заново, а момент перехода невосстановим.
   */
  outOfRangeSince: string | null;
  /** Ценовой диапазон CLMM-позиции; null — у позиции диапазона нет. */
  range: PositionRangeDto | null;
  /**
   * Базовая ставка позиции на момент чтения, % годовых (APR). Есть у
   * депозитов лендингов (Fluid); у пулов ставки нет — доход там считается
   * по стоимости, а не начисляется процентом. null = неизвестна.
   */
  supplyRatePercent: number | null;
  /** Награды сверх базовой ставки, % годовых (APR); null = неизвестны. */
  rewardsRatePercent: number | null;
  /** Токен Pendle и его погашение; null — позиция не Pendle. */
  pendle: PendleDetailsDto | null;
  /** Где лежит GM-пул; null — позиция не GM. */
  gm: GmDetailsDto | null;
  walletId: string;
  walletLabel: string | null;
  /** Момент чтения: стоимость позиции — на ЭТУ дату, не на момент показа. */
  updatedAt: string;
}

/**
 * Где лежит GM-пул.
 *
 * Купленный кросс-чейном GM на Arbitrum в кошелёк не приходит: он либо
 * лежит OFT-токеном на исходной сети, либо зачислен кошельку внутри GMX.
 * `quantity` позиции — сумма всех мест. Разница видна владельцу, потому что
 * от неё зависят его действия: переводить и выводить такую позицию нужно
 * там, где она лежит, а историю входа по переводам токена на Arbitrum у неё
 * не найти (их не было).
 */
export interface GmDetailsDto {
  /** Часть `quantity`, которая зачислена внутри GMX, а не лежит в кошельке. */
  multichainQuantity: number;
  /**
   * Части `quantity`, лежащие OFT-токеном на других сетях: так приходит GM
   * после кросс-чейн входа (у реального кошелька — 26 650 GM на Ethereum).
   */
  bridged: { chain: string; quantity: number }[];
}

/**
 * Позиция Pendle: что за токен и когда он погашается.
 *
 * Отдельным объектом, как range у CLMM: у остальных протоколов этих полей
 * нет вовсе, и четыре null на каждой позиции читались бы как «не прочитано».
 *
 * Implied APY НЕ кладется в supplyRatePercent намеренно: та ставка
 * сравнивается со ставкой займа (правило «депозит выше займа», docs/07 §3),
 * а implied APY — текущая доходность рынка для НОВОГО покупателя, не то,
 * что зафиксировано в купленном PT.
 */
export interface PendleDetailsDto {
  /** pt — principal, yt — доход, lp — ликвидность рынка. */
  tokenType: "pt" | "yt" | "lp";
  /** Имя базового инструмента рынка («sUSDe»). */
  marketName: string;
  /** Дата погашения, ISO. */
  expiry: string;
  /**
   * С какого момента токен держится, ISO — начало шкалы до погашения.
   * Это начало ТЕКУЩЕГО удержания: последний раз, когда баланс вырос
   * с нуля; докупки его не сдвигают. null = не найдено в истории переводов
   * или строка записана до появления поля.
   */
  heldSince: string | null;
  /** В чем выражен курс токена (USDe, USDC, stETH); null = SY не прочитан. */
  assetSymbol: string | null;
  /**
   * Сколько актива стоит один токен (TWAP 15 минут). У PT к погашению
   * сходится к 1, у YT — к 0. null = оракул не ответил.
   */
  rateToAsset: number | null;
  /** Текущая подразумеваемая доходность PT на рынке, % годовых. */
  impliedApyPercent: number | null;
  /** Доходность базового актива, % годовых. */
  underlyingApyPercent: number | null;
}

/**
 * Ценовой диапазон CLMM-позиции в человеческих единицах.
 *
 * Пара всегда показывается как «сколько котировки за базовый актив», и
 * котировкой выбирается стейбл: порядок token0/token1 в пуле задан
 * адресами, и без этого половина диапазонов читалась бы наизнанку.
 */
export interface PositionRangeDto {
  /** Базовый актив пары — тот, чья цена показывается. */
  baseSymbol: string;
  /** В чем измеряется цена. */
  quoteSymbol: string;
  /** Нижняя граница; null = позиция открыта на весь диапазон. */
  lowerPrice: number | null;
  /** Верхняя граница; null = позиция открыта на весь диапазон. */
  upperPrice: number | null;
  /** Цена пула на момент чтения; null = тик не прочитан. */
  currentPrice: number | null;
  /**
   * Положение цены в диапазоне: 0 — нижняя граница, 1 — верхняя.
   * Меньше нуля или больше единицы = вне диапазона, и знак говорит,
   * в какую сторону. null = цена не прочитана.
   */
  position: number | null;
  /**
   * На сколько процентов цена ушла за ближайшую границу; знак = сторона.
   * null = позиция в диапазоне или цена не прочитана.
   */
  outsidePercent: number | null;
  /**
   * Во что превратится позиция при выходе за нижнюю границу: у нижней цены
   * она целиком в базовом активе, у верхней — целиком в котировке. Это и
   * есть развилка стратегии (docs/07 §5, §6): вниз — актив уходит в Growth,
   * вверх — стейблы переоткрывают диапазон. null = граница без числа
   * (позиция на весь диапазон) или ликвидность не прочитана.
   */
  exitLower: PositionExitDto | null;
  exitUpper: PositionExitDto | null;
}

/** Актив, в котором окажется позиция при выходе за границу. */
export interface PositionExitDto {
  symbol: string;
  quantity: number;
}

/**
 * Сколько стоят заемные стейблы на Aave — порог для ставок Yield-позиций.
 *
 * По стратегии (docs/07 §3) депозит на стороннем лендинге держат, только
 * пока его ставка выше ставки по займу. Сравнивать поэтому надо не с нулем,
 * а с этим числом, и оно должно быть в приложении, а не в голове.
 */
export interface StableBorrowRateDto {
  /**
   * Средневзвешенная по размеру долга ставка variable-займа, % годовых (APR).
   * null = ставки не прочитаны ни по одному стейбл-резерву.
   */
  ratePercent: number | null;
  /** Долг в стейблах, из которого считалась ставка. */
  debtUsd: number;
  /** Из чего сложилось: по сети и резерву. */
  reserves: {
    chain: string;
    symbol: string;
    debtUsd: number;
    ratePercent: number | null;
  }[];
}

/**
 * Вклад позиций в «Активы» и учет собственного капитала внутри них.
 *
 * Фаза 5 вычитала собственные стейблы только из депозита Fluid. Это оказалось
 * неверно, как только свои деньги переехали с Fluid в CLMM-позицию: своя часть
 * попадала в Активы дважды. Теперь вычитается явно объявленная величина —
 * журнал размещений, — и от протокола она не зависит.
 */
export interface PositionsSummaryDto {
  /** Вклад позиций в «Активы»: стоимость позиций МИНУС свои внутри них. */
  positionsUsd: number | null;
  /** Стоимость всех позиций как есть, до вычета своих средств. */
  grossUsd: number | null;
  /** Сумма текущих собственных долей (неразмеченные считаются нулем). */
  ownUsd: number;
  /** Суммарный доход размеченных позиций; null, если размечены не все. */
  profitUsd: number | null;
  /** Сколько позиций осталось без оценки — из-за них positionsUsd может быть null. */
  unpricedCount: number;
  /** Позиции без разметки собственной доли — их видно в интерфейсе. */
  unmarkedCount: number;
  /**
   * GM-пулы дешевле $1: скрыты и в суммы не входят, но названы числом —
   * не теряются молча (тот же порог, что у свободных средств).
   */
  dust: { count: number; valueUsd: number };
}

/**
 * Закрытая позиция: запись архива, созданная в момент, когда позиция
 * исчезла из успешного чтения цепочки.
 *
 * Это НЕ PositionDto с флагом. У живой позиции есть текущая стоимость,
 * диапазон, ставка и комиссии — у закрытой нет ничего из этого, есть лишь
 * последнее показание и снимок разметки. Общий тип с необязательными
 * половинами описывал бы оба случая одинаково плохо.
 */
export interface ClosedPositionDto {
  /** closed_positions.id — запись пользователя, идентификатор устойчив. */
  id: string;
  protocol: PositionProtocol;
  protocolLabel: string;
  chain: string;
  /** Натуральный ключ позиции: по нему её можно узнать среди живых. */
  zoneKey: string;
  /** Зона из снимка разметки, а при её отсутствии — умолчание протокола. */
  zone: StrategyZone;
  /** true = зона взята умолчанием, в разметке её не было. */
  zoneAssumed: boolean;
  /** «fUSDC», «GM ETH», «WETH/USDC 0,05%», «PT USDe». */
  title: string;
  subtitle: string | null;
  /**
   * Стоимость в последнем успешном чтении перед исчезновением.
   *
   * ЭТО НЕ ВЫРУЧКА от выхода: сумму сделки приложение не видит, оно видит
   * отсутствие баланса. null = позиция не была оценена, и это не ноль.
   */
  lastValueUsd: number | null;
  /** Количество в единицах позиции на момент последнего чтения; у LP — ликвидность. */
  lastQuantity: string | null;
  /** Снимок «вложено своих»; null = не было размечено (не ноль). */
  ownPrincipalUsd: number | null;
  /** Снимок «вложено заёмных»; null = не было размечено. */
  borrowedPrincipalUsd: number | null;
  /** Снимок «выведено из позиции»; null трактуется как ноль. */
  withdrawnUsd: number | null;
  /** Снимок точки отсчёта падения; осмысленна у GM-пулов. */
  entryPriceUsd: number | null;
  /**
   * Итог позиции = последняя стоимость + выведено − вложено.
   *
   * Оценка, а не факт: вместо фактической выручки взято последнее показание.
   * null, пока вложенное размечено не полностью, — остаток мог бы оказаться
   * и заёмной частью, и начисленным доходом.
   */
  profitUsd: number | null;
  profitPct: number | null;
  /** Когда стоимость была прочитана последний раз (ISO). */
  lastReadAt: string;
  /**
   * Когда исчезновение замечено обновлением (ISO). Момент закрытия на
   * цепочке приложению неизвестен — здесь именно момент обнаружения.
   */
  closedAt: string;
  /** Подробности закрытой LP-позиции Uniswap; null — позиция не LP. */
  lp: ClosedLpDto | null;
  walletId: string;
  walletLabel: string | null;
}

/** Количество токена: «0,4120 WETH». */
export interface TokenAmountDto {
  symbol: string;
  quantity: number;
}

/**
 * Закрытая LP-позиция Uniswap v3: диапазон и её история с цепочки.
 *
 * Диапазон известен всегда — он лежит в снимке payload. История ищется
 * отдельно, после закрытия: до этого её поля null, а `history` = "pending".
 */
export interface ClosedLpDto {
  /** Границы диапазона и цена на момент последнего чтения. */
  range: PositionRangeDto | null;
  /** «pending» — ещё не найдено; «transferred» — NFT ушёл, ликвидность на месте. */
  history: "pending" | "found" | "transferred";
  /** Момент mint NFT (или поступления его в кошелёк); null = не найден. */
  openedAt: string | null;
  /** Момент на цепочке, когда ликвидность обнулилась. */
  closedAt: string | null;
  /** Внесено при открытии (mint). Довнесения позже сюда не входят. */
  deposited: TokenAmountDto[] | null;
  /** Забрано при закрытии: выведенная ликвидность плюс несобранные комиссии. */
  collected: TokenAmountDto[] | null;
  /** Часть забранного, пришедшая комиссиями, а не телом позиции. */
  fees: TokenAmountDto[] | null;
  /**
   * true = ликвидность менялась после открытия (довнесения или частичные
   * выводы): внесённое при открытии тогда не весь вклад.
   */
  liquidityChanged: boolean;
  /** Транзакции для ссылки в эксплорер. */
  openTx: string | null;
  closeTx: string | null;
}

/** GET /api/positions/closed — архив закрытых позиций за период. */
export interface ClosedPositionsResponseDto {
  closed: ClosedPositionDto[];
  period: SnapshotPeriod;
  count: number;
}

/**
 * GET /api/leverage — размещение заёмных средств, только кэш, без RPC.
 *
 * Привязки «займ → позиция» здесь больше нет: заём уходит в разные позиции
 * по частям, и отношение «один заём — одна позиция» этого не описывает.
 * Сам долг отдаёт /api/debt.
 */
export interface LeverageResponseDto {
  positions: PositionDto[];
  summary: PositionsSummaryDto;
  chains: { chain: string; source: string; ok: boolean; error?: string }[];
}

// --- Фаза 6: зоны стратегии и собственный капитал в позициях ---

/** Одна зона: из чего сложилась и сколько стоит. */
export interface ZoneBreakdownDto {
  zone: StrategyZone;
  label: string;
  /** Задача зоны по стратегии — подпись под заголовком. */
  purpose: string;
  /** Залог BTC/ETH — всегда Growth. */
  collateralUsd: number;
  /** Ручные записи, отнесенные к зоне. */
  manualUsd: number;
  /** Свободные средства кошельков — целиком, включая заемные. */
  freeUsd: number;
  /** Читаемые позиции зоны; null = стоимость части неизвестна. */
  positionsUsd: number | null;
  /** collateral + manual + free + positions; null при неизвестных позициях. */
  valueUsd: number | null;
  /** Доля от суммы зон; null пока знаменатель неизвестен. */
  percent: number | null;
  positionCount: number;
}

/**
 * GET /api/zones — разрез портфеля по зонам стратегии.
 *
 * Инвариант: сумма зон равна «Активам» из связки пяти чисел.
 * Вычитать здесь ничего не нужно — позиции входят целиком, а собственные
 * стейблы внутри них в зонах отдельной строкой не появляются.
 */
export interface ZonesSummaryDto {
  zones: ZoneBreakdownDto[];
  totalUsd: number | null;
  /** Сумма собственных долей по позициям — для сверки с категорией «Стейблы». */
  ownInPositionsUsd: number;
  unpricedPositions: number;
  /** Позиции без разметки собственной доли. */
  unmarkedPositions: number;
  /** Свободные свои и неразмеченные — то, что вошло в категории. */
  freeOwnUsd: number;
  /** Свободные заемные: в зонах есть (Yield), в категориях нет. */
  freeBorrowedUsd: number;
  /** Балансы без разметки происхождения. */
  unmarkedFree: number;
}

// --- Лента сигналов: отметки «выполнено» ---

/**
 * Отметка, что действие по сигналу выполнено. Ключ натуральный, отпечаток
 * описывает обстановку: сменилась — сигнал возвращается в ленту, потому
 * что решение теперь другое (см. миграцию signal_acks).
 */
export interface SignalAckDto {
  signalKey: string;
  fingerprint: string;
  ackedAt: string;
}

/** GET /api/signals/ack — все отметки пользователя. */
export interface SignalAcksResponseDto {
  acks: SignalAckDto[];
}

// --- Фаза 8: журнал уровней и точки отсчёта GM ---

export type GmActionKind = "sell" | "buy";
export type GmFundsSource = "proceeds" | "stability" | "yield_reserve";
export type GmReferenceSource = "manual" | "chain" | "current_price";

/** Одна подтверждённая владельцем операция на уровне GM. */
export interface GmLevelActionDto {
  id: string;
  referencePointId: string;
  dropPercent: number;
  kind: GmActionKind;
  /** Строка сохраняет точность numeric из БД. */
  gmAmount: string;
  fundsSource: GmFundsSource | null;
  assetAmount: string | null;
  usdAmount: string | null;
  assetPriceUsd: number | null;
  happenedAt: string;
  note: string | null;
  createdAt: string;
}

/** Одна граница цикла: последняя точка — текущая. */
export interface GmReferencePointDto {
  id: string;
  priceUsd: number;
  setAt: string | null;
  source: GmReferenceSource;
  note: string | null;
  createdAt: string;
  actions: GmLevelActionDto[];
}

/** Журнал одного GM-пула, адресованный тем же натуральным ключом, что и mark. */
export interface GmJournalDto {
  zoneKey: string;
  points: GmReferencePointDto[];
}

export interface GmJournalsResponseDto {
  journals: GmJournalDto[];
}

// --- Фаза 8: операции с GM из блокчейна ---

/**
 * Кто ответил на вопрос об операциях.
 *
 * Показывается не ради технической прозрачности: у двух путей разная
 * точность времени (`alchemy` отдаёт время блока сам, `logs` местами
 * интерполирует), и подпись под списком от этого зависит.
 */
export type GmTransferSource = "alchemy" | "logs" | "none";

/**
 * Чем кончился поиск. Пять значений, а не «нашли / не нашли»:
 *
 * - `found` — операции есть, окно просмотрено целиком;
 * - `empty` — окно просмотрено целиком, операций за 14 суток НЕ БЫЛО;
 * - `partial` — время или бюджет запросов кончились раньше окна; строки могут
 *   быть, но «за две недели ничего» сказать нельзя — две недели не смотрели;
 * - `unsupported` — провайдер не умеет отвечать на такой диапазон;
 * - `unavailable` — спросить не удалось вовсе (нет ключа и узел отказал).
 *
 * Разница между `empty` и тремя последними — требование S8.5: «не нашли»
 * и «не смогли спросить» не должны выглядеть одинаково.
 */
export type GmTransferSearchStatus =
  | "found"
  | "empty"
  | "partial"
  | "unsupported"
  | "unavailable";

/**
 * Почему поиск не дал полного ответа. Код, а не фраза: тексты собираются
 * на экране (см. шапку файла и Fees24hReason).
 */
export type GmTransferReason =
  | "no_provider"
  | "provider_error"
  | "range_unsupported"
  | "deadline"
  | "request_budget"
  | "no_window";

/** Одна операция с GM-токеном пула. */
export interface GmTransferRowDto {
  /** `${txHash}:${logIndex}` — устойчивый ключ строки для React и выбора. */
  key: string;
  txHash: string;
  blockNumber: number;
  /** `buy` = mint (deposit), `sell` = burn (withdrawal). */
  kind: "buy" | "sell";
  /**
   * Количество GM десятичной строкой, 18 знаков. Строка, а не число:
   * значение уходит в `gm_level_actions.gm_amount`, и float по дороге
   * потерял бы младшие знаки.
   */
  gmAmount: string;
  /** ISO-время операции; null — время блока получить не удалось. */
  happenedAt: string | null;
  /** true — время получено интерполяцией, а не у узла. */
  timeApproximate: boolean;
  /** Цена базового актива по CoinGecko, НЕ оракул GMX. null = цены нет. */
  assetPriceUsd: number | null;
  /** Момент, к которому относится цена: он отличается от happenedAt. */
  priceAtIso: string | null;
  /** Шаг ряда цен в секундах — им и измеряется погрешность подстановки. */
  priceStepSec: number | null;
}

/** Границы просмотренного окна. При `partial` — фактические, а не номинальные. */
export interface GmTransferWindowDto {
  fromIso: string;
  toIso: string;
  fromBlock: number;
  toBlock: number;
}

/**
 * GET /api/positions/gm-transfers — фактические операции с GM (S8.5).
 *
 * Все пять статусов приходят с HTTP 200: это ответы о мире, а не отказы
 * запроса. Не-2xx превратился бы в брошенный ApiError и стёр бы разницу
 * между «операций не было» и «спросить не смогли».
 */
export interface GmTransfersResponseDto {
  status: GmTransferSearchStatus;
  rows: GmTransferRowDto[];
  /** Символ базового (long) актива пула — тот, чью цену и подставляем. */
  assetSymbol: string | null;
  /** null — цену этого актива взять неоткуда; количества GM это не отменяет. */
  assetCoingeckoId: string | null;
  /** Глубина поиска в сутках — интерфейс обязан её назвать. */
  searchDays: number;
  /** null — окно определить не удалось (голова цепочки не прочиталась). */
  window: GmTransferWindowDto | null;
  source: GmTransferSource;
  reason: GmTransferReason | null;
}
