'use strict';
const fs = require('fs');
const https = require('https');
const path = require('path');
const crypto = require('crypto');

const HOST  = process.env.PCLOUD_API_HOST || 'api.pcloud.com';
const TOKEN = process.env.PCLOUD_AUTH_TOKEN || '';
const ACCESS_TOKEN = process.env.PCLOUD_ACCESS_TOKEN || '';  // pCloud OAuth token (2026-11-28); preferred when set

// keepAlive agent — from the NAS uploader, proven at line rate
const agent = new https.Agent({ keepAlive: true, maxSockets: 5 });

function redact(s) {
  return String(s).replace(/(auth|access_token)=[^&\s]+/g, '$1=<REDACTED>');
}

function qs(params) {
  const p = Object.assign({}, params, ACCESS_TOKEN ? { access_token: ACCESS_TOKEN } : { auth: TOKEN });
  return Object.entries(p)
    .map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
}

function api(method, params) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { hostname: HOST, path: '/' + method + '?' + qs(params), agent },
      (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          let j;
          try { j = JSON.parse(body); }
          catch (e) { return reject(new Error('pCloud parse error from ' + method)); }
          if (j.result) {
            return reject(new Error('pCloud ' + method + ' error ' +
                          j.result + ': ' + (j.error || '')));
          }
          resolve(j);
        });
      });
    req.on('error', e => reject(new Error(redact(e.message))));
    req.setTimeout(60000, () => { req.destroy(new Error('pCloud ' + method + ' timeout')); });
  });
}

async function listFolder(folderPath) {
  const j = await api('listfolder', { path: folderPath });
  // KEEP THE DATES. pCloud returns created and modified on every entry and we
  // were discarding both. The panel lists films newest-first, which is how the
  // work actually arrives - this afternoon's edits at the top.
  // 'hash' is pCloud's own content hash, kept because it is a stronger identity
  // than a filename if we ever need to notice a master was replaced.
  return j.metadata.contents.map(c => ({
    isfolder: !!c.isfolder,
    name: c.name,
    fileid: c.fileid || null,
    folderid: c.folderid || null,
    size: c.size || 0,
    created: c.created || null,
    modified: c.modified || null,
    hash: c.hash || null
  }));
}

async function stat(fileid) {
  const j = await api('stat', { fileid });
  return { name: j.metadata.name, size: j.metadata.size, fileid: j.metadata.fileid };
}

async function createFolderIfNotExists(folderPath) {
  const parts = String(folderPath).split('/').filter(Boolean);
  let acc = '', last = null;
  for (const p of parts) {
    acc += '/' + p;
    const j = await api('createfolderifnotexists', { path: acc });
    last = { folderid: j.metadata.folderid, created: !!j.created, path: acc };
  }
  if (!last) throw new Error('empty folder path');
  return last;
  
  
}

async function checksum(fileid) {
  const j = await api('checksumfile', { fileid });
  return { sha1: j.sha1 || null, md5: j.md5 || null, size: j.metadata ? j.metadata.size : null };
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file)
      .on('data', c => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

// Download to dest. onProgress(bytesDone, bytesTotal). maxBytes for tests only.
//
// [2026-10-14 F1 D-ENC-FETCH-ABORT-HANGS] Every way the response can die now
// REJECTS, so pc.withRetry('fetch', ...) at the call site gets to retry:
//   - the server aborts or errors the response mid-body
//   - the response closes before it is complete
//   - no bytes arrive for DOWNLOAD_IDLE_MS (a silent stall)
// [MEASURED 2026-09-16] Before this, a body cut at 1 MiB left the promise
// pending for ~11 h: res.pipe() never ends the write stream on an aborted
// response, and only the write stream's 'finish' could settle it.
// A response that ends cleanly but short is still caught by the size check
// below ('download short').
// SDVP_DOWNLOAD_IDLE_MS exists for the stall test; production uses 120 s.
const DOWNLOAD_IDLE_MS = Number(process.env.SDVP_DOWNLOAD_IDLE_MS) || 120000;

async function download(fileid, dest, onProgress, maxBytes) {
  const j = await api('getfilelink', { fileid, forcedownload: 0 });
  const url = 'https://' + j.hosts[0] + j.path;
  const meta = await stat(fileid);
  const expect = maxBytes ? Math.min(maxBytes, meta.size) : meta.size;

  const got = await new Promise((resolve, reject) => {
    let settled = false, n = 0, idle = null, req = null;
    const out = fs.createWriteStream(dest);
    // A test cut (maxBytes reached, response destroyed on purpose) is not a failure.
    const testCut = () => !!(maxBytes && n >= maxBytes);
    const fail = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      try { if (req) req.destroy(); } catch (_) {}
      out.destroy();
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail(new Error('download stalled: no data for ' +
        Math.round(DOWNLOAD_IDLE_MS / 1000) + ' s at ' + n + ' of ' + expect + ' bytes')),
        DOWNLOAD_IDLE_MS);
    };
    req = https.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error('download HTTP ' + res.statusCode));
      }
      arm();
      res.on('data', (c) => {
        n += c.length;
        arm();
        if (onProgress) onProgress(n, expect);
        if (testCut()) { res.destroy(); }
      });
      res.on('aborted', () => {
        if (!testCut()) fail(new Error('download aborted by server at ' + n + ' of ' + expect + ' bytes'));
      });
      res.on('error', (e) => {
        if (!testCut()) fail(new Error('download response error at ' + n + ' of ' + expect +
                                       ' bytes: ' + redact(e.message)));
      });
      res.on('close', () => {
        if (testCut()) { clearTimeout(idle); out.end(); return; }
        if (!res.complete) fail(new Error('download cut off at ' + n + ' of ' + expect + ' bytes'));
      });
      res.pipe(out);
      out.on('finish', () => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        resolve(n);
      });
    });
    req.on('error', e => fail(new Error(redact(e.message))));
    out.on('error', e => fail(e));
  });

  if (!maxBytes && got !== meta.size) {
    throw new Error('download short: got ' + got + ' of ' + meta.size);
  }
  return { bytes: got, expected: expect, name: meta.name };
}

// Streaming multipart push — structure from the NAS uploader.
async function upload(localFile, destFolder, onProgress) {
  const name = path.basename(localFile);
  const size = fs.statSync(localFile).size;
  await createFolderIfNotExists(destFolder);

  const boundary = '----FormBoundary' + crypto.randomBytes(8).toString('hex');
  const header = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="' + name + '"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n');
  const footer = Buffer.from('\r\n--' + boundary + '--\r\n');

  const result = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: HOST, port: 443, method: 'POST', agent,
      path: '/uploadfile?' + qs({ path: destFolder, nopartial: 1 }),
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': header.length + size + footer.length,
        'Connection': 'keep-alive'
      }
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('upload parse error')); }
      });
    });

    req.setTimeout(0);
    req.on('socket', (s) => { s.setTimeout(0); s.setNoDelay(true); s.setKeepAlive(true, 30000); });
    req.on('error', e => reject(new Error(redact(e.message))));

    req.write(header);
    const rs = fs.createReadStream(localFile, { highWaterMark: 512 * 1024 });
    let sent = 0;
    rs.on('data', (c) => {
      sent += c.length;
      if (onProgress) onProgress(sent, size);
      if (!req.write(c)) { rs.pause(); req.once('drain', () => rs.resume()); }
    });
    rs.on('end', () => { req.write(footer); req.end(); });
    rs.on('error', (e) => { req.destroy(); reject(e); });
  });

  if (result.error) throw new Error('pCloud upload error ' + result.error + ': ' + (result.message||''));
  if (!result.metadata || !result.metadata.length) throw new Error('upload returned no metadata');
  const m = result.metadata[0];
  if (m.size !== size) throw new Error('stored size ' + m.size + ' != local ' + size);
  return { fileid: m.fileid, size: m.size, name: m.name };
}

// 3 attempts, 5s / 30s / 120s
async function withRetry(label, fn, onNote) {
  const delays = [5000, 30000, 120000];
  let last;
  for (let i = 0; i < 3; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (onNote) onNote(label + ' attempt ' + (i+1) + ' failed: ' + redact(e.message));
      if (i < 2) await new Promise(r => setTimeout(r, delays[i]));
    }
  }
  throw last;
}

// ⛔ THE ONLY DELETE THIS CLIENT WILL EVER PERFORM, and it is deliberately
// narrow. Dr. K's standing rule: NOTHING IS EVER DELETED AT A DESTINATION.
// Until 2026-08-21 this client had no delete at all, which enforced that rule
// structurally rather than by memory.
//
// Record snapshots are the one exception he ruled on: one is written at the end
// of EVERY run, each is a complete copy of the whole record, and nothing pruned
// them. A general delete would have satisfied that need and handed every future
// caller the power to remove a customer's film. Dr. K chose the narrow form.
//
// So this refuses ANY name that is not a snapshot written by our own tool. A
// future caller wanting to prune something else at pCloud must add its own
// narrow function and make that decision deliberately, rather than inherit a
// capability nobody chose.
const SNAPSHOT_NAME = /^sdvp-encoder-record_\d{8}-\d{6}_.*\.db$/;

async function deleteSnapshot(fileid, expectedName) {
  const nm = String(expectedName || '');
  if (!SNAPSHOT_NAME.test(nm)) {
    throw new Error('refusing to delete "' + nm.slice(0, 60) + '" - not a record snapshot');
  }
  if (!fileid) throw new Error('refusing to delete: no file id');
  // READ THE OBJECT BEFORE ACTING ON IT. A fileid and a name arriving together
  // from a listing can still be mismatched by a caller; ask pCloud what that id
  // actually points at, and refuse if it is not the file we were told.
  const meta = await stat(fileid);
  if (String(meta.name) !== nm) {
    throw new Error('refusing to delete: id ' + fileid + ' is "' +
                    String(meta.name).slice(0, 60) + '", not "' + nm.slice(0, 60) + '"');
  }
  if (!SNAPSHOT_NAME.test(String(meta.name))) {
    throw new Error('refusing to delete: the stored name is not a record snapshot');
  }
  await api('deletefile', { fileid: fileid });
  return { deleted: true, name: meta.name, fileid: fileid };
}

module.exports = { HOST, listFolder, stat, createFolderIfNotExists,
                   checksum, sha1File, download, upload, withRetry, redact,
                   deleteSnapshot, SNAPSHOT_NAME };
