'use strict';

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const configModule = require('../core/config.js');
const dbModule = require('../core/database.js');

const call = (fn, ...args) =>
    new Promise((resolve, reject) =>
        fn(...args, (err, result) => (err ? reject(err) : resolve(result)))
    );
const sha = body => crypto.createHash('sha256').update(body).digest('hex');

describe("AT publishing: the board's manifest", () => {
    const Modules = [
        '../core/web_util.js',
        '../core/atproto/oauth_client.js',
        '../core/atproto/admission/index.js',
        '../core/atproto/splash.js',
        '../core/atproto/publishing.js',
        '../core/atproto/assets.js',
        '../core/atproto/objects.js',
        '../core/atproto/places.js',
        '../core/atproto/looks.js',
        '../core/atproto/manifest.js',
    ];
    const ManifestType = 'nexus.cyberspace.dev.leaf.manifest';
    const Item = 'nexus.cyberspace.dev.asset.item';
    let previousConfigGet;
    let previousDb;
    let AtProtoOAuth;
    let Publishing;
    let Manifest, Looks;
    let Const;
    let saved;
    let testConfig;
    let root;
    let repo;
    let writes;

    const Skull = Buffer.from('\x1b[1;32mSKULL\x1b[0m\r\n', 'latin1');
    const Logo = Buffer.from('\x1b[1;35mLOGO\x1b[0m\r\n', 'latin1');
    const write = (dir, name, body) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(paths.join(dir, name), body);
    };
    const grant = scope =>
        dbModule.dbs.atproto
            .prepare(
                'REPLACE INTO oauth_board_session (did, session_json, updated_timestamp) VALUES (?, ?, 1)'
            )
            .run(
                'did:plc:board',
                JSON.stringify({ tokenSet: { scope, access_token: 'secret' } })
            );
    const file = (body, path, mediaType = 'text/x-ansi') => ({
        sha256: sha(body),
        size: body.length,
        mediaType,
        body,
        path,
    });

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        previousDb = dbModule.dbs.atproto;
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        AtProtoOAuth = require('../core/atproto/oauth_client.js');
        Publishing = require('../core/atproto/publishing.js');
        Manifest = require('../core/atproto/manifest.js');
        Looks = require('../core/atproto/looks.js');
        Const = require('../core/atproto/const.js');
        saved = Object.assign({}, AtProtoOAuth);
    });

    after(() => {
        Object.assign(AtProtoOAuth, saved);
        dbModule.dbs.atproto = previousDb;
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        configModule._popTestConfig(previousConfigGet);
    });

    beforeEach(async () => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-manifest-'));
        testConfig = {
            debug: { assertsEnabled: false },
            general: { boardName: 'Cool BBS' },
            paths: {
                themes: paths.join(root, 'themes'),
                art: paths.join(root, 'general'),
            },
            theme: { default: 'mytheme', preLogin: 'mytheme' },
            atProto: {
                enabled: true,
                oauth: { clientMode: 'loopback' },
                admission: { policy: ['open'] },
                publishing: {
                    enabled: true,
                    nsidPrefix: 'nexus.cyberspace.dev',
                    listing: {},
                    assets: [],
                    objects: [],
                    places: [],
                },
            },
            contentServers: {
                web: { domain: 'bbs.example.com', https: { enabled: true, port: 443 } },
            },
            loginServers: {},
        };
        const db = new Database(':memory:');
        dbModule.initAtProtoDatabase(db);
        dbModule.dbs.atproto = db;
        Publishing._setStore(null);
        Manifest._reset();
        repo = {};
        writes = [];
        AtProtoOAuth.boardUploadBlob = (did, body, mediaType, cb) =>
            setImmediate(() =>
                cb(null, {
                    $type: 'blob',
                    ref: { $link: `cid-${sha(body).slice(0, 8)}` },
                    mimeType: mediaType,
                    size: body.length,
                })
            );
        AtProtoOAuth.boardRequest = (did, method, nsid, params, cb) => {
            const at = (collection, rkey) => `at://${did}/${collection}/${rkey}`;
            setImmediate(() => {
                if ('com.atproto.repo.listRecords' === nsid) {
                    const records = Object.entries(repo[params.collection] || {}).map(
                        ([rkey, r]) => ({
                            uri: at(params.collection, rkey),
                            cid: 'c',
                            value: r,
                        })
                    );
                    return cb(null, { records });
                }
                if ('com.atproto.repo.getRecord' === nsid) {
                    const value = (repo[params.collection] || {})[params.rkey];
                    return value
                        ? cb(null, { uri: at(params.collection, params.rkey), value })
                        : cb(new Error('RecordNotFound'));
                }
                if ('com.atproto.repo.putRecord' === nsid) {
                    writes.push(params.collection);
                    (repo[params.collection] = repo[params.collection] || {})[
                        params.rkey
                    ] = params.record;
                    return cb(null, {
                        uri: at(params.collection, params.rkey),
                        cid: 'c',
                    });
                }
                if ('com.atproto.repo.deleteRecord' === nsid) {
                    delete (repo[params.collection] || {})[params.rkey];
                    return cb(null, {});
                }
                return cb(null, {});
            });
        };
        await call(Publishing.connectBoardAccount, {
            did: 'did:plc:board',
            handle: 'board.example',
        });
    });

    afterEach(() => {
        dbModule.dbs.atproto.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('lists each piece by its files: a model and its picture, a program and its sources, art', () => {
        const model = file(Buffer.from('glb'), '/m.glb', 'model/gltf-binary');
        const picture = file(Buffer.from('png'), '/m.png', 'image/png');
        const program = file(Buffer.from('wasm'), '/p.wasm', 'application/wasm');
        const source = file(Buffer.from('src'), '/p.ts', 'text/plain');
        const art = file(Skull, '/skull.ans');
        const entries = Manifest.entriesOf(
            [
                { piece: { model: 'm.glb' }, file: model, image: picture },
                { piece: { program: 'p.wasm' }, file: program, sources: [source] },
                { piece: { art: 'SKULL' }, file: art },
                null,
            ],
            'did:plc:board',
            Item
        );
        assert.deepEqual(
            entries.map(e => [e.kind, e.sha256, e.for]),
            [
                ['model', model.sha256, `at://did:plc:board/${Item}/${model.sha256}`],
                ['picture', picture.sha256, `at://did:plc:board/${Item}/${model.sha256}`],
                [
                    'program',
                    program.sha256,
                    `at://did:plc:board/${Item}/${program.sha256}`,
                ],
                ['source', source.sha256, `at://did:plc:board/${Item}/${program.sha256}`],
                ['ansi', art.sha256, `at://did:plc:board/${Item}/${art.sha256}`],
            ]
        );
    });

    it('the record: each file once, at most 500, with the protocols spoken and the total', () => {
        const a = file(Skull, '/a');
        const b = file(Logo, '/b');
        const record = Manifest.buildManifest(
            [
                { ...a, kind: 'ansi', for: 'splash' },
                { ...a, kind: 'ansi', for: 'emblem' },
                { ...b, kind: 'ansi' },
            ],
            testConfig,
            new Date('2026-12-07T12:00:00Z')
        );
        assert.equal(record.$type, ManifestType);
        assert.deepEqual(record.protocols, [
            { name: 'board', version: '1.4' },
            { name: 'leaf', version: '1.3' },
        ]);
        assert.deepEqual(record.files, [
            {
                sha256: a.sha256,
                size: a.size,
                kind: 'ansi',
                mediaType: 'text/x-ansi',
                for: 'splash',
            },
            { sha256: b.sha256, size: b.size, kind: 'ansi', mediaType: 'text/x-ansi' },
        ]);
        assert.equal(record.totalBytes, Skull.length + Logo.length);
        assert.equal(record.updatedAt, '2026-12-07T12:00:00.000Z');
        const many = Array.from({ length: 600 }, (_, i) => ({
            ...file(Buffer.from(String(i)), '/x'),
            kind: 'model',
        }));
        assert.equal(Manifest.buildManifest(many, testConfig).files.length, 500);
    });

    it('serves what it last listed straight after a restart, before publishing again', async () => {
        testConfig.paths.db = paths.join(root, 'db');
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        testConfig.atProto.publishing.assets = ['SKULL'];
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        assert.ok(fs.existsSync(paths.join(root, 'db', 'atproto', 'served.json')));
        //  the board started again: nothing in memory, nothing published yet
        Manifest._reset();
        const served = await new Promise(resolve => Manifest.lookup(sha(Skull), resolve));
        assert.deepEqual(served && served.body, Skull);
        assert.deepEqual(
            Manifest.listed().map(e => e.sha256),
            [sha(Skull)]
        );
        //  a kept list that names a file changed since serves nothing for it
        Manifest._reset();
        write(paths.join(root, 'general'), 'SKULL.ANS', Logo);
        assert.equal(
            await new Promise(resolve => Manifest.lookup(sha(Skull), resolve)),
            null
        );
    });

    it('published with the art, written only when it changes, and its files served by hash', async () => {
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        testConfig.atProto.publishing.assets = ['SKULL'];
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        const record = repo[ManifestType].self;
        assert.deepEqual(
            record.files.map(f => [f.sha256, f.kind, f.for]),
            [[sha(Skull), 'ansi', `at://did:plc:board/${Item}/${sha(Skull)}`]]
        );
        assert.equal(writes.filter(c => c === ManifestType).length, 1);

        //  the same again: not written
        await call(Publishing.publishContent);
        assert.equal(writes.filter(c => c === ManifestType).length, 1);

        const served = await new Promise(resolve => Manifest.lookup(sha(Skull), resolve));
        assert.deepEqual(served.body, Skull);
        assert.equal(served.mediaType, 'text/x-ansi');
        assert.equal(
            await new Promise(resolve => Manifest.lookup('f'.repeat(64), resolve)),
            null
        );

        //  changed on disk since: not served as the file listed
        write(paths.join(root, 'general'), 'SKULL.ANS', Logo);
        assert.equal(
            await new Promise(resolve => Manifest.lookup(sha(Skull), resolve)),
            null
        );
    });

    it("lists the board's gallery first, its includes in its folder with their paths, and serves them", async () => {
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        const models = paths.join(root, 'models');
        const top = Buffer.from(
            '{\n  format: 1\n  title: Our models\n  items: [\n    { include: "rooms/gallery.hjson" }\n    { include: "../outside.hjson" }\n    { include: "gone.hjson" }\n    { model: "m.glb" }\n  ]\n}\n'
        );
        const rooms = Buffer.from('{\n  format: 1\n  items: [{ model: "r.glb" }]\n}\n');
        write(models, 'gallery.hjson', top);
        write(paths.join(models, 'rooms'), 'gallery.hjson', rooms);
        write(root, 'outside.hjson', Buffer.from('{ format: 1, items: [] }'));
        testConfig.atProto.publishing.assets = ['SKULL'];
        testConfig.atProto.publishing.gallery = paths.join(models, 'gallery.hjson');
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        assert.deepEqual(
            repo[ManifestType].self.files.map(f => [f.kind, f.sha256, f.for, f.path]),
            [
                ['gallery', sha(top), 'gallery', 'gallery.hjson'],
                ['gallery', sha(rooms), 'gallery', 'rooms/gallery.hjson'],
                [
                    'ansi',
                    sha(Skull),
                    `at://did:plc:board/${Item}/${sha(Skull)}`,
                    undefined,
                ],
            ]
        );
        const served = await new Promise(resolve => Manifest.lookup(sha(rooms), resolve));
        assert.deepEqual(served.body, rooms);
        assert.equal(served.mediaType, 'text/plain; charset=utf-8');
    });

    it('lists the voices it offers its members, named and credited, leaving out files that are not voices, and serves them', async () => {
        //  a Kokoro voice: 510 rows of 256 small numbers
        const voice = Buffer.alloc(Manifest.VoiceBytes);
        for (let i = 0; i < voice.length; i += 4) {
            voice.writeFloatLE(Math.sin(i) * 0.5, i);
        }
        const other = Buffer.from(voice);
        other.writeFloatLE(0.25, 0);
        const wild = Buffer.from(voice);
        wild.writeFloatLE(1e9, 4);
        const voices = paths.join(root, 'voices');
        write(voices, 'neon-cat.kokoro', voice);
        write(voices, 'b.kokoro', other);
        write(voices, 'short.kokoro', Buffer.alloc(100));
        write(voices, 'wild.kokoro', wild);
        testConfig.atProto.publishing.voices = [
            paths.join(voices, 'neon-cat.kokoro'),
            {
                path: paths.join(voices, 'b.kokoro'),
                title: 'Basement\u0007 hum',
                credit: {
                    text: 'By Ana',
                    licence: 'CC0-1.0',
                    url: 'https://example.org/ana',
                },
            },
            paths.join(voices, 'short.kokoro'),
            paths.join(voices, 'wild.kokoro'),
            paths.join(voices, 'missing.kokoro'),
        ];
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        const listed = repo[ManifestType].self.files.filter(f => 'voice' === f.kind);
        assert.deepEqual(
            listed.map(f => [f.sha256, f.size, f.for, f.title, f.mediaType]),
            [
                [
                    sha(voice),
                    Manifest.VoiceBytes,
                    'voice',
                    'Neon cat',
                    'application/x-kokoro-voice',
                ],
                [
                    sha(other),
                    Manifest.VoiceBytes,
                    'voice',
                    'Basement hum',
                    'application/x-kokoro-voice',
                ],
            ]
        );
        assert.equal(listed[0].credit, undefined);
        assert.deepEqual(
            [listed[1].credit.text, listed[1].credit.url],
            ['By Ana', 'https://example.org/ana']
        );
        const served = await new Promise(resolve => Manifest.lookup(sha(other), resolve));
        assert.deepEqual(served.body, other);
        assert.equal(
            Manifest.voiceProblem(wild),
            'not a Kokoro voice (its numbers are out of range)'
        );
    });

    it("lists a room's own sound after the art, for its room, and serves it", async () => {
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        const head = Buffer.alloc(28);
        head.write('OggS', 0, 'latin1');
        head[26] = 1;
        head[27] = 19;
        const drips = Buffer.concat([
            head,
            Buffer.from('OpusHead', 'latin1'),
            Buffer.alloc(19),
        ]);
        fs.writeFileSync(paths.join(root, 'drips.ogg'), drips);
        testConfig.atProto.publishing.assets = ['SKULL'];
        testConfig.atProto.publishing.places = [
            {
                name: 'cellar',
                title: 'The Cellar',
                door: { name: 'the cellar' },
                sound: paths.join(root, 'drips.ogg'),
            },
        ];
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        assert.deepEqual(
            repo[ManifestType].self.files.map(f => [f.kind, f.sha256, f.for]),
            [
                ['ansi', sha(Skull), `at://did:plc:board/${Item}/${sha(Skull)}`],
                [
                    'sound',
                    sha(drips),
                    'at://did:plc:board/nexus.cyberspace.dev.world.place/cellar',
                ],
            ]
        );
        const served = await new Promise(resolve => Manifest.lookup(sha(drips), resolve));
        assert.deepEqual(served.body, drips);
        assert.equal(served.mediaType, 'audio/ogg');
    });

    it("lists the board's looks by slot, checked for each slot's kind, and serves them", async () => {
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        const door = Buffer.alloc(12);
        door.write('glTF', 0, 'latin1');
        door.writeUInt32LE(2, 4);
        door.writeUInt32LE(12, 8);
        const png = Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Buffer.alloc(8),
        ]);
        fs.writeFileSync(paths.join(root, 'door.glb'), door);
        fs.writeFileSync(paths.join(root, 'tiles.png'), png);
        testConfig.atProto.publishing.assets = ['SKULL'];
        testConfig.atProto.publishing.looks = {
            door: paths.join(root, 'door.glb'),
            floor: paths.join(root, 'tiles.png'),
            wall: paths.join(root, 'door.glb'),
            roof: paths.join(root, 'door.glb'),
            person: paths.join(root, 'nowhere.glb'),
        };
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        assert.deepEqual(
            repo[ManifestType].self.files.map(f => [f.kind, f.for, f.mediaType]),
            [
                ['ansi', `at://did:plc:board/${Item}/${sha(Skull)}`, 'text/x-ansi'],
                ['model', 'slot:door', 'model/gltf-binary'],
                ['picture', 'slot:floor', 'image/png'],
            ],
            'a wall is a picture, a roof no slot, and a missing file left out'
        );
        const served = await new Promise(resolve => Manifest.lookup(sha(door), resolve));
        assert.deepEqual(served.body, door);
    });

    it("lists a look's credit with each of its files, and refuses one with no text or a link not https", async () => {
        const glb = n => {
            const b = Buffer.alloc(12 + n);
            b.write('glTF', 0, 'latin1');
            b.writeUInt32LE(2, 4);
            b.writeUInt32LE(12 + n, 8);
            return b;
        };
        fs.writeFileSync(paths.join(root, 'door.glb'), glb(0));
        fs.writeFileSync(paths.join(root, 'door-low.glb'), glb(4));
        fs.writeFileSync(paths.join(root, 'figure.glb'), glb(8));
        const credit = {
            text: 'Cyberpunk Japanese Doors by angeliqueshelley',
            url: 'https://skfb.ly/oRHUM',
            licence: 'CC-BY-4.0',
            licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
        };
        testConfig.atProto.publishing.looks = {
            door: {
                '3d': paths.join(root, 'door.glb'),
                '3d-low': paths.join(root, 'door-low.glb'),
                credit,
            },
            person: {
                '3d': paths.join(root, 'figure.glb'),
                credit: { licence: 'CC0-1.0' },
            },
            gate: { credit },
        };
        grant(Const.boardScope('nexus.cyberspace.dev'));
        const files = await new Promise(resolve => Looks.lookFiles(testConfig, resolve));
        assert.deepEqual(
            files.files.map(f => [f.for, f.level, f.credit]),
            [
                ['slot:door', '3d', credit],
                ['slot:door', '3d-low', credit],
            ]
        );
        assert.deepEqual(
            files.refused.map(r => r.entry),
            ['person', 'gate'],
            'a credit with no text; a credit and no file'
        );
        assert.deepEqual(
            Manifest.buildManifest(files.files, testConfig).files.map(f => f.credit),
            [credit, credit],
            'in the manifest'
        );
    });

    it("lists a look for each level it is made for, and how it was made (the hub's asset levels, step 1)", async () => {
        const glb = n => {
            const b = Buffer.alloc(12 + n);
            b.write('glTF', 0, 'latin1');
            b.writeUInt32LE(2, 4);
            b.writeUInt32LE(12 + n, 8);
            return b;
        };
        const full = glb(0);
        const low = glb(4);
        fs.writeFileSync(paths.join(root, 'door.glb'), full);
        fs.writeFileSync(paths.join(root, 'door-low.glb'), low);
        fs.writeFileSync(paths.join(root, 'hum.ogg'), Buffer.from('x'));
        testConfig.atProto.publishing.looks = {
            door: {
                '3d': paths.join(root, 'door.glb'),
                '3d-low': { path: paths.join(root, 'door-low.glb'), made: 'checked' },
                '3d-ultra': paths.join(root, 'door.glb'),
                map: paths.join(root, 'door.glb'),
            },
            person: {
                '3d': { path: paths.join(root, 'door.glb'), made: 'guessed' },
            },
            sound: { '3d': paths.join(root, 'hum.ogg') },
        };
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
        assert.deepEqual(
            repo[ManifestType].self.files.map(f => [f.sha256, f.for, f.level, f.made]),
            [
                [sha(full), 'slot:door', '3d', undefined],
                [sha(low), 'slot:door', '3d-low', 'checked'],
            ],
            "a level a model can't be, a made that isn't hand or checked, and a sound's level: left out"
        );
    });

    it("lists the splash only as the sysop agreed to it, and leaves serving it to the splash's check", async () => {
        testConfig.atProto.publishing.splash = { art: 'LOGO' };
        write(paths.join(root, 'general'), 'LOGO.ANS', Logo);
        const account = Publishing.getBoardAccount();
        const none = await new Promise(resolve =>
            Manifest.artEntries({ ...account, splashShown: false }, testConfig, resolve)
        );
        assert.deepEqual(none, []);
        const agreed = { ...account, splashShown: true, splashSha256: sha(Logo) };
        await call(Manifest.publishManifest, agreed, []);
        const record = repo[ManifestType].self;
        assert.deepEqual(
            record.files.map(f => [f.sha256, f.for]),
            [[sha(Logo), 'splash']]
        );
        assert.equal(
            await new Promise(resolve => Manifest.lookup(sha(Logo), resolve)),
            null
        );
    });

    it('an account without the permission for it publishes the rest and no manifest', async () => {
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        testConfig.atProto.publishing.assets = ['SKULL'];
        const scope = Const.boardScope('nexus.cyberspace.dev')
            .split(' ')
            .filter(s => s !== `repo:${ManifestType}`)
            .join(' ');
        grant(scope);
        await call(Publishing.publishContent);
        assert.ok(repo[Item][sha(Skull)]);
        assert.equal(repo[ManifestType], undefined);
    });

    it('serves the files it lists by leaf.getFile, through the web handler', async () => {
        write(paths.join(root, 'general'), 'SKULL.ANS', Skull);
        testConfig.atProto.publishing.assets = ['SKULL'];
        grant(Const.boardScope('nexus.cyberspace.dev'));
        await call(Publishing.publishContent);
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
        const url = hash => `/xrpc/nexus.cyberspace.leaf.getFile?sha256=${hash}`;
        const route = routes.find(r => r.path.test(url(sha(Skull))));
        const get = u =>
            new Promise(resolve => {
                const resp = {
                    headers: {},
                    setHeader(k, v) {
                        resp.headers[k] = v;
                    },
                    writeHead(code, headers) {
                        resp.statusCode = code;
                        Object.assign(resp.headers, headers);
                    },
                    end(body) {
                        resp.body = body;
                        resolve(resp);
                    },
                };
                route.handler({ method: 'GET', url: u }, resp);
            });
        const found = await get(url(sha(Skull)));
        assert.equal(found.statusCode, 200);
        assert.equal(found.headers['Content-Type'], 'text/x-ansi');
        assert.equal(found.headers['Cyberspace-Protocol'], 'leaf=1.3');
        assert.deepEqual(found.body, Skull);
        assert.equal((await get(url(sha(Logo)))).statusCode, 404);
    });
});
