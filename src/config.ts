/**
 * Configuration loader — reads environment variables and validates them.
 */

import dotenv from 'dotenv';
import type { StackConfig, SolanaNetwork } from './types.js';

dotenv.config();

/**
 * Load and validate the stack configuration from environment variables.
 * Throws descriptive errors for missing required values.
 */
export function loadConfig(): StackConfig {
  const required = (key: string, fallback?: string): string => {
    const value = process.env[key] || fallback;
    if (!value) {
      throw new Error(`Missing required environment variable: ${key}. See .env.example`);
    }
    return value;
  };

  const optional = (key: string, fallback?: string): string => {
    return process.env[key] || fallback || '';
  };

  const network = optional('SOLANA_NETWORK', 'devnet') as SolanaNetwork;
  if (network !== 'devnet' && network !== 'mainnet-beta') {
    throw new Error(`Invalid SOLANA_NETWORK: ${network}. Must be 'devnet' or 'mainnet-beta'`);
  }

  return {
    solanaRpcUrl: required('SOLANA_RPC_URL'),
    solanaNetwork: network,
    mainnetRpcUrl: optional('SOLANA_MAINNET_RPC_URL'),
    yellowstoneGrpcEndpoint: optional('YELLOWSTONE_GRPC_ENDPOINT'),
    yellowstoneGrpcToken: optional('YELLOWSTONE_GRPC_TOKEN'),
    jitoBlockEngineUrl: optional(
      'JITO_BLOCK_ENGINE_URL',
      'https://mainnet.block-engine.jito.wtf/api/v1/bundles'
    ),
    walletPrivateKey: required('WALLET_PRIVATE_KEY'),
    anthropicApiKey: required('ANTHROPIC_API_KEY'),
    logLevel: optional('LOG_LEVEL', 'info'),
    logDir: optional('LOG_DIR', './logs'),
  };
}

/**
 * Create a config with sensible defaults for testing.
 * Useful when running individual components in isolation.
 */
export function createTestConfig(overrides: Partial<StackConfig> = {}): StackConfig {
  return {
    solanaRpcUrl: 'https://api.devnet.solana.com',
    solanaNetwork: 'devnet',
    mainnetRpcUrl: '',
    yellowstoneGrpcEndpoint: '',
    yellowstoneGrpcToken: '',
    jitoBlockEngineUrl: 'https://mainnet.block-engine.jito.wtf/api/v1/bundles',
    walletPrivateKey: '',
    anthropicApiKey: '',
    logLevel: 'debug',
    logDir: './logs',
    ...overrides,
  };
}
