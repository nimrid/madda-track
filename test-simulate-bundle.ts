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
  
  console.log("Building single-tx bundle for simulateBundle...");
  const { blockhash } = await connection.getLatestBlockhash('finalized');
  
  const tipAccount = new PublicKey(JITO_TIP_ACCOUNTS[0]);
  const tipAmount = 50000;
  
  const instructions = [
    SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: tipAccount, lamports: tipAmount })
  ];
  
  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions
  }).compileToV0Message();
  
  const tx = new VersionedTransaction(message);
  tx.sign([wallet]);
  
  // Use base58 as Jito simulates bundles with base58 string array
  const encodedTxs = [bs58.encode(tx.serialize())];
  
  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'simulateBundle',
    params: [
      {
        encodedTransactions: encodedTxs
      }
    ],
  };

  console.log("Simulating bundle...");
  const response = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  
  const result = await response.json();
  console.log("SimulateBundle Result:", JSON.stringify(result, null, 2));
}

main().catch(console.error);
