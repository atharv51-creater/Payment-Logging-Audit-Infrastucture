// scripts/mnemonic-to-key.js
// Pera Wallet gives you a 25-word "recovery passphrase". The x402 library
// wants a base64-encoded private key instead. This script converts one to
// the other, so you never have to think about the mismatch again.
//
// Usage:
//   node scripts/mnemonic-to-key.js "word1 word2 word3 ... word25"
//
// Wrap the phrase in quotes since it has spaces. Paste the output's
// "base64 private key" line into your .env file.

import algosdk from "algosdk";

const mnemonic = process.argv.slice(2).join(" ").trim();

if (!mnemonic || mnemonic.split(" ").length !== 25) {
  console.error(
    'Pass your 25-word Pera Wallet recovery phrase in quotes:\n' +
    '  node scripts/mnemonic-to-key.js "word1 word2 ... word25"'
  );
  process.exit(1);
}

try {
  const { sk, addr } = algosdk.mnemonicToSecretKey(mnemonic);
  console.log("Address:            ", addr.toString());
  console.log("Base64 private key: ", Buffer.from(sk).toString("base64"));
  console.log("\nPaste the base64 key above into .env — never the mnemonic itself, and never share this output with anyone.");
} catch (err) {
  console.error("That doesn't look like a valid 25-word phrase:", err.message);
  process.exit(1);
}
