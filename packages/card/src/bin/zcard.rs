//! `zcard`: mint, render and read ZIP 324 card links. Every command prints one JSON object on
//! stdout. On failure it prints `{"error": "..."}` on stdout and exits with status 1.
//!
//! Secrets passed as arguments are visible to other local users through the process list;
//! pass `-` instead to read the secret (or the link) from stdin.

use std::io::Read;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use secrecy::zeroize::Zeroizing;

#[derive(Parser)]
#[command(name = "zcard", version, about = "ZIP 324 (PR #1460) card links on gift.zodl.com")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Mint a card with a fresh random secret.
    New {
        /// mainnet | testnet | regtest (or m | t | r)
        #[arg(long, short)]
        network: String,
        /// Birthday height: at or before the funding transaction's block.
        #[arg(long)]
        height: u32,
        /// Advisory amount in decimal ZEC, e.g. 0.5
        #[arg(long)]
        amount: Option<String>,
        /// Advisory description (plain text, <= 512 bytes)
        #[arg(long)]
        desc: Option<String>,
    },
    /// Render the card link for an existing secret.
    Link {
        /// 64 hex characters, or `-` to read from stdin
        #[arg(long)]
        secret: String,
        #[arg(long, short)]
        network: String,
        #[arg(long)]
        height: u32,
        #[arg(long)]
        amount: Option<String>,
        #[arg(long)]
        desc: Option<String>,
    },
    /// Parse a card link (any https host; v=1 or legacy Vizor forms).
    Parse {
        /// The link, or `-` / nothing to read it from stdin
        link: Option<String>,
    },
    /// Print the card's Orchard-only Unified Address for a secret.
    Address {
        /// 64 hex characters, or `-` to read from stdin
        #[arg(long)]
        secret: String,
        #[arg(long, short)]
        network: String,
    },
}

fn stdin_or(value: Option<String>) -> Result<Zeroizing<String>, String> {
    match value.as_deref() {
        None | Some("-") => {
            let mut text = Zeroizing::new(String::new());
            std::io::stdin()
                .read_to_string(&mut text)
                .map_err(|e| format!("cannot read stdin: {e}"))?;
            Ok(Zeroizing::new(text.trim().to_owned()))
        }
        Some(_) => Ok(Zeroizing::new(value.unwrap())),
    }
}

fn run(cli: Cli) -> Result<serde_json::Value, String> {
    match cli.command {
        Command::New { network, height, amount, desc } => {
            let network = zcard::parse_network(&network).map_err(|e| e.to_string())?;
            let card = zcard::new_card(network, height, amount.as_deref(), desc.as_deref())
                .map_err(|e| e.to_string())?;
            Ok(json(&card))
        }
        Command::Link { secret, network, height, amount, desc } => {
            let network = zcard::parse_network(&network).map_err(|e| e.to_string())?;
            let secret = stdin_or(Some(secret))?;
            let secret = zcard::secret_from_hex(&secret).map_err(|e| e.to_string())?;
            let card = zcard::make_card(&secret, network, height, amount.as_deref(), desc.as_deref())
                .map_err(|e| e.to_string())?;
            Ok(json(&card))
        }
        Command::Parse { link } => {
            let link = stdin_or(link)?;
            let card = zcard::parse_link(&link).map_err(|e| e.to_string())?;
            Ok(json(&card))
        }
        Command::Address { secret, network } => {
            let network = zcard::parse_network(&network).map_err(|e| e.to_string())?;
            let secret = stdin_or(Some(secret))?;
            let secret = zcard::secret_from_hex(&secret).map_err(|e| e.to_string())?;
            let info = zcard::address_info(&secret, network).map_err(|e| e.to_string())?;
            Ok(json(&info))
        }
    }
}

fn json<T: serde::Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).expect("plain structs serialise")
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(value) => {
            println!("{value}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            println!("{}", serde_json::json!({ "error": message }));
            ExitCode::FAILURE
        }
    }
}
