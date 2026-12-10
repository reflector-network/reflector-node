//Runs inside a plain Node.js container with the node-orchestrator checkout mounted at /orch, started by
//../gateway-checks.js: the orchestrator's own gateway check against real gateway containers. It prints one line of
//JSON and never prints a key.

//the orchestrator's logger writes under ./home/logs
process.chdir('/tmp')
const {validateGateways} = require('/orch/server/routes/gateway-validation')

const urls = JSON.parse(process.env.GW_URLS)
const keys = {validationKey: process.env.GW_KEY1, signingKey: process.env.GW_KEY2}

async function main() {
    const result = {
        notAdding: await validateGateways(urls, keys),
        adding: await validateGateways(urls, keys, undefined, true),
        //what the released dashboard sends
        keyOnly: await validateGateways(urls, {validationKey: keys.validationKey})
    }
    process.stdout.write(JSON.stringify(result) + '\n')
}

main().then(() => process.exit(0), err => {
    process.stderr.write(`orchestrator-side check failed: ${err.stack || err.message}\n`)
    process.exit(1)
})
