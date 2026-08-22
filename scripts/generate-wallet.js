// scripts/generate-wallet.js
// Skips the wallet app entirely. Generates a real, valid Algorand testnet
// keypair directly with algosdk — the same kind of account Pera Wallet's
// "Algo25" option would give you, just without hunting through app menus.
//
// You still need a way to receive testnet ALGO/USDC, but the dispenser
// websites only need the ADDRESS pasted in — no app required for that part.
//
// Usage:
//   node scripts/generate-wallet.js
//
// Run it twice — once for your service's receiving wallet, once for the
// paying "customer" wallet in your test script.

import algosdk from "algosdk";

const account = algosdk.generateAccount();
const mnemonic = algosdk.secretKeyToMnemonic(account.sk);
const base64Key = Buffer.from(account.sk).toString("base64");

console.log("A new testnet Algorand account has been generated.\n");
console.log("Address (public, safe to share):");
console.log(" ", account.addr.toString());
console.log("\n25-word recovery phrase (SECRET — back this up somewhere safe):");
console.log(" ", mnemonic);
console.log("\nBase64 private key (paste this directly into .env if this is your PAYING wallet):");
console.log(" ", base64Key);
console.log(
  "\nNext: paste the address above into https://bank.testnet.algorand.network/ " +
  "to receive free testnet ALGO. No wallet app needed for that step."
);
