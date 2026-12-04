//! End-to-end tests of the `zcard` binary: every subcommand, JSON on stdout, exit codes.

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

fn zcard(args: &[&str], stdin: Option<&str>) -> (bool, Value) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_zcard"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut pipe = child.stdin.take().unwrap();
        if let Some(text) = stdin {
            pipe.write_all(text.as_bytes()).unwrap();
        }
    }
    let out = child.wait_with_output().unwrap();
    let stdout = String::from_utf8(out.stdout).unwrap();
    let value: Value = serde_json::from_str(stdout.trim())
        .unwrap_or_else(|e| panic!("not JSON ({e}): {stdout:?} stderr={:?}", out.stderr));
    (out.status.success(), value)
}

#[test]
fn new_then_parse_then_address() {
    let (ok, card) = zcard(&["new", "--network", "testnet", "--height", "3900000", "--amount", "0.25", "--desc", "hello"], None);
    assert!(ok, "{card}");
    let link = card["link"].as_str().unwrap();
    assert!(link.starts_with("https://gift.zodl.com/#v=1&key=zgifttest1"));
    assert!(link.ends_with("&height=3900000&amount=0.25&desc=hello"));
    assert_eq!(card["network"], "testnet");
    assert_eq!(card["n"], "t");
    assert_eq!(card["receivers"], serde_json::json!(["orchard"]));
    assert_eq!(card["amountZats"], 25_000_000);
    assert_eq!(card["feeReserveZats"], 10_000);
    let secret = card["secretHex"].as_str().unwrap();
    assert_eq!(secret.len(), 64);

    let (ok, parsed) = zcard(&["parse", link], None);
    assert!(ok);
    assert_eq!(parsed, card);

    // Link from stdin.
    let (ok, parsed) = zcard(&["parse"], Some(link));
    assert!(ok);
    assert_eq!(parsed["address"], card["address"]);

    // Address from the secret (via stdin, so it never appears in the process list).
    let (ok, address) = zcard(&["address", "--secret", "-", "--network", "t"], Some(secret));
    assert!(ok);
    assert_eq!(address["address"], card["address"]);
    assert_eq!(address["receivers"], serde_json::json!(["orchard"]));

    // Link from the secret reproduces the same card.
    let (ok, again) = zcard(
        &["link", "--secret", secret, "--network", "testnet", "--height", "3900000", "--amount", "0.25", "--desc", "hello"],
        None,
    );
    assert!(ok);
    assert_eq!(again, card);
}

#[test]
fn sdk_vector_through_cli() {
    let (ok, card) = zcard(
        &["link", "--secret", &"a5".repeat(32), "--network", "mainnet", "--height", "3500000", "--amount", "1.5"],
        None,
    );
    assert!(ok);
    assert_eq!(
        card["key"],
        "zgift15kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kj6tfd95kjsuax7hg"
    );
    assert!(card["address"].as_str().unwrap().starts_with("u1"));
}

#[test]
fn errors_are_json_with_failure_status() {
    for args in [
        vec!["new", "--network", "signet", "--height", "3900000"],
        vec!["new", "--network", "mainnet", "--height", "5"],
        vec!["new", "--network", "mainnet", "--height", "3900000", "--amount", "0"],
        vec!["address", "--secret", "abcd", "--network", "mainnet"],
        vec!["parse", "https://gift.zodl.com/#v=2&key=x&height=1"],
    ] {
        let (ok, value) = zcard(&args, None);
        assert!(!ok, "{args:?}");
        assert!(value["error"].is_string(), "{args:?} -> {value}");
    }
}
