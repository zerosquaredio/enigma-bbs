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

describe("AT publishing: the board's programs and live objects", () => {
    const Modules = [
        '../core/web_util.js',
        '../core/atproto/oauth_client.js',
        '../core/atproto/admission/index.js',
        '../core/atproto/splash.js',
        '../core/atproto/publishing.js',
        '../core/atproto/assets.js',
        '../core/atproto/objects.js',
    ];
    let previousConfigGet;
    let previousDb;
    let AtProtoOAuth;
    let Publishing;
    let Assets;
    let Objects;
    let saved;
    let testConfig;
    let root;
    let repo;
    let uploadTypes;

    //  a WebAssembly module's header is all the board checks; the hub checks
    //  the rest
    const Module = Buffer.concat([
        Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
        Buffer.from('a tiny module'),
    ]);
    const Source = Buffer.from('export function step(): void {}\n', 'utf8');
    const Manifest = {
        fetch: ['api.open-meteo.com', 'Geocoding-API.open-meteo.com'],
        values: 'weather',
        credit: [
            { text: 'Weather data by Open-Meteo.com', url: 'https://open-meteo.com/' },
        ],
    };
    const Item = 'nexus.cyberspace.dev.asset.item';
    const ObjectType = 'nexus.cyberspace.dev.object';
    const write = (name, body) => {
        fs.writeFileSync(paths.join(root, name), body);
        return paths.join(root, name);
    };
    const program = (more = {}) =>
        Object.assign(
            {
                program: write('weather.wasm', Module),
                source: write('weather.ts', Source),
                name: 'Weather (Open-Meteo)',
                licence: {
                    id: 'BSD-2-Clause',
                    url: 'https://opensource.org/license/bsd-2-clause',
                },
                manifest: Manifest,
            },
            more
        );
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
        Assets = require('../core/atproto/assets.js');
        Objects = require('../core/atproto/objects.js');
        saved = Object.assign({}, AtProtoOAuth);
    });

    after(() => {
        Object.assign(AtProtoOAuth, saved);
        dbModule.dbs.atproto = previousDb;
        Modules.forEach(m => delete require.cache[require.resolve(m)]);
        configModule._popTestConfig(previousConfigGet);
    });

    beforeEach(async () => {
        root = fs.mkdtempSync(paths.join(os.tmpdir(), 'enig-objects-'));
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
                    blobs: true,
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
        uploadTypes = {};
        AtProtoOAuth.boardUploadBlob = (did, body, mediaType, cb) => {
            uploadTypes[sha(body)] = mediaType;
            setImmediate(() =>
                cb(null, {
                    $type: 'blob',
                    ref: { $link: `cid-${sha(body).slice(0, 8)}` },
                    mimeType: mediaType,
                    size: body.length,
                })
            );
        };
        AtProtoOAuth.boardRequest = (did, method, nsid, params, cb) => {
            const at = (collection, rkey) => `at://${did}/${collection}/${rkey}`;
            setImmediate(() => {
                if ('com.atproto.repo.listRecords' === nsid) {
                    const records = Object.entries(repo[params.collection] || {}).map(
                        ([rkey, r]) => ({
                            uri: at(params.collection, rkey),
                            cid: r.cid,
                            value: r.value,
                        })
                    );
                    return cb(null, { records });
                }
                if ('com.atproto.repo.putRecord' === nsid) {
                    const cid = `cid-${sha(Buffer.from(JSON.stringify(params.record))).slice(0, 8)}`;
                    (repo[params.collection] = repo[params.collection] || {})[
                        params.rkey
                    ] = { value: params.record, cid };
                    return cb(null, { uri: at(params.collection, params.rkey), cid });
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

    describe('programs', () => {
        it('publishes a program: its module and source, keyed by the module, with its manifest', async () => {
            testConfig.atProto.publishing.assets = [program()];
            const result = await call(Assets.publishAssets);
            assert.deepEqual(result.added, [sha(Module)]);
            const r = repo[Item][sha(Module)].value;
            assert.equal(r.kind, 'program');
            assert.deepEqual(
                r.versions.map(v => [v.form, v.name, v.file.sha256, v.file.mediaType]),
                [
                    ['program', undefined, sha(Module), 'application/wasm'],
                    ['source', 'weather.ts', sha(Source), 'text/plain'],
                ]
            );
            assert.deepEqual(r.manifest, {
                fetch: ['api.open-meteo.com', 'geocoding-api.open-meteo.com'],
                values: 'weather',
                credit: Manifest.credit,
            });
            assert.equal(uploadTypes[sha(Module)], 'application/wasm');
            assert.equal(uploadTypes[sha(Source)], 'text/plain');
            //  an open licence: anyone may copy and remix it
            assert.deepEqual(r.permissions, {
                use: 'anyone',
                copy: 'anyone',
                restyle: 'nobody',
                remix: 'anyone',
            });
        });

        it('publishes a source of several files, each under its name, and again when one changes', async () => {
            const Json = Buffer.from('export function parse(): void {}\n', 'utf8');
            const files = () => [write('weather.ts', Source), write('json.ts', Json)];
            testConfig.atProto.publishing.assets = [program({ source: files() })];
            assert.deepEqual((await call(Assets.publishAssets)).added, [sha(Module)]);
            const versions = () =>
                repo[Item][sha(Module)].value.versions
                    .filter(v => 'source' === v.form)
                    .map(v => [v.name, v.file.sha256]);
            assert.deepEqual(versions(), [
                ['weather.ts', sha(Source)],
                ['json.ts', sha(Json)],
            ]);
            assert.deepEqual(
                (await call(Assets.publishAssets)).kept,
                [sha(Module)],
                'unchanged'
            );
            const newer = Buffer.from(
                'export function parse(): i32 { return 1; }\n',
                'utf8'
            );
            testConfig.atProto.publishing.assets = [
                program({
                    source: [write('weather.ts', Source), write('json.ts', newer)],
                }),
            ];
            assert.deepEqual((await call(Assets.publishAssets)).added, [sha(Module)]);
            assert.deepEqual(versions()[1], ['json.ts', sha(newer)]);
        });

        it('refuses a source of too many files, files of the same name or a name hubs do not take, or too much together', async () => {
            const reason = async source => {
                testConfig.atProto.publishing.assets = [program({ source })];
                const result = await call(Assets.publishAssets);
                return (result.refused[0] || {}).reason;
            };
            fs.mkdirSync(paths.join(root, 'a'), { recursive: true });
            assert.match(
                await reason(
                    Array.from({ length: 8 }, (_, i) => write(`f${i}.ts`, Source))
                ),
                /8 files: at most 7/
            );
            assert.match(
                await reason([
                    write('weather.ts', Source),
                    write('a/weather.ts', Source),
                ]),
                /the same name/
            );
            assert.match(
                await reason([write('.hidden.ts', Source)]),
                /a name hubs don't take/
            );
            const big = Buffer.alloc(200 * 1024, 'a');
            assert.match(
                await reason([write('one.ts', big), write('two.ts', big)]),
                /source is [0-9.]+ KB together, over the limit of 256 KB/
            );
        });

        it("publishes how it's built, and refuses a build that names no source file or no exact compiler", async () => {
            const build = {
                compiler: 'assemblyscript@0.28.20',
                entry: 'weather.ts',
                options: ['-O3', '--runtime', 'stub'],
            };
            testConfig.atProto.publishing.assets = [
                program({ manifest: { ...Manifest, build } }),
            ];
            await call(Assets.publishAssets);
            assert.deepEqual(repo[Item][sha(Module)].value.manifest.build, build);
            const reason = async b => {
                testConfig.atProto.publishing.assets = [
                    program({ manifest: { ...Manifest, build: b } }),
                ];
                return ((await call(Assets.publishAssets)).refused[0] || {}).reason;
            };
            assert.match(
                await reason({ ...build, entry: 'main.ts' }),
                /"entry" is the name of one of its source files \(weather\.ts\)/
            );
            assert.match(
                await reason({ ...build, compiler: 'assemblyscript' }),
                /a name and an exact version/
            );
            assert.match(
                await reason({ ...build, options: ['-O3\n--transform x'] }),
                /each on one line/
            );
            assert.match(await reason('asc weather.ts -O3'), /"build" is \{/);
        });

        it('publishes the other shared types a program sets, and refuses a list it cannot hold to', async () => {
            testConfig.atProto.publishing.assets = [
                program({ manifest: { ...Manifest, moreValues: ['counter', 'status'] } }),
            ];
            await call(Assets.publishAssets);
            assert.deepEqual(repo[Item][sha(Module)].value.manifest.moreValues, [
                'counter',
                'status',
            ]);
            for (const moreValues of [
                'counter',
                ['counter', 'counter'],
                [Manifest.values],
                ['a', 'b', 'c', 'd'],
                [7],
            ]) {
                testConfig.atProto.publishing.assets = [
                    program({ manifest: { ...Manifest, moreValues } }),
                ];
                const result = await call(Assets.publishAssets);
                assert.match(
                    result.refused.map(r => r.reason).join(' | '),
                    /"moreValues"/,
                    JSON.stringify(moreValues)
                );
            }
        });

        it('publishes what people may do with its objects, and refuses actions the hub would not take', async () => {
            const actions = [
                {
                    name: 'add',
                    label: 'Add one',
                    who: 'near',
                    args: { amount: { kind: 'number', min: -100, max: 100 } },
                    say: '{by} adds {amount} to {object}',
                },
                { name: 'reset', label: 'Reset', who: 'near', confirm: 'Back to 0?' },
            ];
            testConfig.atProto.publishing.assets = [
                program({ manifest: { ...Manifest, actions } }),
            ];
            await call(Assets.publishAssets);
            assert.deepEqual(repo[Item][sha(Module)].value.manifest.actions, actions);
            for (const bad of [
                'add',
                [{ name: 'Add', who: 'near' }],
                [{ name: 'add', who: 'everyone' }],
                [
                    { name: 'add', who: 'near' },
                    { name: 'add', who: 'here' },
                ],
                [
                    {
                        name: 'add',
                        who: 'near',
                        args: { n: { kind: 'number', min: 2, max: 1 } },
                    },
                ],
                [{ name: 'add', who: 'near', args: { n: { kind: 'text' } } }],
                [
                    {
                        name: 'add',
                        who: 'near',
                        args: { n: { kind: 'choice', of: ['Red'] } },
                    },
                ],
                [{ name: 'add', who: 'near', args: { n: { kind: 'picture' } } }],
                [{ name: 'add', who: 'near', say: '{by} adds {amount}' }],
                Array.from({ length: 17 }, (_, i) => ({ name: `a${i}`, who: 'near' })),
            ]) {
                testConfig.atProto.publishing.assets = [
                    program({ manifest: { ...Manifest, actions: bad } }),
                ];
                const result = await call(Assets.publishAssets);
                assert.match(
                    result.refused.map(r => r.reason).join(' | '),
                    /"actions"|of action "add"/,
                    JSON.stringify(bad)
                );
            }
        });

        it('lets nobody copy a program whose licence is not an open one', async () => {
            testConfig.atProto.publishing.assets = [
                program({ licence: { id: 'custom', text: 'Ask first' } }),
            ];
            await call(Assets.publishAssets);
            const r = repo[Item][sha(Module)].value;
            assert.equal(r.permissions.copy, 'nobody');
            assert.equal(r.permissions.remix, 'nobody');
        });

        it('refuses a program without its source, a licence, or a manifest it can hold to, or not a module', async () => {
            const cases = [
                [program({ source: undefined }), /published with its source/],
                [program({ licence: undefined }), /says its licence/],
                [program({ manifest: undefined }), /has a "manifest"/],
                [
                    program({
                        manifest: { ...Manifest, fetch: ['api.open-meteo.com/v1'] },
                    }),
                    /by host name only/,
                ],
                [
                    program({ manifest: { ...Manifest, fetch: ['http://example.com'] } }),
                    /by host name only/,
                ],
                [program({ manifest: { fetch: [] } }), /names the "values"/],
                [
                    program({
                        manifest: {
                            ...Manifest,
                            credit: [{ text: 'X', url: 'http://x.example' }],
                        },
                    }),
                    /https "url"/,
                ],
                [program({ art: 'SKULL' }), /a program and art/],
            ];
            for (const [entry, why] of cases) {
                testConfig.atProto.publishing.assets = [entry];
                const result = await call(Assets.publishAssets);
                assert.deepEqual(result.added, []);
                assert.match(result.refused.map(r => r.reason).join(' | '), why);
            }
            testConfig.atProto.publishing.assets = [
                program({ program: write('not.wasm', Buffer.from('MZ not wasm')) }),
            ];
            const result = await call(Assets.publishAssets);
            assert.match(result.refused[0].reason, /not a WebAssembly module/);
            testConfig.atProto.publishing.assets = [
                program({ source: write('bad.ts', Buffer.from([0xff, 0xfe, 0x00])) }),
            ];
            assert.match(
                (await call(Assets.publishAssets)).refused[0].reason,
                /not UTF-8/
            );
        });

        it('publishes a program again when its source or manifest changes, and not otherwise', async () => {
            testConfig.atProto.publishing.assets = [program()];
            await call(Assets.publishAssets);
            assert.deepEqual((await call(Assets.publishAssets)).kept, [sha(Module)]);
            testConfig.atProto.publishing.assets = [
                program({ manifest: { ...Manifest, fetch: ['api.open-meteo.com'] } }),
            ];
            assert.deepEqual((await call(Assets.publishAssets)).added, [sha(Module)]);
            assert.deepEqual(repo[Item][sha(Module)].value.manifest.fetch, [
                'api.open-meteo.com',
            ]);
            const newer = Buffer.from('export function step(): void { /* better */ }\n');
            testConfig.atProto.publishing.assets = [
                program({ source: write('weather2.ts', newer), manifest: Manifest }),
            ];
            assert.deepEqual((await call(Assets.publishAssets)).added, [sha(Module)]);
            assert.equal(
                repo[Item][sha(Module)].value.versions[1].file.sha256,
                sha(newer)
            );
        });
    });

    describe("the board's own value types", () => {
        const Pond = {
            version: 1,
            category: 'game',
            fields: [
                {
                    name: 'caught',
                    label: 'Fish caught',
                    kind: 'number',
                    min: 0,
                    max: 1000000,
                    unit: 'fish',
                },
                { name: 'biting', label: 'Biting', kind: 'boolean' },
            ],
        };
        const typeBody = (v = Pond) => Buffer.from(JSON.stringify(v));
        const type = (more = {}, body = typeBody()) =>
            Object.assign(
                {
                    type: write('fishing.type.json', body),
                    name: 'Fishing pond',
                    description: 'What the pond has given up today',
                    themes: ['fishing'],
                    licence: { id: 'CC0-1.0' },
                },
                more
            );

        it('publishes a type: its file, keyed by its hash, of kind type', async () => {
            testConfig.atProto.publishing.assets = [type()];
            const result = await call(Assets.publishAssets);
            assert.deepEqual(result.added, [sha(typeBody())]);
            const r = repo[Item][sha(typeBody())].value;
            assert.equal(r.kind, 'type');
            assert.equal(r.name, 'Fishing pond');
            assert.deepEqual(r.themes, ['fishing']);
            assert.deepEqual(
                r.versions.map(v => [v.form, v.file.sha256, v.file.mediaType]),
                [['type', sha(typeBody()), 'application/json']]
            );
            assert.equal(uploadTypes[sha(typeBody())], 'application/json');
            assert.equal(r.permissions.copy, 'anyone', 'an open licence');
            //  unchanged: kept; changed: a new record, the old one deleted
            assert.deepEqual((await call(Assets.publishAssets)).kept, [sha(typeBody())]);
            const v2 = typeBody({ ...Pond, version: 2 });
            testConfig.atProto.publishing.assets = [type({}, v2)];
            const again = await call(Assets.publishAssets);
            assert.deepEqual(again.added, [sha(v2)]);
            assert.deepEqual(again.removed, [sha(typeBody())]);
        });

        it("publishes a program naming the board's own type by its file, as its address", async () => {
            testConfig.atProto.publishing.assets = [
                type(),
                program({
                    manifest: {
                        fetch: [],
                        values: { type: write('fishing.type.json', typeBody()) },
                    },
                }),
            ];
            const result = await call(Assets.publishAssets);
            assert.deepEqual(result.refused, []);
            assert.deepEqual(result.added.sort(), [sha(Module), sha(typeBody())].sort());
            assert.equal(
                repo[Item][sha(Module)].value.manifest.values,
                `at://did:plc:board/${Item}/${sha(typeBody())}`
            );
            //  unchanged, both are kept
            assert.deepEqual(
                (await call(Assets.publishAssets)).kept.sort(),
                [sha(Module), sha(typeBody())].sort()
            );
        });

        it('refuses a type the hub would not take, or an entry that is a type and more', async () => {
            const refused = async (entry, why) => {
                testConfig.atProto.publishing.assets = [entry];
                const result = await call(Assets.publishAssets);
                assert.deepEqual(result.added, []);
                assert.match(result.refused[0].reason, why);
            };
            await refused(type({}, Buffer.from('not json')), /not JSON/);
            await refused(type({}, typeBody({ ...Pond, version: 0 })), /"version"/);
            await refused(type({}, typeBody({ ...Pond, fields: [] })), /1 to 16/);
            await refused(
                type(
                    {},
                    typeBody({ ...Pond, fields: [{ name: 'Caught', kind: 'number' }] })
                ),
                /"name"/
            );
            await refused(
                type({}, typeBody({ ...Pond, fields: [{ name: 'c', kind: 'colour' }] })),
                /"kind"/
            );
            await refused(
                type({}, Buffer.alloc(17 * 1024, 32)),
                /over the limit .*the most a type may be/
            );
            await refused(type({ art: 'x.ans' }), /an entry is one of them/);
            await refused(
                program({
                    manifest: {
                        fetch: [],
                        values: { type: write('bad.type.json', Buffer.from('{}')) },
                    },
                }),
                /the type its manifest names: the type's "version"/
            );
            await refused(
                program({ manifest: { fetch: [], values: {} } }),
                /by its file/
            );
        });

        it("publishes the board's own types among a program's other types, as their addresses", async () => {
            const log = Buffer.from(
                JSON.stringify({
                    version: 1,
                    category: 'game',
                    fields: [{ name: 'note', kind: 'text', maxLength: 40 }],
                })
            );
            testConfig.atProto.publishing.assets = [
                type(),
                type({ type: write('log.type.json', log), name: 'Log' }),
                program({
                    manifest: {
                        fetch: [],
                        values: { type: write('log.type.json', log) },
                        moreValues: [
                            { type: write('fishing.type.json', typeBody()) },
                            'status',
                        ],
                    },
                }),
            ];
            const result = await call(Assets.publishAssets);
            assert.deepEqual(result.refused, []);
            const m = repo[Item][sha(Module)].value.manifest;
            assert.equal(m.values, `at://did:plc:board/${Item}/${sha(log)}`);
            assert.deepEqual(m.moreValues, [
                `at://did:plc:board/${Item}/${sha(typeBody())}`,
                'status',
            ]);
        });

        it("refuses a type whose showsAs is not one, and a type named twice among a program's", async () => {
            testConfig.atProto.publishing.assets = [
                type(
                    {},
                    typeBody({
                        ...Pond,
                        showsAs: { type: 'counter', fields: { value: 'bait' } },
                    })
                ),
            ];
            assert.match(
                (await call(Assets.publishAssets)).refused[0].reason,
                /"showsAs"/
            );
            const path = write('fishing.type.json', typeBody());
            testConfig.atProto.publishing.assets = [
                program({
                    manifest: {
                        fetch: [],
                        values: 'counter',
                        moreValues: [{ type: path }, { type: path }],
                    },
                }),
            ];
            assert.match(
                (await call(Assets.publishAssets)).refused[0].reason,
                /each once/
            );
            //  and a showsAs that is one is published
            testConfig.atProto.publishing.assets = [
                type(
                    {},
                    typeBody({
                        ...Pond,
                        showsAs: {
                            type: 'counter',
                            fields: { value: 'caught', unit: { is: 'fish' } },
                        },
                    })
                ),
            ];
            assert.equal((await call(Assets.publishAssets)).added.length, 1);
        });

        it('publishes a new version naming the one it follows, by its record', async () => {
            testConfig.atProto.publishing.assets = [type()];
            await call(Assets.publishAssets);
            const before = repo[Item][sha(typeBody())];
            const v2 = typeBody({ ...Pond, version: 2 });
            const old = write('fishing.v1.type.json', typeBody());
            testConfig.atProto.publishing.assets = [type({ follows: old }, v2)];
            const result = await call(Assets.publishAssets);
            assert.deepEqual(result.added, [sha(v2)]);
            assert.deepEqual(repo[Item][sha(v2)].value.source, {
                uri: `at://did:plc:board/${Item}/${sha(typeBody())}`,
                cid: before.cid,
            });
            //  following itself is refused
            testConfig.atProto.publishing.assets = [
                type({ follows: write('same.json', v2) }, v2),
            ];
            assert.match(
                (await call(Assets.publishAssets)).refused[0].reason,
                /follows itself/
            );
        });

        it("holds back deleting a published type while a listed one can't be read", async () => {
            testConfig.atProto.publishing.assets = [type()];
            await call(Assets.publishAssets);
            fs.rmSync(paths.join(root, 'fishing.type.json'));
            const result = await call(Assets.publishAssets);
            assert.deepEqual(result.held, [sha(typeBody())]);
            assert.ok(repo[Item][sha(typeBody())], 'still published');
        });
    });

    describe('live objects', () => {
        const berlin = (more = {}) =>
            Object.assign(
                {
                    name: 'berlin',
                    title: 'Weather in Berlin',
                    program: write('weather.wasm', Module),
                    input: { name: 'Berlin' },
                    interval: 900,
                },
                more
            );

        it("publishes an object naming its program by the module's hash and the board's own record", async () => {
            testConfig.atProto.publishing.objects = [berlin()];
            const result = await call(Objects.publishObjects);
            assert.deepEqual(result.added, ['berlin']);
            const r = repo[ObjectType].berlin.value;
            assert.equal(r.$type, ObjectType);
            assert.equal(r.title, 'Weather in Berlin');
            assert.deepEqual(r.program, {
                sha256: sha(Module),
                uri: `at://did:plc:board/${Item}/${sha(Module)}`,
            });
            assert.deepEqual(r.input, { name: 'Berlin' });
            assert.equal(r.interval, 900);
            assert.deepEqual(r.look, { kind: 'badge' });
        });

        it('keeps the interval within a minute and a day', async () => {
            const intervals = async interval => {
                testConfig.atProto.publishing.objects = [berlin({ interval })];
                await call(Objects.publishObjects);
                return repo[ObjectType].berlin.value.interval;
            };
            assert.equal(await intervals(30), 60);
            assert.equal(await intervals(7 * 24 * 60 * 60), 24 * 60 * 60);
            assert.equal(
                await intervals('often'),
                600,
                'not a number: every ten minutes'
            );
        });

        it('publishes an object without an interval, and asks for a grid look', async () => {
            testConfig.atProto.publishing.objects = [
                berlin({ name: 'chess', interval: 'none', look: 'grid' }),
            ];
            await call(Objects.publishObjects);
            const r = repo[ObjectType].chess.value;
            assert.equal('interval' in r, false, 'runs only when someone uses it');
            assert.deepEqual(r.look, { kind: 'grid' });
            //  published again, unchanged, it isn't written again
            assert.deepEqual((await call(Objects.publishObjects)).added, []);
            testConfig.atProto.publishing.objects = [berlin({ look: 'model' })];
            await call(Objects.publishObjects);
            assert.deepEqual(repo[ObjectType].berlin.value.look, { kind: 'badge' });
        });

        it("names a mob's own model by hash with its credit, lists it for the manifest, and refuses a credit without a model", async () => {
            //  the least a hub's check takes: a glTF 2 header giving its own length
            const glb = Buffer.alloc(12);
            glb.write('glTF', 0, 'latin1');
            glb.writeUInt32LE(2, 4);
            glb.writeUInt32LE(12, 8);
            const model = write('botdog.glb', glb);
            const credit = {
                text: 'Botdog by Nikki Morin',
                url: 'https://poly.pizza/m/1l7swaPrFcx',
                licence: 'CC-BY-3.0',
                licenceUrl: 'https://creativecommons.org/licenses/by/3.0/',
            };
            testConfig.atProto.publishing.objects = [
                berlin({ name: 'dog', model, modelCredit: credit }),
                berlin({ name: 'cat', modelCredit: credit }),
                berlin({
                    name: 'fox',
                    model: write('bad.glb', Buffer.from('not a model')),
                }),
            ];
            const result = await call(Objects.publishObjects);
            const r = repo[ObjectType].dog.value;
            assert.deepEqual(r.model, {
                sha256: sha(glb),
                size: 12,
                mediaType: 'model/gltf-binary',
            });
            assert.deepEqual(r.modelCredit, credit);
            assert.deepEqual(
                result.files.map(f => [f.kind, f.sha256, f.for, f.path]),
                [['model', sha(glb), `at://did:plc:board/${ObjectType}/dog`, model]]
            );
            assert.deepEqual(
                result.refused.map(x => x.entry),
                ['cat', 'fox'],
                'a credit with no model refused; a bad model left out, the object kept'
            );
            assert.equal(repo[ObjectType].cat, undefined);
            assert.equal(repo[ObjectType].fox.value.model, undefined);
            const again = await call(Objects.publishObjects);
            assert.ok(again.kept.includes('dog'));
            assert.equal(again.files.length, 1, 'listed while unchanged too');
        });

        it("names its maker's lighter model with its own credit, lists both, and leaves out a bad one", async () => {
            const glbOf = n => {
                const b = Buffer.alloc(12 + n);
                b.write('glTF', 0, 'latin1');
                b.writeUInt32LE(2, 4);
                b.writeUInt32LE(12 + n, 8);
                return b;
            };
            const full = glbOf(0);
            const light = glbOf(4);
            const model = write('dog.glb', full);
            const modelLow = write('dog-low.glb', light);
            const lowCredit = { text: 'Low dog by Ben', licence: 'CC0-1.0' };
            testConfig.atProto.publishing.objects = [
                berlin({ name: 'dog', model, modelLow, modelLowCredit: lowCredit }),
                berlin({ name: 'cat', modelLow }),
                berlin({ name: 'owl', model, modelLowCredit: lowCredit }),
                berlin({
                    name: 'fox',
                    model,
                    modelLow: write('bad-low.glb', Buffer.from('not a model')),
                }),
            ];
            const result = await call(Objects.publishObjects);
            const r = repo[ObjectType].dog.value;
            assert.deepEqual(r.modelLow, {
                sha256: sha(light),
                size: 16,
                mediaType: 'model/gltf-binary',
            });
            assert.deepEqual(r.modelLowCredit, lowCredit);
            assert.deepEqual(
                result.files
                    .filter(f => f.for.endsWith('/dog'))
                    .map(f => [f.kind, f.sha256]),
                [
                    ['model', sha(full)],
                    ['model', sha(light)],
                ]
            );
            assert.deepEqual(
                result.refused.map(x => x.entry),
                ['cat', 'owl', 'fox'],
                'no model, or a credit without its file, refused; a bad lighter model left out'
            );
            assert.equal(repo[ObjectType].cat, undefined);
            assert.equal(repo[ObjectType].owl, undefined);
            assert.ok(repo[ObjectType].fox.value.model, 'the object kept with its model');
            assert.equal(repo[ObjectType].fox.value.modelLow, undefined);
        });

        it("says how tall its model is drawn, in centimetres, where it's given (the hub's H46)", async () => {
            const b = Buffer.alloc(12);
            b.write('glTF', 0, 'latin1');
            b.writeUInt32LE(2, 4);
            b.writeUInt32LE(12, 8);
            const model = write('pet.glb', b);
            testConfig.atProto.publishing.objects = [
                berlin({ name: 'dog', model, height: 0.8 }),
                berlin({ name: 'cat', model }),
                berlin({ name: 'giant', model, height: 40 }),
                berlin({ name: 'ghost', height: 1.2 }),
            ];
            const result = await call(Objects.publishObjects);
            assert.equal(repo[ObjectType].dog.value.heightCm, 80);
            assert.equal(
                repo[ObjectType].cat.value.heightCm,
                undefined,
                'as its file is'
            );
            assert.deepEqual(
                result.refused.map(x => x.entry),
                ['giant', 'ghost'],
                'too tall, or a height with no model, refused'
            );
        });

        it('publishes a mob as written, for the hub to check, and refuses one without its home or line', async () => {
            const mob = {
                home: 'garden',
                roams: ['garden', 'entry'],
                short: 'A small robot dog is sniffing around here.',
                long: 'A knee-high robot dog with felt ears.',
                handlers: ['board:coolbbs'],
            };
            testConfig.atProto.publishing.objects = [
                berlin({ name: 'dog', title: 'The robot dog', interval: 'none', mob }),
                berlin({ name: 'nohome', mob: { short: 'A cat.' } }),
                berlin({ name: 'list', mob: ['garden'] }),
                berlin({
                    name: 'huge',
                    mob: { home: 'garden', short: 'x', long: 'x'.repeat(5000) },
                }),
            ];
            const result = await call(Objects.publishObjects);
            assert.deepEqual(result.added, ['dog']);
            assert.deepEqual(repo[ObjectType].dog.value.mob, mob);
            const reasons = result.refused.map(r => `${r.entry}: ${r.reason}`).join('\n');
            assert.match(reasons, /nohome: its "mob" is/);
            assert.match(reasons, /list: its "mob" is/);
            assert.match(reasons, /huge: its "mob" is .* at most 4096 bytes/);
            //  an object without one has none
            testConfig.atProto.publishing.objects = [berlin()];
            await call(Objects.publishObjects);
            assert.equal('mob' in repo[ObjectType].berlin.value, false);
        });

        it('publishes who may use each action, and refuses what is not sets of people', async () => {
            testConfig.atProto.publishing.objects = [
                berlin({ who: { cast: ['board:coolbbs'] } }),
                berlin({ name: 'bad', who: { cast: 'board:coolbbs' } }),
                berlin({ name: 'worse', who: { 'Not A Name': ['board:coolbbs'] } }),
            ];
            const result = await call(Objects.publishObjects);
            assert.deepEqual(result.added, ['berlin']);
            assert.deepEqual(repo[ObjectType].berlin.value.who, {
                cast: ['board:coolbbs'],
            });
            assert.equal(result.refused.length, 2);
            assert.match(result.refused[0].reason, /its "who" is/);
        });

        it('publishes where its program may run, in order, and refuses places hubs do not know', async () => {
            testConfig.atProto.publishing.objects = [
                berlin({ run: ['own', 'hub'] }),
                berlin({ name: 'plain' }),
                berlin({ name: 'moon', run: ['moon'] }),
                berlin({ name: 'twice', run: ['hub', 'hub'] }),
                berlin({ name: 'word', run: 'hub' }),
            ];
            const result = await call(Objects.publishObjects);
            assert.deepEqual(result.added.sort(), ['berlin', 'plain']);
            assert.deepEqual(repo[ObjectType].berlin.value.run, ['own', 'hub']);
            assert.equal(repo[ObjectType].plain.value.run, undefined, 'none: the hub');
            assert.equal(result.refused.length, 3);
            assert.match(result.refused[0].reason, /its "run" is/);
        });

        it("writes who as a list and a mob's speed in cm/s under the final names", () => {
            const { objectToFinal } = require('../core/atproto/shapes.js');
            assert.deepEqual(
                objectToFinal({
                    title: 'A dog',
                    who: { pet: ['board:coolbbs'] },
                    mob: {
                        home: 'hall',
                        short: 'A dog.',
                        roams: 'any',
                        speed: { walk: 1.4, run: 4 },
                    },
                }),
                {
                    title: 'A dog',
                    who: [{ action: 'pet', sets: ['board:coolbbs'] }],
                    mob: {
                        home: 'hall',
                        short: 'A dog.',
                        roams: ['*'],
                        speed: { walk: 140, run: 400 },
                    },
                }
            );
            testConfig.atProto.publishing.nsidPrefix = 'nexus.cyberspace';
            try {
                const r = Objects.buildObject(
                    {
                        title: 'A dog',
                        program: { sha256: 'a'.repeat(64) },
                        input: {},
                        interval: null,
                        who: { pet: ['board:coolbbs'] },
                    },
                    'did:plc:board',
                    testConfig
                );
                assert.equal(r.$type, 'nexus.cyberspace.world.object');
                assert.equal(
                    r.program.uri,
                    `at://did:plc:board/nexus.cyberspace.asset.item/${'a'.repeat(64)}`
                );
                assert.deepEqual(r.who, [{ action: 'pet', sets: ['board:coolbbs'] }]);
            } finally {
                testConfig.atProto.publishing.nsidPrefix = 'nexus.cyberspace.dev';
            }
        });

        it("names another account's program by its hash and DID", async () => {
            const hash = 'a'.repeat(64);
            testConfig.atProto.publishing.objects = [
                berlin({ program: { sha256: hash, did: 'did:plc:framework' } }),
            ];
            await call(Objects.publishObjects);
            assert.equal(
                repo[ObjectType].berlin.value.program.uri,
                `at://did:plc:framework/${Item}/${hash}`
            );
        });

        it('writes a changed object again, leaves an unchanged one, and deletes one taken off the list', async () => {
            testConfig.atProto.publishing.objects = [
                berlin(),
                berlin({ name: 'paris', title: 'Paris', input: { name: 'Paris' } }),
            ];
            await call(Objects.publishObjects);
            testConfig.atProto.publishing.objects = [
                berlin({ input: { latitude: 52.52, longitude: 13.41 } }),
            ];
            const result = await call(Objects.publishObjects);
            assert.deepEqual(result.changed, ['berlin']);
            assert.deepEqual(result.removed, ['paris']);
            assert.deepEqual(repo[ObjectType].berlin.value.input, {
                latitude: 52.52,
                longitude: 13.41,
            });
            const again = await call(Objects.publishObjects);
            assert.deepEqual(again.kept, ['berlin']);
            assert.deepEqual(again.changed, []);
        });

        it('refuses entries it cannot publish as written, and publishes the rest', async () => {
            testConfig.atProto.publishing.objects = [
                berlin({ name: 'has spaces' }),
                berlin({ name: 'list', input: ['Berlin'] }),
                berlin({ name: 'big', input: { name: 'x'.repeat(2000) } }),
                berlin({ name: 'gone', program: paths.join(root, 'missing.wasm') }),
                berlin({ name: 'badhash', program: { sha256: 'xyz' } }),
                berlin(),
                berlin(),
            ];
            const result = await call(Objects.publishObjects);
            assert.deepEqual(result.added, ['berlin']);
            const reasons = result.refused.map(r => `${r.entry}: ${r.reason}`).join('\n');
            assert.match(reasons, /its "name" is its key/);
            assert.match(reasons, /list: its "input" is an object/);
            assert.match(reasons, /big: its "input" is more than 1024 bytes/);
            assert.match(reasons, /gone: its program, .* can't be read/);
            assert.match(reasons, /badhash: its "program" is a path/);
            assert.match(reasons, /berlin: another object has the same "name"/);
        });

        it('needs the account to allow live objects, and asks to connect it again if not', async () => {
            const { boardScope } = require('../core/atproto/const.js');
            const all = boardScope('nexus.cyberspace.dev').split(' ');
            grant(all.filter(s => s !== `repo:${ObjectType}`).join(' '));
            testConfig.atProto.publishing.objects = [berlin()];
            await assert.rejects(call(Objects.publishObjects), /connect it again/);
            assert.deepEqual(Publishing.missingPermissions(), [`repo:${ObjectType}`]);
            grant(all.join(' '));
            assert.deepEqual((await call(Objects.publishObjects)).added, ['berlin']);
        });

        it('publishes the art, then the objects, once the account is connected again', async () => {
            const { boardScope } = require('../core/atproto/const.js');
            const all = boardScope('nexus.cyberspace.dev').split(' ');
            testConfig.atProto.publishing.assets = [program()];
            testConfig.atProto.publishing.objects = [berlin()];
            AtProtoOAuth.isBoardReady = () => true;
            const publishContent = Publishing.publishContent;
            const connected = (scope, identity) =>
                new Promise((resolve, reject) => {
                    grant(scope);
                    Publishing.publishContent = cb =>
                        publishContent(() => {
                            cb();
                            resolve();
                        });
                    Publishing.connectBoardAccount(identity, err => err && reject(err));
                });
            try {
                //  without the objects' permission: the art only
                await connected(all.filter(s => s !== `repo:${ObjectType}`).join(' '), {
                    did: 'did:plc:board',
                    handle: 'board.example',
                });
                assert.ok(repo[Item][sha(Module)]);
                assert.equal(undefined, (repo[ObjectType] || {}).berlin);
                //  connected again, allowing them: the object too
                await connected(all.join(' '), {
                    did: 'did:plc:board',
                    handle: 'board.example',
                });
                assert.equal(repo[ObjectType].berlin.value.title, 'Weather in Berlin');
            } finally {
                Publishing.publishContent = publishContent;
                AtProtoOAuth.isBoardReady = saved.isBoardReady;
            }
        });
    });
});
