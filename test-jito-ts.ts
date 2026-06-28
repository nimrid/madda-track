import { Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { Bundle } from 'jito-ts/dist/sdk/block-engine/types.js';
import { searcherClient } from 'jito-ts/dist/sdk/block-engine/searcher.js';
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
  
  console.log("Building bundle using jito-ts SDK...");
  const { blockhash } = await connection.getLatestBlockhash('finalized');
  
  const tipAccount = new PublicKey(JITO_TIP_ACCOUNTS[0]);
  const tipAmount = 50000;
  
  // Create Payload Transaction
  const payloadMsg = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: wallet.publicKey, lamports: 0 })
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

  console.log("Connecting to Jito NY Block Engine...");
  // Use jito-ts searcher client
  const client = searcherClient('ny.mainnet.block-engine.jito.wtf', wallet);
  
  console.log("Sending bundle...");
  const b = new Bundle([payloadTx, tipTx], 5);
  
  try {
    const uuid = await client.sendBundle(b);
    console.log("Bundle Sent! UUID:", uuid);
    
    console.log("Checking inflight status via searcher client...");
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    // In jito-ts we typically listen to events, but we can do a manual HTTP fetch to check status
    const statusRes = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'getInflightBundleStatuses', params: [[uuid]]
      })
    });
    const statusJson = await statusRes.json();
    console.log("Status:", JSON.stringify(statusJson, null, 2));

  } catch (error) {
    console.error("Error sending bundle:", error);
  }
}

main().catch(console.error);
