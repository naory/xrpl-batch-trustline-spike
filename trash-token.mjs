#!/usr/bin/env node
// Remove a trustline that still holds a balance, with ONE signature.
// Builds a Batch (sell-for-XRP or return-to-issuer, then TrustSet limit 0)
// and sends it to Xaman as a sign request.
//
//   node trash-token.mjs <address> <currency> [issuer] [--testnet] [--dry-run] [--slippage 5]
//
// Xaman credentials: XUMM_APIKEY and XUMM_APISECRET (env, or a .env file next to this script).
// Testnet only: set TESTNET_SEED to sign locally instead of through Xaman.
import { Client, Wallet } from 'xrpl'
import { existsSync } from 'node:fs'

const TF_INNER = 0x40000000
const TF_ALL_OR_NOTHING = 0x00010000
const TF_SET_NO_RIPPLE = 0x00020000
const TF_CLEAR_NO_RIPPLE = 0x00040000
const TF_CLEAR_FREEZE = 0x00200000
const TF_SELL = 0x00080000
const TF_FILL_OR_KILL = 0x00040000

const envFile = new URL('.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)

// ---- arguments ----
const args = process.argv.slice(2)
const flag = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true }
const option = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; return args.splice(i, 2)[1] }
const testnet = flag('--testnet')
const dryRun = flag('--dry-run')
const slippage = Number(option('--slippage', '5')) / 100
const [address, currencyArg, issuerArg] = args
if (!address || !currencyArg || !(slippage >= 0 && slippage < 1)) {
  console.error('usage: node trash-token.mjs <address> <currency> [issuer] [--testnet] [--dry-run] [--slippage 5]')
  process.exit(2)
}
const fail = msg => { console.error(`\nCannot continue: ${msg}`); process.exit(1) }

// ---- helpers ----
const currencyName = code => code.length === 40
  ? Buffer.from(code, 'hex').toString('latin1').replace(/\0+$/, '').replace(/[^\x20-\x7e]/g, '?')
  : code
const drops = n => `${(Number(n) / 1e6).toFixed(6)} XRP`

const client = new Client(testnet ? 'wss://s.altnet.rippletest.net:51233' : 'wss://xrplcluster.com')
await client.connect()
const ask = req => client.request({ ledger_index: 'validated', ...req }).then(r => r.result)

const allLines = async () => {
  const out = []
  let marker
  do {
    const r = await ask({ command: 'account_lines', account: address, limit: 400, marker })
    out.push(...r.lines); marker = r.marker
  } while (marker)
  return out
}

// Run a transaction against the current ledger without signing or submitting it.
const simulate = async tx => {
  try {
    const r = await client.request({ command: 'simulate', tx_json: { ...tx, Account: address } })
    const meta = r.result.meta ?? {}
    const result = r.result.engine_result ?? meta.TransactionResult
    if (!/^te[cfmlrs][A-Z_]+$/.test(result ?? '')) throw new Error(`unexpected simulate response: ${JSON.stringify(r.result).slice(0, 200)}`)
    let xrpDelta = 0
    for (const n of meta.AffectedNodes ?? []) {
      const m = n.ModifiedNode
      if (m?.LedgerEntryType === 'AccountRoot' && m.FinalFields?.Account === address && m.PreviousFields?.Balance) {
        xrpDelta = Number(m.FinalFields.Balance) - Number(m.PreviousFields.Balance)
      }
    }
    const fee = Number(r.result.tx_json?.Fee ?? 0)
    return { result, xrpOut: xrpDelta + fee }
  } catch (e) {
    // A node or network error says nothing about the token. Stop here: treating it as
    // "no buyer" would silently switch the plan to giving the balance back to the issuer.
    fail(`could not simulate ${tx.TransactionType} (${e.data?.error ?? e.message}); nothing was sent, try again`)
  }
}

// ---- 1. find the trustline ----
const want = currencyArg.toUpperCase()
const matches = (await allLines()).filter(l =>
  (l.currency.toUpperCase() === want || currencyName(l.currency).toUpperCase() === want) &&
  (!issuerArg || l.account === issuerArg))
if (matches.length === 0) fail(`no trustline for ${currencyArg}${issuerArg ? ' / ' + issuerArg : ''} on ${address}`)
if (matches.length > 1) {
  fail(`${matches.length} trustlines match ${currencyArg}; pass the issuer as the third argument:\n` +
    matches.map(l => `  ${l.account}  balance ${l.balance}`).join('\n'))
}
const line = matches[0]
const { account: issuer, currency, balance } = line
const label = `${currencyName(currency)} (issuer ${issuer})`
if (Number(balance) < 0) fail(`${address} owes this token (balance ${balance}); it is the issuing side of the line`)

const holder = (await ask({ command: 'account_info', account: address }))
const holderDefaultRipple = Boolean(holder.account_flags?.defaultRipple)
console.log(`Network:   ${testnet ? 'testnet' : 'MAINNET'}`)
console.log(`Account:   ${address}`)
console.log(`Trustline: ${label}`)
console.log(`Balance:   ${balance}`)
if (line.freeze_peer) console.log('Note:      the issuer has frozen this line; it cannot be sold, only returned')
if (Number(line.limit_peer) > 0 || line.peer_authorized) {
  console.log('Note:      the issuer has settings of its own on this line; it may stay visible after removal, but your reserve is still freed')
}

// ---- 2. decide: sell or return ----
const amount = { currency, issuer, value: balance }
const removeLine = {
  TransactionType: 'TrustSet',
  // Put every flag back to its default so the ledger deletes the line.
  Flags: TF_CLEAR_FREEZE | (holderDefaultRipple ? TF_CLEAR_NO_RIPPLE : TF_SET_NO_RIPPLE),
  LimitAmount: { currency, issuer, value: '0' },
}
const inners = []
let plan
if (Number(balance) > 0) {
  const baseFee = Number((await client.request({ command: 'fee' })).result.drops.base_fee)
  const batchFee = baseFee * 4 * 1.2 // 2x base for the Batch + 1x per inner, with the same cushion autofill adds
  const sale = await simulate({
    TransactionType: 'OfferCreate', Flags: TF_SELL | TF_FILL_OR_KILL, TakerGets: amount, TakerPays: '1',
  })
  if (sale.result === 'tesSUCCESS' && sale.xrpOut > batchFee) {
    const minOut = Math.max(1, Math.floor(sale.xrpOut * (1 - slippage)))
    inners.push({
      TransactionType: 'OfferCreate', Flags: TF_SELL | TF_FILL_OR_KILL,
      TakerGets: amount, TakerPays: String(minOut),
    })
    plan = `SELL ${balance} ${currencyName(currency)} for about ${drops(sale.xrpOut)} ` +
      `(the whole batch reverts if it would bring less than ${drops(minOut)}), then remove the trustline`
  } else {
    console.log(`Sale:      not worth it (${sale.result}, would bring ${drops(sale.xrpOut)} against a fee of ${drops(batchFee)})`)
    const back = { TransactionType: 'Payment', Destination: issuer, Amount: amount }
    const sim = await simulate(back)
    if (sim.result !== 'tesSUCCESS') fail(`the token can be neither sold nor returned to the issuer (${sim.result})`)
    inners.push(back)
    plan = `RETURN ${balance} ${currencyName(currency)} to the issuer, then remove the trustline`
  }
}
inners.push(removeLine)

// ---- 3. build the transaction ----
let tx
if (inners.length === 1) {
  plan = 'Balance is already zero: remove the trustline (a plain TrustSet, no Batch needed)'
  tx = await client.autofill({ ...removeLine, Account: address })
} else {
  const seq = holder.account_data.Sequence
  tx = await client.autofill({
    TransactionType: 'Batch', Account: address, Flags: TF_ALL_OR_NOTHING, Sequence: seq,
    RawTransactions: inners.map((t, i) => ({
      RawTransaction: {
        ...t, Account: address, Flags: (t.Flags ?? 0) | TF_INNER,
        Sequence: seq + 1 + i, Fee: '0', SigningPubKey: '',
      },
    })),
  })
}
// Leave about 15 minutes to sign; after that the transaction can no longer be applied.
tx.LastLedgerSequence = (await client.getLedgerIndex()) + 250
console.log(`\nPlan:      ${plan}`)
console.log(`Fee:       ${drops(tx.Fee)}`)

// ---- 4. sign ----
const report = async hash => {
  let res
  for (let i = 0; i < 30 && !res?.validated; i++) {
    await new Promise(r => setTimeout(r, 2000))
    res = await client.request({ command: 'tx', transaction: hash }).then(r => r.result, () => null)
  }
  if (!res?.validated) fail(`transaction ${hash} was not validated in time; check it in an explorer`)
  console.log(`\nValidated in ledger ${res.ledger_index}: ${res.meta.TransactionResult}  (${hash})`)
  if (tx.TransactionType === 'Batch') {
    // Inner transactions are recorded separately; the outer result alone proves nothing about them.
    const ledger = await client.request({ command: 'ledger', ledger_index: res.ledger_index, transactions: true, expand: true })
    for (const t of ledger.result.ledger.transactions) {
      const j = t.tx_json ?? t
      if (j.Account === address && j.TransactionType !== 'Batch') {
        console.log(`  ${j.TransactionType}: ${(t.meta ?? t.metaData).TransactionResult}`)
      }
    }
  }
  const still = (await allLines()).find(l => l.account === issuer && l.currency === currency)
  console.log(still
    ? `Trustline is STILL THERE (balance ${still.balance}). Nothing was removed.`
    : 'Trustline removed.')
  return !still
}

let ok = true
if (dryRun) {
  console.log('\nDry run. This is the transaction that would be sent for signing:\n')
  console.log(JSON.stringify(tx, null, 2))
} else if (testnet && process.env.TESTNET_SEED) {
  const wallet = Wallet.fromSeed(process.env.TESTNET_SEED)
  if (wallet.address !== address) fail('TESTNET_SEED does not belong to the given address')
  console.log('\nSigning locally with TESTNET_SEED (testnet only)...')
  const r = await client.submit(tx, { wallet, autofill: false })
  if (!/^tes/.test(r.result.engine_result)) fail(`submit failed: ${r.result.engine_result}`)
  ok = await report(r.result.tx_json.hash)
} else {
  if (!process.env.XUMM_APIKEY || !process.env.XUMM_APISECRET) {
    fail('no Xaman credentials. Create an app at https://apps.xaman.dev and put XUMM_APIKEY and XUMM_APISECRET ' +
      'in a .env file next to this script (or run with --dry-run to see the transaction).')
  }
  const { XummSdk } = await import('xumm-sdk')
  const qrcode = (await import('qrcode-terminal')).default
  const sdk = new XummSdk(process.env.XUMM_APIKEY, process.env.XUMM_APISECRET)
  const sub = await sdk.payload.createAndSubscribe({
    txjson: tx,
    options: { submit: true, expire: 15, force_network: testnet ? 'TESTNET' : 'MAINNET' },
    custom_meta: { instruction: plan.slice(0, 280) },
  }, ev => ('signed' in ev.data ? ev.data : undefined))
  console.log('\nScan with Xaman, or open the link on the phone that has the wallet:\n')
  qrcode.generate(sub.created.next.always, { small: true })
  console.log(sub.created.next.always, '\n\nWaiting for you to sign...')
  const resolved = await sub.resolved
  if (!resolved.signed) fail('the sign request was rejected or expired; nothing was sent')
  const payload = await sdk.payload.get(sub.created.uuid)
  if (payload.response.account !== address) {
    console.log(`Warning: signed by ${payload.response.account}, not ${address}`)
  }
  ok = await report(payload.response.txid)
}

await client.disconnect()
process.exit(ok ? 0 : 1)
