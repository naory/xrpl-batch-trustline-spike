// Throwaway spike: can ONE Batch transaction empty a trustline and delete it?
// Runs on XRPL testnet with faucet-funded accounts. Two cases:
//   A) return the balance to the issuer + TrustSet(limit 0)
//   B) sell the balance for XRP on the DEX + TrustSet(limit 0)
import { Client } from 'xrpl'

const TF_INNER = 0x40000000 // tfInnerBatchTxn
const TF_ALL_OR_NOTHING = 0x00010000
const TF_SET_NO_RIPPLE = 0x00020000 // holder has no DefaultRipple, so NoRipple is its default state
const TF_SELL = 0x00080000
const TF_FILL_OR_KILL = 0x00040000

const client = new Client('wss://s.altnet.rippletest.net:51233')
await client.connect()

const { wallet: issuer } = await client.fundWallet()
const { wallet: holder } = await client.fundWallet()
const { wallet: maker } = await client.fundWallet() // a third party bidding on the DEX
console.log('issuer', issuer.address, '\nholder', holder.address)

const send = async (wallet, tx) => {
  const r = await client.submitAndWait(tx, { wallet, autofill: true })
  const res = r.result.meta.TransactionResult
  if (res !== 'tesSUCCESS') throw new Error(`${tx.TransactionType}: ${res}`)
  return r.result
}

const lines = async () =>
  (await client.request({ command: 'account_lines', account: holder.address, ledger_index: 'validated' })).result.lines

const info = async () =>
  (await client.request({ command: 'account_info', account: holder.address, ledger_index: 'validated' })).result.account_data

// Real issuers enable rippling so their token can move between holders.
await send(issuer, { TransactionType: 'AccountSet', Account: issuer.address, SetFlag: 8 })

// Give the holder a trustline with a balance.
const setup = async (currency, amount) => {
  await send(holder, {
    TransactionType: 'TrustSet', Account: holder.address,
    LimitAmount: { currency, issuer: issuer.address, value: '1000000' },
  })
  await send(issuer, {
    TransactionType: 'Payment', Account: issuer.address, Destination: holder.address,
    Amount: { currency, issuer: issuer.address, value: amount },
  })
}

// Build, sign once, submit the Batch; report outer + inner results.
const runBatch = async (label, currency, firstInner) => {
  const before = await info()
  const seq = before.Sequence
  const inner = (tx, i) => ({
    RawTransaction: {
      ...tx, Account: holder.address, Flags: (tx.Flags ?? 0) | TF_INNER,
      Sequence: seq + 1 + i, Fee: '0', SigningPubKey: '',
    },
  })
  const batch = {
    TransactionType: 'Batch', Account: holder.address, Flags: TF_ALL_OR_NOTHING, Sequence: seq,
    RawTransactions: [
      inner(firstInner, 0),
      inner({
        TransactionType: 'TrustSet', Flags: TF_SET_NO_RIPPLE,
        LimitAmount: { currency, issuer: issuer.address, value: '0' },
      }, 1),
    ],
  }
  console.log(`\n=== ${label} ===`)
  console.log('lines before:', JSON.stringify((await lines()).map(l => `${l.balance} ${l.currency}`)))
  const r = await client.submitAndWait(batch, { wallet: holder, autofill: true })
  console.log('outer result:', r.result.meta.TransactionResult, '| fee (drops):', r.result.tx_json.Fee, '| hash:', r.result.hash)

  // Inner transactions are validated as their own ledger entries; look each one up.
  const ledger = await client.request({
    command: 'ledger', ledger_index: r.result.ledger_index, transactions: true, expand: true,
  })
  for (const t of ledger.result.ledger.transactions) {
    const tx = t.tx_json ?? t
    if (tx.Account === holder.address && tx.TransactionType !== 'Batch') {
      console.log(`  inner ${tx.TransactionType}:`, (t.meta ?? t.metaData).TransactionResult)
    }
  }
  const after = await info()
  console.log('lines after: ', JSON.stringify((await lines()).map(l => `${l.balance} ${l.currency}`)))
  console.log('OwnerCount', before.OwnerCount, '->', after.OwnerCount,
    '| XRP change (drops):', Number(after.Balance) - Number(before.Balance))
}

// --- Case A: return to issuer + remove line ---
await setup('FOO', '100')
await runBatch('A: send balance to issuer + remove trustline', 'FOO', {
  TransactionType: 'Payment', Destination: issuer.address,
  Amount: { currency: 'FOO', issuer: issuer.address, value: '100' },
})

// --- Case B: sell for XRP + remove line ---
await setup('BAR', '250')
// Liquidity: a market maker bids 5 XRP for 250 BAR.
await send(maker, {
  TransactionType: 'TrustSet', Account: maker.address,
  LimitAmount: { currency: 'BAR', issuer: issuer.address, value: '1000000' },
})
await send(maker, {
  TransactionType: 'OfferCreate', Account: maker.address,
  TakerPays: { currency: 'BAR', issuer: issuer.address, value: '250' },
  TakerGets: '5000000',
})
await runBatch('B: sell balance for XRP + remove trustline', 'BAR', {
  TransactionType: 'OfferCreate', Flags: TF_SELL | TF_FILL_OR_KILL,
  TakerGets: { currency: 'BAR', issuer: issuer.address, value: '250' },
  TakerPays: '1', // any price; tfSell sells the whole balance or FillOrKill fails the batch
})

await client.disconnect()
