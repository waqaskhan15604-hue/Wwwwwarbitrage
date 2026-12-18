
const EXCHANGES = {
  Binance: {
    url: "https://data-api.binance.vision/api/v3/ticker/24hr",
    normalize: data => data.map(x => ({
      symbol: x.symbol,
      bid: Number(x.bidPrice),
      ask: Number(x.askPrice),
      bidQty: Number(x.bidQty),
      askQty: Number(x.askQty),
      volume: Number(x.quoteVolume),
      time: Number(x.closeTime)
    }))
  },

  Bitget: {
    url: "https://api.bitget.com/api/v2/spot/market/tickers",
    normalize: data => data.map(x => ({
      symbol: x.symbol,
      bid: Number(x.bidPr),
      ask: Number(x.askPr),
      bidQty: Number(x.bidSz),
      askQty: Number(x.askSz),
      volume: Number(x.usdtVolume),
      time: Number(x.ts)
    }))
  },

  MEXC: {
    url: "https://api.mexc.com/api/v3/ticker/24hr",
    normalize: data => data.map(x => ({
      symbol: x.symbol,
      bid: Number(x.bidPrice),
      ask: Number(x.askPrice),
      bidQty: Number(x.bidQty),
      askQty: Number(x.askQty),
      volume: Number(x.quoteVolume),
      time: Number(x.closeTime)
    }))
  }
};

// Default estimated taker fees: 0.10% per exchange.
// Replace with your actual account fee rates when known.
const FEES = {
  Binance: Number(process.env.BINANCE_TAKER_FEE ?? 0.001),
  Bitget: Number(process.env.BITGET_TAKER_FEE ?? 0.001),
  MEXC: Number(process.env.MEXC_TAKER_FEE ?? 0.001)
};

const MAX_DATA_AGE = 30000;

async function getMarkets(name) {
  const exchange = EXCHANGES[name];

  const response = await fetch(exchange.url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error(`${name} HTTP ${response.status}`);
  }

  const result = await response.json();

  let rows;

  if (name === "Bitget") {
    if (result.code !== "00000") {
      throw new Error(result.msg || "Bitget API error");
    }
    rows = result.data;
  } else {
    rows = result;
  }

  if (!Array.isArray(rows)) {
    throw new Error(`${name}: invalid ticker response`);
  }

  const now = Date.now();

  return exchange.normalize(rows).filter(x => {
    const age = now - x.time;

    return (
      x.symbol &&
      x.symbol.endsWith("USDT") &&
      Number.isFinite(x.bid) &&
      Number.isFinite(x.ask) &&
      Number.isFinite(x.bidQty) &&
      Number.isFinite(x.askQty) &&
      Number.isFinite(x.volume) &&
      x.bid > 0 &&
      x.ask > x.bid &&
      x.bidQty > 0 &&
      x.askQty > 0 &&
      x.volume >= 0 &&
      x.time > 0 &&
      age >= -5000 &&
      age <= MAX_DATA_AGE
    );
  });
}

function compare(buy, sell, symbol, capital, minVolume, minSpread) {
  const buyPrice = buy.ask;
  const sellPrice = sell.bid;

  const volume = Math.min(buy.volume, sell.volume);

  if (volume < minVolume) return null;

  const quantity = capital / buyPrice;

  // Verify that the visible best ask and best bid
  // can support the requested trade size.
  if (buy.askQty < quantity || sell.bidQty < quantity) {
    return null;
  }

  const grossSpread =
    ((sellPrice - buyPrice) / buyPrice) * 100;

  const buyFee = FEES[buy.exchange];
  const sellFee = FEES[sell.exchange];

  const netSpread =
    (
      (sellPrice * (1 - sellFee)) /
      (buyPrice * (1 + buyFee)) - 1
    ) * 100;

  if (netSpread < minSpread) return null;

  return {
    symbol,
    buyExchange: buy.exchange,
    sellExchange: sell.exchange,
    buyPrice,
    sellPrice,
    grossSpread,
    netSpread,
    estimatedProfit: capital * netSpread / 100,
    volume,

    // Network verification is a separate next stage.
    // Never call a price spread executable without it.
    executable: false,
    networkStatus: "NOT_VERIFIED",
    marketQualified: true,
    feesEstimated: true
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
    minVolume < 0 ||
    capital <= 0 ||
    capital > 100000
  ) {
    return res.status(400).json({
      ok: false,
      error: "Invalid scanner settings"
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

  const opportunities = [];
  const comparisons = [
    ["Binance", "Bitget"],
    ["Binance", "MEXC"],
    ["Bitget", "MEXC"]
  ];

  for (const [first, second] of comparisons) {
    if (!markets[first] || !markets[second]) continue;

    const firstMap = new Map(
      markets[first].map(x => [x.symbol, {
        ...x,
        exchange: first
      }])
    );

    const secondMap = new Map(
      markets[second].map(x => [x.symbol, {
        ...x,
        exchange: second
      }])
    );

    for (const [symbol, a] of firstMap) {
      const b = secondMap.get(symbol);
      if (!b) continue;

      const directions = [
        [a, b],
        [b, a]
      ];

      for (const [buy, sell] of directions) {
        const result = compare(
          buy,
          sell,
          symbol,
          capital,
          minVolume,
          minSpread
        );

        if (result) opportunities.push(result);
      }
    }
  }

  opportunities.sort(
    (a, b) => b.netSpread - a.netSpread
  );

  return res.status(200).json({
    ok: true,
    timestamp: Date.now(),
    message: errors.length
      ? "Partial exchange data. Check exchange errors."
      : "Live market comparison completed.",
    settings: {
      minSpread,
      minVolume,
      capital,
      maxDataAgeMs: MAX_DATA_AGE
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
    errors,
    opportunities
  });
}
