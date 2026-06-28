import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';
import { BundleFactory } from './src/core/bundle-factory.js';
import { BundleSubmitter } from './src/core/bundle-submitter.js';
import bs58 from 'bs58';
import winston from 'winston';
import dotenv from 'dotenv';
dotenv.config();

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.simple(),
  transports: [new winston.transports.Console()]
});

async function main() {
  const secretKeyString = process.env.WALLET_PRIVATE_KEY!;
  const secretKey = bs58.decode(secretKeyString);
  const wallet = Keypair.fromSecretKey(secretKey);
  const connection = new Connection(process.env.SOLANA_MAINNET_RPC_URL!);
  
  const config = {
    solanaNetwork: 'mainnet-beta',
    jitoBlockEngineUrl: 'https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles',
    maxTipLamports: 100000
  } as any;
  const destWallet = Keypair.generate();
  const blockhash = (await connection.getLatestBlockhash()).blockhash;
  const payloadMsg = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: destWallet.publicKey, lamports: 1 })
    ]
  }).compileToV0Message();
  
  const factory = new BundleFactory(connection, wallet, config);
  const submitter = new BundleSubmitter(connection, config);
  
  console.log("Building bundle...");
  const { bundle, submission } = await factory.createJitoBundle(50000, 999);
  
  console.log(`Bundle constructed. Payload index: 0, Tip index: ${bundle.length - 1}`);
  console.log(`Sending to Jito...`);
  
  const result = await submitter.submitJitoBundle(bundle, submission);
  console.log(`Submitted! Explorer link: https://explorer.jito.wtf/bundle/${result.bundleId}`);
  
  console.log("Wait 30s and check the link to see if it landed or is tracked.");
}

main().catch(console.error);
