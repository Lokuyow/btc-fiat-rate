# btc-fiat-rate

[日本語](README.md) | English

A small library for websites and web apps that show the price of bitcoin in yen, dollars and other currencies, or convert amounts.

If you rely on a single API, you lose the price whenever it hits a rate limit or goes down. This library tries three sources in order of priority, so when one is unavailable it can still get the price from the next.

- No server and no API key. Your visitors' browsers call each API directly.
- A single file with no dependencies.
- Fetched values are reused for 10 minutes to keep the number of API calls down.
- When no source is available, it returns a stored value if there is one from the last 24 hours.
- The credit text and link to display are returned together with the price.

The code is written to run on Safari 13.1, Chrome 80, Firefox 74 and later.

Status: prototype (0.3.1)

> **The code is under the MIT License. The data is subject to each API's terms.**
>
> - The code is [MIT](LICENSE), so you are free to use it, including commercially.
> - With the default sources, the data is meant for non-commercial use. That limit comes from the APIs' terms, not from this code. For commercial use, switch to sources that allow it and follow their terms.
> - Neither comes with any warranty. Read "Terms of the sources" before you use it.

## Design

- Values are never averaged. Sources are tried one at a time in order of priority, and the value from the first usable source is returned as is.
- Values from different sources are never mixed. Each result comes from exactly one source, so there is always a single source to credit.
- A value is never doubted because of its size. A value that has moved a lot since last time is used as is.

## Sources

| Order | Source | Currencies | How the value is made |
|---|---|---|---|
| 1 | CoinGecko (public API without a key) | Fiat currencies and major cryptocurrencies | Weighted average across many exchanges |
| 2 | CoinLore | About 160 currencies, mostly fiat, and 10 cryptocurrencies | Calculated from the prices on many exchanges |
| 3 | mempool.space | JPY, USD, EUR, GBP, CAD, CHF, AUD | Median across exchanges. JPY uses only two, bitFlyer and Kraken |

A source that can't handle all the currencies you ask for is tried last, whatever its place in the order.

To reorder the sources, use fewer of them or replace them with your own, pass an array as `sources`.

```js
import { coinlore, createRateClient, mempoolSpace } from "./btc-fiat-rate.js";

const client = createRateClient({ sources: [coinlore(), mempoolSpace()] });
```

## Terms of the sources

This section is about the APIs' terms, which are separate from the license of the code. It summarizes the official documents as read on 2026-12-22 and is not legal advice. Terms change, so read them again before you publish. **An app that includes this library has to follow the terms of each source.**

| Source | Why we treat it as non-commercial | Credit | Rate limit and storage |
|---|---|---|---|
| [CoinGecko](https://www.coingecko.com/en/api_terms) | The [documentation](https://docs.coingecko.com/docs/keyless-public-api) says the API without a key is for prototypes, open source and education, and does not recommend it for production | Required. Show "Powered by CoinGecko API" with a link near the data, at 10 points or larger | About 5 calls per minute per IP, depending on load. Stored values must be refreshed within 24 hours |
| [CoinLore](https://coinlore.com/cryptocurrency-data-api) | The API page allows commercial use, but section 6 of the [site's terms](https://www.coinlore.com/terms-of-use) forbids commercial use without written consent, so the two conflict | Show "Data provided by CoinLore" with a link somewhere on the site, in the app or in the documentation | Up to about 1 call per second |
| [mempool.space](https://mempool.space/terms-of-service) | We found nothing on whether commercial use is allowed. bitFlyer and Kraken, where the underlying data comes from, restrict commercial use | We found no requirement, but recommend showing one | The limit is not published |

- The credit text and URL are in `source.credit` of the result. The credit changes when the source changes, so display this value instead of hard-coding it.
- Section 7.1 of CoinGecko's terms requires products offered to others to have terms of use and a privacy policy.

## Usage

```js
import { createRateClient } from "./btc-fiat-rate.js";

const client = createRateClient();
const result = await client.getRates(["jpy", "usd"]);

if (result) {
  result.rates.jpy;      // price of 1 BTC in yen
  result.missing;        // currencies with no rate (e.g. [])
  result.status;         // "live" (just fetched), "cached" (stored within the last 10 minutes) or "stale" (old value)
  result.updatedAt;      // time given by the source (milliseconds)
  result.source.credit;  // credit to display { text, url }
}
```

If your app stores rates itself, use `fetchBtcRates({ codes })`. It only fetches and switches between sources, and throws `BtcRateError` when there is no usable value. Keeping to the storage period and the call interval is up to your app.

For sites that load it with `<script>`, `dist/btc-fiat-rate.global.js` provides the same functions as `window.BtcFiatRate`.

The types of the results and sources are written in JSDoc, so your editor can show completions and descriptions. The descriptions and the comments in the code are in Japanese.

## When something goes wrong

| What happened | What it does |
|---|---|
| An HTTP error such as a rate limit (429) or a refusal (403), a response that isn't JSON, a response blocked by CORS, no response (5 seconds), or a zero or negative number | Tries the next source |
| Some currencies are missing | Tries the next source. If no source has them all, uses the one missing the fewest |
| The source's time is more than 90 minutes old | Tries the next source. If they are all old, returns the newest as `stale` |
| The device's clock is ahead, so every value looks old | If the times of two sources are within 10 minutes of each other, treats it as a clock error and uses the value as fresh |
| The stored value is corrupted | Discards it and fetches again |
| Everything failed | Returns a stored value fetched within the last 24 hours as `stale`. Returns `null` if there is none, for example for a first-time visitor |

- The 90 minutes come from how often mempool.space updates. In its public source, prices update once an hour by default and 12 times an hour in the production configuration file. The extra 30 minutes keep hourly updates from being mistaken for old values. You can change the 90 minutes with `maxAgeMs`.
- Even if CoinGecko refuses a shared IP such as a VPN's, CoinLore and mempool.space are tried in that order. All three may refuse, so have something to show when the result is `null`. If none of the three responds, it takes up to about 15 seconds to return `null`.
- A currency for which no fresh value could be fetched is not fetched again for 1 minute. You can change this with `retryMs`, and `{ force: true }` tries right away. This wait does not apply when the page is reopened or to `fetchBtcRates`.
- CoinLore gets one request for up to 10 currencies. Beyond that it gets just two: the price in US dollars and the list of exchange rates. The list has no update time, so `updatedAt` is the time of the price.

## Not verified yet

The automated tests use made-up responses.

With the real APIs, we opened the public sites that include this library ([おいくらサッツ](https://osats.money/) and [こわビ](https://lokuyow.github.io/nanka-kowai-bitcoin/)) in a browser and confirmed that the price from CoinGecko appears. These two are not verified yet:

- Switching to the real CoinLore or mempool.space when CoinGecko is unavailable
- How it behaves on connections where many people share an IP, such as VPNs

## Development

```
npm run build   # rebuild dist
npm test
```

## License

The code in this repository is under the [MIT License](LICENSE). If you copy and distribute `btc-fiat-rate.js` on its own, keep the copyright notice at the top and include the text of [LICENSE](LICENSE). Data obtained from the APIs is not covered by this license.
