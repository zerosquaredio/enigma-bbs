/* jslint node: true */
'use strict';

//  ENiGMA½
const Config = require('../config').get;
const Log = require('../logger').log;
const { Errors } = require('../enig_error');
const AtProtoOAuth = require('./oauth_client');
const { placeTypes, DefaultNsidPrefix, isFinal } = require('./const');
const { placeToFinal } = require('./shapes');

//  deps
const _ = require('lodash');

//
//  The board's rooms, published from its own AT account (the hub's
//  build_board_places.md): each entry in atProto.publishing.places becomes
//  a record of its own, keyed by the room's id. A hub that lets the board
//  add rooms hosts them as places of its own, behind one door in one of
//  its places: the room whose entry has a "door" is the way in, and the
//  others are reached by exits among the board's own rooms. The hub
//  decides whether they appear, and where the door stands.
//
//  Rooms taken off the list are deleted.
//
//  A room may have its own model and sound (the hub's
//  build_board_manifest.md decision 11): files the board serves, named in
//  the room's record by hash and listed in its manifest (manifest.js), so
//  the hub fetches them from the board.
//

exports.places = places;
exports.buildPlace = buildPlace;
exports.roomFiles = roomFiles;
exports.creditOf = value => creditOf(value);
exports.samePlace = (published, record) => same(published, record);
exports.placeCollection = config => placeTypes(nsidPrefix(config)).place;
exports.publishPlaces = publishPlaces;
exports.MaxPlaces = 50;
exports.MaxExits = 10;
exports.MaxSpotsBytes = 2048;
exports.MaxFurniture = 64;

//  How far one sitting on a seat may turn from its facing, as a config
//  gives it: a number N (0 to 180), N either way; or [ left, right ] in
//  degrees, left -180 to 0, right 0 to 180. As [ left, right ]; null when
//  it's neither
function turningOf(v) {
    if (_.isFinite(v)) {
        return v >= 0 && v <= 180 ? [v ? -v : 0, v] : null;
    }
    return Array.isArray(v) &&
        2 === v.length &&
        _.isFinite(v[0]) &&
        _.isFinite(v[1]) &&
        v[0] >= -180 &&
        v[0] <= 0 &&
        v[1] >= 0 &&
        v[1] <= 180
        ? [v[0], v[1]]
        : null;
}

//  A piece of furniture's seats as its config gives them: up to 8, each
//  { at: [ x, y, z ] } in metres in the model's own frame, and a facing in
//  degrees and how far a sitter may turn (turningOf) if given; null when
//  they aren't
function seatsOf(v) {
    const ok =
        Array.isArray(v) &&
        v.length <= 8 &&
        v.every(
            s =>
                _.isPlainObject(s) &&
                Array.isArray(s.at) &&
                3 === s.at.length &&
                s.at.every(n => _.isFinite(n) && Math.abs(n) <= 50) &&
                (undefined === s.facing ||
                    (_.isFinite(s.facing) && Math.abs(s.facing) <= 360)) &&
                (undefined === s.turning || turningOf(s.turning))
        );
    return ok
        ? v.map(s =>
              _.omitBy(
                  {
                      at: s.at,
                      facing: s.facing || undefined,
                      turning: undefined === s.turning ? undefined : turningOf(s.turning),
                  },
                  _.isUndefined
              )
          )
        : null;
}
//  the largest room sound published: what hubs take by default
exports.SoundMaxBytes = 4 * 1024 * 1024;
exports.isOggAudio = isOggAudio;
exports.portalMenu = portalMenu;

//  as the hub's own place ids
const IdRe = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
const MaxSide = 500;
//  the smallest room the hub takes, a side in metres
const MinSide = 4;
//  the longest exit or door name the hub takes
const MaxWayName = 24;
//  the exit every room has, back to the board's door
const WayOut = 'out';
//  a portal's menu: the name of an entry in menu.hjson
const MenuNameRe = /^[A-Za-z0-9_.-]{1,64}$/;

const GlbMediaType = 'model/gltf-binary';
const OggMediaType = 'audio/ogg';

//  An Ogg stream holding Vorbis or Opus, by its first page, as hubs check
function isOggAudio(body) {
    if (body.length < 47 || 'OggS' !== body.toString('latin1', 0, 4)) {
        return false;
    }
    const at = 27 + body[26];
    return (
        'OpusHead' === body.toString('latin1', at, at + 8) ||
        '\x01vorbis' === body.toString('latin1', at, at + 7)
    );
}

function nsidPrefix(config) {
    return _.get(config, 'atProto.publishing.nsidPrefix', DefaultNsidPrefix);
}

//  |value| trimmed and cut to |max| characters; undefined when empty
const text = (value, max) =>
    _.isString(value) && value.trim()
        ? Array.from(value.trim()).slice(0, max).join('')
        : undefined;

//  Sets of people (the hub's build_groups.md): up to 10 strings, as the hub
//  reads them (a DID, board:NAME, group:NAME, list:at://..., with ?days
//  conditions); the hub checks the rest. Returns the list, or null
function setsOf(value) {
    if (!Array.isArray(value) || value.length > 10) {
        return null;
    }
    const out = value.map(v =>
        _.isString(v) && v.trim() && v.length <= 600 ? v.trim() : null
    );
    return out.every(Boolean) ? out : null;
}

//  An exit's or door's name, as the hub keeps it: lower case, at most
//  MaxWayName characters; undefined if it isn't one
const wayName = value => {
    const t = _.isString(value) ? value.trim().toLowerCase() : '';
    return t && Array.from(t).length <= MaxWayName ? t : undefined;
};

//  [x, z] in metres
const isPair = v =>
    Array.isArray(v) &&
    2 === v.length &&
    v.every(n => _.isFinite(n) && Math.abs(n) <= MaxSide);

//
//  The rooms the sysop lists, normalized: { name, title, description,
//  size, spots, exits: [ { name, to } ], door: { name } or undefined }.
//  Returns { places, refused: [ { entry, reason } ] }.
//
function places(config) {
    const entries = _.castArray(_.get(config, 'atProto.publishing.places', []));
    const out = [];
    const refused = [];
    const refuse = (entry, reason) => {
        Log.warn(
            { entry, reason },
            'atProto.publishing.places: an entry cannot be published; left out'
        );
        refused.push({ entry, reason });
    };
    //  every room's id first, so exits may name rooms listed after them
    const ids = new Set(
        entries
            .filter(e => _.isPlainObject(e) && _.isString(e.name))
            .map(e => e.name.trim())
    );
    const seen = new Set();
    let door = null;
    entries.forEach((e, i) => {
        const label = (_.isPlainObject(e) && text(e.name, 64)) || `entry ${i + 1}`;
        if (!_.isPlainObject(e)) {
            return refuse(label, 'it is not an object: give "name", "title" and "exits"');
        }
        const name = text(e.name, 24);
        if (!name || !IdRe.test(name)) {
            return refuse(
                label,
                'its "name" is its id: 1 to 24 lower-case letters, digits or "-", not starting or ending with "-"'
            );
        }
        if (seen.has(name)) {
            return refuse(label, 'another room has the same "name"');
        }
        if (out.length >= exports.MaxPlaces) {
            return refuse(label, `a board publishes at most ${exports.MaxPlaces} rooms`);
        }
        const title = text(e.title, 80);
        if (!title) {
            return refuse(label, 'it has no "title"');
        }
        if (
            undefined !== e.size &&
            !(isPair(e.size) && e.size.every(n => n >= MinSide))
        ) {
            return refuse(
                label,
                `its "size" is [ across, deep ] in metres, each ${MinSide} to ${MaxSide}: [ 20, 14 ]`
            );
        }
        if (
            undefined !== e.spots &&
            (!_.isPlainObject(e.spots) ||
                !Object.values(e.spots).every(isPair) ||
                Buffer.byteLength(JSON.stringify(e.spots)) > exports.MaxSpotsBytes)
        ) {
            return refuse(
                label,
                'its "spots" are { "exit:east": [ 9, 0 ] }: where its doors stand, in metres'
            );
        }
        const exits = undefined === e.exits ? [] : e.exits;
        if (
            !Array.isArray(exits) ||
            exits.length > exports.MaxExits ||
            !exits.every(
                x =>
                    _.isPlainObject(x) &&
                    wayName(x.name) &&
                    wayName(x.name) !== WayOut &&
                    _.isString(x.to)
            ) ||
            new Set(exits.map(x => wayName(x.name))).size !== exits.length
        ) {
            return refuse(
                label,
                `its "exits" are [ { "name": "east", "to": "hall" } ], at most ${exports.MaxExits}, each name its own, at most ${MaxWayName} characters and not "${WayOut}"`
            );
        }
        const away = exits.find(x => !ids.has(x.to.trim()) || x.to.trim() === name);
        if (away) {
            return refuse(
                label,
                `its exit "${text(away.name, 40)}" leads to "${text(away.to, 40)}", which isn't another of the board's rooms`
            );
        }
        for (const key of ['model', 'modelLow', 'sound']) {
            if (undefined !== e[key] && !text(e[key], 4096)) {
                return refuse(
                    label,
                    'sound' === key
                        ? 'its "sound" is a path to an Ogg Vorbis or Opus (.ogg, .opus) file'
                        : `its "${key}" is a path to a binary glTF (.glb) file`
                );
            }
        }
        //  its lighter model for 3D Low, made by its maker: only with a model
        if (undefined !== e.modelLow && undefined === e.model) {
            return refuse(label, 'it has a "modelLow" but no "model"');
        }
        //  credit for each, as its licence asks: { text, url, licence,
        //  licenceUrl }, the links https
        const credits = {};
        for (const [key, file] of [
            ['modelCredit', 'model'],
            ['modelLowCredit', 'modelLow'],
            ['soundCredit', 'sound'],
        ]) {
            if (undefined === e[key]) {
                continue;
            }
            const c = creditOf(e[key]);
            if (!c) {
                return refuse(
                    label,
                    `its "${key}" is { "text": "Drips by Ana", "url": "https://...", "licence": "CC-BY-4.0", "licenceUrl": "https://..." }: the text needed, the links https`
                );
            }
            if (undefined === e[file]) {
                return refuse(label, `it has a "${key}" but no "${file}"`);
            }
            credits[file] = c;
        }
        const enter = undefined === e.enter ? undefined : setsOf(e.enter);
        if (null === enter) {
            return refuse(
                label,
                'its "enter" is who may go in: up to 10 sets of people, [ "board:coolbbs", "did:plc:..." ]'
            );
        }
        //  who else has the say over it (the hub's build_voice.md §2f part
        //  6): its sound, someone's sound off there, sending out
        const rights = undefined === e.rights ? undefined : setsOf(e.rights);
        if (null === rights) {
            return refuse(
                label,
                'its "rights" is who else has the say over it: up to 10 sets of people, [ "did:plc:...", "group:helpers" ]'
            );
        }
        //  ways into the board's text worlds (the hub's build_places.md §5,
        //  stage 3): going through one opens the board's terminal
        const portals = undefined === e.portals ? [] : e.portals;
        if (
            !Array.isArray(portals) ||
            portals.length > 5 ||
            !portals.every(
                x =>
                    _.isPlainObject(x) &&
                    /^[a-z0-9][a-z0-9 -]{0,23}$/.test(text(x.name, 24) || '') &&
                    text(x.title, 60) &&
                    (undefined === x.menu ||
                        (_.isString(x.menu) && MenuNameRe.test(x.menu))) &&
                    [undefined, 'join', 'refuse'].includes(x.outsiders)
            ) ||
            new Set(portals.map(x => text(x.name, 24))).size !== portals.length
        ) {
            return refuse(
                label,
                'its "portals" are up to 5 [ { "name": "mud", "title": "The Old MUD", "description": ..., "menu": "oldMud", "outsiders": "join" } ], each name its own (menu, optional, names a menu; outsiders, optional, "join" or "refuse")'
            );
        }
        //  each spot stands by one of its exits, the way out, or a portal
        const spotted = new Set([
            `exit:${WayOut}`,
            ...exits.map(x => `exit:${wayName(x.name)}`),
            ...portals.map(x => `portal:${text(x.name, 24)}`),
        ]);
        const stray = Object.keys(e.spots || {}).find(k => !spotted.has(k));
        if (stray) {
            return refuse(
                label,
                `its spot "${text(stray, 40)}" isn't one of its exits, "exit:${WayOut}" or one of its portals`
            );
        }
        //  what may be carried out and in, the mobs it takes, and when it's
        //  put back as built (the hub's build_building.md §10.3, §10.4)
        const whole = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
        if (
            undefined !== e.items &&
            !(
                _.isPlainObject(e.items) &&
                Object.keys(e.items).every(k => ['in', 'out', 'max'].includes(k)) &&
                [undefined, true, false].includes(e.items.in) &&
                [undefined, true, false].includes(e.items.out) &&
                (undefined === e.items.max || whole(e.items.max, 0, 50))
            )
        ) {
            return refuse(
                label,
                'its "items" are { "in": true, "out": true, "max": 20 }: whether things may be carried in and out, and how many from elsewhere it holds (0 to 50); each optional'
            );
        }
        const visitors = _.get(e, 'mobs.visitors');
        if (
            undefined !== e.mobs &&
            !(
                _.isPlainObject(e.mobs) &&
                Object.keys(e.mobs).every(k => ['visitors', 'max'].includes(k)) &&
                (undefined === visitors ||
                    ['none', 'own', 'any'].includes(visitors) ||
                    null !== setsOf(visitors)) &&
                (undefined === e.mobs.max || whole(e.mobs.max, 0, 50))
            )
        ) {
            return refuse(
                label,
                'its "mobs" are { "visitors": "none" | "own" | "any" | [ sets of people ], "max": 5 }: the visiting mobs it takes; each optional'
            );
        }
        if (
            undefined !== e.reset &&
            !(
                _.isPlainObject(e.reset) &&
                Object.keys(e.reset).every(k => ['every', 'empty'].includes(k)) &&
                (undefined !== e.reset.every || undefined !== e.reset.empty) &&
                (undefined === e.reset.every || whole(e.reset.every, 1, 720)) &&
                (undefined === e.reset.empty || whole(e.reset.empty, 1, 1440))
            )
        ) {
            return refuse(
                label,
                'its "reset" is { "every": 6, "empty": 15 }: put back as built every so many hours (1 to 720), and/or once empty so many minutes (1 to 1440)'
            );
        }
        //  its house rules, shown at its door on the hub before anyone goes
        //  in (the hub's plan H48 step 7)
        if (
            undefined !== e.houseRules &&
            !(
                _.isString(e.houseRules) &&
                e.houseRules.trim() &&
                Array.from(e.houseRules).length <= 1000
            )
        ) {
            return refuse(
                label,
                'its "houseRules" are text (at most 1,000 letters) shown at its door before anyone goes in'
            );
        }
        //  its furnishings: models standing where each says (the hub draws
        //  them as they are), each named once
        const furniture = [];
        if (undefined !== e.furniture) {
            if (
                !Array.isArray(e.furniture) ||
                e.furniture.length > exports.MaxFurniture
            ) {
                return refuse(
                    label,
                    `its "furniture" is a list of up to ${exports.MaxFurniture}: [ { "name": "sofa", "model": "/path/sofa.glb", "at": [ -4, 0.2 ], "turn": 90 } ]`
                );
            }
            for (const f of e.furniture) {
                const n = _.isPlainObject(f) ? text(f.name, 24) : undefined;
                const what = n ? `its furniture "${n}"` : 'a piece of its furniture';
                if (
                    !n ||
                    !/^[a-z0-9][a-z0-9 -]{0,23}$/.test(n) ||
                    furniture.some(x => x.name === n) ||
                    !text(f.model, 4096) ||
                    !isPair(f.at) ||
                    (undefined !== f.up &&
                        !(_.isFinite(f.up) && f.up >= 0 && f.up <= MaxSide)) ||
                    (undefined !== f.turn &&
                        !(_.isFinite(f.turn) && Math.abs(f.turn) <= 360)) ||
                    (undefined !== f.seats && !seatsOf(f.seats)) ||
                    (undefined !== f.seatTurning && !turningOf(f.seatTurning))
                ) {
                    return refuse(
                        label,
                        `${what} is { "name": "sofa", "model": "/path/sofa.glb", "at": [ across, deep ], "up": metres, "turn": degrees, "seats": [ { "at": [ x, y, z ], "facing": degrees, "turning": 45 } ], "seatTurning": [ -60, 0 ] }: a name of its own in lower case, a path, where it stands from the room's middle in metres, and if given how high, how turned, and up to 8 seats in the model's own frame, each turning (or all, seatTurning) up to 180 degrees either way, or [ left, right ] with left 0 or less`
                    );
                }
                let credit = undefined;
                if (undefined !== f.modelCredit) {
                    credit = creditOf(f.modelCredit);
                    if (!credit) {
                        return refuse(
                            label,
                            `${what}'s "modelCredit" is { "text": "Sofa by Ana", "url": "https://...", "licence": "CC-BY-4.0", "licenceUrl": "https://..." }: the text needed, the links https`
                        );
                    }
                }
                furniture.push(
                    _.omitBy(
                        {
                            name: n,
                            modelPath: text(f.model, 4096),
                            credit,
                            at: f.at,
                            up: f.up || undefined,
                            turn: f.turn || undefined,
                            seats:
                                f.seats && f.seats.length ? seatsOf(f.seats) : undefined,
                            seatTurning:
                                f.seats && f.seats.length && undefined !== f.seatTurning
                                    ? turningOf(f.seatTurning)
                                    : undefined,
                        },
                        _.isUndefined
                    )
                );
            }
        }
        let way = undefined;
        if (undefined !== e.door) {
            const doorName = _.isPlainObject(e.door) ? wayName(e.door.name) : undefined;
            if (!doorName) {
                return refuse(
                    label,
                    `its "door" is { "name": "the reading room" }, at most ${MaxWayName} characters`
                );
            }
            if (door) {
                return refuse(
                    label,
                    `only one room is the way in, and "${door}" already is`
                );
            }
            door = name;
            way = { name: doorName };
        }
        seen.add(name);
        out.push({
            name,
            title,
            description: text(e.description, 1000),
            size: e.size,
            spots: e.spots,
            exits: exits.map(x => ({ name: wayName(x.name), to: x.to.trim() })),
            door: way,
            enter,
            rights,
            items: e.items,
            mobs: e.mobs
                ? _.omitBy(
                      {
                          visitors: Array.isArray(e.mobs.visitors)
                              ? setsOf(e.mobs.visitors)
                              : e.mobs.visitors,
                          max: e.mobs.max,
                      },
                      _.isUndefined
                  )
                : undefined,
            reset: e.reset,
            houseRules: _.isString(e.houseRules) ? e.houseRules.trim() : undefined,
            //  paths on the board, read as it publishes (roomFiles())
            modelPath: text(e.model, 4096),
            modelLowPath: text(e.modelLow, 4096),
            soundPath: text(e.sound, 4096),
            credits,
            furniture: furniture.length ? furniture : undefined,
            //  a portal's menu stays on the board (portalMenu()), and isn't
            //  published
            portals: portals.length
                ? portals.map(x =>
                      _.omitBy(
                          {
                              name: text(x.name, 24),
                              title: text(x.title, 60),
                              description: text(x.description, 300),
                              //  someone the room keeps out: shown the
                              //  board's front door, or only told no
                              outsiders: x.outsiders,
                          },
                          _.isUndefined
                      )
                  )
                : undefined,
        });
    });
    if (out.length && !door) {
        Log.warn(
            'atProto.publishing.places: no room has a "door", so nobody can get into them; none published'
        );
        refused.push(
            ...out.map(p => ({
                entry: p.name,
                reason: 'no room has a "door", the way in from the hub',
            }))
        );
        return { places: [], refused };
    }
    return { places: out, refused };
}

//
//  The menu a portal named |name| goes to: its "menu" in
//  atProto.publishing.places, or null. Someone the hub signs on through
//  that portal (core/atproto/hub_sign_on.js) starts there, not in the
//  usual first menu.
//
function portalMenu(name, config = Config()) {
    if (!_.isString(name) || !name) {
        return null;
    }
    const given = _.get(config, 'atProto.publishing.places');
    for (const room of Array.isArray(given) ? given : []) {
        for (const portal of _.isPlainObject(room) && Array.isArray(room.portals)
            ? room.portals
            : []) {
            if (
                _.isPlainObject(portal) &&
                text(portal.name, 24) === name &&
                _.isString(portal.menu) &&
                MenuNameRe.test(portal.menu)
            ) {
                return portal.menu;
            }
        }
    }
    return null;
}

//  A file's credit as the sysop gives it, as the record holds it
//  (world.place#fileCredit): its text, and its links when https; null if
//  it isn't one
function creditOf(value) {
    if (!_.isPlainObject(value)) {
        return null;
    }
    const t = text(value.text, 200);
    const link = v => (undefined === v ? undefined : text(v, 512));
    const url = link(value.url);
    const licenceUrl = link(value.licenceUrl);
    if (
        !t ||
        [url, licenceUrl].some(
            u => undefined !== u && !/^https:\/\/[^\s"'<>]+$/.test(u)
        ) ||
        (undefined !== value.licence && !text(value.licence, 64))
    ) {
        return null;
    }
    return _.omitBy(
        { text: t, url, licence: text(value.licence, 64), licenceUrl },
        _.isUndefined
    );
}

//  A file as a record names it (nexus.cyberspace.defs#fileRef)
const fileRef = f =>
    f ? { sha256: f.sha256, size: f.size, mediaType: f.mediaType } : undefined;

//
//  A room's own files read and checked: cb({ model, sound, problems }),
//  each file as assets.js reads them ({ sha256, size, mediaType, body,
//  path }), and |problems| what was wrong, by file
//
function roomFiles(p, config, cb) {
    const Assets = require('./assets');
    const out = { problems: [] };
    //  its furniture's models, by name, read last; one with a problem left
    //  out (furnitureProblems), the room published without it
    const furnish = i => {
        const list = p.furniture || [];
        if (i >= list.length) {
            return cb(out);
        }
        const f = list[i];
        return Assets.readFile(
            f.modelPath,
            'model',
            GlbMediaType,
            Assets.modelMaxBytes(config),
            (problem, file) => {
                const reason = problem
                    ? problem.missing
                        ? `${problem.missing} isn't there`
                        : problem.reason
                    : Assets.glbProblem(file.body);
                if (reason) {
                    (out.furnitureProblems = out.furnitureProblems || []).push(
                        `its furniture "${f.name}": ${reason}`
                    );
                } else {
                    (out.furniture = out.furniture || {})[f.name] = file;
                }
                return furnish(i + 1);
            }
        );
    };
    const sound = () => {
        if (!p.soundPath) {
            return furnish(0);
        }
        return Assets.readFile(
            p.soundPath,
            'sound',
            OggMediaType,
            exports.SoundMaxBytes,
            (problem, file) => {
                if (problem) {
                    out.problems.push(
                        problem.missing
                            ? `its sound ${problem.missing} isn't there`
                            : problem.reason
                    );
                } else if (!isOggAudio(file.body)) {
                    out.problems.push('its sound is not Ogg Vorbis or Opus');
                } else {
                    out.sound = file;
                }
                return furnish(0);
            },
            'the most hubs take for a sound'
        );
    };
    if (!p.modelPath) {
        return sound();
    }
    return Assets.readFile(
        p.modelPath,
        'model',
        GlbMediaType,
        Assets.modelMaxBytes(config),
        (problem, file) => {
            const reason = problem
                ? problem.missing
                    ? `its model ${problem.missing} isn't there`
                    : problem.reason
                : Assets.glbProblem(file.body);
            if (reason) {
                out.problems.push(reason);
            } else {
                out.model = file;
            }
            return modelLow();
        }
    );
    //  its lighter model, read as the model is; one with a problem left
    //  out (lowProblems), the room published without it
    function modelLow() {
        if (!out.model || !p.modelLowPath) {
            return sound();
        }
        return Assets.readFile(
            p.modelLowPath,
            'model',
            GlbMediaType,
            Assets.modelMaxBytes(config),
            (problem, file) => {
                const reason = problem
                    ? problem.missing
                        ? `its lighter model ${problem.missing} isn't there`
                        : problem.reason
                    : Assets.glbProblem(file.body);
                if (reason) {
                    out.lowProblems = [reason];
                } else {
                    out.modelLow = file;
                }
                return sound();
            }
        );
    }
}

//  A room's record, with its own files (roomFiles()) when it has them
//  A room's furniture for its record: those whose models were read, each by
//  hash with its credit, where it stands and how turned (metres and
//  degrees here; placeToFinal makes them centimetres); none: undefined
function furnitureOf(p, files) {
    const out = (p.furniture || [])
        .filter(f => files.furniture && files.furniture[f.name])
        .map(f =>
            _.omitBy(
                {
                    name: f.name,
                    model: fileRef(files.furniture[f.name]),
                    modelCredit: f.credit,
                    at: f.at,
                    up: f.up,
                    turn: f.turn,
                    seats: f.seats,
                    seatTurning: f.seatTurning,
                },
                _.isUndefined
            )
        );
    return out.length ? out : undefined;
}

function buildPlace(p, config = Config(), now = new Date(), files = {}) {
    const prefix = nsidPrefix(config);
    const record = _.omitBy(
        {
            $type: placeTypes(prefix).place,
            title: p.title,
            description: p.description,
            size: p.size,
            spots: p.spots,
            exits: p.exits,
            door: p.door,
            enter: p.enter,
            rights: p.rights,
            portals: p.portals,
            items: p.items,
            mobs: p.mobs,
            reset: p.reset,
            houseRules: p.houseRules,
            model: fileRef(files.model),
            modelCredit: files.model ? _.get(p, 'credits.model') : undefined,
            modelLow: files.model ? fileRef(files.modelLow) : undefined,
            modelLowCredit:
                files.model && files.modelLow ? _.get(p, 'credits.modelLow') : undefined,
            sound: fileRef(files.sound),
            soundCredit: files.sound ? _.get(p, 'credits.sound') : undefined,
            //  its furniture whose models were read, each where it stands
            furniture: furnitureOf(p, files),
            createdAt: now.toISOString(),
        },
        _.isUndefined
    );
    return isFinal(prefix) ? placeToFinal(record) : record;
}

//  Whether a published record says the same as |record|, but for its time
const same = (published, record) =>
    _.isEqual(
        _.omit(_.get(published, 'value'), ['createdAt']),
        _.omit(record, ['createdAt'])
    );

//  |fn| over |list| one at a time; cb(err)
function series(list, fn, cb) {
    const next = i =>
        i >= list.length ? cb(null) : fn(list[i], err => (err ? cb(err) : next(i + 1)));
    return next(0);
}

//
//  Publish the rooms: write what is new or changed, delete what was taken
//  off the list. Calls back with (err, { added, changed, kept, removed,
//  held, refused, files }), |files| the rooms' own files for the manifest
//  (manifest.js entries). A room whose own file can't be read or fails its
//  check is published without it if it's new, and left as it was if it's
//  published already (|held|), so a file being copied doesn't take a
//  room's look away. Needs the account to allow the room record type: one
//  connected before it was asked for is connected again first.
//
function publishPlaces(cb) {
    const config = Config();
    const Publishing = require('./publishing');
    const Assets = require('./assets');
    const account = Publishing.getBoardAccount();
    if (!account) {
        return setImmediate(() =>
            cb(Errors.DoesNotExist('No board account is connected'))
        );
    }
    const collection = placeTypes(nsidPrefix(config)).place;
    if ((Publishing.missingPermissions(config) || []).includes(`repo:${collection}`)) {
        return setImmediate(() =>
            cb(
                Errors.AccessDenied(
                    "The board account doesn't allow publishing rooms yet: connect it again from the board account menu"
                )
            )
        );
    }
    const wanted = places(config);
    const result = {
        added: [],
        changed: [],
        kept: [],
        removed: [],
        held: [],
        refused: wanted.refused,
        files: [],
    };
    return Assets.listAll(account.did, collection, (err, existing) => {
        if (err) {
            return cb(err);
        }
        const have = new Map(existing.map(r => [r.rkey, r]));
        const listed = new Set(wanted.places.map(p => p.name));
        const request = (nsid, params, done) =>
            AtProtoOAuth.boardRequest(account.did, 'POST', nsid, params, done);
        return series(
            wanted.places,
            (p, next) =>
                roomFiles(p, config, files => {
                    const published = have.get(p.name);
                    //  the files of the record as it stands, for the manifest:
                    //  those read now that it names
                    const listFiles = names => {
                        for (const [key, kind] of [
                            ['model', 'model'],
                            ['modelLow', 'model'],
                            ['sound', 'sound'],
                        ]) {
                            const f = files[key];
                            if (f && _.get(names, [key, 'sha256']) === f.sha256) {
                                result.files.push({
                                    sha256: f.sha256,
                                    size: f.size,
                                    kind,
                                    mediaType: f.mediaType,
                                    for: `at://${account.did}/${collection}/${p.name}`,
                                    path: f.path,
                                });
                            }
                        }
                        //  each piece of its furniture the record names
                        const named = new Set(
                            (_.get(names, 'furniture') || []).map(x =>
                                _.get(x, 'model.sha256')
                            )
                        );
                        for (const f of Object.values(files.furniture || {})) {
                            if (named.has(f.sha256)) {
                                result.files.push({
                                    sha256: f.sha256,
                                    size: f.size,
                                    kind: 'model',
                                    mediaType: f.mediaType,
                                    for: `at://${account.did}/${collection}/${p.name}`,
                                    path: f.path,
                                });
                            }
                        }
                    };
                    if (files.furnitureProblems) {
                        const reason = files.furnitureProblems.join('; ');
                        Log.warn(
                            { entry: p.name, reason },
                            "atProto.publishing.places: a room's furniture cannot be published; the room is, without it"
                        );
                        result.refused.push({ entry: p.name, reason });
                    }
                    if (files.lowProblems) {
                        const reason = files.lowProblems.join('; ');
                        Log.warn(
                            { entry: p.name, reason },
                            "atProto.publishing.places: a room's lighter model cannot be published; the room is, without it"
                        );
                        result.refused.push({ entry: p.name, reason });
                    }
                    if (files.problems.length) {
                        const reason = files.problems.join('; ');
                        Log.warn(
                            { entry: p.name, reason },
                            "atProto.publishing.places: a room's own file cannot be published"
                        );
                        result.refused.push({ entry: p.name, reason });
                        if (published) {
                            result.held.push(p.name);
                            listFiles(published.value);
                            return next(null);
                        }
                    }
                    const record = buildPlace(p, config, new Date(), files);
                    listFiles(record);
                    if (published && same(published, record)) {
                        result.kept.push(p.name);
                        return next(null);
                    }
                    return request(
                        'com.atproto.repo.putRecord',
                        { repo: account.did, collection, rkey: p.name, record },
                        err => {
                            if (!err) {
                                (published ? result.changed : result.added).push(p.name);
                            }
                            return next(err);
                        }
                    );
                }),
            err => {
                if (err) {
                    return cb(err);
                }
                return series(
                    existing.filter(r => !listed.has(r.rkey)),
                    (r, next) =>
                        request(
                            'com.atproto.repo.deleteRecord',
                            { repo: account.did, collection, rkey: r.rkey },
                            err => {
                                if (!err) {
                                    result.removed.push(r.rkey);
                                }
                                return next(err);
                            }
                        ),
                    err => {
                        if (err) {
                            return cb(err);
                        }
                        Log.info(
                            {
                                added: result.added.length,
                                changed: result.changed.length,
                                kept: result.kept.length,
                                removed: result.removed.length,
                                held: result.held.length,
                                refused: result.refused.length,
                            },
                            'Board rooms published'
                        );
                        return cb(null, result);
                    }
                );
            }
        );
    });
}
