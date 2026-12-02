import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const maxBytes = 512 * 1024;
const sessionFile = 'openplay-jellyfin-sessions.json';

export function hashSessionId(id) {
  return createHash('sha256').update(id).digest('hex');
}

export function openSessionStore(directory, upstream, limit) {
  if (!directory) return;
  if (!path.isAbsolute(directory) || !process.getuid || !constants.O_NOFOLLOW) {
    throw new Error('OPENPLAY_SESSION_DIRECTORY requires an absolute path on a Unix host.');
  }
  const owner = process.getuid();
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== owner || (info.mode & 0o077) !== 0) {
    throw new Error('OPENPLAY_SESSION_DIRECTORY must be owned by the app user and accessible only to that user.');
  }
  const file = path.join(directory, sessionFile);

  function load() {
    let fd;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return new Map();
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o077) !== 0 || stat.size > maxBytes) {
        throw new Error('Invalid OpenPlay session file permissions or size.');
      }
      let document;
      try { document = JSON.parse(readFileSync(fd, 'utf8')); }
      catch { throw new Error('OpenPlay could not read its session file.'); }
      if (document?.version !== 1 || document.upstream !== upstream ||
          !Array.isArray(document.sessions) || document.sessions.length > limit) {
        throw new Error('OpenPlay session file does not match this Jellyfin configuration.');
      }
      const sessions = new Map();
      const now = Date.now();
      for (const row of document.sessions) {
        if (!row || !/^[a-f0-9]{64}$/.test(row.id) || !/^[a-f0-9]{24}$/.test(row.deviceId) ||
            typeof row.token !== 'string' || !row.token || /["\r\n]/.test(row.token) ||
            typeof row.userId !== 'string' || typeof row.username !== 'string' ||
            !Number.isSafeInteger(row.expires)) {
          throw new Error('OpenPlay session file contains an invalid record.');
        }
        if (row.expires > now) {
          const { id, token, deviceId, userId, username, expires } = row;
          sessions.set(id, { token, deviceId, userId, username, expires, media: new Map() });
        }
      }
      return sessions;
    } finally {
      closeSync(fd);
    }
  }

  function save(sessions) {
    const now = Date.now();
    const rows = [];
    for (const [id, { token, deviceId, userId, username, expires }] of sessions) {
      if (expires > now) rows.push({ id, token, deviceId, userId, username, expires });
    }
    const data = JSON.stringify({ version: 1, upstream, sessions: rows });
    if (Buffer.byteLength(data) > maxBytes) throw new Error('OpenPlay session file exceeds its size limit.');
    const pending = path.join(directory, '.' + sessionFile + '.' + randomBytes(12).toString('hex'));
    const fd = openSync(pending, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(pending, file);
    } catch (error) {
      try { unlinkSync(pending); } catch {}
      throw error;
    }
  }

  return { load, save };
}
