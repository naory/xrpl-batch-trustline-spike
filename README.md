# xrpl-batch-trustline-spike

Prototype: remove an XRP Ledger trustline that still holds a balance with **one
signature**, using a `Batch` transaction (XLS-56, `BatchV1_1`).

The batch runs in all-or-nothing mode and holds two inner transactions:

1. Either sell the whole balance for XRP (`OfferCreate` with
   `tfSell | tfFillOrKill`), or send it back to the issuer (`Payment`).
2. `TrustSet` with limit 0 and default flags, which deletes the line.

If any step fails the batch reverts: balance and trustline stay as they were and
only the network fee is spent.

## Files

| File | Purpose |
|---|---|
| `trash-token.mjs` | The utility: finds the line, quotes the sale, builds the batch, sends it to Xaman for signing, verifies the result |
| `setup-testnet.mjs` | Creates a testnet account holding a token (`--no-bid` leaves it without a buyer) |
| `spike.mjs` | The original proof that both routes work in a single batch |

## Usage

```
npm install
node trash-token.mjs <address> <currency> [issuer] [--testnet] [--dry-run] [--slippage 5]
```

- The sale is simulated against the live ledger. It is chosen only if it brings
  more than the batch fee; otherwise the balance is returned to the issuer.
- `--slippage` is the percentage below the quote at which the batch reverts
  (default 5).
- `--dry-run` prints the unsigned transaction and sends nothing.
- Without `--testnet` the utility targets **mainnet**.

### Signing

- **Xaman:** create an app at https://apps.xaman.dev and put `XUMM_APIKEY` and
  `XUMM_APISECRET` in a `.env` file next to the script. The utility shows a QR
  code and link, then waits for the signature.
- **Testnet only:** set `TESTNET_SEED` to sign locally. It is ignored without
  `--testnet`.

### Try it on testnet

```
node setup-testnet.mjs            # prints address, seed, currency, issuer
TESTNET_SEED=<seed> node trash-token.mjs <address> BAR --testnet
```

## Status

Tested on testnet with a locally held key: sell route, return-to-issuer route,
dry run. **Not yet tested:** the Xaman sign-request leg, and a sale into an AMM
pool. This is a prototype; read the plan it prints before signing anything on
mainnet.
