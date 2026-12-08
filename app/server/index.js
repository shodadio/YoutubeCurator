import http from 'node:http';
import path from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '0.0.0.0';
const dataDir = process.env.YOUTUBECURATOR_DATA || path.join(process.cwd(), 'data');

const server = http.createServer(createApp({ dataDir }));

// A client that opens a connection and dawdles must not hold a slot indefinitely.
server.headersTimeout = 15000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;

server.listen(port, host, () => {
  const where = host === '0.0.0.0' ? 'localhost' : host;
  console.log('YoutubeCurator is on http://' + where + ':' + port);
  console.log('Library file: ' + path.join(dataDir, 'youtubecurator.json'));
});
