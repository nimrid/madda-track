import { VersionedTransaction, SystemProgram, Keypair, TransactionMessage, Connection } from '@solana/web3.js';
import bs58 from 'bs58';

async function main() {
  const connection = new Connection("https://solana-mainnet.g.alchemy.com/v2/C5-LCLXSwlCEtsquSDPIj");
  const wallet = Keypair.fromSecretKey(bs58.decode("4jhFK4JQj3dKucRaGvRWkVwqoUKGb1RU8E2XQRmv3gECbWXRJHmMf9QhVfZ4ASQNT5Yp8LJZW4gwRfdQnBRmwDT2"));
  const { blockhash } = await connection.getLatestBlockhash();
  
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: wallet.publicKey, lamports: 1 })]
  }).compileToV0Message());
  tx.sign([wallet]);
  
  const encoded = Buffer.from(tx.serialize()).toString('base64');
  
  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'simulateBundle',
    params: [[encoded], { encoding: 'base64' }],
  };
  
  const res = await fetch("https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles", {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  
  console.log(await res.text());
}
main();
