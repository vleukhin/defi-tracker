import { describe, expect, it } from "vitest";
import {
  encodeAbiParameters,
  encodeEventTopics,
  numberToHex,
  parseAbi,
} from "viem";
import {
  decodePositionLogs,
  findLpHistory,
  firstBlockWhere,
  type LpHistoryClient,
} from "./uniswap-history";
import { UNIV3_ADDRESSES } from "./uniswap-v3";

/**
 * Поиск истории на выдуманной цепочке: блок каждые 2 секунды, позиция
 * открыта mint'ом в блоке 100, ликвидность выведена в блоке 640, а собрана
 * отдельной транзакцией в блоке 660 — как на живом примере с Base.
 */

const NPM = UNIV3_ADDRESSES.base.npm;
const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN_ID = 4242n;
const T0 = 1_700_000_000n;
const HEAD = 1_000n;

const timeOf = (block: bigint) => T0 + block * 2n;
const isoAt = (block: bigint) => new Date(Number(timeOf(block)) * 1000).toISOString();

const EVENTS = parseAbi([
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
]);

function log(
  eventName: "IncreaseLiquidity" | "DecreaseLiquidity",
  args: { liquidity: bigint; amount0: bigint; amount1: bigint },
  tx: string,
  tokenId = TOKEN_ID,
  address: string = NPM,
  logIndex = 1,
) {
  return {
    address,
    topics: encodeEventTopics({ abi: EVENTS, eventName, args: { tokenId } }),
    data: encodeAbiParameters(
      [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
      [args.liquidity, args.amount0, args.amount1],
    ),
    transactionHash: tx,
    logIndex: numberToHex(logIndex),
  };
}

interface Scenario {
  mintBlock: bigint;
  closeBlock: bigint | null;
  collectBlock: bigint;
}

function chain(s: Scenario): LpHistoryClient & { calls: string[] } {
  const calls: string[] = [];
  const stateAt = (block: bigint) => {
    if (block < s.mintBlock) return null;
    if (s.closeBlock === null || block < s.closeBlock) {
      return { liquidity: 1000n, owed0: 0n, owed1: 0n };
    }
    if (block < s.collectBlock) return { liquidity: 0n, owed0: 510n, owed1: 7n };
    return { liquidity: 0n, owed0: 0n, owed1: 0n };
  };
  return {
    calls,
    async getBlock(args) {
      const block = args?.blockNumber ?? HEAD;
      return { number: block, timestamp: timeOf(block) };
    },
    async multicall(args) {
      calls.push("positions");
      const st = stateAt(args.blockNumber ?? HEAD);
      if (st === null) return [{ status: "failure", error: new Error("Invalid token ID") }];
      return [
        {
          status: "success",
          result: [0n, WALLET, "0xt0", "0xt1", 500, -10, 10, st.liquidity, 0n, 0n, st.owed0, st.owed1],
        },
      ];
    },
    async request({ method, params }) {
      calls.push(method);
      if (method === "alchemy_getAssetTransfers") {
        return {
          transfers: [
            {
              blockNum: numberToHex(s.mintBlock + 5n),
              hash: "0xother",
              from: "0x0000000000000000000000000000000000000000",
              tokenId: numberToHex(TOKEN_ID + 1n, { size: 32 }),
              metadata: { blockTimestamp: isoAt(s.mintBlock + 5n) },
            },
            {
              blockNum: numberToHex(s.mintBlock),
              hash: "0xmint",
              from: "0x0000000000000000000000000000000000000000",
              tokenId: numberToHex(TOKEN_ID, { size: 32 }),
              metadata: { blockTimestamp: isoAt(s.mintBlock) },
            },
          ],
        };
      }
      if (method === "eth_getTransactionReceipt") {
        return {
          logs: [
            log("IncreaseLiquidity", { liquidity: 1000n, amount0: 400n, amount1: 90n }, "0xmint"),
          ],
        };
      }
      if (method === "eth_getLogs") {
        const filter = (params[0] ?? {}) as { fromBlock: string; toBlock: string };
        // Ровно один блок: шире бесплатный Alchemy не отдаёт
        expect(filter.fromBlock).toBe(filter.toBlock);
        if (BigInt(filter.fromBlock) !== s.closeBlock) return [];
        return [
          log("DecreaseLiquidity", { liquidity: 1000n, amount0: 500n, amount1: 5n }, "0xclose"),
        ];
      }
      throw new Error(`неожиданный метод ${method}`);
    },
  };
}

describe("firstBlockWhere", () => {
  it("находит первый истинный блок", async () => {
    expect(await firstBlockWhere(0n, 100n, async (b) => b >= 37n)).toBe(37n);
    expect(await firstBlockWhere(36n, 37n, async (b) => b >= 37n)).toBe(37n);
  });
});

describe("findLpHistory", () => {
  const target = {
    chain: "base" as const,
    wallet: WALLET,
    tokenId: TOKEN_ID.toString(),
    lastReadAt: isoAt(500n),
    closedAt: isoAt(800n),
  };

  it("открытие, закрытие и суммы — Collect отдельной транзакцией позже", async () => {
    const client = chain({ mintBlock: 100n, closeBlock: 640n, collectBlock: 660n });
    const h = await findLpHistory(client, target, () => "now");

    expect(h.outcome).toBe("closed");
    expect(h.openedAt).toBe(isoAt(100n));
    expect(h.openTx).toBe("0xmint");
    expect(h.deposited).toEqual({ amount0: "400", amount1: "90", liquidity: "1000" });
    expect(h.closedAt).toBe(isoAt(640n));
    expect(h.closeTx).toBe("0xclose");
    expect(h.withdrawn).toEqual({ amount0: "500", amount1: "5" });
    // Collect в блоке закрытия нет — забранное это остаток tokensOwed
    expect(h.collected).toEqual({ amount0: "510", amount1: "7" });
    // Двоичный поиск, а не скан: окно в 300 блоков — меньше 15 чтений
    expect(client.calls.filter((c) => c === "positions").length).toBeLessThan(15);
  });

  it("последнее чтение позже закрытия — нижняя граница берётся от mint", async () => {
    const client = chain({ mintBlock: 100n, closeBlock: 300n, collectBlock: 300n });
    const h = await findLpHistory(client, target);
    expect(h.closedAt).toBe(isoAt(300n));
    expect(h.collected).toEqual({ amount0: "0", amount1: "0" });
  });

  it("ликвидность на месте и в голове цепочки — NFT ушёл, а не закрыт", async () => {
    const client = chain({ mintBlock: 100n, closeBlock: null, collectBlock: 0n });
    const h = await findLpHistory(client, target);
    expect(h.outcome).toBe("transferred");
    expect(h.openedAt).toBe(isoAt(100n));
    expect(h.collected).toBeNull();
    expect(client.calls).not.toContain("eth_getLogs");
  });

  it("позицию не удалось застать открытой — поиск падает, а не выдумывает", async () => {
    const client = chain({ mintBlock: 100n, closeBlock: 100n, collectBlock: 100n });
    await expect(findLpHistory(client, target)).rejects.toThrow(/открыта/);
  });
});

describe("decodePositionLogs", () => {
  it("чужой tokenId и чужой контракт отсеиваются, порядок — по logIndex", () => {
    const amounts = { liquidity: 1n, amount0: 2n, amount1: 3n };
    const out = decodePositionLogs(
      [
        log("DecreaseLiquidity", amounts, "0xlast", TOKEN_ID, NPM, 9),
        log("DecreaseLiquidity", amounts, "0xfirst", TOKEN_ID, NPM, 2),
        log("DecreaseLiquidity", amounts, "0xalien", TOKEN_ID + 1n),
        log("DecreaseLiquidity", amounts, "0xfake", TOKEN_ID, "0x00000000000000000000000000000000000000bb"),
      ],
      NPM,
      TOKEN_ID,
    );
    expect(out.decreases.map((d) => d.tx)).toEqual(["0xfirst", "0xlast"]);
  });
});
