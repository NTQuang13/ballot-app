'use strict';

const express = require('express');
const { Pool } = require('pg');
const { createServer } = require('node:http');
const { Server } = require('socket.io');

function collectVotes(rows) {
  const votes = { a: 0, b: 0 };
  for (const row of rows) {
    if (row.vote === 'a' || row.vote === 'b') votes[row.vote] = Number(row.count);
  }
  return votes;
}

function createApp({ pool, logger = console, pollInterval = 1000 } = {}) {
  if (!pool) throw new Error('pool is required');
  const app = express();
  const server = createServer(app);
  // Each replica reads the same DB; WebSocket-only avoids sticky sessions.
  const io = new Server(server, { transports: ['websocket'] });
  let stopped = false;
  let timer;
  let polling;
  let healthy = false;

  pool.on('error', () => {
    healthy = false;
    logger.error('Database connection lost');
  });
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.get('/readyz', async (_req, res) => {
    try {
      await pool.query('SELECT 1 FROM votes LIMIT 1');
      if (!healthy) return res.status(503).json({ status: 'waiting-for-results' });
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  app.use(express.static(`${__dirname}/views`));
  io.on('connection', (socket) => {
    socket.emit('poll-options', {
      a: process.env.OPTION_A ?? 'Male', b: process.env.OPTION_B ?? 'Female'
    });
  });

  async function poll() {
    try {
      const result = await pool.query('SELECT vote, COUNT(id) AS count FROM votes GROUP BY vote');
      healthy = true;
      io.emit('scores', JSON.stringify(collectVotes(result.rows)));
    } catch {
      healthy = false;
      logger.error('Unable to read results; retrying');
      io.emit('results-unavailable');
    } finally {
      if (!stopped) timer = setTimeout(() => { polling = poll(); }, pollInterval);
    }
  }

  return {
    server,
    start(port = Number(process.env.PORT || 8080), host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          polling = poll();
          resolve(server.address());
        });
      });
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await polling;
      await new Promise((resolve) => io.close(resolve));
      await pool.end();
    }
  };
}

if (require.main === module) {
  // pg reads PGHOST, PGPORT, PGDATABASE, PGUSER and PGPASSWORD.
  const pool = new Pool({ connectionTimeoutMillis: 2000, query_timeout: 3000 });
  const service = createApp({ pool });
  service.start().then(() => console.log('Result service listening')).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 20000).unref();
    try { await service.stop(); clearTimeout(deadline); }
    catch { process.exitCode = 1; }
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createApp, collectVotes };
