#!/usr/bin/env node

/**
 * Module dependencies.
 */

import * as http from 'node:http';
import createDebug from 'debug';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import { createApp } from '../app';
import { startup } from '../service/startupService';
import { createPerceptualHashJob, workerCountFromEnv } from '../service/perceptualHashService';
import { createThumbnailService } from '../service/thumbnailService';
import { createThumbnailJob } from '../service/thumbnailJob';
import { createHydrusClient, HydrusClientFactory } from '../service/hydrusClient';
import { createHydrusAvailability } from '../service/hydrusAvailability';
import { databasePathFromEnv, directoriesFileFromEnv, ensureDatabaseFolder, readDirectories } from '../util/config';

const debug = createDebug('mimi-api:server');

/**
 * Read the settings (util/config.ts): DATABASE_PATH and DIRECTORIES_FILE, from the environment or .env.
 */

const databasePath = databasePathFromEnv();
const directories = readDirectories(directoriesFileFromEnv());
ensureDatabaseFolder(databasePath);
console.log(`Using database ${databasePath}`);

/**
 * Open the database and build the app. One connection for the whole app, stored as a promise
 * (see createApp in app.ts).
 */

const dbConnection = open({
  filename: databasePath,
  driver: sqlite3.verbose().Database
});

/**
 * Sync the database with the directories file. Not awaited, so the server listens while sync runs;
 * the app answers 503 on /media until it finishes (see createApp in app.ts).
 */

const ready = startup(dbConnection, directories);
ready.catch(err => {
  console.error('Database initialization failed:', err);
});

/**
 * Fill in perceptual hashes in the background once the database is ready (see service/perceptualHashService.ts).
 * POST /media triggers it again for new images.
 *
 * Then make thumbnails (see service/thumbnailJob.ts). The thumbnail job starts whenever the perceptual hash job goes
 * idle, so the two never compete for CPU and the threadpool, and one trigger covers both: a new image's thumbnail
 * follows its perceptual hash. Until the job reaches an image, /thumbnails makes its thumbnail on request. The cache
 * folder (THUMBNAIL_DIR) isn't created until the first thumbnail is written.
 */

const thumbnails = createThumbnailService({ dir: process.env.THUMBNAIL_DIR || './db/thumbnails' });

/**
 * Whether Hydrus is online (see service/hydrusAvailability.ts): loaned media are only listed while it is. Offline until
 * the first heartbeat, which runs once the database is ready. When Hydrus comes back, the thumbnail job makes the
 * loaned thumbnails it skipped while it was gone.
 */

const hydrusClientFactory: HydrusClientFactory = settings => createHydrusClient(settings);
const hydrusAvailability = createHydrusAvailability({ onChange: online => { if (online) thumbnailJob.trigger(); } });
const thumbnailJob = createThumbnailJob(dbConnection, thumbnails, { hydrusClientFactory: hydrusAvailability.wrapFactory(hydrusClientFactory) });
const perceptualHashing = createPerceptualHashJob(dbConnection, {
  workers: workerCountFromEnv(),
  onIdle: () => thumbnailJob.trigger(),
});
ready.then(() => {
  hydrusAvailability.start(dbConnection, hydrusClientFactory);
  perceptualHashing.trigger();
}, () => {});
const app = createApp({ db: dbConnection, directories: directories, ready, perceptualHashing, thumbnails, thumbnailJob, hydrusClientFactory, hydrusAvailability });

/**
 * Get port from environment and store in Express.
 */

const port = normalizePort(process.env.PORT || '3000');
app.set('port', port);

/**
 * Create HTTP server.
 */

const server = http.createServer(app);

/**
 * Listen on provided port, on all network interfaces.
 */

server.listen(port);
server.on('error', onError);
server.on('listening', onListening);

/**
 * Normalize a port into a number, string, or false.
 */

function normalizePort(val: string): number | string | false {
  const port = parseInt(val, 10);

  if (isNaN(port)) {
    // named pipe
    return val;
  }

  if (port >= 0) {
    // port number
    return port;
  }

  return false;
}

/**
 * Event listener for HTTP server "error" event.
 */

function onError(error: NodeJS.ErrnoException) {
  if (error.syscall !== 'listen') {
    throw error;
  }

  const bind = typeof port === 'string'
    ? 'Pipe ' + port
    : 'Port ' + port;

  // handle specific listen errors with friendly messages
  switch (error.code) {
    case 'EACCES':
      console.error(bind + ' requires elevated privileges');
      process.exit(1);
      break;
    case 'EADDRINUSE':
      console.error(bind + ' is already in use');
      process.exit(1);
      break;
    default:
      throw error;
  }
}

/**
 * Event listener for HTTP server "listening" event.
 */

function onListening() {
  const addr = server.address();
  const bind = typeof addr === 'string'
    ? 'pipe ' + addr
    // the server is listening, so it has an address
    : 'port ' + addr!.port;
  debug('Listening on ' + bind);
}
