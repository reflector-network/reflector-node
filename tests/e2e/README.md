# Cluster end-to-end runner

Drives the local three-node cluster from `tests/cluster/clusterData` through node changes, every kind of cluster config
update, governance votes, node outages and data-provider changes, against Stellar testnet, and writes a pass/fail report
per scenario to `tests/e2e/reports/`.

## Before a run

- Docker Desktop with host networking enabled (Settings → Resources → Network).
- The image built from the code under test: `npm run build && npm run build-docker-image`.
- A node-orchestrator checkout at `../node-orchestrator` with its dependencies installed and a `home/app.config.json`,
  and its MongoDB running. The runner starts its own orchestrator from that checkout on `http://localhost:12274`, in
  a working directory under `tests/cluster/clusterData/e2e/orchestrator`, with a copy of that config pointed at a
  database of its own; nothing else may answer on the port.
- A pubnet Soroban RPC on `http://localhost:8003` for the `pubnet` data source.
- For U8: `node tests/e2e/build-wasm.js` once (needs `../reflector-contract`, `../reflector-subscription-contract`,
  the Stellar CLI and the `wasm32v1-none` Rust target). U8 moves the price oracles and the beams between two pinned
  builds, and takes the subscriptions contract down to v1.0.0 and back to `tests/cluster/reflector_subscriptions.wasm`.
- B1 switches the beam's fee token, through governance, to a token it issues, pays one day of one feed with it and
  switches the token back, also when it fails.
- A beam writes a price only for a feed someone paid for, so the beams of a new cluster land no price update at all.
  B4 goes through every beam, one after the other: it pays one day of each feed nobody pays for now, the way B1 pays,
  waits for the price update that follows and reads the prices as the payer. It takes two config updates per beam
  and skips a beam whose feeds are all paid for.
- S1 creates a subscription whose webhook is a new [webhook.site](https://webhook.site) endpoint: nodes refuse webhook
  urls on loopback and private addresses, so the endpoint must be public. The subscription is cancelled afterwards.
- For GW1, GW2 and `gateway-checks.js`, two gateway images on this machine: `reflectornet/reflector-gateway:v1.0.7`
  (`docker pull` it) and `reflector-gateway-e2e:1.2.1`, built in the `../gateway` checkout with `node build.js` and
  `docker build -f docker/Dockerfile -t reflector-gateway-e2e:1.2.1 .` GW1 and GW2 skip when one is missing.
- For the same three, a node image that tells old and new gateways apart and whose exchanges connector signs
  requests (2.2.0 or later), and one that holds the batch encryption and reads the encrypted metrics answer
  (0.14.0-rc5 or later). An image built from a tree that pins an older connector cannot pass: GW1 and GW2 ask each
  node container and skip with that reason. GW1 and GW2 use the image the cluster runs (`E2E_IMAGE`,
  `reflector-node-dev` when it is not set); `gateway-checks.js` uses `E2E_IMAGE`, or `reflector-node-gwtest` when
  it is not set.
- A node refuses a gateway at a private address, so the gateway containers run on a Docker network of their own,
  `reflector-e2e-gw` (`203.0.114.0/24`), which the tests create and remove. `gateway-checks.js` uses a set of its
  own, the network `reflector-e2e-gwcheck` (`203.0.115.0/24`) and containers named `reflector-e2e-gwcheck-<n>`, so
  that it can run beside a cluster the runner is testing. The node containers reach it from the
  host network; the host itself does not. The 1.0.7 image starts its gateway ten seconds after the container, and
  the tests wait until every gateway answers.
- A node adopts a config only when its own operator approved it, and that approval counts by the node's own key. It
  also needs the approvals of a majority: of the node set of the config the node holds or, for a joining node that
  holds none, of the applied config's own node set. N1 and N3 approve the applied config with the joining node's key
  before they start it; in G1 the node of the operator who did not vote holds a config, so it stays on it until its
  operator approves the new one with its key.

## Commands

| Command | What it does |
|---|---|
| `node tests/e2e/run.js bootstrap` | Starts the runner's orchestrator if needed, points the cluster at localhost, posts its config as the first one, starts the containers on the host network |
| `node tests/e2e/run.js bootstrap --reset` | The same on a database no earlier run used |
| `node tests/e2e/run.js stop-orchestrator` | Stops the runner's orchestrator |
| `node tests/e2e/run.js` | Every scenario, in catalogue order (several hours) |
| `node tests/e2e/run.js N1 U3` | Only these |
| `node tests/e2e/run.js --from U4` | From U4 on |
| `node tests/e2e/run.js --list` | The catalogue |
| `--withdraw-open` | Withdraws a proposal left open by an interrupted run before starting |
| `node tests/e2e/run.js GW1 GW2` | Gives the first cluster node a 1.0.7 gateway, the second a 1.2.0 gateway and the third one of each, and checks that the exchanges feed keeps landing with every node's signature, that both gateways of the third node serve it, and that a webhook goes out through both. The nodes get their own gateway lists back afterwards |
| `node tests/e2e/run.js GW3` | Gives the first cluster node two 1.2.0 gateways with `signedOnly` on, replaces one by a 1.0.7 gateway at the same address, and checks that the old gateway is served nothing by the node (no key mode, one warning, the refusal in its connection issues, nothing proxied or posted in the gateway's own numbers; a 1.0.7 gateway cannot show a request it refused, so for those only the node's log speaks), that the feed and the webhooks go through the other gateway alone, and that a 1.2.0 gateway put back at that address is used again without a restart (step 8). Skips for the reasons of GW1 and GW2 and needs the subscription scenario's setup. About 65 minutes |
| `node tests/e2e/gateway-checks.js` | Needs no running cluster, only the first node home (for its keys), `../node-orchestrator` with its dependencies, `../admin-dashboard`, and Kraken's public API. Starts gateways of both versions and checks them with the node's own gateway code and exchanges connector in the node image, with the orchestrator's gateway check, and with the `docker run` line of the admin dashboard's script. One line per check, a report in `tests/e2e/reports/`, exit code 1 when a check fails. Ctrl-C removes its containers and network |

The cluster state carries over between runs: each scenario works out its change from what the chain and the
orchestrator hold, and skips with a reason when it cannot run (for example, no spare node key). Ctrl-C restores the
current scenario before exiting.

The health check between scenarios fails the run on a node that is not on the current config, an oracle that missed a
tick, a beam that went longer than the price heartbeat without a price update, or an unexpected error line. A beam is
judged only while one of its feeds is paid for: between two heartbeats it writes a price only when it moved past the
asset's threshold, and with no paid feed it writes nothing. Errors that only say a data source's RPC did not answer
are listed in the report as environment notes instead.

With host networking the containers share one network namespace, so only the first node's promtail can bind its port;
log shipping from the other nodes is off during a run.

## After a gateway scenario that was killed

A run that was killed, or stopped with a second Ctrl-C, leaves what GW1, GW2 or GW3 set up: the members on the test
gateway lists (each node's own list is kept beside it as `gateways.e2e-backup.json`), the gateway containers and their
network, and for GW2 and GW3 a subscription. The runner has no command for these; run the three lines below from the
root of this repository, with the same `E2E_CLUSTER_DIR` as the run if it set one, and never while the runner runs.

Put each member's own gateway list back, and restart every node whose list changed:

```
node -e "const g=require('./tests/e2e/lib/gateways'),n=require('./tests/e2e/lib/nodes');(async()=>{for(const {index} of require('./tests/e2e/lib/env').listNodes())if(g.restoreNodeGateways(index)){await n.restart(index);console.log('node'+index+': own gateway list back, restarted')}})().catch(e=>{console.error(e.message);process.exit(1)})"
```

Remove the scenarios' gateway containers (`reflector-e2e-gw-<n>`) and their network `reflector-e2e-gw`; those of
`gateway-checks.js` are left alone:

```
node -e "require('./tests/e2e/lib/gateways').removeAll().then(()=>console.log('removed'),e=>{console.error(e.message);process.exit(1)})"
```

Cancel the subscription the scenario left, with the id from its log line `created subscription <id>` in place of
`<id>`. It goes through the runner's orchestrator, which outlives a killed run, so cancel before `stop-orchestrator`:

```
node -e "const env=require('./tests/e2e/lib/env'),flow=require('./tests/e2e/lib/flow'),{contractOf}=require('./tests/e2e/lib/config'),{tokenIssuer}=require('./tests/e2e/lib/subscription'),{NonceStore,OrchestratorClient}=require('./tests/e2e/lib/orchestrator');const ctx={chain:require('./tests/e2e/lib/chain'),log:console.log,orch:new OrchestratorClient({baseUrl:env.settings.orchestratorUrl,nonces:new NonceStore(env.stateFile('nonces.json'))})};flow.current(ctx).then(({raw})=>{const contract=contractOf(raw,'subscriptions');ctx.subscription={contract,owner:tokenIssuer(contract.token),id:process.argv[1]};return require('./tests/e2e/scenarios/subscriptions')[0].restore(ctx)}).catch(e=>{console.error(e.message);process.exit(1)})" <id>
```
