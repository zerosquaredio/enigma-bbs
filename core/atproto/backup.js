/* jslint node: true */
'use strict';

//
//  A copy of the board account's repository kept on the board itself, so
//  that what it published over AT (its listing, art, rooms, live objects,
//  manifest, posts...) survives its account host: whenever the account
//  changes (its latest commit), its whole repository as a CAR file (signed,
//  as the host holds it: com.atproto.sync.getRepo, which a new host can
//  import), and each record as JSON to read.
//
//    <atProto.backup.path, default db/atproto>/
//      repo.car                the repository now
//      repo-YYYY-MM-DD.car     the last of each day, for keepDays
//      records/<collection>/<rkey>.json
//      backup.json             { did, rev, cid, at, records }
//
//  Checked every checkMinutes, and after the board publishes. The files the
//  records name by hash (models, programs, sounds) are the board's own
//  already, where its config names them.
//
const Config = () => require('../config').get();
const AtProtoOAuth = require('./oauth_client');

const fs = require('graceful-fs');
const paths = require('path');
const _ = require('lodash');

exports.backupAccount = backupAccount;
exports.startup = startup;
exports.settings = settings;
exports._reset = () => {
    running = null;
    clearInterval(timer);
    timer = null;
};

const DayMs = 24 * 60 * 60 * 1000;
let running = null;
let timer = null;

function settings(config = Config()) {
    const b = _.get(config, 'atProto.backup', {});
    const n = (v, d, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
    return {
        enabled: false !== b.enabled,
        path:
            _.isString(b.path) && b.path
                ? b.path
                : paths.join(config.paths.db, 'atproto'),
        checkMinutes: n(b.checkMinutes, 10, 1, 24 * 60),
        keepDays: n(b.keepDays, 14, 1, 3650),
    };
}

const Log = () => require('../logger').log;

//  Back up |did|'s repository if it changed since the last copy: cb(err,
//  { changed, rev, records }). One at a time; a second call while one runs
//  waits for it
function backupAccount(did, cb, now = new Date(), config = Config()) {
    const s = settings(config);
    if (!s.enabled) {
        return setImmediate(() => cb(null, { changed: false }));
    }
    if (running) {
        return running.push(cb);
    }
    running = [cb];
    const done = (err, result) => {
        const waiting = running;
        running = null;
        waiting.forEach(fn => fn(err, result));
    };
    const statePath = paths.join(s.path, 'backup.json');
    let state = {};
    try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (e) {
        //  none yet
    }
    return AtProtoOAuth.boardRequest(
        did,
        'GET',
        'com.atproto.sync.getLatestCommit',
        { did },
        (err, head) => {
            if (err) {
                return done(err);
            }
            const rev = _.get(head, 'rev');
            if (
                state.did === did &&
                rev &&
                state.rev === rev &&
                fs.existsSync(paths.join(s.path, 'repo.car'))
            ) {
                return done(null, { changed: false, rev });
            }
            return AtProtoOAuth.boardRequestBytes(
                did,
                'com.atproto.sync.getRepo',
                { did },
                (err, car) => {
                    if (err) {
                        return done(err);
                    }
                    if (!car || !car.length) {
                        return done(
                            new Error('the account host gave an empty repository')
                        );
                    }
                    return listAll(did, (err, records) => {
                        if (err) {
                            return done(err);
                        }
                        try {
                            write(s, car, records, now);
                            const kept = {
                                did,
                                rev: rev || null,
                                cid: _.get(head, 'cid') || null,
                                at: now.toISOString(),
                                records: records.length,
                            };
                            writeAtomic(statePath, JSON.stringify(kept, null, 2) + '\n');
                        } catch (e) {
                            return done(e);
                        }
                        return done(null, {
                            changed: true,
                            rev,
                            records: records.length,
                        });
                    });
                }
            );
        }
    );
}

//  Every record of the repository, by its collections: [{ collection, rkey,
//  value }]
function listAll(did, cb) {
    return AtProtoOAuth.boardRequest(
        did,
        'GET',
        'com.atproto.repo.describeRepo',
        { repo: did },
        (err, about) => {
            if (err) {
                return cb(err);
            }
            const collections = (_.get(about, 'collections') || []).filter(_.isString);
            const out = [];
            const next = i => {
                if (i >= collections.length) {
                    return cb(null, out);
                }
                const collection = collections[i];
                const page = cursor =>
                    AtProtoOAuth.boardRequest(
                        did,
                        'GET',
                        'com.atproto.repo.listRecords',
                        { repo: did, collection, limit: 100, cursor },
                        (err, body) => {
                            if (err) {
                                return cb(err);
                            }
                            for (const r of _.get(body, 'records') || []) {
                                const rkey = _.isString(r.uri)
                                    ? r.uri.split('/').pop()
                                    : null;
                                if (rkey) {
                                    out.push({ collection, rkey, value: r.value });
                                }
                            }
                            return body && body.cursor && (body.records || []).length
                                ? page(body.cursor)
                                : next(i + 1);
                        }
                    );
                return page(undefined);
            };
            return next(0);
        }
    );
}

//  The files written: the CAR now, today's copy, the records afresh (a
//  record gone is gone from here too), the oldest days let go
function write(s, car, records, now) {
    fs.mkdirSync(s.path, { recursive: true });
    writeAtomic(paths.join(s.path, 'repo.car'), car);
    const day = now.toISOString().slice(0, 10);
    writeAtomic(paths.join(s.path, `repo-${day}.car`), car);
    const cutoff = new Date(now.getTime() - s.keepDays * DayMs)
        .toISOString()
        .slice(0, 10);
    for (const f of fs.readdirSync(s.path)) {
        const m = /^repo-(\d{4}-\d\d-\d\d)\.car$/.exec(f);
        if (m && m[1] < cutoff) {
            fs.unlinkSync(paths.join(s.path, f));
        }
    }
    //  record keys and collection names are plain (NSIDs and record keys
    //  allow no slashes); anything else is left out rather than written
    const safe = n => /^[A-Za-z0-9._:~-]{1,512}$/.test(n) && '.' !== n && '..' !== n;
    const fresh = paths.join(s.path, 'records.new');
    fs.rmSync(fresh, { recursive: true, force: true });
    for (const r of records) {
        if (!safe(r.collection) || !safe(r.rkey)) {
            continue;
        }
        const dir = paths.join(fresh, r.collection);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
            paths.join(dir, `${r.rkey}.json`),
            JSON.stringify(r.value, null, 2) + '\n'
        );
    }
    fs.mkdirSync(fresh, { recursive: true });
    const old = paths.join(s.path, 'records.old');
    const live = paths.join(s.path, 'records');
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(live)) {
        fs.renameSync(live, old);
    }
    fs.renameSync(fresh, live);
    fs.rmSync(old, { recursive: true, force: true });
}

function writeAtomic(path, body) {
    fs.writeFileSync(`${path}.tmp`, body);
    fs.renameSync(`${path}.tmp`, path);
}

//  Checked every checkMinutes while the board account is connected
function startup(accountOf) {
    const s = settings();
    if (!s.enabled || timer) {
        return;
    }
    const check = () => {
        const account = accountOf();
        if (!account) {
            return;
        }
        backupAccount(account.did, (err, r) => {
            if (err) {
                return Log().warn(
                    { error: err.message },
                    'Could not back up the board account (atProto.backup)'
                );
            }
            if (r && r.changed) {
                Log().info(
                    { rev: r.rev, records: r.records, path: s.path },
                    'Backed up the board account'
                );
            }
        });
    };
    timer = setInterval(check, s.checkMinutes * 60 * 1000);
    timer.unref();
    setImmediate(check);
}

exports.check = accountOf => {
    const account = accountOf();
    if (account) {
        backupAccount(account.did, err => {
            if (err) {
                Log().warn(
                    { error: err.message },
                    'Could not back up the board account (atProto.backup)'
                );
            }
        });
    }
};
