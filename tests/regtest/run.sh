#!/usr/bin/env bash
# Sealed-card chain test on a real NU7 node: Zebra 7.2.0 regtest in Docker.
#
#   tests/regtest/run.sh            # whole run, fresh chain, tears the node down after
#   KEEP=1 tests/regtest/run.sh     # leave the node and wallets up for poking
#   AMOUNT=0.25 tests/regtest/run.sh
#   BROWSER=0 tests/regtest/run.sh  # skip steps 7-8 (claiming and funding in headless Chromium)
#   PAY_ONLY=1 tests/regtest/run.sh # steps 1-6, then only step 9 (partial spend), skipping 7-8
#   NU8=1 tests/regtest/run.sh      # Zebra 8.0.0-rc.1 with NU8 at height 8 (zebrad-nu8.toml): every
#                                   # card is funded and claimed under NU8 (branch 0x42E13092, ZIP 280)
#
# Steps (see README.md): start Zebra regtest (NU5..NU6.3 Ironwood, NU7 at heights 2..7) ->
# build the harness and the zcard CLI in Docker -> funder mines shielded coinbase ->
# zcard mints a regtest card -> funder pays the card address with a librustzcash-built
# transaction -> checks it landed in Ironwood -> card wallet restored from the link alone
# sweeps to a second wallet (ZODL's send-max sweep, OVK discarded) -> checks the balance ->
# step 7: claiming in the browser (packages/engine WASM in headless Chromium, gRPC-web through Envoy):
# a second card is passed on into a new card, the new card is sent to the claimant's address, and the
# old link is refused; every transaction is checked from the node and the reference wallet ->
# step 8: the send page's funding request: a card is paid from its QR code (parsed by upstream zip321),
# the page goes waiting -> seen in a block -> funded, and the claim page opens it with face value + reserve ->
# step 9: partial spend (engine buildPayment): a card pays a new card and keeps the rest in a fresh change card,
# from Node, from two cards in one transaction, and in headless Chromium; checked by the reference wallet.
# Every check prints one JSON line; the run log goes to tests/regtest/out/.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
if [ "${NU8:-0}" = 1 ]; then
  ZEBRA_IMAGE="${ZEBRA_IMAGE:-zfnd/zebra:8.0.0-rc.1}"
  ZEBRAD_TOML=zebrad-nu8.toml
  # The harness wallets' NU8 height, read from the node's own config so the two cannot differ.
  ZCARD_REGTEST_NU8="$(sed -n 's/^NU8 *= *\([0-9]*\).*/\1/p' "$here/$ZEBRAD_TOML")"
else
  ZEBRA_IMAGE="${ZEBRA_IMAGE:-zfnd/zebra:7.2.0}"
  ZEBRAD_TOML=zebrad.toml
  ZCARD_REGTEST_NU8=""
fi
export ZCARD_REGTEST_NU8
AMOUNT="${AMOUNT:-1.5}"
NET=zcard-regtest
NODE=zcard-zebra
ENVOY=zcard-envoy
ENVOY_IMAGE="${ENVOY_IMAGE:-envoyproxy/envoy:v1.40.2}"
repo="$(cd "$here/../.." && pwd)"
web_pid=""
mkdir -p "$here/out"
log="$here/out/run-$(date -u +%Y%m%dT%H%M%SZ).jsonl"
: >"$log"
fails=0

say() { printf '%s\n' "$*" >&2; }
note() { printf '%s\n' "$1" >>"$log"; }

# Pass every JSON line of a harness step through, print PASS/FAIL per check.
show() {
  python3 -c '
import json, sys
bad = 0
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    print(line, file=open(sys.argv[1], "a"))
    try:
        d = json.loads(line)
    except ValueError:
        print("   ", line); continue
    if "step" in d:
        ok = d.get("ok")
        bad += not ok
        print(("PASS " if ok else "FAIL ") + d["step"])
        if not ok:
            print("     " + json.dumps(d.get("detail"))[:2000])
sys.exit(1 if bad else 0)
' "$log"
}

h() { "$here/dock.sh" /target/release/zcard-regtest "$@"; }

# True once a gRPC-web GetLatestBlock (an empty ChainSpec: one 5-byte frame) through the pages' own route
# ($1/api/lightwalletd -> Envoy -> Zebra's gRPC) answers 200 with a block and no error status.
lwd_answers() {
  local out
  out="$(printf '\x00\x00\x00\x00\x00' | curl -sS -m 5 -o /dev/null -D - -w '\nsize=%{size_download}' \
    -H 'content-type: application/grpc-web+proto' -H 'x-grpc-web: 1' --data-binary @- \
    "$1/api/lightwalletd/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetLatestBlock" 2>/dev/null)" || return 1
  printf '%s\n' "$out" | head -1 | grep -q ' 200' && ! printf '%s\n' "$out" | grep -qiE '^grpc-status: *[1-9]' \
    && ! printf '%s\n' "$out" | grep -q '^size=0$'
}

cleanup() {
  local rc=$?
  [ -n "$web_pid" ] && kill "$web_pid" >/dev/null 2>&1
  # Envoy's access log (one line per light-wallet call) beside the run log; Zebra's last lines too when the run failed.
  docker logs "$ENVOY" >"${log%.jsonl}-envoy.log" 2>&1 || rm -f "${log%.jsonl}-envoy.log"
  [ "$rc" = 0 ] || docker logs --tail 300 "$NODE" >"${log%.jsonl}-zebra.log" 2>&1 || true
  if [ "${KEEP:-0}" != 1 ]; then
    docker rm -f "$NODE" "$ENVOY" >/dev/null 2>&1
  else
    say "KEEP=1: node $NODE, proxy $ENVOY and volume zcard-regtest-data left running"
  fi
}
trap cleanup EXIT

# 1. Node ------------------------------------------------------------------------------------
say "== 1. Zebra regtest ($ZEBRA_IMAGE)"
docker image inspect "$ZEBRA_IMAGE" >/dev/null 2>&1 || docker pull -q "$ZEBRA_IMAGE" >/dev/null
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
docker rm -f "$NODE" >/dev/null 2>&1
docker run -d --name "$NODE" --network "$NET" --network-alias zebra \
  -v "$here/$ZEBRAD_TOML":/etc/zebrad/zebrad.toml:ro \
  --entrypoint zebrad "$ZEBRA_IMAGE" -c /etc/zebrad/zebrad.toml start >/dev/null
version="$(docker run --rm --entrypoint zebrad "$ZEBRA_IMAGE" --version)"

# 2. Build -----------------------------------------------------------------------------------
say "== 2. build harness + zcard CLI (Docker, first run takes several minutes)"
"$here/dock.sh" cargo build --release --locked -q || { say "FAIL harness build"; exit 1; }
"$here/dock.sh" cargo build --release --locked -q --manifest-path /repo/packages/card/Cargo.toml --bin zcard \
  || { say "FAIL zcard CLI build"; exit 1; }
# Offline guard: the wallet's activation heights equal zebrad.toml's.
"$here/dock.sh" cargo test --release --locked -q 2>&1 | grep -q "test result: ok" \
  && say "PASS harness unit test (wallet params == zebrad.toml)" \
  || { say "FAIL harness unit test (wallet params != zebrad.toml)"; exit 1; }

for _ in $(seq 60); do h tip >/dev/null 2>&1 && break; sleep 1; done
h tip | show || { say "FAIL Zebra RPC not reachable"; docker logs --tail 30 "$NODE"; exit 1; }
note "{\"zebrad\": \"$version\"}"
say "   $version"

# 3. Wallets + coinbase ----------------------------------------------------------------------
say "== 3. funder + claimant wallets, shielded coinbase"
docker volume rm -f zcard-regtest-data >/dev/null 2>&1
prep="$(h prepare)"; rc=$?
printf '%s\n' "$prep" | show || fails=$((fails + 1))
[ $rc = 0 ] || { say "stopping: prepare failed"; exit 1; }
tip="$(printf '%s\n' "$prep" | python3 -c 'import json,sys; print([json.loads(l) for l in sys.stdin if l.startswith("{\"tip\"")][-1]["tip"])')"

# 4. Card --------------------------------------------------------------------------------------
say "== 4. mint a regtest card with the zcard CLI (birthday = tip $tip)"
card="$("$here/dock.sh" /target/release/zcard new --network regtest --height "$tip" --amount "$AMOUNT" --desc "regtest card")"
printf '%s\n' "$card" | python3 -c '
import json, sys
c = json.loads(sys.stdin.read())
ok = (c["receivers"] == ["orchard"] and c["link"].startswith("https://gift.zodl.com/#v=1&key=zgiftregtest1")
      and c["address"].startswith("uregtest1") and c["feeReserveZats"] == 10000)
print(json.dumps({"step": "zcard CLI mints a regtest card: Orchard-only UA, gift.zodl.com link, 10,000 reserve",
                  "ok": ok, "detail": {k: c[k] for k in ("address", "receivers", "height", "amountZats", "feeReserveZats")}}))
' | show || fails=$((fails + 1))
addr="$(printf '%s' "$card" | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])')"
zats="$(printf '%s' "$card" | python3 -c 'import json,sys; c=json.load(sys.stdin); print(c["amountZats"] + c["feeReserveZats"])')"
link="$(printf '%s' "$card" | python3 -c 'import json,sys; print(json.load(sys.stdin)["link"])')"

# 5. Fund --------------------------------------------------------------------------------------
say "== 5. fund the card address ($zats zats) and check the Ironwood pool"
h fund --address "$addr" --zats "$zats" | show || { fails=$((fails + 1)); say "stopping: funding failed"; exit 1; }

# 6. Claim -------------------------------------------------------------------------------------
say "== 6. restore the card wallet from the link and sweep it to the claimant"
printf '%s' "$link" | h claim | show || fails=$((fails + 1))

# 7. Claim in the browser ---------------------------------------------------------------------
if [ "${BROWSER:-1}" = 1 ]; then
  say "== 7. claim in headless Chromium: pass a card on, send the new card to an address (gRPC-web via Envoy)"
  browser_stage() {
    # Engine WASM (committed in packages/engine/pkg; rebuilt only if missing) and the page's npm deps.
    [ -f "$repo/packages/engine/pkg/zcard_engine_bg.wasm" ] || "$repo/packages/engine/scripts/build-wasm.sh" >/dev/null \
      || { say "FAIL engine WASM build"; return 1; }
    [ -d "$repo/web/node_modules/@playwright/test" ] || (cd "$repo/web" && npm ci --no-audit --no-fund >/dev/null) \
      || { say "FAIL npm ci in web/"; return 1; }
    # gRPC-web proxy in front of Zebra's CompactTxStreamer, published on a free loopback port.
    docker image inspect "$ENVOY_IMAGE" >/dev/null 2>&1 || docker pull -q "$ENVOY_IMAGE" >/dev/null
    docker rm -f "$ENVOY" >/dev/null 2>&1
    docker run -d --name "$ENVOY" --network "$NET" -p 127.0.0.1::8080 \
      -v "$here/envoy.yaml":/etc/envoy/envoy.yaml:ro "$ENVOY_IMAGE" -c /etc/envoy/envoy.yaml --log-level warn >/dev/null
    local lwd="" port
    for _ in $(seq 30); do lwd="$(docker port "$ENVOY" 8080 2>/dev/null | head -1)"; [ -n "$lwd" ] && break; sleep 0.5; done
    [ -n "$lwd" ] || { say "FAIL Envoy did not start"; docker logs --tail 20 "$ENVOY"; return 1; }
    # The pages, with the light-wallet route pointed at Envoy. No attestor or key service: bearer links need none.
    port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
    WEB_PORT="$port" LIGHTWALLETD_URL="http://$lwd" CONFIRM_POLL_MS=1000 WEB_NETWORK=r \
      ATTESTOR_URL=http://127.0.0.1:9 KEYSERVICE_URL=http://127.0.0.1:9 \
      node "$repo/web/dev-server.mjs" --no-services >"$here/out/web-dev-server.log" 2>&1 &
    web_pid=$!
    local base="http://127.0.0.1:$port" ok=0
    for _ in $(seq 60); do curl -fsS "$base/api/config" >/dev/null 2>&1 && { ok=1; break; }; sleep 0.5; done
    [ "$ok" = 1 ] || { say "FAIL web dev server did not start"; tail -20 "$here/out/web-dev-server.log"; return 1; }
    # The whole light-wallet route answers before any browser opens. `docker port` answers before Envoy listens, and
    # Envoy listens only once its first DNS answer for `zebra` is in; the claim page's first call comes ~4 s after
    # Envoy starts. On 2026-12-13 10:23Z that first call (GetLatestBlock) failed once while every later one worked
    # (README, "Flake 2026-12-13"); from here on such a route fails the run by name, not the page's amount check.
    ok=0
    for _ in $(seq 60); do lwd_answers "$base" && { ok=1; break; }; sleep 0.5; done
    [ "$ok" = 1 ] || { say "FAIL light-wallet route (dev server -> Envoy -> Zebra gRPC) not answering after 30 s"; docker logs --tail 20 "$ENVOY"; return 1; }
    note "{\"envoy\": \"$ENVOY_IMAGE\", \"grpc_web\": \"$lwd\"}"
    if [ "${PAY_ONLY:-0}" = 1 ]; then
      say "== 9. partial spend only (PAY_ONLY=1: steps 7-8 skipped)"
      pay_stage
      return
    fi

    local t c2 addr2 zats2 link2 res link3 txid ua
    t="$(h tip | python3 -c 'import json,sys; print(json.load(sys.stdin)["tip"])')"
    c2="$("$here/dock.sh" /target/release/zcard new --network regtest --height "$t" --amount "${AMOUNT2:-0.5}")"
    addr2="$(printf '%s' "$c2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])')"
    zats2="$(printf '%s' "$c2" | python3 -c 'import json,sys; c=json.load(sys.stdin); print(c["amountZats"] + c["feeReserveZats"])')"
    link2="$(printf '%s' "$c2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["link"])')"
    say "   card B: $zats2 zats, birthday $t"
    h fund --address "$addr2" --zats "$zats2" | show || return 1

    say "   B -> 'Pass it on' in the browser -> new card C"
    res="$(printf '%s' "$link2" | node "$here/browser/claim.mjs" --base "$base" --action pass)"
    printf '%s\n' "$res" | grep -v '^{"result"' | show || return 1
    link3="$(printf '%s\n' "$res" | python3 -c 'import json,sys; print([json.loads(l) for l in sys.stdin if l.startswith("{\"result\"")][-1]["result"]["newLink"])')"
    txid="$(printf '%s\n' "$res" | python3 -c 'import json,sys; print([json.loads(l) for l in sys.stdin if l.startswith("{\"result\"")][-1]["result"]["txid"])')"
    printf '%s\n%s\n' "$link2" "$link3" | h passed-on --txid "$txid" | show || return 1

    ua="$(h address --wallet claimant | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])')"
    say "   C -> 'Send to my Zcash address' in the browser: a transparent address is refused, then the claimant's UA"
    printf '%s' "$link3" | node "$here/browser/claim.mjs" --base "$base" --action send --to "$SINK_T" \
      --expect-error "This is a transparent address" | grep -v '^{"result"' | show || return 1
    res="$(printf '%s' "$link3" | node "$here/browser/claim.mjs" --base "$base" --action send --to "$ua")"
    printf '%s\n' "$res" | grep -v '^{"result"' | show || return 1
    txid="$(printf '%s\n' "$res" | python3 -c 'import json,sys; print([json.loads(l) for l in sys.stdin if l.startswith("{\"result\"")][-1]["result"]["txid"])')"
    printf '%s' "$link3" | h swept --txid "$txid" | show || return 1

    say "   B again in the browser: refused, nothing left"
    printf '%s' "$link2" | node "$here/browser/claim.mjs" --base "$base" --action pass --expect-error "card was already claimed" \
      | grep -v '^{"result"' | show || return 1

    # The same engine build from Node (packages/engine/bin/zcard-engine.mjs): card D passed on to E.
    local c4 addr4 zats4 link4 out4 ok4
    t="$(h tip | python3 -c 'import json,sys; print(json.load(sys.stdin)["tip"])')"
    c4="$("$here/dock.sh" /target/release/zcard new --network regtest --height "$t" --amount 0.3)"
    addr4="$(printf '%s' "$c4" | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])')"
    zats4="$(printf '%s' "$c4" | python3 -c 'import json,sys; c=json.load(sys.stdin); print(c["amountZats"] + c["feeReserveZats"])')"
    link4="$(printf '%s' "$c4" | python3 -c 'import json,sys; print(json.load(sys.stdin)["link"])')"
    say "   card D -> pass it on from Node (same WASM build, no browser)"
    h fund --address "$addr4" --zats "$zats4" | show || return 1
    out4="$(printf '%s' "$link4" | node "$repo/packages/engine/bin/zcard-engine.mjs" pass-on --endpoint "http://$lwd")"; ok4=$?
    printf '%s\n' "$out4" | python3 -c '
import json, sys
rows = [json.loads(l) for l in sys.stdin if l.strip()]
get = lambda k: next((r[k] for r in rows if k in r), None)
s, m, e = get("sweep"), next((r for r in rows if "provedMs" in r), {}), get("error")
print(json.dumps({"step": "Node: engine scans, proves and broadcasts a pass-it-on sweep", "ok": bool(s) and not e,
                  "detail": {"error": e, "sweep": s, "newCard_amount": (get("newCard") or {}).get("amount"), **m}}))
' | show || return 1
    [ "$ok4" = 0 ] || return 1
    h mine --blocks 10 >/dev/null
    printf '%s\n%s\n' "$link4" "$(printf '%s\n' "$out4" | python3 -c 'import json,sys; print([json.loads(l) for l in sys.stdin if "newCard" in l][0]["newCard"]["link"])')" \
      | h passed-on --txid "$(printf '%s\n' "$out4" | python3 -c 'import json,sys; print([json.loads(l) for l in sys.stdin if "\"sweep\"" in l][0]["sweep"]["txid"])')" \
      | show || return 1

    # 8. Funding from the send page (BACKLOG E2): pay the card from its QR code, watch it get funded, open it.
    say "== 8. send page: pay a new card from its QR code (upstream zip321 parses it), watch waiting -> seen -> funded, open it"
    t="$(h tip | python3 -c 'import json,sys; print(json.load(sys.stdin)["tip"])')"
    node "$here/browser/fund.mjs" --base "$base" --height "$t" --amount "${AMOUNT5:-0.2}" | grep -v '^{"result"' | show || return 1

    # 9. Partial spend (bot design 3.1, packages/engine buildPayment): part of a card to a new card sealed for the
    # recipient (face + 10,000 reserve), the rest minus the fee to a fresh change card; from Node, from two cards in one
    # transaction, and in the browser. Each payment is checked by the reference wallet (harness `paid`), then both new
    # cards are opened again with the engine.
    say "== 9. partial spend: card -> recipient card + change card (Node; two cards in one tx; headless Chromium)"
    pay_stage || return 1
  }

  # Mints a regtest card of face value $1 at the tip and funds it (face + reserve); prints its link.
  mint_funded() {
    local t c
    t="$(h tip | python3 -c 'import json,sys; print(json.load(sys.stdin)["tip"])')"
    c="$("$here/dock.sh" /target/release/zcard new --network regtest --height "$t" --amount "$1")"
    h fund --address "$(printf '%s' "$c" | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])')" \
      --zats "$(printf '%s' "$c" | python3 -c 'import json,sys; c=json.load(sys.stdin); print(c["amountZats"] + c["feeReserveZats"])')" \
      | show >&2 || return 1
    printf '%s' "$c" | python3 -c 'import json,sys; print(json.load(sys.stdin)["link"])'
  }

  # Opens the recipient and change cards ($1, $2) with the engine from Node and checks their spendable value ($3, $4).
  open_paid_cards() {
    local r c
    r="$(printf '%s' "$1" | node "$repo/packages/engine/bin/zcard-engine.mjs" scan --endpoint "http://$lwd")" || return 1
    c="$(printf '%s' "$2" | node "$repo/packages/engine/bin/zcard-engine.mjs" scan --endpoint "http://$lwd")" || return 1
    python3 -c '
import json, sys
s = lambda t: [json.loads(l)["summary"] for l in t.splitlines() if l.startswith("{\"summary\"")][0]
r, c, want_r, want_c = s(sys.argv[1]), s(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
print(json.dumps({"step": "engine opens both new cards: recipient card and change card hold what the payment sent, all spendable",
                  "ok": (r["spendableZats"], c["spendableZats"], r["pendingZats"], c["pendingZats"]) == (want_r, want_c, 0, 0),
                  "detail": {"recipient": {k: r[k] for k in ("balanceZats", "spendableZats", "notes")},
                             "change": {k: c[k] for k in ("balanceZats", "spendableZats", "notes")}, "expected": [want_r, want_c]}}))
' "$r" "$c" "$3" "$4" | show
  }

  # Node `pay` from the card links on stdin, face value $1: prints the CLI output, checks it, mines 10 blocks.
  node_pay() {
    local out
    out="$(node "$repo/packages/engine/bin/zcard-engine.mjs" pay --endpoint "http://$lwd" --face "$1")"
    printf '%s\n' "$out" | python3 -c '
import json, sys
rows = [json.loads(l) for l in sys.stdin if l.strip()]
get = lambda k: next((r[k] for r in rows if k in r), None)
p, q, e, m = get("payment"), get("quote"), get("error"), next((r for r in rows if "provedMs" in r), {})
order = [next(iter(r)) for r in rows]
cards_first = "recipientCard" in order and "payment" in order and order.index("recipientCard") < order.index("provedMs")
print(json.dumps({"step": "Node: engine scans, quotes, proves and broadcasts a payment (both new card links printed before proving)",
                  "ok": bool(p) and not e and cards_first and q["ok"] and p["feeZats"] == q["feeZats"] and p["change"]["zats"] == q["changeZats"],
                  "detail": {"error": e, "quote": q, "payment": p, **m}}))
' | show >&2 || return 1
    h mine --blocks 10 >/dev/null
    printf '%s\n' "$out"
  }

  # Prints field $1 (dotted path, list indexes as numbers) of the last JSON line on stdin that has its first key.
  field() {
    python3 -c '
import json, sys
path = sys.argv[1].split(".")
rows = [json.loads(l) for l in sys.stdin if l.startswith("{")]
v = [r for r in rows if path[0] in r][-1]
for k in path:
    v = v[int(k)] if k.isdigit() else v[k]
print(v)
' "$1"
  }

  pay_stage() {
    local e f g hh out rl cl txid res
    say "   card E (0.4 ZEC) -> 0.15 ZEC card + change, from Node"
    e="$(mint_funded 0.4)" || return 1
    out="$(printf '%s' "$e" | node_pay 0.15)" || return 1
    rl="$(printf '%s\n' "$out" | field recipientCard.link)"; cl="$(printf '%s\n' "$out" | field changeCard.link)"
    txid="$(printf '%s\n' "$out" | field payment.txid)"
    printf '%s\n%s\n%s\n' "$e" "$rl" "$cl" | h paid --txid "$txid" | show || return 1
    open_paid_cards "$rl" "$cl" "$(printf '%s\n' "$out" | field payment.outputs.0.zats)" "$(printf '%s\n' "$out" | field payment.change.zats)" || return 1

    say "   cards F (0.2 ZEC) + G (0.1 ZEC) -> 0.25 ZEC card + change, one transaction, from Node"
    f="$(mint_funded 0.2)" || return 1
    g="$(mint_funded 0.1)" || return 1
    out="$(printf '%s\n%s\n' "$f" "$g" | node_pay 0.25)" || return 1
    rl="$(printf '%s\n' "$out" | field recipientCard.link)"; cl="$(printf '%s\n' "$out" | field changeCard.link)"
    txid="$(printf '%s\n' "$out" | field payment.txid)"
    printf '%s\n%s\n%s\n%s\n' "$f" "$g" "$rl" "$cl" | h paid --txid "$txid" | show || return 1
    open_paid_cards "$rl" "$cl" "$(printf '%s\n' "$out" | field payment.outputs.0.zats)" "$(printf '%s\n' "$out" | field payment.change.zats)" || return 1

    say "   card H (0.3 ZEC) -> 0.1 ZEC card + change, in headless Chromium"
    hh="$(mint_funded 0.3)" || return 1
    res="$(printf '%s' "$hh" | node "$here/browser/pay.mjs" --base "$base" --face 0.1)"
    printf '%s\n' "$res" | grep -v '^{"result"' | show || return 1
    h mine --blocks 10 >/dev/null
    rl="$(printf '%s\n' "$res" | field result.recipientLink)"; cl="$(printf '%s\n' "$res" | field result.changeLink)"
    printf '%s\n%s\n%s\n' "$hh" "$rl" "$cl" | h paid --txid "$(printf '%s\n' "$res" | field result.txid)" | show || return 1
    open_paid_cards "$rl" "$cl" "$(printf '%s\n' "$res" | field result.outputZats)" "$(printf '%s\n' "$res" | field result.changeZats)"
  }
  SINK_T=tmBsTi2xWTjUdEXnuTceL7fecEQKeWaPDJd  # regtest P2PKH address no wallet here holds (harness SINK)
  browser_stage || fails=$((fails + 1))
fi

say ""
if [ "$fails" = 0 ]; then
  say "ALL STEPS PASSED  (log: ${log#"$here"/})"
else
  say "$fails STAGE(S) FAILED  (log: ${log#"$here"/})"
fi
exit "$fails"
