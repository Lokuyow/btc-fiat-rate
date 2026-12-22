import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { BtcRateError, coingecko, coinlore, createRateClient, defaultSources, fetchBtcRates, mempoolSpace } from "../btc-fiat-rate.js";

const NOW = Date.parse("2026-12-22T05:10:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const now = () => NOW;

/** ホスト名ごとに応答を決める fetch。値が関数なら呼び出し、Error なら失敗、数値なら HTTP ステータス、文字列なら本文そのもの */
function fakeFetch(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(new URL(url));
    const entry = responses[new URL(url).hostname];
    const body = typeof entry === "function" ? await entry(new URL(url), init) : entry;
    if (body instanceof Error) throw body;
    if (typeof body === "number") return { ok: false, status: body };
    return { ok: true, status: 200, json: async () => (typeof body === "string" ? JSON.parse(body) : body) };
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

describe("優先順の切り替え", () => {
  test("既定の並びは CoinGecko、CoinLore、mempool.space", () => {
    assert.deepEqual(defaultSources().map(({ id }) => id), ["coingecko", "coinlore", "mempool"]);
  });

  test("Object.hasOwn のない古いブラウザでも取得できる", async (t) => {
    const { hasOwn } = Object;
    t.after(() => { Object.hasOwn = hasOwn; });
    delete Object.hasOwn;
    const net = fakeFetch({ [GECKO]: 429, [LORE]: loreBody({ JPY: "7250000.00" }) });
    const result = await fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now });
    assert.equal(result.source.id, "coinlore");
  });

  test("先頭の取得元が使えれば、ほかには接続しない", async () => {
    const net = fakeFetch({ [GECKO]: geckoBody({ jpy: 7374121.380656785, usd: 45602.587368421 }) });
    const result = await fetchBtcRates({ codes: ["JPY", "usd"], fetch: net.fetch, now });
    assert.deepEqual(result.rates, { jpy: 7374121.380656785, usd: 45602.587368421 });
    assert.equal(result.source.name, "CoinGecko");
    assert.equal(result.updatedAt, NOW - MINUTE);
    assert.equal(result.stale, false);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(net.hosts(), [GECKO]);
    assert.equal(net.calls[0].searchParams.get("vs_currencies"), "jpy,usd");
  });

  for (const [name, broken] of [
    ["通信エラーや、CORS で読めない応答", new TypeError("Failed to fetch")],
    ["回数制限（HTTP 429）", 429],
    ["アクセス拒否（HTTP 403）", 403],
    ["HTTP 200 で返る確認ページの HTML", "<!DOCTYPE html><title>Just a moment...</title>"],
    ["null", null],
    ["想定外の形", { status: { error_code: 429 } }],
    ["0 の値", geckoBody({ jpy: 0 })],
    ["空文字の値", geckoBody({ jpy: "" })],
    ["時刻がない", { bitcoin: { jpy: 7_300_000 } }],
  ]) {
    test(`${name}なら次の取得元に切り替え、値を混ぜない`, async () => {
      const net = fakeFetch({ [GECKO]: broken, [LORE]: loreBody({ JPY: "7250000", USD: "44800" }) });
      const result = await fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now });
      assert.deepEqual(result.rates, { jpy: 7_250_000 });
      assert.equal(result.source.id, "coinlore");
      assert.deepEqual(result.errors.map(({ source }) => source), ["coingecko"]);
      assert.deepEqual(net.hosts(), [GECKO, LORE]);
    });
  }

  test("CoinGecko も CoinLore も使えなければ mempool.space を使う", async () => {
    const net = fakeFetch({ [GECKO]: 429, [LORE]: 429, [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) });
    const result = await fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now });
    assert.equal(result.source.id, "mempool");
    assert.deepEqual(result.errors.map(({ message }) => message), ["HTTP 429", "HTTP 429"]);
  });

  test("応答がなければ時間切れで次へ進む", async () => {
    const hang = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const net = fakeFetch({ [GECKO]: hang, [LORE]: loreBody({ JPY: "7250000" }) });
    const result = await fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now, timeoutMs: 10 });
    assert.equal(result.source.id, "coinlore");
    assert.match(result.errors[0].message, /timed out/);
  });

  test("全部失敗したら、取得元ごとの理由つきでエラーになる", async () => {
    const net = fakeFetch({ [LORE]: 500, [MEMPOOL]: 429, [GECKO]: new Error("offline") });
    await assert.rejects(fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now }), (error) => {
      assert.ok(error instanceof BtcRateError);
      assert.deepEqual(error.errors.map(({ source }) => source), ["coingecko", "coinlore", "mempool"]);
      return true;
    });
  });

  test("全通貨を扱える取得元を先に試し、一部だけの取得元は最後にする", async () => {
    const net = fakeFetch({ [LORE]: 500, [GECKO]: 500, [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) });
    const sources = [mempoolSpace(), coinlore(), coingecko()];
    const result = await fetchBtcRates({ codes: ["jpy", "eth"], sources, fetch: net.fetch, now });
    assert.deepEqual(net.hosts(), [LORE, GECKO, MEMPOOL]);
    assert.deepEqual(result.rates, { jpy: 7_250_000 });
    assert.deepEqual(result.missing, ["eth"]);
  });
});

test("一部の通貨が欠けていれば次を試し、そろう取得元がなければ欠けの少ないものを使う", async () => {
  const responses = { [GECKO]: geckoBody({ usd: 45_000 }), [LORE]: loreBody({ JPY: "7300000", USD: "45602" }), [MEMPOOL]: mempoolBody({ JPY: -1, USD: 44_800 }) };
  const net = fakeFetch(responses);
  const complete = await fetchBtcRates({ codes: ["jpy", "usd"], fetch: net.fetch, now });
  assert.equal(complete.source.id, "coinlore");
  responses[LORE] = 500;
  const partial = await fetchBtcRates({ codes: ["jpy", "usd"], fetch: net.fetch, now });
  assert.equal(partial.source.id, "coingecko");
  assert.deepEqual(partial.missing, ["jpy"]);
});

describe("古い値", () => {
  test("古い値なら次を試し、全部古ければいちばん新しいものを stale で返す", async () => {
    const net = fakeFetch({
      [GECKO]: geckoBody({ jpy: 7_200_000 }, 3 * HOUR),
      [LORE]: loreBody({ JPY: "7000000" }, { at: "2026-12-22T00:00:00Z" }),
      [MEMPOOL]: mempoolBody({ JPY: 7_100_000 }, 2 * HOUR),
    });
    const result = await fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now });
    assert.equal(result.stale, true);
    assert.equal(result.source.id, "mempool");
  });

  test("古く見える2つの取得元の時刻がそろえば、端末の時計のずれとみなして優先順の高いほうを使う", async () => {
    const net = fakeFetch({ [GECKO]: geckoBody({ jpy: 7_300_000 }), [LORE]: loreBody({ JPY: "7250000" }) });
    const result = await fetchBtcRates({ codes: ["jpy"], fetch: net.fetch, now: () => NOW + 48 * HOUR });
    assert.equal(result.stale, false);
    assert.equal(result.source.id, "coingecko");
    assert.deepEqual(net.hosts(), [GECKO, LORE]);
  });

  test("1時間に1回の更新なら、次の更新の直前でも古いとみなさない", async () => {
    const net = fakeFetch({ [MEMPOOL]: mempoolBody({ JPY: 7_100_000 }, 65 * MINUTE) });
    const result = await fetchBtcRates({ codes: ["jpy"], sources: [mempoolSpace()], fetch: net.fetch, now });
    assert.equal(result.stale, false);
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

  test("CoinLore: 10 通貨を超えても、為替の一覧を使って2件の問い合わせで済ませる", async () => {
    const codes = ["jpy", "usd", "eur", "gbp", "aud", "cad", "chf", "cny", "krw", "twd", "inr", "eth"];
    const perUsd = { USD: "1", JPY: "161.704013", EUR: "0.93415", GBP: "0.78", AUD: "1.54", CAD: "1.43", CHF: "0.86", CNY: "7.1", KRW: "1450", INR: "88" };
    const net = fakeFetch({
      [LORE]: (url) => (url.pathname.endsWith("/currencies/")
        ? { data: Object.entries(perUsd).map(([code, rate]) => ({ code, rate_per_usd: rate })) }
        : loreBody({ USD: "44968.286842105" }, { coins: { 80: { id: "80", prices: { USD: "1465.738" } } } })),
    });
    const result = await fetchBtcRates({ codes, sources: [coinlore()], fetch: net.fetch, now });
    assert.deepEqual(net.calls.map(({ pathname, search }) => pathname + search), ["/api/v2/price/?ids=90,80&vs=usd", "/api/v2/currencies/"]);
    // 期待値は、同じ時刻に vs=jpy で取った実際の値
    assert.ok(Math.abs(result.rates.jpy - 7271552.440103476) < 0.01);
    assert.equal(result.rates.usd, 44968.286842105);
    assert.ok(Math.abs(result.rates.eth - 30.6796) < 0.001);
    assert.deepEqual(result.missing, ["twd"]);
  });

  test("おいくらサッツの全通貨を CoinLore が扱える", () => {
    const codes = ("eth ltc bch bnb eos xrp xlm link dot yfi usd aed ars aud bdt bhd bmd brl cad chf clp cny czk dkk eur gbp gel hkd huf " +
      "idr ils inr jpy krw kwd lkr mmk mxn myr ngn nok nzd php pkr pln rub sar sek sgd thb try twd uah vnd zar xdr xag xau").split(" ");
    assert.equal(codes.length, 58);
    assert.deepEqual(codes.filter((code) => !coinlore().supports(code)), []);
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
    const make = () => createRateClient({ sources: [mempoolSpace(), coinlore()], storage, fetch: net.fetch, now: () => clock.ms, ...options });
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

  test("設定なしで作れ、既定の並びを使う", async (t) => {
    const net = fakeFetch({ [GECKO]: 429, [LORE]: loreBody({ JPY: "7250000" }, { at: new Date().toISOString() }) });
    t.mock.method(globalThis, "fetch", net.fetch);
    const result = await createRateClient().getRates(["jpy"]);
    assert.equal(result.status, "live");
    assert.deepEqual(net.hosts(), [GECKO, LORE]);
  });

  test("別々の通貨を交互に頼まれても、新しいうちは再取得しない", async () => {
    const { client, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000, USD: 44_800 }) });
    await client.getRates(["jpy"]);
    await client.getRates(["usd"]);
    assert.equal((await client.getRates(["jpy"])).status, "cached");
    const usd = await client.getRates(["usd"]);
    assert.deepEqual(usd.rates, { usd: 44_800 });
    assert.equal(net.calls.length, 2);
  });

  test("取得元に頼んだ通貨のレートがなければ、空の結果ではなく null", async () => {
    const { client } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }), [LORE]: 500 });
    assert.deepEqual((await client.getRates(["jpy", "usd"])).missing, ["usd"]);
    assert.equal(await client.getRates(["usd"]), null);
    assert.equal(await client.getRates(["usd"], { force: true }), null);
    assert.equal((await client.getRates(["jpy"])).status, "cached");
  });

  test("初めての利用者がすべての取得元に断られたら null。次の呼び出しで取れれば表示できる", async () => {
    const responses = { [GECKO]: 429, [LORE]: "<html></html>", [MEMPOOL]: new TypeError("Failed to fetch") };
    const failures = [];
    const { client, clock, net } = setup(responses, { sources: defaultSources(), onErrors: (errors) => failures.push(errors) });
    assert.equal(await client.getRates(["jpy"]), null);
    assert.equal(await client.getRates(["jpy"]), null);
    assert.equal(net.calls.length, 3, "失敗した直後は再取得しない");
    clock.ms += MINUTE;
    assert.deepEqual(failures[0].map(({ source }) => source), ["coingecko", "coinlore", "mempool"]);
    responses[LORE] = loreBody({ JPY: "7250000" });
    assert.equal((await client.getRates(["jpy"])).rates.jpy, 7_250_000);
  });

  test("失敗した直後でも、force と、まだ試していない通貨は取りに行く", async () => {
    const responses = { [MEMPOOL]: 500, [LORE]: 500 };
    const { client, net } = setup(responses);
    await client.getRates(["jpy"]);
    responses[MEMPOOL] = mempoolBody({ JPY: 7_250_000, USD: 44_800 });
    assert.equal((await client.getRates(["usd"])).status, "live");
    assert.equal((await client.getRates(["jpy"], { force: true })).status, "live");
    assert.equal(net.calls.length, 4);
  });

  test("端末の時計が2日進んでいても、値を出し、使い回す", async () => {
    const { client, clock, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }), [LORE]: loreBody({ JPY: "7300000" }) });
    clock.ms += 48 * HOUR;
    assert.equal((await client.getRates(["jpy"])).status, "live");
    assert.equal((await client.getRates(["jpy"])).status, "cached");
    assert.equal(net.calls.length, 2);
  });

  test("onErrors が例外を出しても、取得した値を返す", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const { client } = setup({ [MEMPOOL]: 429, [LORE]: loreBody({ JPY: "7250000" }) }, { onErrors: () => { throw new Error("log failed"); } });
    assert.equal((await client.getRates(["jpy"])).rates.jpy, 7_250_000);
    assert.equal(logged.mock.callCount(), 1);
  });

  test("同時に呼んでも取得は1回", async () => {
    const { client, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000, USD: 44_800 }) });
    await Promise.all([client.getRates(["jpy", "usd"]), client.getRates(["usd", "jpy"])]);
    assert.equal(net.calls.length, 1);
  });

  test("全部失敗したら 24 時間以内の値を stale で返し、それより古ければ消して null", async () => {
    const responses = { [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }), [LORE]: 500 };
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

  test("半値になっても、そのまま新しい値として使う", async () => {
    const responses = { [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }), [LORE]: 500 };
    const { client } = setup(responses);
    await client.getRates(["jpy"]);
    responses[MEMPOOL] = mempoolBody({ JPY: 3_600_000 });
    const result = await client.getRates(["jpy"], { force: true });
    assert.equal(result.status, "live");
    assert.equal(result.rates.jpy, 3_600_000);
  });

  test("失敗したとき、頼まれた通貨が保存した値になければ null", async () => {
    const responses = { [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }), [LORE]: 500 };
    const { client } = setup(responses);
    await client.getRates(["jpy"]);
    responses[MEMPOOL] = 500;
    assert.equal(await client.getRates(["usd"]), null);
    assert.equal((await client.getRates(["jpy"])).rates.jpy, 7_250_000);
  });

  test("取得元の値そのものが keepMs より古ければ使わない", async () => {
    const { client } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }, 3 * HOUR), [LORE]: 500 }, { keepMs: 2 * HOUR });
    assert.equal(await client.getRates(["jpy"]), null);
  });

  test("保存した値が正の数でなければ、表示せずに取り直す", async () => {
    for (const jpy of [null, "7250000", 0, -5, {}]) {
      const saved = { rates: { usd: 44_800, jpy }, missing: [], updatedAt: NOW, fetchedAt: NOW, stale: false, sourceId: "mempool" };
      const storage = memoryStorage({ btcFiatRate: JSON.stringify(saved) });
      const { client, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) }, { storage });
      const result = await client.getRates(["jpy"]);
      assert.equal(result.status, "live");
      assert.equal(result.rates.jpy, 7_250_000);
      assert.equal(net.calls.length, 1);
    }
  });

  test("壊れた保存データや、保存できない環境でも動く", async () => {
    const throwing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
    for (const storage of [null, throwing, memoryStorage({ btcFiatRate: "[1,2" }), memoryStorage({ btcFiatRate: "null" })]) {
      const { client, net } = setup({ [MEMPOOL]: mempoolBody({ JPY: 7_250_000 }) }, { storage });
      assert.equal((await client.getRates(["jpy"])).rates.jpy, 7_250_000);
      assert.equal((await client.getRates(["jpy"])).status, "cached");
      assert.equal(net.calls.length, 1);
    }
  });
});

test("<script> 用の版が window.BtcFiatRate を作る", async () => {
  const window = {};
  const code = await readFile(new URL("../dist/btc-fiat-rate.global.js", import.meta.url), "utf8");
  runInNewContext(code, { window });
  assert.deepEqual(Object.keys(window.BtcFiatRate).sort(), ["BtcRateError", "coingecko", "coinlore", "createRateClient", "defaultSources", "fetchBtcRates", "mempoolSpace"]);
});
