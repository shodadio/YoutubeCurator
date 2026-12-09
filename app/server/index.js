import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { adoptLibrary } from './adopt.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const port = Number(process.env.PORT || 4173);
// This machine is the whole security boundary: there are no accounts. So it answers on the loopback
// address unless the operator says otherwise, and only to the names it was given. `ALLOWED_HOSTS`
// names the rest (comma-separated, no port), for a LAN address or a proxy in front.
const host = process.env.HOST || '127.0.0.1';
const named = String(process.env.ALLOWED_HOSTS || '').split(',').map(name => name.trim()).filter(Boolean);
const hosts = host === '0.0.0.0' || host === '::' ? named : [host].concat(named);
// The library belongs beside the app, not beside the shell. Starting the app from another folder —
// a rebuilt container, or a terminal opened in the wrong place — must open the same library, not an
// empty one that looks like a loss. `YOUTUBECURATOR_DATA` names a folder of its own, for a machine
// that keeps its data apart from the code.
const chosen = process.env.YOUTUBECURATOR_DATA;
const dataDir = chosen || path.join(HERE, '..', 'data');
// A library left in the folder this command was started from is moved beside the app before the
// first read, so the fixed folder does not open as a loss. A folder named by the operator is used
// as it is: nothing is taken from the shell to fill it.
const startedIn = path.join(process.cwd(), 'data');
if (!chosen && adoptLibrary(startedIn, dataDir)) {
  console.log('Library moved from ' + startedIn + ' to ' + dataDir + '.');
}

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
