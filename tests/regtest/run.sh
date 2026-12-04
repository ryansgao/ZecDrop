#!/usr/bin/env bash
# Sealed-card chain test on a real NU7 node: Zebra 7.2.0 regtest in Docker.
#
#   tests/regtest/run.sh            # whole run, fresh chain, tears the node down after
#   KEEP=1 tests/regtest/run.sh     # leave the node and wallets up for poking
#   AMOUNT=0.25 tests/regtest/run.sh
#
# Steps (see README.md): start Zebra regtest (NU5..NU6.3 Ironwood, NU7 at heights 2..7) ->
# build the harness and the zcard CLI in Docker -> funder mines shielded coinbase ->
# zcard mints a regtest card -> funder pays the card address with a librustzcash-built
# transaction -> checks it landed in Ironwood -> card wallet restored from the link alone
# sweeps to a second wallet (ZODL's send-max sweep, OVK discarded) -> checks the balance.
# Every check prints one JSON line; the run log goes to tests/regtest/out/.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
ZEBRA_IMAGE="${ZEBRA_IMAGE:-zfnd/zebra:7.2.0}"
AMOUNT="${AMOUNT:-1.5}"
NET=zcard-regtest
NODE=zcard-zebra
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

cleanup() {
  if [ "${KEEP:-0}" != 1 ]; then
    docker rm -f "$NODE" >/dev/null 2>&1
  else
    say "KEEP=1: node $NODE and volume zcard-regtest-data left running"
  fi
}
trap cleanup EXIT

# 1. Node ------------------------------------------------------------------------------------
say "== 1. Zebra regtest ($ZEBRA_IMAGE)"
docker image inspect "$ZEBRA_IMAGE" >/dev/null 2>&1 || docker pull -q "$ZEBRA_IMAGE" >/dev/null
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
docker rm -f "$NODE" >/dev/null 2>&1
docker run -d --name "$NODE" --network "$NET" --network-alias zebra \
  -v "$here/zebrad.toml":/etc/zebrad/zebrad.toml:ro \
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

say ""
if [ "$fails" = 0 ]; then
  say "ALL STEPS PASSED  (log: ${log#"$here"/})"
else
  say "$fails STAGE(S) FAILED  (log: ${log#"$here"/})"
fi
exit "$fails"
