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
  
  const { blockhash } = await connection.getLatestBlockhash('finalized');
  const tipAccount = new PublicKey(JITO_TIP_ACCOUNTS[0]);
  
  const tipMsg = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: tipAccount, lamports: 50000 })
    ]
  }).compileToV0Message();
  const tipTx = new VersionedTransaction(tipMsg);
  tipTx.sign([wallet]);
  
  const b58 = bs58.encode(tipTx.serialize());
  console.log("BASE58:", b58);
}

main().catch(console.error);
