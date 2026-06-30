import { Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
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
  
  console.log("Building single-tx bundle with 1 lamport transfer...");
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  
  const tipAccount = new PublicKey(JITO_TIP_ACCOUNTS[0]);
  const destAccount = Keypair.generate().publicKey;
  const tipAmount = 50000;
  
  // Create Payload Transaction
  const payloadMsg = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: destAccount, lamports: 1 })
    ]
  }).compileToV0Message();
  const payloadTx = new VersionedTransaction(payloadMsg);
  payloadTx.sign([wallet]);

  // Create Tip Transaction
  const tipMsg = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: tipAccount, lamports: tipAmount })
    ]
  }).compileToV0Message();
  const tipTx = new VersionedTransaction(tipMsg);
  tipTx.sign([wallet]);
  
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

  const response = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  
  const result = await response.json();
  console.log("SendBundle Result:", result);
  
  if (result.result) {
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
