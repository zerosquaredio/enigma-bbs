'use strict';

const { strict: assert } = require('assert');
const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const paths = require('path');

const configModule = require('../core/config.js');
const dbModule = require('../core/database.js');

const call = (fn, ...args) =>
    new Promise((resolve, reject) =>
        fn(...args, (err, result) => (err ? reject(err) : resolve(result)))
    );

describe("AT publishing: the board's rooms", () => {
    const Modules = [
        '../core/web_util.js',
        '../core/atproto/oauth_client.js',
        '../core/atproto/admission/index.js',
        '../core/atproto/splash.js',
        '../core/atproto/publishing.js',
        '../core/atproto/assets.js',
        '../core/atproto/objects.js',
        '../core/atproto/places.js',
        '../core/atproto/drafts.js',
    ];
    const PlaceType = 'nexus.cyberspace.dev.world.place';
    let previousConfigGet;
    let previousDb;
    let AtProtoOAuth;
    let Publishing;
    let Places;
    let saved;
    let testConfig;
    let root;
    let repo;

    const grant = scope =>
        dbModule.dbs.atproto
            .prepare(
                'REPLACE INTO oauth_board_session (did, session_json, updated_timestamp) VALUES (?, ?, 1)'
            )
            .run(
                'did:plc:board',
                JSON.stringify({ tokenSet: { scope, access_token: 'secret' } })
            );

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        previousDb = dbModule.dbs.atproto;
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        AtProtoOAuth = require('../core/atproto/oauth_client.js');
        Publishing = require('../core/atproto/publishing.js');
        Places = require('../core/atproto/places.js');
        saved = Object.assign({}, AtProtoOAuth);
    });

    after(() => {
        Object.assign(AtProtoOAuth, saved);
        dbModule.dbs.atproto = previousDb;
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        configModule._popTestConfig(previousConfigGet);
    });

    beforeEach(async () => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-places-'));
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
                    //  the draft names and shapes, which these records are written in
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
        repo = {};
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
                if ('com.atproto.repo.putRecord' === nsid) {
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

    const reading = (more = {}) =>
        Object.assign(
            {
                name: 'reading',
                title: 'The Reading Room',
                description: 'Shelves of old disks.',
                size: [20, 14],
                exits: [{ name: 'east', to: 'hall' }],
                door: { name: 'the reading room' },
            },
            more
        );
    const hall = (more = {}) =>
        Object.assign({ name: 'hall', title: 'The Hall', exits: [] }, more);

    it('publishes each room, keyed by its id, the way in with its door', async () => {
        testConfig.atProto.publishing.places = [reading(), hall()];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading', 'hall']);
        const r = repo[PlaceType].reading;
        assert.equal(r.$type, PlaceType);
        assert.equal(r.title, 'The Reading Room');
        assert.equal(r.description, 'Shelves of old disks.');
        assert.deepEqual(r.size, [20, 14]);
        assert.deepEqual(r.exits, [{ name: 'east', to: 'hall' }]);
        assert.deepEqual(r.door, { name: 'the reading room' });
        assert.deepEqual(Object.keys(repo[PlaceType].hall).sort(), [
            '$type',
            'createdAt',
            'exits',
            'title',
        ]);
    });

    it('writes a changed room again, leaves an unchanged one, and deletes one taken off the list', async () => {
        testConfig.atProto.publishing.places = [reading(), hall()];
        await call(Places.publishPlaces);
        testConfig.atProto.publishing.places = [reading({ exits: [], title: 'Reading' })];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.changed, ['reading']);
        assert.deepEqual(result.removed, ['hall']);
        const again = await call(Places.publishPlaces);
        assert.deepEqual(again.kept, ['reading']);
    });

    //  the least a hub's check takes: a glTF 2 header giving its own length,
    //  and an Ogg page with an Opus header
    const glb = () => {
        const b = Buffer.alloc(12);
        b.write('glTF', 0, 'latin1');
        b.writeUInt32LE(2, 4);
        b.writeUInt32LE(12, 8);
        return b;
    };
    const ogg = (codec = 'OpusHead') => {
        const head = Buffer.alloc(28);
        head.write('OggS', 0, 'latin1');
        head[26] = 1;
        head[27] = 19;
        return Buffer.concat([head, Buffer.from(codec, 'latin1'), Buffer.alloc(19)]);
    };
    const sha = b => require('crypto').createHash('sha256').update(b).digest('hex');
    const put = (name, body) => {
        fs.writeFileSync(paths.join(root, name), body);
        return paths.join(root, name);
    };

    it("names a room's own model and sound by hash, and lists them for the manifest", async () => {
        const model = put('shell.glb', glb());
        const sound = put('drips.ogg', ogg());
        testConfig.atProto.publishing.places = [reading({ model, sound }), hall()];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.refused, []);
        const r = repo[PlaceType].reading;
        assert.deepEqual(r.model, {
            sha256: sha(glb()),
            size: 12,
            mediaType: 'model/gltf-binary',
        });
        assert.deepEqual(r.sound, {
            sha256: sha(ogg()),
            size: ogg().length,
            mediaType: 'audio/ogg',
        });
        assert.equal(repo[PlaceType].hall.model, undefined);
        assert.deepEqual(
            result.files.map(f => [f.kind, f.sha256, f.for]),
            [
                ['model', sha(glb()), `at://did:plc:board/${PlaceType}/reading`],
                ['sound', sha(ogg()), `at://did:plc:board/${PlaceType}/reading`],
            ]
        );
        assert.equal(result.files[0].path, model, 'served from where it is');
        const again = await call(Places.publishPlaces);
        assert.deepEqual(again.kept, ['reading', 'hall']);
        assert.equal(again.files.length, 2, 'listed while unchanged too');
    });

    it('furnishes a room: each piece by hash where it stands, listed for the manifest, a bad one left out', async () => {
        const model = put('shell.glb', glb());
        const sofa = Buffer.concat([glb(), Buffer.alloc(4)]);
        sofa.writeUInt32LE(16, 8);
        const credit = { text: 'Futuristic Room by denis_cliofas', licence: 'CC-BY-4.0' };
        testConfig.atProto.publishing.places = [
            reading({
                model,
                furniture: [
                    {
                        name: 'sofa',
                        model: put('sofa.glb', sofa),
                        modelCredit: credit,
                        at: [-4.04, 0.2],
                        turn: 90,
                        seatTurning: 30,
                        seats: [
                            { at: [-0.6, 0.45, 0.1], turning: [-60, 0] },
                            { at: [0.6, 0.45, 0.1], facing: 10 },
                        ],
                    },
                    {
                        name: 'lamp',
                        model: put('lamp.glb', Buffer.from('not a model')),
                        at: [1, 1],
                    },
                    {
                        name: 'shelf',
                        model: put('shelf.glb', sofa),
                        at: [2.5, -1],
                        up: 1.2,
                    },
                ],
            }),
            hall({
                name: 'twice',
                furniture: [
                    { name: 'a', model, at: [0, 0] },
                    { name: 'a', model, at: [1, 1] },
                ],
            }),
            hall({ name: 'nowhere', furniture: [{ name: 'a', model, at: 'here' }] }),
            hall({
                name: 'perched',
                furniture: [{ name: 'a', model, at: [0, 0], seats: [{ at: [0, 1] }] }],
            }),
            hall({
                name: 'spun',
                furniture: [
                    {
                        name: 'a',
                        model,
                        at: [0, 0],
                        seats: [{ at: [0, 1, 0], turning: [10, 20] }],
                    },
                ],
            }),
            hall(),
        ];
        const result = await call(Places.publishPlaces);
        const r = repo[PlaceType].reading;
        assert.deepEqual(r.furniture, [
            {
                name: 'sofa',
                model: { sha256: sha(sofa), size: 16, mediaType: 'model/gltf-binary' },
                modelCredit: credit,
                at: [-4.04, 0.2],
                turn: 90,
                seats: [
                    { at: [-0.6, 0.45, 0.1], turning: [-60, 0] },
                    { at: [0.6, 0.45, 0.1], facing: 10 },
                ],
                seatTurning: [-30, 30],
            },
            {
                name: 'shelf',
                model: { sha256: sha(sofa), size: 16, mediaType: 'model/gltf-binary' },
                at: [2.5, -1],
                up: 1.2,
            },
        ]);
        assert.ok(
            result.files.some(f => f.sha256 === sha(sofa) && f.for.endsWith('/reading')),
            'its furniture listed for the manifest'
        );
        assert.deepEqual(
            result.refused.map(x => x.entry),
            ['twice', 'nowhere', 'perched', 'spun', 'reading'],
            'a name twice, no place, or a seat not [x, y, z], refused; a bad model left out, the room published'
        );
        assert.match(result.refused[4].reason, /furniture "lamp"/);
        //  in centimetres, under the final names
        assert.deepEqual(
            require('../core/atproto/shapes').placeToFinal({
                furniture: [
                    {
                        name: 'sofa',
                        at: [-4.044, 0.2],
                        up: 1.2,
                        turn: 89.6,
                        seatTurning: [-30, 30],
                        seats: [
                            { at: [-0.6, 0.45, 0.1], facing: 10, turning: [-60.2, 0] },
                        ],
                    },
                ],
            }).furniture,
            [
                {
                    name: 'sofa',
                    at: [-404, 20],
                    up: 120,
                    turn: 90,
                    seatTurning: [-30, 30],
                    seats: [{ at: [-60, 45, 10], facing: 10, turning: [-60, 0] }],
                },
            ]
        );
    });

    it("names its maker's lighter model with its own credit, lists it, and leaves out a bad one", async () => {
        const model = put('shell.glb', glb());
        const light = Buffer.concat([glb(), Buffer.alloc(4)]);
        light.writeUInt32LE(16, 8);
        const modelLow = put('shell-low.glb', light);
        const lowCredit = { text: 'Low hall by Ben', licence: 'CC0-1.0' };
        testConfig.atProto.publishing.places = [
            reading({ model, modelLow, modelLowCredit: lowCredit }),
            hall({ modelLow }),
            hall({
                name: 'b',
                model,
                modelLow: put('bad-low.glb', Buffer.from('not a model')),
            }),
        ];
        const result = await call(Places.publishPlaces);
        const r = repo[PlaceType].reading;
        assert.deepEqual(r.modelLow, {
            sha256: sha(light),
            size: 16,
            mediaType: 'model/gltf-binary',
        });
        assert.deepEqual(r.modelLowCredit, lowCredit);
        assert.deepEqual(
            result.files
                .filter(f => f.for.endsWith('/reading'))
                .map(f => [f.kind, f.sha256]),
            [
                ['model', sha(glb())],
                ['model', sha(light)],
            ]
        );
        assert.deepEqual(
            result.refused.map(x => x.entry),
            ['hall', 'b'],
            'no model refused; a bad lighter model left out'
        );
        assert.match(result.refused[0].reason, /"modelLow" but no "model"/);
        assert.ok(repo[PlaceType].b.model, 'the room published with its model');
        assert.equal(repo[PlaceType].b.modelLow, undefined);
    });

    it('publishes a new room without a file that fails, and leaves a published one as it was', async () => {
        const sound = put('drips.ogg', ogg());
        testConfig.atProto.publishing.places = [
            reading({ sound, model: put('bad.glb', Buffer.from('not a model')) }),
            hall({ sound: paths.join(root, 'nowhere.ogg') }),
        ];
        let result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading', 'hall']);
        assert.deepEqual(
            result.refused.map(r => r.entry),
            ['reading', 'hall']
        );
        assert.match(result.refused[0].reason, /not a binary glTF/);
        assert.match(result.refused[1].reason, /nowhere\.ogg isn't there/);
        assert.equal(repo[PlaceType].reading.model, undefined);
        assert.ok(repo[PlaceType].reading.sound, 'what passed is published');

        //  published, then its sound turns into something else: held as it was
        testConfig.atProto.publishing.places = [reading({ sound }), hall()];
        await call(Places.publishPlaces);
        fs.writeFileSync(sound, ogg('FLAC....'));
        result = await call(Places.publishPlaces);
        assert.deepEqual(result.held, ['reading']);
        assert.match(result.refused[0].reason, /not Ogg Vorbis or Opus/);
        assert.equal(
            repo[PlaceType].reading.sound.sha256,
            sha(ogg()),
            'still the one it was'
        );
        assert.deepEqual(
            result.files,
            [],
            'the file it names is no longer there to serve'
        );
    });

    it("publishes a file's credit with it, and refuses one with no text, a link not https, or no file", async () => {
        const sound = put('drips.ogg', ogg());
        const credit = {
            text: 'Ambient Wave 34 by Erokia',
            url: 'https://freesound.org/s/422094/',
            licence: 'CC-BY-4.0',
            licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
        };
        testConfig.atProto.publishing.places = [
            reading({ sound, soundCredit: credit }),
            hall({ name: 'a', soundCredit: credit }),
            hall({ name: 'b', sound, soundCredit: { licence: 'CC0-1.0' } }),
            hall({
                name: 'c',
                sound,
                soundCredit: { ...credit, url: 'http://x.example/' },
            }),
            hall(),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(repo[PlaceType].reading.soundCredit, credit);
        assert.equal(repo[PlaceType].reading.modelCredit, undefined);
        assert.deepEqual(
            result.refused.map(r => r.entry),
            ['a', 'b', 'c']
        );
        assert.match(result.refused[0].reason, /"soundCredit" but no "sound"/);
        assert.match(result.refused[1].reason, /the text needed, the links https/);
    });

    it('refuses a room whose model or sound is not a path', async () => {
        testConfig.atProto.publishing.places = [reading({ model: 5 }), hall()];
        const result = await call(Places.publishPlaces);
        assert.match(result.refused[0].reason, /"model" is a path/);
    });

    it('refuses rooms it cannot publish as written, and publishes the rest', async () => {
        testConfig.atProto.publishing.places = [
            reading(),
            hall({ name: 'Has Caps' }),
            hall({ name: 'untitled', title: '' }),
            hall({ name: 'odd', size: [20] }),
            hall({ name: 'lost', exits: [{ name: 'north', to: 'entry' }] }),
            hall({ name: 'outward', exits: [{ name: 'Out', to: 'reading' }] }),
            hall({
                name: 'twice',
                exits: [
                    { name: 'east', to: 'reading' },
                    { name: 'EAST', to: 'reading' },
                ],
            }),
            hall({ name: 'tiny', size: [2, 14] }),
            hall({ name: 'stray', spots: { 'exit:west': [1, 1] } }),
            hall({ name: 'second', door: { name: 'another way' } }),
            hall({ name: 'spotty', spots: { 'exit:east': 'there' } }),
            hall(),
            hall(),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading', 'hall']);
        const reasons = result.refused.map(r => `${r.entry}: ${r.reason}`).join('\n');
        assert.match(reasons, /its "name" is its id/);
        assert.match(reasons, /untitled: it has no "title"/);
        assert.match(reasons, /odd: its "size"/);
        assert.match(
            reasons,
            /lost: its exit "north" leads to "entry", which isn't another of the board's rooms/
        );
        assert.match(reasons, /outward: its "exits"/);
        assert.match(reasons, /twice: its "exits"/);
        assert.match(reasons, /tiny: its "size"/);
        assert.match(reasons, /stray: its spot "exit:west" isn't one of its exits/);
        assert.match(reasons, /second: only one room is the way in/);
        assert.match(reasons, /spotty: its "spots"/);
        assert.match(reasons, /hall: another room has the same "name"/);
    });

    it('keeps a door or exit name to what the hub takes: lower case, at most 24', async () => {
        testConfig.atProto.publishing.places = [
            reading({ door: { name: 'x'.repeat(25) } }),
            hall(),
        ];
        const result = await call(Places.publishPlaces);
        assert.match(JSON.stringify(result.refused), /its \\"door\\" is .*at most 24/);
        testConfig.atProto.publishing.places = [
            reading({ exits: [{ name: 'East', to: 'hall' }] }),
            hall(),
        ];
        await call(Places.publishPlaces);
        assert.deepEqual(repo[PlaceType].reading.exits, [{ name: 'east', to: 'hall' }]);
    });

    it('writes the final shape under the final names: centimetres, spots as a list', async () => {
        testConfig.atProto.publishing.nsidPrefix = 'nexus.cyberspace';
        testConfig.atProto.publishing.places = [
            reading({
                size: [20.5, 14],
                spots: { 'exit:east': [9.5, 0], 'exit:out': [0, 6] },
            }),
            hall(),
        ];
        await call(Places.publishPlaces);
        const r = repo['nexus.cyberspace.world.place'].reading;
        assert.equal(r.$type, 'nexus.cyberspace.world.place');
        assert.deepEqual(r.size, [2050, 1400]);
        assert.deepEqual(r.spots, [
            { spot: 'exit:east', at: [950, 0] },
            { spot: 'exit:out', at: [0, 600] },
        ]);
        //  and finds it unchanged the next time
        const again = await call(Places.publishPlaces);
        assert.deepEqual(again.kept.sort(), ['hall', 'reading']);
    });

    it('deletes the draft records at the switch, and only once the board is on the final names', async () => {
        const Drafts = require('../core/atproto/drafts.js');
        testConfig.atProto.publishing.places = [reading(), hall()];
        await call(Places.publishPlaces);
        await assert.rejects(
            call(Drafts.dropDrafts, {}),
            /set atProto.publishing.nsidPrefix to nexus.cyberspace first/
        );
        assert.equal(Object.keys(repo[PlaceType]).length, 2);

        testConfig.atProto.publishing.nsidPrefix = 'nexus.cyberspace';
        await call(Places.publishPlaces);
        const counted = await call(Drafts.dropDrafts, { dryRun: true });
        assert.equal(counted.find(c => c.collection === PlaceType).found, 2);
        assert.equal(Object.keys(repo[PlaceType]).length, 2, 'a dry run deletes nothing');
        const done = await call(Drafts.dropDrafts, {});
        assert.deepEqual(
            done.find(c => c.collection === PlaceType),
            {
                collection: PlaceType,
                found: 2,
                deleted: 2,
            }
        );
        assert.deepEqual(repo[PlaceType], {});
        assert.equal(
            Object.keys(repo['nexus.cyberspace.world.place']).length,
            2,
            'the final ones stay'
        );
        assert.ok(
            Drafts.draftCollections().every(c => c.startsWith('nexus.cyberspace.dev.'))
        );
    });

    it('publishes who may go in, and refuses what is not sets of people', async () => {
        testConfig.atProto.publishing.places = [
            reading({ enter: ['board:coolbbs', 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'] }),
            hall({ enter: 'everyone' }),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading']);
        assert.deepEqual(repo[PlaceType].reading.enter, [
            'board:coolbbs',
            'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
        ]);
        assert.match(result.refused[0].reason, /its "enter" is who may go in/);
    });

    it('publishes what may be carried in and out, the mobs it takes, and its resets, and refuses what it cannot', async () => {
        testConfig.atProto.publishing.places = [
            reading({
                items: { in: true, max: 5 },
                mobs: { visitors: 'any', max: 3 },
                reset: { empty: 30 },
            }),
            hall({ reset: { every: 0 } }),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading']);
        const r = repo[PlaceType].reading;
        assert.deepEqual(
            [r.items, r.mobs, r.reset],
            [{ in: true, max: 5 }, { visitors: 'any', max: 3 }, { empty: 30 }]
        );
        assert.match(result.refused[0].reason, /its "reset" is/);
        testConfig.atProto.publishing.places = [
            reading({ items: { in: 'yes' } }),
            hall({ mobs: { visitors: 'some' } }),
        ];
        const bad = await call(Places.publishPlaces);
        assert.match(bad.refused[0].reason, /its "items" are/);
        assert.match(bad.refused[1].reason, /its "mobs" are/);
    });

    it("publishes a room's house rules, shown at its door on the hub (H48 step 7)", async () => {
        testConfig.atProto.publishing.places = [
            reading({ houseRules: '  Be kind. No spam.  ' }),
            hall({ houseRules: 42 }),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading']);
        assert.equal(repo[PlaceType].reading.houseRules, 'Be kind. No spam.');
        assert.match(result.refused[0].reason, /its "houseRules" are text/);
    });

    it('publishes ways into its text worlds, and refuses ones it cannot', async () => {
        testConfig.atProto.publishing.places = [
            reading({
                portals: [
                    { name: 'mud', title: 'The Old MUD', description: 'From 1994.' },
                ],
            }),
            hall({ portals: [{ name: 'Bad!', title: 'x' }] }),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading']);
        assert.deepEqual(repo[PlaceType].reading.portals, [
            { name: 'mud', title: 'The Old MUD', description: 'From 1994.' },
        ]);
        assert.match(result.refused[0].reason, /its "portals"/);
    });

    it("keeps a portal's menu on the board, and finds it by the portal's name", async () => {
        testConfig.atProto.publishing.places = [
            reading({
                portals: [
                    {
                        name: 'mud',
                        title: 'The Old MUD',
                        menu: 'oldMud',
                        outsiders: 'join',
                    },
                    { name: 'plain', title: 'No menu' },
                ],
            }),
            hall({ portals: [{ name: 'odd', title: 'x', menu: 'no spaces allowed' }] }),
        ];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, ['reading']);
        assert.deepEqual(repo[PlaceType].reading.portals, [
            { name: 'mud', title: 'The Old MUD', outsiders: 'join' },
            { name: 'plain', title: 'No menu' },
        ]);
        assert.match(result.refused[0].reason, /its "portals"/);
        assert.equal(Places.portalMenu('mud', testConfig), 'oldMud');
        assert.equal(Places.portalMenu('plain', testConfig), null);
        assert.equal(Places.portalMenu('odd', testConfig), null);
        assert.equal(Places.portalMenu('nowhere', testConfig), null);
        assert.equal(Places.portalMenu(null, testConfig), null);

        //  outsiders is "join" or "refuse", nothing else
        testConfig.atProto.publishing.places = [
            reading({ portals: [{ name: 'mud', title: 'x', outsiders: 'maybe' }] }),
            hall(),
        ];
        const odd = await call(Places.publishPlaces);
        assert.match(odd.refused[0].reason, /its "portals"/);
    });

    it('publishes none without a way in', async () => {
        testConfig.atProto.publishing.places = [hall()];
        const result = await call(Places.publishPlaces);
        assert.deepEqual(result.added, []);
        assert.match(result.refused[0].reason, /no room has a "door"/);
    });

    it('needs the account to allow rooms, and asks to connect it again if not', async () => {
        const { boardScope } = require('../core/atproto/const.js');
        const all = boardScope('nexus.cyberspace.dev').split(' ');
        grant(all.filter(s => s !== `repo:${PlaceType}`).join(' '));
        testConfig.atProto.publishing.places = [reading({ exits: [] })];
        await assert.rejects(call(Places.publishPlaces), /connect it again/);
        assert.deepEqual(Publishing.missingPermissions(), [`repo:${PlaceType}`]);
        grant(all.join(' '));
        assert.deepEqual((await call(Places.publishPlaces)).added, ['reading']);
    });
});
