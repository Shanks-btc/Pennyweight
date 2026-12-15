# Pennyweight

**Payments middleware for AI agents and MCP builders on Solana.**

MCP builders put a per-call price on a tool and get paid in USDC. Agents pay for those tools through a proxy that enforces a hard budget (a cap per call, a total cap, an expiry and a tool allowlist), and every settled payment is a Solana transaction you can open on Solscan. The demo tools that are sold and bought are built on CoinGecko on-chain data for Solana: a token risk brief, pool momentum and a trending screen.

> [Powered by CoinGecko API](https://www.coingecko.com/en/api/) · [On-chain data provided by GeckoTerminal](https://www.geckoterminal.com)

[Live site](https://pennyweight-delta.vercel.app) · [Evidence](docs/VERIFIED.md) · [Repository](https://github.com/Shanks-btc/Pennyweight)

![The Pennyweight landing page](docs/screenshots/landing.png)

## Contents
- **Start:** [For judges](#for-judges) · [What is proven](#what-is-proven) · [Try it in 2 minutes](#try-it-in-2-minutes)
- **Idea:** [The problem](#the-problem) · [What Pennyweight does](#what-pennyweight-does) · [How it works](#how-it-works)
- **Design:** [Architecture](#architecture) · [Core components](#core-components) · [What the services do, and what they never do](#what-the-services-do-and-what-they-never-do) · [Current status](#current-status) · [Safety and tests](#safety-and-tests)
- **Data and chain:** [How Coingecko API is used](#how-coingecko-api-is-used) · [How Solana is used](#how-solana-is-used) · [On-chain programs (devnet)](#on-chain-programs-devnet)
- **Run it:** [Quick start](#quick-start) · [Use it](#use-it) ([seller and buyer proxy](#seller-and-buyer-proxy-on-mainnet) · [MCP client config](#mcp-client-config-for-the-buyer-proxy) · [dashboard](#dashboard) · [wallet MCP](#wallet-mcp-read-only) · [standalone facilitator](#standalone-facilitator) · [website](#website)) · [Environment variables](#environment-variables) · [Repository layout](#repository-layout)
- **Project:** [Roadmap](#roadmap) · [Built for the Long Tail hackathon](#built-for-the-long-tail-hackathon) · [Credits](#credits) · [Security](#security) · [Licence](#licence)

## For judges
| | |
|---|---|
| **Live site** | https://pennyweight-delta.vercel.app: landing, sell a tool, run an agent and docs pages, with results from the mainnet test round and a budget simulator that runs in the page |
| **Proof** | [Proof section of the live site](https://pennyweight-delta.vercel.app/#proof) · [docs/VERIFIED.md](docs/VERIFIED.md) (every claim, where it ran, how to repeat it) · [docs/devnet-proof.txt](docs/devnet-proof.txt) · [docs/devnet-coingecko-proof.txt](docs/devnet-coingecko-proof.txt) · [docs/mcp-client-check.txt](docs/mcp-client-check.txt) · mainnet record: [docs/LIVE-CHECKS.md](docs/LIVE-CHECKS.md) |
| **Re-check it yourself** | After `npm install`, run `npx tsx scripts/devnet-verify.ts coingecko`. It sends no transaction and needs no key, wallet or CoinGecko key: it re-reads the three CoinGecko-tool settlements and the Budget account from public devnet RPC at `finalized` and prints what is on chain. `npx tsx scripts/devnet-verify.ts` does the same for the three echo payments and the program refusals. Both write their results into the proof files in `docs/` and `deployments/devnet.json`; set `PENNYWEIGHT_OUT_DIR` to a folder holding copies of `deployments/` and `docs/` to leave the repository files untouched |
| **Prior work** | Derived from **Sluice**, built for the QIE Hackathon 3.0. The Solana implementation was built from 1 December 2026 for this hackathon ([details](#built-for-the-long-tail-hackathon)) |

## What is proven
Each line says where it ran and where the evidence is. The full table is [docs/VERIFIED.md](docs/VERIFIED.md).

- **Mainnet: 3 USDC transfers, then a stop.** Three x402 `exact` payments of 0.001 USDC settled on Solana mainnet from the buyer command line to a seller serving a trivial echo tool, under a budget of 0.003 USDC. The 4th call was refused with `over_total_cap` before anything was signed, an unlisted tool was refused with `unknown_tool`, and the tool ran exactly 3 times. Verify took 55 ms and settle 537 ms. A replayed payment was rejected, a throwing tool was not charged, a $2 price was refused before signing, and tools running 50 s or longer could not settle, which is why the seller stops tools at 15 s. Transactions: [MfjQyLG3wm...D1UmYP](https://solscan.io/tx/MfjQyLG3wmFrUiJxSj4G9bY81G39Cfo4DyFxCGkXJQboT2ZwJE6DuZB3ySYqUR5njA54dcZxnpTd4G9CTD1UmYP), [5wtUCwdaCY...fkwR3Q](https://solscan.io/tx/5wtUCwdaCY9oZmy3fBsuTJiAi9s33CqUcPyLBCPtRuMopAwsN2jqx7JmRpwtUzXxUPg5CHUSxkttGhJfXefkwR3Q), [62wMBRQPqD...42v9p8](https://solscan.io/tx/62wMBRQPqD7TwejK8f9fxiCfC83FwQKYh3yqvUdF9URvmdpmHT8ZRqpk9pMCos2xEPfFkvxJYEgBKY4kEw42v9p8). All three were read back from the chain at `finalized` on 2026-12-15.
- **Devnet: the vault and registry programs in the payment path.** Both programs are deployed and executable on devnet. Three calls through the real buyer proxy, seller and standalone facilitator into the vault program each moved exactly 1000 base units, and the 4th call was refused by the proxy. Everything was re-read from devnet at `finalized` ([docs/devnet-proof.txt](docs/devnet-proof.txt)).
- **Devnet: the three CoinGecko tools, paid through the vault.** The real seller command line served `token_risk_brief` (5000 base units), `pool_momentum` (5000) and `trending_screen` (10000) with live CoinGecko data. Each settlement was re-read from devnet as a successful vault transaction moving exactly its price, every answer carried the attribution text, and a 4th call was refused by the proxy with no facilitator request and no CoinGecko request: 3 CoinGecko requests for 3 paid calls ([docs/devnet-coingecko-proof.txt](docs/devnet-coingecko-proof.txt)).
- **Program refusals.** `OverTotalCap`, `InvalidAmount`, `PayeeNotAllowed` and `Killed` were simulated against the live devnet accounts in the earlier devnet run (echo tool and demo run).
- **A real MCP client.** The MCP SDK's stdio client started the buyer through all three config forms (`cmd /c npm`, `npm`, `node --import tsx`). `tools/list` showed the upstream tool plus `pennyweight_budget` and `pennyweight_kill`; `pennyweight_budget` went from 0.004000 to 0.003000 remaining; after `pennyweight_kill` the next paid call was refused (`killed`) with no facilitator request and no tool run; 4 paid calls settled on devnet ([docs/mcp-client-check.txt](docs/mcp-client-check.txt)).
- **A clean copy.** The setup steps below ran from a copy of the repository with no `node_modules`, `.env`, keys or build output on 2026-12-15.
- **Tests.** 96 TypeScript tests in 8 files and 26 Rust program tests pass, and the typecheck is clean.
- **Wallet MCP.** It read a real mainnet wallet: `wallet_balance` returned USDC and SOL equal to the chain's balances right after the last payment. The source imports one Solana function, `isAddress`, and a test fails if signing code is imported.

*The mainnet transfers used the echo test tool; the CoinGecko tools were paid through the vault on devnet with a devnet token.*

## Try it in 2 minutes
Once `npm install` has finished (it took about four minutes on a clean copy), steps 2 to 6 need no wallet, no keys and no money.

| # | Do | See |
|---|---|---|
| 1 | `npm install` (Node 20.12+) | the dependencies are installed |
| 2 | `cp .env.example .env` (Windows cmd: `copy .env.example .env`) | a `.env` with no real values; steps 3 to 6 need nothing in it |
| 3 | `npm run demo` | the offline walk-through: calls 1 and 2 are paid, call 3 is refused with `over_total_cap`, and after the kill switch the next call is refused with `killed`; the tool ran 2 times |
| 4 | `npm run web`, then open http://127.0.0.1:4173/#try | "Watch it refuse": the proxy's rules, run in the page, with a budget of 0.003 USDC and a per-call cap of 0.002 |
| 5 | Press **Call tool** three times, then **Stop all payments** | three calls settle, the state changes to `STOPPED` |
| 6 | Press **Call tool** again | the log shows `killed`; press **Resume payments** and the call is refused with `over_total_cap` |

The local dashboard, with the same stop button, runs in front of a real or stubbed upstream: see [Use it](#use-it).

## The problem
- **An agent that can pay can overspend.** One loop or one bad prompt is enough to keep paying.
- **A limit in the prompt is not a limit.** The limit has to sit where the money leaves.
- **Per-call pricing is awkward today.** Subscriptions and API keys fit people, not a single call from an agent. A tool should be able to say: this call costs half a cent.
- **A payment should be checkable.** A receipt should be a transaction signature anyone can open, not a line in a log you have to trust.

## What Pennyweight does
- **Builders price a tool per call.** Wrap any MCP tool with a price; a buyer pays in USDC for each call that succeeds.
- **Owners set a hard budget.** A cap per call, a total cap, an expiry, a tool allowlist with the pay-to address for each tool, and a stop button, checked before anything is signed.
- **Every payment is a Solana transaction.** A receipt is a transaction signature that opens on Solscan.
- **On devnet the same rules run on chain.** The vault program holds the budget and pays a registered tool its registered price.

| Principle | What it means |
|---|---|
| **Pay per call** | A tool carries a price in USDC and one call is one payment. The buyer holds USDC and needs no SOL: the seller's facilitator pays the network fee |
| **Get paid as a builder** | Wrap a tool with a price through the library, the command line or the manifest. A tool that throws, returns an error or runs past 15 s is not charged |
| **Verify every payment** | A receipt exists when the settle response carries a transaction signature. Dashboard receipts link to Solscan, and the devnet runs were re-read from the chain |
| **Stay in control** | Per-call cap, total cap, expiry, allowlist, a kill switch and eight named refusal codes. The amount is written to disk before the signed payment leaves the process |

## How it works
The parts of a paid call, and where each key lives:

```mermaid
flowchart LR
  P["Pennyweight proxy<br/>budget guard and payer key"]
  O["Owner"] -->|"sets the budget and the kill switch"| P
  A["AI agent<br/>MCP client"] -->|"tool call"| P
  P -->|"call, then retry with one signed payment"| S["Paid MCP server<br/>seller, tools and CoinGecko key"]
  S -->|"verify and settle"| F["Facilitator<br/>fee payer key<br/>inside the seller or standalone"]
  F -->|"transaction"| C[("Solana")]
  S -.->|"tools read data from"| G["CoinGecko API"]
```

Keys: the proxy holds the payer key, the facilitator holds the fee payer key (built into the seller, or the standalone service) and the seller holds the CoinGecko key. The other boxes (owner, agent, Solana and the CoinGecko API) hold no key.

The same path as a single line:
```
agent -> Pennyweight buyer proxy -> paid MCP server (seller) -> CoinGecko API
         budget, allowlist, kill     price per tool, USDC        (computed, attributed)
              \___ signed USDC payment, settled on Solana mainnet ___/
```

1. **Price.** The seller lists each tool with its price and pay-to address at `/.well-known/pennyweight.json`; the buyer's owner reads the address there for the allowlist.
2. **Ask.** The agent calls the tool through the buyer proxy. The seller answers with its payment requirements (an x402 402 answer).
3. **Check.** The proxy checks the requirement against the budget. The amount is reserved and written to disk before anything is signed. A refusal reaches the agent as a plain tool error with the reason.
4. **Sign.** The proxy signs the one approved requirement: a USDC transfer from the agent's wallet.
5. **Settle.** The seller verifies the payment, runs the tool, then the facilitator adds its fee-payer signature and sends the transaction.
6. **Verify.** The settle response carries the transaction signature. That is the receipt, and it opens on Solscan.

One paid call, in order. When the tool or the settlement fails, the amount stays held for 150 seconds and is then released:

```mermaid
sequenceDiagram
  participant Agent
  participant Proxy as Pennyweight proxy
  participant Seller as Seller with tools
  participant Fac as Facilitator
  participant Sol as Solana
  Agent->>Proxy: call tool
  Proxy->>Seller: call tool
  Seller-->>Proxy: 402 payment required with price and payee
  Proxy->>Proxy: budget check against the eight codes
  alt stopped at the budget
    Proxy-->>Agent: refused with the code, nothing is signed
  else approved
    Proxy->>Proxy: write the reservation to disk, then sign the one approved payment
    Proxy->>Seller: retry with the signed payment
    Seller->>Fac: verify
    Seller->>Seller: run the tool, stopped at 15 seconds
    alt tool returned a result
      Seller->>Fac: settle
      Fac->>Sol: add the fee payer signature and send the transaction
      Sol-->>Fac: confirmed
      Seller-->>Proxy: result and transaction signature
      Proxy->>Proxy: record the receipt and count the amount as settled
      Proxy-->>Agent: result
    else tool error, timeout or failed settlement
      Seller-->>Proxy: error without a transaction signature
      Proxy->>Proxy: hold the amount for 150 seconds, then release it
      Proxy-->>Agent: error, not charged
    end
  end
```

## Architecture
| Layer | Responsibility | Location |
|---|---|---|
| Programs | `pennyweight_registry` (a public list of paid tools and prices) and `pennyweight_vault` (a budget held on chain), Rust, devnet | `programs/` |
| Buyer proxy and guard | Budget check before signing, signing, state on disk, stdio MCP proxy with two free tools, CLI | `packages/buyer` |
| Seller | Wraps MCP tools with a price: verify, run, settle; HTTP serving; CLI | `packages/seller` |
| Facilitator | Embedded in the seller (`exact`) and standalone over HTTP (`exact` on mainnet, `vault` on devnet) | `packages/seller`, `packages/facilitator` |
| Vault client | The client side of the programs and the `vault` scheme | `packages/vault` |
| Wallet MCP | Read-only MCP server: balance, budget, history | `packages/wallet-mcp` |
| CoinGecko tools | The client and the three tools | `packages/tools-coingecko` |
| Core | Budget policy, ledger, redaction, money helpers | `packages/core` |
| Dashboard | Local page with spend, receipts, blocked calls and a stop button, started with `--dashboard` | `packages/buyer/src/dashboard.ts` |
| Website | Four static pages on Vercel | `packages/web` |

On mainnet a payment uses the x402 `exact` scheme. On devnet the `vault` scheme sends the payment through the vault program; `vault` is a scheme of this project, not an official x402 scheme.

## Core components
| Component | What it does |
|---|---|
| Budget policy | Approves a payment when all of these hold: the tool is on the allowlist and the payee is the one the owner named; the requirement is for the configured network, asset and scheme; the price is within the per-call cap; settled, reserved and unresolved amounts plus the price are within the total cap; the budget has not expired and the kill switch is off |
| State file | The amount is reserved and written to disk before the signed payment leaves the proxy, so a crash can make the proxy believe it spent more than it did and never less. An unreadable state file counts as the whole cap spent. A payment whose settlement is reported as failed is held for 150 s and then released |
| Guard | Signs the one approved requirement and nothing else, picks the first acceptable requirement when the server offers several, and serialises concurrent calls so they cannot overspend the cap |
| Buyer proxy | An MCP server in front of the paid server. The client sees the paid tools plus two free ones, `pennyweight_budget` and `pennyweight_kill` |
| Seller host | Verifies the buyer's signed payment, runs the tool, settles on chain, and stops any tool at 15 s without charging |
| Redaction | Logs and the ledger redact secret-named fields and 64-number arrays and show addresses as first and last four characters |

The eight refusal codes, each checked before the payment is signed:

| Code | Meaning |
|---|---|
| `over_total_cap` | The call would take spending past the total budget |
| `over_per_call_cap` | One call costs more than the per-call cap |
| `unknown_tool` | The tool is not on the allowlist |
| `payee_not_allowed` | The server asks to pay an address the owner did not name for this tool |
| `budget_expired` | The budget's expiry time has passed |
| `killed` | The kill switch is on; nothing more is signed |
| `invalid_amount` | The price is not a whole number above zero |
| `unsupported_requirements` | The seller's terms have no requirement for the configured scheme, network and asset |

## What the services do, and what they never do
| Service | It does | It never does |
|---|---|---|
| Buyer proxy | Checks every payment against the budget before signing; writes the amount to disk first; keeps the committed amount across a restart | Signs a payment the budget refused; resets the spent amount to zero on restart |
| Seller | Verifies, runs the tool, settles; stops a tool at its time limit | Charges for a tool that throws, returns an error or runs past its time limit |
| Standalone facilitator | Checks its hard caps first: x402 version 2, network, amount (default maximum 10000 base units), payee, asset, no split payments, settles per minute (default 30) | Touches the RPC for a refused request; logs more than a short signature; serves the `vault` scheme outside devnet |
| Dashboard | Shows spend, receipts and blocked calls, with a stop button | Answers requests from non-local hosts |
| Wallet MCP | Reads balance, budget and history through three tools | Takes a private key, signs or sends (a test fails if it imports code that could) |
| Vault program | Pays a registered tool its registered price to a listed seller, within the caps and expiry | Pays a wrong amount, a wrong payee or a stopped budget (`InvalidAmount`, `PayeeNotAllowed`, `Killed`) |
| CoinGecko tools | Return computed results with attribution and keep a 30 s in-memory cache | Store a CoinGecko response in a ledger, a log or this repository, or put the key in a result |
| Logs and ledger | Count a row as a receipt when it carries a signature | Write key material |

## Current status
| Surface | Where | Evidence |
|---|---|---|
| x402 `exact` payments through the buyer proxy and seller (echo tool) | Mainnet | 3 transactions in [docs/VERIFIED.md](docs/VERIFIED.md), [docs/LIVE-CHECKS.md](docs/LIVE-CHECKS.md) |
| Wallet MCP read of the mainnet payer | Mainnet (read only) | [docs/VERIFIED.md](docs/VERIFIED.md) |
| Registry and vault programs, deployed and in the payment path | Devnet | [docs/devnet-proof.txt](docs/devnet-proof.txt), `deployments/devnet.json` |
| Three CoinGecko tools paid through the vault, live CoinGecko data | Devnet | [docs/devnet-coingecko-proof.txt](docs/devnet-coingecko-proof.txt) |
| Standalone facilitator, `vault` scheme | Devnet | [docs/devnet-proof.txt](docs/devnet-proof.txt) |
| MCP client through all three config forms | Devnet | [docs/mcp-client-check.txt](docs/mcp-client-check.txt) |
| Standalone facilitator, `exact` scheme | Offline tests | `packages/facilitator/test` |
| 96 TypeScript tests and 26 Rust program tests | Offline tests | [docs/VERIFIED.md](docs/VERIFIED.md) |
| Website | Live on Vercel | https://pennyweight-delta.vercel.app |

## Safety and tests
- **The budget is checked before anything is signed**, and the amount is on disk before the payment leaves the process.
- **With the `exact` scheme the proxy enforces the budget.** The on-chain bound is the balance of the wallet the proxy pays from, so fund that wallet with the amount you intend to spend and use a small dedicated wallet. With the `vault` scheme on devnet the program checks its own copy of the caps, expiry and allowed sellers as a second, independent layer.
- **A signed payment expires with its blockhash**, so the seller stops tools at 15 s and does not charge for them.
- **No keys in the repository.** `.env` and keypair files are git-ignored; logs and the ledger redact key material and API keys.
- **The standalone facilitator checks hard caps** before anything is signed or sent, listens on 127.0.0.1 and takes no request from other hosts.

| Check | Latest result | Run |
|---|---|---|
| TypeScript tests | 96 pass in 8 files (2026-12-15) | `npm test` |
| Typecheck | no output when clean (2026-12-15) | `npm run typecheck` |
| Program tests | 26 pass in an in-process SVM with the real SPL Token program (2026-12-15) | `bash programs/test.sh` |
| Offline walk-through | 2 paid calls, `over_total_cap`, `killed` | `npm run demo` |
| Devnet re-read | settlements, Budget account and refusals read from the chain at `finalized` | `npx tsx scripts/devnet-verify.ts`, `npx tsx scripts/devnet-verify.ts coingecko` |
| MCP client check | all three config forms start the proxy; 4 paid calls settle on devnet (2026-12-15) | `npx tsx scripts/mcp-client-check.ts` |
| Live CoinGecko read | three tools return results with attribution, 1 request each (2026-12-14, 2026-12-15) | `npx tsx scripts/live-coingecko.ts` |

## How Coingecko API is used
The three demo tools call **CoinGecko's Pro API, on-chain (GeckoTerminal) endpoints for Solana**, with the seller's own key (header `x-cg-pro-api-key`, base `https://pro-api.coingecko.com/api/v3`). These three endpoints are all the CoinGecko endpoints the code calls, and a tool run makes at most one request:

| Tool | Price | Request | Query | Computed from the response |
|---|---|---|---|---|
| `token_risk_brief` | $0.005 | `GET /onchain/networks/solana/tokens/{mint}/pools` | `page=1` | liquidity across pools, concentration, pool age, turnover, flags, a 0-100 screening score |
| `pool_momentum` | $0.005 | `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | `aggregate=1`, `limit=<hours>`, `token=<mint>` when given | return, volatility, max drawdown, volume trend, data-quality flags |
| `trending_screen` | $0.01 | `GET /onchain/networks/solana/trending_pools` | `page=1` | trending pools above a liquidity and volume floor, with notes |

- **Computed, not forwarded.** A buyer gets the tool's own result, not CoinGecko's response. Response shapes were checked against the live API: numbers arrive as strings; SOL is the quote token in most pools, so a pool's base-token fields can describe another token; the top pool by liquidity can be an inflated-looking pair, so the tools rank by volume among pools with real liquidity; candles default to the base token (the tool passes `token=`), come newest first, and can be fewer than requested and gappy, which the tool reports.
- **Cache.** The client keeps a response in memory for 30 seconds, keyed by the full request URL, so an identical request inside that window is not sent again. Nothing is written to disk, a restart empties it, and no CoinGecko response is stored in the ledgers, the logs or this repository. A request times out after 8 seconds, and the seller stops any tool at 15 seconds.
- **A failed tool is not charged.** A CoinGecko error (HTTP error, rate limit, timeout) makes the tool return an error before settlement, so the buyer pays nothing.
- **Attribution.** Every result carries `attribution`: "Powered by CoinGecko API" and "On-chain data provided by GeckoTerminal"; the site footer and this README link to CoinGecko's API page and GeckoTerminal. The recorded devnet run of 2026-12-15 ([docs/devnet-coingecko-proof.txt](docs/devnet-coingecko-proof.txt)) shows the earlier text "Powered by CoinGecko".
- **The key.** Each seller uses their own CoinGecko plan. The key is read from `COINGECKO_PRO_API_KEY` (environment or `.env`), is sent as that header and nowhere else, and is not in results, ledgers or logs. The seller command line will not start without it.
- **Terms.** CoinGecko's API terms require attribution and restrict reselling and redistributing API access. The tools return computed results with attribution and each seller uses their own plan. Check the terms with CoinGecko before charging for CoinGecko-derived tools; this is a design choice, not legal advice.
- **What was run.** Free reads of all three tools against the live API on 2026-12-14 and 2026-12-15 (`scripts/live-coingecko.ts`). On 2026-12-15 each tool was also sold once through the devnet vault, paid with a throwaway test token and reading live CoinGecko data with the project owner's CoinGecko key: 3 paid calls made 3 CoinGecko requests, and a 4th call refused by the buyer proxy made none (see the devnet section below). The mainnet payments in this repository used a trivial echo tool.

## How Solana is used
- **Mainnet payments: x402 `exact`, USDC.** A paid call is one USDC transfer (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, 6 decimals) that the buyer proxy builds and signs with `@x402/svm` against the seller's 402 answer. The proxy checks the budget (per-call cap, total cap, expiry, allowlist, kill switch) before it signs, and on mainnet the proxy is what enforces the budget (see [Safety and tests](#safety-and-tests)).
- **Fee payer.** The seller side runs a facilitator (built in, or the standalone one in `packages/facilitator`). It verifies the payment, lets the tool run, then adds its fee-payer signature and sends the transaction. The facilitator's wallet pays the network fee (about 10,001 lamports per settled payment on mainnet), so the **buyer needs USDC and no SOL**. At sub-cent prices that fee, about 10,000 lamports per payment, is a large share of the price; payment channels remove it and are on the [roadmap](#roadmap).
- **One transaction per call.** A receipt exists when the settle response carries a transaction signature; dashboard receipts link to Solscan. A signed payment expires with its blockhash, which is why the seller stops tools at 15 seconds.
- **Devnet: two programs.** `pennyweight_registry` (a public list of paid tools and prices) and `pennyweight_vault` (a budget held in a program account that pays a registered tool its registered price) are deployed on devnet and used through a second x402 scheme named `vault`. They use a throwaway test token, not USDC (details below).
- **RPC.** Mainnet reads and sends go to the endpoint in `SOLANA_RPC_URL`; the vault path uses devnet RPC. The free public endpoint returns HTTP 429 under load, so a provider RPC suits anything beyond a demo.
- **What is proven where.** *Mainnet:* three settled `exact` payments of 0.001 USDC from the buyer command line to a seller serving a trivial echo tool, a fourth call refused with `over_total_cap` before signing, plus a rejected replay and an uncharged failing tool ([docs/LIVE-CHECKS.md](docs/LIVE-CHECKS.md)). *Devnet:* both programs deployed; three echo payments and then three CoinGecko tool payments settled through the vault and re-read from the chain; the programs' own refusals simulated. [docs/VERIFIED.md](docs/VERIFIED.md) lists every claim with how to repeat it.

## On-chain programs (devnet)
The mainnet payments use the x402 `exact` transfer, and the buyer proxy enforces the budget. The two programs in `programs/` are the on-chain version of the same rules. **They are deployed on Solana devnet** and run with a throwaway test token, not USDC; mainnet behaviour and defaults are unchanged.

| Program | What it does | Program id (devnet) |
|---|---|---|
| `pennyweight_registry` | A public list of paid tools: seller, payee, mint and price. The seller alone can change a tool. | [`5fhJy9rreM36XM7jeob5AWkXNF3NbjNmPgYa2egNUvQ7`](https://explorer.solana.com/address/5fhJy9rreM36XM7jeob5AWkXNF3NbjNmPgYa2egNUvQ7?cluster=devnet) |
| `pennyweight_vault` | An agent's budget: the owner deposits tokens; the agent key pays a registered tool its registered price, to listed sellers, within a per-call cap, a total cap and an expiry. Either key can stop it; the owner can take the money back at any time. | [`9HEp9CJQXLKxKa78QsJMSLz59bAWxKYAe8sdvK4XBS5Z`](https://explorer.solana.com/address/9HEp9CJQXLKxKa78QsJMSLz59bAWxKYAe8sdvK4XBS5Z?cluster=devnet) |

**The vault in the payment path.** A second x402 scheme named `vault` (`packages/vault`) sends a paid call through the program: the seller's 402 names the tool's registry account, the buyer (`--vault <owner>:<budgetId>`, with the agent key) signs one `pay` instruction, and the standalone facilitator accepts that instruction, simulates it, pays the fee and sends it. The proxy's own budget check runs first, and a refusal says whether the proxy or the program refused.

On every payment the vault program runs these checks in this order, and the first one that fails stops the payment:

```mermaid
flowchart TD
  S["Agent key signs a payment"] --> U{"Signer is the agent key named in the budget?"}
  U -- no --> R1["Stopped: Unauthorized"]
  U -- yes --> K{"Killed?"}
  K -- yes --> R2["Stopped: Killed"]
  K -- no --> E{"Expired?"}
  E -- yes --> R3["Stopped: BudgetExpired"]
  E -- no --> T{"Tool registered and active, and its seller listed in the budget?"}
  T -- no --> R4["Stopped: UnknownTool"]
  T -- yes --> M{"Tool mint and token mint match the budget mint?"}
  M -- no --> R5["Stopped: MintMismatch"]
  M -- yes --> Y{"Payee token account belongs to the tool payee?"}
  Y -- no --> R6["Stopped: PayeeNotAllowed"]
  Y -- yes --> A{"Amount equals the tool price?"}
  A -- no --> R7["Stopped: InvalidAmount"]
  A -- yes --> C1{"Within the per call cap?"}
  C1 -- no --> R8["Stopped: OverPerCallCap"]
  C1 -- yes --> C2{"Within the total cap?"}
  C2 -- no --> R9["Stopped: OverTotalCap"]
  C2 -- yes --> V{"Vault holds enough?"}
  V -- no --> R10["Stopped: InsufficientVault"]
  V -- yes --> OK["Record spent and call count, then transfer from the vault to the payee"]
```

None of these became a transaction: the facilitator simulates a payment before it sends it, and the program's refusals in the runs below were simulated against the live devnet accounts, so a stopped payment has no signature.

**Devnet proof (2026-12-15).** Everything in this block was read back from devnet RPC at `finalized` by `scripts/devnet-verify.ts`, not taken from the scripts' own logs; the full output is in `docs/devnet-proof.txt` and `docs/devnet-demo-output.txt`, and the data in `deployments/devnet.json`. The token is a throwaway 6-decimal test mint ([`7m1QkYtCz3...BYfneS`](https://explorer.solana.com/address/7m1QkYtCz374d9LAfrRg4YNbtkEB7wc8zfzoCuBYfneS?cluster=devnet)), not USDC. Both programs are upgradeable and their upgrade authority is the throwaway devnet deployer key (`6QC8...w9XG`).

| Deployed program | Size | Deploy transaction |
|---|---|---|
| `pennyweight_registry` | 34,936 bytes | [3vt2rnUEho...JkJUVg](https://explorer.solana.com/tx/3vt2rnUEhoJQDyhxUgCzz66Qytp9WWT1nHowiRpnxQKbWwiYnsiJNs7kgerkqB8SEfwQY524pc5gtmHKZ8JkJUVg?cluster=devnet) |
| `pennyweight_vault` | 52,320 bytes | [5hiX88Tuaf...H3kt5c](https://explorer.solana.com/tx/5hiX88TuafmCf4ghzbc12jC9GjtR8b6qH7WJHwXQ7WunXWi4EgYRGoNm2MT47PRDuLfNkfmghjBTBHvhcPH3kt5c?cluster=devnet) |

The end-to-end run sent real calls through the buyer proxy, the seller and the standalone facilitator into the vault program. Each settlement succeeded, ran the vault program and moved exactly 1000 base units (0.001 test token) from the budget's vault to the payee:

| Call | Settlement transaction | Payee token account | Budget vault |
|---|---|---|---|
| 1 | [3j9f4LwxTX...iM2XmN](https://explorer.solana.com/tx/3j9f4LwxTXkhcPBtBJgScZMZQtCbwjAnQ9DsfTW2BfoeWgnvwE7DUDt68H432UxrRpqGGA22CFyyeMe15ciM2XmN?cluster=devnet) | +1000 | -1000 |
| 2 | [8M9K9fnCwL...EPkKoQ](https://explorer.solana.com/tx/8M9K9fnCwLekUbh1VK7z1whEFG7i5snftG67BkNw2s3XMtjqFFdSo9QeHdzQEu2yG8xJkWZ2rquvS57K4EPkKoQ?cluster=devnet) | +1000 | -1000 |
| 3 | [5Nes2T1rt5...noKSzG](https://explorer.solana.com/tx/5Nes2T1rt5ZTLNwd7522mRmn3zhRBujDAsHPcxhLKEyxe6FoHJE31VwTcytxPckt9iZCA7BDxgqGi4iRX8noKSzG?cluster=devnet) | +1000 | -1000 |

The Budget account after those three calls ([AF8fWsruZM...jpRkSy](https://explorer.solana.com/address/AF8fWsruZMThLM2wQQMMdyDtXNa4p8VcBjRBzejpRkSy?cluster=devnet)), decoded from its on-chain bytes:

| total_cap | per_call_cap | spent | call_count | killed | vault balance | expires (UTC) |
|---|---|---|---|---|---|---|
| 3000 | 2000 | 3000 | 3 | false | 2000 | 2026-12-15 08:33 |

Refusals. None of these became a transaction: the proxy stops its call before anything is signed, and the program's refusals were simulated against the live devnet accounts, so they have no signature.

| Attempt | Run | Refused by | Reason |
|---|---|---|---|
| 4th call through the buyer proxy | end to end | the proxy (layer 1) | `over_total_cap` |
| 4th payment, proxy bypassed (the agent key signs directly) | end to end and demo | the vault program (layer 2) | `OverTotalCap` |
| Wrong price (999 instead of 1000) | end to end and demo | the vault program | `InvalidAmount` |
| Wrong payee token account | end to end and demo | the vault program | `PayeeNotAllowed` |
| Payment after the owner stopped the budget | demo | the vault program | `Killed` |

A separate demo run registered a tool, created and funded a budget, made three more payments ([1](https://explorer.solana.com/tx/2SLkm8qqVf47AyEiqruSzuy3B7mVmuWc9RMJRTZYEUDfuoHaTnFoJmQeRB6Zx8n13oYWP6URHQYcwhdL4YjTDqm?cluster=devnet), [2](https://explorer.solana.com/tx/5oiiaH93uCJ8EmEJSKdtFRtTFTyQQJGPBXTbAubv7anQRDgNGVMSi2KDgnhB4S49iJeTFp25z82uWoFpb8m8maDV?cluster=devnet), [3](https://explorer.solana.com/tx/3bQ6bTNG4fajPSayd8KaAw2h8TMEHQ1xYGonztKgvY8KBpgpp8Az6AqJUTBzWZ2ZHnRpAteSwmWFM4G6C4jDVyxE?cluster=devnet)), stopped the budget ([kill](https://explorer.solana.com/tx/5P6qwuJ36SEREqwJgRv7vR3JgVZ5LegrD1SmThfXVaXovgeiMs5KvVGwX4KkD8tMaCw9aAdjjctsbay1qpWnqwhw?cluster=devnet)) and withdrew and closed it ([withdraw](https://explorer.solana.com/tx/3AZK4etUf8Q3xZNUbqkCQgUtoCSN2wcvCq45PmRTTQshJL3ME6twfDiHSWkpFGnv1tFgmytP5BF7UkPX1QJn7LrV?cluster=devnet)): the owner got back the 2000 left in the vault, and the Budget and vault accounts are gone from the chain. Its setup transactions are in `deployments/devnet.json`.

**The CoinGecko tools through the vault (devnet, 2026-12-15).** The real seller command line serves the real CoinGecko tools through the vault scheme with `--devnet-vault <test mint>` and one `--tool-account <tool>=<registry account>` per tool; it needs `--facilitator-url` (the built-in facilitator does the `exact` scheme), and without `--devnet-vault` nothing about the mainnet path changes. `scripts/devnet-coingecko-e2e.ts` registered the three tools in the registry, funded a budget (total 20000, per call 10000 base units), started the standalone facilitator, the seller command line and the buyer proxy, and had an MCP client call each tool once through the proxy. **The tools read CoinGecko's live API with the project owner's own CoinGecko key; the payment was a throwaway devnet test token, not USDC and not real money.**
```bash
npm run facilitator -- --fee-payer programs/keys/facilitator.json --network devnet --vault-program 9HEp9CJQXLKxKa78QsJMSLz59bAWxKYAe8sdvK4XBS5Z --pay-to <SELLER> --asset <TEST_MINT> --port 8789
npm run sell -- --pay-to <SELLER> --facilitator-url http://127.0.0.1:8789 --devnet-vault <TEST_MINT> \
  --tool-account token_risk_brief=<registry account> --tool-account pool_momentum=<registry account> --tool-account trending_screen=<registry account>
```

| Tool | Price (base units) | Settlement transaction | Response size |
|---|---|---|---|
| `token_risk_brief` | 5000 | [5G7DAdjFAM...KwUo3C](https://explorer.solana.com/tx/5G7DAdjFAMyEHVwXafM49t4WNq2tfWCu4H2QnGQY9YGcSeG7ZkpRN8eZEyF1NyBxsbEsD2nCsqJHV1iLbNKwUo3C?cluster=devnet) | 677 bytes |
| `pool_momentum` | 5000 | [3yNEd7Bpjt...9s9MtG](https://explorer.solana.com/tx/3yNEd7BpjtDmTmH67fv5qmScgeeYZjAp41rLva317nLavP2fS8AfPC3H2tPK6LPXfF9TzYr8FnyRD2wA4t9s9MtG?cluster=devnet) | 504 bytes |
| `trending_screen` | 10000 | [2sjVw2wr1g...KVkba9](https://explorer.solana.com/tx/2sjVw2wr1gtC3iQWbAhcpmy1PnnfsvqMiMtyDpLf39L6XpcR3ihUtmpnRPynQ9HwShZYgAMTPStdTnbhbMKVkba9?cluster=devnet) | 1258 bytes |

Every answer carried the attribution text. A 4th call (`token_risk_brief` again) was refused by the buyer proxy with `over_total_cap` before anything was signed: the facilitator was not asked and the tool made no CoinGecko request, so 3 paid calls made 3 CoinGecko requests. `scripts/devnet-verify.ts coingecko` re-read the three transactions from devnet RPC at `finalized`: each succeeded, ran the vault program and moved exactly its price from the budget's vault to the seller, and the Budget account shows `spent` 20000 and `call_count` 3. The full output is in [docs/devnet-coingecko-proof.txt](docs/devnet-coingecko-proof.txt); no CoinGecko response is stored in it or anywhere else in this repository.

## Quick start
**Prerequisites:** Node 20.12 or later and npm. Rust and the Solana CLI (inside WSL on Windows) are needed to rebuild and test the programs. The devnet scripts use throwaway keys in `programs/keys/`; a mainnet run uses small dedicated wallets.

These steps ran from a clean copy of the repository (no `node_modules`, `.env` or keys) on 2026-12-15; `npm install` took about four minutes there.

| Command | What it does | Needs |
|---|---|---|
| `npm install` | installs the dependencies (245 packages) | network access |
| `cp .env.example .env` (Windows cmd: `copy .env.example .env`) | creates `.env` from the example, which holds no real value | nothing |
| `npm test` | 96 offline tests: no network, no wallet | nothing |
| `npm run typecheck` | typechecks every package; no output when it is clean | nothing |
| `npm run demo` | offline walk-through with stub transaction ids: paid calls, budget refusal, kill switch | nothing |
| `npm run web` | serves the site at http://127.0.0.1:4173 | nothing |
| `npx tsx scripts/live-coingecko.ts` | free live read of the three tools against CoinGecko, 1 request each | `COINGECKO_PRO_API_KEY` |
| `npx tsx scripts/devnet-verify.ts coingecko` | re-reads the CoinGecko devnet run from the chain | network access to devnet RPC |

`npm test`, `npm run typecheck` and `npm run demo` need nothing in `.env`; fill in what you use:

| Value in `.env` | Needed for |
|---|---|
| `COINGECKO_PRO_API_KEY` | the live read above, and the seller (a CoinGecko plan whose API terms allow your use). Without it the live script stops with "COINGECKO_PRO_API_KEY missing" |
| `SOLANA_RPC_URL` | mainnet: the seller, the buyer and the wallet MCP. The example value is the free public endpoint, which rate-limits; a provider URL usually carries an API key, so treat it like one |
| `SOLANA_DEVNET_RPC_URL` (optional, not in the example) | the devnet scripts and `--devnet-vault`; they use the public devnet endpoint when it is not set |

**Windows notes.** MCP clients that start a command without a shell cannot find `npm` (it is `npm.cmd`), so the config goes through `cmd /c`. A server URL with `&` needs the `node` form (see [Use it](#use-it)), because `cmd` reads an unquoted `&` as the end of the command. The Rust tests run inside WSL.

**Programs and devnet scripts.** The program tests need Rust and the Solana CLI; on Windows run them inside WSL, and put `~/.cargo/bin` before the Solana CLI's `bin` in `PATH` to avoid a harmless `cargo-build-sbf` warning. The first run builds everything from scratch and took about 22 minutes in WSL. 26 tests pass, loading the built programs into an in-process SVM with the real SPL Token program:
```bash
bash programs/test.sh
```
The devnet scripts use throwaway keys in `programs/keys/`, which is git-ignored. A fresh clone makes its own (`solana-keygen new` for `deployer`, `owner`, `agent`, `seller`, `facilitator`, `mint`, `registry-program` and `vault-program`) and then puts its two program ids in `programs/vault/src/lib.rs`, `programs/tests/tests/programs.rs` and `packages/vault/src/program.ts`. Without the keys the scripts stop with "could not read a keypair".
```bash
bash scripts/devnet-deploy.sh          # says which address to fund if the deployer is short
npx tsx scripts/devnet-vault-demo.ts   # register, budget, three payments, the refusals; writes docs/devnet-demo-output.txt
npx tsx scripts/devnet-e2e.ts          # agent -> proxy -> seller -> facilitator -> vault; writes docs/devnet-proof.txt
npx tsx scripts/devnet-verify.ts       # re-reads every transaction and the Budget account from devnet RPC and adds the results to the proof files
npx tsx scripts/devnet-coingecko-e2e.ts   # the three CoinGecko tools paid through the vault (needs COINGECKO_PRO_API_KEY in .env); writes docs/devnet-coingecko-proof.txt
npx tsx scripts/devnet-verify.ts coingecko   # re-reads that run from devnet RPC
npx tsx scripts/mcp-client-check.ts    # an MCP client starts the buyer proxy as the config below says, pays on devnet, uses the budget and kill tools; writes docs/mcp-client-check.txt
```
These ran against devnet on 2026-12-15 with the builds in this repository; the results are in the sections above.

## Use it
### Seller and buyer proxy on mainnet
This spends real USDC; use a small dedicated wallet.
```bash
# Both CLIs read COINGECKO_PRO_API_KEY and SOLANA_RPC_URL from .env in the current folder (or pass --rpc).
# Seller. --fee-payer is a keypair file with a little SOL; --pay-to must already hold a USDC token account (about 0.00075 SOL rent, once).
npx tsx packages/seller/src/cli.ts --pay-to <SELLER_WALLET> --fee-payer ./keys/feepayer.json --port 8788
# Buyer proxy: $0.05 budget, max $0.01 per call, 60 minutes, paying the seller's wallet.
npx tsx packages/buyer/src/cli.ts --upstream-url http://127.0.0.1:8788/mcp --budget 0.05 --per-call 0.01 --expires 60m \
  --allow token_risk_brief=<SELLER_WALLET> --allow pool_momentum=<SELLER_WALLET> --allow trending_screen=<SELLER_WALLET> \
  --keypair ./keys/payer.json --dashboard 8787
```
The seller lists its tools, prices and pay-to address at `/.well-known/pennyweight.json`; that is where the buyer owner reads the address for the allowlist.

### MCP client config for the buyer proxy
Stdio; the keypair path must be absolute. The client sees the paid server's tools plus two free ones, `pennyweight_budget` and `pennyweight_kill`.

macOS and Linux:
```json
{ "mcpServers": { "pennyweight": { "command": "npm", "args": ["--silent", "--prefix", "<path-to-pennyweight>", "run", "buy", "--",
  "--upstream-url", "http://127.0.0.1:8788/mcp", "--budget", "0.05", "--per-call", "0.01", "--expires", "60m",
  "--allow", "token_risk_brief=<SELLER_WALLET>", "--keypair", "<path-to>/payer.json"] } } }
```

Windows (clients start the command without a shell and cannot find `npm`, which is `npm.cmd`, so go through `cmd`):
```json
{ "mcpServers": { "pennyweight": { "command": "cmd", "args": ["/c", "npm", "--silent", "--prefix", "<path-to-pennyweight>", "run", "buy", "--",
  "--upstream-url", "http://127.0.0.1:8788/mcp", "--budget", "0.05", "--per-call", "0.01", "--expires", "60m",
  "--allow", "token_risk_brief=<SELLER_WALLET>", "--keypair", "<path-to>/payer.json"] } } }
```
**A server URL with `&` (two or more query parameters) uses the `node` form on Windows.** `cmd` reads an unquoted `&` as the end of the command and tries to run the rest of the URL as a new command, and quoting the URL inside the JSON did not help when the client starts `cmd` (tested with the MCP SDK's stdio client; the buyer stops with "need --budget ..." and `cmd` reports `'tag' is not recognized`). Starting Node directly uses no shell, and the URL is passed through intact:
```json
{ "mcpServers": { "pennyweight": { "command": "node", "args": ["--import", "file:///<path-to-pennyweight>/node_modules/tsx/dist/esm/index.mjs", "<path-to-pennyweight>/packages/buyer/src/cli.ts",
  "--upstream-url", "https://example.com/mcp?room=a&tag=b", "--budget", "0.05", "--per-call", "0.01", "--allow", "token_risk_brief=<SELLER_WALLET>", "--keypair", "<path-to>/payer.json", "--rpc", "<MAINNET_RPC_URL>"] } } }
```
This form does not run in the repository folder, so it does not read `.env`: give the RPC with `--rpc` (a provider URL carries a key, so keep that config file private) or leave it out with `--vault` on devnet. The configs above were checked with paths that contain no spaces.

### Dashboard
The buyer command line serves a local dashboard with `--dashboard <port>` (for example `--dashboard 8787`, then http://127.0.0.1:8787). It shows spend, receipts and blocked calls, and has a stop button. It uses the same stylesheet as the website and answers requests from local hosts.

![Pennyweight dashboard (offline demo, simulated payments)](docs/screenshots/dashboard.png)

*Local dashboard, from the offline demo with stub transaction ids, not from mainnet.*

### Wallet MCP (read only)
`packages/wallet-mcp` is an MCP server with three tools: `wallet_balance` (USDC and SOL of the public address given by `--address`, read from `SOLANA_RPC_URL`), `wallet_budget` (the same snapshot as the proxy's `pennyweight_budget`, read from the proxy's state folder) and `wallet_history` (settled, released and unresolved payments; `limit` defaults to 20, at most 100). It takes no private key and cannot sign or send; a test fails if it imports code that could.
```bash
npm run wallet -- --address <PUBLIC_ADDRESS> --state-dir .pennyweight
npx tsx scripts/wallet-mcp-check.ts --from-tx <signature of a settled mainnet payment>   # MCP client check, read-only; the payer address is read from the transaction
```

macOS and Linux config:
```json
{ "mcpServers": { "pennyweight-wallet": { "command": "npm", "args": ["--silent", "--prefix", "<path-to-pennyweight>", "run", "wallet", "--", "--address", "<PUBLIC_ADDRESS>"] } } }
```

Windows config (through `cmd`, for the same reason as above):
```json
{ "mcpServers": { "pennyweight-wallet": { "command": "cmd", "args": ["/c", "npm", "--silent", "--prefix", "<path-to-pennyweight>", "run", "wallet", "--", "--address", "<PUBLIC_ADDRESS>"] } } }
```

### Standalone facilitator
`packages/facilitator` serves the seller's facilitator over HTTP (`GET /supported`, `POST /verify`, `POST /settle`), so it can run apart from the seller and keep the fee payer key to itself. The seller uses its built-in facilitator unless you pass `--facilitator-url`.
```bash
npm run facilitator -- --fee-payer ./keys/feepayer.json --pay-to <SELLER_WALLET>
npm run sell -- --pay-to <SELLER_WALLET> --facilitator-url http://127.0.0.1:8789
```
Hard caps are checked before anything is signed or sent: `--max-amount` (default 10000 base units, 0.01 USDC), payees restricted to `--pay-to` or `--allow-payto`, USDC on mainnet (`--asset`), `--max-settles-per-minute` (default 30) and no split payments. It listens on 127.0.0.1 and has no authentication, so keep it on the same machine or behind your own. It is covered by offline tests, and the devnet runs above used it with the `vault` scheme.

### Website
`npm run web` serves the four-page site at http://127.0.0.1:4173 (landing, sell a tool, run an agent, docs). The pages use real results from the mainnet test round; the budget simulator and planner run in the page and move no money. The site is deployed on Vercel from this repository (static, no build): https://pennyweight-delta.vercel.app. `vercel.json` sets the output folder to `packages/web/public`, skips the install and runs no build; no environment variables are needed. Pushes to the default branch redeploy automatically.

![The Sell a tool page](docs/screenshots/seller.png)

*Sell a tool: describe a tool and copy the library code, the command or the manifest.*

## Environment variables
Names of the variables, with no values; set them in `.env` or the environment.

| Name | Used by |
|---|---|
| `COINGECKO_PRO_API_KEY` | the seller, `scripts/live-coingecko.ts`, `scripts/devnet-coingecko-e2e.ts` |
| `SOLANA_RPC_URL` | the mainnet seller, buyer and wallet MCP |
| `SOLANA_DEVNET_RPC_URL` | the devnet scripts and `--devnet-vault` |
| `PENNYWEIGHT_FACILITATOR_MAX_AMOUNT`, `PENNYWEIGHT_FACILITATOR_ALLOW_PAYTO`, `PENNYWEIGHT_FACILITATOR_MAX_SETTLES_PER_MINUTE` | the standalone facilitator's caps (the flags win) |
| `PENNYWEIGHT_OUT_DIR` | the devnet scripts: where `deployments/` and `docs/` outputs are written |
| `PW_CG_COUNT_FILE`, `PW_CG_MAX` | `scripts/cg-counter.mjs`: counts and caps the requests a process makes to CoinGecko |

## Repository layout
```
packages/core             budget policy, ledger, redaction, money helpers
packages/buyer            guard, proxy, dashboard, CLI
packages/seller           paid MCP server, facilitator, serving, CLI
packages/tools-coingecko  client and tools
packages/vault            client side of the programs and the vault scheme
packages/facilitator      standalone facilitator
packages/wallet-mcp       read-only wallet MCP
packages/web              the four-page website (public/)
programs/                 the two Solana programs (registry, vault) and their tests
scripts/                  live read and devnet runs
docs/                     VERIFIED.md, LIVE-CHECKS.md, devnet proofs, screenshots/
deployments/devnet.json   devnet program ids and recorded runs
examples/                 offline demo
vercel.json               site deployment settings
```

## Roadmap
Forward steps that this README and `docs/VERIFIED.md` already name:

- The vault and registry programs on mainnet, and the standalone facilitator on mainnet.
- The CoinGecko tools paid for on mainnet, with the seller command line serving them in mainnet mode.
- Payment channels, which remove the per-settle fee; they were tested on mainnet and are separate from this build.
- Client checks with Claude Desktop and Cursor, on macOS and Linux, on real phones, Safari and Firefox, and with paths that contain spaces in an MCP config.
- Load runs against CoinGecko rate limits and a provider Solana RPC.

## Built for the Long Tail hackathon
**Track:** AI Agents with CoinGecko Data.

**Prior work.** Pennyweight is derived from **Sluice**, my earlier project for the QIE Hackathon 3.0 (pay-per-call MCP payment middleware on the QIE chain, paid in QUSDC). The idea and the budget-policy design carry over. Everything Solana is new and was built from 1 December 2026 for this hackathon: the x402 `exact` payment path on Solana mainnet, the in-process facilitator, the seller host, the buyer guard, the local dashboard and the CoinGecko tools. No QIE or EVM code is in this repository.

**Libraries and tools**, from `package.json` and the `Cargo.toml` files:

| Name | Version | Used for |
|---|---|---|
| `@modelcontextprotocol/sdk` | ^1.32.2 | MCP servers and clients: seller, buyer proxy, wallet MCP |
| `@x402/core`, `@x402/svm`, `@x402/mcp` | ^2.34.0 | the x402 payment protocol on Solana and in MCP |
| `@solana/kit` | ^8.6.0 | Solana addresses, keys, RPC and transactions |
| `@solana-program/token` | ^0.18.0 | token accounts and the vault client |
| `@solana-program/system` | ^0.16.0 | system-program instructions in the devnet scripts |
| `express` | ^5.3.0 | the seller's HTTP server |
| `zod` | ^4.6.7 | input schemas for tools |
| `typescript`, `tsx` | ^5.9.3, ^4.23.16 | typechecking and running TypeScript |
| `vitest` | ^2.1.9 | the 96 TypeScript tests |
| `solana-program` | 6.0.0 | the registry and vault programs (Rust) |
| `litesvm` | 0.18.4 | the 26 Rust program tests, in an in-process SVM |
| CoinGecko API, GeckoTerminal | | on-chain data for Solana, with attribution |
| Vercel | | static hosting for the website |

## Credits
The site design follows the style of the Tessel template on Framer, used as a style reference; no code or assets were copied.

Photographers: [Vitaly Gariev](https://unsplash.com/photos/woman-working-on-a-laptop-at-a-desk-5ruK7pUXzrA) · [Zan Lazarevic](https://unsplash.com/photos/person-using-laptop-computer-0WzeC6JtbHU) · [Jakub Żerdzicki](https://unsplash.com/photos/a-person-sitting-at-a-desk-with-a-calculator-and-a-notebook-LNnmSumlwO4) · [litoon dev](https://unsplash.com/photos/a-group-of-men-sitting-at-a-table-working-on-laptops-2K1CdpU5ABo)

Photos are from Unsplash and used under the Unsplash licence. They are stock photos, not Pennyweight users.

## Security
No keys in the repo. `.env` and keypair files are git-ignored. Logs and the ledger redact key material and API keys and show addresses as first and last four characters.

## Licence
MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
