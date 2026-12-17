'use strict';

const _ = require('lodash');
const { strict: assert } = require('assert');

const configModule = require('../core/config.js');
const UserProps = require('../core/user_property.js');

let testConfig;
const baseConfig = () => ({
    debug: { assertsEnabled: false },
    atProto: {
        enabled: true,
        hub: {
            url: 'https://hub.example.net/',
            name: 'CoolBBS',
            token: 'hub_secret',
            presence: { enabled: true, includeLocalUsers: false },
        },
    },
});

const call = (fn, ...args) =>
    new Promise((resolve, reject) =>
        fn(...args, (err, result) => (err ? reject(err) : resolve(result)))
    );

//  a user as the report reads it
function fakeUser(userId, username, props = {}, groups = []) {
    const properties = Object.assign(
        {
            [UserProps.AccountStatus]: '2',
            [UserProps.AccountCreated]: '2026-01-02T03:04:05.000Z',
            [UserProps.AtProtoHubPresence]: '1',
        },
        props
    );
    return {
        userId,
        username,
        properties,
        getProperty: name => properties[name],
        isSysOp: () => false,
        isGroupMember: g => groups.includes(g),
        persistProperty: (name, value, cb) => {
            properties[name] = value;
            setImmediate(cb, null);
        },
        removeProperty: (name, cb) => {
            delete properties[name];
            setImmediate(cb, null);
        },
    };
}

describe('Presence reports to the hub', () => {
    let previousConfigGet;
    let HubPresence;
    let users;
    let online;

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        delete require.cache[require.resolve('../core/atproto/hub_presence.js')];
        HubPresence = require('../core/atproto/hub_presence.js');
        HubPresence._setDeps({
            userIdsShown: cb => setImmediate(cb, null, Object.keys(users).map(Number)),
            loadUser: (userId, cb) => setImmediate(cb, null, users[userId]),
            onlineUserIds: () => online,
        });
    });

    after(() => configModule._popTestConfig(previousConfigGet));

    beforeEach(() => {
        testConfig = baseConfig();
        users = {};
        online = [];
    });

    const settings = () => HubPresence.hubSettings().settings;

    describe('settings', () => {
        it('are on only with AT support and presence both on', () => {
            assert.equal(HubPresence.isEnabled(), true);
            testConfig.atProto.hub.presence.enabled = false;
            assert.equal(HubPresence.isEnabled(), false);
            testConfig.atProto.hub.presence.enabled = true;
            testConfig.atProto.enabled = false;
            assert.equal(HubPresence.isEnabled(), false);
        });

        it('give the report address, and the name in lower case', () => {
            assert.deepEqual(settings(), {
                origin: 'https://hub.example.net',
                reportUrl:
                    'https://hub.example.net/xrpc/nexus.cyberspace.board.reportPresence',
                name: 'coolbbs',
                token: 'hub_secret',
                includeLocalUsers: false,
            });
        });

        it('send the token only over https, or to this machine', () => {
            testConfig.atProto.hub.url = 'http://hub.example.net';
            assert.equal(settings(), null);
            assert.match(HubPresence.hubSettings().reason, /https/);
            testConfig.atProto.hub.url = 'http://127.0.0.1:7210';
            assert.equal(
                settings().reportUrl,
                'http://127.0.0.1:7210/xrpc/nexus.cyberspace.board.reportPresence'
            );
        });

        it('say what is missing', () => {
            testConfig.atProto.hub.token = '';
            assert.match(HubPresence.hubSettings().reason, /token/);
            testConfig.atProto.hub.name = '';
            assert.match(HubPresence.hubSettings().reason, /name/);
            testConfig.atProto.hub.url = 'not a url';
            testConfig.atProto.hub.name = 'x';
            testConfig.atProto.hub.token = 'y';
            assert.match(HubPresence.hubSettings().reason, /not a URL/);
        });
    });

    describe('the report', () => {
        it('lists members who chose to be shown, by DID, and who is on', async () => {
            users = {
                1: fakeUser(1, 'alice', { [UserProps.AtProtoDid]: 'did:plc:alice' }),
                2: fakeUser(2, 'bob', { [UserProps.AtProtoDid]: 'did:plc:bob' }),
            };
            online = [1, 7];
            const report = await call(HubPresence.buildReport, settings());
            assert.deepEqual(report, {
                bbs: 'coolbbs',
                members: [
                    {
                        did: 'did:plc:alice',
                        name: 'alice',
                        memberSince: '2026-01-02T03:04:05.000Z',
                        online: true,
                    },
                    {
                        did: 'did:plc:bob',
                        name: 'bob',
                        memberSince: '2026-01-02T03:04:05.000Z',
                        online: false,
                    },
                ],
            });
        });

        it("marks its sysops with an AT account, for the say over its rooms (the hub's build_voice.md §2f part 6)", async () => {
            users = {
                1: fakeUser(1, 'alice', { [UserProps.AtProtoDid]: 'did:plc:alice' }, [
                    'users',
                    'sysops',
                ]),
                2: fakeUser(2, 'bob', {}, ['sysops']),
            };
            online = [];
            _.set(testConfig, 'atProto.hub.presence.includeLocalUsers', true);
            const report = await call(HubPresence.buildReport, settings());
            assert.equal(report.members.find(m => 'did:plc:alice' === m.did).sysop, true);
            assert.equal(
                report.members.find(m => 'bob' === m.user).sysop,
                undefined,
                'not without an AT account'
            );
            _.unset(testConfig, 'atProto.hub.presence.includeLocalUsers');
        });

        it('says the board takes sign-on from the hub, when the sysop turned it on', async () => {
            assert.equal(
                (await call(HubPresence.buildReport, settings())).signOn,
                undefined
            );
            testConfig.atProto.hub.signOn = true;
            assert.equal((await call(HubPresence.buildReport, settings())).signOn, true);
        });

        it('leaves out the withheld, inactive accounts, and anyone not choosing it', async () => {
            const did = n => ({ [UserProps.AtProtoDid]: `did:plc:${n}` });
            users = {
                1: fakeUser(
                    1,
                    'withheld',
                    Object.assign(did('a'), { [UserProps.AtProtoHubWithheld]: '1' })
                ),
                2: fakeUser(
                    2,
                    'inactive',
                    Object.assign(did('b'), { [UserProps.AccountStatus]: '1' })
                ),
                3: fakeUser(
                    3,
                    'locked',
                    Object.assign(did('c'), { [UserProps.AccountStatus]: '3' })
                ),
                4: fakeUser(
                    4,
                    'notshown',
                    Object.assign(did('d'), { [UserProps.AtProtoHubPresence]: '0' })
                ),
            };
            const report = await call(HubPresence.buildReport, settings());
            assert.deepEqual(report.members, []);
        });

        it('includes members with no AT account only when the sysop allows it', async () => {
            users = { 5: fakeUser(5, 'Carol') };
            online = [5];
            assert.deepEqual(
                (await call(HubPresence.buildReport, settings())).members,
                []
            );
            testConfig.atProto.hub.presence.includeLocalUsers = true;
            assert.deepEqual((await call(HubPresence.buildReport, settings())).members, [
                {
                    user: 'Carol',
                    name: 'Carol',
                    memberSince: '2026-01-02T03:04:05.000Z',
                    online: true,
                },
            ]);
        });
    });

    describe('sending', () => {
        let sent;
        beforeEach(() => {
            sent = [];
        });
        const reply = (status, body) => (url, init) => {
            sent.push({ url, init });
            return Promise.resolve({
                ok: status < 300,
                status,
                text: () => Promise.resolve(JSON.stringify(body)),
            });
        };

        it('posts the report with the token, following no redirects', async () => {
            HubPresence._setFetch(reply(200, { ok: true }));
            await call(HubPresence.sendReport, settings(), {
                bbs: 'coolbbs',
                members: [],
            });
            assert.equal(
                sent[0].url,
                'https://hub.example.net/xrpc/nexus.cyberspace.board.reportPresence'
            );
            assert.equal(sent[0].init.method, 'POST');
            assert.equal(sent[0].init.headers.Authorization, 'Bearer hub_secret');
            //  the board protocol's version it speaks
            assert.equal(sent[0].init.headers['Cyberspace-Protocol'], 'board=1.3');
            assert.equal(sent[0].init.redirect, 'error');
            assert.deepEqual(JSON.parse(sent[0].init.body), {
                bbs: 'coolbbs',
                members: [],
            });
        });

        it("passes on the hub's words for refusing, by an XRPC name's error too", async () => {
            HubPresence._setFetch(
                reply(400, {
                    error: 'UnsupportedProtocol',
                    message: 'This hub speaks board 2.x',
                })
            );
            const err = await new Promise(resolve =>
                HubPresence.sendReport(settings(), { bbs: 'coolbbs', members: [] }, e =>
                    resolve(e)
                )
            );
            assert.match(err.message, /This hub speaks board 2.x/);
        });

        it('logs each member the hub refused, once while why stays the same', () => {
            const Log = require('../core/logger.js').log;
            const warned = [];
            const before = Log.warn;
            Log.warn = (obj, msg) => warned.push([obj, msg]);
            try {
                const refused = why => ({
                    ok: true,
                    members: 0,
                    active: [],
                    refused: [{ member: 'bob', why }],
                });
                HubPresence.recordAnswer(refused('a name is 1 to 64 characters'));
                HubPresence.recordAnswer(refused('a name is 1 to 64 characters'));
                assert.equal(warned.length, 1);
                HubPresence.recordAnswer(refused('appears twice'));
                assert.equal(warned.length, 2);
                HubPresence.recordAnswer({ ok: true, members: 1, active: [] });
                HubPresence.recordAnswer(refused('appears twice'));
                assert.equal(warned.length, 3, 'refused again after being taken');
            } finally {
                Log.warn = before;
            }
        });

        it("passes on the hub's reason for refusing", async () => {
            HubPresence._setFetch(reply(401, { error: 'Not a BBS on this hub' }));
            await assert.rejects(
                call(HubPresence.sendReport, settings(), { bbs: 'coolbbs', members: [] }),
                /refused the report \(401\): Not a BBS on this hub/
            );
        });
    });

    describe('busy on the hub (F20)', () => {
        const Did = 'did:plc:alice';
        const T = Date.parse('2026-11-23T12:00:00.000Z');
        const alice = () => fakeUser(1, 'alice', { [UserProps.AtProtoDid]: Did });

        it("passes on the hub's answer to a report", async () => {
            HubPresence._setFetch(() =>
                Promise.resolve({
                    ok: true,
                    status: 200,
                    text: () =>
                        Promise.resolve(
                            JSON.stringify({
                                ok: true,
                                members: 1,
                                active: [{ did: Did }],
                            })
                        ),
                })
            );
            const answer = await call(HubPresence.sendReport, settings(), {
                bbs: 'coolbbs',
                members: [],
            });
            assert.deepEqual(answer.active, [{ did: Did }]);
        });

        it('knows which members the hub says are busy there, until it goes stale', () => {
            HubPresence.recordAnswer(
                {
                    active: [
                        { did: Did, activeAt: new Date(T - 60000).toISOString() },
                        { did: 'did:plc:bob', activeAt: 'not a time' },
                        { activeAt: new Date(T).toISOString() },
                    ],
                },
                T
            );
            assert.equal(HubPresence.hubActiveAt(alice(), T), T - 60000);
            assert.equal(HubPresence.hubActiveAt(fakeUser(2, 'bob'), T), null);
            assert.equal(
                HubPresence.hubActiveAt(
                    fakeUser(3, 'carol', { [UserProps.AtProtoDid]: 'did:plc:bob' }),
                    T
                ),
                null
            );
            //  reports stopped reaching the hub: forget it
            assert.equal(HubPresence.hubActiveAt(alice(), T + 4 * 60 * 1000), null);
            //  presence reports turned off: nothing from the hub counts
            testConfig.atProto.hub.presence.enabled = false;
            assert.equal(HubPresence.hubActiveAt(alice(), T), null);
        });

        it('takes no time from the future, and forgets members no longer listed', () => {
            HubPresence.recordAnswer(
                { active: [{ did: Did, activeAt: new Date(T + 3600000).toISOString() }] },
                T
            );
            assert.equal(HubPresence.hubActiveAt(alice(), T), T);
            HubPresence.recordAnswer({ ok: true, members: 1, active: [] }, T);
            assert.equal(HubPresence.hubActiveAt(alice(), T), null);
            //  an older hub that sends no list
            HubPresence.recordAnswer(null, T);
            assert.equal(HubPresence.hubActiveAt(alice(), T), null);
        });

        it('gives busy members 30 minutes by default, or as set, or none', () => {
            assert.equal(HubPresence.hubIdleSeconds(), 30 * 60);
            testConfig.atProto.hub.presence.hubIdleMinutes = 45;
            assert.equal(HubPresence.hubIdleSeconds(), 45 * 60);
            testConfig.atProto.hub.presence.hubIdleMinutes = 0;
            assert.equal(HubPresence.hubIdleSeconds(), 0);
        });

        it('keeps a member on while their last action, here or there, is recent enough', () => {
            const minute = 60 * 1000;
            const busy = (lastActivityMs, hubActiveMs, hubIdleSecs = 30 * 60) =>
                HubPresence.isBusyOnHub({
                    lastActivityMs,
                    hubActiveMs,
                    idleLogoutSeconds: 6 * 60,
                    hubIdleSecs,
                    nowMs: T,
                });
            //  idle here for 7 minutes, but spoke on the hub a minute ago
            assert.equal(busy(T - 7 * minute, T - minute), true);
            //  on the hub, quiet for 29 minutes: still on
            assert.equal(busy(T - 40 * minute, T - 29 * minute), true);
            //  quiet everywhere for 31 minutes: logged off
            assert.equal(busy(T - 40 * minute, T - 31 * minute), false);
            //  not on the hub at all
            assert.equal(busy(T - 7 * minute, null), false);
            //  turned off
            assert.equal(busy(T - 7 * minute, T - minute, 0), false);
        });
    });

    describe("a member's setting, and the sysop's", () => {
        it('are off until turned on', async () => {
            const user = fakeUser(1, 'alice', {
                [UserProps.AtProtoHubPresence]: undefined,
            });
            assert.equal(HubPresence.isShown(user), false);
            await call(HubPresence.setShown, user, true);
            assert.equal(HubPresence.isShown(user), true);
            await call(HubPresence.setShown, user, false);
            assert.equal(HubPresence.isShown(user), false);

            assert.equal(HubPresence.isWithheld(user), false);
            await call(HubPresence.setWithheld, user, true);
            assert.equal(HubPresence.isWithheld(user), true);
            await call(HubPresence.setWithheld, user, false);
            assert.equal(HubPresence.isWithheld(user), false);
        });
    });
});
