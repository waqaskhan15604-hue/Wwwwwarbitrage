
const EXCHANGES = {
  Binance: {
    ticker: "https://data-api.binance.vision/api/v3/ticker/24hr",
    depth: (s) => `https://data-api.binance.vision/api/v3/depth?symbol=${s}&limit=100`,
    normalize: data => data.map(x => ({
      symbol: x.symbol,
      bid: Number(x.bidPrice),
      ask: Number(x.askPrice),
      volume: Number(x.quoteVolume),
      time: Number(x.closeTime)
    }))
  },

  Bitget: {
    ticker: "https://api.bitget.com/api/v2/spot/market/tickers",
    depth: s => `https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${s}&type=step0&limit=100`,
    normalize: data => data.map(x => ({
      symbol: x.symbol,
      bid: Number(x.bidPr),
      ask: Number(x.askPr),
      volume: Number(x.usdtVolume || x.quoteVolume),
      time: Number(x.ts)
    }))
  },

  MEXC: {
    ticker: "https://api.mexc.com/api/v3/ticker/24hr",
    depth: s => `https://api.mexc.com/api/v3/depth?symbol=${s}&limit=100`,
    normalize: data => data.map(x => ({
      symbol: x.symbol,
      bid: Number(x.bidPrice),
      ask: Number(x.askPrice),
      volume: Number(x.quoteVolume),
      time: Number(x.closeTime)
    }))
  },

  WEEX: {
    ticker: "https://api-spot.weex.com/api/v3/market/ticker/24hr",
    book: "https://api-spot.weex.com/api/v3/market/ticker/bookTicker",
    depth: s => `https://api-spot.weex.com/api/v3/market/depth?symbol=${s}&limit=200`,
    normalize: (data, books) => {
      const bookMap = new Map(
        books.map(x => [x.symbol, x])
      );

      return data.map(x => {
        const book = bookMap.get(x.symbol) || {};
        return {
          symbol: x.symbol,
          bid: Number(book.bidPrice || x.bidPrice),
          ask: Number(book.askPrice || x.askPrice),
          volume: Number(
            x.quoteVolume || x.quoteVol ||
            x.usdtVolume || x.turnover
          ),
          time: Number(x.closeTime || x.time || book.time)
        };
      });
    }
  }
};

// Estimated taker fees.
// Set your actual account rates in Vercel environment variables.
const FEES = {
  Binance: Number(process.env.BINANCE_TAKER_FEE ?? 0.001),
  Bitget: Number(process.env.BITGET_TAKER_FEE ?? 0.001),
  MEXC: Number(process.env.MEXC_TAKER_FEE ?? 0.001),
  WEEX: Number(process.env.WEEX_TAKER_FEE ?? 0.001)
};

const MAX_DATA_AGE = 120000;
const MAX_CANDIDATES = 120;
const DEPTH_CONCURRENCY = 8;

async function getJSON(url, exchange) {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
    cache: "no-store"
  });

  if (!response.ok) {
    throw new Error(`${exchange} HTTP ${response.status}`);
  }

  return response.json();
}

async function getMarkets(name) {
  const config = EXCHANGES[name];
  const result = await getJSON(config.ticker, name);

  let rows;

  if (name === "Bitget") {
    if (result.code !== "00000") {
      throw new Error(result.msg || "Bitget ticker error");
    }
    rows = result.data;
  } else {
    rows = result;
  }

  if (!Array.isArray(rows)) {
    throw new Error(`${name}: invalid ticker response`);
  }

  let books = [];

  if (name === "WEEX") {
    const bookResult = await getJSON(config.book, name);
    books = Array.isArray(bookResult)
      ? bookResult
      : [bookResult];
  }

  const normalized = config.normalize(rows, books);
  const now = Date.now();

  return normalized.filter(x => {
    const age = now - x.time;

    return (
      typeof x.symbol === "string" &&
      x.symbol.endsWith("USDT") &&
      Number.isFinite(x.bid) &&
      Number.isFinite(x.ask) &&
      Number.isFinite(x.volume) &&
      x.bid > 0 &&
      x.ask > x.bid &&
      x.volume >= 0 &&
      (
        !x.time ||
        (age >= -10000 && age <= MAX_DATA_AGE)
      )
    );
  });
}

async function getDepth(exchange, symbol) {
  const config = EXCHANGES[exchange];
  const result = await getJSON(
    config.depth(symbol),
    exchange
  );

  let data = result;

  if (exchange === "Bitget") {
    if (result.code !== "00000") {
      throw new Error(result.msg || "Bitget depth error");
    }
    data = result.data;
  }

  if (!data || !Array.isArray(data.asks) ||
      !Array.isArray(data.bids)) {
    throw new Error(`${exchange}: invalid order book`);
  }

  return {
    asks: data.asks.map(x => [
      Number(x[0]), Number(x[1])
    ]),
    bids: data.bids.map(x => [
      Number(x[0]), Number(x[1])
    ]),
    time: Number(data.ts || data.time || Date.now())
  };
}

// Simulate buying using the available ask levels.
// Budget is in USDT.
function simulateBuy(book, budget) {
  let remaining = budget;
  let quantity = 0;
  let spent = 0;

  for (const [price, qty] of book.asks) {
    if (price <= 0 || qty <= 0) continue;

    const available = price * qty;
    const used = Math.min(remaining, available);

    quantity += used / price;
    spent += used;
    remaining -= used;

    if (remaining <= budget * 0.000001) break;
  }

  if (remaining > budget * 0.001 || quantity <= 0) {
    return null;
  }

  return {
    quantity,
    spent,
    averagePrice: spent / quantity
  };
}

// Simulate selling the acquired base-coin quantity.
function simulateSell(book, quantity) {
  let remaining = quantity;
  let received = 0;
  let sold = 0;

  for (const [price, qty] of book.bids) {
    if (price <= 0 || qty <= 0) continue;

    const used = Math.min(remaining, qty);

    received += used * price;
    sold += used;
    remaining -= used;

    if (remaining <= quantity * 0.000001) break;
  }

  if (remaining > quantity * 0.001 || sold <= 0) {
    return null;
  }

  return {
    received,
    sold,
    averagePrice: received / sold
  };
}

async function mapLimit(items, limit, callback) {
  const output = new Array(items.length);
  let next = 0;

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;

      try {
        output[index] = await callback(items[index]);
      } catch (error) {
        output[index] = {
          error: error.message || "Depth request failed"
        };
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(limit, items.length) },
      () => worker()
    )
  );

  return output;
}

function makeCandidates(markets, minVolume, minSpread) {
  const names = Object.keys(EXCHANGES);
  const candidates = [];
  const seen = new Set();

  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const first = names[i];
      const second = names[j];

      if (!markets[first] || !markets[second]) continue;

      const firstMap = new Map(
        markets[first].map(x => [x.symbol, x])
      );

      const secondMap = new Map(
        markets[second].map(x => [x.symbol, x])
      );

      for (const [symbol, a] of firstMap) {
        const b = secondMap.get(symbol);
        if (!b) continue;

        // Both exchanges must independently meet the volume floor.
        if (a.volume < minVolume || b.volume < minVolume) {
          continue;
        }

        for (const [buy, sell, buyName, sellName] of [
          [a, b, first, second],
          [b, a, second, first]
        ]) {
          const gross =
            ((sell.bid - buy.ask) / buy.ask) * 100;

          const estimatedNet =
            (
              (sell.bid * (1 - FEES[sellName])) /
              (buy.ask * (1 + FEES[buyName])) - 1
            ) * 100;

          if (estimatedNet < minSpread) continue;

          const key = `${symbol}:${buyName}:${sellName}`;
          if (seen.has(key)) continue;
          seen.add(key);

          candidates.push({
            symbol,
            buyExchange: buyName,
            sellExchange: sellName,
            buy,
            sell,
            gross
          });
        }
      }
    }
  }

  return candidates.sort(
    (a, b) => b.gross - a.gross
  );
}

async function verifyCandidate(candidate, capital) {
  const {
    symbol,
    buyExchange,
    sellExchange,
    buy,
    sell
  } = candidate;

  const [buyBook, sellBook] = await Promise.all([
    getDepth(buyExchange, symbol),
    getDepth(sellExchange, symbol)
  ]);

  const buyFee = FEES[buyExchange];
  const sellFee = FEES[sellExchange];

  // Reserve quote currency for the estimated buy fee.
  const buyBudget = capital / (1 + buyFee);

  const purchase = simulateBuy(buyBook, buyBudget);
  if (!purchase) return null;

  const sale = simulateSell(
    sellBook,
    purchase.quantity
  );

  if (!sale) return null;

  const buyCost = purchase.spent;
  const sellRevenue = sale.received;

  const totalCost = buyCost * (1 + buyFee);
  const netRevenue = sellRevenue * (1 - sellFee);

  const netProfit = netRevenue - totalCost;
  const netSpread = (netProfit / totalCost) * 100;

  return {
    symbol,
    buyExchange,
    sellExchange,

    buyPrice: purchase.averagePrice,
    sellPrice: sale.averagePrice,

    grossSpread: (
      (sale.averagePrice - purchase.averagePrice) /
      purchase.averagePrice
    ) * 100,

    netSpread,
    estimatedProfit: netProfit,

    volume: Math.min(buy.volume, sell.volume),

    orderBookChecked: true,
    marketQualified: true,
    feesEstimated: true,

    // Never claim a transfer route is verified without
    // exchange network data and withdrawal-status checks.
    executable: false,
    networkStatus: "NOT_VERIFIED"
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({
      ok: false,
      error: "Method not allowed"
    });
  }

  const minSpread = Number(req.query.minSpread ?? 1);
  const minVolume = Number(req.query.minVolume ?? 50000);
  const capital = Number(req.query.capital ?? 100);

  if (
    !Number.isFinite(minSpread) ||
    !Number.isFinite(minVolume) ||
    !Number.isFinite(capital) ||
    minSpread < 0 ||
    minVolume < 50000 ||
    capital <= 0 ||
    capital > 100000
  ) {
    return res.status(400).json({
      ok: false,
      error: "Invalid settings. Minimum volume is $50,000 USDT."
    });
  }

  const names = Object.keys(EXCHANGES);

  const responses = await Promise.allSettled(
    names.map(async name => ({
      name,
      markets: await getMarkets(name)
    }))
  );

  const markets = {};
  const errors = [];

  for (let i = 0; i < responses.length; i++) {
    const result = responses[i];

    if (result.status === "fulfilled") {
      markets[result.value.name] = result.value.markets;
    } else {
      errors.push({
        exchange: names[i],
        error: result.reason?.message || "API unavailable"
      });
    }
  }

  const candidates = makeCandidates(
    markets,
    minVolume,
    minSpread
  );

  const selected = candidates.slice(0, MAX_CANDIDATES);

  const checked = await mapLimit(
    selected,
    DEPTH_CONCURRENCY,
    async candidate => {
      try {
        return await verifyCandidate(candidate, capital);
      } catch (error) {
        return null;
      }
    }
  );

  const opportunities = checked
    .filter(x => x && x.netSpread >= minSpread)
    .sort((a, b) => b.netSpread - a.netSpread);

  return res.status(200).json({
    ok: true,
    timestamp: Date.now(),

    message: errors.length
      ? "Partial exchange data. Check exchange errors."
      : "Four-exchange market scan completed.",

    settings: {
      minSpread,
      minVolume,
      capital,
      maxDataAgeMs: MAX_DATA_AGE,
      maxDepthCandidates: MAX_CANDIDATES
    },

    exchanges: Object.fromEntries(
      names.map(name => [
        name,
        {
          connected: !!markets[name],
          markets: markets[name]?.length ?? 0
        }
      ])
    ),

    matchingCandidates: candidates.length,
    depthChecked: selected.length,
    depthLimited: candidates.length > MAX_CANDIDATES,

    networkVerification: "NOT_CONFIGURED",
    executableOpportunities: 0,

    errors,
    opportunities
  });
}
