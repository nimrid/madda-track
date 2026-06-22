/**
 * CLI Entry Point — Solana Smart Transaction Stack
 * 
 * Usage:
 *   npx tsx src/index.ts run       # Full pipeline: monitor + submit + track
 *   npx tsx src/index.ts monitor   # Slot monitoring only
 *   npx tsx src/index.ts submit    # Single submission test
 */

import { loadConfig } from './config.js';
import { Orchestrator } from './orchestrator.js';

async function main(): Promise<void> {
  const command = process.argv[2] || 'run';

  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════╗');
  console.log('║       MADDA-TRACK — Solana Smart Transaction Stack       ║');
  console.log('║       Real-time lifecycle tracking + AI agent            ║');
  console.log('╚═══════════════════════════════════════════════════════════╝');
  console.log('');

  let config;
  try {
    config = loadConfig();
  } catch (e) {
    console.error(`Configuration error: ${e}`);
    console.error('');
    console.error('Make sure you have a .env file with the required variables.');
    console.error('See .env.example for the template.');
    process.exit(1);
  }

  const orchestrator = new Orchestrator(config);

  // Handle graceful shutdown
  process.on('SIGINT', () => {
    console.log('\nReceived SIGINT. Shutting down gracefully...');
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    console.log('\nReceived SIGTERM. Shutting down gracefully...');
    process.exit(0);
  });

  try {
    switch (command) {
      case 'run':
        console.log('Mode: FULL PIPELINE (monitor + submit + track)');
        console.log(`Network: ${config.solanaNetwork}`);
        console.log('');
        await orchestrator.run();
        break;

      case 'monitor':
        console.log('Mode: MONITOR ONLY (slot + leader streaming)');
        console.log('');
        await orchestrator.monitor();
        break;

      case 'submit':
        console.log('Mode: SINGLE SUBMISSION');
        console.log(`Network: ${config.solanaNetwork}`);
        console.log('');
        await orchestrator.runSingle();
        break;

      default:
        console.error(`Unknown command: ${command}`);
        console.error('Usage: npx tsx src/index.ts [run|monitor|submit]');
        process.exit(1);
    }
  } catch (e) {
    console.error(`Fatal error: ${e}`);
    process.exit(1);
  }
}

main();
