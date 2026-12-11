# FAM multichain (Wormhole NTT)

FAM (FARM Coin) is Algorand ASA **3808875871** (6 decimals, 21,000,000 fixed).
Users can move FAM between **Algorand, Base, Arbitrum, Optimism, BNB Chain,
Polygon and Avalanche** with Wormhole Native Token Transfers (NTT), using the
Folks Finance Algorand NTT contracts (audited by Adevar, Oct 2025) and
Wormhole's EVM NTT v1.2.0 contracts.

- Algorand = hub, **locking** mode (FAM is locked in the NttToken app).
- EVM chains = peers, **burning** mode (FamPeerToken ERC-20, 6 decimals, minted
  only when FAM is locked on Algorand). Total supply across all chains stays 21M.
- On-chain limit: 50,000 FAM per day each way per chain (NttManager rate limits).
- Non-custodial: users sign in their own wallet. The backend only validates and
  returns a plan. It holds no keys.
- Delivery is **manual-redeem** (no relayer is deployed): after the Wormhole
  VAA is ready, the transfer is completed on the destination chain
  (EVM: `WormholeTransceiver.receiveMessage(vaa)`; Algorand: verify VAA +
  `receive_message` + `execute_message`). Live 1 FAM round trip
  Algorand → Base → Algorand passed on 2026-12-11 (see `FAM_MULTICHAIN` plan).

## Live mainnet deployment (deployer 0x0D544AEdA24E8095769F02a8D4336Ef59C723cAC)

Algorand: NttToken app 3808912355, NttManager 3808912488, WormholeTransceiver 3808912571.

| Chain | Wormhole id | EVM id | FAM token | NttManager | WormholeTransceiver |
| --- | --- | --- | --- | --- | --- |
| Algorand | 8 | – | ASA 3808875871 | 3808912488 | 3808912571 |
| Base | 30 | 8453 | 0xe32c2ed54E398E77Daf673A120C55c8b95b1fbde | 0x1b9513c06Bb5fd01Bed12152Ba86E0111FD13563 | 0x16Cf12765800225De7314b09A4F3Ea97E9585FFd |
| Arbitrum | 23 | 42161 | same | same | same |
| Optimism | 24 | 10 | same | same | same |
| BNB Chain | 4 | 56 | same | same | same |
| Avalanche | 6 | 43114 | same | same | same |
| Polygon | 5 | 137 | 0xe32c2ed54E398E77Daf673A120C55c8b95b1fbde | 0x993416dd909a27c7eC93BB9a331ad853863A27F1 | 0xc483eBc5E885A17a01DbFC3357425f0358f8A937 |

Ethereum is not live yet (needs about 0.0025 ETH of gas).

## Switch

| Variable | Meaning |
| --- | --- |
| `FAM_MULTICHAIN_ENABLED` | `true` to switch on. On mainnet nothing else is required: the verified deployment above is built in. |
| `FAM_NTT_NETWORK` | `mainnet` (default) or `testnet` (Base Sepolia; every id below is then required) |
| `FAM_ASA_ID` | Defaults to 3808875871; any other id is refused on mainnet |
| `FAM_NTT_ALGORAND_{TOKEN,MANAGER,TRANSCEIVER}_APP_ID` | Optional overrides of the Algorand app ids |
| `FAM_NTT_<CHAIN>_{TOKEN,MANAGER,TRANSCEIVER}_ADDRESS` | Optional overrides; `<CHAIN>` = BASE, ARBITRUM, OPTIMISM, BSC, POLYGON, AVALANCHE |
| `FAM_BRIDGE_MIN` | Minimum FAM per transfer (default 1) |
| `FAM_BRIDGE_MAX_PER_TRANSFER` | App-side cap per transfer (default 50,000) |

## Endpoints (JWT required)

- `GET /v1/fam-bridge/status` — on/off, chains (ids, gas token, contracts), limits.
- `POST /v1/fam-bridge/prepare` — `{from,to,amount,sender,recipient}`, where
  from/to is `ALGORAND` or one of `BASE ARBITRUM OPTIMISM BSC POLYGON AVALANCHE`
  → plan the wallet signs (base units, Wormhole chain ids, contract ids, steps).
- `GET /v1/fam-bridge/track?chain=&txId=` — WormholeScan + source explorer links.
- `GET /v1/admin/fam-bridge/status` — admin: which variable names are missing.

The in-app wallet signing (Pera over WalletConnect) is a separate step; until it
ships the app shows the form and the supported chains but cannot sign.
