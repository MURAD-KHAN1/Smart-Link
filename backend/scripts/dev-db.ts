import { MongoMemoryReplSet } from 'mongodb-memory-server';

async function start() {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, name: 'wifiAppDevelopment', storageEngine: 'wiredTiger', ip: '127.0.0.1' },
    instanceOpts: [{ port: 27017 }],
  });
  console.info('Local ephemeral MongoDB replica set listening on loopback port 27017. Data is lost when stopped.');
  const stop = () => { void replica.stop().finally(() => process.exit(0)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
start().catch(() => { console.error('Could not start local development replica set. Check port 27017 and MongoDB binary availability.'); process.exit(1); });
