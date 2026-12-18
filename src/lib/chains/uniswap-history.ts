import "server-only";
import { decodeEventLog, numberToHex, pad, parseAbi, toHex } from "viem";
import type { SupabaseClient } from "@supabase/supabase-js";
import { archiveClient, type ChainId, CHAIN_IDS } from "./config";
import { blockAtTimestamp, interpolateBlock } from "./blocks";
import { npmAbi, UNIV3_ADDRESSES, UNIV3_SOURCE, type UniV3RpcClient } from "./uniswap-v3";
import {
  closeAmounts,
  type LpEventAmounts,
  type LpHistory,
} from "@/lib/positions/lp-history";
import { logApiCall } from "@/lib/metrics";

/**
 * История закрытой LP-позиции Uniswap v3 с цепочки: когда открыта, когда
 * закрыта и что из неё забрали.
 *
 * ПОЧЕМУ НЕ eth_getLogs ПО ВСЕЙ ИСТОРИИ. Это был бы один запрос: события
 * NPM индексированы tokenId. Но бесплатный Alchemy отдаёт eth_getLogs не
 * шире 10 блоков, drpc — 100, publicnode без ключа архива не держит
 * (проверено на живых узлах). Поэтому каждый момент находится своим путём,
 * а логи читаются ровно по одному блоку:
 *
 *   ОТКРЫТИЕ — alchemy_getAssetTransfers по ERC-721 переводам NPM на кошелёк:
 *   диапазон блоков там не ограничен, и время блока приходит сразу. Mint
 *   (перевод с нулевого адреса) даёт транзакцию, из её receipt — внесённое.
 *
 *   ЗАКРЫТИЕ — двоичный поиск по архивному состоянию positions(tokenId)
 *   между последним чтением, где позиция была жива, и моментом, когда её
 *   исчезновение заметили. Ликвидность монотонна на этом отрезке, и первый
 *   блок с нулём — блок закрытия; это ~20 eth_call вместо скана истории.
 *   Нулевые вызовы контракта alchemy_getAssetTransfers не показывает
 *   (проверено), а вывод в ETH идёт внутренним переводом, которого он на
 *   L2 не видит, — поэтому искать закрытие по переводам токенов нельзя.
 *
 *   СУММЫ — eth_getLogs одного найденного блока плюс остаток tokensOwed
 *   после него (lp-history.ts, closeAmounts).
 *
 * Ищется ОДИН раз на запись: найденное кладётся в closed_positions.lp_history
 * и больше не пересчитывается. Не нашли — null, и попытка повторится при
 * следующем обновлении, как у даты покупки Pendle (pendle-held.ts).
 */

const NPM_EVENTS = parseAbi([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Потолок страниц переводов NFT: тысяча позиций на кошелёк — уже не человек. */
const MAX_TRANSFER_PAGES = 5;

/** Закрытий за одно обновление: поиск стоит ~20 запросов, хвост доберёт следующее. */
export const HISTORY_PER_REFRESH = 3;

/** Узкий интерфейс узла — модуль тестируется без сети. */
export interface LpHistoryClient {
  multicall: UniV3RpcClient["multicall"];
  getBlock(args?: {
    blockNumber?: bigint;
  }): Promise<{ number: bigint | null; timestamp: bigint }>;
  request(args: { method: string; params: unknown[] }): Promise<unknown>;
}

export interface LpHistoryTarget {
  chain: ChainId;
  wallet: string;
  tokenId: string;
  /** Последнее чтение, где позиция была жива. */
  lastReadAt: string;
  /** Когда исчезновение заметили. */
  closedAt: string;
}

/** Состояние NFT на блоке; null = NFT сожжён (positions() откатывается). */
interface NftState {
  liquidity: bigint;
  owed0: bigint;
  owed1: bigint;
}

interface RawLog {
  address?: string;
  topics?: string[];
  data?: string;
  transactionHash?: string;
  logIndex?: string;
}

const secOf = (iso: string): bigint => BigInt(Math.floor(Date.parse(iso) / 1000));
const isoOf = (sec: bigint): string => new Date(Number(sec) * 1000).toISOString();

/**
 * Первый блок отрезка, где предикат истинен. Требует pred(lo) = false и
 * pred(hi) = true — их проверяет вызывающий, здесь они не перепроверяются.
 */
export async function firstBlockWhere(
  lo: bigint,
  hi: bigint,
  pred: (block: bigint) => Promise<boolean>,
): Promise<bigint> {
  let a = lo;
  let b = hi;
  while (b - a > 1n) {
    const mid = (a + b) / 2n;
    if (await pred(mid)) b = mid;
    else a = mid;
  }
  return b;
}

function tokenIdTopic(tokenId: bigint): `0x${string}` {
  return pad(toHex(tokenId));
}

/** События позиции из сырых логов: чужие tokenId и чужие контракты отсеиваются. */
export function decodePositionLogs(
  logs: unknown,
  npm: string,
  tokenId: bigint,
): {
  increases: (LpEventAmounts & { liquidity: bigint })[];
  decreases: LpEventAmounts[];
  collects: LpEventAmounts[];
} {
  const out = {
    increases: [] as (LpEventAmounts & { liquidity: bigint })[],
    decreases: [] as LpEventAmounts[],
    collects: [] as LpEventAmounts[],
  };
  if (!Array.isArray(logs)) throw new Error("логи: неожиданный ответ");
  const topic = tokenIdTopic(tokenId).toLowerCase();
  // Порядок внутри блока важен: транзакцией закрытия считается последний
  // DecreaseLiquidity, а узел не обязан отдавать логи упорядоченными
  const sorted = [...(logs as RawLog[])].sort(
    (x, y) => Number(BigInt(x.logIndex ?? "0x0") - BigInt(y.logIndex ?? "0x0")),
  );
  for (const log of sorted) {
    if (log.address?.toLowerCase() !== npm.toLowerCase()) continue;
    if (!Array.isArray(log.topics) || log.topics[1]?.toLowerCase() !== topic) continue;
    let decoded;
    try {
      decoded = decodeEventLog({
        abi: NPM_EVENTS,
        topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
        data: (log.data ?? "0x") as `0x${string}`,
      });
    } catch {
      // Transfer того же NFT тоже несёт tokenId в индексах — он нам не нужен
      continue;
    }
    const tx = log.transactionHash ?? "";
    const { amount0, amount1 } = decoded.args;
    if (decoded.eventName === "IncreaseLiquidity") {
      out.increases.push({ amount0, amount1, tx, liquidity: decoded.args.liquidity });
    } else if (decoded.eventName === "DecreaseLiquidity") {
      out.decreases.push({ amount0, amount1, tx });
    } else {
      out.collects.push({ amount0, amount1, tx });
    }
  }
  return out;
}

interface NftArrival {
  block: bigint;
  hash: string;
  at: string | null;
  minted: boolean;
}

/**
 * Поступление NFT в кошелёк — самое позднее до блока закрытия. Mint — это
 * поступление с нулевого адреса; NFT, переданный из другого кошелька,
 * тоже открытие для этого кошелька, но внесённого у него не найти.
 */
async function findArrival(
  client: LpHistoryClient,
  npm: string,
  wallet: string,
  tokenId: bigint,
  toBlock: bigint,
): Promise<NftArrival | null> {
  let pageKey: string | undefined;
  for (let page = 0; page < MAX_TRANSFER_PAGES; page += 1) {
    const result = (await client.request({
      method: "alchemy_getAssetTransfers",
      params: [
        {
          category: ["erc721"],
          contractAddresses: [npm.toLowerCase()],
          toAddress: wallet.toLowerCase(),
          fromBlock: "0x0",
          toBlock: numberToHex(toBlock),
          // Свежие первыми: искомый NFT почти всегда среди последних
          order: "desc",
          withMetadata: true,
          maxCount: "0x3e8",
          ...(pageKey ? { pageKey } : {}),
        },
      ],
    })) as { transfers?: unknown; pageKey?: unknown };

    const transfers = Array.isArray(result?.transfers)
      ? (result.transfers as Record<string, unknown>[])
      : [];
    for (const t of transfers) {
      const raw = t.tokenId ?? t.erc721TokenId;
      if (typeof raw !== "string" || typeof t.blockNum !== "string") continue;
      if (BigInt(raw) !== tokenId) continue;
      const stamp = (t.metadata as { blockTimestamp?: unknown } | undefined)
        ?.blockTimestamp;
      const ms = typeof stamp === "string" ? Date.parse(stamp) : NaN;
      return {
        block: BigInt(t.blockNum),
        hash: String(t.hash ?? ""),
        at: Number.isNaN(ms) ? null : new Date(ms).toISOString(),
        minted: String(t.from ?? "").toLowerCase() === ZERO_ADDRESS,
      };
    }
    if (typeof result?.pageKey !== "string") return null;
    pageKey = result.pageKey;
  }
  return null;
}

/** История одной закрытой позиции. Бросает, если найти не удалось. */
export async function findLpHistory(
  client: LpHistoryClient,
  target: LpHistoryTarget,
  now: () => string = () => new Date().toISOString(),
): Promise<LpHistory> {
  const { npm } = UNIV3_ADDRESSES[target.chain];
  const tokenId = BigInt(target.tokenId);

  const cache = new Map<bigint, NftState | null>();
  const stateAt = async (block: bigint): Promise<NftState | null> => {
    const cached = cache.get(block);
    if (cached !== undefined) return cached;
    const [res] = await client.multicall({
      contracts: [
        { address: npm, abi: npmAbi, functionName: "positions", args: [tokenId] },
      ],
      allowFailure: true,
      blockNumber: block,
    });
    // Откат positions() — «Invalid token ID»: NFT сожжён. Отказ узла сюда
    // не попадает — multicall его бросает, и поиск честно падает целиком
    let state: NftState | null = null;
    if (res.status === "success") {
      const v = res.result as readonly unknown[];
      state = {
        liquidity: v[7] as bigint,
        owed0: v[10] as bigint,
        owed1: v[11] as bigint,
      };
    }
    cache.set(block, state);
    return state;
  };
  const isClosed = async (block: bigint) => {
    const s = await stateAt(block);
    return s === null || s.liquidity === 0n;
  };

  // Верхняя граница: блок момента, когда исчезновение заметили. Окно
  // blockAtTimestamp допускает пару минут погрешности в обе стороны,
  // поэтому при живой позиции там пробуем голову цепочки
  const window = await blockAtTimestamp(client, secOf(target.closedAt));
  if (window === null) throw new Error("блок момента закрытия не найден");
  let hi = window.from.block;
  if (!(await isClosed(hi))) hi = window.latest.block;

  const arrival = await findArrival(client, npm, target.wallet, tokenId, hi);

  let deposited: LpHistory["deposited"] = null;
  if (arrival?.minted) {
    const receipt = (await client.request({
      method: "eth_getTransactionReceipt",
      params: [arrival.hash],
    })) as { logs?: unknown } | null;
    const { increases } = decodePositionLogs(receipt?.logs ?? [], npm, tokenId);
    if (increases.length > 0) {
      deposited = {
        amount0: increases.reduce((a, e) => a + e.amount0, 0n).toString(),
        amount1: increases.reduce((a, e) => a + e.amount1, 0n).toString(),
        liquidity: increases.reduce((a, e) => a + e.liquidity, 0n).toString(),
      };
    }
  }

  const base = {
    v: 1 as const,
    openedAt: arrival?.at ?? null,
    openTx: arrival?.hash || null,
    deposited,
    checkedAt: now(),
  };

  // Ликвидность на месте и в голове цепочки: позиция не закрыта, а ушла
  // из кошелька вместе с NFT. Сумм закрытия у такой позиции нет
  if (!(await isClosed(hi))) {
    return {
      ...base,
      outcome: "transferred",
      closedAt: null,
      closeTx: null,
      withdrawn: null,
      collected: null,
    };
  }

  // Нижняя граница: блок последнего чтения, где позиция была жива. Его
  // номер — интерполяция по уже прочитанному окну, без лишних запросов;
  // промахнулись в уже закрытую — откатываемся к поступлению NFT
  let lo: bigint | null = interpolateBlock(
    window.latest,
    window.from,
    secOf(target.lastReadAt),
    hi,
  );
  if (lo === null || lo >= hi || (await isClosed(lo))) {
    lo = arrival !== null && arrival.block < hi ? arrival.block : null;
    if (lo === null || (await isClosed(lo))) {
      throw new Error("не найден блок, где позиция была открыта");
    }
  }

  const closeBlock = await firstBlockWhere(lo, hi, isClosed);

  const logs = await client.request({
    method: "eth_getLogs",
    params: [
      {
        address: npm,
        topics: [null, tokenIdTopic(tokenId)],
        fromBlock: numberToHex(closeBlock),
        toBlock: numberToHex(closeBlock),
      },
    ],
  });
  const events = decodePositionLogs(logs, npm, tokenId);
  const owed = await stateAt(closeBlock);
  const amounts = closeAmounts({
    decreases: events.decreases,
    collects: events.collects,
    owedAfter: owed === null ? null : { owed0: owed.owed0, owed1: owed.owed1 },
  });
  const block = await client.getBlock({ blockNumber: closeBlock });

  return {
    ...base,
    outcome: "closed",
    closedAt: isoOf(block.timestamp),
    closeTx: amounts.closeTx,
    withdrawn: amounts.withdrawn,
    collected: amounts.collected,
  };
}

export interface LpHistoryDeps {
  client: (chain: ChainId) => LpHistoryClient | null;
  logCall: typeof logApiCall;
}

const defaultDeps = (): LpHistoryDeps => ({
  // Только Alchemy: запасные узлы не держат архива, а alchemy_getAssetTransfers
  // есть лишь у него (см. archiveClient)
  client: (chain) =>
    archiveClient(chain) as unknown as LpHistoryClient | null,
  logCall: logApiCall,
});

interface PendingClosure {
  id: string;
  chain: string;
  external_id: string;
  last_read_at: string;
  closed_at: string;
}

/**
 * Дозаполняет историю закрытых LP-позиций кошелька. НИКОГДА не бросает
 * из-за одной позиции: отказ поиска оставляет lp_history = null, и следующее
 * обновление попробует снова.
 *
 * Обрабатывает не больше HISTORY_PER_REFRESH записей за раз — свежие первыми:
 * поиск стоит десятки запросов, и обновление не должно из-за архива встать.
 */
export async function attachLpHistories(
  admin: SupabaseClient,
  walletId: string,
  wallet: string,
  deps: LpHistoryDeps = defaultDeps(),
): Promise<void> {
  const { data, error } = await admin
    .from("closed_positions")
    .select("id, chain, external_id, last_read_at, closed_at")
    .eq("wallet_id", walletId)
    .eq("protocol", UNIV3_SOURCE)
    .is("lp_history", null)
    .order("closed_at", { ascending: false })
    .limit(HISTORY_PER_REFRESH);
  if (error) throw new Error(`closed_positions (univ3 history) read: ${error.message}`);

  for (const row of (data ?? []) as PendingClosure[]) {
    if (!(CHAIN_IDS as readonly string[]).includes(row.chain)) continue;
    const chain = row.chain as ChainId;
    const client = deps.client(chain);
    // Без ключа Alchemy искать нечем — и это не повод для предупреждения
    if (client === null) return;

    try {
      const history = await findLpHistory(client, {
        chain,
        wallet,
        tokenId: row.external_id,
        lastReadAt: row.last_read_at,
        closedAt: row.closed_at,
      });
      void deps.logCall("alchemy", `univ3:${chain}:history`);
      const { error: updateError } = await admin
        .from("closed_positions")
        .update({ lp_history: history })
        .eq("id", row.id);
      if (updateError) {
        throw new Error(`closed_positions (univ3 history) update: ${updateError.message}`);
      }
    } catch (err) {
      void deps.logCall("alchemy", `univ3:${chain}:history`, { ok: false });
      console.warn(
        `[univ3-history] ${chain} #${row.external_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
