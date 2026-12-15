# Live checks on Solana mainnet (throwaway wallets, real USDC, December 2026)
All payments went only to a throwaway seller wallet and a throwaway fee-payer wallet created for these tests.
| Check | Result |
|---|---|
| x402 `exact` payment, in-process facilitator, MCP tool | PASS. Payer -1000 base units USDC, seller +1000 ($0.001). Verify 55 ms, settle 537 ms, whole request 715 ms. Fee paid by the fee-payer wallet: 10,001 lamports. |
| Replay of the same signed payment | PASS. Second use returned 402, the tool did not run, no second charge. |
| Client spend limit | PASS. A $2 price was refused before signing (default max $1 per payment). |
| Tool that throws | PASS. Verified, ran, not settled, no charge. |
| Slow tools | A 20 s tool settled. Tools of 50 s and 80 s ran but settlement failed with BlockhashNotFound (the signed payment expired), so the seller got nothing. Hence the 15 s tool limit. |
| `paymentMade: true` | Does not mean settled. Pennyweight records a receipt only when the settle response carries a transaction signature. |
| Payment channel (batch-settlement) | Opened, used (5 calls with no per-call transaction), claimed, paid out and fully closed. Seller received 13,000 base units in total. After the 900 s grace period a rent-cleanup pass closed the channel account, returned the unused 1,000 base units to the payer and reclaimed about 1.74M lamports of rent. Channels are NOT part of this build. |
| Economics | A settled `exact` payment costs the fee payer about 10,001 lamports, roughly the same as a $0.001 payment. Channels cost nothing per call after opening. |

Totals: payer net USDC outflow equals what the seller received ($0.013); payer SOL outflow 0.00677 SOL, mostly token-account and channel rent.

Verified live on mainnet (see the end-to-end section below): the buyer command line paying a seller that served a trivial echo tool, with three settled calls, one `over_total_cap` refusal and one `unknown_tool` refusal. Not verified live in this repository: the seller command line serving the CoinGecko tools and taking payment on mainnet. CoinGecko response shapes were checked with free reads of the live API, and the three tools were run against the live API by `scripts/live-coingecko.ts` on 14 December 2026 (free reads, no payment); the automated tests use fixtures.

## Transactions (open each on Solscan)

- x402 exact payment, MCP echo settlement: 426EwGGMMRLD7phNDkXJ94GWE2pcueDPJhQT5f6FDiZW4rXv79TsmEuNN8SG9GogH9hJzwBgjsYNeCEccvdwV3tw
- Direct HTTP exact payment ($0.001): JTBZ8DSuCqVbHVW2U8EGTTdkRxYU8uMfU642ZubYRHCkPMJCLYyarwYFyv7fSwRw8dtno3roqW1wuYEowU61wMu
- 20 second tool, settled: 4aWZ1i9YEiLqYwUwQeiHbQKGBgmVqpBd7MhNdXmrzMCMyWzXSpVyhdWJrc32iYheqCH1vnz8HTWqwZ859SxofNf3
- Channel open and deposit: nUasHwp2aL1adnKTrmGPBJNajAtaZXb9Y8Z1X7Y3Jc1rQhZCdDnCep5K4GmV9V7rqGgeMntzmCN2gQmUeovPuoA
- Channel claim: 4iKZz9PFMHngZYVQ6N6ASPUhyX3LdnbajD8d5YhKWYvwv6CJs7LSkeWihcoaEzqqMcoRmXREVSuUzqDBcQvw2J8d
- Channel payout: 41JEsJJxNrTeHYnx9DqtQm9kYfcwfR4xmyTr3YxHecP8kiwmZfvAEFseyFwMWwLtEdsL5Pf1NVyVhks6LorQbd89
- Channel request-close: 3Ejf7gomeiVTTAypU6hgh2Uz8Rcdy2A4tqh176nMraNR4ziv2cCRmFVHJdPsK9ZXD1U7zdygwrVBqgbRm38f9Bzr

## End-to-end round: buyer command line + seller (14 Dec 2026)

The real buyer command line (budget $0.003, per-call cap $0.002, allowlist: echo only) paid a real seller serving a trivial echo tool at $0.001 on Solana mainnet. Calls 1 to 3 settled. Call 4 was refused with over_total_cap before anything was signed. A tool not on the allowlist was refused with unknown_tool. The tool ran exactly 3 times; the facilitator logged 3 verify and 3 settle successes. Each transaction finalized with no error, a fee of 10,001 lamports, and the seller's fee payer as fee payer. Not covered by this round: the seller command line with the CoinGecko tools paying on mainnet.

| # | Tool | Amount (USDC) | Signature | Solscan link |
|---|---|---|---|---|
| 1 | echo | 0.001 | MfjQyLG3wmFrUiJxSj4G9bY81G39Cfo4DyFxCGkXJQboT2ZwJE6DuZB3ySYqUR5njA54dcZxnpTd4G9CTD1UmYP | [Solscan](https://solscan.io/tx/MfjQyLG3wmFrUiJxSj4G9bY81G39Cfo4DyFxCGkXJQboT2ZwJE6DuZB3ySYqUR5njA54dcZxnpTd4G9CTD1UmYP) |
| 2 | echo | 0.001 | 5wtUCwdaCY9oZmy3fBsuTJiAi9s33CqUcPyLBCPtRuMopAwsN2jqx7JmRpwtUzXxUPg5CHUSxkttGhJfXefkwR3Q | [Solscan](https://solscan.io/tx/5wtUCwdaCY9oZmy3fBsuTJiAi9s33CqUcPyLBCPtRuMopAwsN2jqx7JmRpwtUzXxUPg5CHUSxkttGhJfXefkwR3Q) |
| 3 | echo | 0.001 | 62wMBRQPqD7TwejK8f9fxiCfC83FwQKYh3yqvUdF9URvmdpmHT8ZRqpk9pMCos2xEPfFkvxJYEgBKY4kEw42v9p8 | [Solscan](https://solscan.io/tx/62wMBRQPqD7TwejK8f9fxiCfC83FwQKYh3yqvUdF9URvmdpmHT8ZRqpk9pMCos2xEPfFkvxJYEgBKY4kEw42v9p8) |
