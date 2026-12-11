// The pre step of the probe: see action.yml. Plain Node, nothing to build.
const fs = require('fs')
const path = require('path')

async function request(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
    return { url, reached: true, status: res.status }
  } catch (err) {
    const cause = err && err.cause
    return { url, reached: false, error: String((cause && (cause.code || cause.message)) || err) }
  }
}

async function main() {
  const started = new Date().toISOString()
  // Any response counts as reached, and a failure is tried again: this is
  // about the firewall's verdict, not the remote's health.
  let allowed
  for (let attempt = 0; attempt < 3 && !(allowed && allowed.reached); attempt++) {
    allowed = await request(process.env['INPUT_ALLOWED-URL'])
  }
  const blocked = await request(process.env['INPUT_BLOCKED-URL'])
  const record = { started, finished: new Date().toISOString(), allowed, blocked }
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'pre-probe.json'), JSON.stringify(record, null, 2))
  console.log(JSON.stringify(record, null, 2))
}

main()
