# btc-rate

ビットコインの円などのレートを、複数の取得元から優先順に取得する部品です。1ファイル、依存パッケージなし。ブラウザ、Cloudflare Workers、Node.js 22以降で動く書き方にしています。

状態：試作（0.1.0）。ライセンスは未設定です。

## 考え方

- **平均しない。** 優先順に1つずつ試し、最初に使えた取得元の値をそのまま返します。
- **混ぜない。** 1回の結果に使う取得元は1つだけなので、出典を1つに決められます。
- **取得元は差し替えられる。** 並べ順も中身も、アプリ側が配列で渡します。

## 取得元の並べ方

商用利用の可否は、2026-12-22に公式の規約と文書を読んだ結果です（法的な助言ではありません）。

| 順 | 取得元 | 商用利用 | 通貨 | 試作での扱い |
|---|---|---|---|---|
| 1 | CoinLore | 可と明記。ただしサイト全体の規約と食い違いがあり、確認待ち | 法定通貨など約160種と暗号資産10種 | 主 |
| 2 | mempool.space | **不明**（規約に記載なし） | 円、米ドル、ユーロなど7種 | 予備 |
| - | CoinMarketCap 無料 | 可と明記（1製品まで） | 多数 | 未実装。キーが必要なのでWorkersでの中継が要る |
| - | CoinGecko 有料 | 可と明記（月払い35ドル、年払いなら月29ドル相当） | 多数 | 部品はあり、中継先のURLを渡せば使える |
| - | CoinGecko キーなし | 商用ライセンスなし | 多数 | 部品はあるが、2つのアプリでは外した |

無料で商用可と明記され、ブラウザから直接呼べるのはCoinLoreだけです。明記のあるものだけで二重化するなら、CoinMarketCapかCoinGecko有料をWorkersで中継することになります。

各取得元は `commercialUse`（`allowed` / `unknown` / `not-licensed`）を持つので、絞り込みもできます。

```js
const sources = [coinlore(), mempoolSpace()].filter((source) => source.commercialUse === "allowed");
```

## 使い方

```js
import { coinlore, createRateClient, mempoolSpace } from "./btc-rate.js";

const client = createRateClient({ sources: [coinlore(), mempoolSpace()] });
const result = await client.getRates(["jpy", "usd"]);

if (result) {
  result.rates.jpy;      // 1 BTC の円価格
  result.status;         // "live"（取得した） "cached"（10分以内の保存値） "stale"（古い値）
  result.updatedAt;      // 取得元が示す時刻（ミリ秒）
  result.source.credit;  // 出典表示 { text, url }
}
```

自分で保存しているアプリは `fetchBtcRates({ codes, sources, reference })` を使います。取得と切り替えだけを行い、使える値がなければ `BtcRateError` を投げます。

`<script>` で読むサイトは `dist/btc-rate.global.js` を使うと `window.BtcRate` に同じ関数が入ります。

## うまくいかないとき

| 起きたこと | 動き |
|---|---|
| 応答なし（5秒）、HTTPエラー、0や負の数 | 次の取得元へ |
| 一部の通貨がない | 次へ。全部そろう取得元がなければ、欠けがいちばん少ないもの |
| 取得元の時刻が1時間より古い | 次へ。全部古ければ、いちばん新しいものを `stale` で返す |
| 直近の値から20%を超えてずれた | 次の取得元で確かめ、2つの差が5%以内なら採用。確かめられなければ使わない |
| 全部失敗 | 24時間以内の保存値を `stale` で返す。なければ `null` |

取得元が1つしか動いていないときに本当に20%を超えて急変すると、確かめられないので、最長24時間は保存値のままになります。

## 開発

```
npm run build   # dist を作り直す
npm test
```
