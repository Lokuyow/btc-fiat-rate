# btc-rate

ビットコインの円などのレートを、複数の取得元から優先順に取得する部品です。1ファイル、依存パッケージなし。利用者のブラウザから各APIを直接呼び、サーバーは要りません。Safari 15.4、Chrome 93、Firefox 92以降で使える書き方にしています。

**非商用向けです。** 取得元のAPIの規約による制限なので、使う前に「使う条件」を読んでください。

状態：試作（0.2.0）。このコード自体のライセンスは未設定です。

## 考え方

- **平均しない。** 優先順に1つずつ試し、最初に使えた取得元の値をそのまま返します。
- **混ぜない。** 1回の結果に使う取得元は1つだけなので、出典を1つに決められます。
- **値の大きさで疑わない。** 前回から大きく動いた値も、そのまま使います。

## 取得元

| 順 | 取得元 | 通貨 | 値の作り方 |
|---|---|---|---|
| 1 | CoinGecko（キーなしの公開API） | 法定通貨と主な暗号資産 | 多数の取引所の加重平均 |
| 2 | CoinLore | 法定通貨など約160種と暗号資産10種 | 多数の取引所の値から算出 |
| 3 | mempool.space | 円、米ドル、ユーロ、ポンド、カナダドル、スイスフラン、豪ドル | 取引所の中央値。円はbitFlyerとKrakenの2社だけ |

頼んだ通貨を全部は扱えない取得元は、並びにかかわらず最後に回します。

並びを変えたり減らしたりするときは、`sources` に配列で渡します。

```js
import { coinlore, createRateClient, mempoolSpace } from "./btc-rate.js";

const client = createRateClient({ sources: [coinlore(), mempoolSpace()] });
```

## 使う条件

2026-12-22に公式の文書を読んだまとめで、法的な助言ではありません。規約は変わるので、公開する前に読み直してください。**組み込むアプリは、取得元それぞれの規約に従う必要があります。**

| 取得元 | 非商用向けとする理由 | 出典表示 | 回数と保存 |
|---|---|---|---|
| [CoinGecko](https://www.coingecko.com/en/api_terms) | キーなしAPIは試作、オープンソース、教育向け。本番環境には勧めないと[文書](https://docs.coingecko.com/docs/keyless-public-api)にある | **必須。**「Powered by CoinGecko API」とリンクを、データの近くに10ポイント以上で | IPごとに毎分5回程度（混み具合で変わる）。保存した値は24時間以内に更新 |
| [CoinLore](https://coinlore.com/cryptocurrency-data-api) | API文書は商用も可とするが、[サイトの規約](https://www.coinlore.com/terms-of-use)の第6条は書面の同意のない商用利用を禁じていて、食い違う | サイト、アプリ、文書のどれかに「Data provided by CoinLore」とリンク | 毎秒1回程度まで |
| [mempool.space](https://mempool.space/terms-of-service) | 商用の可否の記載が見つからない。元データのbitFlyerとKrakenは商用利用を制限している | 義務の記載は見つからないが、表示を勧める | 上限は非公開 |

- 出典の文言とURLは、結果の `source.credit` に入っています。切り替わると出典も変わるので、固定で書かずにこの値を表示してください。
- CoinGeckoの規約7.1は、ほかの人に提供する製品に利用規約とプライバシーポリシーを用意するよう求めています。

## 使い方

```js
import { createRateClient } from "./btc-rate.js";

const client = createRateClient();
const result = await client.getRates(["jpy", "usd"]);

if (result) {
  result.rates.jpy;      // 1 BTC の円価格
  result.missing;        // レートがなかった通貨（例: []）
  result.status;         // "live"（取得した） "cached"（10分以内の保存値） "stale"（古い値）
  result.updatedAt;      // 取得元が示す時刻（ミリ秒）
  result.source.credit;  // 出典表示 { text, url }
}
```

自分で保存しているアプリは `fetchBtcRates({ codes })` を使います。取得と切り替えだけを行い、使える値がなければ `BtcRateError` を投げます。保存期間と、呼ぶ間隔はアプリ側で守ってください。

`<script>` で読むサイトは `dist/btc-rate.global.js` を使うと `window.BtcRate` に同じ関数が入ります。

## うまくいかないとき

| 起きたこと | 動き |
|---|---|
| 回数制限（429）や拒否（403）などのHTTPエラー、JSONでない応答、CORSで読めない応答、応答なし（5秒）、0や負の数 | 次の取得元へ |
| 一部の通貨がない | 次へ。全部そろう取得元がなければ、欠けがいちばん少ないもの |
| 取得元の時刻が90分より古い | 次へ。全部古ければ、いちばん新しいものを `stale` で返す |
| 全部失敗 | 24時間以内の保存値を `stale` で返す。初めての利用者などで保存値がなければ `null` |

- **90分の理由：** mempool.spaceの公開ソースでは、価格の更新は初期値だと1時間に1回、本番用の設定ファイルだと1時間に12回です。1時間に1回でも古いと誤判定しないように、30分の余裕を持たせています。`maxAgeMs` で変えられます。
- **VPNなどの共有IP：** CoinGeckoに断られても、CoinLore、mempool.spaceの順に試します。3つとも断られることもあるので、アプリは `null` のときの表示を用意してください。3つとも応答がない場合は、`null` が返るまで最長15秒ほどかかります。
- **全部失敗したあと：** 次に `getRates` を呼ぶと、待たずにまた最初から試します。続けて呼ばないでください。

## まだ確かめていないこと

テストは作り物の応答で行っています。実際のブラウザから3つのAPIを呼ぶ確認は、まだです。VPNなど、多くの人が同じIPを使う回線での動きも確かめていません。

## 開発

```
npm run build   # dist を作り直す
npm test
```
