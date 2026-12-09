# Psychic workers

Documentation for this repo can be found at [https://psychic-docs.netlify.app/docs/plugins/workers/overview](https://psychic-docs.netlify.app/docs/plugins/workers/overview)

## Production Redis

A job lives only in Redis until a worker finishes it, so run workers in production against a Redis-compatible store that persists each write before acknowledging it, such as Amazon MemoryDB. MemoryDB stores each successful write in a Multi-AZ transaction log before replying, and acknowledged writes survive a primary failover. On a conventional Redis or Valkey, the default append-only-file setting (`appendfsync everysec`) can lose up to the last second of acknowledged writes on a crash, and on any fsync setting a failover to an asynchronously replicated replica loses writes that had not replicated yet. Either way, jobs that `queue.add()` already reported as enqueued can be lost. See [Choosing a Redis for jobs](https://psychic-docs.netlify.app/docs/plugins/workers/config#choosing-a-redis-for-jobs).
