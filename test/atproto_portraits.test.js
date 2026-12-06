'use strict';

const { strict: assert } = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const gfs = require('graceful-fs');
const os = require('os');
const paths = require('path');

const configModule = require('../core/config.js');
const loggerModule = require('../core/logger.js');
const UserProps = require('../core/user_property.js');

const call = (fn, ...args) =>
    new Promise((resolve, reject) =>
        fn(...args, (err, result) => (err ? reject(err) : resolve(result)))
    );
const sha = body => crypto.createHash('sha256').update(body).digest('hex');

//  a SAUCE record (00), as an art program writes it after the art
function sauce({ title = '', author = '', group = '' }, artSize) {
    const field = (text, len) =>
        Buffer.from(text.padEnd(len, ' ').slice(0, len), 'latin1');
    const tail = Buffer.alloc(4 + 1 + 1 + 8 + 1 + 1 + 22);
    tail.writeUInt32LE(artSize, 0);
    tail.writeInt8(1, 4); //  Character
    tail.writeInt8(1, 5); //  ANSi
    tail.writeUInt16LE(80, 6);
    tail.writeUInt16LE(25, 8);
    return Buffer.concat([
        Buffer.from([0x1a]),
        Buffer.from('SAUCE00', 'latin1'),
        field(title, 35),
        field(author, 20),
        field(group, 20),
        field('20261206', 8),
        tail,
    ]);
}

//  a PNG's signature and IHDR, which is all the board looks at
function png(width, height, padTo = 64) {
    const body = Buffer.alloc(padTo);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(body, 0);
    body.writeUInt32BE(13, 8);
    body.write('IHDR', 12, 'latin1');
    body.writeUInt32BE(width, 16);
    body.writeUInt32BE(height, 20);
    return body;
}

function fakeUser(userId, username, props = {}) {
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
        persistProperty: (name, value, cb) => {
            properties[name] = value;
            setImmediate(cb, null);
        },
        persistProperties: (values, cb) => {
            Object.assign(properties, values);
            setImmediate(cb, null);
        },
        removeProperty: (name, cb) => {
            delete properties[name];
            setImmediate(cb, null);
        },
        removeProperties: (names, cb) => {
            names.forEach(n => delete properties[n]);
            setImmediate(cb, null);
        },
    };
}

describe("Members' portraits for the hub", () => {
    //  loaded afresh here, against the stand-in config
    const Modules = [
        '../core/atproto/portraits.js',
        '../core/atproto/hub_presence.js',
        '../core/atproto/oauth_client.js',
        '../core/atproto/splash.js',
        '../core/web_util.js',
        '../core/browser_handoff.js',
        '../core/servers/content/web_handlers/atproto.js',
    ];
    let previousConfigGet;
    let previousLog;
    let Portraits;
    let HubPresence;
    let testConfig;
    let root;
    let users;
    let online;
    let warnings;

    const Neon = Buffer.concat([
        Buffer.from('\x1b[1;35m(o_o)\x1b[0m\r\n', 'latin1'),
        sauce({ title: 'Neon jacket', author: 'ana', group: 'Blocktronics' }, 22),
    ]);
    const Plain = Buffer.from('\x1b[36m[^_^]\x1b[0m\r\n', 'latin1');
    const Picture = png(256, 256);

    const write = (name, body) => {
        const full = paths.join(root, ...name.split('/'));
        fs.mkdirSync(paths.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
        return full;
    };

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        //  the modules keep the log they find when loaded: this one, which
        //  keeps each test's warnings
        previousLog = loggerModule.log;
        const quiet = () => {};
        loggerModule.log = {
            warn: (fields, message) => warnings.push({ fields, message }),
            info: quiet,
            debug: quiet,
            trace: quiet,
            error: quiet,
            child() {
                return this;
            },
        };
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        Portraits = require('../core/atproto/portraits.js');
        HubPresence = require('../core/atproto/hub_presence.js');
        HubPresence._setDeps({
            userIdsShown: cb => setImmediate(cb, null, Object.keys(users).map(Number)),
            loadUser: (userId, cb) => setImmediate(cb, null, users[userId]),
            onlineUserIds: () => online,
        });
    });

    after(() => {
        loggerModule.log = previousLog;
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        configModule._popTestConfig(previousConfigGet);
    });

    beforeEach(() => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-portraits-'));
        testConfig = {
            debug: { assertsEnabled: false },
            atProto: {
                enabled: true,
                oauth: { clientMode: 'loopback' },
                hub: {
                    url: 'https://hub.example.net/',
                    name: 'CoolBBS',
                    token: 'hub_secret',
                    presence: { enabled: true, includeLocalUsers: true },
                    portraits: { enabled: true, path: root },
                },
            },
            contentServers: {
                web: {
                    domain: 'bbs.example',
                    http: { enabled: true, port: 8080 },
                    https: { enabled: false },
                    rateLimits: {},
                },
            },
        };
        users = {};
        online = [];
        warnings = [];
        Portraits._reset();
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    const report = () =>
        call(HubPresence.buildReport, HubPresence.hubSettings().settings);

    describe('the report', () => {
        it("claims a member's ANSI portrait, credited from its SAUCE", async () => {
            write('neon.ans', Neon);
            users[1] = fakeUser(1, 'ana', {
                [UserProps.AtProtoDid]: 'did:plc:ana',
                [UserProps.AtProtoHubPortrait]: 'neon.ans',
            });
            online = [1];
            const { members } = await report();
            assert.deepEqual(members, [
                {
                    did: 'did:plc:ana',
                    name: 'ana',
                    memberSince: '2026-01-02T03:04:05.000Z',
                    online: true,
                    assets: [
                        {
                            slot: 'portrait',
                            available: 'always',
                            description: { short: 'Neon jacket' },
                            credit: { author: 'ana', group: 'Blocktronics' },
                            versions: [
                                {
                                    form: 'ansi',
                                    sha256: sha(Neon),
                                    size: Neon.length,
                                    mediaType: 'text/x-ansi',
                                },
                            ],
                        },
                    ],
                },
            ]);
        });

        it('names art with no SAUCE by its file, with no credit; members by user name too', async () => {
            write('Smiley Face.asc', Plain);
            users[2] = fakeUser(2, 'bob', {
                [UserProps.AtProtoHubPortrait]: 'Smiley Face.asc',
            });
            const { members } = await report();
            assert.equal(members[0].user, 'bob');
            assert.deepEqual(members[0].assets, [
                {
                    slot: 'portrait',
                    available: 'always',
                    description: { short: 'Smiley Face' },
                    versions: [
                        {
                            form: 'ansi',
                            sha256: sha(Plain),
                            size: Plain.length,
                            mediaType: 'text/x-ansi',
                        },
                    ],
                },
            ]);
        });

        it('claims a PNG as an image', async () => {
            write('face.png', Picture);
            users[1] = fakeUser(1, 'ana', { [UserProps.AtProtoHubPortrait]: 'face.png' });
            const { members } = await report();
            assert.deepEqual(members[0].assets[0].versions, [
                {
                    form: 'image',
                    sha256: sha(Picture),
                    size: Picture.length,
                    mediaType: 'image/png',
                },
            ]);
            assert.deepEqual(members[0].assets[0].description, { short: 'face' });
        });

        it('says "on-leaf" for a portrait offered only while they are on, online or not', async () => {
            write('neon.ans', Neon);
            users[1] = fakeUser(1, 'ana', {
                [UserProps.AtProtoHubPortrait]: 'neon.ans',
                [UserProps.AtProtoHubPortraitAvailable]: 'on-leaf',
            });
            const { members } = await report();
            assert.equal(members[0].online, false);
            assert.equal(members[0].assets[0].available, 'on-leaf');
        });

        it('leaves the claim out when portraits are off', async () => {
            write('neon.ans', Neon);
            users[1] = fakeUser(1, 'ana', { [UserProps.AtProtoHubPortrait]: 'neon.ans' });
            testConfig.atProto.hub.portraits.enabled = false;
            const { members } = await report();
            assert.equal(members.length, 1);
            assert.equal('assets' in members[0], false);
        });

        it('leaves out a missing file, and logs it once', async () => {
            users[1] = fakeUser(1, 'ana', { [UserProps.AtProtoHubPortrait]: 'gone.ans' });
            for (let i = 0; i < 3; ++i) {
                const { members } = await report();
                assert.equal(members.length, 1, 'the member is still reported');
                assert.equal('assets' in members[0], false);
            }
            assert.equal(warnings.length, 1);
            assert.equal(warnings[0].fields.portrait, 'gone.ans');
            assert.equal(warnings[0].fields.reason, 'no such file');
        });

        it('leaves out files over the limits', async () => {
            write('huge.ans', Buffer.alloc(Portraits.MaxAnsiBytes + 1, 0x41));
            write('heavy.png', png(64, 64, Portraits.MaxPngBytes + 1));
            write('wide.png', png(513, 100));
            write('fake.png', Buffer.from('not a png at all, really not', 'latin1'));
            const names = ['huge.ans', 'heavy.png', 'wide.png', 'fake.png'];
            names.forEach((name, i) => {
                users[i + 1] = fakeUser(i + 1, `u${i}`, {
                    [UserProps.AtProtoHubPortrait]: name,
                });
            });
            const { members } = await report();
            assert.equal(members.length, 4);
            members.forEach(m => assert.equal('assets' in m, false));
            assert.deepEqual(
                warnings.map(w => w.fields.portrait).sort(),
                names.slice().sort()
            );
            const reasons = warnings.map(w => w.fields.reason).join(' | ');
            assert.match(reasons, /at most 65536 for ANSI art/);
            assert.match(reasons, /513x100 pixels/);
            assert.match(reasons, /not a PNG/);
        });

        it('never names a file outside the gallery', async () => {
            write('neon.ans', Neon);
            write('sub/neon.ans', Neon);
            for (const name of ['../neon.ans', 'sub/neon.ans', 'members/../neon.ans']) {
                assert.equal(Portraits.isGalleryName(name), false, name);
            }
            users[1] = fakeUser(1, 'ana', {
                [UserProps.AtProtoHubPortrait]: '../neon.ans',
            });
            const { members } = await report();
            assert.equal('assets' in members[0], false);
        });

        it("doesn't read a file again until it changes", async () => {
            const full = write('neon.ans', Neon);
            users[1] = fakeUser(1, 'ana', { [UserProps.AtProtoHubPortrait]: 'neon.ans' });
            const readFile = gfs.readFile;
            let reads = 0;
            gfs.readFile = (...args) => {
                ++reads;
                return readFile(...args);
            };
            try {
                await report();
                await report();
                assert.equal(reads, 1);
                fs.writeFileSync(full, Plain);
                const later = new Date(Date.now() + 5000);
                fs.utimesSync(full, later, later);
                const { members } = await report();
                assert.equal(reads, 2);
                assert.equal(members[0].assets[0].versions[0].sha256, sha(Plain));
            } finally {
                gfs.readFile = readFile;
            }
        });
    });

    describe("the member's pick", () => {
        it('lists the gallery, and a members/ file only for its member', async () => {
            write('b.ans', Plain);
            write('A.png', Picture);
            write('notes.txt', 'x');
            write('members/ana-1.ans', Neon);
            const ana = fakeUser(1, 'ana', {
                [UserProps.AtProtoHubPortrait]: 'members/ana-1.ans',
            });
            const bob = fakeUser(2, 'bob');
            const names = list => list.map(c => c.name);
            assert.deepEqual(names(await new Promise(r => Portraits.choices(ana, r))), [
                'members/ana-1.ans',
                'A.png',
                'b.ans',
            ]);
            assert.deepEqual(names(await new Promise(r => Portraits.choices(bob, r))), [
                'A.png',
                'b.ans',
            ]);
        });

        it('sets and clears the pick, and its availability', async () => {
            const ana = fakeUser(1, 'ana');
            await call(Portraits.setPortrait, ana, 'neon.ans', 'on-leaf');
            assert.equal(Portraits.portraitOf(ana), 'neon.ans');
            assert.equal(Portraits.availableOf(ana), 'on-leaf');
            await call(Portraits.setPortrait, ana, 'neon.ans', 'always');
            assert.equal(Portraits.availableOf(ana), 'always');
            await call(Portraits.setPortrait, ana, null, null);
            assert.equal(Portraits.portraitOf(ana), null);
            assert.equal(
                ana.properties[UserProps.AtProtoHubPortraitAvailable],
                undefined
            );
            await assert.rejects(call(Portraits.setPortrait, ana, '../x.ans', 'always'));
        });
    });

    describe("the sysop's portraits (oputil.js atproto portrait)", () => {
        it('copies a file into members/, named by the user and its hash, and gives it', async () => {
            const elsewhere = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-art-'));
            try {
                const source = paths.join(elsewhere, 'For Ana.ANS');
                fs.writeFileSync(source, Neon);
                const ana = fakeUser(1, 'Ana Smith');
                const info = await call(Portraits.copyIn, ana, source, 'on-leaf');
                const name = `members/ana_smith-${sha(Neon).slice(0, 12)}.ans`;
                assert.equal(info.name, name);
                assert.deepEqual(fs.readFileSync(paths.join(root, name)), Neon);
                assert.equal(Portraits.portraitOf(ana), name);
                assert.equal(Portraits.availableOf(ana), 'on-leaf');

                //  again: the same name, nothing else
                await call(Portraits.copyIn, ana, source, 'always');
                assert.deepEqual(fs.readdirSync(paths.join(root, 'members')), [
                    paths.basename(name),
                ]);

                fs.writeFileSync(source, Buffer.alloc(Portraits.MaxAnsiBytes + 1, 0x41));
                await assert.rejects(
                    call(Portraits.copyIn, ana, source, 'always'),
                    /65536/
                );
                assert.equal(Portraits.portraitOf(ana), name, 'unchanged');
            } finally {
                fs.rmSync(elsewhere, { recursive: true, force: true });
            }
        });
    });

    describe('serving', () => {
        it('finds gallery files by hash, with their type', async () => {
            write('neon.ans', Neon);
            write('members/ana-1.png', Picture);
            const ansi = await new Promise(r => Portraits.lookup(sha(Neon), r));
            assert.deepEqual(ansi, { body: Neon, mediaType: 'text/x-ansi' });
            const image = await new Promise(r => Portraits.lookup(sha(Picture), r));
            assert.deepEqual(image, { body: Picture, mediaType: 'image/png' });
            assert.equal(await new Promise(r => Portraits.lookup(sha(Plain), r)), null);
            testConfig.atProto.hub.portraits.enabled = false;
            assert.equal(await new Promise(r => Portraits.lookup(sha(Neon), r)), null);
        });

        it('serves them at /assets/<sha256> on the board', async () => {
            write('face.png', Picture);
            const Handler = require('../core/servers/content/web_handlers/atproto.js');
            const routes = [];
            const webServer = {
                isEnabled: () => true,
                addRoute: route => routes.push(route) && true,
                checkRateLimit: () => true,
                ok(resp, body, headers) {
                    resp.writeHead(200, headers);
                    resp.end(body);
                },
                fileNotFound(resp) {
                    resp.writeHead(404, {});
                    resp.end('');
                },
            };
            const BrowserHandoff = require('../core/browser_handoff.js');
            BrowserHandoff._setWebServerGetter(() => webServer);
            const inst = new Handler.getModule();
            await call(inst.init.bind(inst), webServer);
            BrowserHandoff._reset();
            const route = routes.find(r => r.path.test(`/assets/${sha(Picture)}`));
            assert.ok(route, 'the route is added with portraits on, publishing off');
            const get = url =>
                new Promise(resolve => {
                    const resp = {
                        headers: {},
                        writeHead(code, headers) {
                            resp.statusCode = code;
                            Object.assign(resp.headers, headers);
                        },
                        end(body) {
                            resp.body = body;
                            resolve(resp);
                        },
                    };
                    route.handler({ method: 'GET', url }, resp);
                });
            const found = await get(`/assets/${sha(Picture)}`);
            assert.equal(found.statusCode, 200);
            assert.equal(found.headers['Content-Type'], 'image/png');
            assert.deepEqual(found.body, Picture);
            const missing = await get(`/assets/${sha(Neon)}`);
            assert.equal(missing.statusCode, 404);
        });
    });
});
