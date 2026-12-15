// The main step of the probe: it only says what the pre step recorded.
const fs = require('fs')
const path = require('path')

const file = path.join(process.env.RUNNER_TEMP, 'pre-probe.json')
if (!fs.existsSync(file)) {
  console.log('::error::The probe has no record from a pre step. Reference it as owner/repo/path@ref: a local path gets none.')
  process.exit(1)
}
console.log(fs.readFileSync(file, 'utf8'))
