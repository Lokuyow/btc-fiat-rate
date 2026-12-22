import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { BtcRateError, coingecko, coinlore, createRateClient, fetchBtcRates, mempoolSpace } from "../btc-rate.js";

const NOW = Date.parse("2026-12-22T05:10:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const now = () => NOW;

/** ホスト名ごとに応答を決める fetch。値が関数なら呼び出し、Error なら失敗、数値なら HTTP ステータス */
function fakeFetch(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(new URL(url));
    const entry = responses[new URL(url).hostname];
    const body = typeof entry === "function" ? await entry(new URL(url), init) : entry;
    if (body instanceof Error) throw body;
    if (typeof body === "number") return { ok: false, status: body };
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetch, calls, hosts: () => calls.map(({ hostname }) => hostname) };
}

const LORE = "api.coinlore.net";
const MEMPOOL = "mempool.space";
const GECKO = "api.coingecko.com";

/** 2026-12-22 の実際の応答と同じ形（数値は文字列、キーは指定した ID） */
const loreBody = (prices, { at = "2026-12-22T05:08:01Z", coins = {} } = {}) => ({
  data: { 90: { id: "90", symbol: "BTC", prices }, ...coins },
  meta: { synced_at: at, vs: Object.keys(prices), not_found: [] },
});
const mempoolBody = (prices, ageMs = 5 * MINUTE) => ({ time: (NOW - ageMs) / 1000, ...prices });
const geckoBody = (prices, ageMs = MINUTE) => ({ bitcoin: { ...prices, last_updated_at: (NOW - ageMs) / 1000 } });

const all = [coinlore(), mempoolSpace(), coingecko()];

describe("優先順の切り替え", () => {
  test("先頭の取得元が使えれば、ほかには接続しない", async () => {
    const net = fakeFetch({ [LORE]: loreBody({ JPY: "7374121.380656785", USD: "45602.587368421" }) });
    const result = await fetchBtcRates({ codes: ["JPY", "usd"], sources: all, fetch: net.fetch, now });
    assert.deepEqual(result.rates, { jpy: 7374121.380656785, usd: 45602.587368421 });
    assert.equal(result.source.name, "CoinLore");
    assert.equal(result.updatedAt, Date.parse("2026-12-22T05:08:01Z"));
    assert.equal(result.stale, false);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(net.hosts(), [LORE]);
  });

  for (const [name, broken] of [
    ["通信エラー", new Error("offline")],
    ["HTTP 429", 429],
    ["想定外の形", { error: { code: "x" } }],
    ["0 の値", loreBody({ JPY: "0" })],
    ["空文字の値", loreBody({ JPY: "" })],
    ["時刻が読めない", loreBody({ JPY: "7300000" }, { at: "?" })],
  ]) {
    test(`${name}なら次の取得元に切り替え、値を混ぜない`, async () => {
      const net = fakeFetch({ [LORE]: broken, [MEMPOOL]: mempoolBody({ JPY: 7_250_000, USD: 44_800 }) });
      const result = await fetchBtcRates({ codes: ["jpy"], sources: all, fetch: net.fetch, now });
      assert.deepEqual(result.rates, { jpy: 7_250_000 });
      assert.equal(result.source.id, "mempool");
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0].source, "coinlore");
    });
  }

  test("応答がなければ時間切れで次へ進む", async () => {
    const hang = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const net = fakeFetch({ [LORE]: hang, [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) });
    const result = await fetchBtcRates({ codes: ["jpy"], sources: all, fetch: net.fetch, now, timeoutMs: 10 });
    assert.equal(result.source.id, "mempool");
    assert.match(result.errors[0].message, /timed out/);
  });

  test("全部失敗したら、取得元ごとの理由つきでエラーになる", async () => {
    const net = fakeFetch({ [LORE]: 500, [MEMPOOL]: 429, [GECKO]: new Error("offline") });
    await assert.rejects(fetchBtcRates({ codes: ["jpy"], sources: all, fetch: net.fetch, now }), (error) => {
      assert.ok(error instanceof BtcRateError);
      assert.deepEqual(error.errors.map(({ source }) => source), ["coinlore", "mempool", "coingecko"]);
      return true;
    });
  });

  test("全通貨を扱える取得元を先に試し、一部だけの取得元は最後にする", async () => {
    const net = fakeFetch({ [LORE]: 500, [GECKO]: 500, [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) });
    const result = await fetchBtcRates({ codes: ["jpy", "eth"], sources: all, fetch: net.fetch, now });
    assert.deepEqual(net.hosts(), [LORE, GECKO, MEMPOOL]);
    assert.deepEqual(result.rates, { jpy: 7_250_000 });
    assert.deepEqual(result.missing, ["eth"]);
  });
});

test("一部の通貨が欠けていれば次を試し、そろう取得元がなければ欠けの少ないものを使う", async () => {
  const net = fakeFetch({ [LORE]: loreBody({ USD: "45602" }), [MEMPOOL]: mempoolBody({ JPY: -1, USD: 44_800 }), [GECKO]: geckoBody({ jpy: 7_300_000, usd: 45_000 }) });
  const complete = await fetchBtcRates({ codes: ["jpy", "usd"], sources: all, fetch: net.fetch, now });
  assert.equal(complete.source.id, "coingecko");
  const partial = await fetchBtcRates({ codes: ["jpy", "usd"], sources: all.slice(0, 2), fetch: net.fetch, now });
  assert.equal(partial.source.id, "coinlore");
  assert.deepEqual(partial.missing, ["jpy"]);
});

describe("古い値と急な変化", () => {
  test("古い値なら次を試し、全部古ければいちばん新しいものを stale で返す", async () => {
    const net = fakeFetch({
      [LORE]: loreBody({ JPY: "7000000" }, { at: "2026-12-22T00:00:00Z" }),
      [MEMPOOL]: mempoolBody({ JPY: 7_100_000 }, 2 * HOUR),
    });
    const result = await fetchBtcRates({ codes: ["jpy"], sources: [coinlore(), mempoolSpace()], fetch: net.fetch, now });
    assert.equal(result.stale, true);
    assert.equal(result.source.id, "mempool");
  });

  const reference = { jpy: 7_300_000 };

  test("1つだけ桁違いなら捨てて、次の取得元を使う", async () => {
    const net = fakeFetch({ [LORE]: loreBody({ JPY: "73000" }), [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) });
    const result = await fetchBtcRates({ codes: ["jpy"], sources: all, reference, fetch: net.fetch, now });
    assert.equal(result.rates.jpy, 7_250_000);
  });

  test("2つの取得元が一致すれば本当の急変とみなし、優先順の高いほうを返す", async () => {
    const net = fakeFetch({ [LORE]: loreBody({ JPY: "5000000" }), [MEMPOOL]: mempoolBody({ JPY: 5_100_000 }) });
    const result = await fetchBtcRates({ codes: ["jpy"], sources: all, reference, fetch: net.fetch, now });
    assert.equal(result.rates.jpy, 5_000_000);
    assert.equal(result.source.id, "coinlore");
  });

  test("急変を確かめられなければエラーにする", async () => {
    const net = fakeFetch({ [LORE]: loreBody({ JPY: "73000" }), [MEMPOOL]: 500, [GECKO]: 500 });
    await assert.rejects(fetchBtcRates({ codes: ["jpy"], sources: all, reference, fetch: net.fetch, now }), /unconfirmed price jump/);
  });
});

describe("取得元ごとの形式", () => {
  test("CoinLore: 暗号資産は USD 建ての比で求め、頼まれていない USD は返さない", async () => {
    const net = fakeFetch({
      [LORE]: loreBody({ JPY: "7374121", USD: "45602.587368421" }, { coins: { 80: { id: "80", prices: { JPY: "241002", USD: "1490.39" } } } }),
    });
    const result = await fetchBtcRates({ codes: ["jpy", "eth"], sources: [coinlore()], fetch: net.fetch, now });
    assert.equal(net.calls[0].searchParams.get("ids"), "90,80");
    assert.equal(net.calls[0].searchParams.get("vs"), "jpy,usd");
    assert.deepEqual(Object.keys(result.rates), ["jpy", "eth"]);
    assert.ok(Math.abs(result.rates.eth - 30.5977) < 0.001);
  });

  test("CoinLore: 通貨が 10 を超えたら分けて取得し、古いほうの時刻を使う", async () => {
    const codes = ["jpy", "usd", "eur", "gbp", "aud", "cad", "chf", "cny", "krw", "twd", "inr"];
    let call = 0;
    const net = fakeFetch({
      [LORE]: (url) => loreBody(
        Object.fromEntries(url.searchParams.get("vs").split(",").map((code) => [code.toUpperCase(), "100"])),
        { at: `2026-12-22T05:0${8 - call++}:00Z` }
      ),
    });
    const result = await fetchBtcRates({ codes, sources: [coinlore()], fetch: net.fetch, now });
    assert.equal(net.calls.length, 2);
    assert.deepEqual(Object.keys(result.rates), codes);
    assert.equal(result.updatedAt, Date.parse("2026-12-22T05:07:00Z"));
  });

  test("おいくらサッツの全通貨を CoinLore が扱える", () => {
    const codes = ("eth ltc bch bnb eos xrp xlm link dot yfi usd aed ars aud bdt bhd bmd brl cad chf clp cny czk dkk eur gbp gel hkd huf " +
      "idr ils inr jpy krw kwd lkr mmk mxn myr ngn nok nzd php pkr pln rub sar sek sgd thb try twd uah vnd zar xdr xag xau").split(" ");
    assert.equal(codes.length, 58);
    assert.deepEqual(codes.filter((code) => !coinlore().supports(code)), []);
  });

  test("CoinGecko: 中継先の URL に差し替えられる", async () => {
    const net = fakeFetch({ "example.test": geckoBody({ jpy: 7_300_000 }) });
    const source = coingecko({ endpoint: "https://example.test/rate", commercialUse: "allowed" });
    const result = await fetchBtcRates({ codes: ["jpy"], sources: [source], fetch: net.fetch, now });
    assert.deepEqual(result.rates, { jpy: 7_300_000 });
    assert.equal(net.calls[0].pathname, "/rate");
  });
});

describe("保存つきのクライアント", () => {
  function memoryStorage(initial = {}) {
    const data = new Map(Object.entries(initial));
    return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: (key) => data.delete(key) };
  }

  function setup(responses, { storage = memoryStorage(), ...options } = {}) {
    const clock = { ms: NOW };
    const net = fakeFetch(responses);
    const make = () => createRateClient({ sources: [mempoolSpace(), coingecko()], storage, fetch: net.fetch, now: () => clock.ms, ...options });
    return { clock, net, storage, make, client: make() };
  }

  test("新しいうちは、ページをまたいでも再取得しない", async () => {
    const { client, make, net, clock } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) });
    assert.equal((await client.getRates(["jpy"])).status, "live");
    clock.ms += 9 * MINUTE;
    const again = await make().getRates(["jpy"]);
    assert.equal(again.status, "cached");
    assert.equal(again.source.name, "mempool.space");
    assert.equal(net.calls.length, 1);
    await client.getRates(["jpy"], { force: true });
    assert.equal(net.calls.length, 2);
  });

  test("同時に呼んでも取得は1回", async () => {
    const { client, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000, USD: 44_800 }) });
    await Promise.all([client.getRates(["jpy", "usd"]), client.getRates(["usd", "jpy"])]);
    assert.equal(net.calls.length, 1);
  });

  test("全部失敗したら 24 時間以内の値を stale で返し、それより古ければ消して null", async () => {
    const responses = { [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }), [GECKO]: 500 };
    const failures = [];
    const { client, clock, storage } = setup(responses, { onErrors: (errors) => failures.push(errors) });
    await client.getRates(["jpy"]);
    responses[MEMPOOL] = 500;
    clock.ms += 23 * HOUR;
    const stale = await client.getRates(["jpy"]);
    assert.equal(stale.status, "stale");
    assert.equal(stale.rates.jpy, 7_250_000);
    assert.equal(failures.length, 1);
    clock.ms += HOUR;
    assert.equal(await client.getRates(["jpy"]), null);
    assert.equal(storage.data.size, 0);
  });

  test("取得元の値そのものが keepMs より古ければ使わない", async () => {
    const { client } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }, 3 * HOUR), [GECKO]: 500 }, { keepMs: 2 * HOUR });
    assert.equal(await client.getRates(["jpy"]), null);
  });

  test("壊れた保存データや、保存できない環境でも動く", async () => {
    const throwing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
    for (const storage of [null, throwing, memoryStorage({ btcRate: "[1,2" }), memoryStorage({ btcRate: "null" })]) {
      const { client, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) }, { storage });
      assert.equal((await client.getRates(["jpy"])).rates.jpy, 7_250_000);
      assert.equal((await client.getRates(["jpy"])).status, "cached");
      assert.equal(net.calls.length, 1);
    }
  });
});

test("<script> 用の版が window.BtcRate を作る", async () => {
  const window = {};
  const code = await readFile(new URL("../dist/btc-rate.global.js", import.meta.url), "utf8");
  runInNewContext(code, { window });
  assert.deepEqual(Object.keys(window.BtcRate).sort(), ["BtcRateError", "coingecko", "coinlore", "createRateClient", "fetchBtcRates", "mempoolSpace"]);
});
