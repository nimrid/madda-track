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
  
  console.log("Building single tx...");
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
  
  console.log("Sending to standard Solana RPC (NOT JITO)...");
  try {
    const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
    console.log("Sent! Signature:", signature);
    
    // Wait for confirmation
    const confirmation = await connection.confirmTransaction(signature, 'confirmed');
    console.log("Confirmation:", confirmation);
  } catch (error) {
    console.error("Failed to send transaction:", error);
  }
}

main().catch(console.error);
