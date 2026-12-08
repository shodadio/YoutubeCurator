import http from 'node:http';
import path from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 4173);
// This machine is the whole security boundary: there are no accounts. So it answers on the loopback
// address unless the operator says otherwise, and only to the names it was given. `ALLOWED_HOSTS`
// names the rest (comma-separated, no port), for a LAN address or a proxy in front.
const host = process.env.HOST || '127.0.0.1';
const named = String(process.env.ALLOWED_HOSTS || '').split(',').map(name => name.trim()).filter(Boolean);
const hosts = host === '0.0.0.0' || host === '::' ? named : [host].concat(named);
const dataDir = process.env.YOUTUBECURATOR_DATA || path.join(process.cwd(), 'data');

const server = http.createServer(createApp({ dataDir, hosts }));

// A client that opens a connection and dawdles must not hold a slot indefinitely.
server.headersTimeout = 15000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;

server.listen(port, host, () => {
  const where = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  console.log('YoutubeCurator is on http://' + where + ':' + port);
  console.log('Library file: ' + path.join(dataDir, 'youtubecurator.json'));
});
