// Creates a testnet holder with a 250 BAR balance and a market-maker bid of 5 XRP for it.
// Pass --no-bid to leave the token without a buyer (exercises the return-to-issuer route).
import { Client } from 'xrpl'
const client = new Client('wss://s.altnet.rippletest.net:51233'); await client.connect()
const [issuer, holder, maker] = (await Promise.all([1, 2, 3].map(() => client.fundWallet()))).map(r => r.wallet)
const send = async (w, tx) => {
  const r = await client.submitAndWait({ ...tx, Account: w.address }, { wallet: w, autofill: true })
  if (r.result.meta.TransactionResult !== 'tesSUCCESS') throw new Error(`${tx.TransactionType}: ${r.result.meta.TransactionResult}`)
}
const bar = v => ({ currency: 'BAR', issuer: issuer.address, value: v })
await send(issuer, { TransactionType: 'AccountSet', SetFlag: 8 })
await send(holder, { TransactionType: 'TrustSet', LimitAmount: bar('1000000') })
await send(issuer, { TransactionType: 'Payment', Destination: holder.address, Amount: bar('250') })
if (!process.argv.includes('--no-bid')) {
  await send(maker, { TransactionType: 'TrustSet', LimitAmount: bar('1000000') })
  await send(maker, { TransactionType: 'OfferCreate', TakerPays: bar('250'), TakerGets: '5000000' })
}
console.log(`address=${holder.address}\nseed=${holder.seed}\ncurrency=BAR\nissuer=${issuer.address}`)
await client.disconnect()
