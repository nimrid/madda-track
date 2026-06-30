import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import dotenv from 'dotenv';
dotenv.config();

const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5'
];

async function run() {
  const connection = new Connection(process.env.SOLANA_MAINNET_RPC_URL!, 'confirmed');
  const mainWallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY!));
  
  console.log("Funding tip wallet...");
  const tipWallet = Keypair.generate();
  
  const fundTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: mainWallet.publicKey,
      toPubkey: tipWallet.publicKey,
      lamports: 2000000 // 0.002 SOL to cover tip and fee
    })
  );
  await sendAndConfirmTransaction(connection, fundTx, [mainWallet]);
  console.log("Tip wallet funded:", tipWallet.publicKey.toBase58());
  
  console.log("Building bundle...");
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  
  // 1. Payload Transaction (from Main Wallet)
  const payloadTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: mainWallet.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports: 1000 // 0.000001 SOL
    })
  );
  payloadTx.recentBlockhash = blockhash;
  payloadTx.sign(mainWallet);
  
  // 2. Tip Transaction (from Tip Wallet)
  const tipTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: tipWallet.publicKey,
      toPubkey: new PublicKey(JITO_TIP_ACCOUNTS[0]),
      lamports: 50000
    })
  );
  tipTx.recentBlockhash = blockhash;
  tipTx.sign(tipWallet); // <--- SIGNED BY TIP WALLET
  
  const encodedTxs = [ Buffer.from(payloadTx.serialize()).toString('base64'), Buffer.from(tipTx.serialize()).toString('base64') ];
  
  const payload = {
    jsonrpc: '2.0', id: 1, method: 'sendBundle',
    params: [encodedTxs, { encoding: 'base64' }],
  };
  
  console.log("Sending bundle...");
  const response = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  const result = await response.json();
  console.log("SendBundle Result:", result);
  
  if (result.result) {
    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const s = await fetch('https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'getInflightBundleStatuses', params: [[result.result]]})
      });
      console.log(`Status ${i}:`, JSON.stringify(await s.json()));
    }
  }
}
run().catch(console.error);
