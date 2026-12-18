
import crypto from "node:crypto";

function sign(secret, query) {
  return crypto
    .createHmac("sha256", secret)
    .update(query)
    .digest("hex");
}

async function signedRequest(base, path, key, secret) {
  const params = new URLSearchParams({
    timestamp: String(Date.now()),
    recvWindow: "10000"
  });

  const query = params.toString();
  const signature = sign(secret, query);

  const response = await fetch(
    `${base}${path}?${query}&signature=${signature}`,
    {
      headers: {
        "X-MBX-APIKEY": key,
        "Accept": "application/json"
      },
      signal: AbortSignal.timeout(12000)
    }
  );

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return response.json();
}

async function getBinance() {
  const key = process.env.BINANCE_API_KEY;
  const secret = process.env.BINANCE_API_SECRET;

  if (!key || !secret) {
    throw new Error("API credentials not configured");
  }

  const data = await signedRequest(
    "https://api.binance.com",
    "/sapi/v1/capital/config/getall",
    key,
    secret
  );

  return data.flatMap(coin =>
    (coin.networkList || []).map(n => ({
      coin: coin.coin,
      network: n.network,
      deposit: coin.depositAllEnable && n.depositEnable,
      withdraw: coin.withdrawAllEnable && n.withdrawEnable
    }))
  );
}

async function getBitget() {
  const response = await fetch(
    "https://api.bitget.com/api/v3/market/coins",
    { signal: AbortSignal.timeout(12000) }
  );

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const result = await response.json();

  if (result.code !== "00000") {
    throw new Error(result.msg || "Bitget API error");
  }

  return (result.data || []).flatMap(coin =>
    (coin.chains || []).map(n => ({
      coin: coin.coin,
      network: n.chain,
      deposit: String(n.rechargeable).toLowerCase() === "true",
      withdraw: String(n.withdrawable).toLowerCase() === "true"
    }))
  );
}

async function getMexc() {
  const key = process.env.MEXC_API_KEY;
  const secret = process.env.MEXC_API_SECRET;

  if (!key || !secret) {
    throw new Error("API credentials not configured");
  }

  const data = await signedRequest(
    "https://api.mexc.com",
    "/api/v3/capital/config/getall",
    key,
    secret
  );

  return data.flatMap(coin =>
    (coin.networkList || []).map(n => ({
      coin: coin.coin,
      network: n.netWork || n.network,
      deposit: n.depositEnable === true,
      withdraw: n.withdrawEnable === true
    }))
  );
}

const sources = {
  Binance: getBinance,
  Bitget: getBitget,
  MEXC: getMexc
};

function normalize(network) {
  return String(network || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({
      ok: false,
      error: "Method not allowed"
    });
  }

  const coin = String(req.query.coin || "")
    .toUpperCase()
    .trim();

  if (!/^[A-Z0-9]{2,20}$/.test(coin)) {
    return res.status(400).json({
      ok: false,
      error: "Provide a valid coin symbol"
    });
  }

  const results = await Promise.allSettled(
    Object.entries(sources).map(async ([name, fn]) => ({
      name,
      networks: await fn()
    }))
  );

  const exchanges = {};
  const errors = [];

  results.forEach((result, index) => {
    const name = Object.keys(sources)[index];

    if (result.status === "fulfilled") {
      exchanges[name] = result.value.networks.filter(
        x => x.coin === coin && x.network
      );
    } else {
      exchanges[name] = [];
      errors.push({
        exchange: name,
        error: result.reason?.message || "Network check failed"
      });
    }
  });

  const matched = [];

  for (const a of exchanges.Binance || []) {
    for (const b of exchanges.Bitget || []) {
      for (const c of exchanges.MEXC || []) {
        if (
          normalize(a.network) === normalize(b.network) &&
          normalize(b.network) === normalize(c.network)
        ) {
          matched.push({
            network: a.network,
            Binance: {
              deposit: a.deposit,
              withdraw: a.withdraw
            },
            Bitget: {
              deposit: b.deposit,
              withdraw: b.withdraw
            },
            MEXC: {
              deposit: c.deposit,
              withdraw: c.withdraw
            }
          });
        }
      }
    }
  }

  const verified = matched.filter(n =>
    n.Binance.deposit &&
    n.Binance.withdraw &&
    n.Bitget.deposit &&
    n.Bitget.withdraw &&
    n.MEXC.deposit &&
    n.MEXC.withdraw
  );

  return res.status(200).json({
    ok: true,
    coin,
    verified,
    matched,
    errors,
    message: errors.length
      ? "Some exchanges could not verify network status."
      : verified.length
        ? "Matching open networks verified."
        : "No matching fully open network found."
  });
}
