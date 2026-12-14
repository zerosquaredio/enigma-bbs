'use strict';

//  The board account's repository kept on the board (core/atproto/backup.js)

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const AtProtoOAuth = require('../core/atproto/oauth_client');
const Backup = require('../core/atproto/backup');

describe('AT backup: the board account kept on the board', () => {
    let dir;
    let repo;
    let rev;
    let fetched;
    let saved;

    const config = () => ({
        paths: { db: dir },
        atProto: { backup: { path: paths.join(dir, 'atproto'), keepDays: 2 } },
    });
    const run = (now = new Date('2026-12-14T12:00:00Z')) =>
        new Promise((resolve, reject) =>
            Backup.backupAccount(
                'did:plc:board',
                (err, r) => (err ? reject(err) : resolve(r)),
                now,
                config()
            )
        );
    const at = (...p) => paths.join(dir, 'atproto', ...p);

    beforeEach(() => {
        dir = fs.mkdtempSync(paths.join(os.tmpdir(), 'atbackup-'));
        Backup._reset();
        repo = {
            'nexus.cyberspace.world.object': { dog: { title: 'The robot dog' } },
            'nexus.cyberspace.board.manifest': { self: { files: [] } },
        };
        rev = 'rev1';
        fetched = 0;
        saved = {
            request: AtProtoOAuth.boardRequest,
            bytes: AtProtoOAuth.boardRequestBytes,
        };
        AtProtoOAuth.boardRequest = (did, method, nsid, params, cb) =>
            setImmediate(() => {
                if ('com.atproto.sync.getLatestCommit' === nsid) {
                    return cb(null, { cid: `cid-${rev}`, rev });
                }
                if ('com.atproto.repo.describeRepo' === nsid) {
                    return cb(null, { collections: Object.keys(repo) });
                }
                if ('com.atproto.repo.listRecords' === nsid) {
                    const all = Object.entries(repo[params.collection] || {});
                    //  a page at a time, one record each
                    const from = params.cursor ? Number(params.cursor) : 0;
                    const page = all.slice(from, from + 1);
                    return cb(null, {
                        records: page.map(([rkey, value]) => ({
                            uri: `at://${did}/${params.collection}/${rkey}`,
                            cid: 'c',
                            value,
                        })),
                        ...(from + 1 < all.length ? { cursor: String(from + 1) } : {}),
                    });
                }
                return cb(new Error(`unexpected ${nsid}`));
            });
        AtProtoOAuth.boardRequestBytes = (did, nsid, params, cb) =>
            setImmediate(() => {
                fetched++;
                return cb(null, Buffer.from(`CAR of ${rev}`));
            });
    });

    afterEach(() => {
        AtProtoOAuth.boardRequest = saved.request;
        AtProtoOAuth.boardRequestBytes = saved.bytes;
        Backup._reset();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps the repository, a copy for the day, and each record as JSON', async () => {
        const r = await run();
        assert.deepEqual(r, { changed: true, rev: 'rev1', records: 2 });
        assert.equal(fs.readFileSync(at('repo.car'), 'utf8'), 'CAR of rev1');
        assert.equal(fs.readFileSync(at('repo-2026-12-14.car'), 'utf8'), 'CAR of rev1');
        assert.deepEqual(
            JSON.parse(
                fs.readFileSync(
                    at('records', 'nexus.cyberspace.world.object', 'dog.json'),
                    'utf8'
                )
            ),
            { title: 'The robot dog' }
        );
        const state = JSON.parse(fs.readFileSync(at('backup.json'), 'utf8'));
        assert.equal(state.rev, 'rev1');
        assert.equal(state.did, 'did:plc:board');
    });

    it('fetches again only when the account changed, and lets go of records gone', async () => {
        await run();
        assert.deepEqual(await run(), { changed: false, rev: 'rev1' });
        assert.equal(fetched, 1, 'unchanged: not fetched');
        repo['nexus.cyberspace.world.object'] = { cat: { title: 'The robot cat' } };
        rev = 'rev2';
        assert.equal((await run()).changed, true);
        assert.equal(fs.readFileSync(at('repo.car'), 'utf8'), 'CAR of rev2');
        assert.ok(
            fs.existsSync(at('records', 'nexus.cyberspace.world.object', 'cat.json'))
        );
        assert.ok(
            !fs.existsSync(at('records', 'nexus.cyberspace.world.object', 'dog.json')),
            'a record gone'
        );
    });

    it("keeps a day's copy for keepDays, and reads every page of a collection", async () => {
        repo['nexus.cyberspace.world.object'] = { a: { n: 1 }, b: { n: 2 }, c: { n: 3 } };
        await run(new Date('2026-12-10T12:00:00Z'));
        rev = 'rev2';
        await run(new Date('2026-12-11T12:00:00Z'));
        rev = 'rev3';
        const r = await run(new Date('2026-12-14T12:00:00Z'));
        assert.equal(r.records, 4, 'three pages, and the manifest');
        assert.deepEqual(
            fs
                .readdirSync(at())
                .filter(f => /^repo-/.test(f))
                .sort(),
            ['repo-2026-12-14.car'],
            'older than two days let go'
        );
    });

    it('writes no record whose name could leave its folder', async () => {
        repo['nexus.cyberspace.world.object'] = {
            '..': { bad: true },
            ok: { good: true },
        };
        await run();
        assert.deepEqual(fs.readdirSync(at('records', 'nexus.cyberspace.world.object')), [
            'ok.json',
        ]);
    });

    it('does nothing when turned off', async () => {
        const off = await new Promise((resolve, reject) =>
            Backup.backupAccount(
                'did:plc:board',
                (err, r) => (err ? reject(err) : resolve(r)),
                new Date(),
                { paths: { db: dir }, atProto: { backup: { enabled: false } } }
            )
        );
        assert.deepEqual(off, { changed: false });
        assert.ok(!fs.existsSync(at()));
    });
});
