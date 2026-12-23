# @reflector/reflector-node

> Node server for [Reflector](https://reflector.network), decentralized Stellar price feed oracle

Check [architecture and general concepts overview](docs/how-it-works.md) to learn what's inside and how it works.

## Before you use an asset

A feed publishes the price that an asset's markets show. Before a contract or a service relies on an asset of a feed,
check that the asset fits that use: its markets, the age of its price (the `timestamp` against the ledger time) and its
price history.

## Usage | Prerequisites

1. Build and deploy [Reflector Oracle contract](https://github.com/reflector-network/reflector-contract).
2. Create a multisig account to protect the contract. Ensure that each signer corresponds to a distinct Reflector cluster node and 
   master weight is set to 0.

### Initial cluster configuration

Prepare `app.config.json` file and save it to the `home` directory which will be utilized by Reflector node. 

```json
{
  "secret": "SA5G...1DKG",
  "port": 30347,
  "dataSources": {
    "pubnet": {
      "name": "pubnet",
      "type": "db",
      "sorobanRpc": ["http://172.16.5.4:8003/", "https://stellar-rpc.local/"]
    }
  }
}
```

Where:
- `secret` (string) - node secret key (should be unique for every node in the cluster). Keep the file readable by its
  owner only (`chmod 600`); the node never rewrites it, and closes its home directory to other users (`chmod 700`) at start
- `dataSources` (settings[]) - price data sources configuration; a source's optional `providers` block chooses its
  providers and their settings (for a Stellar source, its pool providers: see the stellar-connector README "Pool
  providers"), and must be the same on every node, except while operators remove an exchange for a while (see
  [Removing an exchange](#removing-an-exchange))
- `dbSyncDelay` - no longer read: the sync delays are the same for every node (trades gossip 15 s after each minute,
  oracle and subscriptions rounds 20 s after their tick). A node whose config still has it logs a warning at boot.
- `port` (number) - [optional] TCP port for inbound connections (30347); 1024 or above in the Docker image, see
  [Default ports](#default-ports)
- `trace` - no longer read: the node always logs everything, debug and trace lines included, and nothing switches that
  off. A node whose config still has it logs a warning at boot. So does a node whose home directory still holds
  `.state.json`, where earlier releases kept a trace toggle made from the dashboard; the file can be deleted.
- `orchestratorUrl` (string) - [optional] orchestrator endpoint, `https://` or `wss://`
  (`https://orchestrator.reflector.network`). `http://` and `ws://` are accepted for a local or staging cluster;
  to any host but this machine they are logged as a warning at boot, because the orchestrator is authenticated by TLS
  alone and it sends the node the cluster secret. Any other scheme stops the node at boot. Prefer `https://` with no path: the Docker image derives promtail's log push URL from this value
  (mapping `wss://` to `https://`, keeping any path and leaving out trailing slashes)
- `handshakeTimeout` (number) - [optional] timeout to drop hanging incoming node connections
- `clusterConfigHash` - no longer read. A node takes a cluster config only when it carries the approval of its own
  operator, by the node's own key, next to the approvals of a majority of the node set the node holds (for a node with no config: of the config's own node set) — see
  [the admin guide](docs/admin/guide/index.md#how-a-node-decides-to-take-a-cluster-config). A node whose config still
  has this setting logs a warning at boot and ignores it
 
If you are joining the existing cluster, ask other node operators to share their basic config params, then override `secret` and data sources configuration parameters.

---

## Usage | Docker image (for node operators)

Docker configurations to run Reflector node Docker image.

Prerequisites:
- Docker

### Running Docker container

Example startup script:

```bash
docker run -it -d --network host \
    -v "REFLECTOR_WORKDIR:/reflector-node/app/home" \
    --name=reflector-node \
    reflectornet/reflector-node:latest
```
- `REFLECTOR_WORKDIR` - path to the working directory where Reflector will store config and logs


#### Default ports 

- `30347`: WebSocket port for inter-cluster communication

The node runs as the unprivileged uid 1000 with host networking, so a `port` below 1024 cannot be bound: the node fails
with EACCES and supervisord restarts it in a loop. Keep the port at 1024 or above. A port that is already taken
(EADDRINUSE), for example by another node on the same host, stops the node the same way.

Inbound WebSocket connections are limited per cluster key, never per address, so peers may share an address or sit behind a proxy. A connection that does not name a key of the current cluster is closed before any challenge, and a refused socket that has not closed is destroyed after 1 s. Each cluster key may have at most 2 unanswered handshakes; a newer one closes the oldest, so the real peer always gets a slot and answers its challenge within a round trip. A validated connection replaces the peer's previous one.

#### Volumes

- Reflector working directory, e.g. `REFLECTOR_WORKDIR:/reflector-node/app/home`

The container runs the node and promtail as its unprivileged `node` user (uid 1000). On start it gives that user the
mounted working directory and closes it to every other user (`chmod 700`), because it holds the node secret and the
cluster RSA key; on the host the directory and its files are then owned by uid 1000. The directory must therefore be
writable and chown-able by root inside the container: a read-only mount or a root-squashed network share stops the
container at start with an error naming the home. The entrypoint itself must start as root, so `docker run --user`
stops the container at start with an error saying so.

### Updating node

1. Pull the latest docker image from Docker Hub
   ```bash
   docker pull reflectornet/reflector-node:latest
   ```
2. Stop current node container
   ```bash
   docker stop {container_id_or_name}
   ```
3. Remove current container
   ```bash
   docker rm {container_id_or_name}
   ```
4. Start new container  
   Use the same startup command for the updated container (general startup command format is [described above](#running-docker-container))

---

## Usage | Standalone (for node developers)

Prerequisites:
- Node.js 22.12 or later (required by @stellar/stellar-sdk 17)

1. Checkout this repository
   ```bash
   git checkout git@github.com:reflector-network/reflector-node.git
   ```
2. Install dependencies
   ```bash
   npm i
   ```
3. Start Reflector node
   ```bash
   npm run start
   ```
--- 

## Gateways

A node can send its exchanges price requests and subscription webhooks through gateways, so its own address stays
private. The list lives in `gateways.json` in the home directory and is pushed from the admin dashboard.

- Every URL is `http:` or `https:`, carries no user information, no query string and no fragment (a bare `?` or `#`
  counts), is not a private or reserved IP literal in any IPv4 or IPv6 spelling, and is at most 2048 characters long. A list holds at most 10 URLs, and a non-empty
  list needs a string `challenge`.
- An empty or missing list, or no `gateways.json` at all, means no gateways: the node sends directly.
- A non-empty list of which no entry is usable — or a `gateways.json` the node cannot read or parse — stops webhooks and
  exchanges price fetches on that node rather than sending them directly. The node reports it to the orchestrator as a
  connection issue, and the dashboard marks the list unusable. When half the nodes or more are in that state the
  exchanges feed stops for the whole cluster.
- `http` gateways are accepted; prefer `https`. With `http`, the token travels in plaintext wherever the node sends
  it. Price requests carry the token to a gateway in key mode and are signed to one in signed mode, and neither they
  nor their answers are encrypted, so with `http` they can be read on the way. A webhook batch to a gateway from 1.2.0
  on is encrypted whatever the scheme, while the gateway is in signed mode, and so is that gateway's metrics answer.
  `signedOnly` rules out the token for every gateway; without it, a gateway that has proved it holds the second key is
  not sent the token either, until the node restarts, the challenge changes, or the gateway is taken out of the list
  and put back.
- A gateway named by a hostname is checked by its name only. The node itself sends nothing to a private or reserved
  address, so it cannot ask a gateway whose name resolves to one which key the gateway holds. Without `signedOnly`
  (see "The `signedOnly` flag" below), such a gateway gets the token: a gateway before 1.2.0 serves exchange requests
  only, and webhooks and metrics through it are refused; a gateway from 1.2.0 on refuses the token and serves nothing.
  With `signedOnly` on, it gets signed price requests only: a gateway from 1.2.0 on serves exchange requests only, and
  one before 1.2.0 serves nothing. Without `signedOnly` the node writes
  `Gateway is at a private address: the node cannot ask it, so it gets the key and serves exchange requests only`
  (warn) once; with it on, the line described under "The `signedOnly` flag". Either way it asks the gateway again
  once an hour. A gateway from 1.2.0 on must be reachable at a public address: only price requests reach a gateway
  at a private address, so without `signedOnly` the node cannot ask it which key it holds, and with it the gateway
  gets no webhook batches. Name gateways by a public address or by a hostname you control.
- `signedOnly` sits in `gateways.json` next to `urls` and `challenge`. It is `true` or `false`. A file or a list
  without it means `false`; any other value makes the file unusable. The admin dashboard sets it in the signed gateway
  list when the orchestrator's check finds every gateway of the list to be a new gateway (see "Old and new gateways"
  below). You can also set it by hand in the file; the node reads the file at start only, and the next list saved from
  the admin dashboard replaces the value. See "The `signedOnly` flag" below for what the node does when it
  is on.
- A subscription's webhook URL is checked when the subscription is loaded: a string of at most 2048 characters, `http:`
  or `https:`, not a private or reserved IP literal. A URL that fails is left out and logged with the subscription id.
  What a hostname resolves to is checked where the connection is made: by the node when it posts directly, by the
  gateway otherwise.
- A webhook that answers with a redirect is followed, up to 2 times, by a gateway from 1.2.0 on or, without gateways,
  by the node, with the same rules: after a `301`, `302`, `307` or `308` the same body is posted to the new address,
  a `303` is not followed, the target is checked like a webhook URL and the address it resolves to like any other, and
  all of it shares the 5 s of one post.
- To check a file against these rules: `node src/utils/check-gateways.js <home>/gateways.json` (in the image:
  `/reflector-node/app/utils/check-gateways.js`). It prints the state (`none`, `usable` or `unusable`) and each
  problem by position and host, never a whole URL. It exits 1 when the list is unusable or any entry is refused, and
  when the file does not exist unless `--missing-ok` is given for a node that has none; even then the home directory
  must exist, so a mistyped home still fails. It checks IP literals only, not what a hostname resolves to. It checks
  the type of `signedOnly` as well.

### Old and new gateways

A gateway of version 1.2.0 or later is a new gateway. You create it with the script of the admin dashboard. It takes
signed requests only. A gateway before 1.2.0 is an old gateway: it checks a token that the node sends in the
`x-gateway-validation` header, and takes neither signed requests nor encrypted webhook batches.

A gateway from 1.2.1 on reads its key from `GATEWAY_SIGNING_KEY` (`gatewaySigningKey` in its `app.config.json`). It
refuses to start while `GATEWAY_VALIDATION_KEY` (`gatewayValidationKey`) is set.
A gateway made with 1.2.0 that the node uses in signed mode (its `Gateway mode` line says
`signed`) holds the signing key: start it again on the 1.2.1 image with `GATEWAY_SIGNING_KEY` in place of
`GATEWAY_VALIDATION_KEY`, with the same value. A gateway made with 1.2.0 that the node reports as refusing both keys was
started with the old key: create it again with the dashboard's script. A gateway made before 1.2.0 is created again with
the dashboard's script.

- The node makes two keys from the `challenge` in `gateways.json`. The first is the token for gateways before
  1.2.0. The second is held only by gateways from 1.2.0 on: the node signs requests with it, and the keys for webhook
  batches and metrics answers are made from it. The node never sends the second key to anyone.
- The node finds out by itself which gateway is which. There is no setting. It asks each gateway for its version with
  a signed request. A gateway that answers with a valid signature gets signed requests from then on. A gateway that
  refuses, or answers without a signature, and then accepts the token gets the token, as before.
- This happens right after a start and after every change of the list. It happens again as soon as a gateway refuses
  a request of the node. A gateway that gets the token is asked again with a signed request once an hour, so an old
  gateway that you replace is found without a restart.
- A gateway that has once given a correctly signed answer is never sent the token again, until the node restarts or
  the challenge changes. A gateway that is taken out of the list and put back is asked again.
- The clock of the node and the clock of a gateway from 1.2.0 on must be within 120 seconds of each other. If they
  are not, the gateway refuses the signed requests. Keep both clocks on time.
- A webhook batch still goes to two gateways. A gateway that refuses is passed over.
- A webhook batch (`POST /notifications`) to a gateway in signed mode is encrypted with AES-256-GCM. Its key is made
  from the second key, which the node never sends. The body goes out as `application/octet-stream` and is 29 bytes
  longer than the JSON. The JSON of a tick is cut at 1 MiB as before, so a tick carries as many notifications as
  before. A gateway that takes the token gets the batch as before.
- The answer of a gateway from 1.2.0 on to `GET /metrics` is encrypted the same way, with a key of its own made from
  the second key, and signed over the encrypted bytes. The node checks the signature on the bytes as received and then
  decrypts them. A gateway that gets the token answers with JSON that is not signed, and the node reads it as it is. A
  metrics answer that is not a JSON object counts as a failed read. Price requests and their answers are not
  encrypted: with `http` they can be read on the way, and with `https` the sizes and times of every request stay
  visible. The time and the size of a webhook batch and of a metrics answer stay visible with either scheme.

#### The `signedOnly` flag

With `signedOnly` on, every gateway gets signed requests only. The node never sends the token and never puts a
gateway in key mode, whatever the gateway answers. It also reports two connection issues in its statistics, which the admin dashboard
shows:

- `Gateway <host> refuses signed requests`: the gateway refused a signed request or answered it without a valid
  signature. Create it again with the current script of the admin dashboard.
- `Gateway <host> is at a private address and gets no webhook batches`: the node cannot ask a gateway at a private
  address, so it sends it no webhook batches.

The node reports the flag with its gateway numbers in the statistics (`dataFetch.gateways.signedOnly`). The admin
dashboard shows it as a lock on its Data fetch page.

The node writes these lines to its log:

- `Gateway mode` (info) with the `host` and the `mode`: `signed` or `key`. `signed` means the gateway gets signed
  requests: it takes them (a gateway from 1.2.0 on), or `signedOnly` sends it no other kind. `key` means it gets the
  token. No action is needed.
- `Gateway is outdated: create it again with the current script of the admin dashboard` (warn), with the `version` of
  the gateway and the `required` version (1.2.0). The gateway works with the token, but it is an old version: its
  answers are not signed, and its webhook batches and its metrics answer are not encrypted. Replace it as described
  below.
- `Gateway refuses signed requests: wrong key, clock more than 2 minutes off, or not a gateway of 1.2.0 or later. The gateway list is marked as updated, so the node sends it no key. Create the gateway again with the current script of the admin dashboard` (warn),
  with the `host` and the `reason`. It is written only with `signedOnly` on. Check that the address is the gateway's,
  that the challenge is the one the gateway was created with, and that the clocks agree. If the gateway is older than
  1.2.0, create it again. The line is written once for as long as this lasts, and the connection issue
  `Gateway <host> refuses signed requests` stays until the gateway answers with a valid signature.
- `Gateway is at a private address: the node cannot ask it. The gateway list is marked as updated, so it gets no key and no webhook batches` (warn),
  with the `host`. It is written only with `signedOnly` on. The node does not send to a private address, so it cannot
  ask this gateway and sends it no webhook batches. Name the gateway by a public address. The connection issue
  `Gateway <host> is at a private address and gets no webhook batches` stays until the gateway answers.
- `Gateway refuses both keys: wrong key, clock more than 2 minutes off, or not a gateway. A gateway started with the old key has to be created again with the current script of the admin dashboard` (warn),
  with the `reason`. Check that the address is the gateway's, that the challenge is the one the gateway was created
  with, and that the clocks agree. If the gateway was created with an old key, create it again. Requests to that
  gateway keep being refused until it is fixed. The line is written once for as long as this lasts, not at every
  refusal.
- `Gateway modes could not be settled; the next metrics round tries again` (warn). The node could not hand the gateway
  list to its exchanges connector. No action is needed unless it repeats. Then the `err` of the line gives the reason.
- `The exchanges connector in use cannot sign gateway requests: new gateways will refuse its price requests. Update the connector` (error).
  Update the node to a release that has a newer exchanges connector.

To replace an old gateway:

1. Update the node to 0.14.0 or later first.
2. On the gateway's server, remove the container.
3. Run the `docker run` line of the dashboard's script. The address and the challenge stay the same, so
   `gateways.json` does not change.
   An old gateway that is updated in place to 1.2.1 with its old start command stops at start. Create it again with
   the script.

Before you return a node to a version below 0.14.0, remove its new gateways from the list. Such a node cannot use
them and loses a share of its exchange requests.

## Removing an exchange

When an exchange is down or sends bad data, the operators can agree to leave it out of the exchanges price feed for a
while. Put it back once the exchange has recovered.

1. Open `app.config.json` in the node's home directory. With Docker, that is the folder mounted at
   `/reflector-node/app/home`.
2. In `dataSources`, set the `providers` of the `exchanges` entry to the exchanges to keep. Without a `providers` list
   the node uses `binance`, `bybit`, `coinbase`, `kraken`, `okx`, `bitstamp`, `cryptocom`, `kucoin`, `bitget` and
   `whitebit`. For example, to leave out Kraken:
   ```json
   "exchanges": {
     "type": "api",
     "name": "exchanges",
     "providers": ["binance", "bybit", "coinbase", "okx", "bitstamp", "cryptocom", "kucoin", "bitget", "whitebit"]
   }
   ```
   If the entry already has a `providers` list, remove the exchange from it. Leave the rest of the file unchanged.
3. Restart the node, because the file is read only at start. With Docker:
   ```bash
   docker restart reflector-node
   ```
   Use your own container name.

A round is priced only from the figures that a majority of the nodes read identically, and a node signs the round only
if it has read all of those figures itself. It never takes a figure from another node. So the exchange counts in a round
as long as a majority of the nodes still read it. A node that left it out earlier does not have the figures of that
exchange, and it does not sign the exchanges rounds until the exchange stops counting. It writes the warning
`This node lacks data of the round and does not sign it` for each of them.

For example, in a cluster of 7 nodes a majority is 4. While 1, 2 or 3 nodes have left the exchange out, the exchange
still counts and those nodes sign no exchanges round. When 3 nodes have left it, only 4 nodes sign. All four must sign;
if one does not, the round is missed. Once 4 nodes have left it out, only 3 read it, the exchange no longer counts, and
all nodes sign again, also those that still read it. A node that is down sends no report, so it counts as one that does
not read the exchange. For this reason, agree on a short time and let all operators change their nodes within it.

To put the exchange back, restore the previous `providers` list (or remove it) and restart the node. Adding an exchange,
or a forex provider, to a node's list works in the same way. As long as fewer than a majority of the nodes have it,
nothing changes: the exchange does not count and all nodes sign. Once a majority has it, it counts, and the nodes that
do not have it yet do not sign until they do. With 4 of 7, all four must sign, so the last operators should follow
quickly. For this reason, all operators make the change within a short agreed time.

### A node that does not sign a round

A node that logs `This node lacks data of the round and does not sign it` has not read all the figures that the round is
priced from, or has read different ones. The other nodes go on without it, and the round lands as long as a majority of
the nodes signs. The warning has these fields:

- `lacking`: the number of figures (one exchange, asset and minute each) that the node does not have.
- `byExchange`: how many of them each exchange accounts for.
- `minutes`: the timestamps of the minutes with missing figures.

Look for the cause in this order:

- Every exchange in `byExchange`, and only the newest minute in `minutes`: the whole fetch of this node is too slow, so
  it arrives after the round has read its data. See "Late" in the
  [admin guide](docs/admin/guide/index.md#data-fetch-times), and check the gateways.
- One exchange in `byExchange` for many minutes: the fetch of that exchange is slow or fails on this node. Check the
  fetch times in the Admin Dashboard (see "Data fetch times" in the admin guide) and the log of the exchanges connector.
- Gateways: a `gateways.json` with a list but no usable entry sends nothing, so the node fetches no exchanges data. The
  node reports it as a connection issue.
- A missing provider or key: the node reads fewer sources than the others. Compare its `dataSources` and `providers`
  with those of the other operators.
- Another `providers` list than the other nodes, for example after a change of exchanges that was not agreed.
- The first minutes after a start: the node has not fetched the minutes of the round yet. The warning stops by itself.

### Only a bare majority holds the data

A node that logs `Only a bare majority of the nodes holds the data of the round` has chosen the data of a round that
exactly a majority of the nodes hold. In a cluster of 7, four nodes hold it. The round still lands, but no signature is
spare: if one of the holders cannot build or send its transaction, the round is missed. A node writes the warning each
time it chooses the data of a round, and not in a cluster so small that all its nodes are the majority. The warning has
these fields:

- `requests`: the data sources and base assets of the round.
- `holders`: the public keys of the nodes that hold the chosen set.
- `notHolding`: the public keys of the nodes that do not. Look in the logs of those nodes for the warning of the
  previous section.

## Subscriptions

The nodes serve a subscription only when the cluster config lists both of its sides: each side must name a data source
that a price oracle or beam contract of the config reads, and an asset that such a contract lists or that is the base
asset those contracts have. A Stellar asset counts in either form, `CODE:ISSUER` or contract id. An asset that has
expired in its oracle still counts. A subscription that is not served
gets no price, no notification and no daily charge, and each node writes `Subscription is not served` to its log once,
with the reason. The subscriptions contract bills by the day since a subscription's last charge, so the first charge
after a subscription starts to be served also covers the days before. The rule is described in
[how it works](docs/how-it-works.md#which-subscriptions-are-served).

`valid-symbols.json` is no longer read. A node that still has the file in its home directory logs a warning at boot;
the file can be deleted.

## Admin Dashboard

[Admin Dashboard](https://node-admin.reflector.network) is a GUI that simplifies common administrative tasks, monitoring, and management of Reflector nodes.  
Check [admin guide](docs/admin/guide/index.md) for a short 101 course on node administration.

### Who can read a node's logs

The node checks every log request the orchestrator relays: the operator's signature over the exact request,
the node it names, and a nonce that only moves forward per request type and signer.

- Listing or downloading a node's logs is accepted from the node's own key and from **any key of the current cluster
  config** that names the node in the request. The orchestrator lets only its configured `monitoringKey` aim a request at
  another node, but a node cannot tell which cluster key that is.
- Log messages and errors are redacted before they are written (secret seeds, RSA keys, credentials, API keys in query
  strings, every URL cut to its scheme, host and port - no path, query or user info - and the middle of IPv4 and IPv6
  addresses), and fields named `secret`, `clusterSecret`, `apiKey` or
  `gatewayValidationKey` are censored, but the logs still describe the node's activity. Treat every cluster operator as
  able to read them.

### What the log files hold

The node keeps the live `combined.log` and 5 rotated files of 20 MB each. A node writes about 15 to 19 MB of log an
hour, so one file holds about an hour and the files reach back about 6 hours. `error.log` and `metrics.log` keep 20
rotated files of 2 MB each. A download in Server logs holds the newest lines of a file, up to 3 MiB: about 10 minutes of
`combined.log`. When a file is cut, the dashboard says so; the complete files are in `logs/` in the node's home
directory. Older lines exist only where the container's promtail has shipped them.

Promtail follows `combined.log` and keeps trying to send a batch for about 2 hours. When the orchestrator or the node's
connection is down, the lines wait in the file and are shipped once the connection is back, for an outage of up to about
1 hour, or up to about 2 hours when it starts just after the file rotated.

A log file that cannot be written, on a full disk for example, does not stop the node: the file's lines are dropped
until it can be opened again, which the node tries at most once a minute, and then the node writes a warning with the
number of dropped lines. The node checks the free space of the disk that holds its home directory at start and every
10 minutes, and while it is below 500 MB it reports it to the dashboard as an issue of the node: the logs can take up to
about 285 MB, and an update needs room for the new image.

`logs/metrics/metrics.log` holds one record a minute, with each gateway's request counts, timings and status codes per
exchange path and per webhook host, and the number of errors. It never holds a webhook path, query or fragment, or an
error text. The node merges an older gateway's per-URL webhook entries into one per host, as gateways from 1.2.0 on
record them.

### Data fetch times

With every statistics answer the node tells the orchestrator how its last five price fetches per source and base asset
went (ok, failed or skipped, and how long each took), how many gateways it has configured and how many answered its
last metrics request. No URL and no price is part of it, and none of it reaches a transaction.

The time of a fetch counts from when the node starts the fetch, 15 s after the minute, or from when a minute began to
wait for an earlier fetch. A fetch that takes more than 25 s delivers after the other nodes have stopped waiting, 40 s
after the minute, and counts as late. A fetch is skipped when the node never started it: a newer minute took its place
while it waited, or an earlier connector call had still not settled.

The orchestrator keeps one hour in memory and raises an issue for a node that is much slower than the others, for
failed, skipped or late fetches, and for a source that is slow or failing on most nodes.

The issue lines are as public as a node's connection issues. The hour table and the gateway numbers go only to a signed
request from a cluster operator.
