// btc-rate.js から自動生成。直接編集しない（npm run build）
window.BtcRate = (() => {
/**
 * btc-rate 0.1.0: ビットコインの対法定通貨レートを、複数の取得元から優先順に取得する。
 *
 * - 平均はしない。優先順に1つずつ試し、最初に使えた取得元の値をそのまま返す。
 * - 1つの結果に複数の取得元の値を混ぜない。出典を1つに決められるようにするため。
 * - 依存パッケージなし。ブラウザ、Cloudflare Workers、Node.js 22 以降で動く。
 *
 * レートはすべて「1 BTC あたりの額」。通貨コードは小文字で扱う。
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** 1つの取得元を待つ上限 */
const DEFAULT_TIMEOUT_MS = 5_000;
/** 取得元の時刻がこれより古い値は「古い」とみなし、次の取得元を試す */
const DEFAULT_MAX_AGE_MS = HOUR_MS;
/** 直近の値からこの割合を超えてずれたら、別の取得元で確かめる */
const JUMP_LIMIT = 0.2;
/** 2つの取得元の値がこの割合以内なら、一致したとみなす */
const AGREE_LIMIT = 0.05;

/* ------------------------------------------------------------------ *
 * 取得元
 *
 * 取得元は次の形のオブジェクト。自分で書いて sources に加えてもよい。
 *   id            保存データに残す識別子
 *   name          画面に出す名前
 *   credit        出典表示 { text, url }
 *   commercialUse 'allowed'（可と明記）/ 'unknown'（記載なし）/ 'not-licensed'（商用ライセンスなし）
 *   supports(code)            その通貨を扱えるか
 *   fetch(codes, fetchJson)   { rates: { jpy: 値, … }, updatedAt: ミリ秒 } を返す
 *
 * commercialUse は 2026-12-22 に規約を読んだ結果。規約は変わるので、使う前に読み直すこと。
 * ------------------------------------------------------------------ */

const COINLORE_FIAT = new Set(
  ("aed afn all amd ang aoa ars aud awg azn bam bbd bdt bgn bhd bif bmd bnd bob brl bsd btn bwp byn bzd cad cdf chf clf clp " +
    "cnh cny cop crc cup cve czk djf dkk dop dzd egp ern etb eur fjd fkp gbp gel ggp ghs gip gmd gnf gtq gyd hkd hnl htg huf " +
    "idr ils imp inr iqd irr isk jep jmd jod jpy kes kgs khr kmf kpw krw kwd kyd kzt lak lbp lkr lrd lsl lyd mad mdl mga mkd " +
    "mmk mnt mop mru mur mvr mwk mxn myr mzn nad ngn nio nok npr nzd omr pab pen pgk php pkr pln pyg qar ron rsd rub rwf sar " +
    "sbd scr sdg sek sgd shp sle sos srd ssp stn svc syp szl thb tjs tmt tnd top try ttd twd tzs uah ugx usd uyu uzs ves vnd " +
    "vuv wst xaf xag xau xcd xdr xof xpf yer zar zmw").split(" ")
);
const COINLORE_BTC_ID = "90";
/** 暗号資産は通貨として指定できないため、USD 建ての価格の比から求める */
const COINLORE_CRYPTO_IDS = {
  eth: "80", ltc: "1", bch: "2321", bnb: "2710", eos: "2679",
  xrp: "58", xlm: "89", link: "2751", dot: "45219", yfi: "44710",
};
/** 1回に指定できる通貨の上限 */
const COINLORE_MAX_VS = 10;

/** CoinLore。キー不要。出典リンクが必要 */
function coinlore() {
  const isCrypto = (code) => Object.hasOwn(COINLORE_CRYPTO_IDS, code);
  return {
    id: "coinlore",
    name: "CoinLore",
    credit: { text: "Data provided by CoinLore", url: "https://www.coinlore.com/" },
    commercialUse: "allowed",
    supports: (code) => COINLORE_FIAT.has(code) || isCrypto(code),
    async fetch(codes, fetchJson) {
      const cryptos = codes.filter(isCrypto);
      const fiats = codes.filter((code) => !isCrypto(code));
      if (cryptos.length > 0 && !fiats.includes("usd")) fiats.push("usd");

      const requests = [];
      for (let i = 0; i < fiats.length; i += COINLORE_MAX_VS) {
        const vs = fiats.slice(i, i + COINLORE_MAX_VS);
        const ids = [COINLORE_BTC_ID];
        if (vs.includes("usd")) ids.push(...cryptos.map((code) => COINLORE_CRYPTO_IDS[code]));
        requests.push(fetchJson(`https://api.coinlore.net/api/v2/price/?ids=${ids.join(",")}&vs=${vs.join(",")}`));
      }
      const responses = await Promise.all(requests);

      const rates = {};
      const usdPrices = {};
      const times = [];
      for (const { data, meta } of responses) {
        times.push(Date.parse(meta.synced_at));
        for (const [code, price] of Object.entries(data[COINLORE_BTC_ID].prices)) rates[code.toLowerCase()] = toRate(price);
        for (const [id, coin] of Object.entries(data)) {
          if (coin.prices.USD !== undefined) usdPrices[id] = toRate(coin.prices.USD);
        }
      }
      for (const code of cryptos) rates[code] = usdPrices[COINLORE_BTC_ID] / usdPrices[COINLORE_CRYPTO_IDS[code]];
      return { rates, updatedAt: Math.min(...times) };
    },
  };
}

const MEMPOOL_CURRENCIES = new Set(["usd", "eur", "gbp", "cad", "chf", "aud", "jpy"]);

/** mempool.space。キー不要。商用利用の可否は規約に記載がない */
function mempoolSpace() {
  return {
    id: "mempool",
    name: "mempool.space",
    credit: { text: "mempool.space", url: "https://mempool.space/" },
    commercialUse: "unknown",
    supports: (code) => MEMPOOL_CURRENCIES.has(code),
    async fetch(codes, fetchJson) {
      const body = await fetchJson("https://mempool.space/api/v1/prices");
      return {
        rates: Object.fromEntries(codes.map((code) => [code, body[code.toUpperCase()]])),
        updatedAt: body.time * 1000,
      };
    },
  };
}

const COINGECKO_PUBLIC_ENDPOINT = "https://api.coingecko.com/api/v3/simple/price";

/**
 * CoinGecko。
 * 何も渡さなければキーなしの公開 API を使う。商用ライセンスは付かない。
 * 有料プランを使うときは、キーをブラウザに出さないよう自分のサーバー（Workers など）で中継し、
 * その URL を endpoint に渡して commercialUse を 'allowed' にする。
 */
function coingecko({ endpoint = COINGECKO_PUBLIC_ENDPOINT, commercialUse = "not-licensed" } = {}) {
  return {
    id: "coingecko",
    name: "CoinGecko",
    credit: { text: "Data provided by CoinGecko", url: "https://www.coingecko.com/en/api" },
    commercialUse,
    supports: () => true,
    async fetch(codes, fetchJson) {
      const query = `ids=bitcoin&vs_currencies=${codes.join(",")}&include_last_updated_at=true&precision=full`;
      const { last_updated_at: updatedAt, ...rates } = (await fetchJson(`${endpoint}?${query}`)).bitcoin;
      return { rates, updatedAt: updatedAt * 1000 };
    },
  };
}

/* ------------------------------------------------------------------ *
 * 取得（保存なし）
 * ------------------------------------------------------------------ */

/** どの取得元からも使える値が得られなかったときのエラー。errors に取得元ごとの理由が入る */
class BtcRateError extends Error {
  constructor(errors) {
    super(`BTC rate unavailable (${errors.map(({ source, message }) => `${source}: ${message}`).join("; ")})`);
    this.name = "BtcRateError";
    this.errors = errors;
  }
}

/**
 * 優先順に取得し、必要な通貨がそろった最初の取得元の値を返す。
 *
 * @param {object} options
 * @param {string[]} options.codes 通貨コード（例: ["jpy", "usd"]）
 * @param {object[]} options.sources 取得元。先頭ほど優先
 * @param {Record<string, number>|null} [options.reference] 直近のレート。急な変化を見つけるのに使う
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxAgeMs]
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now]
 * @returns {Promise<{rates: Record<string, number>, missing: string[], updatedAt: number, stale: boolean, source: object, errors: object[]}>}
 *   missing は、その取得元にレートがなかった通貨。stale は、古い値しか得られなかったとき true。
 */
async function fetchBtcRates({
  codes,
  sources,
  reference = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  fetch: fetchFn = (...args) => globalThis.fetch(...args),
  now = Date.now,
}) {
  const wanted = normalizeCodes(codes);
  const errors = [];
  const jumped = [];
  let bestPartial = null;
  let newestStale = null;

  for (const source of orderByCoverage(sources, wanted)) {
    let result;
    try {
      result = await readSource(source, wanted, (url) => fetchJson(url, fetchFn, timeoutMs));
    } catch (error) {
      errors.push({ source: source.id, message: error.message });
      continue;
    }

    if (now() - result.updatedAt > maxAgeMs) {
      errors.push({ source: source.id, message: "stale data" });
      if (!newestStale || result.updatedAt > newestStale.updatedAt) newestStale = result;
      continue;
    }

    if (reference && !isClose(result.rates, reference, JUMP_LIMIT)) {
      // 本当に急変したのなら、別の取得元も近い値になるはず
      const confirmed = jumped.find((other) => isClose(result.rates, other.rates, AGREE_LIMIT));
      if (confirmed) return { ...confirmed, stale: false, errors };
      errors.push({ source: source.id, message: "unconfirmed price jump" });
      jumped.push(result);
      continue;
    }

    if (result.missing.length > 0) {
      // 足りない通貨がある。全部そろう取得元がほかになければ、欠けがいちばん少ないものを使う
      errors.push({ source: source.id, message: `missing ${result.missing.join(", ")}` });
      if (!bestPartial || result.missing.length < bestPartial.missing.length) bestPartial = result;
      continue;
    }

    return { ...result, stale: false, errors };
  }

  if (bestPartial) return { ...bestPartial, stale: false, errors };
  if (newestStale) return { ...newestStale, stale: true, errors };
  throw new BtcRateError(errors);
}

/** 必要な通貨をすべて扱える取得元を先に、一部だけ扱える取得元を後に並べる */
function orderByCoverage(sources, codes) {
  const full = sources.filter((source) => codes.every((code) => source.supports(code)));
  const partial = sources.filter((source) => !full.includes(source) && codes.some((code) => source.supports(code)));
  return [...full, ...partial];
}

async function readSource(source, codes, fetchJsonForSource) {
  const { rates: rawRates, updatedAt } = await source.fetch(codes.filter((code) => source.supports(code)), fetchJsonForSource);
  if (!Number.isFinite(updatedAt)) throw new Error("invalid timestamp");

  const rates = {};
  const missing = [];
  for (const code of codes) {
    const rate = toRate(rawRates[code]);
    if (rate === null) missing.push(code);
    else rates[code] = rate;
  }
  if (Object.keys(rates).length === 0) throw new Error("no usable rates");
  return { rates, missing, updatedAt, source };
}

async function fetchJson(url, fetchFn, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    const response = await fetchFn(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 正の有限の数だけを通す。CoinLore は数値を文字列で返す */
function toRate(value) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : null;
}

/** 両方にある通貨がすべて limit 以内の差なら true。共通の通貨がなければ比べられないので true */
function isClose(rates, others, limit) {
  return Object.keys(rates)
    .filter((code) => toRate(others[code]) !== null)
    .every((code) => Math.abs(rates[code] / others[code] - 1) <= limit);
}

function normalizeCodes(codes) {
  const normalized = [...new Set(codes.map((code) => code.toLowerCase()))];
  if (normalized.length === 0) throw new TypeError("codes must not be empty");
  return normalized;
}

/* ------------------------------------------------------------------ *
 * 取得（保存あり）
 * ------------------------------------------------------------------ */

/**
 * 取得した値を保存し、新しいうちは使い回すクライアントを作る。
 *
 * @param {object} options
 * @param {object[]} options.sources 取得元。先頭ほど優先
 * @param {Storage|null} [options.storage] getItem / setItem / removeItem を持つもの。既定は localStorage
 * @param {string} [options.storageKey]
 * @param {number} [options.refreshMs] 取得してからこの時間は再取得しない
 * @param {number} [options.keepMs] 新しい値が得られないとき、この時間までの値なら古い値として返す
 * @param {(errors: object[]) => void} [options.onErrors] 失敗した取得元があったときに呼ぶ
 * 残りの項目は fetchBtcRates と同じ。
 */
function createRateClient({
  sources,
  storage = defaultStorage(),
  storageKey = "btcRate",
  refreshMs = 10 * MINUTE_MS,
  keepMs = 24 * HOUR_MS,
  onErrors = () => {},
  now = Date.now,
  ...fetchOptions
}) {
  const inFlight = new Map();
  // 保存できない環境でも、ページを開いている間は使い回す
  let cached = load();

  function load() {
    try {
      const saved = JSON.parse(storage.getItem(storageKey));
      const source = sources.find(({ id }) => id === saved.sourceId);
      const valid = source && saved.rates && Array.isArray(saved.missing) &&
        Number.isFinite(saved.updatedAt) && Number.isFinite(saved.fetchedAt);
      return valid ? { ...saved, source } : null;
    } catch {
      return null;
    }
  }

  function save(entry) {
    cached = entry;
    try {
      const { source, ...rest } = entry;
      storage.setItem(storageKey, JSON.stringify({ ...rest, sourceId: source.id }));
    } catch {
      // 容量不足やプライベートモード。メモリ上の値で続ける
    }
  }

  function dropExpired() {
    if (!cached || now() - cached.updatedAt <= keepMs) return;
    cached = null;
    try {
      storage.removeItem(storageKey);
    } catch {
      // 消せなくても、期限切れの値は次も使わない
    }
  }

  function present(entry, codes, status) {
    const rates = {};
    for (const code of codes) {
      if (entry.rates[code] !== undefined) rates[code] = entry.rates[code];
    }
    return {
      rates,
      missing: codes.filter((code) => rates[code] === undefined),
      updatedAt: entry.updatedAt,
      source: entry.source,
      status,
    };
  }

  function isFresh(entry, codes) {
    const age = now() - entry.fetchedAt;
    const covered = codes.every((code) => entry.rates[code] !== undefined || entry.missing.includes(code));
    return !entry.stale && covered && age >= 0 && age < refreshMs;
  }

  async function refresh(codes) {
    try {
      const { errors, ...result } = await fetchBtcRates({ ...fetchOptions, codes, sources, now, reference: cached?.rates });
      if (errors.length > 0) onErrors(errors);
      if (result.stale) {
        if (cached && cached.updatedAt >= result.updatedAt) return present(cached, codes, "stale");
        if (now() - result.updatedAt > keepMs) return null;
      }
      save({ ...result, fetchedAt: now() });
      return present(result, codes, result.stale ? "stale" : "live");
    } catch (error) {
      if (!(error instanceof BtcRateError)) throw error;
      onErrors(error.errors);
      return cached ? present(cached, codes, "stale") : null;
    }
  }

  return {
    /**
     * @param {string[]} codes
     * @param {{force?: boolean}} [options] force: 保存した値が新しくても取り直す
     * @returns {Promise<{rates: Record<string, number>, missing: string[], updatedAt: number, source: object, status: 'live'|'cached'|'stale'}|null>}
     *   keepMs 以内の値がどこからも得られなければ null
     */
    async getRates(codes, { force = false } = {}) {
      const wanted = normalizeCodes(codes);
      dropExpired();
      if (!force && cached && isFresh(cached, wanted)) return present(cached, wanted, "cached");

      const key = wanted.toSorted().join(",");
      if (!inFlight.has(key)) inFlight.set(key, refresh(wanted).finally(() => inFlight.delete(key)));
      return inFlight.get(key);
    },
  };
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

return { coinlore, mempoolSpace, coingecko, BtcRateError, fetchBtcRates, createRateClient };
})();
