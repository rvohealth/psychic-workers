# Psychic workers

Documentation for this repo can be found at [https://psychic-docs.netlify.app/docs/plugins/workers/overview](https://psychic-docs.netlify.app/docs/plugins/workers/overview)

## Production Redis

A job lives only in Redis until a worker finishes it, so run workers in production against a Redis-compatible store that persists each write before acknowledging it, such as Amazon MemoryDB. MemoryDB stores each successful write in a Multi-AZ transaction log before replying, and acknowledged writes survive a primary failover. A conventional Redis or Valkey acknowledges a write before it is on disk or a replica, so a crash or failover can lose jobs that `queue.add()` already reported as enqueued. See [Choosing a Redis for jobs](https://psychic-docs.netlify.app/docs/plugins/workers/config#choosing-a-redis-for-jobs).
