/* jslint node: true */
'use strict';

const Protocols = require('./hub_protocols');

//
//  The hub's common space inside the board (F19): what the hub_space menu
//  module shows, kept apart from the screen so it can be tested.
//
//  The board opens two connections to its hub for a member in the door,
//  each with its tunnel token (atProto.hub, as for presence reports) and
//  naming the member as the presence report does, by DID or user name:
//
//    - The live model (/api/bbs/live): who is where on the hub, as a
//      snapshot and then changes, drawn as a short list of places.
//    - The hub's chat room (/api/bbs/chat), an IRC connection through the
//      hub. Only for members who confirmed this board at the hub: the hub
//      never lets a board speak as an account on its word alone. Senders are
//      named by the hub, from the DID the chat server attaches to each
//      message, never by the nick a client chose.
//
//  Text from other boards and people only ever reaches the screen cleaned of
//  control codes, with any pipe code in it escaped.
//

//  ENiGMA½
const HubPresence = require('./hub_presence.js');
const UserProps = require('../user_property.js');

//  deps
const EventEmitter = require('events');
const WebSocket = require('ws');

exports.LivePath = '/api/bbs/live';
//  the board's calls by their XRPC names (the hub's versioned interfaces);
//  the two WebSockets keep their paths
exports.ChatTokenPath = Protocols.Xrpc.getChatTicket;
exports.ChatPeoplePath = Protocols.Xrpc.listChatPeople;
exports.MutePath = Protocols.Xrpc.mute;
exports.MutesPath = Protocols.Xrpc.listMutes;
exports.ReportPath = Protocols.Xrpc.report;
exports.VoicePath = Protocols.Xrpc.setVoice;
//  a room's sound, for a member with the say there (board 1.2)
exports.RoomSoundPath = Protocols.Xrpc.setRoomSound;
//  typed moderation commands, read by the hub (board 1.4)
exports.ModeratePath = Protocols.Xrpc.moderate;
//  a line someone said aloud, written down (the hub's build_voice.md §2b):
//  an action beginning so
exports.SpokenLine = /^says aloud, "/;
exports.LiveVersion = 1;
//  closed by the hub because access ended: don't just reconnect
exports.AccessEnded = 4403;
exports.MaxChatBytes = 400;

exports.memberQuery = memberQuery;
exports.clean = clean;
exports.pipeSafe = pipeSafe;
exports.SpaceModel = SpaceModel;
exports.renderMap = renderMap;
exports.gridText = gridText;
exports.movesText = movesText;
exports.clocksText = clocksText;
exports.describeObject = describeObject;
exports.soundText = soundText;
exports.parseIrc = parseIrc;
exports.hubCall = hubCall;
exports.findPerson = findPerson;

//  test hooks
let fetchImpl = (...args) => fetch(...args);
exports._setFetch = fn => {
    fetchImpl = fn;
};
exports._setRetryMs = fn => {
    retryMs = fn;
};

let retryMs = attempt => Math.min(30, Math.pow(2, attempt)) * 1000;
const RequestTimeoutMs = 15 * 1000;
const MaxFrame = 4 * 1024 * 1024;
const MaxLabelLookups = 50;
const PeopleRefreshMs = 10 * 1000;

const Reasons = {
    notEnabled: 'This board is not connected to a hub.',
    withheld: "The sysop has kept you off the hub's space.",
    notShown:
        "Turn on being shown on the hub first (Hub Presence in your settings): the hub's " +
        'space is for members the board tells it about.',
    noAccount:
        'You have no Bluesky account linked, and this board tells the hub only about ' +
        'members who do.',
};
exports.Reasons = Reasons;

//
//  How the hub knows this member: the board's settings, and the query that
//  names them, as the presence report does. { settings, query } or { reason }
//
function memberQuery(user) {
    if (!HubPresence.isEnabled()) {
        return { reason: Reasons.notEnabled };
    }
    const { settings, reason } = HubPresence.hubSettings();
    if (!settings) {
        return { reason: `${Reasons.notEnabled} (${reason})` };
    }
    if (HubPresence.isWithheld(user)) {
        return { reason: Reasons.withheld };
    }
    if (!HubPresence.isShown(user)) {
        return { reason: Reasons.notShown };
    }
    const did = user.getProperty(UserProps.AtProtoDid);
    if (!did && !settings.includeLocalUsers) {
        return { reason: Reasons.noAccount };
    }
    const query = new URLSearchParams({ bbs: settings.name });
    if (did) {
        query.set('did', did);
    } else {
        query.set('user', user.username);
    }
    return { settings, query, did: did || null };
}

//  Text from elsewhere: no control codes of any kind, at most |max| long
function clean(text, max = 200) {
    return (
        String(text || '')
            // eslint-disable-next-line no-control-regex
            .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
            .slice(0, max)
    );
}

//  ...and safe to put into pipe-coded text: '||' is a literal '|'
function pipeSafe(text, max) {
    return clean(text, max).replace(/\|/g, '||');
}

function wsUrl(settings, path, query) {
    return `${settings.origin.replace(/^http/, 'ws')}${path}?${query.toString()}`;
}

//
//  A call to the hub for this member, with the board's token: resolves with
//  { status, body }, body {} when there is none
//
function hubCall(settings, query, method, path, body) {
    return fetchImpl(`${settings.origin}${path}?${query.toString()}`, {
        method,
        headers: Object.assign(
            {
                Authorization: `Bearer ${settings.token}`,
                [Protocols.Header]: Protocols.Board,
            },
            body ? { 'Content-Type': 'application/json' } : {}
        ),
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(RequestTimeoutMs),
    }).then(res =>
        res.json().then(
            json => {
                const body = json && 'object' === typeof json ? json : {};
                //  the hub's words, where callers look for them: by XRPC
                //  name an error is {error: a name, message: the words}
                if (!res.ok && 'string' === typeof body.message) {
                    body.error = body.message;
                }
                return { status: res.status, body };
            },
            () => ({ status: res.status, body: {} })
        )
    );
}

//
//  Who a member means, from what they typed after a command: the person
//  whose name starts it (the longest, so "bob via coolbbs" beats "bob"),
//  with or without the @, and what follows it. people: [{ id, label }]
//
function findPerson(people, text) {
    const said = String(text || '').trim();
    const lower = said.toLowerCase();
    let best = null;
    for (const person of people) {
        const label = String(person.label || '');
        for (const name of [label, label.replace(/^@/, '')]) {
            const n = name.toLowerCase();
            if (
                n &&
                (lower === n || lower.startsWith(`${n} `)) &&
                (!best || n.length > best.length)
            ) {
                best = { person, length: n.length };
            }
        }
    }
    return best ? { person: best.person, rest: said.slice(best.length).trim() } : null;
}

//
//  Why the hub refused a connection, if it said: its JSON error, cleaned
//
function refusal(req, res, cb) {
    let text = '';
    let done = false;
    const finish = () => {
        if (done) {
            return;
        }
        done = true;
        req.destroy();
        let error = null;
        try {
            error = JSON.parse(text).error;
        } catch (e) {
            //  no reason given
        }
        return cb('string' === typeof error && error ? clean(error, 300) : null);
    };
    res.setEncoding('utf8');
    res.on('data', d => {
        text += d;
        if (text.length > 4096) {
            finish();
        }
    });
    res.on('end', finish);
    res.on('error', finish);
    res.on('close', finish);
}

//  ── The live model ─────────────────────────────────────────────────────────

const Collections = ['entities', 'presence', 'groups', 'links'];

function SpaceModel() {
    this.reset();
}

SpaceModel.prototype.reset = function () {
    this.ready = false;
    this.you = null;
    this.base = null;
    this.state = {};
    for (const c of Collections) {
        this.state[c] = new Map();
    }
};

//  A message from the stream; true if it changed what is shown
SpaceModel.prototype.apply = function (message) {
    if (
        !message ||
        exports.LiveVersion !== message.version ||
        'string' !== typeof message.$type
    ) {
        return false;
    }
    const each = (list, fn) => (Array.isArray(list) ? list.forEach(fn) : null);
    if (message.$type.endsWith('.snapshot')) {
        this.reset();
        this.ready = true;
        this.you = 'string' === typeof message.you ? message.you : null;
        this.base = message.$type.slice(0, -'.snapshot'.length);
        for (const c of Collections) {
            each(
                message[c],
                x => x && 'string' === typeof x.id && this.state[c].set(x.id, x)
            );
        }
        return true;
    }
    if (!this.ready || !message.$type.endsWith('.change')) {
        return false;
    }
    for (const c of Collections) {
        each(
            (message.put || {})[c],
            x => x && 'string' === typeof x.id && this.state[c].set(x.id, x)
        );
        each((message.remove || {})[c], id => this.state[c].delete(id));
    }
    return true;
};

//  The room first, then boards that are up, then the rest, each by name.
//  With places (hub H23): the member's place (or the entryway), the other
//  places, then the boards
SpaceModel.prototype.places = function () {
    const rooms = [];
    const up = [];
    const down = [];
    const byName = (a, b) => String(a.name).localeCompare(String(b.name));
    for (const e of this.state.entities.values()) {
        if ('room' === e.type) {
            rooms.push(e);
        } else if ('leaf' === e.type) {
            (e.online ? up : down).push(e);
        }
    }
    const zones = this.zones();
    if (zones.length) {
        const shown = this.myZone() || zones[0];
        return [
            shown,
            ...zones.filter(z => z !== shown),
            ...up.sort(byName),
            ...down.sort(byName),
        ];
    }
    return [...rooms.sort(byName), ...up.sort(byName), ...down.sort(byName)];
};

//  ── Places (hub H23) ──

//  The places, the entryway first, then by title
SpaceModel.prototype.zones = function () {
    const out = [];
    for (const e of this.state.entities.values()) {
        if ('zone' === e.type) {
            out.push(e);
        }
    }
    return out.sort(
        (a, b) => !!b.entry - !!a.entry || String(a.title).localeCompare(String(b.title))
    );
};

//  Where someone stands in the world (the member, by default), if they do
SpaceModel.prototype.standing = function (personId = this.you) {
    for (const p of this.state.presence.values()) {
        if (p.person === personId && 'world' === p.source) {
            return p;
        }
    }
    return null;
};

//  The place the member stands in, if they do
SpaceModel.prototype.myZone = function () {
    const s = this.standing();
    const z = s ? this.state.entities.get(s.place) : null;
    return z && 'zone' === z.type ? z : null;
};

//  Who stands in a place: their presence items
SpaceModel.prototype.inZone = function (zoneId) {
    return [...this.state.presence.values()].filter(
        p => p.place === zoneId && 'world' === p.source
    );
};

//  What an id is called: a person, board, object, place, or an exit
SpaceModel.prototype.nameOf = function (id) {
    if (!id) {
        return 'the entrance';
    }
    if (String(id).startsWith('exit:')) {
        return `the way ${String(id).slice(5)}`;
    }
    const e = this.state.entities.get(id);
    return e ? String(e.label || e.title || e.name || 'something') : 'something';
};

//  Someone or something in the member's place, by the start of its name
SpaceModel.prototype.findHere = function (text) {
    const zone = this.myZone();
    const want = String(text || '')
        .trim()
        .replace(/^@/, '')
        .toLowerCase();
    if (!zone || !want) {
        return null;
    }
    const named = id => this.nameOf(id).replace(/^@/, '').toLowerCase();
    const person = this.inZone(zone.id).find(
        p => p.person !== this.you && named(p.person).startsWith(want)
    );
    if (person) {
        return person.person;
    }
    for (const e of this.state.entities.values()) {
        if (
            ('leaf' === e.type || 'object' === e.type || 'built' === e.type) &&
            e.zone === zone.id
        ) {
            if (named(e.id).startsWith(want)) {
                return e.id;
            }
        }
    }
    return null;
};

//  Who is at a place: the viewer first, then by name
SpaceModel.prototype.peopleAt = function (placeId) {
    const out = [];
    for (const p of this.state.presence.values()) {
        const person = this.state.entities.get(p.person);
        if (p.place === placeId && person && !out.includes(person)) {
            out.push(person);
        }
    }
    return out.sort(
        (a, b) =>
            (b.id === this.you) - (a.id === this.you) ||
            String(a.label).localeCompare(String(b.label))
    );
};

//  The live objects of a place, by id (build spec of the live object slice)
SpaceModel.prototype.objectsAt = function (placeId) {
    const out = [];
    for (const e of this.state.entities.values()) {
        if ('object' === e.type && e.owner === placeId) {
            out.push(e);
        }
    }
    return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
};

//  Everyone the model shows, but the viewer: [{ id, label }]
SpaceModel.prototype.people = function () {
    const out = [];
    for (const e of this.state.entities.values()) {
        if ('person' === e.type && e.id !== this.you) {
            out.push({ id: e.id, label: String(e.label || '') });
        }
    }
    return out;
};

//  The label of whoever has this DID, if the model shows them
SpaceModel.prototype.labelFor = function (did) {
    for (const e of this.state.entities.values()) {
        if ('person' === e.type && e.did === did) {
            return e.label;
        }
    }
    return null;
};

//  The weather type's WMO codes in words, by the lowest code of each kind
const Skies = [
    [0, 'clear'],
    [1, 'mainly clear'],
    [2, 'partly cloudy'],
    [3, 'overcast'],
    [45, 'fog'],
    [51, 'drizzle'],
    [61, 'rain'],
    [71, 'snow'],
    [80, 'showers'],
    [85, 'snow showers'],
    [95, 'thunderstorm'],
];

//  A number as a terminal shows it: grouped, at most two decimals
function num(n) {
    return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

//  One value type's values in words (the hub's build_value_types.md §2.1):
//  for the weather, the sky and the temperature in both scales, as a
//  terminal can't offer a choice
function typeWords(kind, v) {
    const parts = [];
    const text = (t, max = 40) => ('string' === typeof t ? clean(t, max) : '');
    const unit = 'string' === typeof v.unit && v.unit ? ` ${text(v.unit, 16)}` : '';
    const label = 'string' === typeof v.label && v.label ? `${text(v.label)} ` : '';
    if ('weather' === kind) {
        if (Number.isFinite(v.code)) {
            const sky = Skies.filter(([from]) => v.code >= from).pop();
            if (sky) {
                parts.push(sky[1]);
            }
        }
        if (Number.isFinite(v.temperature)) {
            const c = Math.round(v.temperature * 10) / 10;
            const f = Math.round(v.temperature * 1.8 + 32);
            parts.push(`${c}°C (${f}°F)`);
        }
    } else if ('counter' === kind) {
        if (Number.isFinite(v.value)) {
            parts.push(`${label}${num(v.value)}${unit}`);
        }
    } else if ('status' === kind) {
        const state = ['good', 'warning', 'bad'].includes(v.state) ? `(${v.state})` : '';
        const said = [text(v.text, 80), state].filter(Boolean).join(' ');
        if (said) {
            parts.push(said);
        }
    } else if ('gauge' === kind) {
        const min = Number.isFinite(v.min) ? v.min : 0;
        const max = Number.isFinite(v.max) ? v.max : 100;
        if (Number.isFinite(v.value) && max > min) {
            parts.push(`${label}${num(v.value)}${unit} of ${num(min)} to ${num(max)}`);
        }
    } else if ('price' === kind) {
        if (Number.isFinite(v.amount)) {
            let said = `${label}${num(v.amount)}${
                'string' === typeof v.currency && v.currency
                    ? ` ${text(v.currency, 10)}`
                    : ''
            }`;
            if (Number.isFinite(v.change)) {
                said += `, ${v.change < 0 ? 'down' : 'up'} ${num(Math.abs(v.change))}%${
                    'string' === typeof v.period && v.period
                        ? ` over ${text(v.period, 16)}`
                        : ''
                }`;
            }
            parts.push(said);
        }
    } else if ('chess' === kind) {
        //  the players and the moves; how it stands is its status's, and
        //  the board is gridText's
        if (v.white || v.black) {
            parts.push(
                `${text(v.white, 60) || 'no one'} (white) against ${
                    text(v.black, 60) || 'no one'
                } (black)`
            );
        }
        if (Number.isFinite(v.moves) && v.moves > 0) {
            parts.push(`${num(v.moves)} ${1 === v.moves ? 'move' : 'moves'} made`);
        }
    }
    return parts;
}

//
//  A chess game's moves, numbered from where its record starts (its
//  "from" position, if not the start): "1. e4 e5 2. Nf3", "12... Nf6"
//
function movesText(v) {
    const moves =
        'string' === typeof v.history ? v.history.split(' ').filter(Boolean) : [];
    const from = 'string' === typeof v.from ? v.from.split(' ') : null;
    let n = from ? Math.max(1, Number(from[5]) || 1) : 1;
    let blackFirst = !!from && 'b' === from[1];
    const out = [];
    for (let i = 0; i < moves.length;) {
        if (blackFirst) {
            out.push(`${n}... ${moves[i]}`);
            i++;
            blackFirst = false;
        } else {
            out.push(`${n}. ${moves[i]}${moves[i + 1] ? ` ${moves[i + 1]}` : ''}`);
            i += 2;
        }
        n++;
    }
    return out.join(' ');
}

//
//  A chess game's clocks at |now| (the hub's build_object_actions.md
//  §6.6): each side's time left, the side to move's counted down from
//  when it started running: "White 4:05 (running), Black 5:00". Empty
//  without a clock
//
function clockText(ms) {
    const s = Math.ceil(Math.max(0, ms) / 1000);
    const two = n => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

function clocksText(v, now) {
    if (!Number.isFinite(v.whiteClock) || !Number.isFinite(v.blackClock)) {
        return '';
    }
    const since = 'string' === typeof v.clockSince ? Date.parse(v.clockSince) : NaN;
    const running = Number.isFinite(since)
        ? 'black' === v.turn
            ? 'black'
            : 'white'
        : null;
    const gone = running ? Math.max(0, now - since) : 0;
    const side = (name, left) =>
        `${'white' === name ? 'White' : 'Black'} ${clockText(
            left - (running === name ? gone : 0)
        )}${running === name ? ' (running)' : ''}`;
    return `${side('white', v.whiteClock)}, ${side('black', v.blackClock)}`;
}

//
//  A chess object's board as lines of pipe-coded text (the hub's
//  build_object_actions.md §7.3), ranks and files labelled, white's pieces
//  as capitals, the last move's squares marked; black at the foot when
//  |turned|. Null if its values hold no position
//
const FenRe = /^([pnbrqkPNBRQK1-8]{1,8}\/){7}[pnbrqkPNBRQK1-8]{1,8} [wb] /;
function gridText(o, { turned = false } = {}) {
    const v = o && o.values && 'object' === typeof o.values ? o.values : {};
    if ('chess' !== o.kind || 'string' !== typeof v.board || !FenRe.test(v.board)) {
        return null;
    }
    const rows = v.board
        .split(' ')[0]
        .split('/')
        .map(rank =>
            [...rank].flatMap(c => (/\d/.test(c) ? Array(Number(c)).fill('') : [c]))
        );
    if (rows.some(r => 8 !== r.length)) {
        return null;
    }
    const files = 'abcdefgh';
    const m = /^([a-h][1-8])([a-h][1-8])/.exec(
        'string' === typeof v.lastMove ? v.lastMove : ''
    );
    const marked = m ? [m[1], m[2]] : [];
    const ranks = turned ? [0, 1, 2, 3, 4, 5, 6, 7].reverse() : [0, 1, 2, 3, 4, 5, 6, 7];
    const order = turned ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
    const head = `|08  ${order.map(f => files[f]).join(' ')}`;
    const lines = ranks.map(r => {
        const squares = order.map(f => {
            const c = rows[r][f];
            const name = `${files[f]}${8 - r}`;
            const color = marked.includes(name)
                ? '|14'
                : !c
                  ? '|08'
                  : c === c.toUpperCase()
                    ? '|15'
                    : '|12';
            return `${color}${c || '.'}`;
        });
        return `|08${8 - r} ${squares.join(' ')}`;
    });
    return [head, ...lines];
}

//
//  A board's own type's values in words (the hub's build_board_types.md
//  §4): each field set, its label, value and unit, in the type's order
//
const IsoTimeRe = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/;
function boardTypeWords(t, v) {
    const fields = Array.isArray(t.fields) ? t.fields.slice(0, 16) : [];
    return fields
        .filter(f => f && 'string' === typeof f.name && undefined !== v[f.name])
        .map(f => {
            const x = v[f.name];
            const label = clean(String(f.label || f.name), 40);
            const unit =
                'string' === typeof f.unit && f.unit ? ` ${clean(f.unit, 16)}` : '';
            const said =
                'boolean' === typeof x
                    ? x
                        ? 'yes'
                        : 'no'
                    : Number.isFinite(x)
                      ? `${num(x)}${unit}`
                      : IsoTimeRe.test(String(x))
                        ? `${String(x).slice(0, 16).replace('T', ' ')} UTC`
                        : clean(String(x), 200);
            return `${label} ${said}`;
        });
}

//  A place's own sound in words (the hub's voice plan §2f, space 1.23):
//  its owners lowered everyone's voices there, or turned them off so
//  everyone uses text. Null where it's as it is
function soundText(sound) {
    if (!sound || 'object' !== typeof sound) {
        return null;
    }
    const by = String(sound.by || 'its owners').slice(0, 60);
    const until =
        'string' === typeof sound.until && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(sound.until)
            ? ` until ${sound.until.slice(11, 16)} UTC`
            : '';
    if (sound.off) {
        return `Voices are off here: text only for now${until} (set by ${by}).`;
    }
    const volume = Math.max(0, Math.min(100, Math.round(Number(sound.volume) || 0)));
    return `Voices are lowered here to ${volume}%${until} (set by ${by}).`;
}

//  A live object's values in words: each of its types, the first first
//  (its others' values are in |more|, by type)
function describeObject(o) {
    const obj = v => (v && 'object' === typeof v && !Array.isArray(v) ? v : {});
    const kinds = Array.isArray(o.kinds) && o.kinds.length ? o.kinds : [o.kind];
    //  the board's own types, the first and others by address; a shared
    //  type one shows as is said in its own words already
    const others = obj(o.boardTypes);
    const said = [obj(o.boardType), ...Object.values(others).map(obj)]
        .map(t => t.showsAs)
        .filter(Boolean);
    const parts = kinds.flatMap((kind, i) =>
        0 === i && o.boardType && 'object' === typeof o.boardType
            ? boardTypeWords(o.boardType, obj(o.values))
            : 0 !== i && others[kind]
              ? boardTypeWords(obj(others[kind]), obj(obj(o.more)[kind]))
              : 0 !== i && said.includes(kind)
                ? []
                : typeWords(kind, 0 === i ? obj(o.values) : obj(obj(o.more)[kind]))
    );
    return parts.length ? parts.join(', ') : 'no reading yet';
}

//
//  The model as lines of pipe-coded text, one a place: its name, whether it
//  is up, and who is there, then a line for each of its live objects, cut
//  to |width| columns and |height| lines
//
function renderMap(model, { width = 76, height = 8 } = {}) {
    if (!model.ready) {
        return '|08Connecting to the hub...';
    }
    const places = model.places();
    if (!places.length) {
        return '|08Nothing on the hub yet.';
    }
    const NameWidth = 18;
    const StateWidth = 9;
    const room = Math.max(10, width - NameWidth - StateWidth);
    const lines = places
        .map(place => {
            const zone = 'zone' === place.type;
            const name =
                'room' === place.type ? place.name : place.title || place.name || '';
            const shown = clean(name, NameWidth - 1).padEnd(NameWidth);
            const mine = zone && model.myZone() === place;
            const state = (
                zone
                    ? mine
                        ? 'you here'
                        : 'place'
                    : 'room' === place.type
                      ? 'chat'
                      : place.online
                        ? 'online'
                        : 'offline'
            ).padEnd(StateWidth);
            const people = model.peopleAt(place.id);
            let used = 0;
            const names = [];
            for (let i = 0; i < people.length; i++) {
                const label = clean(people[i].label, 40);
                const more = people.length - i - 1;
                const tail = more ? ` +${more}` : '';
                if (used + label.length + (names.length ? 2 : 0) + tail.length > room) {
                    names.push(`|08+${people.length - i} more`);
                    break;
                }
                used += label.length + (names.length ? 2 : 0);
                const color = people[i].id === model.you ? '|14' : '|07';
                names.push(`${color}${label.replace(/\|/g, '||')}`);
            }
            const nameColor =
                'room' === place.type || zone ? '|11' : place.online ? '|15' : '|08';
            const line = `${nameColor}${shown.replace(/\|/g, '||')}|08${state}${
                names.length ? names.join('|08, ') : '|08nobody'
            }`;
            //  its live objects, each on a line of its own beneath it, and the
            //  credit their data needs on one line after them, each named once
            const shownObjects = model.objectsAt(place.id);
            const objects = shownObjects.map(o => {
                const said = `${clean(o.title, 40)}: ${describeObject(o)}${
                    o.stale ? ', not updated lately' : ''
                }`;
                return `  ${o.stale ? '|08' : '|03'}${pipeSafe(said, width - 2)}`;
            });
            const credits = [
                ...new Set(
                    shownObjects.flatMap(o =>
                        ((o.look && o.look.credit) || [])
                            .map(c => c && clean(c.text, 80))
                            .filter(Boolean)
                    )
                ),
            ];
            if (credits.length) {
                objects.push(`  |08${pipeSafe(credits.join('; '), width - 2)}`);
            }
            return [line, ...objects];
        })
        .flat();
    if (lines.length > height) {
        const hidden = lines.length - height + 1;
        return [...lines.slice(0, height - 1), `|08...and ${hidden} more places`].join(
            '\n'
        );
    }
    return lines.join('\n');
}

//  ── Connections ────────────────────────────────────────────────────────────

//
//  The live model for one member. Events: 'change' (the model), 'status'
//  (text), 'ended' (access ended, or the hub said no: not retried)
//
class HubLive extends EventEmitter {
    constructor(settings, query) {
        super();
        this.settings = settings;
        this.query = query;
        this.model = new SpaceModel();
        this.stopped = false;
        this.attempts = 0;
        this.ws = null;
        this.timer = null;
    }

    start() {
        this.connect();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        if (this.ws) {
            this.ws.removeAllListeners();
            this.ws.on('error', () => {});
            this.ws.terminate();
            this.ws = null;
        }
    }

    end(text) {
        this.emit('ended', text);
        this.stop();
    }

    retry() {
        if (this.stopped || this.timer) {
            return;
        }
        const wait = retryMs(++this.attempts);
        this.emit('status', `Reconnecting to the hub in ${Math.round(wait / 1000)}s...`);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.connect();
        }, wait);
        this.timer.unref();
    }

    connect() {
        if (this.stopped) {
            return;
        }
        const ws = new WebSocket(wsUrl(this.settings, exports.LivePath, this.query), {
            headers: {
                Authorization: `Bearer ${this.settings.token}`,
                [Protocols.Header]: `${Protocols.Board}, ${Protocols.Space}`,
            },
            perMessageDeflate: false,
            maxPayload: MaxFrame,
            handshakeTimeout: RequestTimeoutMs,
            followRedirects: false,
        });
        this.ws = ws;
        ws.on('unexpected-response', (req, res) => {
            this.ws = null;
            if (![401, 403, 404].includes(res.statusCode)) {
                req.destroy();
                return this.retry();
            }
            //  the hub says why: who blocked them, for one
            return refusal(req, res, why =>
                this.end(
                    why ||
                        (401 === res.statusCode
                            ? 'The hub does not know this board.'
                            : 'The hub does not let you into its space right now.')
                )
            );
        });
        ws.on('message', data => {
            let message;
            try {
                message = JSON.parse(data.toString('utf8'));
            } catch (e) {
                return;
            }
            if (
                message &&
                'string' === typeof message.$type &&
                message.$type.endsWith('.snapshot')
            ) {
                this.attempts = 0;
                this.emit('status', 'live');
            }
            //  places (hub H23): the hub's answer to this member alone, and
            //  who moved where
            if (message && 'string' === typeof message.$type) {
                if (
                    message.$type.endsWith('.notice') &&
                    'string' === typeof message.text
                ) {
                    //  a reply of several lines (a building command's
                    //  /history), each its own
                    for (const line of message.text.split('\n').slice(0, 20)) {
                        this.emit('notice', clean(line, 300));
                    }
                    return;
                }
                //  the commands the hub reads as typed (the hub's
                //  build_building.md step 3c): forwarded, and in /help
                if (
                    message.$type.endsWith('.commands') &&
                    Array.isArray(message.commands)
                ) {
                    this.commands = message.commands
                        .filter(c => c && /^[a-z][a-z0-9-]{0,31}$/.test(String(c.name)))
                        .slice(0, 100)
                        .map(c => ({
                            name: String(c.name),
                            usage: clean(c.usage, 200),
                            about: clean(c.about, 200),
                        }));
                    return this.emit('commands', this.commands);
                }
                //  something done to a live object in the member's place,
                //  as it says it (the hub's build_object_actions.md §4)
                if (
                    message.$type.endsWith('.acted') &&
                    'string' === typeof message.text
                ) {
                    return this.emit('acted', clean(message.text, 300));
                }
                if (message.$type.endsWith('.moved') && this.model.ready) {
                    return this.emit('moved', message);
                }
            }
            if (this.model.apply(message)) {
                this.emit('change', this.model);
            }
        });
        ws.on('close', (code, reason) => {
            if (this.ws !== ws) {
                return;
            }
            this.ws = null;
            if (exports.AccessEnded === code) {
                const why = clean(reason, 120);
                return this.end(
                    /^blocked by /.test(why)
                        ? `You were ${why}.`
                        : "You are no longer in the hub's space."
                );
            }
            return this.retry();
        });
        ws.on('error', () => {});
    }

    //  Moving (hub H23): go by an exit, or approach something; false if the
    //  stream isn't open
    send(kind, fields) {
        if (!this.ws || WebSocket.OPEN !== this.ws.readyState || !this.model.base) {
            return false;
        }
        this.ws.send(JSON.stringify({ $type: `${this.model.base}.${kind}`, ...fields }));
        return true;
    }
}

//  An IRC line: tags, the sender's nick, the command and its parameters
function parseIrc(line) {
    const out = { tags: {}, nick: '', command: '', params: [] };
    let rest = String(line || '');
    if ('@' === rest[0]) {
        const at = rest.indexOf(' ');
        for (const tag of rest.slice(1, at < 0 ? undefined : at).split(';')) {
            const eq = tag.indexOf('=');
            const key = eq < 0 ? tag : tag.slice(0, eq);
            const value = eq < 0 ? '' : tag.slice(eq + 1);
            out.tags[key] = value.replace(/\\(.)/g, (m, c) =>
                Object.prototype.hasOwnProperty.call(TagEscapes, c) ? TagEscapes[c] : c
            );
        }
        rest = at < 0 ? '' : rest.slice(at + 1);
    }
    if (':' === rest[0]) {
        const at = rest.indexOf(' ');
        out.nick = rest.slice(1, at < 0 ? undefined : at).split('!')[0];
        rest = at < 0 ? '' : rest.slice(at + 1);
    }
    const colon = ':' === rest[0] ? 0 : rest.indexOf(' :');
    const words = (colon < 0 ? rest : rest.slice(0, colon)).split(' ').filter(Boolean);
    if (colon >= 0) {
        words.push(rest.slice(colon + (0 === colon ? 1 : 2)));
    }
    out.command = (words.shift() || '').toUpperCase();
    out.params = words;
    return out;
}
const TagEscapes = { ':': ';', s: ' ', r: '\r', n: '\n', '\\': '\\' };

//
//  The hub's chat room for one member, as themselves. Events: 'status'
//  (text, or 'connected'), 'message' ({ label, text, time, own }), 'people'
//  (labels of who is in the room), 'notice' (text), 'ended' (text: not retried)
//
class HubChat extends EventEmitter {
    constructor(settings, query) {
        super();
        this.settings = settings;
        this.query = query;
        this.stopped = false;
        this.attempts = 0;
        this.ticket = null;
        this.ws = null;
        this.timer = null;
        this.labels = new Map();
        //  who is in the room, as the hub last said, and whom this member
        //  muted (by DID): their messages aren't shown
        this.here = [];
        this.muted = new Set();
        //  what the member gets of others' voices, where the hub has voice:
        //  text, audio or both (null: no voice). Lines said aloud are left
        //  out for audio, the sound alone (heard on the hub's listening page)
        this.hear = null;
        //  whether others' typed lines are spoken to them (the hub's
        //  build_voice.md §2e; null: the hub doesn't speak them)
        this.speak = null;
        //  messages waiting for their sender's name, in order
        this.queue = [];
        this.lookup = null;
        this.peopleTimer = null;
        this.joined = false;
        //  the room of the place the member stands in (hub H23), which the
        //  hub moves them between, and the channels they joined
        this.place = null;
        this.channels = new Set();
    }

    start() {
        this.login();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        clearTimeout(this.lookup);
        clearInterval(this.peopleTimer);
        if (this.ws) {
            this.ws.removeAllListeners();
            this.ws.on('error', () => {});
            this.ws.terminate();
            this.ws = null;
        }
    }

    end(text) {
        this.emit('ended', text);
        this.stop();
    }

    retry() {
        if (this.stopped || this.timer) {
            return;
        }
        this.joined = false;
        const wait = retryMs(++this.attempts);
        this.emit('status', `Reconnecting to chat in ${Math.round(wait / 1000)}s...`);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.login();
        }, wait);
        this.timer.unref();
    }

    url(path) {
        return `${this.settings.origin}${path}?${this.query.toString()}`;
    }

    request(method, url) {
        return fetchImpl(url, {
            method,
            headers: {
                Authorization: `Bearer ${this.settings.token}`,
                [Protocols.Header]: Protocols.Board,
            },
            redirect: 'error',
            signal: AbortSignal.timeout(RequestTimeoutMs),
        });
    }

    //  A single-use login from the hub, then the connection
    login() {
        if (this.stopped) {
            return;
        }
        this.request('POST', this.url(exports.ChatTokenPath)).then(
            res =>
                res.json().then(
                    body => {
                        if (
                            403 === res.status ||
                            401 === res.status ||
                            404 === res.status
                        ) {
                            return this.end(
                                clean(
                                    Protocols.reasonOf(body, null) ||
                                        'The hub does not let you chat right now.'
                                )
                            );
                        }
                        if (!res.ok || !body || 'string' !== typeof body.token) {
                            return this.retry();
                        }
                        return this.open(body);
                    },
                    () => this.retry()
                ),
            () => this.retry()
        );
    }

    raw(line) {
        if (this.ws && WebSocket.OPEN === this.ws.readyState) {
            this.ws.send(`${line}\r\n`);
        }
    }

    open(ticket) {
        this.ticket = ticket;
        this.labels.set(ticket.did, clean(ticket.label, 80));
        const ws = new WebSocket(wsUrl(this.settings, ticket.path, this.query), {
            headers: {
                Authorization: `Bearer ${this.settings.token}`,
                [Protocols.Header]: Protocols.Board,
            },
            perMessageDeflate: false,
            maxPayload: 64 * 1024,
            handshakeTimeout: RequestTimeoutMs,
            followRedirects: false,
        });
        this.ws = ws;
        ws.on('unexpected-response', (req, res) => {
            this.ws = null;
            if (![401, 403, 404].includes(res.statusCode)) {
                req.destroy();
                return this.retry();
            }
            return refusal(req, res, why =>
                this.end(why || 'The hub does not let you chat right now.')
            );
        });
        ws.on('open', () => {
            this.raw('CAP LS 302');
            this.raw(`NICK ${ticket.nick}`);
            this.raw('USER chat 0 * :chat');
            this.raw('CAP REQ :sasl message-tags server-time echo-message account-tag');
        });
        ws.on('message', data => {
            String(data)
                .split(/\r?\n/)
                .filter(Boolean)
                .forEach(line => this.onLine(line));
        });
        ws.on('close', () => {
            if (this.ws !== ws) {
                return;
            }
            this.ws = null;
            this.place = null;
            this.channels.clear();
            clearInterval(this.peopleTimer);
            this.emit('people', []);
            return this.retry();
        });
        ws.on('error', () => {});
    }

    sameRoom(name) {
        return (
            String(name || '').toLowerCase() ===
            String(this.place || this.ticket.room).toLowerCase()
        );
    }

    //  one of the hub's global channels
    isChannel(name) {
        const want = String(name || '').toLowerCase();
        return (
            Array.isArray(this.ticket && this.ticket.channels) ? this.ticket.channels : []
        ).some(c => String(c).toLowerCase() === want);
    }

    onLine(line) {
        const m = parseIrc(line);
        const p = m.params;
        const last = p[p.length - 1] || '';
        switch (m.command) {
            case 'PING':
                return this.raw(`PONG :${last}`);
            case 'CAP':
                if ('ACK' === String(p[1] || '').toUpperCase()) {
                    this.raw('AUTHENTICATE ATPROTO-CHALLENGE');
                }
                return;
            case 'AUTHENTICATE':
                return this.raw(
                    `AUTHENTICATE ${Buffer.from(
                        JSON.stringify({
                            did: this.ticket.did,
                            method: 'web-token',
                            signature: this.ticket.token,
                        })
                    ).toString('base64url')}`
                );
            case '903':
                return this.raw('CAP END');
            case '904':
            case '905':
            case '906':
                return this.end('Could not sign in to chat.');
            case '001':
                this.ticket.nick = p[0] || this.ticket.nick;
                return this.raw(`JOIN ${this.ticket.room}`);
            case '433':
                this.ticket.nick = `${this.ticket.nick}_`;
                return this.raw(`NICK ${this.ticket.nick}`);
            case 'JOIN':
                if (
                    m.nick.toLowerCase() === this.ticket.nick.toLowerCase() &&
                    this.isChannel(p[0])
                ) {
                    this.channels.add(String(p[0]).toLowerCase());
                    this.emit('notice', `You joined ${clean(p[0], 40)}.`);
                } else if (m.nick.toLowerCase() === this.ticket.nick.toLowerCase()) {
                    //  the room of the member's place: the hub moves them
                    const first = !this.place;
                    this.place = String(p[0] || '').toLowerCase();
                    if (!first) {
                        return this.refreshPeople();
                    }
                    this.attempts = 0;
                    this.joined = true;
                    this.emit('status', 'connected');
                    clearInterval(this.peopleTimer);
                    this.peopleTimer = setInterval(
                        () => this.refreshPeople(),
                        PeopleRefreshMs
                    );
                    this.peopleTimer.unref();
                }
                return this.refreshPeople();
            case 'PART':
                if (
                    m.nick.toLowerCase() === this.ticket.nick.toLowerCase() &&
                    this.channels.delete(String(p[0] || '').toLowerCase())
                ) {
                    this.emit('notice', `You left ${clean(p[0], 40)}.`);
                }
                return this.refreshPeople();
            case 'QUIT':
            case 'KICK':
                return this.refreshPeople();
            case 'PRIVMSG': {
                //  an emote (/me) is shown as one; no other CTCP
                const action = /^\x01ACTION (.*?)\x01?$/.exec(last);
                if (last.startsWith('\x01') && !action) {
                    return;
                }
                const text = action ? action[1] : last;
                const target = String(p[0] || '').toLowerCase();
                if (this.sameRoom(target)) {
                    this.received(m.tags.account || null, text, m.tags.time || null, {
                        action: !!action,
                    });
                } else if (this.channels.has(target)) {
                    this.received(m.tags.account || null, text, m.tags.time || null, {
                        action: !!action,
                        channel: target,
                    });
                }
                return;
            }
        }
    }

    //  Each message waits for its sender's name, so they stay in order
    received(did, text, time, extra = {}) {
        if (did && this.muted.has(did)) {
            return;
        }
        if (extra.action && 'audio' === this.hear && exports.SpokenLine.test(text)) {
            return;
        }
        this.queue.push({
            did,
            text: clean(text, 1000),
            time,
            action: !!extra.action,
            channel: extra.channel || null,
        });
        if (did && !this.labels.has(did)) {
            this.lookupSoon();
        }
        this.flush();
    }

    flush() {
        while (this.queue.length) {
            const next = this.queue[0];
            if (next.did && !this.labels.has(next.did)) {
                return;
            }
            this.queue.shift();
            if (next.did && this.muted.has(next.did)) {
                continue;
            }
            this.emit('message', {
                label: next.did ? this.labels.get(next.did) : 'someone',
                text: next.text,
                time: next.time,
                own: !!this.ticket && next.did === this.ticket.did,
                action: next.action,
                channel: next.channel,
            });
        }
    }

    lookupSoon() {
        if (this.lookup) {
            return;
        }
        this.lookup = setTimeout(() => {
            this.lookup = null;
            const wanted = [
                ...new Set(
                    this.queue.map(q => q.did).filter(d => d && !this.labels.has(d))
                ),
            ];
            this.people(wanted.slice(0, MaxLabelLookups), () => {
                //  anyone the hub couldn't name is shown by their DID
                for (const did of wanted) {
                    if (!this.labels.has(did)) {
                        this.labels.set(did, clean(did, 80));
                    }
                }
                this.flush();
            });
        }, 150);
        this.lookup.unref();
    }

    refreshPeople() {
        this.people([], here => {
            if (here) {
                this.emit('people', here);
            }
        });
    }

    //  Who is in the room, and names for |dids|, from the hub
    people(dids, cb) {
        const query = new URLSearchParams(this.query);
        dids.forEach(did => query.append('label', did));
        fetchImpl(
            `${this.settings.origin}${exports.ChatPeoplePath}?${query.toString()}`,
            {
                headers: {
                    Authorization: `Bearer ${this.settings.token}`,
                    [Protocols.Header]: Protocols.Board,
                },
                redirect: 'error',
                signal: AbortSignal.timeout(RequestTimeoutMs),
            }
        )
            .then(res => (res.ok ? res.json() : null))
            .then(
                body => {
                    const labels = (body && body.labels) || {};
                    for (const did of Object.keys(labels)) {
                        this.labels.set(did, clean(labels[did], 80));
                    }
                    if (body && 'string' === typeof body.hear) {
                        this.hear = body.hear;
                    }
                    if (body && 'boolean' === typeof body.speak) {
                        this.speak = body.speak;
                    }
                    if (body && Array.isArray(body.muted)) {
                        this.muted = new Set(
                            body.muted.filter(d => 'string' === typeof d)
                        );
                    }
                    if (body && Array.isArray(body.here)) {
                        this.here = body.here
                            .filter(h => h && 'string' === typeof h.did)
                            .map(h => ({ did: h.did, label: clean(h.label, 80) }));
                    }
                    const here = Array.isArray(body && body.here)
                        ? body.here.map(h => {
                              this.labels.set(h.did, clean(h.label, 80));
                              return clean(h.label, 80);
                          })
                        : null;
                    return cb(here);
                },
                () => cb(null)
            );
    }

    //  Who is in the room but the member: [{ id, label }], as the model names them
    inRoom() {
        const mine = this.ticket ? this.ticket.did : null;
        return this.here
            .filter(h => h.did !== mine)
            .map(h => ({ id: `person:${h.did}`, label: h.label }));
    }

    //  What the member typed; false if it can't be sent. In their place's
    //  room, or |room|, a channel they joined; |action|: an emote (/me)
    send(text, { room = null, action = false } = {}) {
        const line = clean(text, 2000).trim();
        if (!line || !this.joined) {
            return false;
        }
        const to = room ? String(room).toLowerCase() : this.place || this.ticket.room;
        if (room && !this.channels.has(to)) {
            this.emit(
                'notice',
                this.isChannel(to)
                    ? `Join ${to} first: /join ${to}`
                    : `There is no channel ${clean(room, 40)}.`
            );
            return false;
        }
        const said = action ? `\x01ACTION ${line}\x01` : line;
        if (Buffer.byteLength(said) > exports.MaxChatBytes) {
            this.emit('notice', 'That message is too long.');
            return false;
        }
        this.raw(`PRIVMSG ${to} :${said}`);
        return true;
    }

    //  Join or leave one of the hub's channels
    channel(room, join) {
        if (!this.joined || !this.isChannel(room)) {
            this.emit(
                'notice',
                `There is no channel ${clean(room, 40)}. /channels lists them.`
            );
            return false;
        }
        this.raw(`${join ? 'JOIN' : 'PART'} ${String(room).toLowerCase()}`);
        return true;
    }
}

exports.HubLive = HubLive;
exports.HubChat = HubChat;
