import { Keypair, Connection, LAMPORTS_PER_SOL } from '@solana/web3.js';
import bs58 from 'bs58';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

dotenv.config();

async function main() {
  let privkey = process.env.WALLET_PRIVATE_KEY;
  let kp: Keypair;

  if (privkey) {
    try {
      const secretKey = bs58.decode(privkey);
      kp = Keypair.fromSecretKey(secretKey);
      console.log('Using persistent wallet loaded from .env:');
    } catch (e: any) {
      console.error('Failed to parse WALLET_PRIVATE_KEY from .env, generating a new one...', e.message);
      kp = Keypair.generate();
      privkey = bs58.encode(kp.secretKey);
    }
  } else {
    // Generate fresh keypair
    kp = Keypair.generate();
    privkey = bs58.encode(kp.secretKey);
    console.log('Generated new wallet (not found in .env):');
  }

  const pubkey = kp.publicKey.toBase58();
  console.log(`  Public Key:  ${pubkey}`);
  console.log(`  Private Key: ${privkey}`);
  console.log('');

  // If it wasn't in .env, let's append it or update it in .env
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    let envContent = fs.readFileSync(envPath, 'utf8');
    if (!envContent.includes('WALLET_PRIVATE_KEY=')) {
      envContent += `\n# Wallet\nWALLET_PRIVATE_KEY=${privkey}\n`;
      fs.writeFileSync(envPath, envContent, 'utf8');
      console.log('Added WALLET_PRIVATE_KEY to .env file.');
    } else {
      // If it has WALLET_PRIVATE_KEY but was invalid/empty, update it
      const lines = envContent.split('\n');
      const updatedLines = lines.map(line => {
        if (line.startsWith('WALLET_PRIVATE_KEY=')) {
          return `WALLET_PRIVATE_KEY=${privkey}`;
        }
        return line;
      });
      fs.writeFileSync(envPath, updatedLines.join('\n'), 'utf8');
      console.log('Updated WALLET_PRIVATE_KEY in .env file.');
    }
  } else {
    fs.writeFileSync(envPath, `WALLET_PRIVATE_KEY=${privkey}\n`, 'utf8');
    console.log('Created new .env file with WALLET_PRIVATE_KEY.');
  }

  const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
  console.log(`Connecting to: ${rpcUrl}`);
  const conn = new Connection(rpcUrl, 'confirmed');
  
  try {
    const balance = await conn.getBalance(kp.publicKey);
    console.log(`Current Balance: ${balance / LAMPORTS_PER_SOL} SOL`);
    console.log('Requesting 2 SOL airdrop...');
    const sig = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
    console.log('Airdrop signature:', sig);
    
    // Wait for confirmation
    const start = Date.now();
    while (Date.now() - start < 30000) {
      const status = await conn.getSignatureStatus(sig);
      if (status?.value?.confirmationStatus === 'confirmed' || status?.value?.confirmationStatus === 'finalized') {
        const newBalance = await conn.getBalance(kp.publicKey);
        console.log(`\nAirdrop confirmed! New Balance: ${newBalance / LAMPORTS_PER_SOL} SOL`);
        return;
      }
      await new Promise(r => setTimeout(r, 2000));
    }
    console.log('Airdrop timed out');
  } catch (e: any) {
    console.error('Airdrop failed:', e.message);
    console.log(`\nIf the public faucet is failing, please manually send Devnet SOL to: ${pubkey}`);
  }
}
main();

