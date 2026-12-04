# On-chain withdrawals (ALGO, FARM, USDC on Algorand)

Replaces NOWPayments crypto **withdrawals**. NOWPayments **deposits** are unchanged.
Default **OFF** (`ONCHAIN_WITHDRAWALS_ENABLED` unset).

## What changed
- `POST /withdraw/crypto`, `GET /withdraw/crypto/{currencies,minimum,limits/:c,networks}` and
  `POST /withdraw/create` with `method: CRYPTO` now return **410 Gone**
  (`code: NOWPAYMENTS_WITHDRAWALS_RETIRED`). Business payouts with `method: CRYPTO` too.
- NOWPayments payouts already created keep draining: payout webhook, the 5-minute reconciler and
  admin approve/verify still work, so nothing in flight is stranded.
- New: `GET /withdraw/onchain/options`, `POST /withdraw/onchain/quote`,
  `POST /withdraw/onchain` (PIN or biometric + `Idempotency-Key`), `GET /withdraw/onchain`,
  `GET /withdraw/onchain/:reference`.
- Business payouts (`POST /business/payouts`, public API payouts): `method: ONCHAIN` with
  `crypto_currency` = ALGO | FARM | USDC and `crypto_address`.
- Admin: `GET /admin/onchain-withdrawals[?status=]`, `GET /admin/onchain-withdrawals/summary`
  (queue counts + payout wallet liquidity), `POST /admin/onchain-withdrawals/:ref/retry`,
  `POST /admin/onchain-withdrawals/:ref/cancel` (SUPER_ADMIN; refuses while the txn could still confirm).

## Money rules
1. PIN or trusted-device biometric (business: member PIN/biometric or a live API key).
2. Address checksum validated; FARM-internal addresses refused; ASA receivers must be opted in
   (clear error); empty ALGO receivers need >= 0.1 ALGO.
3. Fee = fee schedule key `withdrawal` (1.5% default). Settlement (FARM) -> KSh at the live
   FARM/KSh rate -> asset at the live ALGO/USDC KSh rate **plus** the configured spread
   (`USDC_KES_SPREAD_BPS`), rounded down. FARM pays 1:1.
4. The full FARM amount is **held** (locked) on create, together with the idempotency claim
   (`unique(user_id, idempotency_key)`) and the limits, in one DB transaction.
5. txId + lastValid are stored **before** broadcast. A retry asks the chain first; a second
   payout is never signed while the first could still land.
6. Chain-confirmed -> hold debited, fee credited, notification. Node-rejected, never broadcast,
   or expired unconfirmed (round > lastValid) -> hold released (refund). Business payouts are
   returned to the business wallet. Nothing else (Paystack webhook, admin approve/reject) can
   complete or refund an `ONCHAIN` withdrawal.
7. Flag off stops new sends; in-flight payouts still settle/refund (reconciler runs every 20 s
   while chain wallets are configured).

## Which wallet pays
| Asset | Sender | Network fee |
|---|---|---|
| FARM | FARM reserve (`FARM_RESERVE_MNEMONIC`) | funder (pooled) |
| ALGO, USDC | `ONCHAIN_WITHDRAW_HOT_*` if set, else the funder (keeps `ONCHAIN_WITHDRAW_FUNDER_FLOOR_ALGO`, default 10 ALGO) | the sender |

The FARM ledger debit is mirrored on chain by the existing sync (user custodial FARM -> reserve),
so the reserve is refilled with the FARM it pays out. ALGO/USDC deposits stay in user custodial
accounts (no sweep), so the ALGO/USDC hot wallet must be **pre-funded** by the platform.

## Env
Required to switch on: `ONCHAIN_WITHDRAWALS_ENABLED=true` plus the existing chain wallet vars
(`CHAIN_WALLETS_ENABLED`, `ALGORAND_*`, `FARM_ASA_ID`, `USDC_ASA_ID=31566704` on mainnet,
`FARM_RESERVE_ADDRESS`, `FARM_RESERVE_MNEMONIC`, `ALGO_KES_RATE_*`, `USDC_KES_RATE_*`).
Optional: `ONCHAIN_WITHDRAW_HOT_MNEMONIC` + `ONCHAIN_WITHDRAW_HOT_ADDRESS`
(+ `ONCHAIN_WITHDRAW_HOT_KEY_SCHEME`), `ONCHAIN_WITHDRAW_ASSETS` (default `ALGO,FARM,USDC`),
`ONCHAIN_WITHDRAW_MIN_FARM` (100), `ONCHAIN_WITHDRAW_MAX_FARM` (250000),
`ONCHAIN_WITHDRAW_USER_DAILY_MAX_FARM` (500000), `ONCHAIN_WITHDRAW_PLATFORM_DAILY_MAX_FARM`
(2000000), `ONCHAIN_WITHDRAW_FUNDER_FLOOR_ALGO` (10), `ONCHAIN_WITHDRAW_LIQUIDITY_WAIT_MINUTES` (60).
