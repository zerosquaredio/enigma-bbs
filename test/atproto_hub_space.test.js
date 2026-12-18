'use strict';

const { strict: assert } = require('assert');
const http = require('http');
const WebSocket = require('ws');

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

function fakeUser(username, props = {}) {
    const properties = Object.assign({ [UserProps.AtProtoHubPresence]: '1' }, props);
    return { username, getProperty: name => properties[name] };
}

const Alice = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const Bob = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 3000) {
    for (let i = 0; i < ms / 10; i++) {
        if (check()) {
            return;
        }
        await wait(10);
    }
    assert.fail(`timed out: ${what}`);
}

function snapshot(extra = {}) {
    return Object.assign(
        {
            $type: 'nexus.cyberspace.dev.space.snapshot',
            version: 1,
            seq: 1,
            you: `person:${Alice}`,
            entities: [
                { id: 'room:#space', type: 'room', name: '#space' },
                {
                    id: 'leaf:coolbbs',
                    type: 'leaf',
                    name: 'coolbbs',
                    title: 'Cool BBS',
                    online: true,
                },
                {
                    id: 'leaf:quietbbs',
                    type: 'leaf',
                    name: 'quietbbs',
                    title: null,
                    online: false,
                },
                {
                    id: `person:${Alice}`,
                    type: 'person',
                    label: '@alice.example',
                    did: Alice,
                    kind: 'account',
                },
                {
                    id: 'person:via:coolbbs:1',
                    type: 'person',
                    label: 'bob via coolbbs',
                    did: null,
                    kind: 'via',
                },
            ],
            presence: [
                {
                    id: 'p1',
                    person: `person:${Alice}`,
                    place: 'leaf:coolbbs',
                    since: null,
                    source: 'bbs',
                },
                {
                    id: 'p2',
                    person: 'person:via:coolbbs:1',
                    place: 'leaf:coolbbs',
                    since: null,
                    source: 'bbs',
                },
                {
                    id: 'p3',
                    person: `person:${Alice}`,
                    place: 'room:#space',
                    since: null,
                    source: 'chat',
                },
            ],
            groups: [],
            links: [],
        },
        extra
    );
}

describe('The hub space door', () => {
    let previousConfigGet;
    let HubSpace;

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        delete require.cache[require.resolve('../core/atproto/hub_presence.js')];
        delete require.cache[require.resolve('../core/atproto/hub_space.js')];
        HubSpace = require('../core/atproto/hub_space.js');
        HubSpace._setRetryMs(() => 20);
    });

    after(() => configModule._popTestConfig(previousConfigGet));

    beforeEach(() => {
        testConfig = baseConfig();
    });

    describe('who it is for', () => {
        it('names the member to the hub as the presence report does', () => {
            const found = HubSpace.memberQuery(
                fakeUser('alice', { [UserProps.AtProtoDid]: Alice })
            );
            assert.equal(
                found.query.toString(),
                `bbs=coolbbs&did=${encodeURIComponent(Alice)}`
            );
            assert.equal(found.did, Alice);
            assert.equal(found.settings.origin, 'https://hub.example.net');

            testConfig.atProto.hub.presence.includeLocalUsers = true;
            const local = HubSpace.memberQuery(fakeUser('dave'));
            assert.equal(local.query.toString(), 'bbs=coolbbs&user=dave');
            assert.equal(local.did, null);
        });

        it('says why not, when the hub would not let them in', () => {
            const reason = user => HubSpace.memberQuery(user).reason;
            assert.equal(reason(fakeUser('dave')), HubSpace.Reasons.noAccount);
            assert.equal(
                reason(
                    fakeUser('alice', {
                        [UserProps.AtProtoDid]: Alice,
                        [UserProps.AtProtoHubPresence]: undefined,
                    })
                ),
                HubSpace.Reasons.notShown
            );
            assert.equal(
                reason(
                    fakeUser('alice', {
                        [UserProps.AtProtoDid]: Alice,
                        [UserProps.AtProtoHubWithheld]: '1',
                    })
                ),
                HubSpace.Reasons.withheld
            );
            testConfig.atProto.hub.presence.enabled = false;
            assert.equal(
                reason(fakeUser('alice', { [UserProps.AtProtoDid]: Alice })),
                HubSpace.Reasons.notEnabled
            );
        });
    });

    describe('the map', () => {
        it('keeps the model from a snapshot and its changes', () => {
            const model = new HubSpace.SpaceModel();
            assert.equal(
                model.apply({ $type: 'x.change', version: 1, put: {}, remove: {} }),
                false,
                'nothing before a snapshot'
            );
            assert.equal(model.apply(snapshot()), true);
            assert.deepEqual(
                model.places().map(p => p.id),
                ['room:#space', 'leaf:coolbbs', 'leaf:quietbbs']
            );
            assert.deepEqual(
                model.peopleAt('leaf:coolbbs').map(p => p.label),
                ['@alice.example', 'bob via coolbbs']
            );
            model.apply({
                $type: 'nexus.cyberspace.dev.space.change',
                version: 1,
                put: {},
                remove: { presence: ['p1', 'p2'] },
            });
            assert.deepEqual(model.peopleAt('leaf:coolbbs'), []);
            assert.equal(
                model.apply(Object.assign(snapshot(), { version: 2 })),
                false,
                'only version 1'
            );
        });

        it("draws a board's live objects beneath it, in words, stale ones greyed", () => {
            const weather = (id, values, more = {}) =>
                Object.assign(
                    {
                        id: `object:did:plc:cool/${id}`,
                        type: 'object',
                        owner: 'leaf:coolbbs',
                        title: `Weather in ${id}`,
                        kind: 'weather',
                        zone: null,
                        look: {
                            badge: true,
                            credit: [
                                {
                                    text: 'Weather data by Open-Meteo.com',
                                    url: 'https://open-meteo.com/',
                                },
                            ],
                        },
                        values,
                        updatedAt: '2026-11-27T17:05:00Z',
                        stale: false,
                        page: `/objects/coolbbs/${id}`,
                    },
                    more
                );
            const model = new HubSpace.SpaceModel();
            const base = snapshot();
            model.apply(
                snapshot({
                    entities: [
                        ...base.entities,
                        weather('Berlin', { temperature: -0.8, code: 3, isDay: false }),
                        weather('Rome', { temperature: 14.2, code: 61 }, { stale: true }),
                        weather(
                            'Nowhere',
                            {},
                            {
                                look: { badge: true, credit: [] },
                                title: 'A |12red|07 title\u001b[5m',
                            }
                        ),
                    ],
                })
            );
            const lines = HubSpace.renderMap(model, { width: 76, height: 20 }).split(
                '\n'
            );
            const at = lines.findIndex(l => /Cool BBS/.test(l));
            assert.deepEqual(lines.slice(at + 1, at + 5), [
                '  |03Weather in Berlin: overcast, -0.8°C (31°F)',
                '  |03A ||12red||07 title[5m: no reading yet',
                '  |08Weather in Rome: rain, 14.2°C (58°F), not updated lately',
                '  |08Weather data by Open-Meteo.com',
            ]);
            //  each line fits
            for (const line of lines) {
                assert.ok(
                    require('../core/color_codes.js').pipeStringLength(line) <= 76,
                    line
                );
            }
        });

        it('says the other shared types in words, and every type an object has', () => {
            const object = (id, kind, values, extra = {}) => ({
                id: `object:did:plc:cool/${id}`,
                type: 'object',
                owner: 'leaf:coolbbs',
                title: id,
                kind,
                zone: null,
                look: { badge: true, credit: [] },
                values,
                updatedAt: '2026-11-28T12:00:00Z',
                stale: false,
                page: `/objects/coolbbs/${id}`,
                ...extra,
            });
            const model = new HubSpace.SpaceModel();
            const base = snapshot();
            model.apply(
                snapshot({
                    entities: [
                        ...base.entities,
                        object('Online', 'counter', { value: 1234, unit: 'players' }),
                        object(
                            'Board',
                            'chess',
                            { state: 'playing', turn: 'white', white: '@ana', moves: 12 },
                            {
                                kinds: ['chess', 'status'],
                                more: {
                                    status: { text: 'White to move', state: 'neutral' },
                                },
                            }
                        ),
                        object('Server', 'status', { text: 'Up', state: 'good' }),
                        object('Load', 'gauge', { value: 3, max: 8, unit: 'jobs' }),
                        object('Coin', 'price', {
                            amount: 61200.5,
                            currency: 'USD',
                            change: -2,
                            period: '24h',
                        }),
                        object(
                            'Station',
                            'weather',
                            { temperature: 4.2 },
                            {
                                kinds: ['weather', 'counter'],
                                more: { counter: { value: 12, unit: 'readings' } },
                            }
                        ),
                    ],
                })
            );
            const lines = HubSpace.renderMap(model, { width: 76, height: 20 }).split(
                '\n'
            );
            const at = lines.findIndex(l => /Cool BBS/.test(l));
            assert.deepEqual(lines.slice(at + 1, at + 7), [
                '  |03Board: @ana (white) against no one (black), 12 moves made, White to move',
                '  |03Coin: 61,200.5 USD, down 2% over 24h',
                '  |03Load: 3 jobs of 0 to 8',
                '  |03Online: 1,234 players',
                '  |03Server: Up (good)',
                '  |03Station: 4.2°C (40°F), 12 readings',
            ]);
        });

        it("with places, puts the member's place first and finds what is in it", () => {
            const model = new HubSpace.SpaceModel();
            const zone = (id, title, extra = {}) => ({
                id: `zone:${id}`,
                type: 'zone',
                name: id,
                title,
                description: '',
                owner: null,
                open: true,
                exits: [],
                room: `#p-${id}`,
                entry: false,
                ...extra,
            });
            model.apply({
                $type: 'nexus.cyberspace.dev.space.snapshot',
                version: 1,
                seq: 1,
                you: 'person:me',
                entities: [
                    {
                        id: 'leaf:coolbbs',
                        type: 'leaf',
                        name: 'coolbbs',
                        title: 'Cool BBS',
                        online: true,
                        zone: 'zone:entry',
                    },
                    zone('entry', 'The Entryway', {
                        entry: true,
                        exits: [{ name: 'north', to: 'zone:garden' }],
                    }),
                    zone('garden', 'The Garden'),
                    {
                        id: 'person:me',
                        type: 'person',
                        label: '@me.example',
                        did: 'did:plc:me',
                        kind: 'account',
                    },
                    {
                        id: 'person:ana',
                        type: 'person',
                        label: '@ana.example',
                        did: 'did:plc:ana',
                        kind: 'account',
                    },
                ],
                presence: [
                    {
                        id: 'a',
                        person: 'person:me',
                        place: 'zone:garden',
                        source: 'world',
                        near: 'exit:south',
                    },
                    {
                        id: 'b',
                        person: 'person:ana',
                        place: 'zone:garden',
                        source: 'world',
                        near: 'person:me',
                    },
                ],
                groups: [],
                links: [],
            });
            assert.equal(model.myZone().id, 'zone:garden');
            assert.deepEqual(
                model.places().map(p => p.id),
                ['zone:garden', 'zone:entry', 'leaf:coolbbs']
            );
            assert.equal(model.findHere('ana'), 'person:ana');
            assert.equal(model.findHere('@AN'), 'person:ana');
            assert.equal(model.findHere('cool'), null, 'the board is in the entryway');
            assert.equal(model.nameOf('exit:south'), 'the way south');
            const lines = HubSpace.renderMap(model, { width: 76, height: 8 }).split('\n');
            assert.match(
                lines[0],
                /^\|11The Garden +\|08you here +\|14@me\.example\|08, \|07@ana\.example$/
            );
            assert.match(lines[1], /^\|11The Entryway +\|08place +\|08nobody$/);
        });

        it('draws a line a place, the viewer picked out, cut to fit', () => {
            const model = new HubSpace.SpaceModel();
            model.apply(snapshot());
            const lines = HubSpace.renderMap(model, { width: 76, height: 8 }).split('\n');
            assert.equal(lines.length, 3);
            assert.match(lines[0], /^\|11#space +\|08chat +\|14@alice\.example$/);
            assert.match(
                lines[1],
                /^\|15Cool BBS +\|08online +\|14@alice\.example\|08, \|07bob via coolbbs$/
            );
            assert.match(lines[2], /^\|08quietbbs +\|08offline +\|08nobody$/);

            const crowded = new HubSpace.SpaceModel();
            const people = Array.from({ length: 30 }, (_, i) => ({
                id: `person:v:${i}`,
                type: 'person',
                label: `person-number-${i}`,
                did: null,
                kind: 'via',
            }));
            crowded.apply(
                snapshot({
                    entities: [snapshot().entities[1], ...people],
                    presence: people.map(p => ({
                        id: `${p.id}@`,
                        person: p.id,
                        place: 'leaf:coolbbs',
                    })),
                })
            );
            const line = HubSpace.renderMap(crowded, { width: 76 });
            assert.match(line, /\+\d+ more$/);
            assert.ok(
                require('../core/color_codes.js').pipeStringLength(line) <= 76 + 12
            );

            const many = new HubSpace.SpaceModel();
            many.apply(
                snapshot({
                    entities: Array.from({ length: 12 }, (_, i) => ({
                        id: `leaf:b${i}`,
                        type: 'leaf',
                        name: `b${i}`,
                        online: true,
                    })),
                    presence: [],
                })
            );
            const rows = HubSpace.renderMap(many, { width: 76, height: 8 }).split('\n');
            assert.equal(rows.length, 8);
            assert.match(rows[7], /and 5 more places/);
        });

        it('never lets text from elsewhere through as codes', () => {
            const model = new HubSpace.SpaceModel();
            const evil = '|14|UN\x1b[2J\x07owned';
            model.apply(
                snapshot({
                    entities: [
                        {
                            id: 'leaf:x',
                            type: 'leaf',
                            name: 'x',
                            title: '|05Bad\x1b[H',
                            online: true,
                        },
                        {
                            id: 'person:e',
                            type: 'person',
                            label: evil,
                            did: null,
                            kind: 'via',
                        },
                    ],
                    presence: [{ id: 'p', person: 'person:e', place: 'leaf:x' }],
                    you: null,
                })
            );
            const text = HubSpace.renderMap(model);
            assert.equal(text.includes('\x1b'), false);
            assert.equal(text.includes('\x07'), false);
            assert.ok(text.includes('||14||UN[2Jowned'));
            assert.ok(text.includes('||05Bad[H'));
            assert.equal(HubSpace.pipeSafe('a|b\r\nc'), 'a||bc');
        });
    });

    describe("a chessboard's board, as text", () => {
        const chess = (values, kind = 'chess') => ({ kind, values });
        const plain = lines => lines.map(l => l.replace(/\|\d\d/g, ''));

        it('draws the position, ranks and files labelled, white in capitals', () => {
            const lines = HubSpace.gridText(
                chess({
                    board: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2',
                    lastMove: 'e7e5',
                })
            );
            assert.deepEqual(plain(lines), [
                '  a b c d e f g h',
                '8 r n b q k b n r',
                '7 p p p p . p p p',
                '6 . . . . . . . .',
                '5 . . . . p . . .',
                '4 . . . . P . . .',
                '3 . . . . . . . .',
                '2 P P P P . P P P',
                '1 R N B Q K B N R',
            ]);
            //  the last move's squares marked, white's and black's pieces apart
            assert.match(lines[2], /\|14\. /, 'e7');
            assert.match(lines[4], /\|14p/, 'e5');
            assert.match(lines[5], /\|15P/);
            assert.match(lines[1], /\|12r/);
        });

        it("says a board type's values by their labels, in its order", () => {
            const o = {
                kind: 'at://did:plc:cool/nexus.cyberspace.dev.asset.item/abc',
                kinds: ['at://did:plc:cool/nexus.cyberspace.dev.asset.item/abc'],
                values: {
                    biting: true,
                    caught: 1234,
                    lastAt: '2026-11-29T11:05:00.000Z',
                    lastBy: 'Ana',
                },
                boardType: {
                    name: 'Fishing pond',
                    fields: [
                        { name: 'caught', label: 'Fish caught', unit: 'fish' },
                        { name: 'lastBy', label: 'Caught by' },
                        { name: 'biting', label: 'Biting' },
                        { name: 'lastAt', label: 'When' },
                    ],
                },
            };
            assert.equal(
                HubSpace.describeObject(o),
                'Fish caught 1,234 fish, Caught by Ana, Biting yes, When 2026-11-29 11:05 UTC'
            );
            assert.equal(HubSpace.describeObject({ ...o, values: {} }), 'no reading yet');
            //  the counter it shows as isn't said again; another board type
            //  is said by its labels
            const log = 'at://did:plc:cool/nexus.cyberspace.dev.asset.item/def';
            assert.equal(
                HubSpace.describeObject({
                    ...o,
                    values: { caught: 3 },
                    kinds: [o.kind, log, 'counter'],
                    more: {
                        counter: { value: 3, unit: 'fish' },
                        [log]: { note: 'Cold' },
                    },
                    boardType: { ...o.boardType, showsAs: 'counter' },
                    boardTypes: {
                        [log]: { name: 'Log', fields: [{ name: 'note', label: 'Note' }] },
                    },
                }),
                'Fish caught 3 fish, Note Cold'
            );
        });

        it('says its clocks, the running one counted down', () => {
            const since = Date.parse('2026-11-29T12:00:00Z');
            const v = {
                turn: 'white',
                whiteClock: 300000,
                blackClock: 3600000,
                clockSince: '2026-11-29T12:00:00.000Z',
            };
            assert.equal(
                HubSpace.clocksText(v, since + 55000),
                'White 4:05 (running), Black 1:00:00'
            );
            assert.equal(
                HubSpace.clocksText({ ...v, clockSince: undefined }, since),
                'White 5:00, Black 1:00:00'
            );
            assert.equal(HubSpace.clocksText({ turn: 'white' }, since), '');
        });

        it('numbers the moves, from the start or a later position', () => {
            assert.equal(
                HubSpace.movesText({ history: 'e4 e5 Nf3 Nc6 Bb5' }),
                '1. e4 e5 2. Nf3 Nc6 3. Bb5'
            );
            assert.equal(
                HubSpace.movesText({
                    history: 'Nf6 Bc4',
                    from: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
                }),
                '2... Nf6 3. Bc4'
            );
            assert.equal(HubSpace.movesText({}), '');
        });

        it('turns it for black, and draws nothing without a position', () => {
            const lines = plain(
                HubSpace.gridText(
                    chess({
                        board: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
                    }),
                    { turned: true }
                )
            );
            assert.equal(lines[0], '  h g f e d c b a');
            assert.equal(lines[1], '1 R N B K Q B N R');
            assert.equal(lines[8], '8 r n b k q b n r');
            assert.equal(HubSpace.gridText(chess({ board: 'nonsense' })), null);
            assert.equal(HubSpace.gridText(chess({})), null);
            assert.equal(
                HubSpace.gridText(
                    chess(
                        {
                            board: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1',
                        },
                        'counter'
                    )
                ),
                null
            );
        });
    });

    describe('connections', () => {
        let server;
        let wss;
        let origin;
        let upgrades;
        let onConnection;
        let refuseWith;
        let refuseBody;

        beforeEach(async () => {
            upgrades = [];
            refuseWith = null;
            refuseBody = '';
            onConnection = () => {};
            wss = new WebSocket.Server({ noServer: true });
            server = http.createServer((req, res) => res.end());
            server.on('upgrade', (req, socket, head) => {
                upgrades.push({
                    url: req.url,
                    auth: req.headers.authorization,
                    origin: req.headers.origin,
                });
                if (refuseWith) {
                    socket.end(
                        `HTTP/1.1 ${refuseWith} No\r\nContent-Length: ${Buffer.byteLength(
                            refuseBody
                        )}\r\n\r\n${refuseBody}`
                    );
                    return;
                }
                wss.handleUpgrade(req, socket, head, ws => onConnection(ws, req));
            });
            await new Promise(r => server.listen(0, '127.0.0.1', r));
            origin = `http://127.0.0.1:${server.address().port}`;
        });

        afterEach(async () => {
            HubSpace._setFetch((...args) => fetch(...args));
            wss.clients.forEach(c => c.terminate());
            await new Promise(r => server.close(r));
        });

        const settings = () => ({ origin, name: 'coolbbs', token: 'hub_secret' });
        const query = () => new URLSearchParams({ bbs: 'coolbbs', did: Alice });

        it('follows the live model with the board token, as the member', async () => {
            let peer;
            onConnection = ws => {
                peer = ws;
                ws.send(JSON.stringify(snapshot()));
            };
            const live = new HubSpace.HubLive(settings(), query());
            const changes = [];
            const ended = [];
            live.on('change', m => changes.push(m.peopleAt('leaf:coolbbs').length));
            live.on('ended', t => ended.push(t));
            live.start();
            await until(() => changes.length, 'the snapshot');
            assert.deepEqual(upgrades[0], {
                url: `/api/bbs/live?bbs=coolbbs&did=${encodeURIComponent(Alice)}`,
                auth: 'Bearer hub_secret',
                origin: undefined,
            });
            peer.send(
                JSON.stringify({
                    $type: 'nexus.cyberspace.dev.space.change',
                    version: 1,
                    put: {},
                    remove: { presence: ['p2'] },
                })
            );
            await until(() => changes.length > 1, 'a change');
            assert.deepEqual(changes, [2, 1]);

            //  dropped: it comes back, with a fresh snapshot
            peer.terminate();
            await until(() => changes.length > 2, 'reconnecting');
            assert.equal(upgrades.length, 2);

            peer.close(HubSpace.AccessEnded, 'access ended');
            await until(() => ended.length, 'the end');
            await wait(100);
            assert.equal(upgrades.length, 2, 'not after access ended');
            live.stop();
        });

        it("keeps the hub's command list, and gives a reply of several lines line by line", async () => {
            let peer;
            onConnection = ws => {
                peer = ws;
                ws.send(JSON.stringify(snapshot()));
            };
            const live = new HubSpace.HubLive(settings(), query());
            const changes = [];
            const lists = [];
            const notices = [];
            live.on('change', () => changes.push(1));
            live.on('commands', c => lists.push(c));
            live.on('notice', t => notices.push(t));
            live.start();
            await until(() => changes.length, 'the snapshot');
            peer.send(
                JSON.stringify({
                    $type: 'nexus.cyberspace.dev.space.commands',
                    version: 1,
                    commands: [
                        {
                            name: 'make',
                            usage: '/make KIND "NAME"',
                            about: 'make a thing',
                        },
                        { name: 'Bad Name', usage: 'x', about: 'y' },
                    ],
                })
            );
            await until(() => lists.length, 'the commands');
            assert.deepEqual(live.commands, [
                { name: 'make', usage: '/make KIND "NAME"', about: 'make a thing' },
            ]);
            peer.send(
                JSON.stringify({
                    $type: 'nexus.cyberspace.dev.space.notice',
                    version: 1,
                    text: '2. made a bench\n1. dug the shed',
                })
            );
            await until(() => notices.length > 1, 'the notice');
            assert.deepEqual(notices, ['2. made a bench', '1. dug the shed']);
            live.stop();
        });

        it('stops when the hub refuses it', async () => {
            refuseWith = 403;
            const live = new HubSpace.HubLive(settings(), query());
            const ended = [];
            live.on('ended', t => ended.push(t));
            live.start();
            await until(() => ended.length, 'the refusal');
            await wait(100);
            assert.equal(upgrades.length, 1);
            assert.equal(ended[0], 'The hub does not let you into its space right now.');
        });

        it('says who blocked the member, as the hub tells it', async () => {
            refuseWith = 403;
            refuseBody = JSON.stringify({
                error: 'The admin of hub.test has blocked you from its common space: |14spam\x1b[2J.',
            });
            const live = new HubSpace.HubLive(settings(), query());
            const ended = [];
            live.on('ended', t => ended.push(t));
            live.start();
            await until(() => ended.length, 'the refusal');
            assert.equal(
                ended[0],
                'The admin of hub.test has blocked you from its common space: |14spam[2J.'
            );

            //  and when it closes the stream for that reason
            refuseWith = null;
            onConnection = ws => {
                ws.send(JSON.stringify(snapshot()));
                setTimeout(
                    () =>
                        ws.close(
                            HubSpace.AccessEnded,
                            'blocked by the admin of hub.test'
                        ),
                    20
                );
            };
            const again = new HubSpace.HubLive(settings(), query());
            const why = [];
            again.on('ended', t => why.push(t));
            again.start();
            await until(() => why.length, 'the close');
            assert.equal(why[0], 'You were blocked by the admin of hub.test.');
        });

        it('talks in the room as the member, naming others as the hub does', async () => {
            const asked = [];
            HubSpace._setFetch(async (url, options) => {
                asked.push({
                    url: String(url),
                    method: options.method || 'GET',
                    auth: options.headers.Authorization,
                });
                if (String(url).includes('/xrpc/nexus.cyberspace.board.getChatTicket')) {
                    return new Response(
                        JSON.stringify({
                            token: 'tok',
                            did: Alice,
                            nick: 'alice-1234',
                            label: '@alice.example',
                            room: '#space',
                            path: '/api/bbs/chat',
                        }),
                        { status: 200 }
                    );
                }
                return new Response(
                    JSON.stringify({
                        here: [{ did: Alice, label: '@alice.example' }],
                        labels: { [Bob]: '@bob.example' },
                    }),
                    { status: 200 }
                );
            });
            const said = [];
            let peer;
            onConnection = ws => {
                peer = ws;
                ws.on('message', data => {
                    for (const line of String(data).split('\r\n').filter(Boolean)) {
                        said.push(line);
                        if (line.startsWith('CAP REQ')) {
                            ws.send(
                                ':freeq CAP * ACK :sasl message-tags server-time echo-message account-tag\r\n'
                            );
                        } else if ('AUTHENTICATE ATPROTO-CHALLENGE' === line) {
                            ws.send('AUTHENTICATE challenge\r\n');
                        } else if (line.startsWith('AUTHENTICATE ')) {
                            ws.send(':freeq 903 alice-1234 :ok\r\n');
                        } else if ('CAP END' === line) {
                            ws.send(':freeq 001 alice-1234 :welcome\r\n');
                        } else if (line.startsWith('JOIN')) {
                            ws.send(':alice-1234!u@h JOIN #space\r\n');
                        }
                    }
                });
            };
            const chat = new HubSpace.HubChat(settings(), query());
            const messages = [];
            const status = [];
            chat.on('message', m => messages.push(m));
            chat.on('status', s => status.push(s));
            chat.start();
            await until(() => status.includes('connected'), 'joining the room');
            assert.deepEqual(asked[0], {
                url: `${origin}/xrpc/nexus.cyberspace.board.getChatTicket?bbs=coolbbs&did=${encodeURIComponent(Alice)}`,
                method: 'POST',
                auth: 'Bearer hub_secret',
            });
            assert.equal(upgrades[0].auth, 'Bearer hub_secret');
            const sasl = said.find(l => /^AUTHENTICATE (?!ATPROTO)/.test(l)).slice(13);
            assert.deepEqual(JSON.parse(Buffer.from(sasl, 'base64url').toString()), {
                did: Alice,
                method: 'web-token',
                signature: 'tok',
            });

            //  named by the DID the server attached, not the nick Bob chose
            peer.send(
                `@account=${Bob};time=2026-11-18T10:00:00.000Z :alice-1234!u@h PRIVMSG #space :hi |14\x1b[2Jthere\r\n`
            );
            await until(() => messages.length, 'the message');
            assert.deepEqual(messages[0], {
                label: '@bob.example',
                text: 'hi |14[2Jthere',
                time: '2026-11-18T10:00:00.000Z',
                own: false,
                action: false,
                channel: null,
            });

            assert.equal(chat.send('hello'), true);
            await until(() => said.includes('PRIVMSG #space :hello'), 'what Alice said');
            assert.equal(chat.send('x'.repeat(401)), false);
            chat.stop();
        });

        it('hides what someone the member muted says', async () => {
            HubSpace._setFetch(async url => {
                if (String(url).includes('/xrpc/nexus.cyberspace.board.getChatTicket')) {
                    return new Response(
                        JSON.stringify({
                            token: 'tok',
                            did: Alice,
                            nick: 'alice-1234',
                            label: '@alice.example',
                            room: '#space',
                            path: '/api/bbs/chat',
                        }),
                        { status: 200 }
                    );
                }
                return new Response(
                    JSON.stringify({
                        here: [{ did: Alice, label: '@alice.example' }],
                        labels: { [Bob]: '@bob.example', 'did:plc:c': '@carol.example' },
                        muted: [Bob],
                    }),
                    { status: 200 }
                );
            });
            let peer;
            onConnection = ws => {
                peer = ws;
                ws.on('message', data => {
                    for (const line of String(data).split('\r\n').filter(Boolean)) {
                        if (line.startsWith('CAP REQ')) {
                            ws.send(':freeq CAP * ACK :sasl\r\n');
                        } else if ('AUTHENTICATE ATPROTO-CHALLENGE' === line) {
                            ws.send('AUTHENTICATE challenge\r\n');
                        } else if (line.startsWith('AUTHENTICATE ')) {
                            ws.send(':freeq 903 alice-1234 :ok\r\n');
                        } else if ('CAP END' === line) {
                            ws.send(':freeq 001 alice-1234 :welcome\r\n');
                        } else if (line.startsWith('JOIN')) {
                            ws.send(':alice-1234!u@h JOIN #space\r\n');
                        }
                    }
                });
            };
            const chat = new HubSpace.HubChat(settings(), query());
            const messages = [];
            chat.on('message', m => messages.push(m.label));
            chat.start();
            await until(() => chat.muted.has(Bob), 'who Alice muted');
            assert.deepEqual(chat.inRoom(), [], 'not herself');
            peer.send(`@account=${Bob} :b!u@h PRIVMSG #space :you can't see me\r\n`);
            peer.send(`@account=did:plc:c :c!u@h PRIVMSG #space :hello\r\n`);
            await until(() => messages.length, 'a message');
            await wait(50);
            assert.deepEqual(messages, ['@carol.example']);
            chat.stop();
        });

        it('leaves out lines said aloud for a member who chose voices as sound only', async () => {
            HubSpace._setFetch(async url => {
                if (String(url).includes('/xrpc/nexus.cyberspace.board.getChatTicket')) {
                    return new Response(
                        JSON.stringify({
                            token: 'tok',
                            did: Alice,
                            nick: 'alice-1234',
                            label: '@alice.example',
                            room: '#space',
                            path: '/api/bbs/chat',
                        }),
                        { status: 200 }
                    );
                }
                return new Response(
                    JSON.stringify({
                        here: [{ did: Alice, label: '@alice.example' }],
                        labels: { [Bob]: '@bob.example' },
                        muted: [],
                        hear: 'audio',
                    }),
                    { status: 200 }
                );
            });
            let peer;
            onConnection = ws => {
                peer = ws;
                ws.on('message', data => {
                    for (const line of String(data).split('\r\n').filter(Boolean)) {
                        if (line.startsWith('CAP REQ')) {
                            ws.send(':freeq CAP * ACK :sasl\r\n');
                        } else if ('AUTHENTICATE ATPROTO-CHALLENGE' === line) {
                            ws.send('AUTHENTICATE challenge\r\n');
                        } else if (line.startsWith('AUTHENTICATE ')) {
                            ws.send(':freeq 903 alice-1234 :ok\r\n');
                        } else if ('CAP END' === line) {
                            ws.send(':freeq 001 alice-1234 :welcome\r\n');
                        } else if (line.startsWith('JOIN')) {
                            ws.send(':alice-1234!u@h JOIN #space\r\n');
                        }
                    }
                });
            };
            const chat = new HubSpace.HubChat(settings(), query());
            const messages = [];
            chat.on('message', m => messages.push(m.text));
            chat.start();
            await until(() => 'audio' === chat.hear, 'what Alice hears');
            peer.send(
                `@account=${Bob} :b!u@h PRIVMSG #space :\x01ACTION says aloud, "over here"\x01\r\n`
            );
            peer.send(`@account=${Bob} :b!u@h PRIVMSG #space :\x01ACTION waves\x01\r\n`);
            peer.send(
                `@account=${Bob} :b!u@h PRIVMSG #space :says aloud, "typed, not said"\r\n`
            );
            await until(() => messages.length >= 2, 'the others');
            await wait(50);
            assert.deepEqual(messages, ['waves', 'says aloud, "typed, not said"']);
            chat.stop();
        });

        it('mutes and reports for the member, with the board token', async () => {
            const asked = [];
            HubSpace._setFetch(async (url, options) => {
                asked.push({
                    url: String(url),
                    method: options.method,
                    auth: options.headers.Authorization,
                    body: options.body,
                });
                return new Response(JSON.stringify({ error: 'No.' }), { status: 403 });
            });
            const reply = await HubSpace.hubCall(
                settings(),
                query(),
                'POST',
                HubSpace.MutePath,
                {
                    person: `person:${Bob}`,
                    mute: true,
                }
            );
            assert.deepEqual(reply, { status: 403, body: { error: 'No.' } });
            assert.deepEqual(asked[0], {
                url: `${origin}/xrpc/nexus.cyberspace.board.mute?bbs=coolbbs&did=${encodeURIComponent(Alice)}`,
                method: 'POST',
                auth: 'Bearer hub_secret',
                body: JSON.stringify({ person: `person:${Bob}`, mute: true }),
            });
        });

        it('sends a moderation command to the hub as typed, for it to read (board 1.4)', async () => {
            const asked = [];
            HubSpace._setFetch(async (url, options) => {
                asked.push({ url: String(url), body: options.body });
                return new Response(JSON.stringify({ said: 'Sent to The Entryway.' }), {
                    status: 200,
                });
            });
            const reply = await HubSpace.hubCall(
                settings(),
                query(),
                'POST',
                HubSpace.ModeratePath,
                { command: 'kick', text: 'bob via coolbbs' }
            );
            assert.deepEqual(reply, {
                status: 200,
                body: { said: 'Sent to The Entryway.' },
            });
            assert.deepEqual(asked[0], {
                url: `${origin}/xrpc/nexus.cyberspace.board.moderate?bbs=coolbbs&did=${encodeURIComponent(Alice)}`,
                body: JSON.stringify({ command: 'kick', text: 'bob via coolbbs' }),
            });
        });

        it('only watches when the hub will not let the member talk', async () => {
            HubSpace._setFetch(
                async () =>
                    new Response(
                        JSON.stringify({
                            error: 'Only members who confirmed this BBS at the hub can chat from it.',
                        }),
                        { status: 403 }
                    )
            );
            const chat = new HubSpace.HubChat(settings(), query());
            const ended = [];
            chat.on('ended', t => ended.push(t));
            chat.start();
            await until(() => ended.length, 'the refusal');
            assert.match(ended[0], /confirmed this BBS/);
            assert.equal(upgrades.length, 0);
        });
    });

    it('finds whom a member means by the name shown', () => {
        const people = [
            { id: 'person:a', label: '@bob.example' },
            { id: 'person:b', label: 'bob via coolbbs' },
            { id: 'person:c', label: 'bob' },
        ];
        assert.deepEqual(HubSpace.findPerson(people, 'Bob via CoolBBS was rude'), {
            person: people[1],
            rest: 'was rude',
        });
        assert.deepEqual(HubSpace.findPerson(people, 'bob.example spam'), {
            person: people[0],
            rest: 'spam',
        });
        assert.equal(HubSpace.findPerson(people, 'bob').person.id, 'person:c');
        assert.equal(HubSpace.findPerson(people, 'bobby'), null);
        assert.equal(HubSpace.findPerson(people, ''), null);
        const model = new HubSpace.SpaceModel();
        model.apply(snapshot());
        assert.deepEqual(model.people(), [
            { id: 'person:via:coolbbs:1', label: 'bob via coolbbs' },
        ]);
    });

    it("talks in its place's room, follows the hub's moves, and keeps its channels", () => {
        HubSpace._setFetch(() =>
            Promise.resolve({ ok: false, json: () => Promise.resolve({}) })
        );
        const chat = new HubSpace.HubChat(
            { origin: 'https://hub.test', token: 't' },
            new URLSearchParams()
        );
        const sent = [];
        const notices = [];
        const messages = [];
        chat.raw = line => sent.push(line);
        chat.on('notice', t => notices.push(t));
        chat.on('message', m => messages.push(m));
        chat.labels.set('did:plc:ana', '@ana');
        chat.ticket = {
            did: 'did:plc:me',
            nick: 'me',
            room: '#space',
            channels: ['#trade'],
            token: 'x',
        };
        chat.onLine(':me!u@h JOIN #space');
        assert.equal(chat.joined, true);
        assert.equal(chat.send('hello'), true);
        assert.equal(sent.pop(), 'PRIVMSG #space :hello');
        //  the hub moves them: their place's room changes
        chat.onLine(':me!u@h PART #space');
        chat.onLine(':me!u@h JOIN #p-garden');
        chat.send('hi');
        assert.equal(sent.pop(), 'PRIVMSG #p-garden :hi');
        chat.onLine('@account=did:plc:ana :ana!u@h PRIVMSG #space :not heard here');
        chat.onLine(
            '@account=did:plc:ana :ana!u@h PRIVMSG #p-garden :\x01ACTION waves\x01'
        );
        assert.deepEqual(
            messages.map(m => [m.text, m.action, m.channel]),
            [['waves', true, null]]
        );
        //  channels: only once joined
        assert.equal(chat.send('selling', { room: '#trade' }), false);
        assert.match(notices.pop(), /Join #trade first/);
        assert.equal(chat.channel('#nowhere', true), false);
        assert.equal(chat.channel('#trade', true), true);
        assert.equal(sent.pop(), 'JOIN #trade');
        chat.onLine(':me!u@h JOIN #trade');
        assert.equal(chat.send('selling a lamp', { room: '#TRADE' }), true);
        assert.equal(sent.pop(), 'PRIVMSG #trade :selling a lamp');
        chat.onLine('@account=did:plc:ana :ana!u@h PRIVMSG #trade :how much?');
        assert.deepEqual(messages.pop().channel, '#trade');
        assert.equal(chat.send('waves', { action: true }), true);
        assert.equal(sent.pop(), 'PRIVMSG #p-garden :\x01ACTION waves\x01');
        chat.stop();
    });

    it('reads IRC lines, with their tags', () => {
        assert.deepEqual(
            HubSpace.parseIrc(
                '@account=did:plc:x;msg=a\\sb\\:c :nick!u@h PRIVMSG #space :hello there'
            ),
            {
                tags: { account: 'did:plc:x', msg: 'a b;c' },
                nick: 'nick',
                command: 'PRIVMSG',
                params: ['#space', 'hello there'],
            }
        );
        assert.deepEqual(HubSpace.parseIrc('PING :x').params, ['x']);
    });

    it("says a place's own sound, as its owners set it", () => {
        assert.equal(HubSpace.soundText(undefined), null);
        assert.equal(
            HubSpace.soundText({ volume: 100, off: true, by: '@ana.test', until: null }),
            'Voices are off here: text only for now (set by @ana.test).'
        );
        assert.equal(
            HubSpace.soundText({
                volume: 30,
                off: false,
                by: '@ana.test',
                until: '2026-12-16T14:00:00.000Z',
            }),
            'Voices are lowered here to 30% until 14:00 UTC (set by @ana.test).'
        );
        assert.equal(
            HubSpace.soundText({ volume: 'x', off: false, by: '', until: 'soon' }),
            'Voices are lowered here to 0% (set by its owners).'
        );
    });
});
