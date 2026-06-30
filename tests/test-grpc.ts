import Client from '@triton-one/yellowstone-grpc';
const endpoint = 'https://solana-mainnet.g.alchemy.com';
async function run() {
  const ClientClass = (Client as any).default || Client;
  const client = new ClientClass(endpoint, undefined, {});
  await client.connect();
  const stream = await client.subscribe();
  stream.on('data', (update) => {
    console.log(update);
    process.exit(0);
  });
  stream.write({
    slots: { 'slot-monitor': { filterByCommitment: false } },
    accounts: {}, transactions: {}, transactionsStatus: {}, blocks: {}, blocksMeta: {}, entry: {}, commitment: 0, accountsDataSlice: [], ping: undefined
  });
}
run();
