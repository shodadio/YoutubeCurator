import http from 'node:http';
import path from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '0.0.0.0';
const dataDir = process.env.QUIET_DATA || path.join(process.cwd(), 'data');

const server = http.createServer(createApp({ dataDir }));

server.listen(port, host, () => {
  const where = host === '0.0.0.0' ? 'localhost' : host;
  console.log('Quiet is on http://' + where + ':' + port);
  console.log('Library file: ' + path.join(dataDir, 'quiet.json'));
});
