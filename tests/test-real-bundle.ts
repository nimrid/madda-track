import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import dotenv from 'dotenv';
dotenv.config();

const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5'
];

async function main() {
  const secretKeyString = process.env.WALLET_PRIVATE_KEY!;
  const secretKey = bs58.decode(secretKeyString);
  const wallet = Keypair.fromSecretKey(secretKey);
  const connection = new Connection(process.env.SOLANA_MAINNET_RPC_URL!);
  
  console.log("Building real test bundle...");
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  
  const tipAccount = new PublicKey(JITO_TIP_ACCOUNTS[0]);
  const destAccount = Keypair.generate().publicKey;
  const tipAmount = 50000;
  
  // 1. Payload Transaction (Legacy) - Transfer 0.001 SOL
  const payloadTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: destAccount,
      lamports: 1000000 // 0.001 SOL
    })
  );
  payloadTx.recentBlockhash = blockhash;
  payloadTx.sign(wallet);

  // 2. Tip Transaction (Legacy) - Transfer 50,000 lamports
  const tipTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: tipAccount,
      lamports: tipAmount
    })
  );
  tipTx.recentBlockhash = blockhash;
  tipTx.sign(wallet);
  
  // Order: Payload FIRST, Tip LAST
  const encodedTxs = [
    Buffer.from(payloadTx.serialize()).toString('base64'),
    Buffer.from(tipTx.serialize()).toString('base64')
  ];
  
  const payload = {
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'sendBundle',
    params: [encodedTxs, { encoding: 'base64' }],
  };

  console.log(`Payload lamports: 1,000,000`);
  console.log(`Tip lamports: ${tipAmount}`);
  console.log(`Bundle order: [payloadTx, tipTx]`);
  
  const response = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  
  const result = await response.json();
  console.log("SendBundle Result:", result);
  
  if (result.result) {
    console.log(`Bundle ID: ${result.result}`);
    console.log("Checking inflight status...");
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const statusRes = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getInflightBundleStatuses', params: [[result.result]]
        })
      });
      const statusJson = await statusRes.json();
      console.log(`Status ${i}:`, JSON.stringify(statusJson));
    }
  }
}

main().catch(console.error);
