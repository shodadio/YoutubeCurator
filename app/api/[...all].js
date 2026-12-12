import { createApp } from '../server/app.js';

const handler = createApp({
  dataDir: process.env.YOUTUBECURATOR_DATA || '/tmp/data',
  hosts: ['*']
});

export default async function (req, res) {
  if (!req.url.startsWith('/api')) {
    req.url = '/api' + (req.url.startsWith('/') ? '' : '/') + req.url;
  }
  return handler(req, res);
}
