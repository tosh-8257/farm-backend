# FAM multichain (Wormhole NTT) — draft

FAM (FARM Coin) is Algorand ASA **3808875871** (6 decimals, 21,000,000 fixed).
This module lets users move FAM between Algorand and **Base** with
Wormhole Native Token Transfers (NTT), using the Folks Finance Algorand NTT
contracts (audited by Adevar, Oct 2025) and Wormhole's EVM NTT contracts.

- Algorand = hub, **locking** mode (FAM is locked in the NttToken app).
- Base = peer, **burning** mode (FamPeerToken ERC-20, 6 decimals, minted only
  when FAM is locked on Algorand). Total supply stays 21M.
- Non-custodial: users sign in Pera (Algorand account or Universal Wallet EVM
  account via WalletConnect). The backend only validates and returns a plan.

## Switch (default OFF)

| Variable | Meaning |
| --- | --- |
| `FAM_MULTICHAIN_ENABLED` | `true` to switch on. Off unless every value below is set. |
| `FAM_NTT_NETWORK` | `mainnet` (default) or `testnet` |
| `FAM_ASA_ID` | Defaults to 3808875871; any other id is refused on mainnet |
| `FAM_NTT_ALGORAND_TOKEN_APP_ID` | NttToken (existing-ASA) app id |
| `FAM_NTT_ALGORAND_MANAGER_APP_ID` | NttManager app id |
| `FAM_NTT_ALGORAND_TRANSCEIVER_APP_ID` | WormholeTransceiver app id |
| `FAM_NTT_BASE_TOKEN_ADDRESS` | FamPeerToken on Base |
| `FAM_NTT_BASE_MANAGER_ADDRESS` | NttManager on Base |
| `FAM_NTT_BASE_TRANSCEIVER_ADDRESS` | WormholeTransceiver on Base |
| `FAM_BRIDGE_MIN` | Minimum FAM per transfer (default 1) |
| `FAM_BRIDGE_MAX_PER_TRANSFER` | App-side cap per transfer (default 50,000) |

On-chain rate limits (NttManager outbound/inbound) are the real safety limit;
the app caps are an extra layer.

## Endpoints

- `GET /v1/fam-bridge/status` — on/off, chains, limits.
- `POST /v1/fam-bridge/prepare` — `{from,to,amount,sender,recipient}` → plan the
  wallet signs (amount in base units, Wormhole chain ids, contract ids).
- `GET /v1/fam-bridge/track?chain=&txId=` — WormholeScan + explorer links.
- `GET /v1/admin/fam-bridge/status` — admin: which variable names are missing.

Next step after testnet contracts exist: build the unsigned Algorand group /
EVM calls server-side with `@folks-finance/wormhole-ntt-sdk` (capturing signer)
so the app only forwards them to Pera for signing.
