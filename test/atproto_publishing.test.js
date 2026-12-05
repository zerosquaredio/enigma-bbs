'use strict';

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');

const configModule = require('../core/config.js');
const dbModule = require('../core/database.js');

let testConfig;
const baseConfig = () => ({
    debug: { assertsEnabled: false },
    general: { boardName: 'Test BBS' },
    atProto: {
        enabled: true,
        oauth: { clientMode: 'loopback' },
        admission: { policy: ['invite', 'open'] },
        publishing: {
            enabled: true,
            //  the draft names and shapes, which these records are written in
            nsidPrefix: 'nexus.cyberspace.dev',
            minPostIntervalSeconds: 60,
            postLangs: ['en'],
            listing: {},
        },
    },
    contentServers: {
        web: {
            domain: 'bbs.example.com',
            http: { enabled: false, port: 8080 },
            https: { enabled: true, port: 443 },
            wsTerm: { root: 'ws-term' },
        },
    },
    loginServers: {
        ssh: { enabled: true, port: 8889 },
        telnet: { enabled: false, port: 8888 },
    },
});

const call = (fn, ...args) =>
    new Promise((resolve, reject) =>
        fn(...args, (err, result) => (err ? reject(err) : resolve(result)))
    );

describe('AT publishing (the board account)', () => {
    let previousConfigGet;
    let previousDb;
    let AtProtoOAuth;
    let Publishing;
    let saved;
    let requests;
    let revoked;
    let clock;

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        previousDb = dbModule.dbs.atproto;

        [
            '../core/web_util.js',
            '../core/atproto/oauth_client.js',
            '../core/atproto/admission/index.js',
            '../core/atproto/publishing.js',
        ].forEach(m => delete require.cache[require.resolve(m)]);
        AtProtoOAuth = require('../core/atproto/oauth_client.js');
        Publishing = require('../core/atproto/publishing.js');
        saved = Object.assign({}, AtProtoOAuth);
    });

    after(() => {
        Object.assign(AtProtoOAuth, saved);
        dbModule.dbs.atproto = previousDb;
        Publishing._setNow(() => Date.now());
        configModule._popTestConfig(previousConfigGet);
    });

    beforeEach(() => {
        testConfig = baseConfig();
        const db = new Database(':memory:');
        dbModule.initAtProtoDatabase(db);
        dbModule.dbs.atproto = db;
        Publishing._setStore(null);

        clock = Date.UTC(2026, 10, 7, 12, 0, 0);
        Publishing._setNow(() => clock);

        requests = [];
        revoked = [];
        AtProtoOAuth.boardRequest = (did, method, nsid, params, cb) => {
            requests.push({ did, method, nsid, params });
            setImmediate(() => cb(null, { uri: `at://${did}/x/1`, cid: 'c' }));
        };
        AtProtoOAuth.revokeBoard = (did, cb) => {
            revoked.push(did);
            setImmediate(() => cb(null));
        };
    });

    afterEach(() => dbModule.dbs.atproto.close());

    const Board = { did: 'did:plc:board', handle: 'board.example.com' };
    const connect = () => call(Publishing.connectBoardAccount, Board);

    describe('the listing', () => {
        it('describes the board from its config', async () => {
            await connect();
            testConfig.atProto.publishing.listing = {
                description: 'A test board',
                tags: ['retro', 'ansi'],
                rules: 'Be nice',
                howToJoin: 'Ask for an invite',
                hours: {
                    timezone: 'America/Los_Angeles',
                    weekly: [{ days: ['fri'], from: '19:00', to: '23:00', extra: 1 }],
                    note: 'Friday nights',
                },
                endpoints: [{ protocol: 'telnet', uri: 'telnet://bbs.example.com:23' }],
                sysopDid: 'did:plc:sysop',
            };
            const listing = Publishing.buildListing();
            assert.deepEqual(listing, {
                $type: 'nexus.cyberspace.dev.leaf.listing',
                name: 'Test BBS',
                description: 'A test board',
                tags: ['retro', 'ansi'],
                rules: 'Be nice',
                endpoints: [
                    { protocol: 'web', uri: 'https://bbs.example.com/_enig/ws-term/' },
                    { protocol: 'ssh', uri: 'ssh://bbs.example.com:8889' },
                    { protocol: 'telnet', uri: 'telnet://bbs.example.com:23' },
                ],
                admission: { policy: ['invite', 'open'], howToJoin: 'Ask for an invite' },
                hours: {
                    timezone: 'America/Los_Angeles',
                    weekly: [{ days: ['fri'], from: '19:00', to: '23:00' }],
                    note: 'Friday nights',
                },
                sysop: 'did:plc:sysop',
                createdAt: '2026-11-07T12:00:00.000Z',
                rating: 'general',
            });
        });

        it('carries its rating, and the self-labels for it', () => {
            const listing = testConfig.atProto.publishing.listing;
            assert.equal(Publishing.buildListing().labels, undefined, 'general: none');

            listing.rating = 'mature';
            let record = Publishing.buildListing();
            assert.equal(record.rating, 'mature');
            assert.deepEqual(record.labels, {
                $type: 'com.atproto.label.defs#selfLabels',
                values: [{ val: 'graphic-media' }, { val: 'nudity' }],
            });

            listing.rating = 'adult';
            record = Publishing.buildListing();
            assert.deepEqual(
                record.labels.values.map(v => v.val),
                ['sexual', 'porn', '!no-unauthenticated']
            );
        });

        it('cuts what the sysop writes to what the listing holds', async () => {
            await connect();
            testConfig.general.boardName = 'B'.repeat(100);
            testConfig.atProto.publishing.listing = {
                description: 'd'.repeat(600),
                tags: Array.from({ length: 12 }, (_, i) => `tag${i}`.padEnd(40, 'x')),
                rules: 'r'.repeat(2100),
                howToJoin: 'h'.repeat(400),
                endpoints: [
                    {
                        protocol: 'telnet',
                        uri: `telnet://${'x'.repeat(300)}.example.com:23`,
                    },
                    ...Array.from({ length: 20 }, (_, i) => ({
                        protocol: 'telnet',
                        uri: `telnet://bbs${i}.example.com:23`,
                    })),
                ],
                sysopDid: 'did:not a did',
            };
            const listing = Publishing.buildListing();
            assert.equal(listing.name.length, 80);
            assert.equal(listing.description.length, 500);
            assert.equal(listing.tags.length, 10);
            assert.ok(listing.tags.every(t => t.length === 32));
            assert.equal(listing.rules.length, 2000);
            assert.equal(listing.admission.howToJoin.length, 300);
            assert.equal(listing.endpoints.length, 16);
            assert.ok(
                listing.endpoints.every(e => e.uri.length <= 300),
                'a long address is left out'
            );
            assert.equal(listing.sysop, undefined);
        });

        it('keeps the hours that make sense, and none when none do', async () => {
            await connect();
            testConfig.atProto.publishing.listing = {
                hours: {
                    weekly: [
                        { days: ['fri', 'funday', 'fri'], from: '19:00', to: '23:00' },
                        { days: ['sat'], from: '7pm', to: '23:00' },
                        { days: [], from: '10:00', to: '11:00' },
                        'evenings',
                    ],
                },
            };
            assert.deepEqual(Publishing.buildListing().hours, {
                weekly: [{ days: ['fri'], from: '19:00', to: '23:00' }],
            });
            testConfig.atProto.publishing.listing = {
                hours: { weekly: [{ days: ['sat'], from: '25:00', to: '26:00' }] },
            };
            assert.equal(Publishing.buildListing().hours, undefined);
        });

        it('refuses a misspelt rating rather than listing it as all ages', () => {
            testConfig.atProto.publishing.listing.rating = 'adlt';
            assert.throws(() => Publishing.buildListing(), /rating is "adlt"/);
        });

        it('points at web sign-in when it is on', () => {
            testConfig.atProto.webSignIn = { enabled: true };
            const web = Publishing.buildListing().endpoints.find(
                e => 'web' === e.protocol
            );
            assert.equal(web.uri, 'https://bbs.example.com/_enig/signin');
        });

        it('never lists a private or loopback address', () => {
            [
                '192.168.50.233',
                '10.0.0.5',
                '127.0.0.1',
                'localhost',
                'coolbbs.hub.localhost',
                'bbs.local',
            ].forEach(domain => {
                testConfig.contentServers.web.domain = domain;
                assert.deepEqual(Publishing.buildListing().endpoints, [], domain);
            });
        });

        it('behind a hub, lists the hub address for the web only', () => {
            //  at home: the hub carries the web; SSH has no public address
            testConfig.contentServers.web.overrideUrlPrefix =
                'https://coolbbs.hub.example';
            testConfig.contentServers.web.domain = '192.168.1.20';
            testConfig.atProto.webSignIn = { enabled: true };
            assert.deepEqual(Publishing.buildListing().endpoints, [
                { protocol: 'web', uri: 'https://coolbbs.hub.example/_enig/signin' },
            ]);

            //  with its own public name too, SSH is listed there, not at the hub
            testConfig.contentServers.web.domain = 'bbs.example.com';
            assert.deepEqual(Publishing.buildListing().endpoints, [
                { protocol: 'web', uri: 'https://coolbbs.hub.example/_enig/signin' },
                { protocol: 'ssh', uri: 'ssh://bbs.example.com:8889' },
            ]);
        });

        it('lists only the given endpoints when deriving is off', () => {
            testConfig.atProto.publishing.listing = {
                deriveEndpoints: false,
                endpoints: [{ protocol: 'ssh', uri: 'ssh://elsewhere:22' }, 'junk'],
            };
            assert.deepEqual(Publishing.buildListing().endpoints, [
                { protocol: 'ssh', uri: 'ssh://elsewhere:22' },
            ]);
        });

        it('uses the configured record name prefix', () => {
            testConfig.atProto.publishing.nsidPrefix = 'nexus.cyberspace';
            assert.equal(
                Publishing.buildListing().$type,
                'nexus.cyberspace.leaf.listing'
            );
        });

        it('is published on connecting, then only when it changes', async () => {
            await connect();
            assert.equal(requests.length, 1);
            assert.equal(requests[0].nsid, 'com.atproto.repo.putRecord');
            assert.equal(requests[0].params.rkey, 'self');
            assert.equal(
                requests[0].params.collection,
                'nexus.cyberspace.dev.leaf.listing'
            );

            clock += 60 * 1000; //  createdAt stays put
            const again = await call(Publishing.publishListing, {});
            assert.equal(again.written, false);
            assert.equal(requests.length, 1);

            testConfig.atProto.publishing.listing.description = 'New description';
            assert.equal((await call(Publishing.publishListing, {})).written, true);
            assert.equal(
                (await call(Publishing.publishListing, { force: true })).written,
                true
            );
            assert.equal(requests.length, 3);
        });

        it('needs a connected account', async () => {
            await assert.rejects(call(Publishing.publishListing, {}), {
                message: /No board account/,
            });
        });
    });

    describe('the "we\'ve moved" post', () => {
        let published;

        //  the account's host: keeps the listing written, answers reads of it
        beforeEach(() => {
            published = null;
            AtProtoOAuth.boardRequest = (did, method, nsid, params, cb) => {
                requests.push({ did, method, nsid, params });
                if ('com.atproto.repo.getRecord' === nsid) {
                    return setImmediate(() =>
                        published
                            ? cb(null, { value: published })
                            : cb(
                                  Object.assign(new Error('RecordNotFound'), {
                                      status: 400,
                                  })
                              )
                    );
                }
                if ('com.atproto.repo.putRecord' === nsid) {
                    published = params.record;
                }
                setImmediate(() => cb(null, { uri: `at://${did}/x/1`, cid: 'c' }));
            };
            testConfig.atProto.publishing.triggers = { moved: { enabled: true } };
        });

        const posts = () =>
            requests.filter(r => 'com.atproto.repo.createRecord' === r.nsid);
        const moveTo = domain => {
            testConfig.contentServers.web.domain = domain;
        };

        it('posts the new addresses when the board moves', async () => {
            await connect();
            assert.equal(posts().length, 0, 'not on the first listing');

            moveTo('newhome.example.com');
            const result = await call(Publishing.publishListing, {});
            assert.equal(result.written, true);
            assert.equal(result.movedPost.uri, 'at://did:plc:board/x/1');
            const [post] = posts();
            assert.equal(
                post.params.record.text,
                'Test BBS has moved! Find it now at: https://newhome.example.com/_enig/ws-term/ ssh://newhome.example.com:8889'
            );
            assert.equal(
                post.params.record.facets.length,
                1,
                'the web address is a link'
            );
        });

        it('is quiet when other things change, or when it has no addresses left', async () => {
            await connect();
            testConfig.atProto.publishing.listing.description = 'Changed';
            await call(Publishing.publishListing, {});
            moveTo('192.168.1.20');
            await call(Publishing.publishListing, {});
            assert.equal(posts().length, 0);
        });

        it('is off unless enabled', async () => {
            testConfig.atProto.publishing.triggers.moved.enabled = false;
            await connect();
            moveTo('newhome.example.com');
            await call(Publishing.publishListing, {});
            assert.equal(posts().length, 0);
            assert.equal(
                requests.filter(r => 'com.atproto.repo.getRecord' === r.nsid).length,
                0,
                'nor reads the old listing'
            );
        });

        it("uses the sysop's message, shortened to fit", async () => {
            testConfig.atProto.publishing.triggers.moved.message =
                'Moved: {addresses} ' + 'x'.repeat(240);
            await connect();
            moveTo('newhome.example.com');
            await call(Publishing.publishListing, {});
            const { text } = posts()[0].params.record;
            assert.ok([...text].length <= 300);
            assert.match(
                text,
                /^Moved: https:\/\/newhome\.example\.com\/_enig\/ws-term\/ x/
            );
            assert.doesNotMatch(
                text,
                /ssh:/,
                'the addresses that did not fit are dropped'
            );
        });

        it('still publishes the listing when the post is refused', async () => {
            await connect();
            await call(Publishing.post, 'Just posted');
            moveTo('newhome.example.com');
            const result = await call(Publishing.publishListing, {});
            assert.equal(result.written, true);
            assert.match(result.movedPost.error, /Wait 60 seconds/);
        });
    });

    describe('status', () => {
        it('publishes the declared state, message and end', async () => {
            await connect();
            const record = await call(Publishing.setStatus, {
                state: 'maintenance',
                message: 'New hardware',
                until: '2026-12-01T20:00:00Z',
            });
            assert.deepEqual(record, {
                $type: 'nexus.cyberspace.dev.leaf.status',
                state: 'maintenance',
                message: 'New hardware',
                until: '2026-12-01T20:00:00.000Z',
                updatedAt: '2026-11-07T12:00:00.000Z',
            });
            assert.equal(requests.pop().params.rkey, 'self');
        });

        it('cuts a long message to what the status holds', async () => {
            await connect();
            const record = await call(Publishing.setStatus, {
                state: 'down',
                message: 'm'.repeat(400),
            });
            assert.equal(record.message.length, 300);
        });

        it('refuses a state or date that makes no sense', async () => {
            await connect();
            await assert.rejects(call(Publishing.setStatus, { state: 'Up Now!' }));
            await assert.rejects(call(Publishing.setStatus, { state: 'a'.repeat(25) }));
            await assert.rejects(
                call(Publishing.setStatus, { state: 'down', until: 'tomorrowish' }),
                { message: /not a date/ }
            );
        });
    });

    describe('announcements', () => {
        it('posts text, with its links made clickable by byte offsets', async () => {
            await connect();
            const text =
                'Doors night 🎮 at https://bbs.example.com/_enig/signin. See you!';
            const result = await call(Publishing.post, text);
            assert.equal(result.uri, 'at://did:plc:board/x/1');

            const { params } = requests.pop();
            assert.equal(params.collection, 'app.bsky.feed.post');
            assert.equal(params.record.text, text);
            assert.deepEqual(params.record.langs, ['en']);
            const [facet] = params.record.facets;
            const bytes = Buffer.from(text, 'utf8');
            assert.equal(
                bytes.subarray(facet.index.byteStart, facet.index.byteEnd).toString(),
                'https://bbs.example.com/_enig/signin'
            );
            assert.equal(facet.features[0].uri, 'https://bbs.example.com/_enig/signin');
        });

        it('refuses an empty or over-long post', async () => {
            await connect();
            await assert.rejects(call(Publishing.post, '   '), {
                message: /Nothing to post/,
            });
            await assert.rejects(call(Publishing.post, 'x'.repeat(301)), {
                message: /at most 300/,
            });
        });

        it('posts at most once a minute', async () => {
            await connect();
            await call(Publishing.post, 'One');
            await assert.rejects(call(Publishing.post, 'Two'), {
                message: /Wait 60 seconds/,
            });
            clock += 60 * 1000;
            await call(Publishing.post, 'Three');
        });
    });

    describe('the account', () => {
        it('is remembered, and forgotten (and revoked) on disconnecting', async () => {
            await connect();
            assert.equal(Publishing.getBoardAccount().did, Board.did);
            assert.equal(Publishing.getBoardAccount().handle, Board.handle);

            await call(Publishing.disconnectBoardAccount);
            assert.deepEqual(revoked, [Board.did]);
            assert.equal(Publishing.getBoardAccount(), null);
        });

        it('replaces the previous account when another is connected', async () => {
            await connect();
            await call(Publishing.connectBoardAccount, { did: 'did:plc:other' });
            assert.equal(Publishing.getBoardAccount().did, 'did:plc:other');
            assert.equal(Publishing.getBoardAccount().handle, undefined);
        });
    });
});
