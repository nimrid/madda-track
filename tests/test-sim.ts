import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';
import { BundleFactory } from './src/core/bundle-factory.js';
import bs58 from 'bs58';
import dotenv from 'dotenv';
dotenv.config();

async function main() {
  const secretKeyString = process.env.WALLET_PRIVATE_KEY!;
  const secretKey = bs58.decode(secretKeyString);
  const wallet = Keypair.fromSecretKey(secretKey);
  const connection = new Connection(process.env.SOLANA_MAINNET_RPC_URL!);
  
  const config = {
    solanaNetwork: 'mainnet-beta',
    jitoBlockEngineUrl: 'https://mainnet.block-engine.jito.wtf/api/v1/bundles',
    maxTipLamports: 100000
  } as any;
  
  const factory = new BundleFactory(connection, wallet, config);
  const { bundle } = await factory.createJitoBundle(50000, 999);
  
  console.log("Simulating payload Tx...");
  const sim1 = await connection.simulateTransaction(bundle[0]);
  console.log("Payload Error:", sim1.value.err);

  console.log("Simulating tip Tx...");
  const sim2 = await connection.simulateTransaction(bundle[1]);
  console.log("Tip Error:", sim2.value.err);
}

main().catch(console.error);
